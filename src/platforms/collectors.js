/**
 * Collection adapters, one per platform in catalog.js.
 *
 * A collector only fetches and normalizes. The orchestrator owns sessions,
 * pacing, persistence (by the catalog's `output`), run bookkeeping and errors.
 *
 *   collect({ account, entry, session, runtime, repos }) →
 *     { records: RawPost[]|RawSignal[], scrapedAt?: Date, warning?: string,
 *       keepWatermark?: boolean, onSaved?: (saved: number) => Promise<void> }
 *   warning marks a successful but incomplete collection (shown per run);
 *   keepWatermark leaves last_scraped_at unchanged (nothing was read);
 *   onSaved runs after persistence with the number of new records.
 *
 * runtime: { credentials, twitterSession(name), telegramScraper(name), createTwitterScraper? }
 * repos:   { postRepo, signalRepo, stateRepo, linkedinImports, channelStats }
 */

import { LINKEDIN, REPORTS, SCRAPER, TELEGRAM } from '../config/app.config.js';
import { zonedDay, zonedDayStart, addDays } from '../shared/zonedDay.js';
import { print } from '../shared/utils.js';
import { PLATFORM_IDS } from './catalog.js';
import { createScraper as createTwitterScraper } from './twitter/index.js';
import { createScraper as createGithubScraper } from './github/index.js';
import { createScraper as createLinkedinImporter } from './linkedin/index.js';
import { DiscordClient, messageToSignal, newerId } from './discord/DiscordClient.js';

