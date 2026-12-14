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
import {
  parseAccountRef,
  parsePersona,
  assertExclusiveMembership,
  mergePersonaContext,
  legacyIntoPersona,
} from '../src/config/personaConfig.js';

const serverPath = fileURLToPath(new URL('../src/core/mcp/start.js', import.meta.url));
const configured = new Set(['twitter/business', 'twitter/anime_fan', 'telegram/brand_channel']);

test('persona files are validated against accounts.json and their own filename', () => {
  assert.deepEqual(parseAccountRef('Twitter/@Anime_Fan'), { platform: 'twitter', username: 'anime_fan' });
  assert.deepEqual(parseAccountRef('@Anime_Fan', 'twitter'), { platform: 'twitter', username: 'anime_fan' });
  assert.throws(() => parseAccountRef('anime_fan'), /needs a platform/);
  assert.throws(() => parseAccountRef('myspace/x'), /Unsupported platform/);

  const persona = parsePersona({ name: 'Anime', accounts: ['twitter/Anime_Fan'] }, 'anime', configured);
  assert.equal(persona.slug, 'anime');
  assert.deepEqual(persona.projects, [], 'an omitted projects list means none');
  assert.match(persona.warnings.join(), /projects is not set/);
  for (const [data, pattern] of [
    [{ slug: 'other', accounts: ['twitter/anime_fan'] }, /must match the filename/],
    [{ accounts: 'twitter/anime_fan' }, /accounts must be a list/],
    [{ accounts: ['twitter/unknown'] }, /not found in accounts.json/],
    [{ accounts: ['twitter/anime_fan', 'twitter/@Anime_Fan'] }, /listed twice/],
    [{ accounts: ['twitter/anime_fan'], voice: ['casual'] }, /voice must be a mapping/],
    [{ accounts: ['twitter/anime_fan'], projects: 'eanyra' }, /projects must be a list/],
  ]) {
    assert.throws(() => parsePersona(data, 'anime', configured), pattern);
  }
  assert.throws(() => assertExclusiveMembership([
    parsePersona({ accounts: ['twitter/business'] }, 'brand', configured),
    parsePersona({ accounts: ['twitter/business'] }, 'anime', configured),
  ]), /belongs to both "brand" and "anime"/);
  // A new persona may start without accounts (assigned later in the web UI).
  const fresh = parsePersona({ accounts: [] }, 'fresh', configured);
  assert.deepEqual(fresh.accounts, []);
  assert.match(fresh.warnings[0], /accounts is empty/);
});

