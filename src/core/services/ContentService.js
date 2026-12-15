/**
 * The AI content loop on top of collected data:
 *
 *   signals (GitHub, manual ideas) ──► drafts (per persona/platform/account)
 *        ▲                                   │ review in the web UI
 *        └── marked used on publication ◄────┘ publish: Telegram (bot/MTProto)
 *                                              or manually (X, LinkedIn) + URL
 *
 * plus a content plan that compares each account's real posting rhythm with
 * the persona's `posting_frequency`.
 *
 * Shared by MCP tools and the web UI through a SQL executor (see sql.js).
 */

import { createHash, randomUUID } from 'node:crypto';

import { PLATFORM_CATALOG, DRAFT_PLATFORMS, PROFILE_METRIC_PLATFORMS, profileMetrics, textLimit } from '../../platforms/catalog.js';
import { mergePersonaContext, isIsolated } from '../../config/personaConfig.js';
import { normalizeAccount } from '../../config/accountConfig.js';
import { parseJson } from './sql.js';
import { linkPublishedDrafts, platformIdFromUrl } from './draftLinks.js';
import { parseFrequency } from '../../shared/frequency.js';
import { ProfileMetricsRepository } from '../teapot/repositories/ProfileMetricsRepository.js';
import {
  PostAnalyticsRepository, POST_ANALYTICS_COUNT_KEYS, OUT_OF_NETWORK, POST_FORMATS, MAX_DEMOGRAPHICS,
} from '../teapot/repositories/PostAnalyticsRepository.js';

export { parseFrequency };

export const DRAFT_STATUSES = ['draft', 'needs_changes', 'approved', 'published', 'discarded'];
/** Drafts still waiting for a decision or a revision. */
const OPEN_STATUSES = ['draft', 'needs_changes', 'approved'];
/** What a media item of a draft is, and whether it still has to be made. */
export const MEDIA_KINDS = ['image', 'screenshot', 'slide', 'video'];
export const MEDIA_STATUSES = ['todo', 'ready'];
const MAX_MEDIA = 20;
/** The author's three review actions in the web UI. */
export const REVIEW_ACTIONS = ['discard', 'changes', 'approve'];
/** Who wrote a revision: the agent (MCP), the author (web UI, publication) or unknown (before v5.3.0). */
export const REVISION_AUTHORS = ['agent', 'author', 'unknown'];
const SAMPLE_TEXT = 1500;
const MAX_REASON = 2000;
const COUNTS = ['likes', 'reposts', 'replies', 'views'];
const MAX_TEXT = 20_000;
const DAY = 864e5;

export class ContentService {
  /**
   * @param {import('./sql.js').Executor} db
   * @param {{
   *   loadAccounts: () => Promise<object[]>,        validated accounts.json entries
   *   loadPersonas: () => Promise<object[]>,        synced personas
   *   loadGlobalContext: () => Promise<object>,     voice/bio/platforms/projects
   *   now?: () => Date,
   * }} deps
   */
  constructor(db, { loadAccounts, loadPersonas, loadGlobalContext, now = () => new Date() }) {
    this.db = db;
    this.loadAccounts = loadAccounts;
    this.loadPersonas = loadPersonas;
    this.loadGlobalContext = loadGlobalContext;
    this.now = now;
  }

  // ── Drafts ────────────────────────────────────────────────────────────────

