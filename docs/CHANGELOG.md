# Changelog

> **Role:** what changed in each version and what it means when upgrading · **Audience:** anyone running or upgrading EANyra

Versions follow what a user of EANyra can observe: **patch** = no visible
change (fixes, docs, internals); **minor** = new capability, existing setups
keep working; **major** = an existing setup, configuration or integration may
need action. History before 2.0.0 lives only in commit messages (`v1.x.y …`).

## 5.21.0 — 2026-12-16

A registry of everything the author has — and one MCP call that tells an
agent what can be put to work.

### Added

- **«Ресурси»** (web, under «Акаунти й канали»): accounts, channels, groups,
  bots, apps, servers, pages, sites on any platform, as cards with an avatar,
  the platform's mark, the state, what it is for and the author's note in full.
  Grouped by character, persona, project or platform; filters «Не задіяні»
  (reserved, spare, idea), «Треба завести», «Архів»; «Чого бракує» lists what
  is still to create and the platforms a persona has rules for but nothing
  working on.
- **Characters**: a personality with a name, role, description and avatar that
  bots, channels and apps are built around; it may have no platform yet. Not a
  persona (a persona still groups accounts for content).
- **Links many to many**: a resource or character belongs to any number of
  personas, characters and projects; several channels per platform are fine.
  Platforms and kinds are free slugs (known ones get a label and a mark).
- Accounts EANyra collects show up in the registry by themselves (from
  accounts.json, not stored twice); «Додати в реєстр» adds a note, avatar and
  links to one.
- MCP: `resources_overview`, `resource_save`, `resource_archive`,
  `character_save`, `character_archive`, `avatar_save`; the server
  instructions point agents to `resources_overview` before proposing a new
  channel or a launch plan. Isolated personas' resources stay hidden from
  agents unless named.
- Avatars are a https link or an image saved into the instance media folder
  (`<MEDIA_DIR>/avatars`), checked by its bytes (png, jpg, webp, gif; 3 MB).
- **Platform logos** on the marks: Simple Icons (CC0), copied once into
  `src/web/public/platforms.svg` with `LICENSE-simple-icons.md`, served
  locally; LinkedIn (not in Simple Icons), sites and unknown platforms keep a
  short text mark. Brand colours from Simple Icons.
- **A snapshot before migrations**: a database that already has data is copied
  (`VACUUM INTO`) to `<data>/pre-migration/` before new migrations run; the
  last three are kept.

### Safety

- No secrets in the registry: a value that looks like a bot token, API key or
  `password: …` is refused. Nothing is deleted, only archived.
- The migration only adds tables (`characters`, `resources`,
  `registry_links`).

## 5.20.0 — 2026-12-16

The web UI is easier to find your way in: a sidebar with grouped sections
instead of nine tabs in a row, icons, and an overview that starts with what to
do now.

### Changed

- **Navigation:** a sidebar with groups — Огляд · Контент (план і чернетки,
  сигнали, архів постів) · Аналітика · Акаунти й канали (акаунти, публікації в
  Telegram) · Персони · Система (задачі збору, налаштування). No separate
  Telegram tab. On narrow screens the sections fold under «Меню».
- **Addresses:** `#context` is now `#personas`, `#telegram` is
  `#telegram-posts`, the new `#analytics` holds «Що працює» and the LinkedIn
  profile numbers (moved out of «Контент»). Old bookmarks open the new section.
- **Overview:** «Що зробити зараз» comes first — drafts waiting for the
  author, accounts due or overdue (with their drafts or a request for the AI),
  stale collection, failed accounts — each with the button that does it. The
  collection state is one compact card; recent runs fold away.
- **Readability:** body text 15px, one type scale in tokens (`--fs-*`) instead
  of size literals, stronger contrast of secondary text in light and dark.
- **Days without a post** are whole days, and years and months for long gaps
  (`4 р. 9 міс` instead of `1732.2 дн`).

### Added

