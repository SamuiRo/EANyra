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
const SHARES = 'Date,ShareLink,ShareCommentary,SharedUrl,MediaUrl,Visibility\r\n' +
  '2026-12-01 10:00:00,https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A7001,example first post,,,MEMBER_NETWORK\r\n' +
  '2026-12-08 10:00:00,https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A7002,example second post,,,MEMBER_NETWORK\r\n';

async function instance(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eanyra-admin-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const storage = path.join(dir, 'test.sqlite');
  const accountsPath = path.join(dir, 'accounts.json');
  await fs.writeFile(accountsPath, JSON.stringify([
    { platform: 'twitter', username: 'example_public_x' },
    { platform: 'linkedin', username: 'example_public_in' },
    { platform: 'telegram', username: 'example_hidden_channel' },
  ]));
  const context = path.join(dir, 'context');
  await fs.mkdir(path.join(context, 'personas'), { recursive: true });
  await fs.mkdir(path.join(context, 'projects'), { recursive: true });
  await fs.writeFile(path.join(context, 'personas', 'example-public.yaml'),
    '# the public brand\naccounts: ["twitter/example_public_x", "linkedin/example_public_in"]\nprojects: [example-shared]\n');
  await fs.writeFile(path.join(context, 'personas', 'example-hidden.yaml'),
    'disclosure: isolated\naccounts: ["telegram/example_hidden_channel"]\nprojects: [example-secret, example-shared]\n');
  await fs.writeFile(path.join(context, 'projects', 'example-shared.yaml'), 'slug: "example-shared"\nname: "Example shared"\n');
  await fs.writeFile(path.join(context, 'projects', 'example-secret.yaml'), 'slug: "example-secret"\nname: "Example secret"\n');

  const sequelize = new Sequelize({ dialect: 'sqlite', storage, logging: false });
  const models = registerModels(sequelize);
  await new SchemaMigrator(sequelize).migrate();
  assert.deepEqual((await new UserContextRepository(models, context, accountsPath).sync()).errors, []);
  await sequelize.close();

  const env = { ...process.env, INSTANCE_DIR: dir, DB_PATH: storage, DATA_DIR: dir, ACCOUNTS_CONFIG_PATH: accountsPath,
    CONTEXT_DIR: context, VAULT_PATH: path.join(dir, 'secrets.vault'), NOTIFICATIONS_CONFIG_PATH: path.join(dir, 'notifications.json'),
    LINKEDIN_IMPORTS_DIR: path.join(dir, 'imports'), MCP_TRANSPORT: 'stdio', TELEGRAM_PUBLISH_TRANSPORT: 'bot', TELEGRAM_BOT_TOKEN: '',
    TELEGRAM_API_ID: '0', TELEGRAM_API_HASH: '', TELEGRAM_SESSION: '', GITHUB_TOKEN: '' };
  const client = new Client({ name: 'admin', version: '1.0' });
  closers.push(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath], cwd: os.tmpdir(), env, stderr: 'pipe' }));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  return { dir, accountsPath, context, client, call };
}

