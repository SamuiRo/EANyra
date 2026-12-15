/**
 * Instance administration for agents: the platform catalog, account settings,
 * persona and project files, LinkedIn export imports, backups, and the state
 * of logins and alerts.
 *
 * Deliberately not here (docs/MCP_COVERAGE.md lists why): secrets, the vault,
 * logins and tokens; deleting data; publishing to X or LinkedIn; alert
 * channels (a bot token or webhook is a secret). Account fields that choose a
 * login or turn on publishing stay with the author in the web UI too.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';

import { INSTANCE_DIR, LINKEDIN, PATHS, PKG, DB } from '../../../config/app.config.js';
import { validateAccounts, normalizeAccount, accountKey, parseAccountRef } from '../../../config/accountConfig.js';
import { PLATFORM_CATALOG } from '../../../platforms/catalog.js';
import { parseCsvString } from '../../../platforms/linkedin/csvParser.js';
import { createBackup, timestamp } from '../../instance/Backup.js';
import { AccountConfigService } from '../../services/AccountConfigService.js';
import { ContextFileService } from '../../services/ContextFileService.js';
import { mcpExecutor } from '../../services/sql.js';
import { getVault } from '../../secrets/vaultAccess.js';
import { sessionReport } from '../../secrets/sessionReport.js';
import { Credentials } from '../../secrets/Credentials.js';
import { runProblemChecks } from '../../notify/index.js';
import { loadNotifyConfig } from '../../../config/notifyConfig.js';
import * as mcpDb from '../db.js';
import { hiddenScope } from '../personas.js';
import { syncContextInWorker } from '../migrateWorker.js';

/** Account settings an agent may change; login (session, bot) and publishing stay with the author. */
export const AGENT_ACCOUNT_FIELDS = ['display_name', 'active', 'import_file', 'discord_filter'];
const CONTEXT_ITEM = /^(projects|personas)\/([a-z0-9][a-z0-9-]{0,63})\.yaml$/;
const fail = message => Object.assign(new Error(message), { status: 400 });

/**
 * @param {{ jobs: import('../ScrapeJobs.js').ScrapeJobs, content?: object,
 *           syncContext?: () => Promise<object>, backupsDir?: string }} deps
 */
