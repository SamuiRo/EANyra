import fs from 'node:fs/promises';
import path from 'node:path';
import { DataTypes, QueryTypes } from 'sequelize';
import { migrateAccountIdentity } from './migrateAccountIdentity.js';

const MIGRATION_TABLE = 'schema_migrations';

const migrations = [
  {
    name: '20260416_create_initial_schema',
    async up({ queryInterface, transaction }) {
      await createInitialSchema(queryInterface, transaction);
    },
  },
  {
    name: '20260615_add_archive_and_export_columns',
    async up({ queryInterface, transaction }) {
      await addColumnIfMissing(queryInterface, 'accounts', 'is_archived', {
        type:         DataTypes.BOOLEAN,
        allowNull:    false,
        defaultValue: false,
      }, transaction);
      await addColumnIfMissing(queryInterface, 'posts', 'exported_at', {
        type:         DataTypes.DATE,
        allowNull:    true,
        defaultValue: null,
      }, transaction);
      await addColumnIfMissing(queryInterface, 'signals', 'exported_at', {
        type:         DataTypes.DATE,
        allowNull:    true,
        defaultValue: null,
      }, transaction);

      await addIndexIfMissing(queryInterface, 'accounts', 'accounts_is_archived', ['is_archived'], transaction);
      await addIndexIfMissing(queryInterface, 'posts', 'posts_exported_at', ['exported_at'], transaction);
      await addIndexIfMissing(queryInterface, 'signals', 'signals_exported_at', ['exported_at'], transaction);
    },
  },
  {
    name: '20260615_remove_stale_accounts_backup',
    async up({ queryInterface, transaction }) {
      const tables = await queryInterface.showAllTables({ transaction });
      if (tables.includes('accounts') && tables.includes('accounts_backup')) {
        await queryInterface.dropTable('accounts_backup', { transaction });
      }
    },
  },
  {
    name: '20261024_telegram_outbox',
    async up({ queryInterface, transaction }) {
      await createTableIfMissing(queryInterface, 'telegram_outbox', {
        request_id: { type: DataTypes.STRING(128), primaryKey: true, allowNull: false },
        account: { type: DataTypes.STRING(128), allowNull: false },
        text: { type: DataTypes.TEXT, allowNull: false },
        content_hash: { type: DataTypes.STRING(64), allowNull: false },
        random_id: { type: DataTypes.STRING(16), allowNull: false },
        disable_preview: { type: DataTypes.BOOLEAN, allowNull: false },
        status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'draft' },
        receipt: { type: DataTypes.TEXT, allowNull: true },
        error: { type: DataTypes.TEXT, allowNull: true },
        created_at: { type: DataTypes.DATE, allowNull: false },
        updated_at: { type: DataTypes.DATE, allowNull: false },
      }, transaction);
    },
  },
  {
    // Rebuilds `accounts` with a fixed column list, so it runs on its own
    // connection and must stay before any migration that adds account columns.
    name: '20261024_accounts_platform_username',
    standalone: migrateAccountIdentity,
  },
  {
    name: '20261116_run_health_and_jobs',
    async up({ queryInterface, transaction }) {
      await addColumnIfMissing(queryInterface, 'scraper_runs', 'signals_saved', {
        type: DataTypes.INTEGER, allowNull: false, defaultValue: 0,
      }, transaction);
      for (const [column, type] of [['last_attempt_at', DataTypes.DATE], ['last_error', DataTypes.TEXT], ['last_error_at', DataTypes.DATE]]) {
        await addColumnIfMissing(queryInterface, 'accounts', column, { type, allowNull: true }, transaction);
      }

      await createTableIfMissing(queryInterface, 'scraper_run_accounts', {
        id:            { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
        run_id:        { type: DataTypes.INTEGER, allowNull: false, references: { model: 'scraper_runs', key: 'id' }, onDelete: 'CASCADE' },
        account_id:    { type: DataTypes.INTEGER, allowNull: false, references: { model: 'accounts', key: 'id' }, onDelete: 'CASCADE' },
        platform:      { type: DataTypes.STRING(32), allowNull: false },
        username:      { type: DataTypes.STRING(128), allowNull: false },
        session:       { type: DataTypes.STRING(64), allowNull: true },
        status:        { type: DataTypes.STRING(16), allowNull: false },
        records_found: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        records_saved: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        error:         { type: DataTypes.TEXT, allowNull: true },
        started_at:    { type: DataTypes.DATE, allowNull: false },
        finished_at:   { type: DataTypes.DATE, allowNull: true },
      }, transaction);
      await addIndexIfMissing(queryInterface, 'scraper_run_accounts', 'scraper_run_accounts_run_id', ['run_id'], transaction);
      await addIndexIfMissing(queryInterface, 'scraper_run_accounts', 'scraper_run_accounts_account_id', ['account_id'], transaction);

      await createTableIfMissing(queryInterface, 'jobs', {
        id:           { type: DataTypes.STRING(36), primaryKey: true, allowNull: false },
        type:         { type: DataTypes.STRING(32), allowNull: false },
        source:       { type: DataTypes.STRING(32), allowNull: false },
        status:       { type: DataTypes.STRING(16), allowNull: false },
        params:       { type: DataTypes.TEXT, allowNull: true },
        result:       { type: DataTypes.TEXT, allowNull: true },
        error:        { type: DataTypes.TEXT, allowNull: true },
        pid:          { type: DataTypes.INTEGER, allowNull: true },
        created_at:   { type: DataTypes.DATE, allowNull: false },
        started_at:   { type: DataTypes.DATE, allowNull: true },
        finished_at:  { type: DataTypes.DATE, allowNull: true },
        heartbeat_at: { type: DataTypes.DATE, allowNull: true },
      }, transaction);
      await addIndexIfMissing(queryInterface, 'jobs', 'jobs_status', ['status'], transaction);
      await addIndexIfMissing(queryInterface, 'jobs', 'jobs_created_at', ['created_at'], transaction);
    },
  },
  {
    name: '20261117_drafts',
    async up({ queryInterface, transaction }) {
      await createTableIfMissing(queryInterface, 'drafts', {
        id:                  { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
        persona:             { type: DataTypes.STRING(64), allowNull: true },
        platform:            { type: DataTypes.STRING(32), allowNull: false },
        account:             { type: DataTypes.STRING(128), allowNull: true },
        text:                { type: DataTypes.TEXT, allowNull: false },
        status:              { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'draft' },
        signal_ids:          { type: DataTypes.TEXT, allowNull: true },
        notes:               { type: DataTypes.TEXT, allowNull: true },
        created_by:          { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'ai' },
        telegram_request_id: { type: DataTypes.STRING(128), allowNull: true },
        published_url:       { type: DataTypes.TEXT, allowNull: true },
        published_at:        { type: DataTypes.DATE, allowNull: true },
        created_at:          { type: DataTypes.DATE, allowNull: false },
        updated_at:          { type: DataTypes.DATE, allowNull: false },
      }, transaction);
      await addIndexIfMissing(queryInterface, 'drafts', 'drafts_status', ['status'], transaction);
      await addIndexIfMissing(queryInterface, 'drafts', 'drafts_platform_account', ['platform', 'account'], transaction);
    },
  },
  {
    name: '20261118_feedback_and_checkpoints',
    async up({ queryInterface, transaction }) {
      // Collected post a published draft became (engagement feedback).
      await addColumnIfMissing(queryInterface, 'drafts', 'post_id', {
        type: DataTypes.INTEGER, allowNull: true, references: { model: 'posts', key: 'id' }, onDelete: 'SET NULL',
      }, transaction);
      // Durable per-source checkpoints, e.g. the last seen README sha per repo.
      await createTableIfMissing(queryInterface, 'source_state', {
        source:     { type: DataTypes.STRING(64), allowNull: false, primaryKey: true },
        key:        { type: DataTypes.STRING(255), allowNull: false, primaryKey: true },
        value:      { type: DataTypes.TEXT, allowNull: true },
        updated_at: { type: DataTypes.DATE, allowNull: false },
      }, transaction);
    },
  },
  {
    name: '20261119_linkedin_imports',
    async up({ queryInterface, transaction }) {
      // One row per LinkedIn export file seen for an account.
      await createTableIfMissing(queryInterface, 'linkedin_imports', {
        id:          { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
        account_id:  { type: DataTypes.INTEGER, allowNull: false, references: { model: 'accounts', key: 'id' }, onDelete: 'CASCADE' },
        file_name:   { type: DataTypes.STRING(255), allowNull: false },
        sha256:      { type: DataTypes.STRING(64), allowNull: false },
        bytes:       { type: DataTypes.INTEGER, allowNull: false },
        status:      { type: DataTypes.STRING(16), allowNull: false },
        rows:        { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        new_posts:   { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        conflicts:   { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        newest_post_at: { type: DataTypes.DATE, allowNull: true },
        error:       { type: DataTypes.TEXT, allowNull: true },
        imported_at: { type: DataTypes.DATE, allowNull: false },
      }, transaction);
      await addIndexIfMissing(queryInterface, 'linkedin_imports', 'linkedin_imports_account_id', ['account_id'], transaction);
    },
  },
  {
    name: '20261127_channel_stats',
    async up({ queryInterface, transaction }) {
      // One snapshot per channel and UTC day; a later run that day replaces it.
      await createTableIfMissing(queryInterface, 'channel_stats', {
        account_id:  { type: DataTypes.INTEGER, allowNull: false, primaryKey: true, references: { model: 'accounts', key: 'id' }, onDelete: 'CASCADE' },
        day:         { type: DataTypes.STRING(10), allowNull: false, primaryKey: true },
        subscribers: { type: DataTypes.INTEGER, allowNull: true },
        captured_at: { type: DataTypes.DATE, allowNull: false },
      }, transaction);
      // Joins per named invite link, one row per link and day.
      await createTableIfMissing(queryInterface, 'invite_link_stats', {
        account_id:  { type: DataTypes.INTEGER, allowNull: false, primaryKey: true, references: { model: 'accounts', key: 'id' }, onDelete: 'CASCADE' },
        day:         { type: DataTypes.STRING(10), allowNull: false, primaryKey: true },
        link:        { type: DataTypes.STRING(255), allowNull: false, primaryKey: true },
        title:       { type: DataTypes.STRING(255), allowNull: true },
        joins:       { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        requested:   { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        revoked:     { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        created_at:  { type: DataTypes.DATE, allowNull: true },
        captured_at: { type: DataTypes.DATE, allowNull: false },
      }, transaction);
    },
  },
  {
    name: '20261213_draft_revisions',
    async up({ queryInterface, transaction }) {
      // Every text a draft had: the agent's, each edit of the author, the published one.
      await createTableIfMissing(queryInterface, 'draft_revisions', {
        id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
        draft_id:   { type: DataTypes.INTEGER, allowNull: false, references: { model: 'drafts', key: 'id' }, onDelete: 'CASCADE' },
        text:       { type: DataTypes.TEXT, allowNull: false },
        author:     { type: DataTypes.STRING(16), allowNull: false },
        kind:       { type: DataTypes.STRING(16), allowNull: false },
        created_at: { type: DataTypes.DATE, allowNull: false },
      }, transaction);
      await addIndexIfMissing(queryInterface, 'draft_revisions', 'draft_revisions_draft_id', ['draft_id'], transaction);
      // Why the author rejected a draft: an anti-example of the persona's voice.
      await addColumnIfMissing(queryInterface, 'drafts', 'discard_reason', { type: DataTypes.TEXT, allowNull: true }, transaction);
      // Drafts written before revisions existed keep their current text, author unknown.
      await queryInterface.sequelize.query(`
        INSERT INTO draft_revisions (draft_id, text, author, kind, created_at)
        SELECT d.id, d.text, 'unknown', 'imported', d.updated_at FROM drafts d
        WHERE NOT EXISTS (SELECT 1 FROM draft_revisions r WHERE r.draft_id = d.id)`, { transaction });
    },
  },
  {
    name: '20261214_channel_stats_following',
    async up({ queryInterface, transaction }) {
      // X profiles share the daily audience snapshot: followers go to
      // `subscribers`, the accounts the profile follows to `following`.
      await addColumnIfMissing(queryInterface, 'channel_stats', 'following', { type: DataTypes.INTEGER, allowNull: true }, transaction);
    },
  },
  {
    name: '20261214_draft_reviews',
    async up({ queryInterface, transaction }) {
      // The author's review of a draft: discard (with the reason), ask for
      // changes (what to fix) or approve (possibly after an edit). `text` is
      // the draft text the review was about.
      await createTableIfMissing(queryInterface, 'draft_reviews', {
        id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
        draft_id:   { type: DataTypes.INTEGER, allowNull: false, references: { model: 'drafts', key: 'id' }, onDelete: 'CASCADE' },
        action:     { type: DataTypes.STRING(16), allowNull: false },
        note:       { type: DataTypes.TEXT, allowNull: true },
        text:       { type: DataTypes.TEXT, allowNull: false },
        created_at: { type: DataTypes.DATE, allowNull: false },
      }, transaction);
      await addIndexIfMissing(queryInterface, 'draft_reviews', 'draft_reviews_draft_id', ['draft_id'], transaction);
    },
  },
  {
    name: '20261214_draft_media',
    async up({ queryInterface, transaction }) {
      // The media plan of a draft: an ordered JSON list of images, screenshots
      // and carousel slides, each with what it shows and whether it is ready.
      await addColumnIfMissing(queryInterface, 'drafts', 'media', { type: DataTypes.TEXT, allowNull: true }, transaction);
    },
  },
  {
    name: '20261214_profile_metrics',
    async up({ queryInterface, transaction }) {
      // Profile numbers entered by hand from the platform's dashboard
      // (LinkedIn search appearances, profile viewers…), one row per account
      // and day. Every number is optional: a day may hold only some of them.
      await createTableIfMissing(queryInterface, 'profile_metrics', {
        account_id:         { type: DataTypes.INTEGER, allowNull: false, primaryKey: true, references: { model: 'accounts', key: 'id' }, onDelete: 'CASCADE' },
        day:                { type: DataTypes.STRING(10), allowNull: false, primaryKey: true },
        search_appearances: { type: DataTypes.INTEGER, allowNull: true },
        profile_views:      { type: DataTypes.INTEGER, allowNull: true },
        post_impressions:   { type: DataTypes.INTEGER, allowNull: true },
        followers:          { type: DataTypes.INTEGER, allowNull: true },
        connections:        { type: DataTypes.INTEGER, allowNull: true },
        note:               { type: DataTypes.TEXT, allowNull: true },
        recorded_at:        { type: DataTypes.DATE, allowNull: false },
      }, transaction);
    },
  },
  {
    name: '20261214_post_analytics',
    async up({ queryInterface, transaction }) {
      // Post analytics entered by hand (LinkedIn → Post analytics). Every
      // entry is a new snapshot of a published draft with the time it was
      // read; nothing is overwritten, so growth over time stays visible.
      const count = { type: DataTypes.INTEGER, allowNull: true };
      await createTableIfMissing(queryInterface, 'post_metric_snapshots', {
        id:                  { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
        draft_id:            { type: DataTypes.INTEGER, allowNull: false, references: { model: 'drafts', key: 'id' }, onDelete: 'CASCADE' },
        captured_at:         { type: DataTypes.DATE, allowNull: false },
        impressions:         count,
        members_reached:     count,
        out_of_network_pct:  { type: DataTypes.FLOAT, allowNull: true },
        reactions:           count,
        comments:            count,
        reposts:             count,
        saves:               count,
        sends:               count,
        profile_viewers:     count,
        followers_gained:    count,
        document_page_views: count,
        note:                { type: DataTypes.TEXT, allowNull: true },
        created_at:          { type: DataTypes.DATE, allowNull: false },
      }, transaction);
      await addIndexIfMissing(queryInterface, 'post_metric_snapshots', 'post_metric_snapshots_draft', ['draft_id', 'captured_at'], transaction);
      // "Top demographics": free pairs dimension → value → percent, per snapshot.
      await createTableIfMissing(queryInterface, 'post_metric_demographics', {
        snapshot_id: { type: DataTypes.INTEGER, allowNull: false, primaryKey: true, references: { model: 'post_metric_snapshots', key: 'id' }, onDelete: 'CASCADE' },
        position:    { type: DataTypes.INTEGER, allowNull: false, primaryKey: true },
        dimension:   { type: DataTypes.STRING(80), allowNull: false },
        value:       { type: DataTypes.STRING(200), allowNull: false },
        percent:     { type: DataTypes.FLOAT, allowNull: true },
      }, transaction);
      // What the post was and what it tested, so posts can be compared by one variable.
      await addColumnIfMissing(queryInterface, 'drafts', 'post_format', { type: DataTypes.STRING(16), allowNull: true }, transaction);
      await addColumnIfMissing(queryInterface, 'drafts', 'test_variable', { type: DataTypes.STRING(80), allowNull: true }, transaction);
      await addColumnIfMissing(queryInterface, 'drafts', 'test_value', { type: DataTypes.STRING(200), allowNull: true }, transaction);
    },
  },
  {
    name: '20261215_draft_document_file',
    async up({ queryInterface, transaction }) {
      // The finished document of a draft (the PDF of a LinkedIn carousel), a
      // path or URL; EAVexa fills it when it renders the draft's slides.
      await addColumnIfMissing(queryInterface, 'drafts', 'document_file', { type: DataTypes.TEXT, allowNull: true }, transaction);
    },
  },
  {
    name: '20261215_x_reply_routine',
    async up({ queryInterface, transaction }) {
      // Who an X reply answers (screen name): a reply under someone else's
      // post vs. a reply in the author's own thread. NULL = not known (DOM-only
      // posts and everything collected before this migration).
      await addColumnIfMissing(queryInterface, 'posts', 'reply_to', { type: DataTypes.STRING(64), allowNull: true }, transaction);
      // What each X collection actually read: the Posts + Replies timeline, or
      // only Posts (the replies tab did not open), and which stretch of time
      // it saw without gaps (covered_from … read_at). A day outside every
      // replies read is «unknown», not «no replies».
      await createTableIfMissing(queryInterface, 'timeline_reads', {
        id:           { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
        account_id:   { type: DataTypes.INTEGER, allowNull: false, references: { model: 'accounts', key: 'id' }, onDelete: 'CASCADE' },
        platform:     { type: DataTypes.STRING(32), allowNull: false },
        timeline:     { type: DataTypes.STRING(16), allowNull: false },
        items:        { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        oldest_at:    { type: DataTypes.DATE, allowNull: true },
        newest_at:    { type: DataTypes.DATE, allowNull: true },
        covered_from: { type: DataTypes.DATE, allowNull: true },
        read_at:      { type: DataTypes.DATE, allowNull: false },
      }, transaction);
      await addIndexIfMissing(queryInterface, 'timeline_reads', 'timeline_reads_account_read', ['account_id', 'read_at'], transaction);
    },
  },
  {
    name: '20261216_draft_versions',
    async up({ queryInterface, transaction }) {
      // One idea, one draft per platform/account: a version points at the
      // draft it was made from (parent_id) and at the idea's first draft
      // (idea_id). The first draft of an idea has both NULL.
      await addColumnIfMissing(queryInterface, 'drafts', 'parent_id', { type: DataTypes.INTEGER, allowNull: true }, transaction);
      await addColumnIfMissing(queryInterface, 'drafts', 'idea_id', { type: DataTypes.INTEGER, allowNull: true }, transaction);
      await addIndexIfMissing(queryInterface, 'drafts', 'drafts_idea', ['idea_id'], transaction);
    },
  },
  {
    name: '20261217_profile_metric_values',
    async up({ queryInterface, transaction }) {
      // Profile numbers entered by hand for any platform: one row per account,
      // day and metric; which metrics a platform has is in the platform
      // catalog. LinkedIn's entries are copied over from profile_metrics,
      // which stays as it was.
      await createTableIfMissing(queryInterface, 'profile_metric_values', {
        account_id:  { type: DataTypes.INTEGER, allowNull: false, primaryKey: true, references: { model: 'accounts', key: 'id' }, onDelete: 'CASCADE' },
        day:         { type: DataTypes.STRING(10), allowNull: false, primaryKey: true },
        metric:      { type: DataTypes.STRING(48), allowNull: false, primaryKey: true },
        value:       { type: DataTypes.INTEGER, allowNull: false },
        note:        { type: DataTypes.TEXT, allowNull: true },
        recorded_at: { type: DataTypes.DATE, allowNull: false },
      }, transaction);
      await addIndexIfMissing(queryInterface, 'profile_metric_values', 'profile_metric_values_metric', ['account_id', 'metric', 'day'], transaction);
      for (const metric of ['search_appearances', 'profile_views', 'post_impressions', 'followers', 'connections']) {
        await queryInterface.sequelize.query(`
          INSERT OR IGNORE INTO profile_metric_values (account_id, day, metric, value, note, recorded_at)
          SELECT account_id, day, '${metric}', ${metric}, note, recorded_at FROM profile_metrics WHERE ${metric} IS NOT NULL`, { transaction });
      }
    },
  },
  {
    name: '20261218_resource_registry',
    async up({ queryInterface, transaction }) {
      // The registry of everything the author has: accounts, channels, bots,
      // apps, servers, sites… on any platform (collected or not), and the
      // characters (bots and channels with a personality) they belong to.
      // Platform and kind are free slugs, so new ones need no code change.
      // Avatars are a URL or a file in the media folder, never in the repo.
      const text = { type: DataTypes.TEXT, allowNull: true };
      const stamps = {
        is_archived: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        created_at:  { type: DataTypes.DATE, allowNull: false },
        updated_at:  { type: DataTypes.DATE, allowNull: false },
      };
      await createTableIfMissing(queryInterface, 'characters', {
        id:          primaryKey(),
        name:        { type: DataTypes.STRING(120), allowNull: false },
        role:        { type: DataTypes.STRING(200), allowNull: true },
        description: text,
        avatar:      text,
        status:      { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'active' },
        ...stamps,
      }, transaction);
      await createTableIfMissing(queryInterface, 'resources', {
        id:          primaryKey(),
        platform:    { type: DataTypes.STRING(32), allowNull: false },
        kind:        { type: DataTypes.STRING(32), allowNull: false },
        name:        { type: DataTypes.STRING(200), allowNull: false },
        handle:      { type: DataTypes.STRING(200), allowNull: true },
        url:         text,
        avatar:      text,
        status:      { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'active' },
        purpose:     { type: DataTypes.STRING(300), allowNull: true },
        note:        text,
        // "platform/username" of the accounts.json entry EANyra collects, if any.
        account_key: { type: DataTypes.STRING(200), allowNull: true, unique: true },
        ...stamps,
      }, transaction);
      await addIndexIfMissing(queryInterface, 'resources', 'resources_platform', ['platform', 'kind'], transaction);
      // Many to many, no rules: a resource or character belongs to any number
      // of personas (slug), characters (id) and projects (slug).
      await createTableIfMissing(queryInterface, 'registry_links', {
        subject_type: { type: DataTypes.STRING(16), allowNull: false, primaryKey: true },
        subject_id:   { type: DataTypes.INTEGER, allowNull: false, primaryKey: true },
        owner_type:   { type: DataTypes.STRING(16), allowNull: false, primaryKey: true },
        owner_id:     { type: DataTypes.STRING(80), allowNull: false, primaryKey: true },
      }, transaction);
      await addIndexIfMissing(queryInterface, 'registry_links', 'registry_links_owner', ['owner_type', 'owner_id'], transaction);
    },
  },
];

/** How many pre-migration snapshots of the database are kept. */
const KEEP_SNAPSHOTS = 3;

export class SchemaMigrator {
  /** @param {import('sequelize').Sequelize} sequelize */
  constructor(sequelize) {
    this.sequelize = sequelize;
    this.queryInterface = sequelize.getQueryInterface();
  }

  async migrate() {
    await this.#ensureMigrationTable();
    const applied = await this.#appliedMigrationNames();
    const completed = [];
    const pending = migrations.filter(migration => !applied.has(migration.name));
    // A database that already holds data gets a snapshot before it changes.
    if (pending.length && applied.size) await this.#snapshot(pending[0].name);

    for (const migration of migrations) {
      if (applied.has(migration.name)) continue;

      if (migration.standalone) {
        await migration.standalone(this.sequelize, migration.name);
        completed.push(migration.name);
        continue;
      }

      await this.sequelize.transaction(async transaction => {
        await migration.up({
          sequelize: this.sequelize,
          queryInterface: this.queryInterface,
          transaction,
        });
        await this.queryInterface.bulkInsert(
          MIGRATION_TABLE,
          [{ name: migration.name, applied_at: new Date().toISOString() }],
          { transaction },
        );
      });
      completed.push(migration.name);
    }
    return completed;
  }

  /**
   * A consistent copy of a file database (VACUUM INTO) in <db folder>/pre-migration/,
   * named after the first pending migration; the last few are kept.
   */
  async #snapshot(firstPending) {
    const storage = this.sequelize.options?.storage;
    if (this.sequelize.getDialect() !== 'sqlite' || !storage || storage === ':memory:') return;
    const dir = path.join(path.dirname(path.resolve(storage)), 'pre-migration');
    await fs.mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(dir, `${path.parse(storage).name}-${stamp}-before-${firstPending}.sqlite`);
    await this.sequelize.query(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    const snapshots = (await fs.readdir(dir)).filter(name => name.endsWith('.sqlite')).sort();
    for (const old of snapshots.slice(0, -KEEP_SNAPSHOTS)) await fs.rm(path.join(dir, old), { force: true });
  }

  async #ensureMigrationTable() {
    const tables = await this.queryInterface.showAllTables();
    if (tables.includes(MIGRATION_TABLE)) return;

    await this.queryInterface.createTable(MIGRATION_TABLE, {
      name: {
        type:       DataTypes.STRING(255),
        allowNull:  false,
        primaryKey: true,
      },
      applied_at: {
        type:      DataTypes.DATE,
        allowNull: false,
      },
    });
  }

  async #appliedMigrationNames() {
    const rows = await this.sequelize.query(
      `SELECT name FROM ${MIGRATION_TABLE}`,
      { type: QueryTypes.SELECT },
    );
    return new Set(rows.map(row => row.name));
  }
}

async function addColumnIfMissing(queryInterface, table, column, definition, transaction) {
  const tables = await queryInterface.showAllTables({ transaction });
  if (!tables.includes(table)) return;

  const columns = await queryInterface.describeTable(table, { transaction });
  if (!columns[column]) {
    await queryInterface.addColumn(table, column, definition, { transaction });
  }
}

async function addIndexIfMissing(queryInterface, table, name, fields, transaction, unique = false) {
  const tables = await queryInterface.showAllTables({ transaction });
  if (!tables.includes(table)) return;

  const columns = await queryInterface.describeTable(table, { transaction });
  if (fields.some(field => !columns[field])) return;

  const indexes = await queryInterface.showIndex(table, { transaction });
  if (!indexes.some(index => index.name === name)) {
    await queryInterface.addIndex(table, fields, { name, unique, transaction });
  }
}

async function createInitialSchema(queryInterface, transaction) {
  await createTableIfMissing(queryInterface, 'accounts', {
    id:              primaryKey(),
    username:        { type: DataTypes.STRING(128), allowNull: false, unique: true },
    display_name:    { type: DataTypes.STRING(256), allowNull: true },
    platform:        { type: DataTypes.STRING(32), allowNull: false, defaultValue: 'twitter' },
    is_active:       { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    is_archived:     { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    last_scraped_at: { type: DataTypes.DATE, allowNull: true },
    ...timestamps(),
  }, transaction);

  await createTableIfMissing(queryInterface, 'posts', {
    id:               primaryKey(),
    platform:         { type: DataTypes.STRING(32), allowNull: false },
    platform_id:      { type: DataTypes.STRING(128), allowNull: false },
    account_id:       accountReference(false, 'CASCADE'),
    text:             { type: DataTypes.TEXT, allowNull: false, defaultValue: '' },
    lang:             { type: DataTypes.STRING(8), allowNull: true },
    posted_at:        { type: DataTypes.DATE, allowNull: true },
    media_urls:       { type: DataTypes.TEXT, allowNull: true },
    shared_url:       { type: DataTypes.STRING(512), allowNull: true },
    raw_url:          { type: DataTypes.STRING(512), allowNull: true },
    likes:            { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    reposts:          { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    replies:          { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    views:            { type: DataTypes.INTEGER, allowNull: true },
    is_repost:        { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    is_reply:         { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    visibility:       { type: DataTypes.STRING(64), allowNull: true },
    used_for_content: { type: DataTypes.DATE, allowNull: true, defaultValue: null },
    exported_at:      { type: DataTypes.DATE, allowNull: true, defaultValue: null },
    scraped_at:       { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
    ...timestamps(),
  }, transaction);

  await createTableIfMissing(queryInterface, 'signals', {
    id:               primaryKey(),
    source:           { type: DataTypes.STRING(32), allowNull: false },
    source_id:        { type: DataTypes.STRING(256), allowNull: false },
    signal_type:      { type: DataTypes.STRING(64), allowNull: false },
    account_id:       accountReference(true, 'SET NULL'),
    title:            { type: DataTypes.STRING(512), allowNull: false },
    body:             { type: DataTypes.TEXT, allowNull: true },
    url:              { type: DataTypes.STRING(512), allowNull: true },
    occurred_at:      { type: DataTypes.DATE, allowNull: true },
    metadata:         { type: DataTypes.TEXT, allowNull: true },
    used_for_content: { type: DataTypes.DATE, allowNull: true, defaultValue: null },
    exported_at:      { type: DataTypes.DATE, allowNull: true, defaultValue: null },
    scraped_at:       { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
    ...timestamps(),
  }, transaction);

  await createTableIfMissing(queryInterface, 'scraper_runs', {
    id:                 primaryKey(),
    started_at:         { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
    finished_at:        { type: DataTypes.DATE, allowNull: true },
    status:             { type: DataTypes.ENUM('running', 'success', 'partial', 'failed'), allowNull: false, defaultValue: 'running' },
    accounts_processed: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    posts_saved:        { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    error_message:      { type: DataTypes.TEXT, allowNull: true },
    ...timestamps(),
  }, transaction);

  await createTableIfMissing(queryInterface, 'user_context', {
    id:        primaryKey(),
    key:       { type: DataTypes.STRING(128), allowNull: false, unique: true },
    value:     { type: DataTypes.TEXT, allowNull: false },
    synced_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  }, transaction);

  await createTableIfMissing(queryInterface, 'projects', {
    id:             primaryKey(),
    slug:           { type: DataTypes.STRING(64), allowNull: false, unique: true },
    name:           { type: DataTypes.STRING(256), allowNull: false },
    status:         { type: DataTypes.ENUM('active', 'paused', 'archived'), allowNull: false, defaultValue: 'active' },
    description:    { type: DataTypes.TEXT, allowNull: true },
    tech_stack:     { type: DataTypes.TEXT, allowNull: true },
    links:          { type: DataTypes.TEXT, allowNull: true },
    content_angles: { type: DataTypes.TEXT, allowNull: true },
    posting_rules:  { type: DataTypes.TEXT, allowNull: true },
    synced_at:      { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  }, transaction);

  const indexes = [
    ['accounts', 'accounts_platform', ['platform']],
    ['accounts', 'accounts_is_active', ['is_active']],
    ['accounts', 'accounts_is_archived', ['is_archived']],
    ['posts', 'posts_platform_platform_id', ['platform', 'platform_id'], true],
    ['posts', 'posts_account_id', ['account_id']],
    ['posts', 'posts_platform', ['platform']],
    ['posts', 'posts_posted_at', ['posted_at']],
    ['posts', 'posts_used_for_content', ['used_for_content']],
    ['posts', 'posts_exported_at', ['exported_at']],
    ['signals', 'signals_source_source_id', ['source', 'source_id'], true],
    ['signals', 'signals_account_id', ['account_id']],
    ['signals', 'signals_source', ['source']],
    ['signals', 'signals_signal_type', ['signal_type']],
    ['signals', 'signals_occurred_at', ['occurred_at']],
    ['signals', 'signals_used_for_content', ['used_for_content']],
    ['signals', 'signals_exported_at', ['exported_at']],
    ['signals', 'signals_source_signal_type_account_id', ['source', 'signal_type', 'account_id']],
    ['user_context', 'user_context_key', ['key']],
    ['projects', 'projects_slug', ['slug']],
    ['projects', 'projects_status', ['status']],
  ];

  for (const [table, name, fields, unique = false] of indexes) {
    await addIndexIfMissing(queryInterface, table, name, fields, transaction, unique);
  }
}

async function createTableIfMissing(queryInterface, table, columns, transaction) {
  const tables = await queryInterface.showAllTables({ transaction });
  if (!tables.includes(table)) {
    await queryInterface.createTable(table, columns, { transaction });
  }
}

function primaryKey() {
  return {
    type:          DataTypes.INTEGER,
    primaryKey:    true,
    autoIncrement: true,
  };
}

function accountReference(allowNull, onDelete) {
  return {
    type: DataTypes.INTEGER,
    allowNull,
    references: { model: 'accounts', key: 'id' },
    onDelete,
  };
}

function timestamps() {
  return {
    created_at: { type: DataTypes.DATE, allowNull: false },
    updated_at: { type: DataTypes.DATE, allowNull: false },
  };
}