test('agents manage accounts, persona and project files, imports and backups through MCP, never secrets', { timeout: 120000 }, async t => {
  const { dir, accountsPath, context, client, call } = await instance(t);

  // Nothing that reads or sets a secret, logs in or deletes is offered.
  const names = (await client.listTools()).tools.map(tool => tool.name);
  for (const name of ['platforms_list', 'account_save', 'account_archive', 'account_persona_set', 'context_files_list',
    'context_file_read', 'context_file_save', 'linkedin_import', 'linkedin_imports_list', 'backup_create',
    'drafts_persona_fix', 'sessions_status', 'notify_status']) assert.ok(names.includes(name), name);
  assert.deepEqual(names.filter(name => /secret|vault|login|token|delete|remove/.test(name)), []);

  assert.equal((await call('platforms_list')).platforms.find(platform => platform.id === 'linkedin').profileMetrics.profile_views_7d.window_days, 7);

  // Context files: an isolated persona and the projects only it talks about stay out of the list.
  const files = (await call('context_files_list')).files.map(file => file.path);
  assert.deepEqual(files, ['projects/example-shared.yaml', 'personas/example-public.yaml']);
  const read = await call('context_file_read', { path: 'personas/example-public.yaml' });
  assert.match(read.content, /# the public brand/);
  assert.equal(read.validation.ok, true);
  const template = await call('context_file_read', { path: 'personas/example-new.yaml' });
  assert.deepEqual([template.exists, template.template], [false, true]);

  // Saving validates like the web UI, keeps the file on errors and syncs what context_get reads.
  await assert.rejects(call('context_file_save', { path: 'personas/example-new.yaml', content: 'accounts: ["twitter/example_public_x"]\n' }),
    /Not saved: .*example_public_x/);
  assert.equal((await call('context_file_save', { path: 'personas/example-new.yaml', content: 'accounts: [\n', validate_only: true })).validation.ok, false);
  await assert.rejects(fs.access(path.join(context, 'personas', 'example-new.yaml')));
  const saved = await call('context_file_save', { path: 'personas/example-new.yaml', content: 'name: "Example new"\naccounts: []\nprojects: []\n' });
  assert.equal(saved.saved, true);
  assert.deepEqual(saved.sync.errors, []);
  assert.ok((await call('personas_list')).personas.some(persona => persona.slug === 'example-new'), 'synced into the database');
  await assert.rejects(call('context_file_save', { path: 'personas/example-hidden.yaml', content: 'accounts: ["telegram/example_hidden_channel"]\nprojects: []\n' }),
    /disclosure is changed by the author only/);
  await assert.rejects(call('context_file_save', { path: 'voice.yaml', content: 'tone: x\n' }), /Only personas/);

  // Accounts: a new one, only the fields an agent may set; into a persona; archived and restored.
  const created = await call('account_save', { platform: 'twitter', username: '@example_new_x', display_name: 'Example New', session: 'example-other', publish_enabled: true });
  assert.deepEqual([created.account, created.created, created.entry.display_name], ['twitter/example_new_x', true, 'Example New']);
  const stored = JSON.parse(await fs.readFile(accountsPath, 'utf8')).find(entry => entry.username === 'example_new_x');
  assert.equal(stored.session, undefined, 'the login is chosen by the author');
  assert.equal(stored.publish_enabled, undefined);
  const moved = await call('account_persona_set', { account: 'twitter/example_new_x', persona: 'example-new' });
  assert.deepEqual([moved.persona, moved.changed, moved.sync.errors], ['example-new', true, []]);
  assert.match((await call('context_file_read', { path: 'personas/example-new.yaml' })).content, /twitter\/example_new_x/);
  assert.equal((await call('account_archive', { account: 'twitter/example_new_x' })).archived, true);
  assert.equal((await call('account_archive', { account: 'twitter/example_new_x', archived: false })).archived, false);

  // Logins and alerts: state only, and nothing of the isolated persona.
  const sessions = await call('sessions_status');
  assert.equal(sessions.unlocked, false);
  assert.ok(sessions.sessions.some(row => row.accounts.includes('twitter/example_public_x')));
  assert.doesNotMatch(JSON.stringify(sessions), /hidden/);
  const alerts = await call('notify_status');
  assert.equal(alerts.configured, false);
  assert.doesNotMatch(JSON.stringify(alerts), /hidden/);

  // A backup: database snapshot and context, never the plaintext .env.
  await fs.writeFile(path.join(dir, '.env'), 'EXAMPLE=1\n');
  const backup = await call('backup_create');
  const copied = await fs.readdir(backup.dir);
  assert.ok(copied.includes('pot.sqlite') && copied.includes('context') && copied.includes('accounts.json'), copied.join(', '));
  assert.ok(!copied.includes('.env'));

  // LinkedIn export: checked, saved as the account's import file, imported by a collection job.
  await assert.rejects(call('linkedin_import', { account: 'linkedin/example_public_in', content: 'a,b\n1,2\n' }), /not a LinkedIn Shares.csv/);
  await assert.rejects(call('linkedin_import', { account: 'example_unknown', content: SHARES }), /not an active account/);
  const started = await call('linkedin_import', { account: 'linkedin/example_public_in', content: SHARES });
  assert.equal(await fs.readFile(path.join(dir, 'imports', started.saved), 'utf8'), SHARES);
  let job = started.job;
  for (let i = 0; i < 200 && !job.finished_at; i++) {
    await new Promise(resolve => setTimeout(resolve, 250));
    job = await call('scraper_job_get', { job_id: job.job_id });
  }
  assert.deepEqual([job.status, job.result.posts_saved], ['success', 2], JSON.stringify(job));
  const [imported] = (await call('linkedin_imports_list', { account: 'example_public_in' })).imports;
  assert.deepEqual([imported.account, imported.status, imported.new_posts], ['linkedin/example_public_in', 'imported', 2]);

  const fix = await call('drafts_persona_fix');
  assert.deepEqual([fix.apply, fix.changes], [false, []]);
});
