import * as mcpDb from '../db.js';
import { mcpExecutor } from '../../services/sql.js';
import { ChannelStatsRepository, utcDay } from '../../teapot/repositories/ChannelStatsRepository.js';
import { ProfileMetricsRepository, PROFILE_METRIC_KEYS, profileMetricKeys } from '../../teapot/repositories/ProfileMetricsRepository.js';
import { PLATFORM_CATALOG, PROFILE_METRIC_PLATFORMS } from '../../../platforms/catalog.js';
import { personaIndex, personaProperty, personaScopeCondition } from '../personas.js';
import { REPORTS } from '../../../config/app.config.js';
import { replyRoutine, UNKNOWN_REASONS } from '../../services/ReplyRoutine.js';
import { isTimeZone } from '../../../shared/zonedDay.js';

/**
 * src/core/mcp/tools/audience.js
 *
 * telegram_channel_stats — subscriber history of Telegram channels and the
 * joins counted on each named invite link, from the daily snapshots that
 * every Telegram collection (scraper_run platform telegram) stores.
 * twitter_profile_stats — followers and following of X profiles per day,
 * from the snapshot every X collection (scraper_run platform twitter) stores.
 * profile_metrics_get — profile numbers the author entered by hand for any
 * platform (profile_metrics_record), with history and change.
 * linkedin_profile_stats — the same for LinkedIn, in its earlier shape.
 * twitter_reply_routine — on how many local days the author replied under
 * other people's X posts, replies per day, and which days are unknown.
 */

const MS_PER_DAY = 86_400_000;

