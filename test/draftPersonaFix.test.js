import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Sequelize } from 'sequelize';

import { registerModels } from '../src/core/teapot/models/index.js';
import { SchemaMigrator } from '../src/core/teapot/SchemaMigrator.js';
import { UserContextRepository } from '../src/core/teapot/repositories/UserContextRepository.js';
import { ContentService } from '../src/core/services/ContentService.js';
import { sequelizeExecutor } from '../src/core/services/sql.js';

const cliPath = fileURLToPath(new URL('../src/core/cli/index.js', import.meta.url));
const run = promisify(execFile);

/**
 * A test instance as it looks after the persona split: example-brand owns the
 * LinkedIn and X accounts, example-games the Telegram channel, and
 * linkedin/example_orphan belongs to no persona. The drafts were written
 * before, so some carry the old persona.
 */
async function instance(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eanyra-persona-fix-'));
  const storage = path.join(dir, 'test.sqlite');
  const sequelize = new Sequelize({ dialect: 'sqlite', storage, logging: false });
  t.after(async () => {
    await sequelize.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const models = registerModels(sequelize);
  await new SchemaMigrator(sequelize).migrate();
  const accountsPath = path.join(dir, 'accounts.json');
  await fs.writeFile(accountsPath, JSON.stringify([
    { username: 'example_in', platform: 'linkedin' }, { username: 'example_x', platform: 'twitter' },
    { username: 'example_tg', platform: 'telegram' }, { username: 'example_orphan', platform: 'linkedin' },
  ]));
  const context = path.join(dir, 'context');
  await fs.mkdir(path.join(context, 'personas'), { recursive: true });
  await fs.mkdir(path.join(context, 'projects'), { recursive: true });
  await fs.writeFile(path.join(context, 'personas', 'example-brand.yaml'), 'accounts: ["linkedin/example_in", "twitter/example_x"]\nprojects: []\n');
  await fs.writeFile(path.join(context, 'personas', 'example-games.yaml'), 'accounts: ["telegram/example_tg"]\nprojects: []\n');
  assert.deepEqual((await new UserContextRepository(models, context, accountsPath).sync()).errors, []);

  const insert = (platform, account, persona, status = 'draft') => sequelize.query(
    `INSERT INTO drafts (persona, platform, account, text, status, signal_ids, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '[]', 'ai', '2026-10-01T10:00:00.000Z', '2026-10-01T10:00:00.000Z')`,
    { replacements: [persona, platform, account, `Example post for ${platform}/${account}.`, status] });
  await insert('linkedin', 'example_in', 'example-games');          // 1: old persona → example-brand
  await insert('linkedin', 'example_in', null);                     // 2: none → example-brand
  await insert('linkedin', 'example_in', 'example-brand');          // 3: already right
  await insert('linkedin', 'example_orphan', 'example-games');      // 4: account of no persona: left alone
  await insert('telegram', null, 'example-games');                  // 5: no account: written for a persona, left alone
  await insert('twitter', 'example_x', 'example-games', 'published'); // 6: published too → example-brand
  await insert('telegram', 'example_tg', 'example-games');          // 7: already right

  const env = { ...process.env, INSTANCE_DIR: dir, DB_PATH: storage, DATA_DIR: dir, ACCOUNTS_CONFIG_PATH: accountsPath,
    CONTEXT_DIR: context, LOG_LEVEL: 'warn' };
  const cli = async (...args) => {
    const { stdout } = await run(process.execPath, [cliPath, 'drafts', 'persona-fix', ...args], { env, cwd: os.tmpdir() });
    return stdout;
  };
  const rows = async () => (await sequelize.query('SELECT id, persona, text, status, updated_at FROM drafts ORDER BY id'))[0];
  return { sequelize, cli, rows };
}

test('drafts persona-fix: dry run by default, --apply sets the owner persona, a second run changes nothing', { timeout: 60000 }, async t => {
  const { cli, rows } = await instance(t);
  const before = await rows();

  // Dry run: lists the changes and the unowned draft, writes nothing.
  const dry = JSON.parse((await cli('--json')).replace(/^[^{]*/, ''));
  assert.equal(dry.apply, false);
  assert.equal(dry.checked, 6);
  assert.deepEqual(dry.changes.map(change => [change.id, change.from, change.to]),
    [[1, 'example-games', 'example-brand'], [2, null, 'example-brand'], [6, 'example-games', 'example-brand']]);
  assert.equal(dry.changes[2].status, 'published');
  assert.deepEqual(dry.unowned.map(draft => [draft.id, draft.account, draft.persona]), [[4, 'example_orphan', 'example-games']]);
  assert.equal(dry.changed, 0);
  assert.deepEqual(await rows(), before);
  const text = await cli();
  assert.match(text, /3 drafts would change \(dry run, nothing written\)/);
  assert.match(text, /#1 linkedin\/example_in \[draft\]: example-games → example-brand/);
  assert.match(text, /#2 linkedin\/example_in \[draft\]: \(none\) → example-brand/);
  assert.match(text, /persona-fix --apply/);
  assert.deepEqual(await rows(), before);

  // Apply: only persona changes; text, status and updated_at stay.
  const applied = JSON.parse((await cli('--apply', '--json')).replace(/^[^{]*/, ''));
  assert.equal(applied.changed, 3);
  assert.ok(applied.changes.every(change => change.applied));
  const after = await rows();
  assert.deepEqual(after.map(row => row.persona),
    ['example-brand', 'example-brand', 'example-brand', 'example-games', 'example-games', 'example-brand', 'example-games']);
  assert.deepEqual(after.map(({ id, text: body, status, updated_at }) => [id, body, status, updated_at]),
    before.map(({ id, text: body, status, updated_at }) => [id, body, status, updated_at]));

  // Idempotent: nothing left to do.
  assert.match(await cli('--apply'), /Nothing to change/);
  const again = JSON.parse((await cli('--json')).replace(/^[^{]*/, ''));
  assert.deepEqual(again.changes, []);
  assert.deepEqual(await rows(), after);
});

test('drafts persona-fix: a draft whose persona changed meanwhile is not overwritten', { timeout: 60000 }, async t => {
  const { sequelize } = await instance(t);
  const executor = sequelizeExecutor(sequelize);
  let raced = false;
  const db = {
    ...executor,
    // Someone edits draft 1 between the read and the update.
    run: async (sql, params) => {
      if (!raced && /^UPDATE drafts SET persona/.test(sql)) {
        raced = true;
        await executor.run("UPDATE drafts SET persona = 'example-other' WHERE id = 1");
      }
      return executor.run(sql, params);
    },
  };
  const personas = (await executor.all("SELECT value FROM user_context WHERE key LIKE 'persona.%'")).map(row => JSON.parse(row.value));
  const service = new ContentService(db, { loadAccounts: async () => [], loadPersonas: async () => personas, loadGlobalContext: async () => ({}) });
  const result = await service.reassignDraftPersonas({ apply: true });
  assert.deepEqual(result.changes.map(change => [change.id, change.applied]), [[1, false], [2, true], [6, true]]);
  assert.equal(result.changed, 2);
  assert.equal((await executor.get('SELECT persona FROM drafts WHERE id = 1')).persona, 'example-other');
});
