/**
 * src/platforms/twitter/TwitterScraper.js
 *
 * Scrapes tweets from a single Twitter/X profile page using Playwright.
 * Returns RawPost[] compatible with the unified PostRepository.
 *
 * Human-behaviour:
 *   - simulatePageLanding() is called once after the first tweet appears
 *   - humanScroll() replaces the primitive window.scrollBy() call
 *   Both functions live in humanBehavior.js to keep this file focused
 *   purely on extraction logic.
 */

import { SCRAPER, TWITTER }                                 from '../../config/app.config.js';
import { print }                                            from '../../shared/utils.js';
import { humanScroll, simulatePageLanding }                 from './humanBehavior.js';
import { TwitterResponseInterceptor }                       from './TwitterResponseInterceptor.js';

/** Error code thrown when X redirects to login: the shared session is invalid. */
export const TWITTER_SESSION_EXPIRED = 'TWITTER_SESSION_EXPIRED';

// Selectors

const SEL = {
  tweet:        'article[data-testid="tweet"]',
  tweetText:    '[data-testid="tweetText"]',
  time:         'time',
  likeCount:    '[data-testid="like"] span[data-testid="app-text-transition-container"]',
  retweetCount: '[data-testid="retweet"] span[data-testid="app-text-transition-container"]',
  replyCount:   '[data-testid="reply"] span[data-testid="app-text-transition-container"]',
  viewCount:    '[data-testid="analyticsButton"] span',
  mediaImg:     '[data-testid="tweetPhoto"] img',
  mediaVideo:   '[data-testid="videoPlayer"] video',
  tweetLink:    'a[href*="/status/"]',
  retweetLabel: '[data-testid="socialContext"]',
};

// Helpers

/**
 * Parse abbreviated metric strings like "1.2K", "45M", "3" into integers.
 * @param {string|null|undefined} raw
 * @returns {number}
 */
function parseMetric(raw) {
  if (!raw) return 0;
  const str = raw.replace(/,/g, '').trim();
  if (str.endsWith('K')) return Math.round(parseFloat(str) * 1_000);
  if (str.endsWith('M')) return Math.round(parseFloat(str) * 1_000_000);
  const n = parseInt(str, 10);
  return isNaN(n) ? 0 : n;
}

/**
 * Extract the numeric tweet ID from a status URL path.
 * Example: "/user/status/1234567890" becomes "1234567890".
 * @param {string|null|undefined} href
 * @returns {string|null}
 */
function extractTweetId(href) {
  const match = href?.match(/\/status\/(\d+)/);
  return match ? match[1] : null;
}

/**
 * Whether a status link belongs to the scraped profile.
 * Example: "/user/status/123" is authored by "user". Profile timelines also
 * show reply parents and retweeted originals written by other accounts;
 * those must not be saved under this profile.
 * @param {string|null|undefined} href
 * @param {string} username
 * @returns {boolean}
 */