export const COLLECTORS = Object.freeze({
  twitter: {
    async collect({ account, session, runtime, repos }) {
      const isInitial = !account.last_scraped_at ||
        await repos.postRepo.oldestPostDate(account.id, 'twitter') === null;
      const target = isInitial ? SCRAPER.initialPostsPerAccount : SCRAPER.postsPerAccount;
      // A daily top-up reads back to the previous replies read, so no reply of a busy day is cut off.
      const until = isInitial ? null : await twitterTopUpUntil(account, repos);
      const maxPosts = isInitial ? target : Math.max(SCRAPER.maxPostsPerAccount, target);
      print(`  → ${isInitial ? 'INITIAL harvest' : 'daily top-up'} (target: ${target} posts` +
        `${until ? `, back to ${until.toISOString()}, at most ${maxPosts}` : ''})`, 'system');

      const browserSession = await runtime.twitterSession(session);
      const page = await browserSession.newPage();
      try {
        const scraper = (runtime.createTwitterScraper ?? createTwitterScraper)(page, target, { until, maxPosts });
        const records = await scraper.scrapeAccount(account.username);
        // Followers and the read report are bookkeeping; missing them never costs the posts.
        const report = scraper.readReport;
        const warnings = [
          await saveTwitterFollowers({ account, profile: scraper.profile, repos }),
          report && report.timeline !== 'replies'
            ? 'Replies were not read: the replies tab did not open, so these days\' replies stay unknown.' : null,
        ].filter(Boolean);
        return {
          records,
          ...(warnings.length ? { warning: warnings.join(' ') } : {}),
          // Only once the posts are saved may the read say «these days are known».
          onSaved: () => saveTimelineRead({ account, report, repos }),
        };
      } finally {
        await page.close();
      }
    },
  },

  github: {
    async collect({ account, session, runtime, repos }) {
      const token = runtime.credentials.githubToken(session);
      if (!token) {
        throw Object.assign(new Error(
          `No GitHub token for session "${session}". Run \`npm run nyra -- secrets set github ${session}\`.`,
        ), { code: 'GITHUB_TOKEN_MISSING' });
      }
      const prefix = `${account.username}/`;
      // Persisted baseline wins: it also covers READMEs that never changed yet.
      const readmeShas = {
        ...await repos.signalRepo.getGithubReadmeShas(account.username),
        ...(repos.stateRepo ? await repos.stateRepo.getAll('github_readme', prefix) : {}),
      };
      const scraper = createGithubScraper(token, readmeShas);
      const records = await scraper.scrapeAccount(account.username);
      await repos.stateRepo?.setMany('github_readme',
        Object.entries(scraper.readmeShas).filter(([key, sha]) => key.startsWith(prefix) && sha));
      return { records };
    },
  },

  linkedin: {
    async collect({ account, entry, repos }) {
      const importer = createLinkedinImporter(LINKEDIN.importsDir, {
        sharesFile: entry?.import_file ?? LINKEDIN.sharesFile,
      });
      const history = repos.linkedinImports;
      let result;
      try {
        result = await importer.read(account.username);
      } catch (error) {
        const failed = importer.lastFile;
        if (history && failed?.exists) {
          await history.record({ accountId: account.id, fileName: failed.name, sha256: failed.sha256, bytes: failed.bytes, status: 'failed', error: error.message });
        }
        throw error;
      }
      const { file, posts } = result;

      if (!file.exists) {
        return {
          records: [], keepWatermark: true,
          warning: `No LinkedIn export ${file.name} in ${LINKEDIN.importsDir}. Download it (LinkedIn → Settings → Data privacy → ` +
            `Get a copy of your data → Posts) and run \`npm run nyra -- linkedin import <Shares.csv> --account ${account.username}\`.`,
        };
      }

      // The same export again: nothing new to read.
      const last = await history?.lastImported(account.id);
      if (last && last.sha256 === file.sha256) {
        print(`  → ${file.name} unchanged since ${new Date(last.imported_at).toISOString().slice(0, 10)}; skipped.`, 'system');
        return { records: [] };
      }

      // A post can belong to one account only: rows already owned by another
      // account mean two accounts point at the same export file.
      const owners = history ? await history.foreignOwners(account.id, posts.map(post => post.platform_id).filter(Boolean)) : new Map();
      const records = posts.filter(post => !owners.has(String(post.platform_id)));
      const conflicts = posts.length - records.length;
      const newestPostAt = records.reduce((newest, post) => (post.posted_at && (!newest || post.posted_at > newest) ? post.posted_at : newest), null);

      return {
        records,
        ...(conflicts ? {
          warning: `${conflicts} post(s) in ${file.name} already belong to ${[...new Set(owners.values())].map(u => `linkedin/${u}`).join(', ')}; ` +
            'give each LinkedIn account its own "import_file" in accounts.json.',
        } : {}),
        onSaved: async saved => history?.record({
          accountId: account.id, fileName: file.name, sha256: file.sha256, bytes: file.bytes,
          status: 'imported', rows: posts.length, newPosts: saved, conflicts, newestPostAt,
        }),
      };
    },
  },

  // Nothing to read yet; numbers come from post_metrics_record. The freshness
  // watermark stays, so nothing claims the account was collected.
  threads: {
    async collect() {
      return { records: [], keepWatermark: true };
    },
  },

  discord: {
    async collect({ account, entry, session, runtime, repos, fetchImpl }) {
      const token = runtime.credentials.discordBotToken(session);
      if (!token) {
        throw Object.assign(new Error(
          `No Discord bot token for session "${session}". Run \`npm run nyra -- secrets set discord-bot ${session}\`.`,
        ), { code: 'DISCORD_TOKEN_MISSING' });
      }
      const client = new DiscordClient({ token, ...(fetchImpl ? { fetchImpl } : {}) });
      const channelId = account.username;
      const channel = await client.channel(channelId);
      const lastSeen = await repos.stateRepo?.get('discord_last_id', channelId);

      // First run: the latest page only. Later: everything after the checkpoint.
      const messages = [];
      let after = lastSeen;
      for (let page = 0; page < (lastSeen ? 10 : 1); page++) {
        const batch = await client.messages(channelId, { after: after ?? undefined, limit: 100 });
        messages.push(...batch);
        if (batch.length < 100 || !lastSeen) break;
        after = batch.reduce((max, message) => newerId(max, message.id), after);
      }

      const newest = messages.reduce((max, message) => newerId(max, message.id), lastSeen ?? null);
      const records = messages
        .map(message => messageToSignal(message, {
          channelId, guildId: channel.guild_id, channelName: channel.name, filter: entry?.discord_filter ?? 'questions',
        }))
        .filter(Boolean);
      return {
        records,
        onSaved: async () => {
          if (newest && newest !== lastSeen) await repos.stateRepo?.setMany('discord_last_id', [[channelId, newest]]);
        },
      };
    },
  },

  telegram: {
    async collect({ account, session, runtime, repos }) {
      const startedAt = new Date();
      const since = account.last_scraped_at ?? await repos.postRepo.newestPostDate(account.id, 'telegram');
      print(
        `  -> ${since === null ? `INITIAL harvest (target: ${TELEGRAM.initialPostsPerAccount} posts)` : 'daily top-up'} (polling mode)`,
        'system',
      );
      const scraper = await runtime.telegramScraper(session);
      const stored = await repos.stateRepo?.get('telegram_backfill', account.username);
      const result = await scraper.collect(account.username, {
        since,
        initialLimit: TELEGRAM.initialPostsPerAccount,
        backfill: stored ? JSON.parse(stored) : null,
      });
      // An unread older interval is kept as a checkpoint instead of being
      // skipped when the watermark moves forward.
      if (result.backfill) await repos.stateRepo?.setMany('telegram_backfill', [[account.username, JSON.stringify(result.backfill)]]);
      else if (stored) await repos.stateRepo?.delete('telegram_backfill', account.username);
      const records = result.posts;
      const warnings = [];
      if (result.backfill) {
        warnings.push(`Incomplete: older messages before #${result.backfill.before_id} (since ${result.backfill.since}) ` +
          'exceed TELEGRAM_MAX_PAGES_PER_ACCOUNT and will be read on the next runs.');
      }
      // Audience numbers are a daily snapshot; failing to read them never
      // costs the collected posts.
      const statsWarning = await collectChannelStats({ account, scraper, repos });
      if (statsWarning) warnings.push(statsWarning);
      // last_scraped_at is the polling watermark for Telegram.
      return {
        records,
        scrapedAt: telegramBaselineTimestamp(records, startedAt, since),
        ...(warnings.length ? { warning: warnings.join(' | ') } : {}),
      };
    },
  },
});

