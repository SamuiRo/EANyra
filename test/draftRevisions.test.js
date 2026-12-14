import assert from 'node:assert/strict';
import test from 'node:test';
import { Sequelize } from 'sequelize';

import { registerModels } from '../src/core/teapot/models/index.js';
import { SchemaMigrator } from '../src/core/teapot/SchemaMigrator.js';
import { ContentService } from '../src/core/services/ContentService.js';
import { sequelizeExecutor } from '../src/core/services/sql.js';
import { validateAccounts } from '../src/config/accountConfig.js';
import { AGENT, AUTHOR } from '../src/core/mcp/toolRegistry.js';

let clock = Date.parse('2026-12-13T10:00:00Z');

async function fixture(t) {
  const sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false });
  t.after(() => sequelize.close());
  registerModels(sequelize);
  await new SchemaMigrator(sequelize).migrate();
  const accounts = validateAccounts([
    { username: 'example_brand', platform: 'twitter' },
    { username: 'example_brand_li', platform: 'linkedin' },
    { username: 'example_hidden', platform: 'twitter' },
  ]);
  const personas = [
    { slug: 'example-brand', name: 'Example Brand', voice: {}, bio: {}, platforms: {}, projects: [],
      accounts: [{ platform: 'twitter', username: 'example_brand' }, { platform: 'linkedin', username: 'example_brand_li' }] },
    { slug: 'example-hidden', name: 'Example Hidden', disclosure: 'isolated', voice: {}, bio: {}, platforms: {}, projects: [],
      accounts: [{ platform: 'twitter', username: 'example_hidden' }] },
  ];
  // Each write gets a later timestamp, so "newest first" is well defined.
  const content = new ContentService(sequelizeExecutor(sequelize), {
    loadAccounts: async () => accounts, loadPersonas: async () => personas, loadGlobalContext: async () => ({ projects: [] }),
    now: () => new Date(clock += 60e3),
  });
  return { sequelize, content };
}

test('every text of a draft is kept: the agent\'s, the author\'s edits and the published one', async t => {
  const { content } = await fixture(t);
  const draft = await content.createDraft({ platform: 'twitter', account: 'example_brand', text: 'We are thrilled to announce v2!' });
  assert.equal(draft.revision_count, 1);
  assert.deepEqual(draft.revisions.map(r => [r.author, r.kind]), [['agent', 'created']]);

  await content.updateDraft(draft.id, { text: 'v2 is out.' }, AUTHOR);
  // The same text again is not a new revision; notes or status alone are not either.
  await content.updateDraft(draft.id, { text: 'v2 is out.', notes: 'short', status: 'approved' }, AUTHOR);
  const published = await content.markPublished(draft.id, { url: 'https://x.com/example_brand/status/1' });
  assert.deepEqual(published.revisions.map(r => [r.author, r.kind, r.text]), [
    ['agent', 'created', 'We are thrilled to announce v2!'],
    ['author', 'edit', 'v2 is out.'],
    ['author', 'published', 'v2 is out.'],
  ]);

  // Text changed through MCP is the agent's; a draft written in the web UI is the author's.
  const second = await content.createDraft({ platform: 'twitter', account: 'example_brand', text: 'First try' });
  assert.equal((await content.updateDraft(second.id, { text: 'Second try' }, AGENT)).revisions[1].author, 'agent');
  const manual = await content.createDraft({ platform: 'twitter', account: 'example_brand', text: 'Mine', created_by: 'user' });
  assert.equal(manual.revisions[0].author, 'author');
});

test('a rejected draft keeps the reason, and only rejected drafts take one', async t => {
  const { content } = await fixture(t);
  const draft = await content.createDraft({ platform: 'twitter', account: 'example_brand', text: 'Game changer!!!' });
  await assert.rejects(content.updateDraft(draft.id, { reason: 'too loud' }, AUTHOR), /status "discarded"/);
  const rejected = await content.updateDraft(draft.id, { status: 'discarded', reason: '  Too loud, no hype words.  ' }, AUTHOR);
  assert.equal(rejected.status, 'discarded');
  assert.equal(rejected.discard_reason, 'Too loud, no hype words.');
  assert.equal((await content.listDrafts({ status: 'discarded' }))[0].discard_reason, 'Too loud, no hype words.');
  // The reason of an already rejected draft can be corrected; restoring the draft clears it.
  assert.equal((await content.updateDraft(draft.id, { reason: 'Hype words.' }, AUTHOR)).discard_reason, 'Hype words.');
  assert.equal((await content.updateDraft(draft.id, { status: 'draft' }, AUTHOR)).discard_reason, undefined);
  await assert.rejects(content.updateDraft(draft.id, { status: 'discarded', reason: 'x'.repeat(2001) }, AUTHOR), /2000/);
});

