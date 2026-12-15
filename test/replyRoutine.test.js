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
import { PostRepository } from '../src/core/teapot/repositories/PostRepository.js';
import { TimelineReadRepository } from '../src/core/teapot/repositories/TimelineReadRepository.js';
import { sequelizeExecutor } from '../src/core/services/sql.js';
import { replyRoutine } from '../src/core/services/ReplyRoutine.js';
import { parseTwitterGraphqlResponse } from '../src/platforms/twitter/twitterGraphqlParser.js';
import { timelineReadReport, enoughCollected } from '../src/platforms/twitter/TwitterScraper.js';
import { COLLECTORS, twitterTopUpUntil } from '../src/platforms/collectors.js';
import { zonedDay } from '../src/shared/zonedDay.js';

const serverPath = fileURLToPath(new URL('../src/core/mcp/start.js', import.meta.url));
const KYIV = 'Europe/Kyiv';
const at = iso => new Date(iso);

function tweet(id, { text = 'x', replyTo = null, replyToName = null, createdAt = 'Mon Dec 14 10:00:00 +0000 2026' } = {}) {
  return {
    __typename: 'Tweet',
    rest_id: id,
    core: { user_results: { result: { legacy: { screen_name: 'Example_Author' } } } },
    legacy: {
      created_at: createdAt, full_text: text, lang: 'en', favorite_count: 0, retweet_count: 0, reply_count: 0,
      ...(replyTo ? { in_reply_to_status_id_str: replyTo, in_reply_to_screen_name: replyToName } : {}),
    },
  };
}
const entry = result => ({ content: { itemContent: { tweet_results: { result } } } });

test('parser: who a reply answers, and the pinned tweet', () => {
  const payload = {
    data: { user: { result: { timeline: { timeline: { instructions: [
      { type: 'TimelinePinEntry', entry: entry(tweet('1', { createdAt: 'Mon Jan 05 10:00:00 +0000 2026' })) },
      { type: 'TimelineAddEntries', entries: [
        entry(tweet('2', { replyTo: '900', replyToName: 'someone_else' })),
        entry(tweet('3', { replyTo: '2', replyToName: 'example_author' })),
        entry(tweet('4')),
      ] },
    ] } } } } },
  };
  const posts = new Map(parseTwitterGraphqlResponse(payload, 'example_author').map(post => [post.platform_id, post]));
  assert.equal(posts.get('1').pinned, true);
  assert.equal(posts.get('2').pinned, undefined);
  // Under someone else's post vs. in the author's own thread.
  assert.equal(posts.get('2').is_reply, true);
  assert.equal(posts.get('2').reply_to, 'someone_else');
  assert.equal(posts.get('3').is_reply, true);
  assert.equal(posts.get('3').reply_to, 'example_author');
  assert.equal(posts.get('4').is_reply, false);
  assert.equal(posts.get('4').reply_to, null);
});

test('scraper: what a read covers, and how far a top-up reads', () => {
  const posts = [
    { platform_id: 'pin', posted_at: at('2026-01-05T10:00:00Z'), pinned: true },
    { platform_id: 'a', posted_at: at('2026-12-15T08:00:00Z') },
    { platform_id: 'b', posted_at: at('2026-12-14T09:00:00Z') },
  ];
  const readAt = at('2026-12-15T09:00:00Z');
  const replies = timelineReadReport(posts, { timeline: 'replies', readAt });
  // The pinned tweet is old and out of order: it must not claim a year of coverage.
  assert.deepEqual(replies, {
    timeline: 'replies', items: 2, oldest_at: at('2026-12-14T09:00:00Z'), newest_at: at('2026-12-15T08:00:00Z'),
    covered_from: at('2026-12-14T09:00:00Z'), read_at: readAt,
  });
  assert.equal(timelineReadReport(posts, { timeline: 'posts', readAt }).covered_from, null, 'Posts only covers no replies');
  assert.equal(timelineReadReport([], { timeline: 'none', readAt }).items, 0);
  assert.equal(timelineReadReport([posts[1]], { timeline: 'replies', readAt, pinnedIds: new Set(['a']) }).items, 0);

  const many = Array.from({ length: 25 }, (_, i) => ({ platform_id: String(i), posted_at: new Date(Date.UTC(2026, 11, 15, 9) - i * 600_000) }));
  assert.equal(enoughCollected(many.slice(0, 10), { target: 20 }), false);
  assert.equal(enoughCollected(many, { target: 20 }), true);
  // A busy day: 25 items in four hours do not reach yesterday, so keep reading…
  assert.equal(enoughCollected(many, { target: 20, until: at('2026-12-14T00:00:00Z'), maxPosts: 200 }), false);
  // …until the cap, or until the reads reach back to `until`.
  assert.equal(enoughCollected(many, { target: 20, until: at('2026-12-14T00:00:00Z'), maxPosts: 25 }), true);
  assert.equal(enoughCollected(many, { target: 20, until: at('2026-12-15T06:00:00Z'), maxPosts: 200 }), true);
  assert.equal(enoughCollected([...many, posts[0]], { target: 20, until: at('2026-12-14T00:00:00Z'), maxPosts: 200 }), false,
    'the pinned tweet does not count as «read back to until»');
});