- `icons.svg`: the interface icons, [Lucide](https://lucide.dev) copied once
  from the official repository (commit `be85796`), served by the app
  (`/icons.svg`). Lucide's license (ISC, MIT for the Feather-derived icons) is
  in `src/web/public/LICENSE-lucide.txt`; sources and the icon list in
  `src/web/public/ICONS.md`. Nothing loads from a CDN; no npm dependency.

## 5.19.0 — 2026-12-16

Agents reach the instance's administration over MCP: persona and project
files, accounts, LinkedIn export imports, backups, login and alert status.
The full table of what is open and what stays with the author (with reasons):
`docs/MCP_COVERAGE.md`.

### Added

- **Context files:** `context_files_list`, `context_file_read` (a template for
  a new persona or project), `context_file_save` (validated like the web UI,
  `validate_only`, then synced in a worker so `context_get` sees it). Isolated
  personas and the projects only they talk about stay out of the list; a
  persona's `disclosure` is changed by the author only; nothing is deleted.
- **Accounts:** `platforms_list`, `account_save` (display name, active, import
  file, Discord filter — not the login or Telegram publishing),
  `account_archive`, `account_persona_set`.
- **LinkedIn export:** `linkedin_import` (Shares.csv text → the account's
  import file → a collection job), `linkedin_imports_list`.
- **Maintenance and state:** `backup_create` (never the plaintext `.env`),
  `drafts_persona_fix` (dry run unless `apply`), `sessions_status` (names and
  states only), `notify_status` (sends nothing).

### Not opened, on purpose

- Secrets, the vault, logins, tokens; deleting data; publishing to X and
  LinkedIn; draft review; alert channel setup; sending alerts. See the table.

## 5.18.0 — 2026-12-15

LinkedIn profile viewers over the past 7 days have a field of their own, for
the weekly LinkedIn goal (profile viewers and search appearances together).

### Added

- **`profile_views_7d`** in LinkedIn's profile numbers (platform catalog,
  `window_days: 7`), next to the 90-day `profile_views`. Entered with
  `linkedin_profile_metrics_record` or `profile_metrics_record` and returned in
  the history of `linkedin_profile_stats` and `profile_metrics_get`; the web UI
  card «LinkedIn: показники профілю» has the field and the column.

### Upgrading

- No migration. Entries of `profile_views` (90 days) are unchanged; a 7-day
  number written only in a note before this version is not moved: enter it
  again in the new field.

## 5.17.0 — 2026-12-15

Profile numbers entered by hand work for any platform: which numbers a
platform has is in the platform catalog.

### Added

- **`profile_metrics_record` / `profile_metrics_get` (MCP).** Enter and read
  the numbers the author reads on a platform's own dashboard, for any platform
  whose catalog entry has `profileMetrics`: LinkedIn (search appearances,
  profile viewers, post impressions, followers, connections) and Threads
  (followers, views in the past 7 and 30 days). Filter by persona, platform or
  account; `metrics` describes each number with `window_days` (the period it
  covers, or null for a count at that moment). A new number or a new manual
  platform is a catalog entry, not code.
- MCP tool inputs may now take a map with free keys (`metrics`).

### Changed

- **`linkedin_profile_metrics_record` / `linkedin_profile_stats`** work as
  before on the new storage (`profile_metric_values`, one row per account,
  day and number).

### Upgrading

- One additive migration (`20261217_profile_metric_values`): the new table,
  filled with a copy of every LinkedIn number in `profile_metrics`, which stays
  as it was and is no longer written. It runs on the next start. Back up first
  (`npm run nyra -- backup`).

## 5.16.0 — 2026-12-15

One idea, several platforms: a draft can have versions for the persona's other
accounts, linked to it, and their results are compared side by side.

### Added

- **Draft versions.** `draft_create` with `version_of` makes a version of
  another draft for any draft platform where the draft's persona has an
  account (X → Threads, X → LinkedIn, a second X account…); the persona comes
  from that draft, the account may be omitted when there is one, and
  `signal_ids` default to that draft's. One open version per idea and account.
  `draft_get` and `drafts_list` return `idea_id`, `parent_id` and `versions`
  (the other drafts of the idea with their status); `draft_get` also returns
  `version_targets`: where a version can still go, with the persona's rules for
  that platform (`platforms.<platform>`) and the text limit.
- **`content_performance_get` → `ideas`.** An idea published as several
  versions, each with its numbers; `best` is the version with the highest
  `vs_median`, since raw numbers of different platforms do not compare.
- **Web UI.** The draft card lists the idea's other versions with their status;
  «Версія для…» picks another account of the persona, shows its rules and the
  text limit, and saves the version.

### Changed

- **Text limits come from the platform catalog** (`text: { limit, hard }`)
  for drafts, versions and the web UI counter. Same values as before.

### Upgrading

- One additive migration (`20261216_draft_versions`: `drafts.parent_id`,
  `drafts.idea_id`); it runs on the next start. Back up first
  (`npm run nyra -- backup`). Existing drafts are each their own idea.

## 5.15.0 — 2026-12-15

The X reply routine can be counted: replies under other people's posts per
Kyiv day, and on how many of the last 28 days there was at least one.

### Added

- **`twitter_reply_routine` (MCP).** Per X profile and local day
  (`REPORT_TIMEZONE`, default `Europe/Kyiv`): replies under other people's
  posts, replies in the author's own thread (not counted), the number of days
  with at least one reply in the window (default 28) against a target (default
  20), and the average per known day. A day without replies is `none` only when
  a collection read the replies timeline across the whole day; otherwise it is
  `unknown` with a reason (replies tab did not open, not collected, partly
  collected, reply target unknown, day not over) — never zero.
