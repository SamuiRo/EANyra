import fs   from 'node:fs/promises';
import path  from 'node:path';
import * as mcpDb from './db.js';
import { voiceSamples } from '../services/ContentService.js';
import { mcpExecutor } from '../services/sql.js';
import { MCP, PATHS } from '../../config/app.config.js';
import { accountKey, mergePersonaContext, isIsolated, withoutIsolatedProjects } from '../../config/personaConfig.js';
import { validateAccounts } from '../../config/accountConfig.js';
import { loadPersonas, getPersona, personaForAccount } from './personas.js';

const summary = entry => ({
  slug:        entry.slug,
  name:        entry.name,
  description: entry.description,
  type:        entry.type ?? null,
  disclosure:  entry.disclosure ?? 'public',
  linked_to:   entry.linked_to ?? [],
  topics:      entry.topics,
  accounts:    entry.accounts.map(accountKey),
});

/**
 * src/core/mcp/context.js
 *
 * Tools:
 *   personas_list — personas and the accounts each one groups
 *   context_get  — voice, bio, platform rules, active projects; per persona
 *   export_get   — latest export Markdown file as a string
 */

const EXPORTS_DIR = PATHS.exportsDir;

export function buildContextTools() {
  return [...contextTools, ...exportTools];
}

// ── context_get ───────────────────────────────────────────────────────────────

const contextTools = [
  {
    name: 'personas_list',
    description:
      'List the author\'s personas: each groups the accounts that represent one identity or theme ' +
      'across platforms (e.g. a business brand vs. a games/anime account) and has its own voice. ' +
      'Call it first when a request names an account, platform or topic, to pick the persona to write as. ' +
      'Also lists configured accounts that belong to no persona.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async handler(args, scope) {
      const all = await loadPersonas();
      // Isolated personas (and their accounts) are not listed to an agent.
      const personas = scope?.author ? all : all.filter(entry => !isIsolated(entry));
      const grouped = new Set(all.flatMap(entry => entry.accounts.map(accountKey)));
      const accounts = await configuredAccounts();
      return {
        count: personas.length,
        personas: personas.map(entry => ({ ...summary(entry), talks_about_projects: entry.projects ?? [] })),
        accounts_without_persona: accounts.map(accountKey).filter(key => !grouped.has(key)),
        next_step: personas.length
          ? 'Call context_get with persona (or the target account) before writing, and pass the same persona to posts_get for style examples.'
          : 'No personas yet: the author has no voice configured. Ask them to create a persona (web «Контекст») before writing.',
      };
    },
  },
  {
    name: 'context_get',
    description:
      'Returns the author\'s context: tone/voice, bio per platform, ' +
      'content rules per platform, and active projects with content angles and posting rules. ' +
      'Always call this before generating or suggesting any post content. ' +
      'The author may run several personas (e.g. a business brand and an anime account), each grouping ' +
      'accounts across platforms with its own voice, bio and platform rules (nothing is shared between ' +
      'personas). When writing for a specific account, pass account (e.g. "twitter/name") or persona. ' +
      'Never mix the voice or projects of different personas. Without arguments the result lists the ' +
      'personas and the active projects. With a persona or account the result also has voice_samples: ' +
      'the author\'s edits of agent drafts (agent_text → author_text), drafts they rejected with the reason and ' +
      'their review feedback (what to change in a text), for that persona only (and that account\'s platform). ' +
      'Follow the edits and avoid what was rejected or asked to change.',
    inputSchema: {
      type: 'object',
      properties: {
        key: {
          type:        'string',
          description:
            'Return only a specific key: ' +
            '"project.<slug>" or "persona.<slug>". ' +
            'Omit to get the full context.',
        },
        persona: {
          type:        'string',
          description: 'Persona slug. Returns the context to write as that persona.',
        },
        account: {
          type:        'string',
          description: 'Target account as "platform/username" (or a username with platform). Resolves its persona.',
        },
        platform: {
          type:        'string',
          description: 'Platform of account when account has no "platform/" prefix.',
        },
      },
    },
    async handler({ key, persona, account, platform } = {}, scope) {
      if (persona || account) {
        const global = await loadGlobalContext();
        const byAccount = account ? await personaForAccount(account, platform) : null;
        const restricted = isIsolated(byAccount) && !scope?.author;
        if (persona && account && byAccount?.slug !== persona) {
          throw new Error(`Account ${account} does not belong to persona "${persona}"${byAccount && !restricted ? ` (it belongs to "${byAccount.slug}")` : ''}.`);
        }
        if (restricted && !persona) {
          throw new Error(`Account ${account} is restricted: pass its persona slug explicitly to write for it.`);
        }
        const selected = persona ? await getPersona(persona) : byAccount;
        if (!selected) {
          const personas = (await loadPersonas()).filter(entry => scope?.author || !isIsolated(entry));
          return {
            ...global,
            persona: null,
            voice: {}, bio: {}, platforms: {},
            note: `Account ${account} belongs to no persona, so it has no voice or platform rules. ` +
              (personas.length ? `Ask the user which persona it belongs to (${personas.map(p => p.slug).join(', ')}) ` : 'Ask the user to create a persona ') +
              'and to assign the account in the web UI («Акаунти» → edit → Персона) before writing for it.',
          };
        }
        const context = mergePersonaContext(global, selected, await loadPersonas());
        const samplePlatform = account ? (account.includes('/') ? account.split('/')[0] : platform)?.toLowerCase() : null;
        context.voice_samples = await voiceSamples(mcpExecutor(mcpDb), { persona: selected.slug, platform: samplePlatform ?? null });
        return context;
      }

      if (key) {
        const row = await mcpDb.queryOne(
          'SELECT value FROM user_context WHERE key = ?',
          [key],
        );
        if (!row) {
          return {
            error: `Context key "${key}" not found. Run "eanyra context sync" to populate.`,
          };
        }
        return { key, value: tryParse(row.value, row.value) };
      }

      const ctx = await loadGlobalContext();
      const all = await loadPersonas();
      const personas = scope?.author ? all : all.filter(entry => !isIsolated(entry));
      ctx.personas = personas.map(summary);
      ctx.projects = withoutIsolatedProjects(ctx.projects, all, scope);
      ctx.note = personas.length
        ? 'Voice, bio and platform rules belong to each persona. Before writing for a specific account, call ' +
          'context_get with that account or persona.'
        : 'No personas yet: the author has no voice configured. Ask them to create a persona (web «Контекст»).';
      return ctx;
    },
  },
];