export function buildAdminTools({ jobs, content, syncContext = syncContextInWorker, backupsDir = path.join(INSTANCE_DIR, 'backups') }) {
  const accounts = () => new AccountConfigService();
  const contextFiles = () => new ContextFileService();
  // The database only reads synced context; a sync that fails keeps the files saved.
  const sync = async () => {
    try {
      return { sync: await syncContext() };
    } catch (error) {
      return { sync: null, sync_error: `${error.message} Run "npm run nyra -- context sync".` };
    }
  };

  return [
    {
      name: 'platforms_list',
      description:
        'The platform catalog: every platform EANyra knows, with its post format rules (text limit), ' +
        'whether drafts and collection are supported, the login kind it needs and its hand-entered profile numbers.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      async handler() {
        return { platforms: Object.values(PLATFORM_CATALOG) };
      },
    },

    {
      name: 'account_save',
      description:
        'Add an account to accounts.json or change one. Agents may set display_name, active (collect it or not), ' +
        'import_file (LinkedIn export file name) and discord_filter; an empty string or null removes a setting. ' +
        'Which login an account uses and Telegram publishing are set by the author in the web UI («Акаунти»). ' +
        'Rename with original_key ("platform/old_username"). The whole file is validated before it is written. ' +
        'Put a new account into a persona with account_persona_set.',
      inputSchema: {
        type: 'object',
        properties: {
          platform:       { type: 'string', enum: Object.keys(PLATFORM_CATALOG) },
          username:       { type: 'string', description: 'Handle, channel or profile name.' },
          original_key:   { type: 'string', description: 'Only to rename: the current "platform/username".' },
          display_name:   { type: ['string', 'null'] },
          active:         { type: ['boolean', 'null'], description: 'false: kept, but not collected.' },
          import_file:    { type: ['string', 'null'], description: 'LinkedIn only: its export file name in the imports folder.' },
          discord_filter: { type: ['object', 'null'], description: 'Discord only: which channels or authors to read.' },
        },
        required: ['platform', 'username'],
      },
      async handler({ original_key, ...input }) {
        const allowed = { platform: input.platform, username: input.username };
        for (const field of AGENT_ACCOUNT_FIELDS) if (field in input) allowed[field] = input[field];
        const before = await accounts().list();
        const key = original_key ? accountKey(parseAccountRef(original_key)) : undefined;
        const saved = await accounts().save(allowed, { originalKey: key });
        const created = !before.some(entry => accountKey(entry) === (key ?? accountKey(saved)));
        return { account: accountKey(saved), created, entry: saved, next: created ? 'Put it into a persona: account_persona_set.' : null };
      },
    },

    {
      name: 'account_archive',
      description:
        'Archive an account (no longer collected or offered; its posts and history stay) or restore it ' +
        '(archived: false). Nothing is deleted.',
      inputSchema: {
        type: 'object',
        properties: {
          account:  { type: 'string', description: '"platform/username".' },
          archived: { type: 'boolean', description: 'false restores it. Default true.' },
        },
        required: ['account'],
      },
      async handler({ account, archived = true }) {
        const key = accountKey(parseAccountRef(account));
        const entry = await accounts().setArchived(key, archived);
        return { account: key, archived: entry.archive === true };
      },
    },

    {
      name: 'account_persona_set',
      description:
        'Put an account into a persona (it is removed from the persona it belonged to), or into none ' +
        '(persona: null). Edits the persona files and syncs the context, like «Акаунти» in the web UI.',
      inputSchema: {
        type: 'object',
        properties: {
          account: { type: 'string', description: '"platform/username".' },
          persona: { type: ['string', 'null'], description: 'Persona slug; null takes the account out of every persona.' },
        },
        required: ['account', 'persona'],
      },
      async handler({ account, persona }) {
        const result = await contextFiles().setAccountPersona(account, persona || null);
        return { ...result, ...(result.changed ? await sync() : {}) };
      },
    },

    {
      name: 'context_files_list',
      description:
        'The author context files the personas and projects come from: personas/<slug>.yaml (voice, bio, ' +
        'platform rules, accounts, projects) and projects/<slug>.yaml. Read one with context_file_read, change it ' +
        'with context_file_save. What context_get returns is the synced copy of these files.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      async handler(_args, scope) {
        const hidden = await hiddenContext(scope);
        const files = (await contextFiles().list()).filter(file => {
          const [, folder, slug] = file.path.match(CONTEXT_ITEM) ?? [];
          if (folder === 'personas') return !hidden.personas.has(slug);
          if (folder === 'projects') return !hidden.projects.has(slug);
          return true;
        });
        return { files };
      },
    },

    {
      name: 'context_file_read',
      description:
        'Read one context file as text (comments included) with its validation result. A persona or project ' +
        'that does not exist yet returns the template to fill in; save it with context_file_save to create it.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'personas/<slug>.yaml or projects/<slug>.yaml.' } },
        required: ['path'],
      },
      annotations: { readOnlyHint: true },
      async handler({ path: rel }) {
        const files = contextFiles();
        const file = await files.read(rel);
        if (file.exists) return { ...file, validation: await files.validate(rel, file.content) };
        const [, folder, slug] = rel.match(CONTEXT_ITEM) ?? [];
        if (!folder) return file;
        const template = await files.create(folder.slice(0, -1), slug);
        return { path: rel, exists: false, template: true, content: template.content };
      },
    },

    {
      name: 'context_file_save',
      description:
        'Write a persona or project file (the whole text) and sync it, so context_get shows it. It is validated ' +
        'with the same rules as the web UI and `context sync` and refused with errors; validate_only: true only ' +
        'checks. A persona\'s disclosure (who may see it) is changed by the author only. Deleting a file is not ' +
        'possible here.',
      inputSchema: {
        type: 'object',
        properties: {
          path:          { type: 'string', description: 'personas/<slug>.yaml or projects/<slug>.yaml.' },
          content:       { type: 'string', description: 'The whole YAML text.' },
          validate_only: { type: 'boolean', description: 'Check without saving. Default false.' },
        },
        required: ['path', 'content'],
      },
      async handler({ path: rel, content, validate_only = false }) {
        const match = rel.match(CONTEXT_ITEM);
        if (!match) throw fail('Only personas/<slug>.yaml and projects/<slug>.yaml can be saved.');
        const files = contextFiles();
        const validation = await files.validate(rel, content);
        if (validate_only) return { path: rel, saved: false, validation };
        if (match[1] === 'personas') {
          const before = await files.read(rel);
          if (before.exists && disclosureOf(before.content) !== disclosureOf(content)) {
            throw fail('The persona\'s disclosure is changed by the author only (web UI, «Контекст»). Keep its current value.');
          }
        }
        const result = await files.write(rel, content);
        return { path: rel, saved: true, validation: result, ...await sync() };
      },
    },

    {
      name: 'linkedin_import',
      description:
        'Import a LinkedIn data export: pass the text of its Shares.csv for a configured LinkedIn account. It is ' +
        'saved as the account\'s import file and a collection job starts (follow it with scraper_job_get). ' +
        'An export already imported adds nothing. History: linkedin_imports_list.',
      inputSchema: {
        type: 'object',
        properties: {
          account: { type: 'string', description: 'LinkedIn username or "linkedin/username".' },
          content: { type: 'string', description: 'The whole Shares.csv text.' },
        },
        required: ['account', 'content'],
      },
      async handler({ account, content: csv }) {
        const username = normalizeAccount(String(account).replace(/^linkedin\//, ''), 'linkedin');
        const entries = validateAccounts(JSON.parse(await fs.readFile(PATHS.accountsConfig, 'utf8')));
        const entry = entries.find(item => item.platform === 'linkedin' && item.username === username && item.archive !== true);
        if (!entry) throw fail(`linkedin/${username} is not an active account.`);
        const file = entry.import_file ?? LINKEDIN.sharesFile;
        const others = entries.filter(item => item.platform === 'linkedin' && item !== entry && item.archive !== true &&
          (item.import_file ?? LINKEDIN.sharesFile) === file);
        if (others.length) {
          throw fail(`linkedin/${username} shares its import file with ${others.map(o => `linkedin/${o.username}`).join(', ')}. ` +
            'Give each account its own import_file first (account_save).');
        }
        const header = parseCsvString(csv.split(/\r?\n/).slice(0, 2).join('\n'))[0] ?? {};
        for (const column of ['Date', 'ShareLink']) {
          if (!(column in header)) throw fail(`This is not a LinkedIn Shares.csv (missing the ${column} column).`);
        }
        await fs.mkdir(LINKEDIN.importsDir, { recursive: true });
        await fs.writeFile(path.join(LINKEDIN.importsDir, file), csv);
        const job = await jobs.start({ platform: 'linkedin', accounts: [username] });
        return { account: `linkedin/${username}`, saved: file, job };
      },
    },

    {
      name: 'linkedin_imports_list',
      description: 'LinkedIn export files imported so far: when, rows, new posts, posts skipped as another account\'s, errors.',
      inputSchema: {
        type: 'object',
        properties: {
          account: { type: 'string', description: 'Only this LinkedIn account.' },
          limit:   { type: 'integer', minimum: 1, maximum: 200, description: 'Default 20.' },
        },
      },
      annotations: { readOnlyHint: true },
      async handler({ account, limit = 20 }, scope) {
        const username = account ? normalizeAccount(String(account).replace(/^linkedin\//, ''), 'linkedin') : null;
        const hidden = account ? new Set() : new Set((await hiddenScope(scope)).accounts);
        const rows = await mcpDb.query(
          `SELECT a.username, i.file_name, i.status, i.rows, i.new_posts, i.conflicts, i.newest_post_at, i.error, i.imported_at
           FROM linkedin_imports i JOIN accounts a ON a.id = i.account_id
           ${username ? 'WHERE a.username = ?' : ''}
           ORDER BY i.imported_at DESC, i.id DESC LIMIT ?`,
          username ? [username, limit] : [limit]);
        return { imports: rows.filter(row => !hidden.has(`linkedin/${row.username}`)).map(({ username: name, ...row }) => ({ account: `linkedin/${name}`, ...row })) };
      },
    },

    {
      name: 'backup_create',
      description:
        'Back up the instance now: a consistent database snapshot (integrity-checked), the encrypted vault ' +
        'file as it is, accounts, alert settings and the context files, into a new folder under backups/. ' +
        'Do it before bulk changes (drafts_persona_fix apply, many context edits). The plaintext .env is never included.',
      inputSchema: { type: 'object', properties: {} },
      async handler() {
        const outDir = path.join(backupsDir, `eanyra-${timestamp()}`);
        const executor = mcpExecutor(mcpDb);
        const { manifest } = await createBackup({
          // VACUUM INTO through the MCP connection: the snapshot is consistent while others write.
          sequelize: { query: sql => executor.run(sql) },
          outDir, includeEnv: false, appVersion: PKG.version,
          paths: {
            db: DB.storagePath, vault: PATHS.vaultFile, accounts: PATHS.accountsConfig,
            notifications: PATHS.notificationsConfig, context: PATHS.contextDir, env: PATHS.envFile,
          },
        });
        return { dir: outDir, files: manifest.files.length, bytes: manifest.files.reduce((sum, file) => sum + file.bytes, 0), notes: manifest.notes };
      },
    },

    {
      name: 'drafts_persona_fix',
      description:
        'Give each draft the persona that owns its account now (after an account moved to another persona). ' +
        'Dry run by default: lists what would change. apply: true writes it; back up first (backup_create).',
      inputSchema: {
        type: 'object',
        properties: { apply: { type: 'boolean', description: 'Write the changes. Default false (dry run).' } },
      },
      async handler({ apply = false }, scope) {
        const result = await content.reassignDraftPersonas({ apply });
        const hidden = new Set((await hiddenScope(scope)).slugs);
        const visible = draft => !hidden.has(draft.from) && !hidden.has(draft.to) && !hidden.has(draft.persona);
        return { ...result, changes: result.changes.filter(visible), unowned: result.unowned.filter(visible) };
      },
    },

    {
      name: 'sessions_status',
      description:
        'Which login (session) each account uses and whether it works: ok, MISSING, EXPIRED, logged out. ' +
        'Names and states only, never a secret. Logging in is done by the author («Акаунти» in the web UI).',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      async handler(_args, scope) {
        const entries = validateAccounts(JSON.parse(await fs.readFile(PATHS.accountsConfig, 'utf8').catch(() => '[]')))
          .filter(entry => entry.archive !== true && entry.active !== false);
        const vault = await getVault({ interactive: false }).catch(() => null);
        const hidden = new Set((await hiddenScope(scope)).accounts);
        // A login used only by accounts the agent does not see is not listed.
        const sessions = sessionReport(entries, vault).flatMap(({ kind, name, accounts: used, ok, state }) => {
          const shown = used.filter(item => !hidden.has(item.replace(/ \(publish\)$/, '')));
          return used.length && !shown.length ? [] : [{ kind, name, ok, state, accounts: shown }];
        });
        return { encrypted: await exists(PATHS.vaultFile), unlocked: Boolean(vault), sessions };
      },
    },

    {
      name: 'notify_status',
      description:
        'Alerts: which channels are on (Telegram bot, Discord) and the problems detected right now (stale ' +
        'collection, expired logins, failed jobs…). Sends nothing. Channels are set up by the author.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      async handler(_args, scope) {
        const config = await loadNotifyConfig().catch(error => ({ error: error.message }));
        const credentials = await Credentials.open({ interactive: false }).catch(() => new Credentials());
        const { problems } = await runProblemChecks({ db: mcpExecutor(mcpDb), credentials, config: null });
        const hidden = (await hiddenScope(scope)).accounts.map(key => key.split('/')[1].toLowerCase());
        return {
          configured: Boolean(config && !config.error),
          error: config?.error ?? null,
          telegram: config?.telegram ? { enabled: config.telegram.enabled } : null,
          discord: config?.discord ? { enabled: config.discord.enabled } : null,
          problems: problems.map(problem => problem.text)
            .filter(text => !hidden.some(name => text.toLowerCase().includes(name))),
        };
      },
    },
  ];
}

/** Persona slugs an agent does not see without naming them, and projects only they talk about. */
async function hiddenContext(scope) {
  if (scope?.author) return { personas: new Set(), projects: new Set() };
  const personas = [];
  const dir = path.join(PATHS.contextDir, 'personas');
  for (const name of await fs.readdir(dir).catch(() => [])) {
    if (!CONTEXT_ITEM.test(`personas/${name}`)) continue;
    try {
      const data = parseYaml(await fs.readFile(path.join(dir, name), 'utf8')) ?? {};
      personas.push({ slug: name.replace(/\.yaml$/, ''), isolated: data.disclosure === 'isolated', projects: data.projects ?? [] });
    } catch {
      // An invalid file is reported when it is read or saved.
    }
  }
  const synced = new Set((await hiddenScope(scope).catch(() => ({ slugs: [] }))).slugs);
  const isolated = personas.filter(persona => persona.isolated || synced.has(persona.slug));
  const shown = new Set(personas.filter(persona => !isolated.includes(persona)).flatMap(persona => persona.projects.map(String)));
  return {
    personas: new Set([...isolated.map(persona => persona.slug), ...synced]),
    projects: new Set(isolated.flatMap(persona => persona.projects.map(String)).filter(slug => !shown.has(slug))),
  };
}

function disclosureOf(text) {
  try {
    return parseYaml(text)?.disclosure ?? null;
  } catch {
    return null;
  }
}

async function exists(file) {
  return fs.access(file).then(() => true, () => false);
}