- **Who a reply answers.** `posts.reply_to` (X screen name) from GraphQL;
  filled in on later collections, never cleared by a DOM-only read.
- **What each X collection read** (table `timeline_reads`): the Posts +
  Replies timeline or, after the silent fallback, only Posts, and the stretch
  of time it saw without gaps. The pinned tweet never widens it. A run whose
  replies tab did not open now says so in its outcome.

### Changed

- **X daily top-up reads back to the previous replies read** (the first time
  after this version: 28 local days back) instead of stopping at
  `POSTS_PER_ACCOUNT` items, at most `MAX_POSTS_PER_ACCOUNT` (default 200), so
  a day with many replies is no longer cut off. The first X collection after
  upgrading therefore reads more than usual.

### Upgrading

- One additive migration (`20261215_x_reply_routine`: column `posts.reply_to`,
  table `timeline_reads`); it runs on the next start. Back up first
  (`npm run nyra -- backup`). Replies collected before have no target and show
  as `reply_target_unknown` until a collection reads them again.

## 5.14.0 — 2026-12-15

A draft's carousel can be made from EANyra: EAVexa renders the slides, the
card shows the previews and the PDF.

### Added

- **«Зробити карусель» on the draft card and `draft_make_carousel` (MCP).**
  For an open draft whose media plan has slides, EANyra calls EAVexa
  `POST /v1/drafts/carousel` (EAVexa ≥ 2.4.0) with the draft's media plan and
  `out_dir` = `MEDIA_DIR`, then saves the answer itself: slides become ready
  with their preview as `file`, the PDF becomes `document_file`; other media
  items stay as they are. If EAVexa is not set up or not running, refuses the
  key, times out or cannot render, or the slides changed during the render,
  the card / MCP says so and the draft is not changed. Published drafts are
  refused before EAVexa is called.
- **Settings** (instance `.env`): `EAVEXA_URL` (empty = off), `EAVEXA_API_KEY`
  (sent as `X-API-Key`; never logged or returned), `EAVEXA_TIMEOUT_MS`
  (default 120000), `EAVEXA_CAROUSEL_TEMPLATE`, `EAVEXA_CAROUSEL_FORMAT`.
  EAVexa has to run on the same machine, since it writes into `MEDIA_DIR`.
- A web API error may carry a `code` next to `error` (here the carousel
  problem: `not_configured`, `unreachable`, `unauthorized`, `timeout`,
  `render_failed`, …), so the UI can explain it.

## 5.13.0 — 2026-12-15

Drafts written before personas owned accounts can be given the right persona.

### Added

- **`npm run nyra -- drafts persona-fix [--apply] [--json]`.** A draft for an
  account gets the persona that owns that account now. Drafts from before
  v5.0.0 (or from before an account moved to another persona) kept the old
  one, so `drafts_list` of that persona showed them and the agent took their
  style. Without `--apply` it only lists the changes (dry run). With it, only
  `persona` is written, and only while it is still the value that was read;
  text, status, `updated_at` and revisions stay. A second run finds nothing to
  do. Drafts without an account and drafts of an account that belongs to no
  persona are listed and left alone. Back up first (`npm run nyra -- backup`).

## 5.12.0 — 2026-12-15

The draft card shows the files of its media plan: slide previews and the
carousel PDF, from the allowed media folders only.

### Added

- **Media folders.** `MEDIA_DIR` (default `<DATA_DIR>/media`, created by
  `serve`) and `MEDIA_EXTRA_DIRS` (more folders, e.g. EAVexa's output folder;
  `;`-separated on Windows) list the folders whose files the web UI may show.
  To see EAVexa's previews and PDF on the card, set EAVexa's
  `DRAFT_OUTPUT_DIR` to `MEDIA_DIR`, or add its folder to `MEDIA_EXTRA_DIRS`
  and restart `serve`.
- **Web UI.** A local file of the media plan shows as a thumbnail (images) or
  a link (PDF, video) that opens it; `document_file` opens the PDF. A file
  outside the allowed folders, missing, or of another type shows its path and
  why it is not shown (the allowed folders in the tooltip).
- **`GET /api/media/file`** and **`POST /api/media/check`** (logged-in web UI
  only). Paths are checked before any read: one line, no UNC, device or
  alternate-stream paths, `..` normalized, inside an allowed folder both as
  written and after following symlinks and junctions, regular files of the
  shown types only (png, jpg, webp, gif, pdf, mp4, webm; no SVG, EAVexa's
  `*.meta.json` is not shown).

## 5.11.0 — 2026-12-15

A draft can carry its finished document: the PDF of a LinkedIn carousel.