test('collector: a daily X top-up reads back to the last replies read and records what it read', async () => {
  const now = at('2026-12-15T10:00:00Z');
  const reads = { last: null, recorded: [], async lastRepliesRead() { return this.last; }, async record(id, platform, report) { this.recorded.push({ id, platform, report }); } };
  // No replies read yet: back to the start of the 28 Kyiv days (18 Nov 00:00 Kyiv).
  assert.deepEqual(await twitterTopUpUntil({ id: 1 }, { timelineReads: reads }, now), at('2026-11-17T22:00:00Z'));
  reads.last = at('2026-12-14T06:00:00Z');
  assert.deepEqual(await twitterTopUpUntil({ id: 1 }, { timelineReads: reads }, now), at('2026-12-14T05:00:00Z'));
  reads.last = at('2026-09-01T06:00:00Z');
  assert.deepEqual(await twitterTopUpUntil({ id: 1 }, { timelineReads: reads }, now), at('2026-11-17T22:00:00Z'));

  reads.last = new Date(Date.now() - 86_400_000);
  const made = [];
  const report = { timeline: 'posts', items: 3, oldest_at: null, newest_at: null, covered_from: null, read_at: new Date() };
  const runtime = {
    twitterSession: async () => ({ newPage: async () => ({ close: async () => {} }) }),
    createTwitterScraper: (page, target, options) => {
      made.push({ target, ...options });
      return { profile: null, readReport: report, scrapeAccount: async () => [] };
    },
  };
  const repos = { postRepo: { oldestPostDate: async () => new Date() }, channelStats: null, timelineReads: reads };
  const result = await COLLECTORS.twitter.collect({ account: { id: 7, username: 'example_author', last_scraped_at: new Date() }, session: 'default', runtime, repos });
  assert.equal(made[0].maxPosts, 200);
  assert.deepEqual(made[0].until, new Date(reads.last.getTime() - 3_600_000));
  assert.match(result.warning, /replies tab did not open/);
  assert.equal(reads.recorded.length, 0, 'recorded only after the posts are saved');
  await result.onSaved(0);
  assert.deepEqual(reads.recorded, [{ id: 7, platform: 'twitter', report }]);
});