  /**
   * `version_of` makes the draft a version of another one: the same idea for
   * another platform or account of the same persona. The persona comes from
   * that draft; the account may be omitted when the persona has one account
   * on the platform; signal_ids default to that draft's.
   */
  async createDraft({ platform, account, persona, text, signal_ids, notes = null, media = [], document_file = null, created_by = 'ai', version_of = null }) {
    const version = version_of === null || version_of === undefined ? null : await this.#versionTarget(version_of, { platform, account, persona });
    const target = version ?? await this.#resolveTarget({ platform, account, persona });
    const body = assertText(text, target.platform);
    const plan = normalizeMedia(media);
    const documentFile = normalizeDocumentFile(document_file);
    const signals = await this.#assertSignals(signal_ids ?? version?.signal_ids ?? []);
    const ts = this.#ts();
    if (!['ai', 'user'].includes(created_by)) throw new Error('created_by must be ai or user.');
    const { lastID } = await this.db.run(
      `INSERT INTO drafts (persona, platform, account, text, status, signal_ids, notes, media, document_file, created_by, parent_id, idea_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [target.persona, target.platform, target.account, body, JSON.stringify(signals), notes,
        plan.length ? JSON.stringify(plan) : null, documentFile, created_by, version?.parent_id ?? null, version?.idea_id ?? null, ts, ts],
    );
    await this.#addRevision(lastID, body, created_by === 'user' ? 'author' : 'agent', 'created', ts);
    return this.getDraft(lastID);
  }

  async getDraft(id) {
    await this.reconcileTelegram();
    const row = await this.db.get(`${DRAFT_SELECT} WHERE d.id = ?`, [assertId(id)]);
    if (!row) throw Object.assign(new Error(`Unknown draft ${id}.`), { status: 404 });
    const draft = formatDraft(row);
    await this.#attachVersions([draft]);
    draft.version_targets = await this.#versionTargets(draft);
    draft.revisions = await this.db.all(
      'SELECT id, author, kind, text, created_at FROM draft_revisions WHERE draft_id = ? ORDER BY id', [draft.id]);
    draft.reviews = await this.db.all(
      'SELECT id, action, note, text, created_at FROM draft_reviews WHERE draft_id = ? ORDER BY id', [draft.id]);
    if (draft.signal_ids.length) {
      draft.signals = await this.db.all(
        `SELECT id, source, signal_type, title, url, used_for_content FROM signals WHERE id IN (${draft.signal_ids.map(() => '?').join(', ')})`,
        draft.signal_ids,
      );
    }
    return draft;
  }

  /**
   * `scope` is the second tool-handler argument: `{ author: true }` from
   * the web UI. Without it (an agent) and without persona, drafts of isolated
   * personas are left out.
   */
  async listDrafts({ status, persona, platform, account, limit = 50 } = {}, scope) {
    await this.reconcileTelegram();
    const conds = [];
    const params = [];
    if (!persona) this.#excludeHidden(await this.#hidden(scope), conds, params);
    if (status) {
      const statuses = Array.isArray(status) ? status : [status];
      conds.push(`d.status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    if (persona) { conds.push('d.persona = ?'); params.push(persona); }
    if (platform) { conds.push('d.platform = ?'); params.push(platform); }
    if (account) { conds.push('d.account = ?'); params.push(account); }
    const rows = await this.db.all(
      `${DRAFT_SELECT} ${conds.length ? `WHERE ${conds.join(' AND ')}` : ''}
       ORDER BY CASE d.status WHEN 'approved' THEN 0 WHEN 'needs_changes' THEN 1 WHEN 'draft' THEN 1 WHEN 'published' THEN 2 ELSE 3 END, d.updated_at DESC
       LIMIT ?`,
      [...params, Math.min(Math.max(limit, 1), 200)],
    );
    const drafts = rows.map(formatDraft);
    await this.#attachVersions(drafts);
    return drafts;
  }

  /**
   * `scope` tells who changes the text: the author's web UI (`{ author: true }`)
   * or an agent. Every text change is kept as a revision.
   */
  async updateDraft(id, { text, notes, status, signal_ids, reason, media, document_file }, scope) {
    const draft = await this.getDraft(id);
    if (draft.status === 'published') throw new Error('A published draft cannot be changed.');
    if (status !== undefined && !['draft', 'approved', 'discarded'].includes(status)) {
      throw new Error('status can be set to draft, approved or discarded. Use draft_mark_published after publishing.');
    }
    if (text !== undefined && draft.telegram?.status && !['draft', 'failed'].includes(draft.telegram.status)) {
      throw new Error('This draft is already being sent to Telegram; its text can no longer change.');
    }
    const discarded = status === 'discarded' || (status === undefined && draft.status === 'discarded');
    if (reason !== undefined && !discarded) {
      throw new Error('reason explains a rejection: pass it with status "discarded" (or for a discarded draft).');
    }
    const fields = [];
    const params = [];
    const changedText = text !== undefined && text !== draft.text;
    if (text !== undefined) { fields.push('text = ?'); params.push(assertText(text, draft.platform)); }
    if (reason !== undefined) { fields.push('discard_reason = ?'); params.push(assertReason(reason)); }
    // A draft taken back from the rejected ones is no longer an anti-example.
    else if (status !== undefined && status !== 'discarded' && draft.status === 'discarded') fields.push('discard_reason = NULL');
    if (notes !== undefined) { fields.push('notes = ?'); params.push(notes); }
    if (media !== undefined) {
      const plan = normalizeMedia(media);
      fields.push('media = ?');
      params.push(plan.length ? JSON.stringify(plan) : null);
    }
    if (document_file !== undefined) { fields.push('document_file = ?'); params.push(normalizeDocumentFile(document_file)); }
    if (status !== undefined) { fields.push('status = ?'); params.push(status); }
    // The agent's revision of a draft the author sent back goes to review again.
    else if (changedText && !scope?.author && draft.status === 'needs_changes') fields.push("status = 'draft'");
    if (signal_ids !== undefined) { fields.push('signal_ids = ?'); params.push(JSON.stringify(await this.#assertSignals(signal_ids))); }
    if (!fields.length) return draft;
    const ts = this.#ts();
    fields.push('updated_at = ?');
    params.push(ts);
    await this.db.run(`UPDATE drafts SET ${fields.join(', ')} WHERE id = ?`, [...params, draft.id]);
    if (changedText) await this.#addRevision(draft.id, text, scope?.author ? 'author' : 'agent', 'edit', ts);
    return this.getDraft(draft.id);
  }

  /**
   * The author's review in the web UI (never an agent):
   *   discard — reject; `note` is the reason (an anti-example of the voice);
   *   changes — send back to the agent; `note` says what to fix;
   *   approve — approve, after replacing the text with `text` when given
   *             (the agent's text → the author's text is a voice sample).
   * Every review is kept with the text it was about (draft_get → reviews).
   */
  async reviewDraft(id, { action, note, text } = {}) {
    if (!REVIEW_ACTIONS.includes(action)) throw new Error(`action must be one of ${REVIEW_ACTIONS.join(', ')}.`);
    const draft = await this.getDraft(id);
    if (!OPEN_STATUSES.includes(draft.status)) throw new Error(`Draft ${draft.id} is ${draft.status}; only open drafts can be reviewed.`);
    const comment = typeof note === 'string' && note.trim() ? assertReason(note) : null;
    if (action === 'changes' && !comment) throw new Error('Say what to change: the note goes back to the agent.');
    if (action !== 'approve' && text !== undefined) throw new Error('text is only taken with approve.');
    const sending = draft.telegram?.status && !['draft', 'failed'].includes(draft.telegram.status);
    if (sending) throw new Error('This draft is already being sent to Telegram; it can no longer be reviewed.');
    const newText = action === 'approve' && text !== undefined && text !== draft.text ? assertText(text, draft.platform) : null;

    const ts = this.#ts();
    await this.db.run('INSERT INTO draft_reviews (draft_id, action, note, text, created_at) VALUES (?, ?, ?, ?, ?)',
      [draft.id, action, comment, draft.text, ts]);
    if (newText !== null) {
      await this.db.run('UPDATE drafts SET text = ? WHERE id = ?', [newText, draft.id]);
      await this.#addRevision(draft.id, newText, 'author', 'edit', ts);
    }
    const status = { discard: 'discarded', changes: 'needs_changes', approve: 'approved' }[action];
    await this.db.run('UPDATE drafts SET status = ?, discard_reason = ?, updated_at = ? WHERE id = ?',
      [status, action === 'discard' ? comment : null, ts, draft.id]);
    return this.getDraft(draft.id);
  }

  /**
   * Record a publication the author confirmed (manual X/LinkedIn posting, or a
   * Telegram post made outside EANyra). Marks the source signals as used.
   */
  async markPublished(id, { url = null } = {}) {
    const draft = await this.getDraft(id);
    if (draft.status === 'published') return draft;
    if (draft.status === 'discarded') throw new Error('A discarded draft cannot be marked published.');
    if (url !== null) assertUrl(url);
    const ts = this.#ts();
    await this.db.run(
      "UPDATE drafts SET status = 'published', published_url = ?, published_at = ?, updated_at = ? WHERE id = ?",
      [url, ts, ts, draft.id],
    );
    await this.#addRevision(draft.id, draft.text, 'author', 'published', ts);
    await this.#markSignalsUsed(draft.signal_ids, ts);
    return this.getDraft(draft.id);
  }

  /**
   * Numbers of a post on a platform without a collector (catalog
   * metrics: 'manual', e.g. Threads), entered by the author or the agent.
   * The post is stored like a collected one, so content_plan_get,
   * content_performance_get and posts_* count it. Recording the same URL
   * again updates its numbers. With draft_id the draft is marked published
   * with this URL (if it was not) and linked to the post.
   */
  async recordPostMetrics({ platform, account, persona, url, text = null, posted_at = null, draft_id = null, ...counts }) {
    if (PLATFORM_CATALOG[platform]?.metrics !== 'manual') {
      const manual = Object.values(PLATFORM_CATALOG).filter(p => p.metrics === 'manual').map(p => p.id).join(', ');
      throw new Error(`Numbers of ${platform} posts are collected automatically; manual entry is for: ${manual}.`);
    }
    if (!account) throw new Error('account is required.');
    const target = await this.#resolveTarget({ platform, account, persona });
    assertUrl(url);
    const platformId = platformIdFromUrl(platform, url);
    if (!platformId) throw new Error(`${url} is not a ${PLATFORM_CATALOG[platform].displayName} post URL.`);
    const values = {};
    for (const key of COUNTS) {
      const value = counts[key];
      if (value === undefined || value === null) continue;
      if (!Number.isInteger(value) || value < 0) throw new Error(`${key} must be a whole number of at least 0.`);
      values[key] = value;
    }
    let postedAt = null;
    if (posted_at !== null) {
      postedAt = new Date(posted_at);
      if (Number.isNaN(postedAt.getTime())) throw new Error('posted_at must be a date, e.g. 2026-11-27T18:00:00Z.');
    }
    let draft = null;
    if (draft_id !== null) {
      draft = await this.getDraft(draft_id);
      if (draft.platform !== platform || (draft.account && draft.account !== target.account)) {
        throw new Error(`Draft ${draft.id} is for ${draft.platform}/${draft.account ?? '(no account)'}, not ${platform}/${target.account}.`);
      }
      if (draft.status !== 'published') draft = await this.markPublished(draft.id, { url });
    }
    if (text !== null) assertText(text, platform);
    const ts = this.#ts();

    let accountRow = await this.db.get('SELECT id FROM accounts WHERE platform = ? AND username = ?', [platform, target.account]);
    if (!accountRow) {
      await this.db.run(
        'INSERT INTO accounts (username, platform, is_active, is_archived, created_at, updated_at) VALUES (?, ?, 1, 0, ?, ?)',
        [target.account, platform, ts, ts]);
      accountRow = await this.db.get('SELECT id FROM accounts WHERE platform = ? AND username = ?', [platform, target.account]);
    }
    const existing = await this.db.get('SELECT id, account_id FROM posts WHERE platform = ? AND platform_id = ?', [platform, platformId]);
    if (existing && existing.account_id !== accountRow.id) throw new Error(`${url} is already recorded for another account.`);
    const body = text ?? draft?.text ?? null;
    if (existing) {
      const sets = Object.keys(values).map(key => `${key} = ?`);
      const params = Object.values(values);
      if (body !== null) { sets.push('text = ?'); params.push(body); }
      if (postedAt) { sets.push('posted_at = ?'); params.push(postedAt.toISOString()); }
      await this.db.run(`UPDATE posts SET ${[...sets, 'scraped_at = ?', 'updated_at = ?'].join(', ')} WHERE id = ?`, [...params, ts, ts, existing.id]);
    } else {
      await this.db.run(
        `INSERT INTO posts (platform, platform_id, account_id, text, posted_at, raw_url, likes, reposts, replies, views,
           is_repost, is_reply, scraped_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
        [platform, platformId, accountRow.id, body ?? '', (postedAt ?? new Date(draft?.published_at ?? ts)).toISOString(), url,
          values.likes ?? 0, values.reposts ?? 0, values.replies ?? 0, values.views ?? null, ts, ts, ts]);
    }
    await linkPublishedDrafts(this.db);
    const post = await this.db.get(
      `SELECT id, platform, platform_id, text, posted_at, raw_url AS url, likes, reposts, replies, views, scraped_at AS recorded_at
       FROM posts WHERE platform = ? AND platform_id = ?`, [platform, platformId]);
    const linked = await this.db.get('SELECT id, status FROM drafts WHERE post_id = ? ORDER BY id LIMIT 1', [post.id]);
    return { account: `${platform}/${target.account}`, post, draft: linked ?? null, updated: Boolean(existing) };
  }

  /**
   * A snapshot of a published post's analytics, read by the author on the
   * platform's analytics page (LinkedIn → Post analytics): discovery,
   * engagement and profile numbers plus free "top demographics" pairs. Every
   * call adds a snapshot with the time the numbers were read, so the same
   * post can be entered after 12 hours and after 7 days. A draft that is not
   * yet published is marked published first (url optional). The draft can
   * also take its exact publish time, its format and what it tests.
   */
  async recordPostAnalytics({
    draft_id, captured_at = null, url = null, published_at = null, format = null,
    test_variable = null, test_value = null, demographics = [], note = null, ...values
  }) {
    let draft = await this.getDraft(draft_id);
    if (draft.status === 'discarded') throw new Error('A discarded draft has no post to measure.');

    const numbers = {};
    for (const key of POST_ANALYTICS_COUNT_KEYS) {
      const value = values[key];
      if (value === undefined || value === null) continue;
      if (!Number.isInteger(value) || value < 0) throw new Error(`${key} must be a whole number of at least 0.`);
      numbers[key] = value;
    }
    const share = values[OUT_OF_NETWORK];
    if (share !== undefined && share !== null) {
      if (typeof share !== 'number' || !(share >= 0 && share <= 100)) throw new Error(`${OUT_OF_NETWORK} must be a percent from 0 to 100.`);
      numbers[OUT_OF_NETWORK] = share;
    }
    const pairs = normalizeDemographics(demographics);
    if (!Object.keys(numbers).length && !pairs.length) {
      throw new Error(`Give at least one number (${[...POST_ANALYTICS_COUNT_KEYS, OUT_OF_NETWORK].join(', ')}) or demographics.`);
    }

    const now = this.now();
    const capturedAt = captured_at === null ? now : parseMoment(captured_at, 'captured_at');
    if (capturedAt.getTime() > now.getTime() + 5 * 60_000) throw new Error('captured_at is in the future.');
    let publishedAt = null;
    if (published_at !== null) {
      publishedAt = parseMoment(published_at, 'published_at');
      if (publishedAt.getTime() > capturedAt.getTime()) throw new Error('published_at is after captured_at.');
    }
    if (format !== null && !POST_FORMATS.includes(format)) throw new Error(`format must be one of ${POST_FORMATS.join(', ')}.`);
    const variable = cleanText(test_variable, 'test_variable', 80);
    const testValue = cleanText(test_value, 'test_value', 200);
    if (testValue && !variable && !draft.test) throw new Error('test_value needs test_variable: what is being tested (e.g. "posting_time").');
    const noteText = cleanText(note, 'note', 2000);
    if (url !== null) assertUrl(url);

    if (draft.status !== 'published') draft = await this.markPublished(draft.id, { url });
    const ts = this.#ts();
    const sets = [];
    const params = [];
    if (url !== null && !draft.published_url) { sets.push('published_url = ?'); params.push(url); }
    if (publishedAt) { sets.push('published_at = ?'); params.push(publishedAt.toISOString()); }
    if (format !== null) { sets.push('post_format = ?'); params.push(format); }
    if (variable) { sets.push('test_variable = ?'); params.push(variable); }
    if (testValue) { sets.push('test_value = ?'); params.push(testValue); }
    if (sets.length) {
      await this.db.run(`UPDATE drafts SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`, [...params, ts, draft.id]);
      if (url !== null) await linkPublishedDrafts(this.db);
    }
    await new PostAnalyticsRepository(this.db).add(draft.id, {
      captured_at: capturedAt.toISOString(), numbers, demographics: pairs, note: noteText, created_at: ts,
    });
    return this.postAnalytics(draft.id);
  }

  /** Every analytics snapshot of a draft, oldest first, with the change from the first to the last. */
  async postAnalytics(draftId) {
    const draft = await this.getDraft(draftId);
    const snapshots = (await new PostAnalyticsRepository(this.db).forDraft(draft.id))
      .map(snapshot => describeSnapshot(snapshot, draft.published_at));
    const [first, last] = [snapshots[0], snapshots.at(-1)];
    const change = {};
    if (snapshots.length > 1) {
      for (const key of [...POST_ANALYTICS_COUNT_KEYS, OUT_OF_NETWORK]) {
        change[key] = first[key] !== null && last[key] !== null ? round(last[key] - first[key]) : null;
      }
    }
    return {
      draft: {
        id: draft.id, persona: draft.persona, platform: draft.platform, account: draft.account, status: draft.status,
        published_at: draft.published_at, ...publishedLocal(draft.published_at), published_url: draft.published_url,
        post_format: draft.post_format, test: draft.test,
      },
      count: snapshots.length,
      snapshots,
      latest: last ?? null,
      ...(snapshots.length > 1 ? { change } : {}),
      how_to_read: 'Each snapshot is what the analytics page showed at captured_at; age_hours counts from published_at. ' +
        'engagement = reactions + comments + reposts + saves + sends; engagement_rate = engagement / impressions.',
    };
  }

  /**
   * Profile numbers the author read on a platform's own dashboard for one day
   * (LinkedIn: search appearances, profile viewers…; Threads: followers,
   * views…). Which numbers a platform has is in the platform catalog
   * (profileMetrics). Entering the same day again changes only the numbers
   * given. The account must be configured; an account of a persona that must
   * be named is refused unless that persona is named.
   *
   * `metrics` holds the numbers by key; the LinkedIn tool passes them as
   * top-level fields instead (`...values`), which still works.
   * The platform comes from `platform`, the "platform/" prefix of `account`,
   * or the only account with profile metrics of `persona`.
   */
  async recordProfileMetrics({ platform: given, account, persona, day, note = null, metrics, ...values }, scope) {
    const hidden = await this.#hidden(scope);
    const configured = (await this.loadAccounts()).filter(entry => entry.archive !== true && PROFILE_METRIC_PLATFORMS.includes(entry.platform));
    const prefix = account ? String(account).match(/^([a-z]+)\//i)?.[1]?.toLowerCase() : null;
    if (given && prefix && given !== prefix) throw new Error(`account ${account} is not a ${given} account.`);
    let platform = given ?? (PROFILE_METRIC_PLATFORMS.includes(prefix) ? prefix : null);
    if (prefix && !platform) throw new Error(`${prefix} has no hand-entered profile numbers. Platforms that have: ${PROFILE_METRIC_PLATFORMS.join(', ')}.`);
    if (platform && !profileMetrics(platform)) {
      throw new Error(`${platform} has no hand-entered profile numbers. Platforms that have: ${PROFILE_METRIC_PLATFORMS.join(', ')}.`);
    }
    let username = account && platform ? normalizeAccount(String(account).replace(new RegExp(`^${platform}/`, 'i'), ''), platform) : null;
    if (account && !platform) throw new Error('Name the platform: pass platform, or account as "platform/username".');
    if (!username) {
      const personas = await this.loadPersonas();
      const candidates = configured.filter(entry => (!platform || entry.platform === platform) && (persona
        ? personas.some(p => p.slug === persona && p.accounts.some(ref => ref.platform === entry.platform && ref.username === entry.username))
        : !hidden.accounts.includes(`${entry.platform}/${entry.username}`)));
      const name = platform ? PLATFORM_CATALOG[platform].displayName : 'profile-number';
      if (candidates.length !== 1) {
        throw new Error(candidates.length
          ? `Several ${name} accounts: name one of ${candidates.map(entry => `${entry.platform}/${entry.username}`).join(', ')}.`
          : `No configured ${name} account${persona ? ` of persona "${persona}"` : ''}. Add it in «Акаунти» first.`);
      }
      platform = candidates[0].platform;
      username = candidates[0].username;
    }
    const target = await this.#resolveTarget({ platform, account: username, persona });
    if (!persona && hidden.accounts.includes(`${platform}/${target.account}`)) {
      throw new Error(`${platform}/${target.account} belongs to a persona that must be named: pass persona.`);
    }

    const definitions = profileMetrics(platform);
    const keys = Object.keys(definitions);
    const known = `${keys.map(key => `${key} (${definitions[key].label})`).join(', ')}`;
    const source = metrics ?? Object.fromEntries(keys.filter(key => key in values).map(key => [key, values[key]]));
    if (typeof source !== 'object' || source === null || Array.isArray(source)) throw new Error('metrics must be an object: metric → number.');
    const numbers = {};
    for (const [key, value] of Object.entries(source)) {
      if (!keys.includes(key)) throw new Error(`Unknown ${platform} profile number "${key}". ${PLATFORM_CATALOG[platform].displayName} has: ${known}.`);
      if (value === undefined || value === null) continue;
      if (!Number.isInteger(value) || value < 0) throw new Error(`${key} must be a whole number of at least 0.`);
      numbers[key] = value;
    }
    if (!Object.keys(numbers).length) throw new Error(`Give at least one number: ${known}.`);
    const today = this.now().toISOString().slice(0, 10);
    const entryDay = day ?? today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entryDay) || Number.isNaN(new Date(`${entryDay}T00:00:00Z`).getTime())) {
      throw new Error('day must be a date like 2026-12-14.');
    }
    if (entryDay > today) throw new Error(`day ${entryDay} is in the future.`);
    if (note !== null && String(note).length > 2000) throw new Error('note is longer than 2000 characters.');

    const ts = this.#ts();
    let accountRow = await this.db.get('SELECT id FROM accounts WHERE platform = ? AND username = ?', [platform, target.account]);
    if (!accountRow) {
      await this.db.run(
        'INSERT INTO accounts (username, platform, is_active, is_archived, created_at, updated_at) VALUES (?, ?, 1, 0, ?, ?)',
        [target.account, platform, ts, ts]);
      accountRow = await this.db.get('SELECT id FROM accounts WHERE platform = ? AND username = ?', [platform, target.account]);
    }
    const repo = new ProfileMetricsRepository(this.db);
    const before = await repo.day(accountRow.id, entryDay, keys);
    const entry = await repo.record(accountRow.id, entryDay, numbers, { note: note?.trim() || null, at: this.now(), keys });
    return { account: `${platform}/${target.account}`, platform, persona: target.persona, entry, updated: Boolean(before) };
  }

  /**
   * Request id for publishing this draft's exact text to Telegram. Stable for
   * the same draft and text, so preparing twice never creates two posts.
   */
  async telegramRequestFor(id) {
    const draft = await this.getDraft(id);
    if (draft.platform !== 'telegram') throw new Error('Only Telegram drafts can be published from EANyra. Publish X and LinkedIn posts yourself, then call draft_mark_published.');
    if (!['draft', 'approved'].includes(draft.status)) throw new Error(`Draft ${draft.id} is ${draft.status}.`);
    if (!draft.account) throw new Error('Set the Telegram channel (account) on the draft first.');
    const owner = (await this.loadPersonas()).find(p => p.accounts.some(ref => ref.platform === 'telegram' && ref.username === draft.account));
    if (!owner) throw new Error(`telegram/${draft.account} belongs to no persona. Assign it to a persona («Акаунти») before publishing.`);
    if (draft.persona !== owner.slug) {
      throw new Error(`Draft ${draft.id} was written ${draft.persona ? `for persona "${draft.persona}"` : 'without a persona'}, but telegram/${draft.account} belongs to another persona. It cannot be published there.`);
    }
    const hash = createHash('sha256').update(draft.text).digest('hex').slice(0, 12);
    const requestId = `draft-${draft.id}-${hash}`;
    await this.db.run('UPDATE drafts SET telegram_request_id = ?, updated_at = ? WHERE id = ?', [requestId, this.#ts(), draft.id]);
    return { draft, request_id: requestId };
  }

  /** Drafts whose Telegram post was sent become published, with the post URL. */
  async reconcileTelegram() {
    const rows = await this.db.all(`
      SELECT d.id, d.text, d.signal_ids, o.receipt FROM drafts d
      JOIN telegram_outbox o ON o.request_id = d.telegram_request_id
      WHERE d.status IN ('draft', 'needs_changes', 'approved') AND o.status = 'sent'`);
    for (const row of rows) {
      const receipt = parseJson(row.receipt, {});
      const ts = receipt.sent_at ?? this.#ts();
      await this.db.run(
        "UPDATE drafts SET status = 'published', published_url = ?, published_at = ?, updated_at = ? WHERE id = ?",
        [receipt.url ?? null, ts, this.#ts(), row.id],
      );
      await this.#addRevision(row.id, row.text, 'author', 'published', ts);
      await this.#markSignalsUsed(parseJson(row.signal_ids, []), ts);
    }
    await linkPublishedDrafts(this.db);
  }

  // ── Performance feedback ──────────────────────────────────────────────────

  /**
   * How published drafts performed, relative to each account's own median
   * post (score = likes + 2·reposts + replies), plus which source signals
   * and which authorship (AI vs. author) led to above-median posts.
   */
  async performance({ persona, platform, days = 90 } = {}, scope) {
    await this.reconcileTelegram();
    const since = new Date(this.now().getTime() - days * DAY).toISOString();
    const conds = ["d.status = 'published'", 'd.published_at >= ?'];
    const params = [since];
    if (!persona) this.#excludeHidden(await this.#hidden(scope), conds, params);
    if (persona) { conds.push('d.persona = ?'); params.push(persona); }
    if (platform) { conds.push('d.platform = ?'); params.push(platform); }
    const drafts = await this.db.all(`${DRAFT_SELECT} WHERE ${conds.join(' AND ')} ORDER BY d.published_at DESC`, params);

    const medians = new Map();
    const medianFor = async accountId => {
      if (!medians.has(accountId)) {
        const rows = await this.db.all(`
          SELECT likes + 2 * reposts + replies AS score FROM posts
          WHERE account_id = ? AND is_repost = 0 AND is_reply = 0 AND posted_at >= ? ORDER BY score`,
        [accountId, since]);
        medians.set(accountId, rows.length ? median(rows.map(row => Number(row.score))) : null);
      }
      return medians.get(accountId);
    };

    const measured = [];
    const unmatched = [];
    for (const row of drafts) {
      const draft = formatDraft(row);
      if (!draft.post) {
        unmatched.push({ id: draft.id, platform: draft.platform, account: draft.account, published_url: draft.published_url });
        continue;
      }
      const base = await medianFor(row.post_account_id);
      measured.push({ ...draft, score: draft.post.score, account_median: base, vs_median: base ? round(draft.post.score / base) : null });
    }

    // Hand-entered analytics (LinkedIn Post analytics): the latest snapshot per draft.
    const latestAnalytics = await new PostAnalyticsRepository(this.db).latestFor(drafts.map(row => row.id));
    const analytics = drafts.filter(row => latestAnalytics.has(row.id)).map(row => {
      const draft = formatDraft(row);
      const snapshot = describeSnapshot(latestAnalytics.get(row.id), draft.published_at);
      return {
        id: draft.id, persona: draft.persona, platform: draft.platform, account: draft.account,
        text: draft.text.length > 160 ? `${draft.text.slice(0, 160)}…` : draft.text,
        published_at: draft.published_at, ...publishedLocal(draft.published_at),
        post_format: draft.post_format, test: draft.test, snapshots: latestAnalytics.get(row.id).snapshots, ...snapshot,
      };
    });
    const unmatchedWithoutAnalytics = unmatched.filter(entry => !latestAnalytics.has(entry.id));
    const ideas = compareIdeas(drafts.map(formatDraft), measured, analytics);

    const signalStats = new Map();
    for (const draft of measured) {
      for (const id of draft.signal_ids) {
        const entry = signalStats.get(id) ?? { ratios: [], drafts: [] };
        if (draft.vs_median !== null) entry.ratios.push(draft.vs_median);
        entry.drafts.push(draft.id);
        signalStats.set(id, entry);
      }
    }
    const signalRows = signalStats.size
      ? await this.db.all(`SELECT id, source, signal_type, title FROM signals WHERE id IN (${[...signalStats.keys()].map(() => '?').join(', ')})`, [...signalStats.keys()])
      : [];
    const byType = {};
    for (const signal of signalRows) {
      const stats = signalStats.get(signal.id);
      const bucket = byType[`${signal.source}/${signal.signal_type}`] ??= { ratios: [], drafts: 0 };
      bucket.ratios.push(...stats.ratios);
      bucket.drafts += stats.drafts.length;
    }
    const summarize = list => {
      const ratios = list.filter(value => value !== null);
      return { drafts: list.length, measured: ratios.length, median_vs_account: ratios.length ? round(median(ratios)) : null };
    };

    return {
      window_days: days,
      published: drafts.length,
      measured: measured.length,
      by_author: {
        ai: summarize(measured.filter(d => d.created_by === 'ai').map(d => d.vs_median)),
        author: summarize(measured.filter(d => d.created_by === 'user').map(d => d.vs_median)),
      },
      by_signal_type: Object.fromEntries(Object.entries(byType).map(([type, entry]) => [type, {
        drafts: entry.drafts, median_vs_account: entry.ratios.length ? round(median(entry.ratios)) : null,
      }])),
      drafts: measured
        .sort((a, b) => (b.vs_median ?? -1) - (a.vs_median ?? -1))
        .map(({ id, persona: p, platform: pl, account, text, created_by, signal_ids, post, account_median, vs_median, notes }) => ({
          id, persona: p, platform: pl, account, created_by, signal_ids, notes,
          text: text.length > 280 ? `${text.slice(0, 280)}…` : text,
          likes: post.likes, reposts: post.reposts, replies: post.replies, views: post.views,
          score: post.score, account_median, vs_median, url: post.raw_url,
        })),
      analytics,
      analytics_by_format: compareBy(analytics, entry => entry.post_format),
      analytics_by_test: Object.fromEntries([...new Set(analytics.map(entry => entry.test?.variable).filter(Boolean))].map(variable => [
        variable, compareBy(analytics.filter(entry => entry.test?.variable === variable), entry => entry.test.value),
      ])),
      ideas,
      not_yet_collected: unmatchedWithoutAnalytics,
      how_to_read: 'vs_median = draft score / median score of the same account\'s posts in the window ' +
        '(1.0 = typical, 2.0 = twice as engaging). not_yet_collected drafts have no collected post and no entered ' +
        'analytics yet: run scraper_run for those accounts, or for LinkedIn ask the author for the Post analytics ' +
        'numbers and save them with post_analytics_record. analytics holds the latest hand-entered snapshot per ' +
        'draft (post_analytics_get has every snapshot); compare posts only at a similar age_hours. ' +
        'analytics_by_test groups posts by what they tested (test.variable → test.value). ' +
        'ideas compares one idea published on several platforms/accounts (draft versions): numbers of different ' +
        'platforms are not comparable as such, so compare vs_median (each against its own account); best is the ' +
        'version with the highest vs_median.',
    };
  }

  // ── Manual signals ────────────────────────────────────────────────────────

  async addSignal({ kind = 'idea', title, body = null, url = null, persona = null }) {
    const types = { idea: ['note', 'idea'], article: ['article', 'article'], note: ['note', 'draft'] };
    if (!types[kind]) throw new Error('kind must be idea, article or note.');
    if (typeof title !== 'string' || !title.trim() || title.length > 300) throw new Error('title must be 1-300 characters.');
    if (body !== null && (typeof body !== 'string' || body.length > MAX_TEXT)) throw new Error(`body must be at most ${MAX_TEXT} characters.`);
    if (url !== null) assertUrl(url);
    if (persona) await this.#assertPersona(persona);
    const [source, type] = types[kind];
    const ts = this.#ts();
    const sourceId = `manual:${randomUUID()}`;
    await this.db.run(
      `INSERT INTO signals (source, source_id, signal_type, title, body, url, occurred_at, metadata, scraped_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [source, sourceId, type, title.trim(), body, url, ts, JSON.stringify({ manual: true, ...(persona ? { persona } : {}) }), ts, ts, ts],
    );
    return this.db.get('SELECT id, source, signal_type, title, body, url, occurred_at, metadata FROM signals WHERE source_id = ?', [sourceId]);
  }

  // ── Content plan ──────────────────────────────────────────────────────────

  /**
   * Per persona and publishing account: target cadence, real cadence from
   * collected posts, what is due, waiting drafts and unused material.
   */
  async contentPlan({ persona: only } = {}, scope) {
    const [personas, global, accounts, configured] = await Promise.all([
      this.loadPersonas(), this.loadGlobalContext(),
      this.db.all('SELECT id, platform, username, last_scraped_at FROM accounts WHERE is_active = 1 AND is_archived = 0'),
      this.loadAccounts(),
    ]);
    if (only && !personas.some(p => p.slug === only)) throw new Error(`Unknown persona "${only}".`);
    const accountRow = new Map(accounts.map(row => [`${row.platform}/${row.username}`, row]));
    const owner = new Map();
    for (const persona of personas) for (const ref of persona.accounts) owner.set(`${ref.platform}/${ref.username}`, persona);

    const groups = new Map();
    for (const entry of configured) {
      if (entry.archive === true || entry.active === false) continue;
      if (PLATFORM_CATALOG[entry.platform]?.output !== 'posts') continue;
      const persona = owner.get(`${entry.platform}/${entry.username}`) ?? null;
      if (only && persona?.slug !== only) continue;
      if (!only && isIsolated(persona) && !scope?.author) continue;
      const key = persona?.slug ?? '';
      if (!groups.has(key)) groups.set(key, { persona, accounts: [] });
      groups.get(key).accounts.push(entry);
    }

    const now = this.now().getTime();
    const result = [];
    for (const { persona, accounts: entries } of groups.values()) {
      // Accounts without a persona have no platform rules (no cadence target).
      const context = persona ? mergePersonaContext(global, persona, personas) : { platforms: {} };
      const items = [];
      for (const entry of entries) {
        const row = accountRow.get(`${entry.platform}/${entry.username}`);
        const rules = context.platforms?.[entry.platform] ?? {};
        const frequency = parseFrequency(rules.posting_frequency ?? rules.frequency);
        const stats = row ? await this.db.get(`
          SELECT MAX(posted_at) AS last_post_at,
                 SUM(CASE WHEN posted_at >= ? THEN 1 ELSE 0 END) AS last_7_days,
                 SUM(CASE WHEN posted_at >= ? THEN 1 ELSE 0 END) AS last_30_days
          FROM posts WHERE account_id = ? AND is_repost = 0 AND is_reply = 0`,
        [new Date(now - 7 * DAY).toISOString(), new Date(now - 30 * DAY).toISOString(), row.id]) : null;
        const waiting = await this.db.get(
          `SELECT SUM(CASE WHEN status IN ('draft', 'approved') THEN 1 ELSE 0 END) AS n,
                  SUM(CASE WHEN status = 'needs_changes' THEN 1 ELSE 0 END) AS changes
           FROM drafts WHERE platform = ? AND account = ?`,
          [entry.platform, entry.username],
        );
        const lastPost = stats?.last_post_at ? new Date(stats.last_post_at).getTime() : null;
        const daysSince = lastPost === null ? null : Math.round((now - lastPost) / DAY * 10) / 10;
        const dataAge = row?.last_scraped_at ? (now - new Date(row.last_scraped_at).getTime()) / 36e5 : null;

        let status = 'no_target';
        if (frequency) {
          if (daysSince === null) status = 'due';
          else if (daysSince >= frequency.interval_days * 1.5) status = 'overdue';
          else if (daysSince >= frequency.interval_days) status = 'due';
          else status = 'on_track';
        }
        items.push({
          account: `${entry.platform}/${entry.username}`,
          platform: entry.platform,
          publishing: PLATFORM_CATALOG[entry.platform].publishing,
          target: frequency ? { text: frequency.text, per_week: frequency.per_week } : null,
          status,
          last_post_at: stats?.last_post_at ?? null,
          days_since_last_post: daysSince,
          next_due_at: frequency && lastPost !== null ? new Date(lastPost + frequency.interval_days * DAY).toISOString() : null,
          posts_last_7_days: Number(stats?.last_7_days ?? 0),
          posts_last_30_days: Number(stats?.last_30_days ?? 0),
          drafts_waiting: Number(waiting?.n ?? 0),
          drafts_need_changes: Number(waiting?.changes ?? 0),
          ...(PLATFORM_CATALOG[entry.platform].metrics === 'manual'
            ? { data_warning: 'Posts are counted only once recorded: after publishing, enter each post with post_metrics_record (URL and numbers).' }
            : dataAge === null || dataAge > 36 ? { data_warning: 'Collected data is older than 36 hours or missing; recent posts may not be counted. Run scraper_run first.' } : {}),
        });
      }
      items.sort((a, b) => URGENCY[a.status] - URGENCY[b.status] || (b.days_since_last_post ?? 1e9) - (a.days_since_last_post ?? 1e9));
      result.push({
        persona: persona ? { slug: persona.slug, name: persona.name } : null,
        unused_signals: await this.#unusedSignalCount(persona),
        accounts: items,
      });
    }
    result.sort((a, b) => Math.min(...a.accounts.map(i => URGENCY[i.status])) - Math.min(...b.accounts.map(i => URGENCY[i.status])));
    const due = result.flatMap(group => group.accounts.filter(item => ['overdue', 'due'].includes(item.status))
      .map(item => ({ persona: group.persona?.slug ?? null, ...item })));
    return {
      generated_at: this.now().toISOString(),
      due_now: due.map(({ persona, account, status, days_since_last_post, drafts_waiting, drafts_need_changes }) =>
        ({ persona, account, status, days_since_last_post, drafts_waiting, drafts_need_changes })),
      personas: result,
      next_step: (result.some(group => group.accounts.some(item => item.drafts_need_changes))
        ? 'First revise the drafts the author sent back: drafts_list with status needs_changes, fix what review_feedback says, draft_update. '
        : '') + (due.length
        ? 'For each due account without waiting drafts: context_get with its persona, pick material from signals_get, write in that persona\'s voice and save with draft_create.'
        : 'Nothing is due. Optionally prepare drafts ahead from unused signals.'),
    };
  }

  // ── Private ───────────────────────────────────────────────────────────────

  /**
   * Where a version of `parentId` goes. Any draft platform works as long as
   * the draft's persona has an account there (the platform catalog and the
   * persona's accounts decide, nothing else). One open version per idea and
   * platform/account: a second one is refused with the id of the first.
   */
  async #versionTarget(parentId, { platform, account, persona }) {
    const parent = await this.db.get('SELECT id, persona, platform, account, status, signal_ids, idea_id FROM drafts WHERE id = ?', [assertId(parentId)]);
    if (!parent) throw Object.assign(new Error(`Unknown draft ${parentId}.`), { status: 404 });
    if (parent.status === 'discarded') throw new Error(`Draft ${parent.id} was discarded; a version of a rejected idea is not made.`);
    if (!parent.persona) {
      throw new Error(`Draft ${parent.id} belongs to no persona, so there is no other account of the same persona for a version. ` +
        'Write a separate draft with draft_create instead.');
    }
    if (persona && persona !== parent.persona) {
      throw new Error(`A version belongs to the persona of draft ${parent.id} ("${parent.persona}"), not "${persona}". Omit persona.`);
    }
    if (!DRAFT_PLATFORMS.includes(platform)) throw new Error(`Drafts are for publishing platforms: ${DRAFT_PLATFORMS.join(', ')}.`);
    const accounts = await this.#personaAccounts(parent.persona);
    const onPlatform = accounts.filter(entry => entry.platform === platform).map(entry => entry.account);
    const elsewhere = [...new Set(accounts.filter(entry => entry.platform !== parent.platform || entry.account !== parent.account).map(entry => entry.platform))];
    let username;
    if (account) {
      username = normalizeAccount(String(account).replace(new RegExp(`^${platform}/`), ''), platform);
      if (!onPlatform.includes(username)) {
        throw new Error(`${platform}/${username} is not an account of persona "${parent.persona}". ` +
          (onPlatform.length ? `Its ${platform} accounts: ${onPlatform.join(', ')}.` : `It has no ${platform} account.`));
      }
    } else if (onPlatform.length === 1) {
      [username] = onPlatform;
    } else if (!onPlatform.length) {
      throw new Error(`Persona "${parent.persona}" has no ${platform} account. ` +
        (elsewhere.length ? `A version of draft ${parent.id} can go to: ${elsewhere.join(', ')}.` : 'It has no other account for a version.'));
    } else {
      throw new Error(`Persona "${parent.persona}" has several ${platform} accounts (${onPlatform.join(', ')}): pass account.`);
    }
    if (platform === parent.platform && username === parent.account) {
      throw new Error(`Draft ${parent.id} is already for ${platform}/${username}: a version goes to another platform or account. ` +
        'Revise the draft itself with draft_update.');
    }
    const ideaId = parent.idea_id ?? parent.id;
    const existing = await this.db.get(
      `SELECT id, status FROM drafts WHERE COALESCE(idea_id, id) = ? AND platform = ? AND account IS ? AND status != 'discarded' ORDER BY id LIMIT 1`,
      [ideaId, platform, username]);
    if (existing) {
      throw new Error(`This idea already has a ${platform}/${username} version: draft ${existing.id} (${existing.status}). ` +
        'Revise it with draft_update instead of making another one.');
    }
    const target = await this.#resolveTarget({ platform, account: username, persona: parent.persona });
    return { ...target, parent_id: parent.id, idea_id: ideaId, signal_ids: parseJson(parent.signal_ids, []) };
  }

  /** A persona's configured, not archived accounts on draft platforms. */
  async #personaAccounts(slug) {
    const persona = (await this.loadPersonas()).find(entry => entry.slug === slug);
    if (!persona) return [];
    const configured = (await this.loadAccounts()).filter(entry => entry.archive !== true);
    return persona.accounts
      .filter(ref => DRAFT_PLATFORMS.includes(ref.platform)
        && configured.some(entry => entry.platform === ref.platform && entry.username === ref.username))
      .map(ref => ({ platform: ref.platform, account: ref.username, persona }));
  }

  /**
   * The other accounts of the draft's persona a version can go to, with the
   * persona's rules for that platform (platforms.<platform>) and the
   * catalog's text limit, and the draft already made for it, if any.
   */
  async #versionTargets(draft) {
    if (!draft.persona || draft.status === 'discarded') return [];
    const accounts = await this.#personaAccounts(draft.persona);
    return accounts
      .filter(entry => entry.platform !== draft.platform || entry.account !== draft.account)
      .map(entry => {
        const made = draft.versions.find(v => v.platform === entry.platform && v.account === entry.account && v.status !== 'discarded');
        return {
          platform: entry.platform, account: entry.account,
          platform_name: PLATFORM_CATALOG[entry.platform].displayName,
          text_limit: textLimit(entry.platform),
          rules: entry.persona.platforms?.[entry.platform] ?? null,
          version: made ? { id: made.id, status: made.status } : null,
        };
      });
  }

  /**
   * Every draft gets `versions`: the other drafts of the same idea (oldest
   * first) with their platform, account and status; [] when it has none.
   */
  async #attachVersions(drafts) {
    for (const draft of drafts) draft.versions = [];
    const ideas = [...new Set(drafts.map(draft => draft.idea_id))];
    if (!ideas.length) return;
    const rows = await this.db.all(
      `SELECT id, platform, account, status, parent_id, idea_id, published_url, published_at FROM drafts
       WHERE COALESCE(idea_id, id) IN (${ideas.map(() => '?').join(', ')}) ORDER BY id`, ideas);
    const byIdea = new Map();
    for (const row of rows) {
      const key = row.idea_id ?? row.id;
      if (!byIdea.has(key)) byIdea.set(key, []);
      byIdea.get(key).push(row);
    }
    for (const draft of drafts) {
      draft.versions = (byIdea.get(draft.idea_id) ?? []).filter(row => row.id !== draft.id).map(row => ({
        id: row.id, platform: row.platform, account: row.account, status: row.status,
        original: row.idea_id === null, parent: row.id === draft.parent_id,
        published_url: row.published_url ?? null, published_at: row.published_at ?? null,
      }));
    }
  }

  async #resolveTarget({ platform, account, persona }) {
    if (!PLATFORM_CATALOG[platform] || PLATFORM_CATALOG[platform].output !== 'posts') {
      throw new Error(`Drafts are for publishing platforms: ${Object.values(PLATFORM_CATALOG).filter(p => p.output === 'posts').map(p => p.id).join(', ')}.`);
    }
    let username = null;
    if (account) {
      username = normalizeAccount(String(account).replace(new RegExp(`^${platform}/`), ''), platform);
      const configured = (await this.loadAccounts()).some(entry => entry.platform === platform && entry.username === username && entry.archive !== true);
      if (!configured) throw new Error(`${platform}/${username} is not a configured account.`);
    }
    const personas = await this.loadPersonas();
    const owner = username ? personas.find(p => p.accounts.some(ref => ref.platform === platform && ref.username === username)) : null;
    if (persona) {
      await this.#assertPersona(persona, personas);
      if (owner && owner.slug !== persona) {
        throw new Error(`${platform}/${username} belongs to ${isIsolated(owner) ? 'another persona' : `persona "${owner.slug}"`}, not "${persona}".`);
      }
      if (username && !owner) {
        throw new Error(`${platform}/${username} belongs to no persona, so it cannot carry a draft of "${persona}". ` +
          'Assign the account to that persona first («Акаунти»), or omit persona.');
      }
    }
    return { platform, account: username, persona: owner?.slug ?? persona ?? null };
  }

  /**
   * Data fix for drafts written before personas owned accounts (before
   * v5.0.0), or before an account moved to another persona: a draft for an
   * account belongs to the persona that owns that account now.
   *
   * Without `apply` nothing is written: the result lists what would change.
   * With it, each draft is updated only if its persona is still the one that
   * was read (`persona IS ?`), so a second run, or a run racing an edit,
   * changes nothing more. Only `persona` is written: the text, status,
   * updated_at and revisions stay as they are.
   *
   * Drafts without an account (written for a persona) and drafts whose
   * account belongs to no persona are left alone and listed as `unowned`.
   *
   * @returns {Promise<{ apply: boolean, checked: number, changes: object[], unowned: object[], changed: number }>}
   */
  async reassignDraftPersonas({ apply = false } = {}) {
    const personas = await this.loadPersonas();
    const owners = new Map();
    for (const persona of personas) {
      for (const ref of persona.accounts ?? []) owners.set(`${ref.platform}/${ref.username}`, persona.slug);
    }
    const drafts = await this.db.all(
      'SELECT id, platform, account, persona, status, created_at FROM drafts WHERE account IS NOT NULL ORDER BY id');
    const changes = [];
    const unowned = [];
    for (const draft of drafts) {
      const owner = owners.get(`${draft.platform}/${draft.account}`);
      const entry = { id: draft.id, platform: draft.platform, account: draft.account, status: draft.status, created_at: draft.created_at };
      if (!owner) {
        if (draft.persona) unowned.push({ ...entry, persona: draft.persona });
        continue;
      }
      if (draft.persona !== owner) changes.push({ ...entry, from: draft.persona ?? null, to: owner });
    }
    let changed = 0;
    if (apply) {
      for (const change of changes) {
        await this.db.run('UPDATE drafts SET persona = ? WHERE id = ? AND persona IS ?', [change.to, change.id, change.from]);
        // Read back: both executors report the outcome the same way.
        change.applied = (await this.db.get('SELECT persona FROM drafts WHERE id = ?', [change.id]))?.persona === change.to;
        changed += change.applied ? 1 : 0;
      }
    }
    return { apply, checked: drafts.length, changes, unowned, changed };
  }

  /**
   * Checks a raw Telegram post (telegram_post_prepare) before it is stored:
   * the channel must belong to `persona`, and the text must not be a draft
   * written for a different persona.
   */
  async assertTelegramPost({ persona, account, text }) {
    if (typeof persona !== 'string' || !persona) throw new Error('persona is required: the persona this text was written as.');
    const personas = await this.loadPersonas();
    await this.#assertPersona(persona, personas);
    const username = normalizeAccount(String(account ?? '').replace(/^telegram\//, ''), 'telegram');
    const owner = personas.find(p => p.accounts.some(ref => ref.platform === 'telegram' && ref.username === username));
    if (!owner) throw new Error(`telegram/${username} belongs to no persona. Assign it to a persona («Акаунти») before publishing.`);
    if (owner.slug !== persona) throw new Error(`telegram/${username} belongs to another persona, not "${persona}". It cannot carry this text.`);
    const foreign = await this.db.get(
      'SELECT id FROM drafts WHERE TRIM(text) = TRIM(?) AND persona IS NOT NULL AND persona != ? ORDER BY id LIMIT 1',
      [String(text ?? ''), persona],
    );
    if (foreign) throw new Error(`This text is draft ${foreign.id}, written for another persona. It cannot be published to telegram/${username}.`);
    return { persona, account: username };
  }

  async #hidden(scope) {
    if (scope?.author) return { slugs: [], accounts: [] };
    const isolated = (await this.loadPersonas()).filter(isIsolated);
    return {
      slugs: isolated.map(p => p.slug),
      accounts: isolated.flatMap(p => p.accounts.map(ref => `${ref.platform}/${ref.username}`)),
    };
  }

  #excludeHidden(hidden, conds, params) {
    if (hidden.slugs.length) {
      conds.push(`COALESCE(d.persona, '') NOT IN (${hidden.slugs.map(() => '?').join(', ')})`);
      params.push(...hidden.slugs);
    }
    if (hidden.accounts.length) {
      conds.push(`COALESCE(d.platform || '/' || d.account, '') NOT IN (${hidden.accounts.map(() => '?').join(', ')})`);
      params.push(...hidden.accounts);
    }
  }

  async #assertPersona(slug, personas) {
    if (!(personas ?? await this.loadPersonas()).some(p => p.slug === slug)) {
      throw new Error(`Unknown persona "${slug}". Call personas_list.`);
    }
  }