### Added

- **`document_file` on drafts.** `draft_create` and `draft_update` take it (an
  http(s) URL or a file path; an empty string clears it), `draft_get` and
  `drafts_list` return it. EAVexa ≥ 2.3.0 (`eavexa draft <id>`) fills it with
  the rendered PDF on its own, together with the slide previews, as soon as
  `draft_update` declares the field — no change on the EAVexa side.
- **Web UI.** The draft card shows «Документ (PDF)» as a link (a local path is
  shown as text).
- Migration `20261215_draft_document_file` (drafts get `document_file`).

## 5.10.0 — 2026-12-14

Everything LinkedIn's Post analytics shows can be stored, as snapshots in time.

### Added

- **MCP tool `post_analytics_record`.** A snapshot of a published post's
  analytics: impressions, members reached, out-of-network share, reactions,
  comments, reposts, saves, sends, profile viewers and followers from the post,
  document page views, and free "top demographics" pairs (dimension → value →
  percent). Every call adds a snapshot with the time the numbers were read, so
  the same post can be entered after 12 hours and after 7 days. Only the draft
  id is needed (a draft not yet published is marked published, URL optional).
  The draft can also take its exact publish time, its format (text, image,
  document, video, article, poll) and what it tests (`test_variable`,
  `test_value`).
- **MCP tool `post_analytics_get`.** Every snapshot of a draft with its age
  after publishing, engagement and engagement rate, demographics and the change
  from the first snapshot; the publish weekday and hour in local time.
- **`content_performance_get`** returns `analytics` (latest snapshot per
  published draft), `analytics_by_format` and `analytics_by_test` (median
  impressions and engagement rate per value). Drafts with entered analytics are
  no longer listed as `not_yet_collected`.
- **`draft_get` / `drafts_list`** return `post_format`, `test` and
  `analytics_snapshots`.
- **Web UI.** «Статистика поста» on a published draft: the latest numbers
  with their change, audience, all snapshots, and a form for a new snapshot
  (demographics typed one per line, «Seniority: Senior — 31%»). «Що працює»
  lists the entered posts with weekday and hour, format, test, impressions and
  engagement.
- Migration `20261214_post_analytics` (tables `post_metric_snapshots`,
  `post_metric_demographics`; drafts get `post_format`, `test_variable`,
  `test_value`).

## 5.9.0 — 2026-12-14

LinkedIn profile numbers have a home with history instead of a hand-kept table.

### Added

- **MCP tool `linkedin_profile_metrics_record`.** Enter what the LinkedIn
  profile dashboard shows for a day: search appearances (7 days), profile
  viewers (90 days), post impressions (7 days), followers, connections, and an
  optional note. One entry per account and day; entering the same day again
  changes only the numbers given. The account may be omitted when there is one.
- **MCP tool `linkedin_profile_stats`.** The latest value of each number with
  its day, the change inside the window and the history. Profiles of isolated
  personas are returned only with their persona; recording for them needs the
  persona too.
- **Web UI.** «Контент» → «LinkedIn: показники профілю»: current numbers with
  their change, a form to enter a day, and the history.
- Migration `20261214_profile_metrics` (table `profile_metrics`).

## 5.8.0 — 2026-12-14

A draft card uses the width of the screen instead of growing downwards.

### Changed

- **Two columns on wide screens (≥ 1100 px).** The post text, review notes
  and media plan are on the left; persona, author, time, length, the agent's
  notes and the version history are on the right. Narrow screens keep one
  column in the same order as before.
- **Agent notes are split into sections.** A line `=== … ===` starts the log of
  earlier iterations, which is collapsed. A long paragraph that opens with an
  upper-case label (`ПИТАННЯ ДО ВЛАСНИКА:`, `VISUAL:`) collapses under that
  label; questions for the author stay open. Short notes show as before.

No data or MCP changes.

## 5.7.0 — 2026-12-14

The web UI shows at a glance where a section starts and where a single draft
or post is.

### Changed

- **Sections and items look different.** A section («План публікацій»,
  «Чернетки», «Опубліковані пости») is a panel with a larger title (20 px)
  and no outline; a draft, post, signal or persona inside it is a tile in its
  own tone (`--inset`) instead of another bordered card. The page background
  is a step darker in the light theme, so sections stand apart from it.
- **Draft header.** The first row of a draft is its identity: `#N`, status,
  platform and account; persona, author, time and length follow on a quieter
  row. The draft text is 15 px with a reading width.
- **Less noise.** An empty media plan is a «Додати медіа» button instead of a
  block on every draft. Review panels, the media plan and revisions are
  filled surfaces instead of side stripes.
- **Posts tab.** Search results sit inside the «Опубліковані пости» section.

No data or MCP changes.

