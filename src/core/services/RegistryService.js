/**
 * The registry of what the author has: accounts, channels, bots, apps,
 * servers, sites… on any platform, and the characters they belong to.
 *
 * - A resource or character links to any number of personas (slug),
 *   characters (id) and projects (slug); there is no «one per platform» rule.
 * - Accounts EANyra collects stay in accounts.json; a resource may point at
 *   one (account_key) to add a note, avatar or links. An accounts.json entry
 *   without a resource still shows in the overview, so nothing is listed twice
 *   and nothing is missing.
 * - No secrets: a value that looks like a token is refused. No deleting:
 *   archive only.
 * - Agents never see what belongs to an isolated persona unless they name it.
 */

import { accountKey } from '../../config/accountConfig.js';
import { isIsolated, withoutIsolatedProjects } from '../../config/personaConfig.js';
import {
  REGISTRY_KINDS, REGISTRY_PLATFORMS, REGISTRY_STATUSES, UNUSED_STATUSES,
  kindLabel, platformLabel, registrySlug,
} from '../registry/catalog.js';

const fail = message => Object.assign(new Error(message), { status: 400 });
const PERSONA = /^[a-z0-9][a-z0-9-]{0,63}$/;
const AVATAR_FILE = /^avatars\/[a-z0-9][a-z0-9._-]{0,100}\.(png|jpe?g|webp|gif)$/;

/** Values that are credentials, not descriptions. */
const SECRET_PATTERNS = [
  /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/,                 // Telegram bot token
  /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/,     // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{20,}\b/,               // Slack
  /\bsk-[A-Za-z0-9_-]{20,}\b/,                      // API keys of that shape
  /\b[MN][A-Za-z\d]{23,25}\.[\w-]{6}\.[\w-]{27,}\b/, // Discord bot token
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(password|passwd|пароль|token|токен|api[_ -]?key|secret)\s*[:=]\s*\S+/i,
];

function assertNoSecret(field, value) {
  if (typeof value === 'string' && SECRET_PATTERNS.some(pattern => pattern.test(value))) {
    throw fail(`${field} looks like it holds a token or password. The registry keeps no secrets: store logins and tokens in the vault (web UI «Налаштування»).`);
  }
}

function text(field, value, max) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const clean = String(value).trim();
  if (!clean) return null;
  if (clean.length > max) throw fail(`${field} is longer than ${max} characters.`);
  assertNoSecret(field, clean);
  return clean;
}

