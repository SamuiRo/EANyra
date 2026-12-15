import assert from 'node:assert/strict';
import test from 'node:test';
import { Sequelize } from 'sequelize';

import { registerModels } from '../src/core/teapot/models/index.js';
import { SchemaMigrator } from '../src/core/teapot/SchemaMigrator.js';
import { ContentService } from '../src/core/services/ContentService.js';
import { sequelizeExecutor } from '../src/core/services/sql.js';
import { ProfileMetricsRepository, PROFILE_METRIC_KEYS, profileMetricKeys } from '../src/core/teapot/repositories/ProfileMetricsRepository.js';
import { validateAccounts } from '../src/config/accountConfig.js';
import { PROFILE_METRIC_PLATFORMS, profileMetrics } from '../src/platforms/catalog.js';

const ACCOUNTS = [
  { platform: 'linkedin', username: 'example-brand' },
  { platform: 'threads', username: 'example.brand' },
  { platform: 'threads', username: 'example_hidden' },
  { platform: 'twitter', username: 'example_brand' },
];
const persona = (slug, accounts, extra = {}) => ({
  slug, name: slug, disclosure: 'public', linked_to: [], projects: [], voice: {}, bio: {}, platforms: {}, accounts, ...extra,
});
const PERSONAS = [
  persona('example-brand', [
    { platform: 'linkedin', username: 'example-brand' }, { platform: 'threads', username: 'example.brand' },
    { platform: 'twitter', username: 'example_brand' },
  ]),
  persona('example-hidden', [{ platform: 'threads', username: 'example_hidden' }], { disclosure: 'isolated' }),
];
const NOW = new Date('2026-12-15T12:00:00Z');

async function setup(t) {
  const sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false });
  t.after(() => sequelize.close());
  registerModels(sequelize);
  const migrator = new SchemaMigrator(sequelize);
  await migrator.migrate();
  const db = sequelizeExecutor(sequelize);
  const content = new ContentService(db, {
    loadAccounts: async () => validateAccounts(ACCOUNTS), loadPersonas: async () => PERSONAS,
    loadGlobalContext: async () => ({ projects: [] }), now: () => NOW,
  });
  return { sequelize, migrator, db, content };
}

test('which profile numbers a platform has is in the platform catalog, each with its window', () => {
  assert.deepEqual(PROFILE_METRIC_PLATFORMS, ['linkedin', 'threads']);
  assert.deepEqual(PROFILE_METRIC_KEYS, ['search_appearances', 'profile_views', 'profile_views_7d', 'post_impressions', 'followers', 'connections']);
  assert.deepEqual([profileMetrics('linkedin').profile_views.window_days, profileMetrics('linkedin').profile_views_7d.window_days], [90, 7]);
  assert.deepEqual(profileMetricKeys('threads'), ['followers', 'views_7d', 'views_30d']);
  assert.deepEqual(profileMetrics('linkedin').search_appearances, { label: 'Search appearances in the past 7 days', window_days: 7 });
  assert.equal(profileMetrics('linkedin').followers.window_days, null, 'a count at that moment');
  assert.equal(profileMetrics('twitter'), null, 'X followers are collected, not entered');
  assert.deepEqual(profileMetricKeys('twitter'), []);
});

test('the migration copies LinkedIn numbers from profile_metrics and leaves that table as it was', async t => {
  const { sequelize, migrator, db } = await setup(t);
  await db.run("INSERT INTO accounts (username, platform, is_active, is_archived, created_at, updated_at) VALUES ('example-brand', 'linkedin', 1, 0, ?, ?)", [NOW.toISOString(), NOW.toISOString()]);
  const { id } = await db.get("SELECT id FROM accounts WHERE platform = 'linkedin'");
  await db.run(`INSERT INTO profile_metrics (account_id, day, search_appearances, profile_views, post_impressions, followers, connections, note, recorded_at)
    VALUES (?, '2026-12-01', 40, NULL, 900, 100, 300, 'example start', ?), (?, '2026-12-08', 55, 12, NULL, 104, NULL, NULL, ?)`,
  [id, NOW.toISOString(), id, NOW.toISOString()]);
  // Run the migration again as on a database that had only profile_metrics.
  await sequelize.query("DELETE FROM schema_migrations WHERE name = '20261217_profile_metric_values'");
  await sequelize.query('DROP TABLE profile_metric_values');
  assert.deepEqual(await migrator.migrate(), ['20261217_profile_metric_values']);

  const repo = new ProfileMetricsRepository(db);
  const history = await repo.history(id, '2026-11-01', PROFILE_METRIC_KEYS);
  assert.deepEqual(history, [
    { day: '2026-12-01', search_appearances: 40, profile_views: null, profile_views_7d: null, post_impressions: 900, followers: 100, connections: 300, note: 'example start' },
    { day: '2026-12-08', search_appearances: 55, profile_views: 12, profile_views_7d: null, post_impressions: null, followers: 104, connections: null, note: null },
  ]);
  assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM profile_metrics')).n), 2, 'the old table keeps its rows');
  assert.deepEqual(await migrator.migrate(), [], 'nothing runs twice');
});

