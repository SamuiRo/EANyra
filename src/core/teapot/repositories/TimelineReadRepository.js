/**
 * What each X collection read (table timeline_reads): the Posts + Replies
 * timeline («replies») or, after a silent fallback, only Posts («posts»), and
 * the stretch of time it saw without gaps, covered_from … read_at.
 *
 * The reply routine (services/ReplyRoutine.js) uses it to tell a day with no
 * replies from a day nobody looked at.
 *
 * Written against the shared SQL executor (services/sql.js), so the
 * orchestrator (Sequelize) and MCP tools (sqlite3) use the same code.
 */

export const TIMELINES = ['replies', 'posts', 'none'];

export class TimelineReadRepository {
  /** @param {{ all: Function, get: Function, run: Function }} db */
  constructor(db) {
    this.db = db;
  }

  /**
   * @param {number} accountId
   * @param {string} platform
   * @param {{ timeline: string, items: number, oldest_at: Date|null, newest_at: Date|null,
   *           covered_from: Date|null, read_at: Date }} read
   */
  async record(accountId, platform, read) {
    if (!TIMELINES.includes(read.timeline)) throw new Error(`Unknown timeline "${read.timeline}".`);
    const iso = value => (value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null);
    await this.db.run(
      `INSERT INTO timeline_reads (account_id, platform, timeline, items, oldest_at, newest_at, covered_from, read_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [accountId, platform, read.timeline, read.items ?? 0, iso(read.oldest_at), iso(read.newest_at),
        iso(read.covered_from), iso(read.read_at) ?? new Date().toISOString()],
    );
  }

  /** The latest read of the replies timeline, or null. */
  async lastRepliesRead(accountId) {
    const row = await this.db.get(
      "SELECT read_at FROM timeline_reads WHERE account_id = ? AND timeline = 'replies' ORDER BY read_at DESC LIMIT 1",
      [accountId],
    );
    return row ? new Date(row.read_at) : null;
  }

  /** Reads made at or after `since`, oldest first, with Date fields. */
  async readsSince(accountId, since) {
    const rows = await this.db.all(
      // ISO strings sort by time; the day prefix keeps the bound inclusive.
      'SELECT timeline, items, covered_from, read_at FROM timeline_reads WHERE account_id = ? AND read_at >= ? ORDER BY read_at',
      [accountId, since.toISOString().slice(0, 10)],
    );
    return rows
      .map(row => ({
        timeline: row.timeline,
        items: row.items,
        covered_from: row.covered_from ? new Date(row.covered_from) : null,
        read_at: new Date(row.read_at),
      }))
      .filter(row => row.read_at >= since);
  }
}