## 5.6.0 — 2026-12-14

A draft carries its media plan, so the visuals no longer get lost in notes.

### Added

- **Media plan of a draft.** `draft_create` and `draft_update` take `media`:
  an ordered list of `{ kind, description, status, file? }` (`kind`: `image`,
  `screenshot`, `slide` for a page of a PDF carousel, `video`; `status`:
  `todo` or `ready`; `file`: a path or URL once it exists; up to 20 items).
  `draft_update` replaces the whole list. Drafts return `media` with
  `position` (1 = first image or slide) and `media_summary` (`total`, `ready`,
  `todo`, `carousel`). Another tool (for example a carousel renderer) can read
  the plan with `draft_get` by draft id and write files back the same way.
- **Web UI.** The draft card shows «Медіа · 1/3 готово · карусель» with each
  item, a «Готово» / «Ще не готово» toggle and an editor (add, reorder,
  remove, kind, status, file).

### Upgrading

The migration `20261214_draft_media` adds the column `drafts.media` on start.
Existing drafts have an empty plan; media described in `notes` stays there.

## 5.5.0 — 2026-12-14

Three review actions on a draft card, so the author's decisions reach the
agent with words, not just a status.

### Added

- **Review actions in the web UI** («Контент» → draft card), each with a text
  field: «Відхилити…» (reject with a reason), «Потрібні правки…» (send back
  to the agent with what to fix) and «Схвалити з правкою…» (edit the text and
  approve in one step). Quick «Схвалити» stays. Reviews go through the
  web-only route `POST /api/drafts/review`; agents cannot review drafts.
- **Status `needs_changes`.** A draft sent back shows «Що виправити: …» and
  is listed under the filter «Потрібні правки». When the agent changes its
  text with `draft_update`, it returns to `draft` for review.
- **For agents.** `drafts_list` filters by `needs_changes`, a sent-back draft
  carries `review_feedback`, `draft_get` returns `reviews` (action, note and
  the text it was about), `content_plan_get` counts `drafts_need_changes` and
  says to revise them first, and `context_get` → `voice_samples.feedback`
  lists the author's change requests for the persona next to `edits` and
  `rejected`.

### Upgrading

The migration `20261214_draft_reviews` creates the table `draft_reviews` on
start. Nothing else to do.

## 5.4.0 — 2026-12-13

X followers per day, without copying the number by hand.

### Added

- **Daily X follower snapshot.** Every X collection (`scraper_run` with
  platform `twitter` or the persona) reads the profile's followers and
  following from the profile response X already sends (or from the author of
  a timeline post) and stores one snapshot per UTC day in `channel_stats`
  (`subscribers` = followers, new column `following`). A collection that gets
  no counts keeps its posts and reports "Followers not read".
- **MCP tool `twitter_profile_stats`.** Followers and following today, per
  day (`history`) and their change in the window (`followers_change`,
  `following_change`), filtered by `persona` or `account`. Profiles of
  isolated personas are returned only with their persona.

### Upgrading

The migration `20261214_channel_stats_following` adds the `following` column
on start. History starts with the first X collection after the upgrade.

## 5.3.0 — 2026-12-13

Drafts keep every text they had, and the author's edits and rejections teach
the persona's voice.

### Added

- **Draft revisions.** New table `draft_revisions`: the agent's text, every
  edit (by the agent through MCP or by the author in the web UI) and the
  published text. `draft_get` returns them as `revisions` (`author`: `agent`,
  `author` or `unknown`; `kind`: `created`, `edit`, `published`, `imported`);
  `drafts_list` and `draft_get` give `revision_count`. The web UI shows
  "Історія версій" on a draft card.
- **Rejected with a reason.** `draft_update` accepts `reason` with status
  `discarded` (stored as `discard_reason`, shown on the card; cleared when the
  draft is restored).
- **Voice samples in `context_get`.** With a persona or account the result has
  `voice_samples`: `edits` (the agent's text → the author's later text, newest
  first) and `rejected` (discarded drafts with their reason), up to 5 each,
  only that persona's drafts and, with an account, only its platform. The MCP
  instructions tell agents to write like the edits.

### Upgrading

The migration `20261213_draft_revisions` runs on start. Existing drafts get
one revision with their current text and author `unknown`, so they never
count as the agent's or the author's text. Nothing else to do.

## 5.2.0 — 2026-12-13

Draft and post numbers in the web UI, so "draft #9" from an agent can be found.

### Added

- **`#N` on every draft and post.** The web UI shows the draft `id` (the one
  `draft_create`, `drafts_list` and `draft_get` use) as a `#N` link on each
  draft card and in the "Що працює" table, and the post `id` on each post
  card.