function link(field, value) {
  const clean = text(field, value, 2000);
  if (clean == null) return clean;
  let parsed;
  try { parsed = new URL(clean); } catch { throw fail(`${field} must be a full http(s) link.`); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw fail(`${field} must be an http(s) link.`);
  return parsed.href;
}

/** An avatar is a https link or a file saved with avatar_save ("avatars/…"). */
function avatar(value) {
  if (value === undefined || value === null || value === '') return value === '' ? null : value;
  const clean = String(value).trim();
  if (AVATAR_FILE.test(clean)) return clean;
  if (/^https:\/\//i.test(clean)) return link('avatar', clean);
  throw fail('avatar must be a https link or a file saved with avatar_save ("avatars/…").');
}

function status(value) {
  if (value === undefined) return undefined;
  const clean = String(value ?? '').trim().toLowerCase() || 'active';
  if (!REGISTRY_STATUSES[clean]) throw fail(`status must be one of: ${Object.keys(REGISTRY_STATUSES).join(', ')}.`);
  return clean;
}

const unique = values => [...new Set(values)];

export class RegistryService {
  /**
   * @param {{ db: { all: Function, get: Function, run: Function },
   *           personas: () => Promise<object[]>, accounts: () => Promise<object[]>,
   *           projects: () => Promise<{ slug: string, name: string }[]>,
   *           now?: () => Date }} deps
   */
  constructor({ db, personas, accounts, projects, now = () => new Date() }) {
    this.db = db;
    this.personas = personas;
    this.accounts = accounts;
    this.projects = projects;
    this.now = now;
  }

  // ── Writing ────────────────────────────────────────────────────────────────

  /** Create (no id) or change a resource; links given are replaced as a whole. */
  async saveResource(input) {
    const id = input.id ?? null;
    const current = id ? await this.db.get('SELECT * FROM resources WHERE id = ?', [id]) : null;
    if (id && !current) throw fail(`There is no resource ${id}.`);

    const platform = input.platform !== undefined ? registrySlug(input.platform, 'platform') : current?.platform;
    const kind = input.kind !== undefined ? registrySlug(input.kind, 'kind') : current?.kind;
    const name = input.name !== undefined ? text('name', input.name, 200) : current?.name;
    if (!platform) throw fail('platform is required.');
    if (!kind) throw fail('kind is required (account, channel, bot, app, server, page, site… or your own).');
    if (!name) throw fail('name is required.');

    const values = {
      platform, kind, name,
      handle: text('handle', input.handle, 200),
      url: link('url', input.url),
      avatar: avatar(input.avatar),
      status: status(input.status),
      purpose: text('purpose', input.purpose, 300),
      note: text('note', input.note, 8000),
      account_key: input.account_key === undefined ? undefined : await this.#accountKey(input.account_key, platform),
    };
    if (values.account_key) {
      const taken = await this.db.get('SELECT id FROM resources WHERE account_key = ? AND id IS NOT ?', [values.account_key, id]);
      if (taken) throw fail(`${values.account_key} already has resource ${taken.id}; change that one.`);
    }
    const links = await this.#links(input, { allowCharacters: true });

    const stamp = this.now().toISOString();
    let resourceId = id;
    if (current) {
      const fields = Object.entries(values).filter(([, value]) => value !== undefined);
      await this.db.run(`UPDATE resources SET ${fields.map(([key]) => `${key} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
        [...fields.map(([, value]) => value), stamp, id]);
    } else {
      const row = { ...values, status: values.status ?? 'active' };
      const fields = Object.entries(row).filter(([, value]) => value !== undefined);
      const result = await this.db.run(
        `INSERT INTO resources (${fields.map(([key]) => key).join(', ')}, is_archived, created_at, updated_at)
         VALUES (${fields.map(() => '?').join(', ')}, 0, ?, ?)`,
        [...fields.map(([, value]) => value), stamp, stamp]);
      resourceId = result.lastID;
    }
    await this.#replaceLinks('resource', resourceId, links);
    return { resource: await this.#resource(resourceId), warnings: links.warnings };
  }

  /** Create (no id) or change a character; links given are replaced as a whole. */
  async saveCharacter(input) {
    const id = input.id ?? null;
    const current = id ? await this.db.get('SELECT * FROM characters WHERE id = ?', [id]) : null;
    if (id && !current) throw fail(`There is no character ${id}.`);
    const name = input.name !== undefined ? text('name', input.name, 120) : current?.name;
    if (!name) throw fail('name is required.');
    const clash = await this.db.get('SELECT id FROM characters WHERE lower(name) = lower(?) AND id IS NOT ?', [name, id]);
    if (clash) throw fail(`There is already a character "${name}" (${clash.id}).`);

    const values = {
      name,
      role: text('role', input.role, 200),
      description: text('description', input.description, 8000),
      avatar: avatar(input.avatar),
      status: status(input.status),
    };
    const links = await this.#links(input, { allowCharacters: false });
    const stamp = this.now().toISOString();
    let characterId = id;
    if (current) {
      const fields = Object.entries(values).filter(([, value]) => value !== undefined);
      await this.db.run(`UPDATE characters SET ${fields.map(([key]) => `${key} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
        [...fields.map(([, value]) => value), stamp, id]);
    } else {
      const row = { ...values, status: values.status ?? 'active' };
      const fields = Object.entries(row).filter(([, value]) => value !== undefined);
      const result = await this.db.run(
        `INSERT INTO characters (${fields.map(([key]) => key).join(', ')}, is_archived, created_at, updated_at)
         VALUES (${fields.map(() => '?').join(', ')}, 0, ?, ?)`,
        [...fields.map(([, value]) => value), stamp, stamp]);
      characterId = result.lastID;
    }
    await this.#replaceLinks('character', characterId, links);
    return { character: await this.#character(characterId), warnings: links.warnings };
  }

  /** Archive or bring back; nothing is deleted. */
  async setArchived(table, id, archived) {
    const row = await this.db.get(`SELECT id FROM ${table} WHERE id = ?`, [id]);
    if (!row) throw fail(`There is no ${table === 'resources' ? 'resource' : 'character'} ${id}.`);
    await this.db.run(`UPDATE ${table} SET is_archived = ?, updated_at = ? WHERE id = ?`, [archived ? 1 : 0, this.now().toISOString(), id]);
    return table === 'resources' ? { resource: await this.#resource(id) } : { character: await this.#character(id) };
  }

  async #accountKey(value, platform) {
    if (value === null || value === '') return null;
    const key = String(value).trim();
    const entry = (await this.accounts()).find(account => accountKey(account) === key);
    if (!entry) throw fail(`${key} is not in accounts.json (account_save adds it).`);
    if (entry.platform !== platform) throw fail(`${key} is a ${entry.platform} account, not ${platform}.`);
    return key;
  }

  /** Validate personas / characters / projects given in the input. */
  async #links(input, { allowCharacters }) {
    const result = { warnings: [] };
    if (input.personas !== undefined) {
      const known = new Set((await this.personas()).map(persona => persona.slug));
      result.personas = unique((input.personas ?? []).map(slug => String(slug).trim()));
      for (const slug of result.personas) {
        if (!known.has(slug)) throw fail(`Unknown persona "${slug}" (personas_list shows them).`);
      }
    }
    if (input.projects !== undefined) {
      result.projects = unique((input.projects ?? []).map(slug => String(slug).trim().toLowerCase()));
      const known = new Set((await this.projects()).map(project => project.slug));
      for (const slug of result.projects) {
        if (!PERSONA.test(slug)) throw fail(`Project "${slug}" must be a slug like "my-project".`);
        if (!known.has(slug)) result.warnings.push(`Project "${slug}" has no projects/${slug}.yaml yet; the link is kept.`);
      }
    }
    if (input.characters !== undefined) {
      if (!allowCharacters) throw fail('A character links to personas and projects, not to other characters.');
      const characters = await this.db.all('SELECT id, name FROM characters');
      result.characters = unique((input.characters ?? []).map(ref => {
        const found = characters.find(character => String(character.id) === String(ref).trim()
          || character.name.toLowerCase() === String(ref).trim().toLowerCase());
        if (!found) throw fail(`Unknown character "${ref}": create it with character_save first.`);
        return String(found.id);
      }));
    }
    return result;
  }

  async #replaceLinks(subjectType, subjectId, links) {
    for (const [field, ownerType] of [['personas', 'persona'], ['characters', 'character'], ['projects', 'project']]) {
      if (!links[field]) continue;
      await this.db.run('DELETE FROM registry_links WHERE subject_type = ? AND subject_id = ? AND owner_type = ?', [subjectType, subjectId, ownerType]);
      for (const owner of links[field]) {
        await this.db.run('INSERT INTO registry_links (subject_type, subject_id, owner_type, owner_id) VALUES (?, ?, ?, ?)',
          [subjectType, subjectId, ownerType, owner]);
      }
    }
  }

  async #resource(id) {
    return (await this.overview({ includeArchived: true }, { author: true })).resources.find(item => item.id === id);
  }

  async #character(id) {
    return (await this.overview({ includeArchived: true }, { author: true })).characters.find(item => item.id === id);
  }

  // ── Reading ────────────────────────────────────────────────────────────────

  /**
   * Everything in one answer, grouped by persona, character, project and
   * platform, with what is unused, what is needed and what is missing.
   * @param {{ persona?: string, character?: string|number, project?: string, platform?: string,
   *           status?: string, includeArchived?: boolean }} filter
   * @param {{ author?: boolean }} scope
   */
  async overview(filter = {}, scope = {}) {
    const [personas, accounts, projects, resourceRows, characterRows, links] = await Promise.all([
      this.personas(), this.accounts(), this.projects(),
      this.db.all('SELECT * FROM resources ORDER BY platform, kind, name'),
      this.db.all('SELECT * FROM characters ORDER BY name'),
      this.db.all('SELECT * FROM registry_links'),
    ]);
    const personaByAccount = new Map(personas.flatMap(persona => (persona.accounts ?? []).map(entry => [accountKey(entry), persona.slug])));
    const ownersOf = (type, id) => {
      const own = links.filter(row => row.subject_type === type && String(row.subject_id) === String(id));
      return {
        personas: own.filter(row => row.owner_type === 'persona').map(row => row.owner_id),
        characters: own.filter(row => row.owner_type === 'character').map(row => Number(row.owner_id)),
        projects: own.filter(row => row.owner_type === 'project').map(row => row.owner_id),
      };
    };

    const characters = characterRows.map(row => ({
      id: row.id, name: row.name, role: row.role, description: row.description, avatar: row.avatar,
      status: row.status, status_label: REGISTRY_STATUSES[row.status] ?? row.status, archived: Boolean(row.is_archived),
      ...(({ personas: p, projects: j }) => ({ personas: p, projects: j }))(ownersOf('character', row.id)),
    }));
    const characterName = new Map(characters.map(character => [character.id, character.name]));

    const registered = new Set(resourceRows.map(row => row.account_key).filter(Boolean));
    const resources = resourceRows.map(row => {
      const owners = ownersOf('resource', row.id);
      const collectedPersona = row.account_key ? personaByAccount.get(row.account_key) : null;
      return {
        id: row.id, platform: row.platform, platform_label: platformLabel(row.platform), kind: row.kind, kind_label: kindLabel(row.kind),
        name: row.name, handle: row.handle, url: row.url, avatar: row.avatar,
        status: row.status, status_label: REGISTRY_STATUSES[row.status] ?? row.status,
        purpose: row.purpose, note: row.note, account_key: row.account_key, collected: Boolean(row.account_key),
        personas: unique([...owners.personas, ...(collectedPersona ? [collectedPersona] : [])]),
        characters: owners.characters.map(id => ({ id, name: characterName.get(id) ?? `#${id}` })),
        projects: owners.projects, archived: Boolean(row.is_archived),
      };
    });
    // Collected accounts not yet in the registry: shown, never stored twice.
    for (const entry of accounts) {
      const key = accountKey(entry);
      if (registered.has(key)) continue;
      const persona = personaByAccount.get(key);
      resources.push({
        id: `account:${key}`, platform: entry.platform, platform_label: platformLabel(entry.platform), kind: 'account', kind_label: kindLabel('account'),
        name: entry.display_name ?? entry.username, handle: entry.username, url: null, avatar: null,
        status: entry.active === false ? 'inactive' : 'active', status_label: REGISTRY_STATUSES[entry.active === false ? 'inactive' : 'active'],
        purpose: null, note: null, account_key: key, collected: true, from_accounts_json: true,
        personas: persona ? [persona] : [], characters: [], projects: [], archived: entry.archive === true,
      });
    }

    // What an agent may not see: anything tied to an isolated persona it did not name.
    const hidden = scope.author ? new Set() : new Set(personas.filter(isIsolated).map(persona => persona.slug).filter(slug => slug !== filter.persona));
    const visible = item => !item.personas.some(slug => hidden.has(slug));
    const visiblePersonas = personas.filter(persona => !hidden.has(persona.slug));

    const characterRef = filter.character === undefined ? null : String(filter.character).toLowerCase();
    const wantCharacter = character => characterRef === null || String(character.id) === characterRef || character.name.toLowerCase() === characterRef;
    const wantStatus = value => !filter.status || (filter.status === 'unused' ? UNUSED_STATUSES.includes(value) : value === filter.status);
    const platformFilter = filter.platform ? registrySlug(filter.platform, 'platform') : null;

    const shownCharacters = characters.filter(character => visible(character)
      && (filter.includeArchived || !character.archived)
      && wantCharacter(character)
      && (!filter.persona || character.personas.includes(filter.persona))
      && (!filter.project || character.projects.includes(filter.project)));
    const characterIds = new Set(shownCharacters.map(character => character.id));
    const shown = resources.filter(item => visible(item)
      && (filter.includeArchived || !item.archived)
      && (!filter.persona || item.personas.includes(filter.persona))
      && (!filter.project || item.projects.includes(filter.project))
      && (characterRef === null || item.characters.some(character => characterIds.has(character.id)))
      && (!platformFilter || item.platform === platformFilter)
      && wantStatus(item.status));
    const idsWhere = test => shown.filter(test).map(item => item.id);

    for (const character of shownCharacters) {
      character.resources = shown.filter(item => item.characters.some(entry => entry.id === character.id)).map(item => item.id);
    }

    const projectName = new Map(projects.map(project => [project.slug, project.name]));
    const projectSlugs = unique([...shown.flatMap(item => item.projects), ...shownCharacters.flatMap(character => character.projects)]).sort();
    const platforms = unique(shown.map(item => item.platform)).sort();

    // A persona's platforms (platforms.<id> in its file) without a working resource there.
    const missing = [];
    const byPersona = visiblePersonas
      .filter(persona => !filter.persona || persona.slug === filter.persona)
      .map(persona => {
        const own = shown.filter(item => item.personas.includes(persona.slug));
        const working = new Set(own.filter(item => item.status !== 'needed' && item.status !== 'inactive').map(item => item.platform));
        const wanted = Object.keys(persona.platforms ?? {});
        const lacking = wanted.filter(platform => !working.has(platform));
        for (const platform of lacking) missing.push({ persona: persona.slug, platform, platform_label: platformLabel(platform) });
        return {
          slug: persona.slug, name: persona.name ?? persona.slug,
          platforms: unique(own.map(item => item.platform)).sort(),
          resources: own.map(item => item.id),
          characters: shownCharacters.filter(character => character.personas.includes(persona.slug)).map(character => character.id),
          missing_platforms: lacking,
        };
      });

    const countBy = (items, key) => items.reduce((counts, item) => ({ ...counts, [item[key]]: (counts[item[key]] ?? 0) + 1 }), {});
    return {
      totals: {
        resources: shown.length, characters: shownCharacters.length,
        by_platform: countBy(shown, 'platform'), by_status: countBy(shown, 'status'),
      },
      resources: shown,
      characters: shownCharacters,
      by_persona: byPersona,
      by_character: shownCharacters.map(character => ({ id: character.id, name: character.name, resources: character.resources })),
      by_project: projectSlugs.map(slug => ({
        slug, name: projectName.get(slug) ?? slug, known: projectName.has(slug),
        resources: idsWhere(item => item.projects.includes(slug)),
        characters: shownCharacters.filter(character => character.projects.includes(slug)).map(character => character.id),
        platforms: unique(shown.filter(item => item.projects.includes(slug)).map(item => item.platform)).sort(),
      })),
      by_platform: platforms.map(platform => ({ platform, label: platformLabel(platform), resources: idsWhere(item => item.platform === platform) })),
      unused: idsWhere(item => UNUSED_STATUSES.includes(item.status)),
      needed: idsWhere(item => item.status === 'needed'),
      unassigned: idsWhere(item => !item.personas.length && !item.characters.length && !item.projects.length),
      missing,
      catalog: {
        platforms: Object.fromEntries(Object.entries(REGISTRY_PLATFORMS).map(([id, info]) => [id, info.label])),
        kinds: REGISTRY_KINDS, statuses: REGISTRY_STATUSES, unused_statuses: UNUSED_STATUSES,
        // What links may point at.
        personas: visiblePersonas.map(persona => ({ slug: persona.slug, name: persona.name ?? persona.slug })),
        projects: withoutIsolatedProjects(projects, personas, scope).map(project => ({ slug: project.slug, name: project.name })),
      },
    };
  }
}