  async #assertSignals(ids) {
    if (!Array.isArray(ids) || ids.some(id => !Number.isInteger(id) || id < 1)) throw new Error('signal_ids must be an array of signal ids.');
    const unique = [...new Set(ids)];
    if (!unique.length) return [];
    const rows = await this.db.all(`SELECT id FROM signals WHERE id IN (${unique.map(() => '?').join(', ')})`, unique);
    const missing = unique.filter(id => !rows.some(row => row.id === id));
    if (missing.length) throw new Error(`Unknown signal id(s): ${missing.join(', ')}.`);
    return unique;
  }

  async #markSignalsUsed(ids, ts) {
    if (!ids?.length) return;
    await this.db.run(
      `UPDATE signals SET used_for_content = ? WHERE used_for_content IS NULL AND id IN (${ids.map(() => '?').join(', ')})`,
      [ts, ...ids],
    );
  }

  async #unusedSignalCount(persona) {
    if (!persona) {
      return Number((await this.db.get('SELECT COUNT(*) AS n FROM signals WHERE used_for_content IS NULL'))?.n ?? 0);
    }
    const refs = persona.accounts;
    const accountCond = refs.map(() => '(a.platform = ? AND a.username = ?)').join(' OR ');
    const row = await this.db.get(`
      SELECT COUNT(*) AS n FROM signals s LEFT JOIN accounts a ON a.id = s.account_id
      WHERE s.used_for_content IS NULL AND ((${accountCond}) OR (CASE WHEN json_valid(s.metadata) THEN json_extract(s.metadata, '$.persona') END) = ?)`,
    [...refs.flatMap(ref => [ref.platform, ref.username]), persona.slug]);
    return Number(row?.n ?? 0);
  }

  async #addRevision(draftId, text, author, kind, ts) {
    await this.db.run('INSERT INTO draft_revisions (draft_id, text, author, kind, created_at) VALUES (?, ?, ?, ?, ?)',
      [draftId, text, author, kind, ts]);
  }

  /** See voiceSamples(). */
  voiceSamples(options) {
    return voiceSamples(this.db, options);
  }

  #ts() {
    return this.now().toISOString();
  }
}

