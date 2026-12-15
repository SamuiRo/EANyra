# Handoff

> **Role:** current state of the work and what is open · **Audience:** the next agent or session picking up EANyra

Updated 2026-12-15.

## State

- `master` = **v5.14.0** (`aac9405`). `npm run check`: lint clean, 201/201
  tests.
- Everything is merged: the Review chain v5.2.0 – v5.10.0 and then v5.11.0 –
  v5.14.0 (`document_file`, media files on the card, `drafts persona-fix`,
  «Зробити карусель»). No open work on any branch.
- Local repo: only `master`, no other local branches, no worktrees besides
  the main checkout, no stash.
- Remotes: `origin` fetches from GitHub and pushes to GitHub **and**
  starbase; `starbase` is starbase alone.
  - GitHub (`origin/master`) has `aac9405`.
  - starbase (Forgejo, 192.168.31.100) does not answer and lags behind (last
    known `starbase/master` = `849a83c`, v5.1.0). When it is back:
    `git push starbase master`.
  - The nine `agent/claude/eanyra-*` branches of the v5.2 – v5.10 chain are
    still on GitHub as a backup; they are fully in `master` and can be deleted
    there when the owner wants.

## Live data (owner's instance)

- `drafts persona-fix --apply` was run on 2026-12-15: drafts #4, #5, #6
  (`telegram/acheronray`) moved from persona `starlith` to `acheron`. The other
  drafts already had the right persona.
- Not entered yet:
  - X: no follower snapshots yet;
  - LinkedIn: the profile baseline (`linkedin_profile_metrics_record`) and the
    analytics of post #8 (`post_analytics_record`).

## «Зробити карусель» needs setup

The button on the draft card and `draft_make_carousel` stay off until the
instance `.env` has

```text
EAVEXA_URL=http://127.0.0.1:8123
EAVEXA_API_KEY=<the EAVEXA_API_KEY of eavexa serve>
```

and `eavexa serve` ≥ 2.4.0 runs on the same machine (it writes the PDF and
previews into `MEDIA_DIR`). Restart `npm run serve` after editing `.env`.
Optional: `EAVEXA_TIMEOUT_MS`, `EAVEXA_CAROUSEL_TEMPLATE`,
`EAVEXA_CAROUSEL_FORMAT`. See `docs/MCP_GUIDE.md` (media plan section).

## Open (Backlog on the team's Notion board)

- Work-hours log.
- Personas in Notion.
- Social networks (more platforms / accounts).
- The X reply routine (days with at least one reply out of 28, replies per
  day) can only partly be counted today: own replies are collected with
  `is_reply`, but no tool gives a per-day view, self-replies in threads count
  as replies, and the daily top-up reads only `POSTS_PER_ACCOUNT` (20) items.
  Proposed to the manager as a separate task.
