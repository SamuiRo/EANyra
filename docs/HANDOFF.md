# Handoff

> **Role:** current state of the work and what is open · **Audience:** the next agent or session picking up EANyra

Updated 2026-12-14.

## State

- `master` = **v5.1.1** (`87e950a`), pushed to `origin` (GitHub) and `starbase`.
  `npm run check`: lint clean, 179/179 tests.
- Already in `master`, nothing left on their branches:
  `merge/persona-isolation` (v5.0.0), `mk/test-integrations-0fb83b` (v5.1.0),
  `mk/frosty-nobel-267620`, all old `feature/*`, `fix/*`, `docs/*`, `chore/*`.
- No stash, no merge or rebase in progress, every worktree clean.

## Waiting for the owner: Review chain v5.2.0 – v5.10.0

Nine tasks as one linear chain of commits on top of `master` (each branch
contains the previous one). Accepting the top branch accepts all nine; apart
from this HANDOFF commit it is the same as a fast-forward of `master`:

```
git merge --no-edit agent/claude/eanyra-linkedin-post-metrics
```

On `agent/claude/eanyra-linkedin-post-metrics`: lint clean, 190/190 tests.
All nine branches are pushed to `origin` / `starbase` as a backup.

| Version | Branch (`agent/claude/eanyra-…`) | What |
|---|---|---|
| 5.2.0 | `draft-number` | `#N` numbers of drafts and posts, go to `#N` |
| 5.3.0 | `draft-revisions` | Draft revisions, rejection reasons as voice samples |
| 5.4.0 | `x-followers` | Daily X follower snapshot, `twitter_profile_stats` |
| 5.5.0 | `review-actions` | Three review actions on a draft card |
| 5.6.0 | `media-plan` | Media plan of a draft |
| 5.7.0 | `ui-hierarchy` | Web UI: sections vs drafts and posts |
| 5.8.0 | `draft-card-layout` | Two-column draft card, collapsible agent notes |
| 5.9.0 | `linkedin-metrics` | LinkedIn profile numbers by hand, with history |
| 5.10.0 | `linkedin-post-metrics` | LinkedIn post analytics as snapshots |

Worth a look in the web UI before accepting: draft card (5.5, 5.6, 5.8 –
review buttons, media plan, two columns), section layout (5.7), `#N` search
(5.2), LinkedIn entry forms (5.9, 5.10).

Database: six additive migrations (new tables `draft_revisions`,
`draft_reviews`, `profile_metrics`, `post_metric_snapshots`,
`post_metric_demographics`; new columns on `drafts` and `channel_stats`).
They run on the next start; run `npm run backup` first.

## After acceptance

- Remove the worktrees under `.claude/worktrees/` and the merged local
  branches (`git worktree remove …`, `git branch -d …`).