/**
 * The author's own corrections as examples of a persona's voice:
 *   edits    — the agent's text and what the author turned it into
 *              (their last edit, or the text they published);
 *   rejected — drafts the author discarded, with the reason.
 * Only drafts of this persona; newest first.
 *
 * @param {import('./sql.js').Executor} db
 * @param {{ persona: string, platform?: string|null, limit?: number }} options
 */
export async function voiceSamples(db, { persona, platform = null, limit = 5 }) {
  const cap = Math.min(Math.max(Number(limit) || 5, 1), 20);
  const platformCond = platform ? ' AND d.platform = ?' : '';
  const base = platform ? [persona, platform] : [persona];
  const rows = await db.all(`
    SELECT r.draft_id, r.author, r.kind, r.text, r.created_at, d.platform, d.account, d.status
    FROM draft_revisions r JOIN drafts d ON d.id = r.draft_id
    WHERE d.persona = ?${platformCond} AND d.status <> 'discarded'
      AND EXISTS (SELECT 1 FROM draft_revisions x WHERE x.draft_id = d.id AND x.author = 'author' AND x.kind IN ('edit', 'published'))
    ORDER BY r.draft_id, r.id`, base);
  const byDraft = new Map();
  for (const row of rows) {
    if (!byDraft.has(row.draft_id)) byDraft.set(row.draft_id, []);
    byDraft.get(row.draft_id).push(row);
  }
  const edits = [];
  for (const revisions of byDraft.values()) {
    let agent = null;
    let pair = null;
    for (const revision of revisions) {
      if (revision.author === 'agent') agent = revision;
      else if (revision.author === 'author' && agent && revision.text !== agent.text) {
        pair = { agent, author: revision };
      }
    }
    if (!pair) continue;
    const { agent: before, author: after } = pair;
    edits.push({
      draft_id: before.draft_id, platform: before.platform, account: before.account,
      published: before.status === 'published',
      agent_text: clip(before.text), author_text: clip(after.text), edited_at: after.created_at,
    });
  }
  edits.sort((a, b) => String(b.edited_at).localeCompare(String(a.edited_at)));
  const rejected = await db.all(`
    SELECT d.id AS draft_id, d.platform, d.account, d.text, d.discard_reason AS reason, d.updated_at AS rejected_at
    FROM drafts d
    WHERE d.persona = ?${platformCond} AND d.status = 'discarded' AND d.discard_reason IS NOT NULL
    ORDER BY d.updated_at DESC, d.id DESC LIMIT ?`, [...base, cap]);
  const feedback = await db.all(`
    SELECT r.draft_id, d.platform, d.account, r.text, r.note, r.created_at AS reviewed_at
    FROM draft_reviews r JOIN drafts d ON d.id = r.draft_id
    WHERE d.persona = ?${platformCond} AND r.action = 'changes' AND r.note IS NOT NULL
    ORDER BY r.created_at DESC, r.id DESC LIMIT ?`, [...base, cap]);
  return {
    edits: edits.slice(0, cap),
    rejected: rejected.map(row => ({ ...row, text: clip(row.text) })),
    feedback: feedback.map(row => ({ ...row, text: clip(row.text) })),
    how_to_use: 'edits: the agent wrote agent_text, the author changed it to author_text: write like author_text. ' +
      'rejected: drafts the author discarded, with the reason: avoid what the reason names. ' +
      'feedback: what the author asked to change in a text (note): do not repeat it. ' +
      'These are the author\'s own texts for this persona only.',
  };
}

