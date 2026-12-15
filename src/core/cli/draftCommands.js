/**
 * eanyra drafts persona-fix [--apply] [--json]
 *
 * Drafts written before personas owned accounts (before v5.0.0) can carry the
 * old persona of an account that now belongs to another one; drafts_list of
 * that persona then shows them and the agent learns its style from them.
 * This sets each draft's persona to the current owner of its account.
 *
 * Without --apply it only shows what would change (dry run). It writes
 * nothing else and can be run again: a second run finds nothing to do.
 */

import { print } from '../../shared/utils.js';
import { createContentService } from '../mcp/tools/content.js';
import { closeDb } from '../mcp/db.js';
import database from '../teapot/database.js';

export function registerDraftCommands(program) {
  const drafts = program.command('drafts').description('Draft maintenance');

  drafts.command('persona-fix')
    .description('Set each draft\'s persona to the persona that owns its account now (dry run unless --apply)')
    .option('--apply', 'Write the changes (back up first: npm run nyra -- backup)')
    .option('--json', 'Print the result as JSON')
    .action(async ({ apply = false, json = false }) => {
      try {
        const result = await createContentService().reassignDraftPersonas({ apply });
        if (json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
          return;
        }
        printPersonaFix(result);
      } finally {
        await closeDb();
        await database.disconnect().catch(() => {});
      }
    });
}

/** The result is the command's output: printed whatever the log level. */
const line = text => process.stdout.write(`${text}\n`);

export function printPersonaFix({ apply, checked, changes, unowned, changed }) {
  line(`Checked ${checked} drafts with an account.`);
  if (!changes.length) {
    line('Every draft already has the persona that owns its account. Nothing to change.');
  } else {
    print(apply ? `Changed ${changed} of ${changes.length} drafts:` : `${changes.length} drafts would change (dry run, nothing written):`, apply ? 'success' : 'warning');
    for (const change of changes) {
      const mark = apply && !change.applied ? '  (skipped: edited meanwhile)' : '';
      line(`  #${change.id} ${change.platform}/${change.account} [${change.status}]: ${change.from ?? '(none)'} → ${change.to}${mark}`);
    }
    if (!apply) line('Back up, then apply: npm run nyra -- backup && npm run nyra -- drafts persona-fix --apply');
  }
  if (unowned.length) {
    print(`${unowned.length} drafts are for accounts that belong to no persona; left as they are:`, 'warning');
    for (const draft of unowned) line(`  #${draft.id} ${draft.platform}/${draft.account}: ${draft.persona}`);
  }
}
