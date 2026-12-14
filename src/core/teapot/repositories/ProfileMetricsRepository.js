/**
 * Profile numbers the author reads in a platform's own dashboard and enters
 * by hand (table profile_metrics): LinkedIn does not hand them to EANyra.
 * One row per account and day. Entering the same day again changes only the
 * numbers given and keeps the others, so a day can be filled in two steps.
 *
 * Written against the shared SQL executor (services/sql.js), so the
 * orchestrator (Sequelize) and MCP tools (sqlite3) use the same code.
 */

/** The numbers, as LinkedIn shows them on the profile dashboard. */
export const PROFILE_METRICS = Object.freeze({
  search_appearances: 'Search appearances in the past 7 days',
  profile_views:      'Profile viewers in the past 90 days',
  post_impressions:   'Post impressions in the past 7 days',
  followers:          'Followers',
  connections:        'Connections',
});
export const PROFILE_METRIC_KEYS = Object.freeze(Object.keys(PROFILE_METRICS));

const COLUMNS = PROFILE_METRIC_KEYS.join(', ');

export class ProfileMetricsRepository {
  /** @param {{ all: Function, get: Function, run: Function }} db */
  constructor(db) {
    this.db = db;
  }

  /**
   * @param {number} accountId
   * @param {string} day YYYY-MM-DD
   * @param {Partial<Record<keyof PROFILE_METRICS, number>>} values
   * @param {{ note?: string|null, at?: Date }} [options]
   */
  async record(accountId, day, values, { note = null, at = new Date() } = {}) {
    const numbers = PROFILE_METRIC_KEYS.map(key => values[key] ?? null);
    await this.db.run(
      `INSERT INTO profile_metrics (account_id, day, ${COLUMNS}, note, recorded_at) VALUES (?, ?, ${PROFILE_METRIC_KEYS.map(() => '?').join(', ')}, ?, ?)
       ON CONFLICT(account_id, day) DO UPDATE SET
         ${PROFILE_METRIC_KEYS.map(key => `${key} = COALESCE(excluded.${key}, ${key})`).join(', ')},
         note = COALESCE(excluded.note, note), recorded_at = excluded.recorded_at`,
      [accountId, day, ...numbers, note, at.toISOString()],
    );
    return this.day(accountId, day);
  }

  day(accountId, day) {
    return this.db.get(`SELECT day, ${COLUMNS}, note, recorded_at FROM profile_metrics WHERE account_id = ? AND day = ?`, [accountId, day]);
  }

  /** Entries since `fromDay` (inclusive), oldest first. */
  history(accountId, fromDay = '0000-00-00') {
    return this.db.all(
      `SELECT day, ${COLUMNS}, note FROM profile_metrics WHERE account_id = ? AND day >= ? ORDER BY day`,
      [accountId, fromDay],
    );
  }

  /** The latest known value of every number, each with the day it was entered. */
  async latest(accountId) {
    const latest = {};
    for (const key of PROFILE_METRIC_KEYS) {
      const row = await this.db.get(
        `SELECT day, ${key} AS value FROM profile_metrics WHERE account_id = ? AND ${key} IS NOT NULL ORDER BY day DESC LIMIT 1`,
        [accountId],
      );
      latest[key] = row ? { value: row.value, day: row.day } : null;
    }
    return latest;
  }
}
