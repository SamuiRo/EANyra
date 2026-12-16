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
// The smallest valid PNG (1×1), so no real picture is ever in the repository.
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
  '1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');

async function instance(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eanyra-registry-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const storage = path.join(dir, 'test.sqlite');
  const accountsPath = path.join(dir, 'accounts.json');
  await fs.writeFile(accountsPath, JSON.stringify([
    { platform: 'twitter', username: 'example_brand_x' },
    { platform: 'linkedin', username: 'example_brand_in' },
    { platform: 'telegram', username: 'example_hidden_channel' },
  ]));
  const context = path.join(dir, 'context');
  await fs.mkdir(path.join(context, 'personas'), { recursive: true });
  await fs.mkdir(path.join(context, 'projects'), { recursive: true });
  await fs.writeFile(path.join(context, 'personas', 'example-brand.yaml'),
    'name: "Example Brand"\naccounts: ["twitter/example_brand_x", "linkedin/example_brand_in"]\nprojects: [example-app]\n' +
    'platforms:\n  twitter: { posting_frequency: "2 per week" }\n  linkedin: { posting_frequency: weekly }\n  threads: { posting_frequency: weekly }\n');
  await fs.writeFile(path.join(context, 'personas', 'example-games.yaml'), 'name: "Example Games"\naccounts: []\n');
  await fs.writeFile(path.join(context, 'personas', 'example-hidden.yaml'),
    'disclosure: isolated\naccounts: ["telegram/example_hidden_channel"]\n');
  await fs.writeFile(path.join(context, 'projects', 'example-app.yaml'), 'slug: "example-app"\nname: "Example App"\n');

  const sequelize = new Sequelize({ dialect: 'sqlite', storage, logging: false });
  const models = registerModels(sequelize);
  await new SchemaMigrator(sequelize).migrate();
  assert.deepEqual((await new UserContextRepository(models, context, accountsPath).sync()).errors, []);
  await sequelize.close();

  const env = { ...process.env, INSTANCE_DIR: dir, DB_PATH: storage, DATA_DIR: dir, MEDIA_DIR: path.join(dir, 'media'),
    ACCOUNTS_CONFIG_PATH: accountsPath, CONTEXT_DIR: context, VAULT_PATH: path.join(dir, 'secrets.vault'),
    NOTIFICATIONS_CONFIG_PATH: path.join(dir, 'notifications.json'), LINKEDIN_IMPORTS_DIR: path.join(dir, 'imports'),
    MCP_TRANSPORT: 'stdio', TELEGRAM_PUBLISH_TRANSPORT: 'bot', TELEGRAM_BOT_TOKEN: '', TELEGRAM_API_ID: '0',
    TELEGRAM_API_HASH: '', TELEGRAM_SESSION: '', GITHUB_TOKEN: '' };
  const client = new Client({ name: 'registry', version: '1.0' });
  closers.push(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath], cwd: os.tmpdir(), env, stderr: 'pipe' }));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  return { dir, storage, client, call };
}

