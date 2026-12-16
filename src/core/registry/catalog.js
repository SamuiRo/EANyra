/**
 * What the resource registry knows by name: platforms, kinds of resource and
 * states. Platforms and kinds are open — any lowercase slug is accepted, so
 * a new one needs no code change; the known ones only get a label and a
 * short mark for the web UI. States are a closed list: they decide what
 * «не задіяно» and «чого бракує» mean.
 */

/** id → { label, mark }; mark is the short sign on the card. */
export const REGISTRY_PLATFORMS = Object.freeze({
  twitter:   { label: 'X (Twitter)', mark: 'X' },
  linkedin:  { label: 'LinkedIn', mark: 'in' },
  telegram:  { label: 'Telegram', mark: 'TG' },
  threads:   { label: 'Threads', mark: '@' },
  discord:   { label: 'Discord', mark: 'DC' },
  github:    { label: 'GitHub', mark: 'GH' },
  instagram: { label: 'Instagram', mark: 'IG' },
  tiktok:    { label: 'TikTok', mark: 'TT' },
  youtube:   { label: 'YouTube', mark: 'YT' },
  reddit:    { label: 'Reddit', mark: 'R' },
  steam:     { label: 'Steam', mark: 'St' },
  twitch:    { label: 'Twitch', mark: 'Tw' },
  facebook:  { label: 'Facebook', mark: 'f' },
  mastodon:  { label: 'Mastodon', mark: 'M' },
  bluesky:   { label: 'Bluesky', mark: 'B' },
  website:   { label: 'Сайт', mark: 'www' },
  domain:    { label: 'Домен', mark: '.' },
  other:     { label: 'Інше', mark: '…' },
});

/** Other spellings people use for a known platform. */
const PLATFORM_ALIASES = Object.freeze({ x: 'twitter', tg: 'telegram', site: 'website', web: 'website', yt: 'youtube', ig: 'instagram', gh: 'github' });

export const REGISTRY_KINDS = Object.freeze({
  account: 'акаунт',
  channel: 'канал',
  group:   'група',
  bot:     'бот',
  app:     'додаток',
  server:  'сервер',
  page:    'сторінка',
  site:    'сайт',
  domain:  'домен',
});

/** The state of a resource or character; also what it is for right now. */
export const REGISTRY_STATUSES = Object.freeze({
  active:   'працює',
  main:     'основний',
  reserved: 'зарезервований',
  spare:    'запасний',
  idea:     'ідея',
  needed:   'треба завести',
  inactive: 'неактивний',
});

/** Held but not put to work: what an agent may suggest using. */
export const UNUSED_STATUSES = Object.freeze(['reserved', 'spare', 'idea']);

const SLUG = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** A platform or kind as a slug: "X" → twitter, "Web Site" → web-site. */
export function registrySlug(value, what) {
  const slug = String(value ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  const known = what === 'platform' ? PLATFORM_ALIASES[slug] ?? slug : slug;
  if (!SLUG.test(known)) {
    throw Object.assign(new Error(`${what} must be a short slug (letters, digits, "-"), e.g. ${what === 'platform' ? 'telegram, youtube, mastodon' : 'bot, channel, newsletter'}.`), { status: 400 });
  }
  return known;
}

export const platformLabel = id => REGISTRY_PLATFORMS[id]?.label ?? id;
export const kindLabel = id => REGISTRY_KINDS[id] ?? id;