/** Throws at import time if the catalog and the adapters drift apart. */
for (const id of PLATFORM_IDS) {
  if (!COLLECTORS[id]) throw new Error(`Platform "${id}" is in the catalog but has no collector.`);
}

/**
 * Store today's subscriber count and invite-link joins of a channel.
 * @returns {Promise<string|null>} a warning when the numbers are incomplete
 */
export async function collectChannelStats({ account, scraper, repos }) {
  if (!repos.channelStats || typeof scraper.channelStats !== 'function') return null;
  try {
    const stats = await scraper.channelStats(account.username);
    await repos.channelStats.saveSnapshot(account.id, stats);
    const links = stats.invites ? `, ${stats.invites.length} invite link(s)` : '';
    print(`  -> audience: ${stats.subscribers ?? '?'} subscriber(s)${links}`, 'data');
    if (!stats.invites_error) return null;
    // Channels the session only reads have no invite links to show: not a problem.
    if (stats.invites_admin_required) {
      print(`  -> invite links skipped: ${stats.invites_error}`, 'system');
      return null;
    }
    return `Invite link stats not read: ${stats.invites_error}`;
  } catch (error) {
    return `Channel stats not read: ${error.errorMessage ?? error.message}`;
  }
}

/**
 * Store today's followers and following of an X profile.
 * @returns {Promise<string|null>} a warning when the numbers were not read
 */
/**
 * How far back a daily X top-up reads: an hour before the previous read of
 * the replies timeline, or — with none yet — the reply routine's 28 local
 * days; never further back than that.
 */
export async function twitterTopUpUntil(account, repos, now = new Date()) {
  const floor = zonedDayStart(addDays(zonedDay(now, REPORTS.timeZone), -27), REPORTS.timeZone);
  const last = await repos.timelineReads?.lastRepliesRead(account.id).catch(() => null);
  if (!last) return floor;
  const until = new Date(last.getTime() - 3_600_000);
  return until > floor ? until : floor;
}

/** Which timeline this X collection read and what stretch of time it saw (after the posts are saved). */
export async function saveTimelineRead({ account, report, repos }) {
  if (!repos.timelineReads || !report) return;
  try {
    await repos.timelineReads.record(account.id, 'twitter', report);
  } catch (error) {
    print(`  -> timeline read not saved: ${error.message}`, 'warning');
  }
}

export async function saveTwitterFollowers({ account, profile, repos }) {
  if (!repos.channelStats) return null;
  if (!profile) return 'Followers not read: X sent no profile counts for this account.';
  try {
    await repos.channelStats.saveSnapshot(account.id, { subscribers: profile.followers, following: profile.following });
    print(`  -> audience: ${profile.followers} follower(s), ${profile.following ?? '?'} following`, 'data');
    return null;
  } catch (error) {
    return `Followers not saved: ${error.message}`;
  }
}

export function telegramBaselineTimestamp(rawPosts, fallback, previousBoundary = null) {
  const latestPostAt = rawPosts.reduce((latest, post) => {
    if (!(post.posted_at instanceof Date)) return latest;
    return latest === null || post.posted_at > latest ? post.posted_at : latest;
  }, null);

  if (previousBoundary) {
    const previous = previousBoundary instanceof Date ? previousBoundary : new Date(previousBoundary);
    if (!Number.isNaN(previous.getTime())) {
      return latestPostAt && latestPostAt > previous ? latestPostAt : fallback;
    }
  }
  return latestPostAt ?? fallback;
}