export function buildAudienceTools({ db = mcpExecutor(mcpDb) } = {}) {
  const stats = new ChannelStatsRepository(db);
  const profileMetrics = new ProfileMetricsRepository(db);
  return [{
    name: 'linkedin_profile_stats',
    description:
      'LinkedIn profile numbers over time: search appearances (past 7 days, the main LinkedIn goal), profile ' +
      'viewers (past 7 days: profile_views_7d, past 90 days: profile_views), post impressions (past 7 days), followers and connections. They are entered by ' +
      'hand (linkedin_profile_metrics_record), so each number shows the day it was last entered; change is the ' +
      'last minus the first entry inside the window. Without persona, profiles of personas that must be named ' +
      'are not returned.',
    inputSchema: {
      type: 'object',
      properties: {
        persona: personaProperty,
        account: { type: 'string', minLength: 1, description: 'Profile username, with or without "linkedin/".' },
        days: { type: 'integer', minimum: 1, maximum: 730, default: 90, description: 'History window in days.' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async handler({ persona, account, days = 90 } = {}, scope) {
      const rows = await platformAccounts(db, 'linkedin', { persona, account, scope });
      const personas = await personaIndex();
      const fromDay = utcDay(new Date(Date.now() - (days - 1) * MS_PER_DAY));
      const profiles = [];
      for (const row of rows) {
        const { latest, change, history, entered } = await profileNumbers(profileMetrics, row.id, fromDay, PROFILE_METRIC_KEYS);
        profiles.push({
          account: `linkedin/${row.username}`,
          persona: personas.get(`linkedin/${row.username}`) ?? personas.get(`linkedin/${row.username.toLowerCase()}`) ?? null,
          latest,
          change,
          history,
          ...(entered ? {} : { note: 'Nothing entered yet: ask the author for the numbers and use linkedin_profile_metrics_record.' }),
        });
      }
      return {
        days, from_day: fromDay, count: profiles.length, profiles,
        ...(profiles.length ? {} : { note: 'No LinkedIn numbers entered yet: ask the author for them and use linkedin_profile_metrics_record.' }),
      };
    },
  }, {
    name: 'profile_metrics_get',
    description:
      'Profile numbers entered by hand (profile_metrics_record) over time, for any platform that has them: ' +
      PROFILE_METRIC_PLATFORMS.map(platform => `${platform} (${profileMetricKeys(platform).join(', ')})`).join(', ') + '. ' +
      'metrics describes each number (label; window_days = the period it covers, null = a count at that moment). ' +
      'Each latest value shows the day it was entered; change is the last minus the first entry inside the window; ' +
      'history has one entry per day. Filter by persona, platform or account. Without persona, profiles of personas ' +
      'that must be named are not returned.',
    inputSchema: {
      type: 'object',
      properties: {
        persona: personaProperty,
        platform: { type: 'string', enum: PROFILE_METRIC_PLATFORMS },
        account: { type: 'string', minLength: 1, description: 'Profile as "platform/username" (or a username with platform).' },
        days: { type: 'integer', minimum: 1, maximum: 730, default: 90, description: 'History window in days.' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async handler({ persona, platform, account, days = 90 } = {}, scope) {
      const prefix = account?.match(/^([a-z]+)\//i)?.[1]?.toLowerCase() ?? null;
      if (prefix && platform && prefix !== platform) throw new Error(`account ${account} is not a ${platform} account.`);
      const only = platform ?? prefix;
      if (only && !PROFILE_METRIC_PLATFORMS.includes(only)) {
        throw new Error(`${only} has no hand-entered profile numbers. Platforms that have: ${PROFILE_METRIC_PLATFORMS.join(', ')}.`);
      }
      const platforms = only ? [only] : PROFILE_METRIC_PLATFORMS;
      const personas = await personaIndex();
      const fromDay = utcDay(new Date(Date.now() - (days - 1) * MS_PER_DAY));
      const profiles = [];
      for (const name of platforms) {
        const keys = profileMetricKeys(name);
        for (const row of await platformAccounts(db, name, { persona, account, scope })) {
          const { latest, change, history, entered } = await profileNumbers(profileMetrics, row.id, fromDay, keys);
          profiles.push({
            account: `${name}/${row.username}`, platform: name,
            persona: personas.get(`${name}/${row.username}`) ?? personas.get(`${name}/${row.username.toLowerCase()}`) ?? null,
            latest, change, history,
            ...(entered ? {} : { note: 'Nothing entered yet: ask the author for the numbers and use profile_metrics_record.' }),
          });
        }
      }
      return {
        days, from_day: fromDay,
        metrics: Object.fromEntries(platforms.map(name => [name, PLATFORM_CATALOG[name].profileMetrics])),
        count: profiles.length, profiles,
        ...(profiles.length ? {} : { note: 'No profile numbers entered yet: ask the author for them and use profile_metrics_record.' }),
      };
    },
  }, {
    name: 'twitter_profile_stats',
    description:
      'Audience numbers of X (Twitter) profiles: followers and following today, per day, and their change in the ' +
      'window. A snapshot is stored once per day by X collection (scraper_run with platform twitter or the persona); ' +
      'for fresh numbers run it first. Without persona, profiles of personas that must be named are not returned.',
    inputSchema: {
      type: 'object',
      properties: {
        persona: personaProperty,
        account: { type: 'string', minLength: 1, description: 'Profile username, with or without "twitter/" or "@".' },
        days: { type: 'integer', minimum: 1, maximum: 365, default: 30, description: 'History window in days.' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async handler({ persona, account, days = 30 } = {}, scope) {
      const rows = await platformAccounts(db, 'twitter', { persona, account, scope });
      const personas = await personaIndex();
      const fromDay = utcDay(new Date(Date.now() - (days - 1) * MS_PER_DAY));
      const profiles = [];
      for (const row of rows) {
        const latest = await stats.latestSubscribers(row.id);
        const history = await stats.followerHistory(row.id, fromDay);
        // First and last known value inside the window.
        const change = field => {
          const values = history.map(entry => entry[field]).filter(value => value !== null);
          return values.length ? values.at(-1) - values[0] : null;
        };
        profiles.push({
          account: `twitter/${row.username}`,
          persona: personas.get(`twitter/${row.username}`) ?? personas.get(`twitter/${row.username.toLowerCase()}`) ?? null,
          followers: latest?.subscribers ?? null,
          following: latest?.following ?? null,
          as_of: latest?.day ?? null,
          followers_change: change('followers'),
          following_change: change('following'),
          history,
          ...(latest ? {} : { note: 'No snapshot yet: run scraper_run with platform twitter.' }),
        });
      }
      return { days, from_day: fromDay, count: profiles.length, profiles };
    },
  }, {
    name: 'twitter_reply_routine',
    description:
      'The X reply routine: per local day (REPORT_TIMEZONE, default Europe/Kyiv) how many replies the author wrote ' +
      'under other people\'s posts, on how many of the last N days (default 28) there was at least one, the average ' +
      'per day, and whether the target (default 20 days) is met. Replies in the author\'s own thread do not count. ' +
      'A day is "replied", "none" (an X collection read the replies timeline across the whole day and found none) or ' +
      '"unknown" with a reason (replies tab did not open, not collected, partly collected, reply target unknown, day ' +
      'not over) — unknown is never zero. Data come from X collection (scraper_run with platform twitter); run it ' +
      'first for fresh numbers. Without persona, profiles of personas that must be named are not returned.',
    inputSchema: {
      type: 'object',
      properties: {
        persona: personaProperty,
        account: { type: 'string', minLength: 1, description: 'Profile username, with or without "twitter/" or "@".' },
        days: { type: 'integer', minimum: 1, maximum: 90, default: 28, description: 'Window in local days, today included.' },
        target_days: { type: 'integer', minimum: 1, maximum: 90, default: 20, description: 'Days with replies the routine asks for.' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async handler({ persona, account, days = 28, target_days: targetDays = 20 } = {}, scope) {
      if (!isTimeZone(REPORTS.timeZone)) throw new Error(`REPORT_TIMEZONE "${REPORTS.timeZone}" is not a time zone (e.g. Europe/Kyiv).`);
      const rows = await platformAccounts(db, 'twitter', { persona, account, scope });
      const personas = await personaIndex();
      const profiles = [];
      for (const row of rows) {
        const routine = await replyRoutine(db, {
          accountId: row.id, username: row.username, days, targetDays: Math.min(targetDays, days), timeZone: REPORTS.timeZone,
        });
        profiles.push({
          account: `twitter/${row.username}`,
          persona: personas.get(`twitter/${row.username}`) ?? personas.get(`twitter/${row.username.toLowerCase()}`) ?? null,
          ...routine,
        });
      }
      return { count: profiles.length, unknown_reasons: UNKNOWN_REASONS, profiles };
    },
  }, {
    name: 'telegram_channel_stats',
    description:
      'Audience numbers of Telegram channels: subscribers today and per day, and the joins counted on each ' +
      'named invite link (title, cumulative joins, joins in the window, pending join requests). Snapshots are ' +
      'stored once per day by Telegram collection (scraper_run with platform telegram or the persona); for fresh ' +
      'numbers run it first. Invite links are only readable for channels the collecting session administers. ' +
      'Without persona, channels of personas that must be named are not returned.',
    inputSchema: {
      type: 'object',
      properties: {
        persona: personaProperty,
        account: { type: 'string', minLength: 1, description: 'Channel username, with or without "telegram/".' },
        link_title: { type: 'string', minLength: 1, description: 'Only invite links with this title (case-insensitive).' },
        days: { type: 'integer', minimum: 1, maximum: 365, default: 30, description: 'History window in days.' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async handler({ persona, account, link_title, days = 30 } = {}, scope) {
      const accounts = await platformAccounts(db, 'telegram', { persona, account, scope });
      const personas = await personaIndex();
      const fromDay = utcDay(new Date(Date.now() - (days - 1) * MS_PER_DAY));
      const wanted = link_title?.trim().toLowerCase();

      const channels = [];
      for (const row of accounts) {
        const latest = await stats.latestSubscribers(row.id);
        const history = await stats.subscriberHistory(row.id, fromDay);
        const inviteRows = await stats.inviteHistory(row.id, fromDay);
        const links = (await stats.latestInvites(row.id))
          .filter(invite => !wanted || (invite.title ?? '').toLowerCase() === wanted)
          .map(invite => describeInvite(invite, inviteRows.filter(entry => entry.link === invite.link), fromDay));
        const first = history.find(entry => entry.subscribers !== null);
        channels.push({
          account: `telegram/${row.username}`,
          persona: personas.get(`telegram/${row.username}`) ?? personas.get(`telegram/${row.username.toLowerCase()}`) ?? null,
          subscribers: latest?.subscribers ?? null,
          as_of: latest?.day ?? null,
          subscribers_change: first && latest?.subscribers != null && latest.day >= fromDay
            ? latest.subscribers - first.subscribers : null,
          history,
          invite_links: links,
          invite_joins_total: links.reduce((sum, link) => sum + link.joins, 0),
          ...(latest ? {} : { note: 'No snapshot yet: run scraper_run with platform telegram.' }),
        });
      }
      return { days, from_day: fromDay, count: channels.length, channels };
    },
  }];
}

/** Accounts of one platform, narrowed to a username and the persona scope. */
/** Latest value, change in the window and per-day history of hand-entered profile numbers. */
async function profileNumbers(repo, accountId, fromDay, keys) {
  const latest = await repo.latest(accountId, keys);
  const history = await repo.history(accountId, fromDay, keys);
  const change = {};
  for (const key of keys) {
    const values = history.map(entry => entry[key]).filter(value => value !== null);
    change[key] = values.length > 1 ? values.at(-1) - values[0] : null;
  }
  return { latest, change, history, entered: Object.values(latest).some(Boolean) };
}

async function platformAccounts(db, platform, { persona, account, scope }) {
  const conds = ['a.platform = ?'];
  const params = [platform];
  if (account) {
    conds.push('LOWER(a.username) = LOWER(?)');
    params.push(account.replace(new RegExp(`^${platform}/`, 'i'), '').replace(/^@/, ''));
  }
  const filter = await personaScopeCondition({ persona, scope });
  if (filter) {
    conds.push(filter.sql);
    params.push(...filter.params);
  }
  return db.all(`SELECT a.id, a.username FROM accounts a WHERE ${conds.join(' AND ')} ORDER BY a.username`, params);
}

/** Joins are cumulative per link; the window delta starts at 0 for links created inside it. */
function describeInvite(invite, rows, fromDay) {
  const createdInWindow = invite.created_at && utcDay(invite.created_at) >= fromDay;
  const baseline = createdInWindow ? 0 : rows[0]?.joins ?? null;
  return {
    title: invite.title ?? null,
    link: invite.link,
    joins: invite.joins,
    joins_in_window: baseline === null ? null : invite.joins - baseline,
    requested: invite.requested,
    revoked: Boolean(invite.revoked),
    created_at: invite.created_at ?? null,
    last_seen: invite.day,
    history: rows.map(entry => ({ day: entry.day, joins: entry.joins })),
  };
}
