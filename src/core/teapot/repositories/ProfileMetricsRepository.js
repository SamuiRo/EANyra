/**
 * Profile numbers the author reads in a platform's own dashboard and enters
 * by hand (table profile_metric_values): LinkedIn, Threads… do not hand them
 * to EANyra. One row per account, day and metric; which metrics a platform
 * has is in the platform catalog (profileMetrics). Entering the same day
 * again changes only the numbers given and keeps the others, so a day can be
 * filled in two steps. A note belongs to the day.
 *
 * Until v5.17.0 LinkedIn's numbers lived in profile_metrics (one column per
 * number); the migration copied them here and that table is no longer
 * written.
 *
 * Written against the shared SQL executor (services/sql.js), so the
 * orchestrator (Sequelize) and MCP tools (sqlite3) use the same code.
 */
import { PLATFORM_CATALOG, profileMetrics } from '../../../platforms/catalog.js';

/** LinkedIn's numbers, as the profile dashboard shows them (kept for linkedin_profile_*). */
export const PROFILE_METRICS = Object.freeze(Object.fromEntries(
  Object.entries(PLATFORM_CATALOG.linkedin.profileMetrics).map(([key, definition]) => [key, definition.label])));
export const PROFILE_METRIC_KEYS = Object.freeze(Object.keys(PROFILE_METRICS));

/** The metric keys of a platform, in catalog order ([] when it has none). */
export function profileMetricKeys(platform) {
  return Object.keys(profileMetrics(platform) ?? {});
}

export class ProfileMetricsRepository {
  /** @param {{ all: Function, get: Function, run: Function }} db */
  constructor(db) {
    this.db = db;
  }

  /**
   * @param {number} accountId
   * @param {string} day YYYY-MM-DD
   * @param {Record<string, number>} values metric → number; only these change
   * @param {{ note?: string|null, at?: Date, keys?: string[] }} [options]
   *        keys: the metrics to return in the entry (default: those given)
   */
  async record(accountId, day, values, { note = null, at = new Date(), keys = Object.keys(values) } = {}) {
    const recordedAt = at.toISOString();
    for (const [metric, value] of Object.entries(values)) {
      await this.db.run(
        `INSERT INTO profile_metric_values (account_id, day, metric, value, note, recorded_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_id, day, metric) DO UPDATE SET
           value = excluded.value, note = COALESCE(excluded.note, note), recorded_at = excluded.recorded_at`,
        [accountId, day, metric, value, note, recordedAt],
      );
    }
    // The note is the day's: every number of that day carries it.
    if (note !== null) await this.db.run('UPDATE profile_metric_values SET note = ? WHERE account_id = ? AND day = ?', [note, accountId, day]);
    return this.day(accountId, day, keys);
  }

  /** One day as { day, <key>: number|null…, note, recorded_at }, or undefined when nothing was entered. */
  async day(accountId, day, keys) {
    const rows = await this.db.all(
      'SELECT day, metric, value, note, recorded_at FROM profile_metric_values WHERE account_id = ? AND day = ? ORDER BY recorded_at',
      [accountId, day]);
    if (!rows.length) return undefined;
    const [entry] = pivot(rows, keys, { recordedAt: true });
    return entry;
  }

  /** Entries since `fromDay` (inclusive), oldest first: { day, <key>…, note }. */
  async history(accountId, fromDay, keys) {
    if (!keys.length) return [];
    const rows = await this.db.all(
      `SELECT day, metric, value, note, recorded_at FROM profile_metric_values
       WHERE account_id = ? AND day >= ? AND metric IN (${keys.map(() => '?').join(', ')}) ORDER BY day, recorded_at`,
      [accountId, fromDay ?? '0000-00-00', ...keys]);
    return pivot(rows, keys);
  }

  /** The latest known value of every metric, each with the day it was entered. */
  async latest(accountId, keys) {
    const latest = {};
    for (const key of keys) {
      const row = await this.db.get(
        'SELECT day, value FROM profile_metric_values WHERE account_id = ? AND metric = ? ORDER BY day DESC LIMIT 1',
        [accountId, key]);
      latest[key] = row ? { value: row.value, day: row.day } : null;
    }
    return latest;
  }
}

/** Rows of (day, metric, value) → one entry per day with every key (null when not entered). */
function pivot(rows, keys, { recordedAt = false } = {}) {
  const days = new Map();
  for (const row of rows) {
    if (!days.has(row.day)) {
      days.set(row.day, { day: row.day, ...Object.fromEntries(keys.map(key => [key, null])), note: null, ...(recordedAt ? { recorded_at: null } : {}) });
    }
    const entry = days.get(row.day);
    if (keys.includes(row.metric)) entry[row.metric] = row.value;
    if (row.note !== null && row.note !== undefined) entry.note = row.note;
    if (recordedAt) entry.recorded_at = row.recorded_at;
  }
  return [...days.values()];
}