// accounts.json is current even before the next scrape syncs the accounts table.
async function configuredAccounts() {
  try {
    return validateAccounts(JSON.parse(await fs.readFile(PATHS.accountsConfig, 'utf8')))
      .filter(entry => entry.active !== false && entry.archive !== true);
  } catch {
    return mcpDb.query(`SELECT platform, username FROM accounts
      WHERE is_active = 1 AND is_archived = 0 ORDER BY platform, username`);
  }
}

export async function loadGlobalContext() {
  const rows = await mcpDb.query('SELECT key, value FROM user_context ORDER BY key');
  const ctx  = {};
  for (const row of rows) {
    // Projects come from the projects table below; personas are listed separately;
    // voice/bio/platforms rows are from the old shared files and no longer used.
    if (row.key.startsWith('project.') || row.key.startsWith('persona.') || ['voice', 'bio', 'platforms'].includes(row.key)) continue;
    ctx[row.key] = tryParse(row.value, row.value);
  }

  const projects = await mcpDb.query(`
    SELECT slug, name, status, description,
           tech_stack, links, content_angles, posting_rules
    FROM   projects
    WHERE  status = 'active'
    ORDER  BY slug
  `);

  ctx.projects = projects.map(p => ({
    slug:           p.slug,
    name:           p.name,
    status:         p.status,
    description:    p.description,
    tech_stack:     tryParse(p.tech_stack,     []),
    links:          tryParse(p.links,          {}),
    content_angles: tryParse(p.content_angles, []),
    posting_rules:  tryParse(p.posting_rules,  []),
  }));

  return ctx;
}

// ── export_get ────────────────────────────────────────────────────────────────

const exportTools = [
  {
    name: 'export_get',
    description:
      'Return the latest export Markdown file from instance/data/exports/ as a string. ' +
      'Export files are generated by "npm run export" and contain your voice, ' +
      'platform rules, active projects, recent posts, and pending signals — ' +
      'everything needed for a content session in one document. ' +
      'Use as a fast alternative to calling context_get + posts_get + signals_get separately.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type:        'string',
          description:
            'Specific filename to load, e.g. "export-2025-04-01.md". ' +
            'Omit to get the most recent file.',
        },
        max_chars: {
          type:        'integer',
          description: `Truncate content to this many characters (default ${MCP.exportMaxChars}).`,
          default:     MCP.exportMaxChars,
        },
      },
    },
    async handler({ file, max_chars = MCP.exportMaxChars } = {}) {
      let files;
      try {
        const entries = await fs.readdir(EXPORTS_DIR);
        files = entries
          .filter(f => f.startsWith('export-') && f.endsWith('.md'))
          .sort()
          .reverse(); // newest first
      } catch {
        return {
          error:
            `Export directory not found: ${EXPORTS_DIR}. ` +
            'Run "npm run export" first.',
        };
      }

      if (!files.length) {
        return {
          error: 'No export files found in instance/data/exports/. Run "npm run export" to generate one.',
        };
      }

      const target = file ? files.find(f => f === file) : files[0];

      if (!target) {
        return { error: `File "${file}" not found.`, available: files };
      }

      const filePath = path.join(EXPORTS_DIR, target);
      const stat     = await fs.stat(filePath);
      let content    = await fs.readFile(filePath, 'utf-8');

      const truncated = content.length > max_chars;
      if (truncated) {
        content = content.slice(0, max_chars) + '\n\n[… truncated — increase max_chars to see more]';
      }

      return {
        file:            target,
        generated_at:    stat.mtime.toISOString(),
        size_chars:      content.length,
        truncated,
        available_files: files,
        content,
      };
    },
  },
];

// ── Helpers ───────────────────────────────────────────────────────────────────

function tryParse(raw, fallback) {
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}