- **Go to `#N`.** «Контент» → «Чернетки» has a "Перейти до чернетки" field;
  the address `#drafts/N` opens that draft whatever the filters, and
  `#posts/N` (or searching `#N` in «Пости») opens that post.
- `posts_get` accepts `id`: it returns only that post (even a repost or
  reply); persona, platform and account filters still apply.
- `draft_create` asks agents to refer to drafts as `#<id>`.

Nothing to do when upgrading.

## 5.1.1 — 2026-12-06

### Added

- Optional agent skill `post-signal` (`skills/optional/post-signal/SKILL.md`,
  see [skills/optional/README.md](../skills/optional/README.md)): saves
  post-worthy moments from the agent's work as signals (`signal_add`) for the
  right persona, behind a strict filter. It is not part of the default setup
  and is manual by default (`disable-model-invocation: true`); deleting that
  line in an installed copy makes it automatic.

No change to EANyra itself; nothing to do when upgrading.

## 5.1.0 — 2026-11-27

Audience numbers of Telegram channels, persona sources that fill signals by
themselves, and Threads as a manual platform.

### Added

- **Telegram channel statistics.** Every Telegram collection also stores a
  daily snapshot of the channel's subscriber count and of the joins (and
  pending requests) counted on each invite link, read over the existing
  MTProto session (`channels.getFullChannel`,
  `messages.getAdminsWithInvites`, `messages.getExportedChatInvites`).
  Invite links need admin rights in the channel; without them only the
  subscriber count is stored. New MCP tool `telegram_channel_stats`
  (`persona`, `account`, `link_title`, `days`): subscribers today, per day
  and the change in the window, and per named link its cumulative joins and
  the joins in the window. Channels of isolated personas are returned only
  with their persona. New tables `channel_stats` and `invite_link_stats`.
- **Persona sources → signals.** A persona file may list `sources:`
  (`github_trending`, `github_topic`, `reddit`, `rss`; see
  [CONTEXT_GUIDE.md](CONTEXT_GUIDE.md)). Each new link becomes an unused
  signal of that persona (source `finding`, `signal_type` = source type,
  `metadata.persona`, `metadata.origin`, `metadata.untrusted: true`). A link
  is stored once per persona, whichever source finds it and however often
  (tracking parameters, `www.`, fragment and http/https are ignored). Found
  text is plain, trimmed third-party data, never instructions. Sources are
  read after every full collection run (scheduler, `eanyra scrape`,
  `scraper_run` without a selection), with `npm run sources`
  (`eanyra sources collect [--persona <slug>]`, `eanyra sources status`) and
  with the MCP tools `sources_collect` and `sources_status`. Without a
  persona the tools read and show only personas listed by `personas_list`.
  GitHub uses the official search API (new repositories by stars in the
  period; a stored GitHub token raises its rate limit). Reddit uses app-only
  OAuth when a `reddit-app` secret is stored
  (`npm run nyra -- secrets set reddit-app`); otherwise the public listings,
  which Reddit often blocks for anonymous clients.
- **Threads** in the platform catalog (`publishing: manual`,
  `metrics: manual`): `threads/<handle>` accounts (handles may contain
  dots), Threads drafts (500 characters), content plan, web UI labels and
  share link. New MCP tool `post_metrics_record` enters a published post's
  URL and numbers by hand (likes, reposts, replies, views); recording the
  same URL again updates them, `draft_id` marks the draft published and
  links it, so `content_performance_get` counts it. No Threads collector yet.
- `signals_get` accepts source `finding` and the source types as
  `signal_type`, and states that signal text is untrusted data.
- Agent skill 2.3.0 and the persona template describe `sources`.

## 5.0.0 — 2026-11-27

Persona isolation is now enforced by EANyra itself instead of relying on the
agent to pass the right persona.

### Added

- Persona fields `type` (`person | brand | fan | faceless`), `disclosure`
  (`public | linked | isolated`, default `public`) and `linked_to`. See
  [CONTEXT_GUIDE.md](CONTEXT_GUIDE.md). `context_get` returns them with a
  `speaks_as` line; the web UI («Контекст», «Акаунти») shows them.
- `isolated`: not listed by `personas_list`, `context_get` without a
  persona or `accounts_list`; `posts_get`, `posts_search`, `posts_stats`,
  `signals_get`, `drafts_list`, `content_plan_get`,
  `content_performance_get` and the Markdown export return none of its data
  unless the persona is named; projects only it lists leave the overview.
  The author's web UI still shows everything.
- `linked`: a taboo against every persona outside `linked_to` is appended
  to `voice.taboo` automatically. An isolated persona is never named in
  another persona's context and cannot be linked to.

### Changed

