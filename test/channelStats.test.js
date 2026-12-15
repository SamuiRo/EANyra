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
import { ChannelStatsRepository } from '../src/core/teapot/repositories/ChannelStatsRepository.js';
import { sequelizeExecutor } from '../src/core/services/sql.js';
import { readChannelStats } from '../src/platforms/telegram/TelegramChannelStats.js';
import { COLLECTORS } from '../src/platforms/collectors.js';

const serverPath = fileURLToPath(new URL('../src/core/mcp/start.js', import.meta.url));

// Minimal GramJS stand-ins: each request class records its arguments.
const request = name => class { constructor(args) { this.name = name; this.args = args; } };
const Api = {
  channels: { GetFullChannel: request('full') },
  messages: { GetAdminsWithInvites: request('admins'), GetExportedChatInvites: request('invites') },
};
const invite = (link, usage, extra = {}) => ({ link, usage, title: null, requested: 0, revoked: false, date: 1_700_000_000, ...extra });
// The normalized shape readChannelStats returns and the repository stores.
const link = (url, joins, title, createdAt = new Date('2026-01-01T00:00:00Z')) => ({ link: url, title, joins, requested: 0, revoked: false, created_at: createdAt });

function fakeClient({ admins, invites, adminError } = {}) {
  const calls = [];
  return {
    calls,
    getInputEntity: async channel => ({ peer: channel }),
    async invoke(req) {
      calls.push(req);
      if (req.name === 'full') return { fullChat: { participantsCount: 42 } };
      if (req.name === 'admins') {
        if (adminError) throw Object.assign(new Error(adminError), { errorMessage: adminError });
        return { admins };
      }
      return { invites: invites(req.args) };
    },
  };
}

test('channel stats read the subscriber count and every invite link of every admin', async () => {
  const page = Array.from({ length: 100 }, (_, i) => invite(`https://t.me/+p${i}`, 1));
  const client = fakeClient({
    admins: [{ adminId: 1, invitesCount: 101, revokedInvitesCount: 1 }, { adminId: 2, invitesCount: 0, revokedInvitesCount: 0 }],
    invites: ({ adminId, revoked, offsetLink }) => {
      assert.equal(adminId, 1, 'admins without links are not queried');
      if (revoked) return [invite('https://t.me/+old', 3, { revoked: true, title: 'example-old' })];
      return offsetLink ? [invite('https://t.me/+bio', 7, { title: 'example-bio', requested: 2 })] : page;
    },
  });
  const stats = await readChannelStats(client, 'example_channel', { Api });
  assert.equal(stats.subscribers, 42);
  assert.equal(stats.invites.length, 102);
  const bio = stats.invites.find(entry => entry.title === 'example-bio');
  assert.deepEqual({ ...bio, created_at: undefined }, {
    link: 'https://t.me/+bio', title: 'example-bio', joins: 7, requested: 2, revoked: false, created_at: undefined,
  });
  assert.ok(bio.created_at instanceof Date);
  assert.equal(stats.invites.find(entry => entry.revoked).joins, 3);
  const second = client.calls.filter(call => call.name === 'invites' && call.args.offsetLink);
  assert.equal(second.length, 1, 'a full page continues from its last link');
  assert.equal(second[0].args.offsetLink, 'https://t.me/+p99');
});

test('without admin rights the subscriber count is still returned', async () => {
  const stats = await readChannelStats(fakeClient({ adminError: 'CHAT_ADMIN_REQUIRED' }), 'example_channel', { Api });
  assert.equal(stats.subscribers, 42);
  assert.equal(stats.invites, null);
  assert.equal(stats.invites_admin_required, true);
  assert.match(stats.invites_error, /admin rights/);
});

async function database(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eanyra-audience-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers) await close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const storage = path.join(dir, 'test.sqlite');
  const sequelize = new Sequelize({ dialect: 'sqlite', storage, logging: false });
  const models = registerModels(sequelize);
  await new SchemaMigrator(sequelize).migrate();
  closers.push(() => sequelize.close());
  return { dir, storage, sequelize, models, closers, db: sequelizeExecutor(sequelize) };
}