const clip = text => (text.length > SAMPLE_TEXT ? `${text.slice(0, SAMPLE_TEXT)}…` : text);

const URGENCY = { overdue: 0, due: 1, on_track: 2, no_target: 3 };

const DRAFT_SELECT = `
  SELECT d.*, COALESCE(rc.n, 0) AS revision_count,
         (SELECT COUNT(*) FROM post_metric_snapshots s WHERE s.draft_id = d.id) AS analytics_snapshots,
         (SELECT r.note FROM draft_reviews r WHERE r.draft_id = d.id AND r.action = 'changes' ORDER BY r.id DESC LIMIT 1) AS review_feedback,
         o.status AS telegram_status, o.error AS telegram_error, o.content_hash AS telegram_content_hash,
         p.likes AS post_likes, p.reposts AS post_reposts, p.replies AS post_replies, p.views AS post_views,
         p.posted_at AS post_posted_at, p.raw_url AS post_raw_url, p.account_id AS post_account_id
  FROM drafts d
  LEFT JOIN telegram_outbox o ON o.request_id = d.telegram_request_id
  LEFT JOIN (SELECT draft_id, COUNT(*) AS n FROM draft_revisions GROUP BY draft_id) rc ON rc.draft_id = d.id
  LEFT JOIN posts p ON p.id = d.post_id`;

