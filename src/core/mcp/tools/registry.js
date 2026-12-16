/**
 * The resource registry: what the author has (accounts, channels, bots, apps,
 * servers, sites…), who it belongs to (personas, characters, projects) and
 * what can be put to use. One call, resources_overview, gives the whole
 * picture; the rest create and change entries. No secrets, no deleting.
 */

import { PATHS } from '../../../config/app.config.js';
import { AccountConfigService } from '../../services/AccountConfigService.js';
import { RegistryService } from '../../services/RegistryService.js';
import { mcpExecutor } from '../../services/sql.js';
import { readLocalImage, saveAvatar } from '../../registry/avatars.js';
import { REGISTRY_STATUSES } from '../../registry/catalog.js';
import * as mcpDb from '../db.js';
import { loadPersonas } from '../personas.js';

const fail = message => Object.assign(new Error(message), { status: 400 });
const STATUS = { type: 'string', enum: Object.keys(REGISTRY_STATUSES) };
const LIST = description => ({ type: 'array', items: { type: 'string' }, description });
const LINKS = {
  personas: LIST('Persona slugs it belongs to (replaces the current list; [] clears it).'),
  projects: LIST('Project slugs it serves (replaces the current list; [] clears it).'),
};

export function createRegistryService() {
  return new RegistryService({
    db: mcpExecutor(mcpDb),
    personas: loadPersonas,
    accounts: () => new AccountConfigService().list(),
    projects: () => mcpDb.query('SELECT slug, name FROM projects ORDER BY slug'),
  });
}

export function buildRegistryTools({ registry = createRegistryService(), mediaDir = PATHS.mediaDir } = {}) {
  return [
    {
      name: 'resources_overview',
      description:
        'Everything the author has and can use, in one answer: accounts, channels, groups, bots, apps, servers, pages, sites… ' +
        'on any platform (collected accounts from accounts.json included), the characters they belong to, ' +
        'and the personas and projects each serves. Grouped by_persona, by_character, by_project and by_platform (ids into ' +
        'resources/characters); unused = reserved, spare or idea (free to put to work); needed = still to create; ' +
        'missing = a platform a persona has rules for but no working resource; unassigned = belongs to nobody. ' +
        'Read the note and purpose of a resource before suggesting a use. Filters narrow the answer.',
      inputSchema: {
        type: 'object',
        properties: {
          persona:   { type: 'string', description: 'Only what belongs to this persona (slug).' },
          character: { type: 'string', description: 'Only this character (name or id) and its resources.' },
          project:   { type: 'string', description: 'Only what serves this project (slug).' },
          platform:  { type: 'string', description: 'Only this platform, e.g. telegram, twitter, discord.' },
          status:    { type: 'string', description: `One state (${Object.keys(REGISTRY_STATUSES).join(', ')}) or "unused".` },
          include_archived: { type: 'boolean' },
        },
      },
      annotations: { readOnlyHint: true },
      async handler(args, scope) {
        return registry.overview({ ...args, includeArchived: args.include_archived }, scope);
      },
    },

    {
      name: 'resource_save',
      description:
        'Add a resource to the registry (no id) or change one (id; only the fields given change). ' +
        'platform and kind are slugs: known ones are listed in resources_overview catalog, any other is accepted ' +
        '(e.g. platform "mastodon", kind "newsletter"). A bot, channel or app of a character links to it with characters. ' +
        'For an account EANyra collects, pass account_key "platform/username" from accounts.json instead of a second entry. ' +
        'Never put tokens or passwords in any field: they are refused. Check resources_overview first so nothing is added twice.',
      inputSchema: {
        type: 'object',
        properties: {
          id:          { type: 'integer', description: 'Only to change an existing resource.' },
          platform:    { type: 'string', description: 'telegram, twitter, linkedin, discord, github, instagram, youtube, website… or your own.' },
          kind:        { type: 'string', description: 'account, channel, group, bot, app, server, page, site, domain… or your own.' },
          name:        { type: 'string' },
          handle:      { type: 'string', description: '@name, username or address as the platform shows it.' },
          url:         { type: 'string', description: 'Full http(s) link.' },
          avatar:      { type: 'string', description: 'A https image link, or the "avatars/…" file avatar_save returned.' },
          status:      { ...STATUS, description: 'active, main, reserved, spare, idea (not decided), needed (to create), inactive.' },
          purpose:     { type: 'string', description: 'What it is for, in one line.' },
          note:        { type: 'string', description: 'The author\'s own words about it, as long as needed.' },
          account_key: { type: 'string', description: '"platform/username" of the accounts.json entry; empty to unlink.' },
          characters:  LIST('Characters (name or id) it belongs to (replaces the current list).'),
          ...LINKS,
        },
      },
      async handler(args) {
        return registry.saveResource(args);
      },
    },

    {
      name: 'resource_archive',
      description: 'Archive a resource (or bring it back with archived: false). Nothing is deleted; archived ones show with include_archived.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'integer' }, archived: { type: 'boolean', default: true } },
        required: ['id'],
      },
      async handler({ id, archived = true }) {
        return registry.setArchived('resources', id, archived);
      },
    },

    {
      name: 'character_save',
      description:
        'Add a character (no id) or change one: a personality with its own name and look that bots, channels or apps ' +
        'are built around; a character may have no platform yet. Not a persona (a persona groups accounts for content). ' +
        'Link its bots and channels from resource_save with characters.',
      inputSchema: {
        type: 'object',
        properties: {
          id:          { type: 'integer', description: 'Only to change an existing character.' },
          name:        { type: 'string' },
          role:        { type: 'string', description: 'Its job in one line, e.g. "editor-in-chief", "request manager".' },
          description: { type: 'string', description: 'Who it is, its character and history.' },
          avatar:      { type: 'string', description: 'A https image link, or the "avatars/…" file avatar_save returned.' },
          status:      STATUS,
          ...LINKS,
        },
      },
      async handler(args) {
        return registry.saveCharacter(args);
      },
    },

    {
      name: 'character_archive',
      description: 'Archive a character (or bring it back with archived: false). Nothing is deleted.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'integer' }, archived: { type: 'boolean', default: true } },
        required: ['id'],
      },
      async handler({ id, archived = true }) {
        return registry.setArchived('characters', id, archived);
      },
    },

    {
      name: 'avatar_save',
      description:
        'Store an avatar image (png, jpg, webp, gif; up to 3 MB) in the instance media folder and return its ' +
        '"avatars/…" name for resource_save or character_save. Give from_path (an absolute path to a local file ' +
        'the author named) or data_base64.',
      inputSchema: {
        type: 'object',
        properties: {
          name:        { type: 'string', description: 'Whose avatar: becomes part of the file name.' },
          from_path:   { type: 'string' },
          data_base64: { type: 'string' },
        },
      },
      async handler({ name, from_path: fromPath, data_base64: data }) {
        if (Boolean(fromPath) === Boolean(data)) throw fail('Give either from_path or data_base64.');
        const bytes = fromPath ? await readLocalImage(fromPath) : Buffer.from(String(data).replace(/^data:[^,]*,/, ''), 'base64');
        return saveAvatar({ mediaDir, name, bytes });
      },
    },
  ];
}
