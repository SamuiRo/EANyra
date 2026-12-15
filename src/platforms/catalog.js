/**
 * Single source of truth for platform metadata.
 *
 * Dependency-free so configuration, validation, CLI and MCP schemas can import
 * it without loading platform implementations. Collection code lives in
 * platforms/collectors.js and must cover every id listed here.
 *
 *   output       where collected records go: posts (published content) or signals
 *   session      secret kind that holds this platform's login, or null
 *   collection   short description of how data is obtained
 *   publishing   'auto' (agent may publish after approval), 'manual' (drafts only)
 *   metrics      'manual' when post numbers are entered by hand (post_metrics_record)
 *   text         post text length: { limit, hard } — hard limits are refused,
 *                soft ones only warn (drafts, versions, the web UI counter)
 *   profileMetrics  profile numbers the author reads on the platform's own
 *                dashboard and enters by hand (profile_metrics_record):
 *                key → { label, window_days } where window_days is the period
 *                the number covers (7 = "past 7 days") or null for a count at
 *                that moment (followers). A new metric is a new key here.
 */

const metric = (label, windowDays = null) => Object.freeze({ label, window_days: windowDays });

export const PLATFORM_CATALOG = Object.freeze({
  twitter: Object.freeze({
    id: 'twitter', displayName: 'Twitter / X', output: 'posts', session: 'twitter',
    collection: 'Playwright browser, one isolated context per login', publishing: 'manual',
    text: Object.freeze({ limit: 280, hard: false }),
  }),
  github: Object.freeze({
    id: 'github', displayName: 'GitHub', output: 'signals', session: 'github',
    collection: 'REST API with a personal access token', publishing: null,
  }),
  linkedin: Object.freeze({
    id: 'linkedin', displayName: 'LinkedIn', output: 'posts', session: null,
    collection: 'CSV data export import', publishing: 'manual',
    text: Object.freeze({ limit: 3000, hard: false }),
    // As the profile dashboard shows them.
    profileMetrics: Object.freeze({
      search_appearances: metric('Search appearances in the past 7 days', 7),
      profile_views:      metric('Profile viewers in the past 90 days', 90),
      profile_views_7d:   metric('Profile viewers in the past 7 days', 7),
      post_impressions:   metric('Post impressions in the past 7 days', 7),
      followers:          metric('Followers'),
      connections:        metric('Connections'),
    }),
  }),
  telegram: Object.freeze({
    id: 'telegram', displayName: 'Telegram', output: 'posts', session: 'telegram',
    collection: 'MTProto polling with a user session', publishing: 'auto',
    text: Object.freeze({ limit: 4096, hard: true }),
  }),
  threads: Object.freeze({
    id: 'threads', displayName: 'Threads', output: 'posts', session: null,
    collection: 'No collector yet: post numbers are entered by hand (post_metrics_record)', publishing: 'manual',
    metrics: 'manual', text: Object.freeze({ limit: 500, hard: true }),
    // Threads Insights.
    profileMetrics: Object.freeze({
      followers: metric('Followers'),
      views_7d:  metric('Views in the past 7 days (Insights)', 7),
      views_30d: metric('Views in the past 30 days (Insights)', 30),
    }),
  }),
  discord: Object.freeze({
    id: 'discord', displayName: 'Discord', output: 'signals', session: 'discord-bot',
    collection: 'Bot reads configured channels over REST (questions and feedback)', publishing: null,
  }),
});

export const PLATFORM_IDS = Object.freeze(Object.keys(PLATFORM_CATALOG));

/** Platforms whose collection needs a stored login ("session" in accounts.json). */
export const SESSION_PLATFORMS = Object.freeze(PLATFORM_IDS.filter(id => PLATFORM_CATALOG[id].session));

/** Platforms a draft can be written for (they publish posts). */
export const DRAFT_PLATFORMS = Object.freeze(PLATFORM_IDS.filter(id => PLATFORM_CATALOG[id].output === 'posts'));

/** Platforms whose post numbers are entered by hand. */
export const MANUAL_METRICS_PLATFORMS = Object.freeze(PLATFORM_IDS.filter(id => PLATFORM_CATALOG[id].metrics === 'manual'));

/** Platforms whose profile numbers are entered by hand (profile_metrics_record). */
export const PROFILE_METRIC_PLATFORMS = Object.freeze(PLATFORM_IDS.filter(id => PLATFORM_CATALOG[id].profileMetrics));

/** A platform's hand-entered profile metrics: key → { label, window_days }, or null. */
export function profileMetrics(id) {
  return PLATFORM_CATALOG[id]?.profileMetrics ?? null;
}

/** The post text length of a platform: { limit, hard } or null (no limit known). */
export function textLimit(id) {
  return PLATFORM_CATALOG[id]?.text ?? null;
}

export function platformInfo(id) {
  const info = PLATFORM_CATALOG[id];
  if (!info) throw new Error(`Unknown platform: "${id}". Valid options: ${PLATFORM_IDS.join(', ')}`);
  return info;
}