test('persona context is self-contained (no shared defaults) and limits projects', () => {
  const global = {
    voice: { tone: 'Technical', taboo: ['No unverified facts'] },
    bio: { twitter: { short: 'Builder', full: null }, linkedin: { short: 'Engineer' } },
    platforms: { twitter: { max_length: 280, language: 'uk', style: 'precise' } },
    projects: [{ slug: 'eanyra' }, { slug: 'other' }],
  };
  const anime = parsePersona({
    accounts: ['twitter/anime_fan'], voice: { tone: 'Casual' }, bio: { twitter: { short: 'Anime fan' } },
    platforms: { twitter: { language: 'en' } }, projects: [],
  }, 'anime', configured);
  const merged = mergePersonaContext(global, anime);
  assert.deepEqual(merged.voice, { tone: 'Casual' });
  assert.deepEqual(merged.bio, { twitter: { short: 'Anime fan' } });
  assert.deepEqual(merged.platforms, { twitter: { language: 'en' } });
  assert.deepEqual(merged.projects, []);
  assert.deepEqual(merged.persona.accounts, ['twitter/anime_fan']);

  const brand = parsePersona({ accounts: ['twitter/business'], projects: ['eanyra'] }, 'brand', configured);
  assert.deepEqual(mergePersonaContext(global, brand).projects, [{ slug: 'eanyra' }]);
  const omitted = parsePersona({ accounts: ['twitter/business'] }, 'brand', configured);
  assert.deepEqual(mergePersonaContext(global, omitted).projects, []);
  // A row synced before v4.2 (projects: null) gets no projects either.
  assert.deepEqual(mergePersonaContext(global, { ...omitted, projects: null }).projects, []);

  // One-time carry-over of the old shared files: persona values win, only its platforms.
  const carried = legacyIntoPersona(global, anime);
  assert.deepEqual(carried.voice, { tone: 'Casual', taboo: ['No unverified facts'] });
  assert.deepEqual(carried.bio, { twitter: { short: 'Anime fan', full: null } });
  assert.deepEqual(carried.platforms, { twitter: { max_length: 280, language: 'en', style: 'precise' } });
});

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eanyra-personas-'));
  const storage = path.join(dir, 'test.sqlite');
  const accountsPath = path.join(dir, 'accounts.json');
  const contextDir = path.join(dir, 'context');
  await fs.mkdir(path.join(contextDir, 'personas'), { recursive: true });
  await fs.writeFile(accountsPath, JSON.stringify([
    { username: 'business', platform: 'twitter' },
    { username: 'anime_fan', platform: 'twitter' },
    { username: 'brand_channel', platform: 'telegram' },
  ]));
  await fs.writeFile(path.join(contextDir, 'voice.yaml'), 'tone: "Technical"\ntaboo: ["No unverified facts"]\n');
  const writePersona = (slug, yaml) => fs.writeFile(path.join(contextDir, 'personas', `${slug}.yaml`), yaml);
  await writePersona('brand', 'name: "Brand"\naccounts: ["twitter/business", "telegram/brand_channel"]\n');
  await writePersona('anime', 'name: "Anime"\ntopics: ["anime"]\naccounts: ["twitter/Anime_Fan"]\nvoice:\n  tone: "Casual"\nprojects: []\n');
  await fs.writeFile(path.join(contextDir, 'personas', '_template.yaml'), 'accounts: ["twitter/nobody"]\n');

  const sequelize = new Sequelize({ dialect: 'sqlite', storage, logging: false });
  // Anything holding the database open must close before the directory goes.
  const closers = [];
  t.after(async () => {
    for (const close of closers) await close();
    await sequelize.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const models = registerModels(sequelize);
  await new SchemaMigrator(sequelize).migrate();
  const accounts = await models.Account.bulkCreate([
    { username: 'business', platform: 'twitter' },
    { username: 'anime_fan', platform: 'twitter' },
    { username: 'brand_channel', platform: 'telegram' },
  ]);
  for (const [index, account] of accounts.entries()) {
    await models.Post.create({
      account_id: account.id, platform: account.platform, platform_id: `post-${index}`, text: `Post by ${account.username}`,
    });
  }
  const repo = new UserContextRepository(models, contextDir, accountsPath);
  return { dir, storage, accountsPath, contextDir, models, repo, writePersona, sequelize, closers };
}

test('context sync stores personas, rejects conflicts without partial writes, and removes deleted files', async t => {
  const { repo, models, writePersona, contextDir } = await fixture(t);
  let result = await repo.sync();
  assert.deepEqual(result.errors, []);
  assert.ok(result.updated.includes('persona.brand') && result.updated.includes('persona.anime'));
  assert.deepEqual((await repo.getKey('persona.anime')).accounts, [{ platform: 'twitter', username: 'anime_fan' }]);

  await writePersona('anime', 'accounts: ["twitter/business"]\n');
  result = await repo.sync();
  assert.match(result.errors.join(), /belongs to both/);
  // The stored anime persona is untouched by the invalid edit.
  assert.equal((await repo.getKey('persona.anime')).voice.tone, 'Casual');

  await fs.rm(path.join(contextDir, 'personas', 'anime.yaml'));
  result = await repo.sync();
  assert.deepEqual(result.errors, []);
  assert.equal(await repo.getKey('persona.anime'), null);
  assert.equal(await models.UserContext.count({ where: { key: 'persona.brand' } }), 1);
});

test('MCP resolves a persona from the target account and scopes posts to it', { timeout: 30000 }, async t => {
  const { dir, storage, accountsPath, contextDir, repo, sequelize, closers } = await fixture(t);
  assert.deepEqual((await repo.sync()).errors, []);
  // An agent draft the author edited, and one they rejected with a reason (brand persona).
  const draftSql = `INSERT INTO drafts (persona, platform, account, text, status, signal_ids, discard_reason, created_by, created_at, updated_at)
    VALUES ('brand', 'twitter', 'business', ?, ?, '[]', ?, 'ai', '2026-12-13T10:00:00Z', '2026-12-13T10:00:00Z')`;
  const [editedId] = await sequelize.query(draftSql, { replacements: ['Shipped it.', 'approved', null], type: 'INSERT' });
  await sequelize.query(draftSql, { replacements: ['Huge news!!!', 'discarded', 'No hype.'] });
  await sequelize.query(`INSERT INTO draft_revisions (draft_id, text, author, kind, created_at) VALUES
    (?, 'We are thrilled to ship it!', 'agent', 'created', '2026-12-13T10:00:00Z'),
    (?, 'Shipped it.', 'author', 'edit', '2026-12-13T10:05:00Z')`, { replacements: [editedId, editedId] });
  // A draft the author sent back with what to change.
  const [backId] = await sequelize.query(draftSql, { replacements: ['Big launch!!!', 'needs_changes', null], type: 'INSERT' });
  await sequelize.query(`INSERT INTO draft_reviews (draft_id, action, note, text, created_at)
    VALUES (?, 'changes', 'Say what launched.', 'Big launch!!!', '2026-12-13T10:10:00Z')`, { replacements: [backId] });
  await sequelize.close();
  const env = { ...process.env, INSTANCE_DIR: dir, DB_PATH: storage, DATA_DIR: dir, ACCOUNTS_CONFIG_PATH: accountsPath,
    CONTEXT_DIR: contextDir, MCP_TRANSPORT: 'stdio', TELEGRAM_BOT_TOKEN: '',
    TELEGRAM_API_ID: '0', TELEGRAM_API_HASH: '', TELEGRAM_SESSION: '', GITHUB_TOKEN: '' };
  const client = new Client({ name: 'personas', version: '1.0' });
  closers.push(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath], cwd: os.tmpdir(), env, stderr: 'pipe' }));
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    return { error: result.isError, body: JSON.parse(result.content[0].text) };
  };

  assert.match(client.getInstructions(), /personas_list/);
  const list = (await call('personas_list', {})).body;
  assert.deepEqual(list.personas.map(persona => persona.slug), ['anime', 'brand']);
  assert.deepEqual(list.personas[0].talks_about_projects, []);
  assert.deepEqual(list.personas[1].talks_about_projects, []);
  assert.deepEqual(list.accounts_without_persona, []);

  const overview = (await call('context_get', {})).body;
  assert.deepEqual(overview.personas.map(persona => persona.slug), ['anime', 'brand']);
  assert.match(overview.note, /call context_get/);
  assert.equal(overview['persona.anime'], undefined);

  const anime = (await call('context_get', { account: '@Anime_Fan', platform: 'twitter' })).body;
  assert.equal(anime.persona.slug, 'anime');
  assert.deepEqual(anime.voice, { tone: 'Casual' }, 'the old shared voice.yaml is not used');
  assert.deepEqual(anime.projects, []);
  assert.deepEqual(anime.voice_samples.edits, [], 'samples never cross personas');
  const brand = (await call('context_get', { account: 'twitter/business' })).body;
  assert.deepEqual(brand.voice_samples.edits.map(e => [e.agent_text, e.author_text]), [['We are thrilled to ship it!', 'Shipped it.']]);
  assert.deepEqual(brand.voice_samples.rejected.map(r => r.reason), ['No hype.']);
  assert.deepEqual(brand.voice_samples.feedback.map(f => f.note), ['Say what launched.']);
  assert.deepEqual(anime.voice_samples.feedback, []);
  const back = (await call('draft_get', { id: backId })).body;
  assert.deepEqual([back.status, back.review_feedback, back.reviews.length], ['needs_changes', 'Say what launched.', 1]);
  assert.deepEqual((await call('drafts_list', { status: 'needs_changes' })).body.map(d => d.id), [backId]);
  assert.deepEqual((await call('context_get', { account: 'telegram/brand_channel' })).body.voice_samples.edits, [],
    'with an account only its platform is sampled');
  // The media plan goes in and comes back through MCP, in order.
  const withMedia = (await call('draft_create', { platform: 'twitter', account: 'twitter/business', text: 'Carousel post',
    media: [{ kind: 'slide', description: 'Cover' }, { kind: 'slide', description: 'Step 1', status: 'ready' }] })).body;
  assert.deepEqual(withMedia.media.map(m => [m.position, m.description, m.status]), [[1, 'Cover', 'todo'], [2, 'Step 1', 'ready']]);
  const invalid = await client.callTool({ name: 'draft_update', arguments: { id: withMedia.id, media: [{ kind: 'gif', description: 'x' }] } });
  assert.equal(invalid.isError, true);
  const revisions = (await call('draft_get', { id: editedId })).body.revisions;
  assert.deepEqual(revisions.map(r => r.author), ['agent', 'author']);
  assert.equal((await call('context_get', { account: 'telegram/brand_channel' })).body.persona.slug, 'brand');
  assert.match((await call('context_get', { persona: 'anime', account: 'twitter/business' })).body.error, /belongs to "brand"/);
  assert.match((await call('context_get', { persona: 'missing' })).body.error, /Known personas: anime, brand/);

  const brandPosts = (await call('posts_get', { persona: 'brand', limit: 50 })).body;
  assert.deepEqual(brandPosts.posts.map(post => post.account).sort(), ['brand_channel', 'business']);
  // posts_get with id opens one post (the #N of the web UI); other filters still apply.
  const [firstBrand] = brandPosts.posts;
  const byId = (await call('posts_get', { id: firstBrand.id })).body;
  assert.deepEqual(byId.posts.map(post => post.id), [firstBrand.id]);
  assert.equal((await call('posts_get', { id: firstBrand.id, persona: 'anime' })).body.count, 0);
  assert.equal((await call('posts_get', { id: firstBrand.id, type: 'sample' })).body.count, 1);
  const sampled = (await call('posts_get', { persona: 'anime', type: 'sample', limit: 10 })).body;
  assert.deepEqual(sampled.posts.map(post => post.account), ['anime_fan']);
  assert.equal((await call('posts_search', { query: 'Post by', persona: 'anime' })).body.count, 1);
  assert.deepEqual((await call('posts_stats', { persona: 'brand', days: 0 })).body.stats.map(row => row.username).sort(),
    ['brand_channel', 'business']);
  const listed = (await call('accounts_list', {})).body.accounts;
  assert.equal(listed.find(row => row.username === 'anime_fan').persona, 'anime');
  assert.ok(!(await call('signals_get', { persona: 'brand' })).error);

  // Collecting a persona selects its accounts. Telegram has no credentials here,
  // so the worker fails fast instead of opening a real network session.
  const job = (await call('scraper_run', { persona: 'brand', platform: 'telegram' })).body;
  assert.equal(job.persona, 'brand');
  assert.deepEqual(job.accounts, ['telegram/brand_channel']);
  let finished;
  for (let i = 0; i < 150 && (!finished || ['queued', 'running'].includes(finished.status)); i++) {
    if (finished) await new Promise(resolve => setTimeout(resolve, 100));
    finished = (await call('scraper_job_get', { job_id: job.job_id })).body;
  }
  assert.equal(finished.status, 'failed');
  assert.match(finished.error ?? finished.result?.error_message ?? '', /brand_channel/);
  assert.match((await call('scraper_run', { persona: 'brand', accounts: ['twitter/business'] })).body.error, /either persona/);
  assert.match((await call('scraper_run', { persona: 'anime', platform: 'telegram' })).body.error, /no telegram accounts/);
});