test('snapshots keep one row per day: a second run the same day replaces it', async t => {
  const { models, db } = await database(t);
  const account = await models.Account.create({ username: 'example_channel', platform: 'telegram' });
  const repo = new ChannelStatsRepository(db);
  const day = iso => new Date(`${iso}T12:00:00Z`);
  await repo.saveSnapshot(account.id, { subscribers: 10, invites: [link('L1', 1, 'example-bio')] }, day('2026-11-25'));
  await repo.saveSnapshot(account.id, { subscribers: 12, invites: [link('L1', 2, 'example-bio')] }, day('2026-11-26'));
  await repo.saveSnapshot(account.id, { subscribers: 13, invites: [link('L1', 4, 'example-bio')] }, day('2026-11-26'));
  assert.deepEqual(await repo.subscriberHistory(account.id), [
    { day: '2026-11-25', subscribers: 10 }, { day: '2026-11-26', subscribers: 13 },
  ]);
  assert.deepEqual((await repo.inviteHistory(account.id)).map(row => [row.day, row.joins]), [['2026-11-25', 1], ['2026-11-26', 4]]);
  assert.equal((await repo.latestInvites(account.id))[0].joins, 4);
});

test('Telegram collection stores the audience snapshot; a failure costs no posts', async t => {
  const { models, db } = await database(t);
  const account = (await models.Account.create({ username: 'example_channel', platform: 'telegram' })).toJSON();
  const channelStats = new ChannelStatsRepository(db);
  const post = { platform_id: '1', text: 'hello', posted_at: new Date() };
  const repos = { postRepo: { newestPostDate: async () => null }, stateRepo: null, channelStats };
  const scraper = statsFn => ({ collect: async () => ({ posts: [post], backfill: null }), channelStats: statsFn });

  const ok = await COLLECTORS.telegram.collect({
    account, session: 'default', repos,
    runtime: { telegramScraper: async () => scraper(async () => ({ subscribers: 5, invites: [link('L1', 2, 'example-bio')] })) },
  });
  assert.equal(ok.records.length, 1);
  assert.equal(ok.warning, undefined);
  assert.equal((await channelStats.latestSubscribers(account.id)).subscribers, 5);

  const readOnly = await COLLECTORS.telegram.collect({
    account, session: 'default', repos,
    runtime: { telegramScraper: async () => scraper(async () => ({ subscribers: 6, invites: null, invites_admin_required: true, invites_error: 'x' })) },
  });
  assert.equal(readOnly.warning, undefined, 'a channel the session only reads is not a problem');

  const failed = await COLLECTORS.telegram.collect({
    account, session: 'default', repos,
    runtime: { telegramScraper: async () => scraper(async () => { throw new Error('FLOOD_WAIT_30'); }) },
  });
  assert.equal(failed.records.length, 1);
  assert.match(failed.warning, /Channel stats not read: FLOOD_WAIT_30/);
});

test('X collection stores followers and following; missing counts cost no posts', async t => {
  const { models, db } = await database(t);
  const account = (await models.Account.create({ username: 'example_x', platform: 'twitter' })).toJSON();
  const channelStats = new ChannelStatsRepository(db);
  const post = { platform_id: '1', text: 'hello', posted_at: new Date() };
  const repos = { postRepo: { oldestPostDate: async () => null }, channelStats };
  const runtime = profile => ({
    twitterSession: async () => ({ newPage: async () => ({ close: async () => {} }) }),
    createTwitterScraper: () => ({ profile: null, async scrapeAccount() { this.profile = profile; return [post]; } }),
  });

  const ok = await COLLECTORS.twitter.collect({ account, session: 'default', repos, runtime: runtime({ followers: 120, following: 45 }) });
  assert.equal(ok.records.length, 1);
  assert.equal(ok.warning, undefined);
  const latest = await channelStats.latestSubscribers(account.id);
  assert.deepEqual([latest.subscribers, latest.following], [120, 45]);
  assert.deepEqual((await channelStats.followerHistory(account.id)).map(row => [row.followers, row.following]), [[120, 45]]);

  const missing = await COLLECTORS.twitter.collect({ account, session: 'default', repos, runtime: runtime(null) });
  assert.equal(missing.records.length, 1);
  assert.match(missing.warning, /Followers not read/);
  assert.equal((await channelStats.latestSubscribers(account.id)).subscribers, 120, 'the last snapshot stays');
});

