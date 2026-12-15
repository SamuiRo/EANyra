/**
 * The X reply routine: on how many local days (Europe/Kyiv by default) the
 * author replied under other people's posts, and how many replies per day.
 *
 * A day is
 *   replied — at least one reply to someone else (counts for the routine);
 *   none    — no such reply, and an X collection read the Posts + Replies
 *             timeline across the whole day, so it really was a day without;
 *   unknown — no such reply, but nobody can say: the replies tab did not open
 *             (silent fallback to Posts), no collection reached the day, only
 *             part of it was read, a reply's target is not known, or the day
 *             is not over yet. Never counted as zero.
 * Replies in the author's own thread (reply_to = the author) never count.
 */

import { TimelineReadRepository } from '../teapot/repositories/TimelineReadRepository.js';
import { zonedDay, zonedDayStart, addDays } from '../../shared/zonedDay.js';

export const UNKNOWN_REASONS = {
  day_not_over: 'the day is not over yet',
  reply_target_unknown: 'replies whose target is not known (collected before v5.15.0, or read without GraphQL)',
  replies_tab_not_opened: 'the X collection could not open the replies tab and read only Posts',
  partly_collected: 'X collections read only part of this day',
  not_collected: 'no X collection read the replies of this day',
};

/**
 * @param {{ all: Function, get: Function, run: Function }} db
 * @param {{ accountId: number, username: string, days?: number, targetDays?: number,
 *           timeZone: string, now?: Date }} options
 */
export async function replyRoutine(db, { accountId, username, days = 28, targetDays = 20, timeZone, now = new Date() }) {
  const today = zonedDay(now, timeZone);
  const firstDay = addDays(today, -(days - 1));
  const from = zonedDayStart(firstDay, timeZone);
  const self = username.toLowerCase();

  // Stored dates are ISO or «YYYY-MM-DD HH:MM:SS.sss +00:00»: bound by the day before, filter exactly below.
  const rows = await db.all(
    `SELECT posted_at, reply_to FROM posts
      WHERE account_id = ? AND platform = 'twitter' AND is_reply = 1 AND is_repost = 0 AND posted_at >= ?`,
    [accountId, addDays(from.toISOString().slice(0, 10), -1)],
  );
  const byDay = new Map();
  for (const row of rows) {
    const postedAt = new Date(row.posted_at);
    if (Number.isNaN(postedAt.getTime()) || postedAt < from || postedAt > now) continue;
    const day = zonedDay(postedAt, timeZone);
    const counts = byDay.get(day) ?? { others: 0, own: 0, unknown: 0 };
    if (!row.reply_to) counts.unknown += 1;
    else if (row.reply_to.toLowerCase() === self) counts.own += 1;
    else counts.others += 1;
    byDay.set(day, counts);
  }

  const reads = await new TimelineReadRepository(db).readsSince(accountId, from);
  const replyReads = reads.filter(read => read.timeline === 'replies' && read.covered_from);
  const fallbacks = reads.filter(read => read.timeline !== 'replies');

  const list = [];
  for (let day = firstDay; day <= today; day = addDays(day, 1)) {
    const start = zonedDayStart(day, timeZone);
    const next = zonedDayStart(addDays(day, 1), timeZone);
    const counts = byDay.get(day) ?? { others: 0, own: 0, unknown: 0 };
    const over = next <= now;
    const full = over && replyReads.some(read => read.covered_from <= start && read.read_at >= next);
    const partly = replyReads.some(read => read.covered_from < next && read.read_at > start);
    // The collection that should have read this day: during it or on the next day.
    const fellBack = fallbacks.some(read => read.read_at >= start && read.read_at < zonedDayStart(addDays(day, 2), timeZone));

    const entry = { date: day, replies: counts.others, own_thread: counts.own, unknown_target: counts.unknown };
    if (counts.others > 0) {
      entry.status = 'replied';
      // A day read only in part may have had more replies.
      entry.complete = full;
    } else if (full && counts.unknown === 0) {
      entry.status = 'none';
    } else {
      entry.status = 'unknown';
      entry.reason = !over ? 'day_not_over'
        : counts.unknown > 0 ? 'reply_target_unknown'
          : fellBack ? 'replies_tab_not_opened'
            : partly ? 'partly_collected'
              : 'not_collected';
    }
    list.push(entry);
  }

  const replied = list.filter(day => day.status === 'replied');
  const known = list.filter(day => day.status !== 'unknown');
  const total = list.reduce((sum, day) => sum + day.replies, 0);
  return {
    time_zone: timeZone,
    from_day: firstDay,
    to_day: today,
    days,
    summary: {
      days_with_replies: replied.length,
      days_without_replies: list.filter(day => day.status === 'none').length,
      days_unknown: list.length - known.length,
      replies_to_others: total,
      own_thread_replies: list.reduce((sum, day) => sum + day.own_thread, 0),
      unknown_target_replies: list.reduce((sum, day) => sum + day.unknown_target, 0),
      // Per day whose number is known (replied or none); null while none is.
      average_per_known_day: known.length ? Math.round((total / known.length) * 10) / 10 : null,
    },
    target: {
      days_with_replies: targetDays,
      of_days: days,
      met: replied.length >= targetDays,
      missing: Math.max(0, targetDays - replied.length),
    },
    // Newest first, like the other histories.
    per_day: list.reverse(),
  };
}