test('the registry holds characters and resources with free links, and one call shows what can be used', { timeout: 120000 }, async t => {
  const { dir, client, call } = await instance(t);

  const names = (await client.listTools()).tools.map(tool => tool.name);
  for (const name of ['resources_overview', 'resource_save', 'resource_archive', 'character_save', 'character_archive', 'avatar_save']) {
    assert.ok(names.includes(name), name);
  }
  assert.ok(!names.some(name => /resource_delete|character_delete/.test(name)), 'nothing deletes');

  // A character without any platform yet, and one behind a bot.
  const { character: idea } = await call('character_save', { name: 'Example Muse', description: 'Only an idea so far.', status: 'idea' });
  const { character: helper } = await call('character_save', { name: 'Example Helper', role: 'request manager', personas: ['example-brand'], projects: ['example-app'] });
  await assert.rejects(call('character_save', { name: 'example helper' }), /already a character/);

  // Two Telegram channels of one persona, a bot of a character, a resource of two personas,
  // a platform and a kind EANyra has never heard of.
  const { resource: channelA } = await call('resource_save', { platform: 'Telegram', kind: 'channel', name: 'Example main channel', url: 'https://t.me/example_main', status: 'main', personas: ['example-brand'] });
  const { resource: channelB } = await call('resource_save', { platform: 'telegram', kind: 'channel', name: 'Example spare channel', status: 'reserved', note: 'Kept for a later launch.', personas: ['example-brand'] });
  const { resource: bot } = await call('resource_save', { platform: 'telegram', kind: 'bot', name: 'Example helper bot', handle: '@example_helper_bot', characters: ['Example Helper'] });
  const { resource: shared } = await call('resource_save', { platform: 'discord', kind: 'server', name: 'Example community', personas: ['example-brand', 'example-games'] });
  const { resource: custom, warnings } = await call('resource_save', { platform: 'Mastodon', kind: 'newsletter', name: 'Example letter', status: 'needed', projects: ['example-unknown'] });
  assert.equal(custom.platform, 'mastodon');
  assert.equal(custom.kind, 'newsletter');
  assert.match(warnings[0], /example-unknown/);
  assert.deepEqual(bot.characters, [{ id: helper.id, name: 'Example Helper' }]);
  assert.deepEqual(shared.personas, ['example-brand', 'example-games']);

  // No secrets, anywhere; nothing about an unknown persona or character.
  await assert.rejects(call('resource_save', { platform: 'telegram', kind: 'bot', name: 'x', note: '123456789:AAExampleExampleExampleExampleExample12' }), /token or password/);
  await assert.rejects(call('resource_save', { platform: 'telegram', kind: 'bot', name: 'x', note: 'token: abc' }), /token or password/);
  await assert.rejects(call('resource_save', { platform: 'telegram', kind: 'bot', name: 'x', personas: ['example-nobody'] }), /Unknown persona/);
  await assert.rejects(call('resource_save', { platform: 'telegram', kind: 'bot', name: 'x', characters: ['Nobody'] }), /character_save first/);
  await assert.rejects(call('resource_save', { platform: 'telegram', kind: 'bot', name: 'x', url: 'javascript:alert(1)' }), /http/);

  // A collected account gets a registry entry without being listed twice.
  const { resource: x } = await call('resource_save', { platform: 'twitter', kind: 'account', name: 'Example brand on X', account_key: 'twitter/example_brand_x', note: 'The main account.' });
  assert.equal(x.collected, true);
  assert.deepEqual(x.personas, ['example-brand'], 'the persona comes from the persona file');
  await assert.rejects(call('resource_save', { platform: 'twitter', kind: 'account', name: 'again', account_key: 'twitter/example_brand_x' }), /already has resource/);
  await assert.rejects(call('resource_save', { platform: 'telegram', kind: 'account', name: 'y', account_key: 'twitter/example_brand_in' }), /not in accounts.json/);

  const all = await call('resources_overview');
  const keys = all.resources.map(item => item.account_key).filter(Boolean);
  assert.equal(keys.filter(key => key === 'twitter/example_brand_x').length, 1);
  assert.ok(keys.includes('linkedin/example_brand_in'), 'accounts.json entries show without a registry row');
  assert.ok(!keys.includes('telegram/example_hidden_channel'), 'an isolated persona stays hidden from agents');
  assert.deepEqual(all.unused, [channelB.id]);
  assert.deepEqual(all.needed, [custom.id]);
  assert.deepEqual(all.unassigned, [], 'the custom one serves a project; the rest belong to someone');
  assert.deepEqual(all.missing, [{ persona: 'example-brand', platform: 'threads', platform_label: 'Threads' }]);
  const brand = all.by_persona.find(entry => entry.slug === 'example-brand');
  assert.deepEqual(brand.characters, [helper.id]);
  for (const id of [channelA.id, channelB.id, shared.id, x.id]) assert.ok(brand.resources.includes(id));
  assert.deepEqual(all.by_character.find(entry => entry.id === helper.id).resources, [bot.id]);
  assert.deepEqual(all.characters.find(entry => entry.id === idea.id).resources, [], 'a character may have no platform');
  assert.deepEqual(all.by_platform.find(entry => entry.platform === 'telegram').resources.sort(), [channelA.id, channelB.id, bot.id].sort());
  assert.ok(all.by_project.some(entry => entry.slug === 'example-unknown' && !entry.known));

  // Filters.
  assert.deepEqual((await call('resources_overview', { status: 'unused' })).resources.map(item => item.id), [channelB.id]);
  assert.deepEqual((await call('resources_overview', { character: 'example helper' })).resources.map(item => item.id), [bot.id]);
  const hidden = await call('resources_overview', { persona: 'example-hidden' });
  assert.deepEqual(hidden.resources.map(item => item.account_key), ['telegram/example_hidden_channel'], 'named, it is shown');

  // Avatars: an image file from a local path, never anything else.
  const picture = path.join(dir, 'example-avatar.png');
  await fs.writeFile(picture, PNG);
  const { avatar } = await call('avatar_save', { name: 'Example Helper', from_path: picture });
  assert.match(avatar, /^avatars\/example-helper-[0-9a-f]{10}\.png$/);
  assert.deepEqual(await fs.readFile(path.join(dir, 'media', avatar)), PNG);
  assert.equal((await call('avatar_save', { name: 'Example Helper', data_base64: PNG.toString('base64') })).avatar, avatar);
  await fs.writeFile(path.join(dir, 'example.txt'), 'not an image');
  await assert.rejects(call('avatar_save', { from_path: path.join(dir, 'example.txt') }), /png, jpg/);
  const { character: withAvatar } = await call('character_save', { id: helper.id, avatar });
  assert.equal(withAvatar.avatar, avatar);
  assert.equal(withAvatar.role, 'request manager', 'fields not given stay');
  await assert.rejects(call('character_save', { id: helper.id, avatar: '../secrets.vault' }), /avatar must be/);

  // Archive, never delete.
  await call('resource_archive', { id: channelB.id });
  assert.ok(!(await call('resources_overview')).resources.some(item => item.id === channelB.id));
  assert.ok((await call('resources_overview', { include_archived: true })).resources.some(item => item.id === channelB.id && item.archived));
  await call('character_archive', { id: idea.id });
  assert.ok(!(await call('resources_overview')).characters.some(item => item.id === idea.id));
});