test('telegram_channel_stats shows subscribers and invite-link joins, per persona and isolated', { timeout: 60000 }, async t => {
  const { dir, storage, sequelize, models, closers, db } = await database(t);
  const accounts = [
    { username: 'example_public_channel', platform: 'telegram' },
    { username: 'example_hidden_channel', platform: 'telegram' },
    { username: 'example_public_x', platform: 'twitter' },
    { username: 'example_hidden_x', platform: 'twitter' },
  ];
  const accountsPath = path.join(dir, 'accounts.json');
  await fs.writeFile(accountsPath, JSON.stringify(accounts));
  const context = path.join(dir, 'context');
  await fs.mkdir(path.join(context, 'personas'), { recursive: true });
  await fs.mkdir(path.join(context, 'projects'), { recursive: true });
  await fs.writeFile(path.join(context, 'personas', 'example-public.yaml'), 'accounts: ["telegram/example_public_channel", "twitter/example_public_x"]\nprojects: []\n');
  await fs.writeFile(path.join(context, 'personas', 'example-hidden.yaml'),
    'disclosure: isolated\naccounts: ["telegram/example_hidden_channel", "twitter/example_hidden_x"]\nprojects: []\n');
  assert.deepEqual((await new UserContextRepository(models, context, accountsPath).sync()).errors, []);

  const repo = new ChannelStatsRepository(db);
  const today = new Date();
  const daysAgo = n => new Date(today.getTime() - n * 86_400_000);
  const pub = await models.Account.create(accounts[0]);
  const hidden = await models.Account.create(accounts[1]);
  const old = daysAgo(60);
  await repo.saveSnapshot(pub.id, { subscribers: 10, invites: [link('https://t.me/+bio', 3, 'example-bio', old), link('https://t.me/+other', 1, 'example-other', old)] }, daysAgo(3));
  await repo.saveSnapshot(pub.id, { subscribers: 21, invites: [link('https://t.me/+bio', 9, 'example-bio', old), link('https://t.me/+other', 2, 'example-other', old)] }, today);
  await repo.saveSnapshot(hidden.id, { subscribers: 99, invites: [] }, today);
  const publicX = await models.Account.create(accounts[2]);
  const hiddenX = await models.Account.create(accounts[3]);
  await repo.saveSnapshot(publicX.id, { subscribers: 100, following: 50 }, daysAgo(40));
  await repo.saveSnapshot(publicX.id, { subscribers: 110, following: 52 }, daysAgo(6));
  await repo.saveSnapshot(publicX.id, { subscribers: 125, following: 51 }, today);
  await repo.saveSnapshot(hiddenX.id, { subscribers: 7, following: 3 }, today);
  await sequelize.close();
  closers.length = 0;

  const env = { ...process.env, INSTANCE_DIR: dir, DB_PATH: storage, DATA_DIR: dir, ACCOUNTS_CONFIG_PATH: accountsPath,
    CONTEXT_DIR: context, MCP_TRANSPORT: 'stdio', TELEGRAM_PUBLISH_TRANSPORT: 'bot', TELEGRAM_BOT_TOKEN: '',
    TELEGRAM_API_ID: '0', TELEGRAM_API_HASH: '', TELEGRAM_SESSION: '', GITHUB_TOKEN: '' };
  const client = new Client({ name: 'audience', version: '1.0' });
  closers.push(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath], cwd: os.tmpdir(), env, stderr: 'pipe' }));
  const call = async args => JSON.parse((await client.callTool({ name: 'telegram_channel_stats', arguments: args })).content[0].text);

  const all = await call({});
  assert.deepEqual(all.channels.map(channel => channel.account), ['telegram/example_public_channel']);
  assert.doesNotMatch(JSON.stringify(all), /hidden/);
  const [channel] = all.channels;
  assert.equal(channel.persona, 'example-public');
  assert.equal(channel.subscribers, 21);
  assert.equal(channel.subscribers_change, 11);
  assert.equal(channel.history.length, 2);
  assert.equal(channel.invite_joins_total, 11);

  const bio = await call({ persona: 'example-public', link_title: 'EXAMPLE-BIO' });
  assert.deepEqual(bio.channels[0].invite_links.map(link => [link.title, link.joins, link.joins_in_window]), [['example-bio', 9, 6]]);

  const named = await call({ persona: 'example-hidden' });
  assert.equal(named.channels[0].subscribers, 99);
  assert.equal((await call({ account: 'telegram/example_hidden_channel' })).count, 0, 'an explicit account does not unlock an isolated persona');
  // X profiles never show up among Telegram channels.
  assert.doesNotMatch(JSON.stringify(named), /_x\b/);

  const x = async args => JSON.parse((await client.callTool({ name: 'twitter_profile_stats', arguments: args })).content[0].text);
  const profiles = await x({});
  assert.deepEqual(profiles.profiles.map(profile => profile.account), ['twitter/example_public_x']);
  const [profile] = profiles.profiles;
  assert.equal(profile.persona, 'example-public');
  assert.deepEqual([profile.followers, profile.following, profile.followers_change, profile.following_change], [125, 51, 15, -1]);
  assert.deepEqual(profile.history.map(entry => [entry.followers, entry.following]), [[110, 52], [125, 51]]);
  const week = await x({ account: '@example_public_x', days: 7 });
  assert.equal(week.profiles[0].followers_change, 15);
  assert.equal((await x({ account: 'twitter/example_hidden_x' })).count, 0, 'an explicit account does not unlock an isolated persona');
  assert.equal((await x({ persona: 'example-hidden' })).profiles[0].followers, 7);
});