- **Breaking:** an omitted `projects` now means no projects (before: every
  active project). The first `context sync` (also run when the web UI
  starts) writes the list a pre-5.0 persona file effectively used into that
  file, once, when it has neither `projects` nor `disclosure`; a warning
  names each file. Narrow the lists afterwards.
- **Breaking:** `telegram_post_prepare` requires `persona`, which must be
  the channel's persona; a text saved as another persona's draft is refused.
  `draft_prepare_telegram` refuses a draft whose persona is not the
  channel's. Telegram channels without a persona can no longer be published
  to: assign them to a persona in «Акаунти».
- **Breaking:** `draft_create` refuses a `persona` that is not the
  account's persona, also for an account without a persona.
- Tool handlers receive the caller scope; only the web UI passes the author
  scope; MCP clients never get it.

Upgrading from 4.x: start the web UI or run `npm run context:sync` once and
check the warnings; assign every Telegram channel you publish to a persona;
agents that call `telegram_post_prepare` must pass `persona`.

## 4.1.2 — 2026-11-21

### Changed

- Agent skill (`skills/eanyra/SKILL.md`, skill version 2.1.0): the quality
  checklist now also checks `platforms.<platform>.avoid` and every project
  `posting_rules` item (privacy, names that must not appear, required
  endings), and `style` per platform. A draft that breaks a posting rule is
  not delivered.

No action needed when upgrading from 4.1.x; re-copy the skill if you installed
it elsewhere.

## 4.1.1 — 2026-11-20

### Fixed

- LinkedIn import: the `Shares.csv` export wraps every line of a multi-line
  post in its own quotes, so imported texts read `line"\n"line`. The parser
  now strips that wrapper; single-line posts and ordinary quotes are left
  as they are.

Posts imported earlier keep the old text until a new export is imported
(an unchanged file is skipped).

## 4.1.0 — 2026-11-17

### Added

- Container: `Dockerfile` (Playwright image, non-root, instance on a volume),
  `compose.yaml` publishing the UI on `127.0.0.1:4450` only, `.dockerignore`
  keeping personal data out of the image. Inside a container
  (`EANYRA_CONTAINER=1`) the web server may bind `0.0.0.0`; the Host check
  still accepts loopback names only. Not yet built on a machine with Docker.
- [docs/DEPLOYMENT.md](DEPLOYMENT.md): one PC, other devices on the LAN through
  an SSH tunnel, container, and why a VPS is not supported as an exposed
  service.

No action needed when upgrading from 4.0.x.

## 4.0.2 — 2026-11-17

### Changed

- Accounts and secrets guide: when an X login has to be renewed (cookies are
  refreshed on every run, the `auth_token` lifetime is fixed), the PowerShell
  form of `vault migrate --purge`, and EFS versus BitLocker.

## 4.0.1 — 2026-11-17

### Changed

- README: Windows PowerShell drops the `--` separator for `npm` (`npm.ps1`);
  use `npm.cmd` or `node src/core/cli/index.js` for commands with flags.
- Web hints use `npm.cmd` where flags follow `--`; the EFS card explains that
  it is optional (the vault is already encrypted) and why to save the
  certificate.
- MCP guide: connecting Claude Code (stdio without a token, or HTTP).

## 4.0.0 — 2026-11-17

Every persona is self-contained; accounts are assigned to personas from the
account editor.

### Upgrade notes (action needed)

- **The shared `voice.yaml`, `bio.yaml` and `platforms.yaml` are no longer
  used.** A persona's voice, bio and platform rules come only from its own
  file. Open «Контекст» and press «Перенести в персони»: every persona gets
  what it did not set itself (only for the platforms of its accounts), the
  comments in the persona files stay, and the old files move to
  `context/.trash/`. Until then `context sync` warns.
- Accounts without a persona have no voice or posting target: `context_get`
  tells the AI to ask, and the content plan shows them without a target.
- `context_get` without arguments returns the personas and projects (no
  voice); the keys `voice`, `bio`, `platforms` are gone.
- `npm run export` takes `--persona <slug>` (the only persona is used when
  there is one).

### Added

- «Акаунти» → «Редагувати» → «Персона»: put an account into a persona or take
  it out; the persona files are edited with their comments kept.
- A persona may start without accounts (warning instead of an error).

### Changed

- Wider pages and a taller YAML editor that wraps long lines.
- New personas start from the shipped template with all sections.
- Fixed a stray «null» text on «Огляд».

## 3.0.0 — 2026-11-17

Set up everything from the browser: `npm install`, then `npm run serve`.

### Upgrade notes (action needed)

- **The web UI moved from port 3030 to 4450**: open `http://localhost:4450`.
  An AI client configured for `http://127.0.0.1:3030/mcp` (`serve --mcp`)
  must be changed to `http://localhost:4450/mcp`. To keep the old port set
  `WEB_PORT=3030` in the root `.env`.
