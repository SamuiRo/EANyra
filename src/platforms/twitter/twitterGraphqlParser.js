import { TWITTER } from '../../config/app.config.js';

function asNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function unwrapTweetResult(result) {
  if (!result || typeof result !== 'object') return null;
  if (result.__typename === 'TweetWithVisibilityResults') return result.tweet ?? null;
  return result.tweet?.legacy ? result.tweet : result;
}

function getScreenName(tweet) {
  const user = tweet?.core?.user_results?.result;
  return user?.legacy?.screen_name ?? user?.core?.screen_name ?? null;
}

function getText(tweet, legacy) {
  return tweet?.note_tweet?.note_tweet_results?.result?.text
    ?? legacy?.note_tweet?.note_tweet_results?.result?.text
    ?? legacy?.full_text
    ?? '';
}

function getMediaUrls(tweet, legacy) {
  const media = legacy?.extended_entities?.media ?? legacy?.entities?.media ?? [];
  const urls = [];

  for (const item of media) {
    if (item?.media_url_https ?? item?.media_url) {
      urls.push(item.media_url_https ?? item.media_url);
    }

    const variants = item?.video_info?.variants
      ?.filter(variant => variant?.url && variant?.content_type === 'video/mp4')
      ?.sort((a, b) => asNumber(b.bitrate) - asNumber(a.bitrate));

    if (variants?.length) urls.push(variants[0].url);
  }

  return [...new Set(urls)];
}

/** Tweet results of a timeline; `pinned` marks the profile's pinned tweet (TimelinePinEntry). */
function collectTimelineTweetResults(value, results, pinned = false) {
  if (!value || typeof value !== 'object') return;
  const inPin = pinned || value.type === 'TimelinePinEntry';

  const result = value?.itemContent?.tweet_results?.result;
  if (result) results.push({ result, pinned: inPin });

  for (const child of Object.values(value)) {
    if (child && typeof child === 'object') collectTimelineTweetResults(child, results, inPin);
  }
}

/**
 * Convert one GraphQL tweet result into the normalized RawPost contract.
 *
 * @param {object} result
 * @param {string} username
 * @returns {import('../../core/teapot/repositories/PostRepository.js').RawPost|null}
 */
export function parseGraphqlTweet(result, username) {
  const tweet = unwrapTweetResult(result);
  const legacy = tweet?.legacy;
  if (!tweet || !legacy) return null;

  const author = getScreenName(tweet);
  if (!author || author.toLowerCase() !== username.toLowerCase()) return null;

  const tweetId = String(tweet.rest_id ?? legacy.id_str ?? '');
  if (!tweetId) return null;

  const viewsValue = tweet?.views?.count ?? legacy?.ext_views?.count;
  const postedAt = legacy.created_at ? new Date(legacy.created_at) : null;

  return {
    platform:    'twitter',
    platform_id: tweetId,
    text:        getText(tweet, legacy),
    lang:        legacy.lang ?? null,
    posted_at:   postedAt && !Number.isNaN(postedAt.getTime()) ? postedAt : null,
    likes:       asNumber(legacy.favorite_count),
    reposts:     asNumber(legacy.retweet_count),
    replies:     asNumber(legacy.reply_count),
    views:       viewsValue === undefined || viewsValue === null
      ? null
      : asNumber(viewsValue),
    media_urls:  getMediaUrls(tweet, legacy),
    is_repost:   Boolean(legacy.retweeted_status_result ?? legacy.retweeted_status_id_str),
    is_reply:    Boolean(legacy.in_reply_to_status_id_str),
    // Who it answers: the author's own name = a reply in their own thread.
    reply_to:    legacy.in_reply_to_status_id_str && typeof legacy.in_reply_to_screen_name === 'string'
      ? legacy.in_reply_to_screen_name
      : null,
    raw_url:     `${TWITTER.baseUrl}/${author}/status/${tweetId}`,
    scraped_at:  new Date(),
  };
}

/**
 * Parse top-level timeline tweets from a Twitter/X GraphQL response.
 * Nested quoted and retweeted tweets are deliberately ignored.
 *
 * @param {object} payload
 * @param {string} username
 * @returns {import('../../core/teapot/repositories/PostRepository.js').RawPost[]}
 */
export function parseTwitterGraphqlResponse(payload, username) {
  const results = [];
  collectTimelineTweetResults(payload, results);

  const posts = new Map();
  for (const { result, pinned } of results) {
    const post = parseGraphqlTweet(result, username);
    if (!post) continue;
    // Pinned stays pinned even if the same tweet also shows in the list.
    if (pinned || posts.get(post.platform_id)?.pinned) post.pinned = true;
    posts.set(post.platform_id, post);
  }
  return [...posts.values()];
}

/**
 * Follower and following counts of `username` from any Twitter/X GraphQL
 * response that carries its user object (UserByScreenName, or the author of
 * a timeline tweet). Other users in the payload are ignored.
 *
 * @param {object} payload
 * @param {string} username
 * @returns {{ followers: number, following: number|null }|null}
 */
export function parseTwitterUserCounts(payload, username) {
  const wanted = String(username ?? '').toLowerCase();
  if (!wanted) return null;
  const seen = new Set();
  const stack = [payload];
  while (stack.length) {
    const value = stack.pop();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    const legacy = value.legacy;
    const screenName = legacy?.screen_name ?? value.core?.screen_name;
    if (typeof screenName === 'string' && screenName.toLowerCase() === wanted &&
        Number.isFinite(legacy?.followers_count)) {
      return {
        followers: legacy.followers_count,
        following: Number.isFinite(legacy.friends_count) ? legacy.friends_count : null,
      };
    }
    for (const child of Object.values(value)) {
      if (child && typeof child === 'object') stack.push(child);
    }
  }
  return null;
}
