import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Sequelize } from 'sequelize';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { registerModels } from '../src/core/teapot/models/index.js';
import { SchemaMigrator } from '../src/core/teapot/SchemaMigrator.js';
import { UserContextRepository } from '../src/core/teapot/repositories/UserContextRepository.js';

const serverPath = fileURLToPath(new URL('../src/core/mcp/start.js', import.meta.url));

test('LinkedIn post analytics: snapshots in time per draft, demographics, tests, and content_performance_get', { timeout: 60000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eanyra-post-analytics-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers) await close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const storage = path.join(dir, 'test.sqlite');
  const sequelize = new Sequelize({ dialect: 'sqlite', storage, logging: false });
  const models = registerModels(sequelize);
  await new SchemaMigrator(sequelize).migrate();
  const accountsPath = path.join(dir, 'accounts.json');
  await fs.writeFile(accountsPath, JSON.stringify([{ username: 'example_in', platform: 'linkedin' }]));
  const context = path.join(dir, 'context');
  await fs.mkdir(path.join(context, 'personas'), { recursive: true });
  await fs.mkdir(path.join(context, 'projects'), { recursive: true });
  await fs.writeFile(path.join(context, 'personas', 'example-public.yaml'), 'accounts: ["linkedin/example_in"]\nprojects: []\n');
  assert.deepEqual((await new UserContextRepository(models, context, accountsPath).sync()).errors, []);
  await sequelize.close();

  const env = { ...process.env, INSTANCE_DIR: dir, DB_PATH: storage, DATA_DIR: dir, ACCOUNTS_CONFIG_PATH: accountsPath,
    CONTEXT_DIR: context, MCP_TRANSPORT: 'stdio', TELEGRAM_PUBLISH_TRANSPORT: 'bot', TELEGRAM_BOT_TOKEN: '',
    TELEGRAM_API_ID: '0', TELEGRAM_API_HASH: '', TELEGRAM_SESSION: '', GITHUB_TOKEN: '' };
  const client = new Client({ name: 'post-analytics', version: '1.0' });
  closers.push(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath], cwd: os.tmpdir(), env, stderr: 'pipe' }));
  const raw = (name, args) => client.callTool({ name, arguments: args });
  const call = async (name, args) => {
    const result = await raw(name, args);
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const error = async (name, args) => {
    const result = await raw(name, args);
    assert.equal(result.isError, true, `${name} should fail`);
    return result.content[0].text;
  };

  const carousel = await call('draft_create', { platform: 'linkedin', account: 'example_in', text: 'Example carousel post.' });
  const plain = await call('draft_create', { platform: 'linkedin', account: 'example_in', text: 'Example text post.' });
  const hour = 3_600_000;
  const publishedAt = new Date(Date.now() - 8 * 24 * hour);
  const at = hours => new Date(publishedAt.getTime() + hours * hour).toISOString();

  // The first snapshot marks the draft published (no URL needed) and sets its publish time, format and test.
  const first = await call('post_analytics_record', {
    draft_id: carousel.id, captured_at: at(12), published_at: publishedAt.toISOString(), format: 'document',
    test_variable: 'hashtags', test_value: 'none',
    impressions: 54, members_reached: 36, out_of_network_pct: 85, reactions: 8, comments: 0, reposts: 0, saves: 0, sends: 0,
    profile_viewers: 0, followers_gained: 1,
    demographics: [
      { dimension: 'seniority', value: 'Senior', percent: 31 },
      { dimension: 'company_size', value: '2-10 employees', percent: 19 },
      { dimension: 'industry', value: 'IT Services', percent: 19 },
    ],
  });
  assert.equal(first.draft.status, 'published');
  assert.equal(first.draft.post_format, 'document');
  assert.deepEqual(first.draft.test, { variable: 'hashtags', value: 'none' });
  assert.equal(first.draft.published_at, publishedAt.toISOString());
  assert.equal(first.count, 1);
  assert.equal(first.latest.age_hours, 12);
  assert.equal(first.latest.engagement, 8);
  assert.equal(first.latest.engagement_rate, 0.1481);
  assert.deepEqual(first.latest.demographics.map(row => [row.dimension, row.value, row.percent]),
    [['seniority', 'Senior', 31], ['company_size', '2-10 employees', 19], ['industry', 'IT Services', 19]]);

  // A later snapshot is added, not overwritten.
  const week = await call('post_analytics_record', { draft_id: carousel.id, captured_at: at(7 * 24), impressions: 310, reactions: 21, comments: 3 });
  assert.equal(week.count, 2);
  assert.deepEqual(week.snapshots.map(snapshot => snapshot.impressions), [54, 310]);
  assert.deepEqual([week.change.impressions, week.change.reactions, week.change.members_reached], [256, 13, null]);
  assert.equal((await call('post_analytics_get', { draft_id: carousel.id })).snapshots[0].demographics.length, 3);
  assert.equal((await call('draft_get', { id: carousel.id })).analytics_snapshots, 2);

  await call('post_analytics_record', {
    draft_id: plain.id, captured_at: at(7 * 24), published_at: at(1), format: 'text', test_variable: 'hashtags', test_value: '3 tags',
    impressions: 120, reactions: 6,
  });

  assert.match(await error('post_analytics_record', { draft_id: carousel.id }), /at least one number/);
  assert.match(await error('post_analytics_record', { draft_id: carousel.id, captured_at: new Date(Date.now() + 2 * hour).toISOString(), impressions: 1 }), /future/);
  assert.match(await error('post_analytics_record', { draft_id: carousel.id, out_of_network_pct: 140 }), /out_of_network_pct|100/);
  assert.match(await error('post_analytics_record', { draft_id: carousel.id, impressions: 1, demographics: [{ dimension: 'seniority', value: ' ' }] }), /demographics\[1\]/);
  assert.match(await error('post_analytics_record', { draft_id: plain.id, published_at: new Date().toISOString(), captured_at: at(2), impressions: 1 }), /after captured_at/);

  const performance = await call('content_performance_get', { days: 30 });
  assert.deepEqual(performance.analytics.map(entry => [entry.id, entry.impressions, entry.snapshots]).sort(), [[carousel.id, 310, 2], [plain.id, 120, 1]].sort());
  assert.deepEqual(performance.not_yet_collected, [], 'drafts with entered analytics are not "not yet collected"');
  assert.deepEqual(Object.keys(performance.analytics_by_test.hashtags).sort(), ['3 tags', 'none']);
  assert.equal(performance.analytics_by_test.hashtags.none.median_impressions, 310);
  assert.deepEqual(performance.analytics_by_format.document.drafts, [carousel.id]);
});