test('reply routine: Kyiv days, own thread, 28-day edge, unknown days', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eanyra-replies-'));
  const sequelize = new Sequelize({ dialect: 'sqlite', storage: path.join(dir, 'test.sqlite'), logging: false });
  t.after(async () => {
    await sequelize.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const models = registerModels(sequelize);
  await new SchemaMigrator(sequelize).migrate();
  const db = sequelizeExecutor(sequelize);
  const account = await models.Account.create({ platform: 'twitter', username: 'Example_Author' });
  const posts = new PostRepository(models.Post);
  let n = 0;
  const reply = (iso, replyTo) => ({
    platform: 'twitter', platform_id: `r${++n}`, text: 'reply', posted_at: at(iso), raw_url: null,
    is_reply: true, reply_to: replyTo, scraped_at: at('2026-12-15T06:00:00Z'),
  });
  await posts.saveBatch(account.id, [
    reply('2026-11-17T21:59:00Z', 'someone'),       // Kyiv 17 Nov 23:59 — outside the 28 days
    reply('2026-11-17T22:00:00Z', 'someone'),       // Kyiv 18 Nov 00:00 — the first day
    reply('2026-11-25T12:00:00Z', null),            // target unknown
    reply('2026-12-11T09:00:00Z', 'a'), reply('2026-12-11T10:00:00Z', 'b'), reply('2026-12-11T11:00:00Z', 'c'),
    reply('2026-12-13T12:00:00Z', 'example_author'), // own thread, other case
    reply('2026-12-13T22:30:00Z', 'someone'),       // UTC 13 Dec, Kyiv 14 Dec 00:30
    { platform: 'twitter', platform_id: 'post1', text: 'a post', posted_at: at('2026-12-12T09:00:00Z'), raw_url: null, scraped_at: new Date() },
  ]);
  // A later DOM-only read of a reply knows no target: it must not erase it.
  await posts.saveBatch(account.id, [{ ...reply('2026-12-11T09:00:00Z', null), platform_id: 'r4' }]);
  assert.equal((await db.get("SELECT reply_to FROM posts WHERE platform_id = 'r4'")).reply_to, 'a');

  const reads = new TimelineReadRepository(db);
  // Replies timeline read this morning, seen without gaps back to 10 Dec 00:00 UTC (Kyiv 02:00).
  await reads.record(account.id, 'twitter', { timeline: 'replies', items: 40, oldest_at: at('2026-12-10T00:00:00Z'),
    newest_at: at('2026-12-15T05:00:00Z'), covered_from: at('2026-12-10T00:00:00Z'), read_at: at('2026-12-15T06:00:00Z') });
  // On 1 Dec the replies tab did not open: only Posts were read.
  await reads.record(account.id, 'twitter', { timeline: 'posts', items: 20, oldest_at: null, newest_at: null,
    covered_from: null, read_at: at('2026-12-01T06:00:00Z') });

  const routine = await replyRoutine(db, { accountId: account.id, username: 'Example_Author', timeZone: KYIV, now: at('2026-12-15T10:00:00Z') });
  const day = date => routine.per_day.find(entry => entry.date === date);
  assert.equal(routine.from_day, '2026-11-18');
  assert.equal(routine.to_day, '2026-12-15');
  assert.equal(routine.per_day.length, 28);
  assert.equal(routine.per_day[0].date, '2026-12-15', 'newest first');

  assert.deepEqual(day('2026-11-18'), { date: '2026-11-18', replies: 1, own_thread: 0, unknown_target: 0, status: 'replied', complete: false });
  assert.equal(day('2026-11-17'), undefined);
  assert.deepEqual(day('2026-12-14'), { date: '2026-12-14', replies: 1, own_thread: 0, unknown_target: 0, status: 'replied', complete: true });
  assert.deepEqual(day('2026-12-13'), { date: '2026-12-13', replies: 0, own_thread: 1, unknown_target: 0, status: 'none' });
  assert.deepEqual(day('2026-12-12'), { date: '2026-12-12', replies: 0, own_thread: 0, unknown_target: 0, status: 'none' });
  assert.equal(day('2026-12-11').replies, 3);
  assert.equal(day('2026-12-11').complete, true);
  assert.equal(day('2026-12-10').reason, 'partly_collected', 'read from 02:00 Kyiv only');
  assert.equal(day('2026-11-30').reason, 'replies_tab_not_opened', 'the next morning\'s read fell back to Posts');
  assert.equal(day('2026-12-01').reason, 'replies_tab_not_opened');
  assert.equal(day('2026-11-25').reason, 'reply_target_unknown');
  assert.equal(day('2026-11-20').reason, 'not_collected');
  assert.deepEqual(day('2026-12-15'), { date: '2026-12-15', replies: 0, own_thread: 0, unknown_target: 0, status: 'unknown', reason: 'day_not_over' });

  assert.deepEqual(routine.summary, {
    days_with_replies: 3, days_without_replies: 2, days_unknown: 23,
    replies_to_others: 5, own_thread_replies: 1, unknown_target_replies: 1, average_per_known_day: 1,
  });
  assert.deepEqual(routine.target, { days_with_replies: 20, of_days: 28, met: false, missing: 17 });
});

test('twitter_reply_routine over MCP: per account, today in Kyiv', { timeout: 60000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eanyra-replies-mcp-'));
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
  await fs.writeFile(accountsPath, JSON.stringify([{ username: 'example_x', platform: 'twitter' }]));
  const context = path.join(dir, 'context');
  await fs.mkdir(path.join(context, 'personas'), { recursive: true });
  await fs.mkdir(path.join(context, 'projects'), { recursive: true });
  await fs.writeFile(path.join(context, 'personas', 'example-brand.yaml'), 'accounts: ["twitter/example_x"]\nprojects: []\n');
  assert.deepEqual((await new UserContextRepository(models, context, accountsPath).sync()).errors, []);
  const account = await models.Account.findOne({ where: { platform: 'twitter', username: 'example_x' } })
    ?? await models.Account.create({ platform: 'twitter', username: 'example_x' });
  const postedAt = new Date(Date.now() - 60_000);
  await new PostRepository(models.Post).saveBatch(account.id, [{
    platform: 'twitter', platform_id: 'm1', text: 'reply', posted_at: postedAt, raw_url: null,
    is_reply: true, reply_to: 'someone', scraped_at: new Date(),
  }]);
  await sequelize.close();

  const env = { ...process.env, INSTANCE_DIR: dir, DB_PATH: storage, DATA_DIR: dir, ACCOUNTS_CONFIG_PATH: accountsPath,
    CONTEXT_DIR: context, MCP_TRANSPORT: 'stdio', REPORT_TIMEZONE: '', TELEGRAM_BOT_TOKEN: '', TELEGRAM_API_ID: '0',
    TELEGRAM_API_HASH: '', TELEGRAM_SESSION: '', GITHUB_TOKEN: '' };
  const client = new Client({ name: 'replies', version: '1.0' });
  closers.push(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath], cwd: os.tmpdir(), env, stderr: 'pipe' }));
  const result = await client.callTool({ name: 'twitter_reply_routine', arguments: { persona: 'example-brand' } });
  assert.ok(!result.isError, result.content[0].text);
  const body = JSON.parse(result.content[0].text);
  assert.equal(body.count, 1);
  const [profile] = body.profiles;
  assert.equal(profile.account, 'twitter/example_x');
  assert.equal(profile.persona, 'example-brand');
  assert.equal(profile.time_zone, KYIV);
  assert.equal(profile.per_day.length, 28);
  const today = profile.per_day.find(entry => entry.date === zonedDay(postedAt, KYIV));
  assert.equal(today.replies, 1);
  assert.equal(today.status, 'replied');
  assert.equal(profile.summary.days_with_replies, 1);
  assert.ok(body.unknown_reasons.replies_tab_not_opened);
});
