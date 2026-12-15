import assert from 'node:assert/strict';
import test from 'node:test';
import { Sequelize } from 'sequelize';

import { registerModels } from '../src/core/teapot/models/index.js';
import { SchemaMigrator } from '../src/core/teapot/SchemaMigrator.js';
import { PostRepository } from '../src/core/teapot/repositories/PostRepository.js';
import { ContentService } from '../src/core/services/ContentService.js';
import { sequelizeExecutor } from '../src/core/services/sql.js';
import { linkPublishedDrafts } from '../src/core/services/draftLinks.js';
import { validateAccounts } from '../src/config/accountConfig.js';
import { DRAFT_PLATFORMS, textLimit } from '../src/platforms/catalog.js';

const ACCOUNTS = [
  { platform: 'twitter', username: 'example_brand' },
  { platform: 'twitter', username: 'example_alt' },
  { platform: 'threads', username: 'example.brand' },
  { platform: 'linkedin', username: 'example-brand' },
  { platform: 'telegram', username: 'example_archived', archive: true },
  { platform: 'threads', username: 'example_other' },
];

const persona = (slug, accounts, extra = {}) => ({
  slug, name: slug, disclosure: 'public', linked_to: [], projects: [], voice: {}, bio: {}, platforms: {}, accounts, ...extra,
});

const PERSONAS = [
  persona('example-brand', [
    { platform: 'twitter', username: 'example_brand' }, { platform: 'twitter', username: 'example_alt' },
    { platform: 'threads', username: 'example.brand' }, { platform: 'linkedin', username: 'example-brand' },
    { platform: 'telegram', username: 'example_archived' },
  ], { platforms: { threads: { length: 'up to 500 characters', style: 'conversational, link in the body is fine' } } }),
  persona('example-other', [{ platform: 'threads', username: 'example_other' }]),
];

async function service(t) {
  const sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false });
  t.after(() => sequelize.close());
  const models = registerModels(sequelize);
  await new SchemaMigrator(sequelize).migrate();
  const db = sequelizeExecutor(sequelize);
  const content = new ContentService(db, {
    loadAccounts: async () => validateAccounts(ACCOUNTS), loadPersonas: async () => PERSONAS,
    loadGlobalContext: async () => ({ projects: [] }),
  });
  return { db, models, content };
}

test('text limits and draft platforms come from the platform catalog', () => {
  assert.deepEqual(DRAFT_PLATFORMS, ['twitter', 'linkedin', 'telegram', 'threads']);
  assert.deepEqual(textLimit('threads'), { limit: 500, hard: true });
  assert.deepEqual(textLimit('twitter'), { limit: 280, hard: false });
  assert.equal(textLimit('github'), null);
});

test('a version of a draft goes to another account of the same persona and stays linked', async t => {
  const { content } = await service(t);
  const signal = await content.addSignal({ title: 'Example idea', persona: 'example-brand' });
  const x = await content.createDraft({ platform: 'twitter', account: 'example_brand', text: 'Short X post', signal_ids: [signal.id] });
  assert.equal(x.idea_id, x.id);
  assert.equal(x.parent_id, null);
  assert.deepEqual(x.versions, []);

  const targets = x.version_targets.map(entry => `${entry.platform}/${entry.account}`);
  assert.deepEqual(targets, ['twitter/example_alt', 'threads/example.brand', 'linkedin/example-brand'],
    'other accounts of the persona on draft platforms; archived accounts are left out');
  const threadsTarget = x.version_targets.find(entry => entry.platform === 'threads');
  assert.deepEqual(threadsTarget.text_limit, { limit: 500, hard: true });
  assert.equal(threadsTarget.rules.style, 'conversational, link in the body is fine', 'rules come from the persona\'s platforms.<platform>');
  assert.equal(threadsTarget.version, null);

  // The account is optional when the persona has one account on the platform.
  const threads = await content.createDraft({ version_of: x.id, platform: 'threads', text: 'A chattier Threads take, link: https://example.com' });
  assert.deepEqual([threads.persona, threads.account, threads.parent_id, threads.idea_id], ['example-brand', 'example.brand', x.id, x.id]);
  assert.deepEqual(threads.signal_ids, [signal.id], 'signals are inherited');
  assert.deepEqual(threads.versions.map(v => [v.id, v.platform, v.status, v.original, v.parent]), [[x.id, 'twitter', 'draft', true, true]]);

  // A version of a version belongs to the same idea.
  const linkedin = await content.createDraft({ version_of: threads.id, platform: 'linkedin', text: 'A longer LinkedIn take', signal_ids: [] });
  assert.deepEqual([linkedin.parent_id, linkedin.idea_id, linkedin.signal_ids], [threads.id, x.id, []]);

  const parent = await content.getDraft(x.id);
  assert.deepEqual(parent.versions.map(v => [v.id, v.platform, v.status]), [[threads.id, 'threads', 'draft'], [linkedin.id, 'linkedin', 'draft']]);
  assert.deepEqual(parent.version_targets.find(entry => entry.platform === 'threads').version, { id: threads.id, status: 'draft' });

  const listed = await content.listDrafts({ persona: 'example-brand' });
  assert.ok(listed.every(draft => draft.versions.length === 2), 'every draft of the idea lists the two others');
  assert.equal((await content.listDrafts({ persona: 'example-other' })).length, 0);

  // A second X account of the same persona is a valid target too, with the account named.
  const alt = await content.createDraft({ version_of: x.id, platform: 'twitter', account: 'twitter/example_alt', text: 'Same idea, other X account' });
  assert.equal(alt.idea_id, x.id);
});