const ENGAGEMENT = ['reactions', 'comments', 'reposts', 'saves', 'sends'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** A stored snapshot with its age after publishing and engagement. */
function describeSnapshot(row, publishedAt) {
  const { id, draft_id: _draft, snapshots: _count, ...numbers } = row;
  for (const key of [...POST_ANALYTICS_COUNT_KEYS, OUT_OF_NETWORK]) numbers[key] = numbers[key] ?? null;
  const parts = ENGAGEMENT.map(key => numbers[key]).filter(value => value !== null);
  const engagement = parts.length ? parts.reduce((sum, value) => sum + value, 0) : null;
  const captured = new Date(row.captured_at);
  return {
    ...(id ? { id } : {}),
    ...numbers,
    captured_at: captured.toISOString(),
    age_hours: publishedAt ? Math.round((captured.getTime() - new Date(publishedAt).getTime()) / 360_000) / 10 : null,
    engagement,
    engagement_rate: engagement !== null && numbers.impressions ? Math.round((engagement / numbers.impressions) * 10_000) / 10_000 : null,
  };
}

/**
 * One idea published as several versions (draft_create version_of): each
 * published version in the window with its numbers next to the others.
 * Raw numbers differ by platform, so `best` goes by vs_median (the post
 * against its own account's median).
 */
function compareIdeas(drafts, measured, analytics) {
  const scored = new Map(measured.map(draft => [draft.id, draft]));
  const entered = new Map(analytics.map(entry => [entry.id, entry]));
  const groups = new Map();
  for (const draft of drafts) {
    if (!groups.has(draft.idea_id)) groups.set(draft.idea_id, []);
    groups.get(draft.idea_id).push(draft);
  }
  const ideas = [];
  for (const [ideaId, list] of groups) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.id - b.id);
    const versions = list.map(draft => {
      const post = scored.get(draft.id);
      const snapshot = entered.get(draft.id);
      return {
        id: draft.id, platform: draft.platform, account: draft.account, original: draft.id === ideaId,
        published_at: draft.published_at, url: post?.post.raw_url ?? draft.published_url ?? null,
        ...(post ? {
          likes: post.post.likes, reposts: post.post.reposts, replies: post.post.replies, views: post.post.views,
          score: post.score, account_median: post.account_median, vs_median: post.vs_median,
        } : { vs_median: null }),
        ...(snapshot ? {
          analytics: { impressions: snapshot.impressions, engagement: snapshot.engagement, engagement_rate: snapshot.engagement_rate, age_hours: snapshot.age_hours },
        } : {}),
        ...(!post && !snapshot ? { measured: false } : {}),
      };
    });
    const ranked = versions.filter(entry => entry.vs_median !== null).sort((a, b) => b.vs_median - a.vs_median);
    const first = list[0];
    ideas.push({
      idea_id: ideaId,
      text: first.text.length > 160 ? `${first.text.slice(0, 160)}…` : first.text,
      platforms: [...new Set(versions.map(entry => entry.platform))],
      best: ranked.length >= 2 ? ranked[0].id : null,
      versions,
    });
  }
  return ideas.sort((a, b) => b.idea_id - a.idea_id);
}