test('profile numbers of any catalog platform are entered by persona, account or platform', async t => {
  const { content } = await setup(t);
  // The persona has profile numbers on LinkedIn and Threads, so the platform is needed.
  await assert.rejects(content.recordProfileMetrics({ persona: 'example-brand', metrics: { followers: 1 } }),
    /Several profile-number accounts: name one of linkedin\/example-brand, threads\/example.brand/);

  const first = await content.recordProfileMetrics({ persona: 'example-brand', platform: 'threads', day: '2026-12-01', metrics: { followers: 12, views_7d: 300 }, note: 'example start' });
  assert.deepEqual([first.account, first.platform, first.persona, first.updated], ['threads/example.brand', 'threads', 'example-brand', false]);
  assert.deepEqual(first.entry, { day: '2026-12-01', followers: 12, views_7d: 300, views_30d: null, note: 'example start', recorded_at: NOW.toISOString() });

  // The platform comes from the account prefix; the same day again keeps the other numbers and the note.
  const again = await content.recordProfileMetrics({ account: 'threads/example.brand', day: '2026-12-01', metrics: { views_30d: 900 } });
  assert.equal(again.updated, true);
  assert.deepEqual([again.entry.followers, again.entry.views_7d, again.entry.views_30d, again.entry.note], [12, 300, 900, 'example start']);

  // LinkedIn's fields at the top level still work (linkedin_profile_metrics_record).
  const linkedin = await content.recordProfileMetrics({ platform: 'linkedin', followers: 104, search_appearances: 55 });
  assert.deepEqual([linkedin.account, linkedin.entry.day, linkedin.entry.followers, linkedin.entry.connections], ['linkedin/example-brand', '2026-12-15', 104, null]);
  // Profile viewers over 7 days sit next to the 90-day number; one does not touch the other.
  const week = await content.recordProfileMetrics({ platform: 'linkedin', day: '2026-12-15', profile_views: 40, profile_views_7d: 0 });
  assert.deepEqual([week.entry.profile_views, week.entry.profile_views_7d, week.entry.followers], [40, 0, 104]);
  const generic = await content.recordProfileMetrics({ account: 'linkedin/example-brand', day: '2026-12-15', metrics: { profile_views_7d: 6 } });
  assert.deepEqual([generic.entry.profile_views, generic.entry.profile_views_7d], [40, 6]);

  await assert.rejects(content.recordProfileMetrics({ account: 'threads/example.brand', metrics: { search_appearances: 5 } }),
    /Unknown threads profile number "search_appearances"\. Threads has: followers \(Followers\), views_7d/);
  await assert.rejects(content.recordProfileMetrics({ account: 'threads/example.brand', metrics: {} }), /at least one number: followers/);
  await assert.rejects(content.recordProfileMetrics({ account: 'threads/example.brand', metrics: { followers: 1.5 } }), /followers must be a whole number/);
  await assert.rejects(content.recordProfileMetrics({ account: 'twitter/example_brand', metrics: { followers: 1 } }), /twitter has no hand-entered profile numbers/);
  await assert.rejects(content.recordProfileMetrics({ platform: 'linkedin', account: 'threads/example.brand', metrics: { followers: 1 } }), /not a linkedin account/);
  await assert.rejects(content.recordProfileMetrics({ account: 'example.brand', metrics: { followers: 1 } }), /Name the platform/);
  await assert.rejects(content.recordProfileMetrics({ account: 'threads/example_unknown', metrics: { followers: 1 } }), /not a configured account/);
  await assert.rejects(content.recordProfileMetrics({ account: 'threads/example_hidden', metrics: { followers: 1 } }), /must be named/);
  await assert.rejects(content.recordProfileMetrics({ account: 'threads/example.brand', day: '2026-12-16', metrics: { followers: 1 } }), /future/);
  const hidden = await content.recordProfileMetrics({ persona: 'example-hidden', metrics: { followers: 3 } });
  assert.equal(hidden.account, 'threads/example_hidden');
});