test('voice samples pair the agent\'s text with the author\'s and list rejections, per persona and platform', async t => {
  const { content } = await fixture(t);
  // Edited, then published: one pair, agent text → the author's final text.
  const edited = await content.createDraft({ platform: 'twitter', account: 'example_brand', text: 'Excited to share our new release!' });
  await content.updateDraft(edited.id, { text: 'New release.' }, AUTHOR);
  await content.updateDraft(edited.id, { text: 'New release: faster sync.' }, AUTHOR);
  await content.markPublished(edited.id, {});
  // The agent revised after feedback, then the author changed it again: the pair is the latest.
  const revised = await content.createDraft({ platform: 'linkedin', account: 'example_brand_li', text: 'Draft A' });
  await content.updateDraft(revised.id, { text: 'Draft A, edited' }, AUTHOR);
  await content.updateDraft(revised.id, { text: 'Draft B' }, AGENT);
  await content.updateDraft(revised.id, { text: 'Draft B, edited' }, AUTHOR);
  // Published unchanged, or never touched by the author: no pair.
  const untouched = await content.createDraft({ platform: 'twitter', account: 'example_brand', text: 'Fine as is' });
  await content.markPublished(untouched.id, {});
  await content.createDraft({ platform: 'twitter', account: 'example_brand', text: 'Waiting' });
  // Rejected with a reason is an anti-example; without a reason it is not.
  const loud = await content.createDraft({ platform: 'twitter', account: 'example_brand', text: 'Huge news!!!' });
  await content.updateDraft(loud.id, { status: 'discarded', reason: 'No exclamation marks.' }, AUTHOR);
  const silent = await content.createDraft({ platform: 'twitter', account: 'example_brand', text: 'Duplicate' });
  await content.updateDraft(silent.id, { status: 'discarded' }, AUTHOR);
  // Another persona's drafts never appear.
  const hidden = await content.createDraft({ platform: 'twitter', account: 'example_hidden', persona: 'example-hidden', text: 'Hidden text' });
  await content.updateDraft(hidden.id, { text: 'Hidden edit' }, AUTHOR);

  const samples = await content.voiceSamples({ persona: 'example-brand' });
  assert.deepEqual(samples.edits.map(e => [e.draft_id, e.agent_text, e.author_text, e.published]), [
    [revised.id, 'Draft B', 'Draft B, edited', false],
    [edited.id, 'Excited to share our new release!', 'New release: faster sync.', true],
  ]);
  assert.deepEqual(samples.rejected.map(r => [r.draft_id, r.text, r.reason]), [[loud.id, 'Huge news!!!', 'No exclamation marks.']]);
  assert.match(samples.how_to_use, /author_text/);

  const twitter = await content.voiceSamples({ persona: 'example-brand', platform: 'twitter' });
  assert.deepEqual(twitter.edits.map(e => e.draft_id), [edited.id]);
  assert.equal((await content.voiceSamples({ persona: 'example-brand', limit: 1 })).edits.length, 1);
  const other = await content.voiceSamples({ persona: 'example-hidden' });
  assert.deepEqual(other.edits.map(e => e.author_text), ['Hidden edit']);
  assert.deepEqual(other.rejected, []);
});

test('the three review actions: send back with a note, approve with an edit, reject with a reason', async t => {
  const { content } = await fixture(t);
  const draft = await content.createDraft({ platform: 'twitter', account: 'example_brand', text: 'We are thrilled to share v3!!!' });
  await assert.rejects(content.reviewDraft(draft.id, { action: 'changes' }), /Say what to change/);
  await assert.rejects(content.reviewDraft(draft.id, { action: 'maybe' }), /action must be one of/);
  await assert.rejects(content.reviewDraft(draft.id, { action: 'changes', note: 'x', text: 'y' }), /only taken with approve/);

  // Needs changes: back to the agent with the note.
  const sent = await content.reviewDraft(draft.id, { action: 'changes', note: 'Less hype, say what changed.' });
  assert.equal(sent.status, 'needs_changes');
  assert.equal(sent.review_feedback, 'Less hype, say what changed.');
  assert.deepEqual(sent.reviews.map(r => [r.action, r.note, r.text]), [['changes', 'Less hype, say what changed.', 'We are thrilled to share v3!!!']]);
  assert.deepEqual((await content.listDrafts({ status: 'needs_changes' })).map(d => d.id), [draft.id]);
  const plan = await content.contentPlan({});
  const item = plan.personas.flatMap(group => group.accounts).find(entry => entry.account === 'twitter/example_brand');
  assert.deepEqual([item.drafts_waiting, item.drafts_need_changes], [0, 1]);

  // The agent's revision goes back to review; the author's own edit does not change the status.
  const revised = await content.updateDraft(draft.id, { text: 'v3: faster sync, smaller install.' }, AGENT);
  assert.equal(revised.status, 'draft');
  assert.equal(revised.review_feedback, undefined, 'feedback is shown only while changes are needed');

  // Approve with an edit: the author's text is a revision, so agent → author is a voice sample.
  const approved = await content.reviewDraft(draft.id, { action: 'approve', text: 'v3: faster sync.', note: 'shorter' });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.text, 'v3: faster sync.');
  assert.deepEqual(approved.revisions.map(r => r.author), ['agent', 'agent', 'author']);
  const samples = await content.voiceSamples({ persona: 'example-brand' });
  assert.deepEqual(samples.edits.map(e => [e.agent_text, e.author_text]), [['v3: faster sync, smaller install.', 'v3: faster sync.']]);
  assert.deepEqual(samples.feedback.map(f => [f.note, f.text]), [['Less hype, say what changed.', 'We are thrilled to share v3!!!']]);

  // Reject with a reason: an anti-example.
  const other = await content.createDraft({ platform: 'twitter', account: 'example_brand', text: 'Big news soon' });
  const rejected = await content.reviewDraft(other.id, { action: 'discard', note: 'Teasers without content.' });
  assert.equal(rejected.status, 'discarded');
  assert.equal(rejected.discard_reason, 'Teasers without content.');
  assert.deepEqual((await content.voiceSamples({ persona: 'example-brand' })).rejected.map(r => r.reason), ['Teasers without content.']);
  await assert.rejects(content.reviewDraft(other.id, { action: 'approve' }), /only open drafts/);
  // Feedback stays with its persona.
  assert.deepEqual((await content.voiceSamples({ persona: 'example-hidden' })).feedback, []);
});