- `.env.example` moved from `instance_example/` to the project root.

### Added

- First run in the browser: without a vault, log in with the one-time token
  from the terminal and create the encrypted vault on «Огляд» (master
  password, optional «remember on this PC»). Plaintext secrets from the root
  `.env` are imported as with `vault init`; the login switches to the master
  password without a restart.
- `npm run serve` creates a missing instance (empty `accounts.json`, context
  templates); no `instance:init` and no `.env` needed.
- `npm install` downloads Playwright's Chromium (`postinstall`).
- The startup message shows `http://localhost:4450` (both `localhost` and
  `127.0.0.1` work, as before).

### Changed

- Hints in the web UI point to the web tabs instead of terminal commands and
  file paths.

## 2.2.0 — 2026-11-17

### Added

- Web tab «Налаштування»: problem alerts (Telegram chat lookup for your bot,
  Discord webhook saved to the vault, rules, test message), LinkedIn
  `Shares.csv` upload with an immediate import and the import history,
  backups (create, list), Windows EFS status, vault remember/forget on this
  PC, master password change, MCP token create/rotate (shown once).

### Changed

- Web request bodies may be up to 5 MiB (was 1 MiB) so a LinkedIn export
  fits.

No action needed when upgrading from 2.1.0.

## 2.1.0 — 2026-11-17

### Added

- Web tab «Контекст»: edit `voice.yaml`, `bio.yaml`, `platforms.yaml`,
  projects and personas in the browser. Live validation with the same rules
  as `context sync` (errors block saving, warnings hint), comments kept,
  save syncs the context for the AI at once. New projects and personas start
  from the templates; deleting moves the file to `context/.trash/`.

No action needed when upgrading from 2.0.0.

## 2.0.0 — 2026-11-17

Multi-account work with your own logins, encrypted credentials, a local web
UI and an AI content loop.

### Upgrade notes (action needed)

- **Credentials move to an encrypted vault.** Run `npm run nyra -- vault init`
  once: it imports `TELEGRAM_SESSION`, `TELEGRAM_API_ID/HASH`,
  `TELEGRAM_BOT_TOKEN`, `GITHUB_TOKEN` and the X login. After checking that
  collection works, remove the plaintext copies with
  `npm run nyra -- vault migrate --purge`. Without a vault only the `default`
  session from `.env` works (legacy mode).
- **X collection no longer uses the persistent browser profile**
  (`instance/data/nyra`); logins are stored per session in the vault. The
  profile is read once by `vault init` / `vault migrate`.
- **Background processes need the vault key**: run
  `npm run nyra -- vault remember` once so MCP and the scheduler can unlock it
  (Windows DPAPI), or unlock interactively.
- **Database migrations** (applied automatically on start): run health and
  jobs, drafts, feedback and checkpoints, LinkedIn import history. Back up
  first if you want a restore point (`npm run backup`).
- **LinkedIn post times** were read as local time; the next import corrects
  them to UTC.
- **Node.js** 20.19+, 22.13+ or 24+ is required (`engines`).
- `TWITTER_HOME_URL` was removed (unused).

### Added

- Per-account login sessions (`"session"` in `accounts.json`) for X, Telegram,
  GitHub and Discord; Telegram channels choose their publishing bot.
- Master-password vault (scrypt + AES-256-GCM), `vault` / `secrets` /
  `sessions` / `mcp token` CLI.
- Local web UI (`npm run serve`): overview, content plan and drafts, accounts
  and every login (cookies, X login window, Telegram QR + 2FA, tokens),
  posts, signals and ideas, Telegram drafts, jobs; optional scheduler and MCP
  at `/mcp` with a Bearer token.
- AI content loop: `content_plan_get`, drafts (`draft_*`), `signal_add`,
  `content_performance_get`, MCP prompts (`write_post`, `content_week`,
  `repurpose_signal`, `performance_review`).
- Problem alerts via Telegram bot or Discord webhook (`notify …`).
- Discord community questions and feedback as signals.
- LinkedIn import history, `linkedin import` / `history`.
- Telegram backfill checkpoints (no skipped history), durable jobs,
  per-account health, `scraper_job_stop`.
- `npm run backup` / `instance:restore`, Windows EFS encryption at rest
  (`instance:protect`), `LOG_LEVEL`, `--quiet` / `--debug`, ESLint.

### Fixed

- Malformed records no longer fail an account's whole batch; context YAML is
  validated with field-level errors.
- First GitHub README change is detected (baseline persisted).
- Markdown export keeps `example_post`, `posting_frequency`, `avoid`.
- Graceful Ctrl+C: X sessions are saved, runs finalized, locks released.
- 23 of 24 runtime dependency advisories (one accepted, see ROADMAP).