test('a database that already has data is snapshotted before new migrations run', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eanyra-premigrate-'));
  const open = [];
  t.after(async () => {
    for (const db of open) await db.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const storage = path.join(dir, 'pot.sqlite');
  const sequelize = new Sequelize({ dialect: 'sqlite', storage, logging: false });
  open.push(sequelize);
  registerModels(sequelize);
  await new SchemaMigrator(sequelize).migrate();
  await assert.rejects(fs.readdir(path.join(dir, 'pre-migration')), 'a fresh database needs no snapshot');

  // Pretend the registry migration is new to this database (it only adds what is missing).
  await sequelize.query("DELETE FROM schema_migrations WHERE name = '20261218_resource_registry'");
  assert.deepEqual(await new SchemaMigrator(sequelize).migrate(), ['20261218_resource_registry']);
  const [snapshot] = await fs.readdir(path.join(dir, 'pre-migration'));
  assert.match(snapshot, /^pot-.+-before-20261218_resource_registry\.sqlite$/);
  const copy = new Sequelize({ dialect: 'sqlite', storage: path.join(dir, 'pre-migration', snapshot), logging: false });
  open.push(copy);
  const [rows] = await copy.query("SELECT name FROM schema_migrations WHERE name = '20261217_profile_metric_values'");
  assert.equal(rows.length, 1, 'the snapshot is the database as it was');
});