/** Weekday and hour of publishing in this machine's local time (the author's). */
function publishedLocal(publishedAt) {
  if (!publishedAt) return { published_weekday: null, published_hour: null };
  const date = new Date(publishedAt);
  return { published_weekday: WEEKDAYS[date.getDay()], published_hour: date.getHours() };
}

/** Posts grouped by one value, with median impressions and engagement rate of their latest snapshots. */
function compareBy(entries, keyOf) {
  const groups = {};
  for (const entry of entries) {
    const key = keyOf(entry);
    if (key === null || key === undefined) continue;
    (groups[key] ??= []).push(entry);
  }
  return Object.fromEntries(Object.entries(groups).map(([key, list]) => {
    const impressions = list.map(entry => entry.impressions).filter(value => value !== null);
    const rates = list.map(entry => entry.engagement_rate).filter(value => value !== null);
    return [key, {
      drafts: list.map(entry => entry.id),
      median_impressions: impressions.length ? median(impressions) : null,
      median_engagement_rate: rates.length ? Math.round(median(rates) * 10_000) / 10_000 : null,
    }];
  }));
}

function parseMoment(value, name) {
  const date = new Date(value);
  if (typeof value !== 'string' || Number.isNaN(date.getTime())) throw new Error(`${name} must be a date and time, e.g. 2026-12-13T09:05:00+02:00.`);
  return date;
}