test('a draft keeps an ordered media plan: kind, what it shows, status and file', async t => {
  const { content } = await fixture(t);
  const plain = await content.createDraft({ platform: 'twitter', account: 'example_brand', text: 'No pictures.' });
  assert.deepEqual(plain.media, []);
  assert.equal(plain.media_summary, undefined);

  const draft = await content.createDraft({
    platform: 'linkedin', account: 'example_brand_li', text: 'Five lessons from example-tool.',
    media: [
      { kind: 'slide', description: 'Cover: five lessons' },
      { kind: 'slide', description: 'Lesson 1', status: 'ready', file: 'example-carousel/02.png' },
      { description: 'Screenshot of the dashboard' },
    ],
  });
  assert.deepEqual(draft.media.map(m => [m.position, m.kind, m.status, m.file]), [
    [1, 'slide', 'todo', null], [2, 'slide', 'ready', 'example-carousel/02.png'], [3, 'image', 'todo', null],
  ]);
  assert.deepEqual(draft.media_summary, { total: 3, ready: 1, todo: 2, carousel: true });

  // draft_update replaces the whole list: reorder, mark ready, attach a file.
  const updated = await content.updateDraft(draft.id, { media: [
    { kind: 'slide', description: 'Lesson 1', status: 'ready', file: 'example-carousel/02.png' },
    { kind: 'slide', description: 'Cover: five lessons', status: 'ready', file: 'https://example.com/cover.png' },
  ] }, AUTHOR);
  assert.deepEqual(updated.media.map(m => m.description), ['Lesson 1', 'Cover: five lessons']);
  assert.deepEqual(updated.media_summary, { total: 2, ready: 2, todo: 0, carousel: true });
  assert.equal(updated.revision_count, 1, 'a media change is not a text revision');
  assert.deepEqual((await content.updateDraft(draft.id, { media: [] }, AUTHOR)).media, []);

  await assert.rejects(content.updateDraft(draft.id, { media: [{ description: '  ' }] }), /description says what/);
  await assert.rejects(content.updateDraft(draft.id, { media: [{ kind: 'gif', description: 'x' }] }), /kind must be one of/);
  await assert.rejects(content.updateDraft(draft.id, { media: [{ description: 'x', status: 'done' }] }), /status must be todo or ready/);
  await assert.rejects(content.updateDraft(draft.id, { media: Array.from({ length: 21 }, () => ({ description: 'x' })) }), /at most 20/);
});

test('drafts written before revisions existed get their current text as an imported revision', async t => {
  const sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false });
  t.after(() => sequelize.close());
  registerModels(sequelize);
  const migrator = new SchemaMigrator(sequelize);
  await migrator.migrate();
  // Simulate an instance from before v5.3.0: no revisions for an existing draft.
  await sequelize.query(`INSERT INTO drafts (persona, platform, account, text, status, signal_ids, created_by, created_at, updated_at)
    VALUES ('example-brand', 'twitter', 'example_brand', 'Old text', 'draft', '[]', 'ai', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z')`);
  await sequelize.query("DELETE FROM schema_migrations WHERE name = '20261213_draft_revisions'").catch(() => {});
  await new SchemaMigrator(sequelize).migrate();
  const [rows] = await sequelize.query('SELECT author, kind, text FROM draft_revisions');
  assert.deepEqual(rows, [{ author: 'unknown', kind: 'imported', text: 'Old text' }]);
});