test('LinkedIn profile numbers are entered by hand per day and read back with history, per persona and isolated', { timeout: 60000 }, async t => {
  const { dir, storage, sequelize, models, closers } = await database(t);
  const accounts = [
    { username: 'example_public_in', platform: 'linkedin' },
    { username: 'example_hidden_in', platform: 'linkedin' },
    { username: 'example.public', platform: 'threads' },
  ];
  const accountsPath = path.join(dir, 'accounts.json');
  await fs.writeFile(accountsPath, JSON.stringify(accounts));
  const context = path.join(dir, 'context');
  await fs.mkdir(path.join(context, 'personas'), { recursive: true });
  await fs.mkdir(path.join(context, 'projects'), { recursive: true });
  await fs.writeFile(path.join(context, 'personas', 'example-public.yaml'), 'accounts: ["linkedin/example_public_in", "threads/example.public"]\nprojects: []\n');
  await fs.writeFile(path.join(context, 'personas', 'example-hidden.yaml'), 'disclosure: isolated\naccounts: ["linkedin/example_hidden_in"]\nprojects: []\n');
  assert.deepEqual((await new UserContextRepository(models, context, accountsPath).sync()).errors, []);
  await sequelize.close();
  closers.length = 0;

  const env = { ...process.env, INSTANCE_DIR: dir, DB_PATH: storage, DATA_DIR: dir, ACCOUNTS_CONFIG_PATH: accountsPath,
    CONTEXT_DIR: context, MCP_TRANSPORT: 'stdio', TELEGRAM_PUBLISH_TRANSPORT: 'bot', TELEGRAM_BOT_TOKEN: '',
    TELEGRAM_API_ID: '0', TELEGRAM_API_HASH: '', TELEGRAM_SESSION: '', GITHUB_TOKEN: '' };
  const client = new Client({ name: 'linkedin-profile', version: '1.0' });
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
  const day = n => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

  // With the isolated profile hidden there is one LinkedIn account, so it may be omitted.
  const first = await call('linkedin_profile_metrics_record', { day: day(20), search_appearances: 40, followers: 100, connections: 300, note: 'example start' });
  assert.equal(first.account, 'linkedin/example_public_in');
  assert.equal(first.persona, 'example-public');
  assert.equal(first.updated, false);
  await call('linkedin_profile_metrics_record', { account: 'linkedin/example_public_in', day: day(6), search_appearances: 55, followers: 104 });
  // The same day again: given numbers change, the others stay.
  const partial = await call('linkedin_profile_metrics_record', { account: 'example_public_in', day: day(6), profile_views: 12 });
  assert.equal(partial.updated, true);
  assert.deepEqual([partial.entry.search_appearances, partial.entry.profile_views, partial.entry.followers], [55, 12, 104]);

  assert.match(await error('linkedin_profile_metrics_record', { account: 'linkedin/example_public_in' }), /at least one number/);
  assert.match(await error('linkedin_profile_metrics_record', { account: 'linkedin/example_public_in', day: day(-2), followers: 1 }), /future/);
  assert.match(await error('linkedin_profile_metrics_record', { account: 'linkedin/example_public_in', day: '14.12.2026', followers: 1 }), /YYYY|like 2026/);
  assert.match(await error('linkedin_profile_metrics_record', { account: 'linkedin/example_public_in', followers: -1 }), /followers/);
  assert.match(await error('linkedin_profile_metrics_record', { account: 'linkedin/example_unknown_in', followers: 1 }), /not a configured account/);
  assert.match(await error('linkedin_profile_metrics_record', { account: 'linkedin/example_hidden_in', followers: 1 }), /must be named/);
  await call('linkedin_profile_metrics_record', { persona: 'example-hidden', followers: 9 });

  const all = await call('linkedin_profile_stats', {});
  assert.deepEqual(all.profiles.map(profile => profile.account), ['linkedin/example_public_in']);
  assert.doesNotMatch(JSON.stringify(all), /hidden/);
  const [profile] = all.profiles;
  assert.deepEqual(profile.latest.search_appearances, { value: 55, day: day(6) });
  assert.deepEqual(profile.latest.connections, { value: 300, day: day(20) });
  assert.equal(profile.latest.post_impressions, null);
  assert.deepEqual([profile.change.search_appearances, profile.change.followers, profile.change.profile_views], [15, 4, null]);
  assert.deepEqual(profile.history.map(entry => entry.day), [day(20), day(6)]);
  assert.equal(profile.history[0].note, 'example start');

  const week = await call('linkedin_profile_stats', { account: 'example_public_in', days: 7 });
  assert.deepEqual(week.profiles[0].history.map(entry => entry.day), [day(6)]);
  assert.equal(week.profiles[0].change.followers, null, 'one entry in the window has no change');
  assert.equal((await call('linkedin_profile_stats', { account: 'linkedin/example_hidden_in' })).count, 0);
  assert.equal((await call('linkedin_profile_stats', { persona: 'example-hidden' })).profiles[0].latest.followers.value, 9);

  // Profile viewers over 7 days: a number of its own, next to the 90-day one.
  await call('linkedin_profile_metrics_record', { account: 'example_public_in', day: day(6), profile_views_7d: 0 });
  const viewers = (await call('linkedin_profile_stats', { account: 'example_public_in' })).profiles[0];
  assert.deepEqual(viewers.history.at(-1).profile_views_7d, 0);
  assert.deepEqual(viewers.history.at(-1).profile_views, 12, 'the 90-day number stays');
  assert.equal(viewers.history[0].profile_views_7d, null);
  await call('profile_metrics_record', { account: 'linkedin/example_public_in', day: day(1), metrics: { profile_views_7d: 7 } });
  const viaGeneric = (await call('profile_metrics_get', { account: 'linkedin/example_public_in' })).profiles[0];
  assert.deepEqual([viaGeneric.latest.profile_views_7d.value, viaGeneric.change.profile_views_7d], [7, 7]);

  // The same numbers through the tools for any platform, next to Threads.
  const threads = await call('profile_metrics_record', { account: 'threads/example.public', day: day(3), metrics: { followers: 48, views_7d: 1200 } });
  assert.deepEqual([threads.platform, threads.persona, threads.entry.followers, threads.entry.views_30d], ['threads', 'example-public', 48, null]);
  await call('profile_metrics_record', { persona: 'example-public', platform: 'threads', metrics: { followers: 53 } });
  assert.match(await error('profile_metrics_record', { account: 'threads/example.public', metrics: { connections: 1 } }), /Unknown threads profile number/);
  assert.match(await error('profile_metrics_record', { account: 'threads/example.public', metrics: { followers: -1 } }), /followers|>=0|greater/i);

  const mine = await call('profile_metrics_get', { persona: 'example-public' });
  assert.deepEqual(mine.profiles.map(entry => entry.account), ['linkedin/example_public_in', 'threads/example.public']);
  assert.deepEqual(Object.keys(mine.metrics), ['linkedin', 'threads']);
  assert.equal(mine.metrics.threads.views_7d.window_days, 7);
  const threadsProfile = mine.profiles.find(entry => entry.platform === 'threads');
  assert.deepEqual([threadsProfile.latest.followers.value, threadsProfile.change.followers, threadsProfile.history.length], [53, 5, 2]);
  assert.deepEqual(mine.profiles[0].latest.search_appearances, { value: 55, day: day(6) }, 'LinkedIn numbers are the same as linkedin_profile_stats');
  const onlyThreads = await call('profile_metrics_get', { platform: 'threads' });
  assert.deepEqual(onlyThreads.profiles.map(entry => entry.account), ['threads/example.public']);
  assert.doesNotMatch(JSON.stringify(await call('profile_metrics_get', {})), /hidden/);
  assert.match(await error('profile_metrics_get', { account: 'twitter/example' }), /no hand-entered profile numbers/);
});