function cleanText(value, name, max) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (text.length > max) throw new Error(`${name} is longer than ${max} characters.`);
  return text || null;
}

/** "Top demographics": [{ dimension, value, percent }] in the order LinkedIn lists them. */
function normalizeDemographics(list) {
  if (list === null || list === undefined) return [];
  if (!Array.isArray(list)) throw new Error('demographics must be a list.');
  if (list.length > MAX_DEMOGRAPHICS) throw new Error(`demographics can hold at most ${MAX_DEMOGRAPHICS} rows.`);
  return list.map((item, index) => {
    const where = `demographics[${index + 1}]`;
    const dimension = cleanText(item?.dimension, `${where}.dimension`, 80);
    const value = cleanText(item?.value, `${where}.value`, 200);
    if (!dimension || !value) throw new Error(`${where} needs dimension (e.g. "seniority") and value (e.g. "Senior").`);
    const percent = item.percent ?? null;
    if (percent !== null && (typeof percent !== 'number' || !(percent >= 0 && percent <= 100))) {
      throw new Error(`${where}.percent must be from 0 to 100.`);
    }
    return { dimension, value, percent };
  });
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const round = value => Math.round(value * 100) / 100;

function formatDraft(row) {
  const limit = textLimit(row.platform);
  const length = [...row.text].length;
  return {
    id: row.id,
    persona: row.persona,
    platform: row.platform,
    account: row.account,
    // One idea across platforms: idea_id is the id of its first draft.
    idea_id: row.idea_id ?? row.id,
    parent_id: row.parent_id ?? null,
    text: row.text,
    length,
    text_limit: limit,
    ...(limit && length > limit.limit ? { warning: `Longer than ${limit.limit} characters, the usual ${row.platform} limit.` } : {}),
    status: row.status,
    signal_ids: parseJson(row.signal_ids, []),
    notes: row.notes,
    ...describeMedia(parseJson(row.media, [])),
    document_file: row.document_file ?? null,
    ...(row.discard_reason ? { discard_reason: row.discard_reason } : {}),
    ...(row.status === 'needs_changes' && row.review_feedback ? { review_feedback: row.review_feedback } : {}),
    revision_count: Number(row.revision_count ?? 0),
    created_by: row.created_by,
    publishing: PLATFORM_CATALOG[row.platform]?.publishing ?? null,
    ...(row.telegram_request_id ? {
      telegram: {
        request_id: row.telegram_request_id, status: row.telegram_status ?? null,
        content_hash: row.telegram_content_hash ?? null, error: row.telegram_error ?? null,
      },
    } : {}),
    published_url: row.published_url,
    published_at: row.published_at,
    post_format: row.post_format ?? null,
    test: row.test_variable ? { variable: row.test_variable, value: row.test_value ?? null } : null,
    analytics_snapshots: Number(row.analytics_snapshots ?? 0),
    ...(row.post_id ? {
      post: {
        id: row.post_id, likes: row.post_likes ?? 0, reposts: row.post_reposts ?? 0, replies: row.post_replies ?? 0,
        views: row.post_views ?? null, posted_at: row.post_posted_at, raw_url: row.post_raw_url,
        score: (row.post_likes ?? 0) + 2 * (row.post_reposts ?? 0) + (row.post_replies ?? 0),
      },
    } : {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * The draft's finished document (a carousel PDF): an http(s) URL or a file
 * path, as EAVexa returns it. An empty string or null clears it.
 */
function normalizeDocumentFile(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new Error('document_file must be a path or URL.');
  const file = value.trim();
  if (!file) return null;
  if (file.length > 1000) throw new Error('document_file is longer than 1000 characters.');
  if ([...file].some(char => char.charCodeAt(0) < 32)) throw new Error('document_file must be a single line.');
  // Any scheme (javascript:, data:, ftp://) except http(s) and file; «C:\…» is a drive, not a scheme.
  const scheme = file.match(/^([a-z][a-z0-9+.-]+):/i)?.[1]?.toLowerCase();
  if (scheme && !['http', 'https', 'file'].includes(scheme)) throw new Error('document_file must be an http(s) URL or a file path.');
  return file;
}

/**
 * Validate a media plan: an ordered list of { kind, description, status, file? }.
 * The order of the list is the order of the images or carousel slides.
 */
function normalizeMedia(media) {
  if (media === null || media === undefined) return [];
  if (!Array.isArray(media)) throw new Error('media must be a list.');
  if (media.length > MAX_MEDIA) throw new Error(`media can hold at most ${MAX_MEDIA} items.`);
  return media.map((item, index) => {
    const where = `media[${index + 1}]`;
    if (!item || typeof item !== 'object') throw new Error(`${where} must be an object.`);
    const kind = item.kind ?? 'image';
    if (!MEDIA_KINDS.includes(kind)) throw new Error(`${where}.kind must be one of ${MEDIA_KINDS.join(', ')}.`);
    const status = item.status ?? 'todo';
    if (!MEDIA_STATUSES.includes(status)) throw new Error(`${where}.status must be todo or ready.`);
    const description = typeof item.description === 'string' ? item.description.trim() : '';
    if (!description) throw new Error(`${where}.description says what the image or slide shows.`);
    if (description.length > 2000) throw new Error(`${where}.description is longer than 2000 characters.`);
    const file = typeof item.file === 'string' && item.file.trim() ? item.file.trim() : null;
    if (file && file.length > 1000) throw new Error(`${where}.file is longer than 1000 characters.`);
    return { kind, description, status, ...(file ? { file } : {}) };
  });
}

/** The stored plan with positions (1 = first image or slide) and a short summary. */
function describeMedia(plan) {
  const media = plan.map((item, index) => ({ position: index + 1, file: null, ...item }));
  if (!media.length) return { media };
  const ready = media.filter(item => item.status === 'ready').length;
  return {
    media,
    media_summary: { total: media.length, ready, todo: media.length - ready, carousel: media.some(item => item.kind === 'slide') },
  };
}

function assertText(text, platform) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('text cannot be empty.');
  const limit = textLimit(platform);
  const max = limit?.hard ? limit.limit : MAX_TEXT;
  if (text.length > max) throw new Error(`text is longer than ${max} characters allowed for ${platform}.`);
  return text;
}

function assertReason(reason) {
  if (reason === null) return null;
  if (typeof reason !== 'string') throw new Error('reason must be text.');
  const value = reason.trim();
  if (value.length > MAX_REASON) throw new Error(`reason is longer than ${MAX_REASON} characters.`);
  return value || null;
}

function assertId(id) {
  const value = Number(id);
  if (!Number.isInteger(value) || value < 1) throw new Error('id must be a positive integer.');
  return value;
}

function assertUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('url must be an absolute http(s) URL.'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('url must be an absolute http(s) URL.');
}
