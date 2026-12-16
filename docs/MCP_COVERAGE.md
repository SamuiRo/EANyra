# MCP coverage: what agents can do

Every function of the web UI and the CLI, and whether an agent reaches it over
MCP. Updated in 5.19.0. A function an agent must not have is listed as an
exception with the reason; everything else is available.

Exceptions by rule (they stay with the author):

- **Secrets, the vault, logins, tokens.** No tool reads, sets or shows one;
  answers carry names and states only.
- **Deleting data.** Nothing is deleted over MCP; accounts are archived.
- **Publishing to X and LinkedIn.** The author posts; the agent only marks a
  draft published after the author confirms. Telegram: published only with the
  author's explicit approval (`telegram_post_publish`).

## Coverage

| Function | Web UI | CLI | MCP | Note |
|---|---|---|---|---|
| Posts: read, search, statistics | ✓ | — | `posts_get`, `posts_search`, `posts_stats`, `post_metrics_record` | |
| Accounts in the database | ✓ | — | `accounts_list` | |
| Collection: start, follow, stop, history | ✓ | `scrape` | `scraper_run`, `scraper_job_get`, `scraper_jobs_list`, `scraper_job_stop`, `scraper_status` | |
| Persona sources → signals | ✓ | `sources collect/status` | `sources_collect`, `sources_status` | |
| Signals | ✓ | — | `signals_get`, `signal_add`, `signals_mark_used` | |
| Context: personas, voice, projects (synced copy) | ✓ | `context show` | `personas_list`, `context_get`, `export_get` | |
| **Context files: list, read, validate, save, new persona/project** | ✓ | `context sync` | **`context_files_list`, `context_file_read`, `context_file_save`** | 5.19.0. Syncs after saving. Isolated personas stay hidden unless named |
| **Persona disclosure (public / linked / isolated)** | ✓ | file | ✗ exception | The isolation boundary: changed by the author only |
| Context files: delete (to trash) | ✓ | — | ✗ exception | Deleting data |
| Legacy shared files → personas | ✓ | — | ✗ not needed | One-off migration of old instances |
| **Platform catalog** | ✓ | — | **`platforms_list`** | 5.19.0 |
| **Accounts.json: add, rename, display name, active, import file, Discord filter** | ✓ | file | **`account_save`** | 5.19.0 |
| Account login (`session`, `bot`) and Telegram publishing (`publish_enabled`, `publish_transport`) | ✓ | file | ✗ exception | Logins and publishing |
| **Archive / restore an account** | ✓ | file | **`account_archive`** | 5.19.0. Nothing is deleted |
| **Account → persona** | ✓ | file | **`account_persona_set`** | 5.19.0 |
| **Resource registry: what the author has, whose it is, what is free** | ✓ «Ресурси» | — | **`resources_overview`** | 5.21.0. Accounts, channels, bots, apps, servers, sites on any platform; characters; by persona / character / project / platform; unused, needed, missing |
| **Registry: add or change resources and characters, links (many to many)** | ✓ | — | **`resource_save`, `character_save`** | 5.21.0. Free platform and kind slugs; values that look like tokens are refused |
| **Registry: avatars** | ✓ upload | — | **`avatar_save`** | 5.21.0. From a local file or base64, into the media folder |
| **Registry: archive / restore** | ✓ | — | **`resource_archive`, `character_archive`** | 5.21.0. Nothing is deleted |
| Drafts: create, edit, list, versions, carousel, media plan | ✓ | — | `draft_create`, `draft_update`, `draft_get`, `drafts_list`, `draft_make_carousel` | |
| Draft review (approve, needs changes, reject) | ✓ | — | ✗ exception | The author reviews; an agent never approves its own drafts |
| Mark a draft published | ✓ | — | `draft_mark_published` | Only after the author confirms |
| **Drafts: persona of the account's current owner** | — | `drafts persona-fix` | **`drafts_persona_fix`** | 5.19.0. Dry run unless `apply` |
| Media files of a draft: preview on the card | ✓ | — | ✗ not needed | The agent describes media in `draft_create`; the author sees the files on the card |
| Content plan, performance | ✓ | — | `content_plan_get`, `content_performance_get` | |
| Profile numbers (any platform), LinkedIn post analytics | ✓ | — | `profile_metrics_record/get`, `linkedin_profile_metrics_record`, `linkedin_profile_stats`, `post_analytics_record/get` | |
| X followers, reply routine; Telegram channel audience | ✓ | — | `twitter_profile_stats`, `twitter_reply_routine`, `telegram_channel_stats` | |
| Telegram messages | ✓ | — | `telegram_messages_get` | |
| Telegram posting | ✓ | — | `draft_prepare_telegram`, `telegram_post_prepare/get/publish`, `telegram_publish_targets`, `telegram_publisher_info` | Publish only with explicit approval |
| **LinkedIn export import + history** | ✓ upload | `linkedin import/history` | **`linkedin_import`, `linkedin_imports_list`** | 5.19.0. CSV text in, collection job out |
| **Backup** | ✓ | `backup` | **`backup_create`** | 5.19.0. Never with the plaintext `.env` |
| Backup with `.env` | ✓ | `backup --include-env` | ✗ exception | Plaintext secrets |
| **Login status per account** | ✓ | `sessions` | **`sessions_status`** | 5.19.0. Names and states, never values |
| Log in (X, Telegram), import cookies | ✓ | `login`, `telegram-login` | ✗ exception | Logins |
| Secrets: set, list, delete; vault init/migrate/password/remember/forget; MCP token | ✓ | `secrets …`, `vault …`, `mcp token` | ✗ exception | Secrets and the vault |
| **Alerts: channels on, problems now** | ✓ | `notify status` | **`notify_status`** | 5.19.0. Sends nothing |
| Alerts: set up Telegram chat / Discord webhook, turn off | ✓ | `notify telegram-chat/discord/off` | ✗ exception | A bot token or webhook URL is a secret |
| Alerts: send a test, send detected problems now | ✓ | `notify test/check` | ✗ for now | Sends messages; the daemon sends problems anyway. Open on the author's word |
| Daemon, web server | — | `start`, `serve` | ✗ not needed | Processes the author runs |
| File protection (EFS) | ✓ | — | ✗ exception | Security setting |
