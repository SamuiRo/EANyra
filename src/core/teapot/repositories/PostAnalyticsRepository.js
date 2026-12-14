/**
 * Post analytics entered by hand from a platform's own analytics page
 * (LinkedIn → Post analytics): tables post_metric_snapshots and
 * post_metric_demographics. Every entry is a new snapshot with the time the
 * numbers were read, so the same post can be entered after 12 hours and
 * again after 7 days and its growth stays visible. Snapshots belong to the
 * published draft; the post URL is not needed.
 *
 * Written against the shared SQL executor (services/sql.js), so the
 * orchestrator (Sequelize) and MCP tools (sqlite3) use the same code.
 */

/** Whole-number counts, as LinkedIn → Post analytics shows them. */
export const POST_ANALYTICS_COUNTS = Object.freeze({
  impressions:         'Discovery: impressions',
  members_reached:     'Discovery: members reached',
  reactions:           'Engagement: reactions',
  comments:            'Engagement: comments',
  reposts:             'Engagement: reposts',
  saves:               'Engagement: saves',
  sends:               'Engagement: sends on LinkedIn',
  profile_viewers:     'Profile activity: profile viewers from this post',
  followers_gained:    'Profile activity: followers gained from this post',
  document_page_views: 'Document posts: page views, when LinkedIn shows them',
});
export const POST_ANALYTICS_COUNT_KEYS = Object.freeze(Object.keys(POST_ANALYTICS_COUNTS));
/** Share of impressions from people outside the author's network, 0–100. */
export const OUT_OF_NETWORK = 'out_of_network_pct';
export const POST_FORMATS = Object.freeze(['text', 'image', 'document', 'video', 'article', 'poll']);
export const MAX_DEMOGRAPHICS = 60;

const NUMBER_COLUMNS = [...POST_ANALYTICS_COUNT_KEYS, OUT_OF_NETWORK];

export class PostAnalyticsRepository {
  /** @param {{ all: Function, get: Function, run: Function }} db */
  constructor(db) {
    this.db = db;
  }

  /**
   * @param {number} draftId
   * @param {{ captured_at: string, numbers: object, demographics: object[], note: string|null, created_at: string }} snapshot
   */
  async add(draftId, { captured_at, numbers, demographics, note, created_at }) {
    const result = await this.db.run(
      `INSERT INTO post_metric_snapshots (draft_id, captured_at, ${NUMBER_COLUMNS.join(', ')}, note, created_at)
       VALUES (?, ?, ${NUMBER_COLUMNS.map(() => '?').join(', ')}, ?, ?)`,
      [draftId, captured_at, ...NUMBER_COLUMNS.map(key => numbers[key] ?? null), note, created_at],
    );
    const id = result?.lastID ?? (await this.db.get(
      'SELECT id FROM post_metric_snapshots WHERE draft_id = ? AND created_at = ? ORDER BY id DESC LIMIT 1', [draftId, created_at])).id;
    for (const [index, entry] of demographics.entries()) {
      await this.db.run(
        'INSERT INTO post_metric_demographics (snapshot_id, position, dimension, value, percent) VALUES (?, ?, ?, ?, ?)',
        [id, index + 1, entry.dimension, entry.value, entry.percent],
      );
    }
    return id;
  }

  /** Every snapshot of a draft with its demographics, oldest first. */
  async forDraft(draftId) {
    const snapshots = await this.db.all(
      `SELECT id, captured_at, ${NUMBER_COLUMNS.join(', ')}, note FROM post_metric_snapshots WHERE draft_id = ? ORDER BY captured_at, id`,
      [draftId],
    );
    if (!snapshots.length) return [];
    const rows = await this.db.all(
      `SELECT snapshot_id, dimension, value, percent FROM post_metric_demographics
       WHERE snapshot_id IN (${snapshots.map(() => '?').join(', ')}) ORDER BY snapshot_id, position`,
      snapshots.map(snapshot => snapshot.id),
    );
    return snapshots.map(snapshot => ({
      ...snapshot,
      demographics: rows.filter(row => row.snapshot_id === snapshot.id)
        .map(({ dimension, value, percent }) => ({ dimension, value, percent })),
    }));
  }

  /** The latest snapshot of each of these drafts (without demographics). */
  async latestFor(draftIds) {
    if (!draftIds.length) return new Map();
    const rows = await this.db.all(
      `SELECT s.draft_id, s.captured_at, ${NUMBER_COLUMNS.map(key => `s.${key}`).join(', ')},
              (SELECT COUNT(*) FROM post_metric_snapshots c WHERE c.draft_id = s.draft_id) AS snapshots
       FROM post_metric_snapshots s
       WHERE s.draft_id IN (${draftIds.map(() => '?').join(', ')})
         AND s.id = (SELECT l.id FROM post_metric_snapshots l WHERE l.draft_id = s.draft_id ORDER BY l.captured_at DESC, l.id DESC LIMIT 1)`,
      draftIds,
    );
    return new Map(rows.map(row => [row.draft_id, row]));
  }
}
