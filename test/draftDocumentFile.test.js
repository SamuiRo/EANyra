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

test('draft document_file: declared by draft_update, set with the media plan as EAVexa does, returned by draft_get, cleared', { timeout: 60000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eanyra-document-file-'));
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
  const client = new Client({ name: 'document-file', version: '1.0' });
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

  // EAVexa writes document_file only when draft_update declares it (tools/list).
  const { tools } = await client.listTools();
  const schema = name => tools.find(tool => tool.name === name).inputSchema.properties;
  assert.ok(schema('draft_update').document_file, 'draft_update declares document_file');
  assert.ok(schema('draft_create').document_file, 'draft_create declares document_file');

  const created = await call('draft_create', {
    platform: 'linkedin', account: 'example_in', text: 'Example carousel post.',
    media: [{ kind: 'slide', description: 'Cover' }, { kind: 'slide', description: 'Lesson one' }],
  });
  assert.equal(created.document_file, null);

  // What EAVexa sends after rendering: slides ready with their previews, and the PDF.
  const pdf = 'http://127.0.0.1:8123/v1/jobs/r_example/result';
  const updated = await call('draft_update', {
    id: created.id,
    media: [
      { kind: 'slide', description: 'Cover', status: 'ready', file: 'outputs/example-carousel/page-1.png' },
      { kind: 'slide', description: 'Lesson one', status: 'ready', file: 'outputs/example-carousel/page-2.png' },
    ],
    document_file: pdf,
  });
  assert.equal(updated.document_file, pdf);
  assert.equal(updated.media_summary.ready, 2);
  assert.equal((await call('draft_get', { id: created.id })).document_file, pdf);
  const listed = await call('drafts_list', { account: 'example_in' });
  assert.equal(listed.find(draft => draft.id === created.id).document_file, pdf);

  // Other edits keep it; a path works too; an empty string clears it.
  assert.equal((await call('draft_update', { id: created.id, notes: 'Example note.' })).document_file, pdf);
  const local = 'C:\\example\\outputs\\example-carousel.pdf';
  assert.equal((await call('draft_update', { id: created.id, document_file: `  ${local} ` })).document_file, local);
  assert.equal((await call('draft_update', { id: created.id, document_file: '' })).document_file, null);

  // Created together with the draft.
  const withDocument = await call('draft_create', { platform: 'linkedin', account: 'example_in', text: 'Example post with a PDF.', document_file: pdf });
  assert.equal(withDocument.document_file, pdf);

  // Refused: scripts and other schemes, line breaks, too long.
  assert.match(await error('draft_update', { id: created.id, document_file: 'javascript:alert(1)//x' }), /document_file|http/);
  assert.match(await error('draft_update', { id: created.id, document_file: 'ftp://example.com/a.pdf' }), /http\(s\) URL or a file path/);
  assert.match(await error('draft_update', { id: created.id, document_file: 'a.pdf\nb.pdf' }), /single line/);
  assert.match(await error('draft_update', { id: created.id, document_file: `https://example.com/${'a'.repeat(1000)}` }), /1000|too_big|at most/i);

  // A published draft stays as it was.
  await call('draft_mark_published', { id: withDocument.id });
  assert.match(await error('draft_update', { id: withDocument.id, document_file: '' }), /published/);
});