export function isAuthoredBy(href, username) {
  const author = href?.match(/^(?:https?:\/\/[^/]+)?\/([^/?#]+)\/status\/\d+/)?.[1];
  return Boolean(author) && author.toLowerCase() === username.toLowerCase();
}

function mergePosts(domPosts, networkPosts) {
  const merged = new Map(domPosts.map(post => [post.platform_id, post]));

  for (const networkPost of networkPosts) {
    const domPost = merged.get(networkPost.platform_id);
    merged.set(networkPost.platform_id, {
      ...domPost,
      ...networkPost,
      text:       networkPost.text || domPost?.text || '',
      lang:       networkPost.lang ?? domPost?.lang ?? null,
      posted_at:  networkPost.posted_at ?? domPost?.posted_at ?? null,
      media_urls: networkPost.media_urls?.length
        ? networkPost.media_urls
        : domPost?.media_urls ?? [],
      raw_url:    networkPost.raw_url ?? domPost?.raw_url ?? null,
      views:      networkPost.views ?? domPost?.views ?? null,
    });
  }

  return [...merged.values()];
}

/**
 * What one scrape read: which timeline, how many of the account's own items,
 * and the stretch of time it saw without gaps (covered_from … read_at). Only
 * the replies timeline covers replies; the pinned tweet is out of time order
 * and never widens the stretch.
 *
 * @param {object[]} posts  own posts read from the timeline (and live search)
 * @param {{ timeline: 'replies'|'posts'|'none', readAt: Date, pinnedIds?: Set<string> }} read
 */
export function timelineReadReport(posts, { timeline, readAt, pinnedIds = new Set() }) {
  const times = posts
    .filter(post => !post.pinned && !pinnedIds.has(post.platform_id))
    .map(post => post.posted_at)
    .filter(at => at instanceof Date && !Number.isNaN(at.getTime()))
    .map(at => at.getTime());
  const oldest = times.length ? new Date(Math.min(...times)) : null;
  return {
    timeline,
    items: times.length,
    oldest_at: oldest,
    newest_at: times.length ? new Date(Math.max(...times)) : null,
    covered_from: timeline === 'replies' ? oldest : null,
    read_at: readAt,
  };
}

/**
 * Enough read? At least `target` items and, with `until`, back to `until`
 * (a daily top-up reads every reply since the last read), never more than
 * `maxPosts`. The pinned tweet does not count as «back to until».
 */
export function enoughCollected(posts, { target, until = null, maxPosts = target, pinnedIds = new Set() }) {
  if (posts.length >= maxPosts) return true;
  if (posts.length < target) return false;
  if (!until) return true;
  return posts.some(post => !post.pinned && !pinnedIds.has(post.platform_id)
    && post.posted_at instanceof Date && post.posted_at <= until);
}

export class TwitterScraper {
  /**
   * @param {import('playwright').Page} page         Playwright page instance
   * @param {number}                    postsTarget  How many posts to collect at least
   * @param {{ until?: Date|null, maxPosts?: number }} [options]
   *   until: keep reading back to this moment (daily top-up of replies);
   *   maxPosts: hard cap for one scrape (default postsTarget).
   */
  constructor(page, postsTarget = SCRAPER.postsPerAccount, { until = null, maxPosts = postsTarget } = {}) {
    this.page        = page;
    this.postsTarget = postsTarget;
    this.until       = until;
    this.maxPosts    = Math.max(maxPosts, postsTarget);
    /** Followers and following read during the last scrapeAccount(), or null. */
    this.profile     = null;
    /** What the last scrapeAccount() read (see timelineReadReport), or null. */
    this.readReport  = null;
  }

  /**
   * Navigate to a Twitter profile and collect up to postsTarget posts.
   *
   * @param {string} username  Twitter handle without "@"
   * @returns {Promise<import('../../core/teapot/repositories/PostRepository.js').RawPost[]>}
   */
  async scrapeAccount(username) {
    this.profile = null;
    this.readReport = null;
    const readAt = new Date();
    const interceptor = new TwitterResponseInterceptor(this.page, username);
    interceptor.start();

    const cookies = await this.page.context().cookies(TWITTER.baseUrl);
    const hasAuthToken = cookies.some(cookie => cookie.name === 'auth_token');
    if (!hasAuthToken) {
      print(
        'Twitter session has no auth_token. Replies and public posts may be unavailable; ' +
        'refresh with `npm run import-cookies`.',
        'warning',
      );
    }

    let timeline = 'replies';
    let loaded = await this.#openRepliesTimeline(username);
    if (!loaded) {
      print('Replies timeline did not load; falling back to the Posts timeline.', 'warning');
      timeline = 'posts';
      loaded = await this.#openTimeline(`${TWITTER.baseUrl}/${username}`);
    }

    if (!loaded) {
      const currentUrl = this.page.url();
      if (currentUrl.includes('/login') || currentUrl.includes('/i/flow/login')) {
        await interceptor.stop();
        // Every other profile would hit the same login wall: let the caller stop.
        throw Object.assign(
          new Error('Twitter session expired. Refresh it with `npm run import-cookies`.'),
          { code: TWITTER_SESSION_EXPIRED },
        );
      }
      print(
        `No tweets found for @${username} — account may be private, suspended, or rate-limited.`,
        'warning',
      );
      await interceptor.stop();
      this.profile = interceptor.getProfile();
      this.readReport = timelineReadReport([], { timeline: 'none', readAt });
      return interceptor.getPosts().slice(0, this.maxPosts);
    }

    print(`Using ${timeline === 'replies' ? 'Posts + Replies' : 'Posts'} timeline.`, 'debug');
    await simulatePageLanding(this.page);

    // Map keyed on platform_id guarantees deduplication across discovery sources.
    const collected = new Map();
    await this.#collectTimeline(username, collected, interceptor);

    if (!this.#enough(collected, interceptor)) {
      const searchUrl = `${TWITTER.baseUrl}/search?` + new URLSearchParams({
        q:   `from:${username}`,
        src: 'typed_query',
        f:   'live',
      });
      if (await this.#openTimeline(searchUrl)) {
        print(`Using live search discovery for from:${username}.`, 'debug');
        await this.#collectTimeline(username, collected, interceptor);
      }
    }

    // Read before conversation discovery, which adds older replies out of time order.
    this.readReport = timelineReadReport(mergePosts([...collected.values()], interceptor.getPosts()), {
      timeline, readAt, pinnedIds: interceptor.pinnedIds,
    });
    if (timeline !== 'replies') {
      print(`Replies of @${username} were not read in this run: the replies tab did not open.`, 'warning');
    }

    if (this.#mergedCount(collected, interceptor) < this.postsTarget) {
      await this.#discoverConversations(collected, interceptor);
    }
    await interceptor.stop();
    this.profile = interceptor.getProfile();
    const networkPosts = interceptor.getPosts();
    const posts = mergePosts([...collected.values()], networkPosts)
      .sort((a, b) => (b.posted_at?.getTime?.() ?? 0) - (a.posted_at?.getTime?.() ?? 0))
      .slice(0, this.maxPosts);
    const replyCount = posts.filter(post => post.is_reply).length;
    print(
      `Collected ${posts.length} post(s) from @${username} ` +
      `(${networkPosts.length} from GraphQL, ${collected.size} from DOM, ` +
      `${replyCount} replies).`,
      'data',
    );
    if (!networkPosts.length && collected.size) {
      // Exact metrics come only from GraphQL; DOM counts are rounded ("1.2K").
      print(
        'No posts were read from Twitter GraphQL; X may have renamed its timeline ' +
        'operations. Check TIMELINE_OPERATIONS in TwitterResponseInterceptor.js.',
        'warning',
      );
    }
    this.#printDiagnostics(interceptor);
    return posts;
  }

  async #openRepliesTimeline(username) {
    const postsUrl = `${TWITTER.baseUrl}/${username}`;
    const repliesUrl = `${postsUrl}/with_replies`;

    if (await this.#openTimeline(postsUrl)) {
      const repliesTab = this.page.locator('a[href$="/with_replies"]').first();
      try {
        await repliesTab.click({ timeout: SCRAPER.selectorTimeoutMs });
        await this.page.waitForURL(url => url.pathname.endsWith('/with_replies'), {
          timeout: SCRAPER.navigationTimeoutMs,
        });
        await this.page.waitForSelector(SEL.tweet, {
          timeout: SCRAPER.selectorTimeoutMs,
        });
        print('Opened Replies tab by clicking the profile navigation.', 'debug');
        return true;
      } catch (error) {
        print(`Replies tab click unavailable: ${error.message}`, 'debug');
      }
    }

    return this.#openTimeline(repliesUrl);
  }

  async #openTimeline(url) {
    print(`Navigating to ${url}`, 'info');
    try {
      await this.page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout:   SCRAPER.navigationTimeoutMs,
      });
      await this.page.waitForSelector(SEL.tweet, {
        timeout: SCRAPER.selectorTimeoutMs,
      });
      return true;
    } catch (error) {
      print(`Timeline unavailable at ${url}: ${error.message}`, 'debug');
      return false;
    }
  }

  async #collectTimeline(username, collected, interceptor) {
    let scrollAttempts = 0;
    let stagnantScrolls = 0;
    let previousCount = this.#mergedCount(collected, interceptor);

    while (
      !this.#enough(collected, interceptor) &&
      scrollAttempts < SCRAPER.maxScrollAttempts
    ) {
      const articles = await this.page.$$(SEL.tweet);

      for (const article of articles) {
        try {
          const post = await this.#extractPost(article, username);
          if (post && !collected.has(post.platform_id)) {
            collected.set(post.platform_id, post);
          }
        } catch (err) {
          print(`Skipped a tweet (parse error): ${err.message}`, 'debug');
        }
      }

      await interceptor.drain();
      const currentCount = this.#mergedCount(collected, interceptor);
      if (this.#enough(collected, interceptor)) break;

      if (currentCount > previousCount) {
        previousCount = currentCount;
        stagnantScrolls = 0;
      } else {
        stagnantScrolls++;
        if (stagnantScrolls >= SCRAPER.maxStagnantScrollAttempts) {
          print(
            `Stopping after ${stagnantScrolls} scroll(s) without new post IDs.`,
            'debug',
          );
          break;
        }
      }

      await humanScroll(this.page, { scrollDelayMs: SCRAPER.scrollDelayMs });
      scrollAttempts++;
    }
  }

  async #discoverConversations(collected, interceptor) {
    const roots = mergePosts([...collected.values()], interceptor.getPosts())
      .filter(post => !post.is_reply && !post.is_repost && post.raw_url)
      .slice(0, SCRAPER.maxTwitterConversationRoots);

    if (!roots.length) return;
    print(`Inspecting ${roots.length} known conversation root(s).`, 'debug');

    for (const root of roots) {
      const before = interceptor.getPosts().length;
      if (!await this.#openTimeline(root.raw_url)) continue;
      await interceptor.drain();

      let previous = interceptor.getPosts().length;
      for (let i = 0; i < SCRAPER.maxTwitterConversationScrolls; i++) {
        await humanScroll(this.page, { scrollDelayMs: SCRAPER.scrollDelayMs });
        await interceptor.drain();
        const current = interceptor.getPosts().length;
        if (current === previous) break;
        previous = current;
      }

      const discovered = interceptor.getPosts().length - before;
      print(
        `Conversation ${root.platform_id}: ${discovered} additional authored post(s).`,
        'debug',
      );
    }
  }

  #mergedCount(collected, interceptor) {
    return mergePosts([...collected.values()], interceptor.getPosts()).length;
  }

  #enough(collected, interceptor) {
    return enoughCollected(mergePosts([...collected.values()], interceptor.getPosts()), {
      target: this.postsTarget, until: this.until, maxPosts: this.maxPosts, pinnedIds: interceptor.pinnedIds,
    });
  }

  #printDiagnostics(interceptor) {
    for (const diagnostic of interceptor.getDiagnostics()) {
      print(
        `Twitter GraphQL ${diagnostic.operation}: ${diagnostic.responses} response(s), ` +
        `${diagnostic.post_ids.length} authored post ID(s), ` +
        `${diagnostic.bottom_cursors} unique bottom cursor(s).`,
        'debug',
      );
      if (diagnostic.post_ids.length) {
        print(
          `Twitter GraphQL ${diagnostic.operation} authored IDs: ` +
          diagnostic.post_ids.join(', '),
          'debug',
        );
      }
    }
  }

  /**
   * Extract structured data from a single <article> element.
   * Returns null if the tweet has no identifiable ID (e.g. promoted content).
   *
   * @param {import('playwright').ElementHandle} article
   * @param {string}                             username
   * @returns {Promise<import('../../core/teapot/repositories/PostRepository.js').RawPost|null>}
   */
  async #extractPost(article, username) {
    const linkEl    = await article.$(SEL.tweetLink);
    const href      = await linkEl?.getAttribute('href');
    const tweetId   = extractTweetId(href);
    if (!tweetId) return null;
    // GraphQL checks the author itself; the DOM fallback has to do it here.
    if (!isAuthoredBy(href, username)) return null;

    const raw_url = href ? `${TWITTER.baseUrl}${href}` : null;

    const textEl = await article.$(SEL.tweetText);
    const text   = textEl ? (await textEl.innerText()).trim() : '';

    const timeEl    = await article.$(SEL.time);
    const datetime  = await timeEl?.getAttribute('datetime');
    const posted_at = datetime ? new Date(datetime) : null;

    const likes   = parseMetric(await this.#safeInnerText(article, SEL.likeCount));
    const reposts = parseMetric(await this.#safeInnerText(article, SEL.retweetCount));
    const replies = parseMetric(await this.#safeInnerText(article, SEL.replyCount));
    const views   = parseMetric(await this.#safeInnerText(article, SEL.viewCount));

    const imgEls     = await article.$$(SEL.mediaImg);
    const videoEls   = await article.$$(SEL.mediaVideo);
    const media_urls = [
      ...await Promise.all(imgEls.map(el => el.getAttribute('src'))),
      ...await Promise.all(videoEls.map(el => el.getAttribute('src'))),
    ].filter(Boolean);

    const retweetLabelEl = await article.$(SEL.retweetLabel);
    const retweetLabel   = retweetLabelEl ? await retweetLabelEl.innerText() : '';
    const is_repost      = retweetLabel.toLowerCase().includes('retweet');
    const pinned         = /pinned|закріп/i.test(retweetLabel);

    const is_reply = href
      ? href.split('/status/').length > 2
      : false;

    const lang = await article.getAttribute('lang') ?? null;

    return {
      platform:    'twitter',
      platform_id: tweetId,
      text,
      lang,
      posted_at,
      likes,
      reposts,
      replies,
      views:       views || null,
      media_urls,
      is_repost,
      is_reply,
      ...(pinned ? { pinned } : {}),
      raw_url,
      scraped_at:  new Date(),
    };
  }

  /**
   * Return trimmed innerText of a child selector, or null if absent.
   *
   * @param {import('playwright').ElementHandle} parent
   * @param {string} selector
   * @returns {Promise<string|null>}
   */
  async #safeInnerText(parent, selector) {
    try {
      const el = await parent.$(selector);
      return el ? (await el.innerText()).trim() : null;
    } catch {
      return null;
    }
  }
}