test('versions that would duplicate, cross personas or break limits are refused', async t => {
  const { db, content } = await service(t);
  const x = await content.createDraft({ platform: 'twitter', account: 'example_brand', text: 'Short X post' });
  const threads = await content.createDraft({ version_of: x.id, platform: 'threads', text: 'Threads take' });

  await assert.rejects(content.createDraft({ version_of: threads.id, platform: 'threads', text: 'again' }),
    new RegExp(`already for threads/example.brand`));
  await assert.rejects(content.createDraft({ version_of: x.id, platform: 'threads', text: 'again' }),
    new RegExp(`already has a threads/example.brand version: draft ${threads.id} \\(draft\\)`));
  await assert.rejects(content.createDraft({ version_of: x.id, platform: 'twitter', text: 'which one?' }),
    /several twitter accounts \(example_brand, example_alt\): pass account/);
  await assert.rejects(content.createDraft({ version_of: x.id, platform: 'threads', account: 'example_other', text: 'x' }),
    /not an account of persona "example-brand"/);
  await assert.rejects(content.createDraft({ version_of: x.id, platform: 'telegram', text: 'x' }),
    /has no telegram account\. A version of draft \d+ can go to: twitter, threads, linkedin/);
  await assert.rejects(content.createDraft({ version_of: x.id, platform: 'linkedin', persona: 'example-other', text: 'x' }),
    /belongs to the persona of draft \d+ \("example-brand"\)/);
  await assert.rejects(content.createDraft({ version_of: x.id, platform: 'github', text: 'x' }), /publishing platforms/);
  await assert.rejects(content.createDraft({ version_of: 999, platform: 'threads', text: 'x' }), /Unknown draft 999/);

  const tooLong = 'x'.repeat(501);
  const linkedin = await content.createDraft({ version_of: x.id, platform: 'linkedin', text: tooLong });
  assert.equal(linkedin.text_limit.limit, 3000);
  await assert.rejects(content.createDraft({ version_of: linkedin.id, platform: 'twitter', account: 'example_alt', text: 'y'.repeat(20_001) }), /longer than/);

  // A discarded version no longer blocks a new one; a discarded draft gets none.
  await content.updateDraft(threads.id, { status: 'discarded' });
  const again = await content.createDraft({ version_of: x.id, platform: 'threads', text: 'Second Threads take' });
  assert.equal(again.idea_id, x.id);
  await assert.rejects(content.createDraft({ version_of: threads.id, platform: 'linkedin', text: 'x' }), /was discarded/);
  assert.deepEqual((await content.getDraft(threads.id)).version_targets, []);

  // A draft without a persona has no other accounts of the same persona.
  await db.run('UPDATE drafts SET persona = NULL WHERE id = ?', [x.id]);
  await assert.rejects(content.createDraft({ version_of: x.id, platform: 'linkedin', text: 'x' }), /belongs to no persona/);
});

test('content_performance_get compares one idea across platforms by vs_median', async t => {
  const { db, models, content } = await service(t);
  const x = await content.createDraft({ platform: 'twitter', account: 'example_brand', text: 'Idea on X' });
  const threads = await content.createDraft({ version_of: x.id, platform: 'threads', text: 'Idea on Threads' });
  const linkedin = await content.createDraft({ version_of: x.id, platform: 'linkedin', text: 'Idea on LinkedIn' });
  const lone = await content.createDraft({ platform: 'twitter', account: 'example_brand', text: 'Another idea' });

  // X: collected posts, the draft's one scores 4 against a median of 2.
  const account = await models.Account.create({ platform: 'twitter', username: 'example_brand' });
  const now = new Date();
  const post = (id, likes) => ({ platform: 'twitter', platform_id: id, text: `post ${id}`, posted_at: now, likes, raw_url: `https://x.com/example_brand/status/${id}`, scraped_at: now });
  await new PostRepository(models.Post).saveBatch(account.id, [post('101', 4), post('102', 1), post('103', 2), post('104', 2)]);
  await content.markPublished(x.id, { url: 'https://x.com/example_brand/status/101' });
  await content.markPublished(lone.id, { url: 'https://x.com/example_brand/status/102' });
  await linkPublishedDrafts(db);
  // Threads: numbers entered by hand; LinkedIn: published, not measured yet.
  await content.recordPostMetrics({ platform: 'threads', account: 'example.brand', url: 'https://www.threads.net/@example.brand/post/DEx1', draft_id: threads.id, likes: 9, views: 400 });
  await content.markPublished(linkedin.id, { url: 'https://www.linkedin.com/feed/update/urn:li:activity:1/' });

  const perf = await content.performance({ persona: 'example-brand' });
  assert.equal(perf.ideas.length, 1, 'only ideas with several published versions');
  const [idea] = perf.ideas;
  assert.equal(idea.idea_id, x.id);
  assert.equal(idea.text, 'Idea on X');
  assert.deepEqual(idea.platforms.sort(), ['linkedin', 'threads', 'twitter']);
  const byPlatform = Object.fromEntries(idea.versions.map(v => [v.platform, v]));
  assert.equal(byPlatform.twitter.vs_median, 2);
  assert.equal(byPlatform.twitter.original, true);
  assert.equal(byPlatform.threads.vs_median, 1, 'the only Threads post is its account\'s median');
  assert.equal(byPlatform.linkedin.measured, false);
  assert.equal(idea.best, x.id);
  assert.match(perf.how_to_read, /ideas compares one idea/);
});
