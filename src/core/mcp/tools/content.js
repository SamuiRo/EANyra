import fs from 'node:fs/promises';

import { PATHS, EAVEXA } from '../../../config/app.config.js';
import { validateAccounts } from '../../../config/accountConfig.js';
import { PLATFORM_CATALOG, MANUAL_METRICS_PLATFORMS, PROFILE_METRIC_PLATFORMS } from '../../../platforms/catalog.js';
import * as mcpDb from '../db.js';
import { loadPersonas } from '../personas.js';
import { loadGlobalContext } from '../context.js';
import { ContentService, DRAFT_STATUSES, MEDIA_KINDS, MEDIA_STATUSES } from '../../services/ContentService.js';
import { mcpExecutor } from '../../services/sql.js';
import { CarouselService } from '../../services/CarouselService.js';
import { EAVexaClient } from '../../media/EAVexaClient.js';
import { PROFILE_METRICS, PROFILE_METRIC_KEYS } from '../../teapot/repositories/ProfileMetricsRepository.js';
import {
  POST_ANALYTICS_COUNTS, POST_ANALYTICS_COUNT_KEYS, OUT_OF_NETWORK, POST_FORMATS, MAX_DEMOGRAPHICS,
} from '../../teapot/repositories/PostAnalyticsRepository.js';

/**
 * src/core/mcp/tools/content.js
 *
 * The writing loop for the agent and the web UI:
 *   content_plan_get   — what is due per persona/account vs. posting_frequency
 *   signal_add         — save an idea, article or note as material
 *   draft_create / drafts_list / draft_get / draft_update
 *   draft_prepare_telegram — turn a Telegram draft into a publishable request
 *   draft_mark_published   — record a post the author published (X, LinkedIn)
 *   draft_make_carousel    — render the draft's slides with EAVexa, attach PDF + previews
 */

/** The media plan of a draft, shared by draft_create and draft_update. */
const DOCUMENT_FILE = {
  type: 'string', maxLength: 1000,
  description: 'The finished document of the draft, e.g. the LinkedIn carousel PDF: an http(s) URL or a file path. Empty string clears it.',
};
const MEDIA_PLAN = {
  type: 'array',
  description: 'Media plan, in order (first = first image or carousel slide). Replaces the whole list; [] clears it.',
  items: {
    type: 'object', required: ['description'],
    properties: {
      kind: { type: 'string', enum: MEDIA_KINDS, description: 'image, screenshot, slide (a page of a PDF carousel) or video. Default image.' },
      description: { type: 'string', minLength: 1, maxLength: 2000, description: 'What it shows (and the text on a slide).' },
      status: { type: 'string', enum: MEDIA_STATUSES, description: 'todo (still to make, default) or ready.' },
      file: { type: 'string', maxLength: 1000, description: 'File path or URL once it exists.' },
    },
  },
};

const PUBLISHING_PLATFORMS = Object.values(PLATFORM_CATALOG).filter(p => p.output === 'posts').map(p => p.id);

export function createContentService() {
  return new ContentService(mcpExecutor(mcpDb), {
    loadAccounts: async () => validateAccounts(JSON.parse(await fs.readFile(PATHS.accountsConfig, 'utf8'))),
    loadPersonas,
    loadGlobalContext,
  });
}

/** EAVexa renders into EANyra's media folder, so the card can show the files. */
export function createCarouselService(content) {
  return new CarouselService({
    content,
    eavexa: new EAVexaClient({ url: EAVEXA.url, apiKey: EAVEXA.apiKey, timeoutMs: EAVEXA.timeoutMs }),
    outDir: PATHS.mediaDir,
    template: EAVEXA.template,
    format: EAVEXA.format,
  });
}

/**
 * @param {{ publications: import('../TelegramPublishRequests.js').TelegramPublishRequests,
 *           content?: ContentService, carousel?: CarouselService }} deps
 */
export function buildContentTools({ publications, content = createContentService(), carousel = createCarouselService(content) }) {
  const id = { type: 'integer', minimum: 1, description: 'Draft id from draft_create or drafts_list.' };
  return [
    {
      name: 'content_plan_get',
      description:
        'What to write next. For every persona and publishing account: the target cadence from ' +
        'platforms.<platform>.posting_frequency, days since the last own post (from collected data), ' +
        'posts in the last 7/30 days, status (overdue, due, on_track, no_target), next due date, drafts ' +
        'already waiting and the count of unused signals. Start a writing session here. If an account has ' +
        'data_warning, collect fresh data with scraper_run before trusting its status.',
      inputSchema: { type: 'object', properties: { persona: { type: 'string', minLength: 1, description: 'Limit to one persona.' } } },
      annotations: { readOnlyHint: true, openWorldHint: false },
      handler: ({ persona } = {}, scope) => content.contentPlan({ persona }, scope),
    },
    {
      name: 'content_performance_get',
      description:
        'Learn from results. For drafts published in the window: engagement of the collected post ' +
        '(likes, reposts, replies, views) relative to the same account\'s median post (vs_median), which ' +
        'signal types led to stronger posts, and AI-written vs. author-written drafts. Use it before writing ' +
        'to repeat what worked, and in performance reviews. Published drafts appear here after the next ' +
        'collection of their account. ideas compares one idea published on several platforms (draft versions) ' +
        'by vs_median, so you can see where the same post works better.',
      inputSchema: {
        type: 'object',
        properties: {
          persona: { type: 'string', minLength: 1 },
          platform: { type: 'string', enum: PUBLISHING_PLATFORMS },
          days: { type: 'integer', minimum: 1, maximum: 365, default: 90 },
        },
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      handler: (args, scope) => content.performance(args, scope),
    },
    {
      name: 'signal_add',
      description:
        'Save material for future posts as a signal: an idea, an article/link or a note the author ' +
        'mentions. Optionally bind it to a persona so signals_get with that persona returns it. ' +
        'Use when the author shares an idea or link they want to write about later.',
      inputSchema: {
        type: 'object', required: ['title'],
        properties: {
          kind: { type: 'string', enum: ['idea', 'article', 'note'], default: 'idea' },
          title: { type: 'string', minLength: 1, maxLength: 300 },
          body: { type: 'string', maxLength: 20000, description: 'Details, quotes, the angle to take.' },
          url: { type: 'string', description: 'Source link (http/https).' },
          persona: { type: 'string', minLength: 1 },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      handler: args => content.addSignal(args),
    },
    {
      name: 'draft_create',
      description:
        'Save a written post as a draft for the author to review in the web UI. Always save finished ' +
        'texts here instead of only answering in chat. Give the platform and, when known, the exact ' +
        'account ("platform/username" or username); the persona is always derived from the account, and a ' +
        'persona that does not match the account is refused. Pass ' +
        'signal_ids of the signals the post is based on: they are marked used once it is published. ' +
        'Creating a draft never publishes anything. X and LinkedIn drafts are always published by the ' +
        'author manually; Telegram drafts can be published with draft_prepare_telegram + telegram_post_publish ' +
        'after approval. Write one draft per platform version. Refer to a draft as #<id> when talking to ' +
        'the author: the web UI shows that number on every draft and opens it at #drafts/<id>. Plan the visuals ' +
        'in media (ordered images, screenshots or carousel slides, each with what it shows), not in notes. ' +
        'Version of another draft (the same idea for another platform or account of its persona, e.g. a Threads ' +
        'version of an X post): pass version_of with that draft id and the target platform; the persona comes from ' +
        'that draft, account may be omitted when the persona has one account on the platform, and signal_ids default ' +
        'to that draft\'s. draft_get → version_targets lists where versions can go, with the persona\'s rules for ' +
        'each platform (platforms.<platform>) and the text limit: adapt the text to them, never paste it unchanged. ' +
        'One open version per idea and account.',
      inputSchema: {
        type: 'object', required: ['platform', 'text'],
        properties: {
          version_of: { type: 'integer', minimum: 1, description: 'Draft id this one is a version of (same idea, another platform or account).' },
          platform: { type: 'string', enum: PUBLISHING_PLATFORMS },
          account: { type: 'string', minLength: 1, description: 'Configured target account.' },
          persona: { type: 'string', minLength: 1, description: 'Persona slug when no single account is chosen yet.' },
          text: { type: 'string', minLength: 1, maxLength: 20000, description: 'Exact post text.' },
          signal_ids: { type: 'array', items: { type: 'integer', minimum: 1 }, description: 'Source signals used for this post.' },
          notes: { type: 'string', maxLength: 4000, description: 'Rationale, alternatives or hashtags.' },
          media: MEDIA_PLAN,
          document_file: DOCUMENT_FILE,
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      handler: args => content.createDraft({ ...args, created_by: 'ai' }),
    },
    {
      name: 'drafts_list',
      description: 'List drafts, newest and approved first. Filter by status (draft, needs_changes, approved, published, discarded), persona, platform or account. ' +
        'Check this before writing so you do not duplicate a waiting draft. needs_changes: the author sent the draft back; ' +
        'review_feedback says what to fix: revise it with draft_update first. versions lists the other platform ' +
        'versions of the same idea with their status.',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: DRAFT_STATUSES },
          persona: { type: 'string', minLength: 1 },
          platform: { type: 'string', enum: PUBLISHING_PLATFORMS },
          account: { type: 'string', minLength: 1, description: 'Username without platform prefix.' },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        },
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      handler: (args, scope) => content.listDrafts(args, scope),
    },
    {
      name: 'draft_get',
      description: 'Read one draft with its source signals, Telegram delivery state, discard_reason, revisions ' +
        '(every text it had, oldest first: author "agent" = written through MCP, "author" = edited or published by ' +
        'the author, "unknown" = before revisions were kept) and reviews (the author\'s decisions in the web UI, oldest ' +
        'first: action discard / changes / approve, note, and the text they were about) and the media plan ' +
        '(media: position, kind, description, status todo/ready, file; media_summary) and document_file (the finished ' +
        'document, e.g. the carousel PDF, or null). versions: the other drafts of the same idea (platform, account, ' +
        'status; original = the first draft of the idea, parent = the one this was made from); idea_id groups them. ' +
        'version_targets: the other accounts of the persona a version can go to, with the persona\'s rules for that ' +
        'platform, text_limit and the version already made (or null): make one with draft_create version_of.',
      inputSchema: { type: 'object', required: ['id'], properties: { id } },
      annotations: { readOnlyHint: true, openWorldHint: false },
      handler: ({ id: draftId }) => content.getDraft(draftId),
    },
    {
      name: 'draft_update',
      description: 'Revise a draft\'s text, notes or source signals after feedback, or set status to approved, draft or discarded. ' +
        'Changing the text of a needs_changes draft sends it back to the author as draft. ' +
        'media replaces the whole media plan (to mark one item ready or attach its file, send the full list back). ' +
        'document_file attaches the finished document (the carousel PDF that EAVexa rendered from the slides); an empty string clears it. ' +
        'Every text change is kept as a revision (draft_get). With status "discarded", pass reason when the author said ' +
        'why the draft does not work: context_get returns it as an anti-example of the persona\'s voice. Published drafts cannot change.',
      inputSchema: {
        type: 'object', required: ['id'],
        properties: {
          id,
          text: { type: 'string', minLength: 1, maxLength: 20000 },
          notes: { type: 'string', maxLength: 4000 },
          status: { type: 'string', enum: ['draft', 'approved', 'discarded'] },
          signal_ids: { type: 'array', items: { type: 'integer', minimum: 1 } },
          reason: { type: 'string', maxLength: 2000, description: 'Why the author rejected it (with status "discarded"), in their words.' },
          media: MEDIA_PLAN,
          document_file: DOCUMENT_FILE,
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      handler: ({ id: draftId, ...changes }, scope) => content.updateDraft(draftId, changes, scope),
    },
    {
      name: 'draft_make_carousel',
      description: 'Make the carousel of a draft with EAVexa: every media item of kind "slide" becomes one PDF page ' +
        '(its description is the text on the slide). EAVexa writes the PDF and one PNG preview per slide into EANyra\'s ' +
        'media folder; the slides become ready with their preview as file and the PDF becomes document_file. ' +
        'Running it again replaces them. Fails, changing nothing, when EAVexa is not set up or not running, refuses the ' +
        'key, times out or cannot render, when the slides changed meanwhile, and for published drafts. Can take a minute.',
      inputSchema: {
        type: 'object', required: ['id'],
        properties: {
          id,
          template: { type: 'string', minLength: 1, maxLength: 200, description: 'EAVexa template; default EAVEXA_CAROUSEL_TEMPLATE or EAVexa\'s own default.' },
          format: { type: 'string', minLength: 1, maxLength: 100, description: 'EAVexa format, e.g. post_portrait; default the template\'s.' },
          title: { type: 'string', minLength: 1, maxLength: 200, description: 'PDF title; default draft_<id>.' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: ({ id: draftId, ...options }, scope) => carousel.makeCarousel(draftId, options, scope),
    },
    {
      name: 'draft_mark_published',
      description:
        'Record that the author published this draft themselves (X, LinkedIn, or Telegram outside EANyra) ' +
        'and mark its source signals as used. Call only after the author confirms the post is live; pass ' +
        'its URL when known. Never call it speculatively.',
      inputSchema: {
        type: 'object', required: ['id'],
        properties: { id, url: { type: 'string', description: 'Public URL of the published post.' } },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: ({ id: draftId, url }) => content.markPublished(draftId, { url: url ?? null }),
    },
    {
      name: 'post_metrics_record',
      description:
        'Enter the numbers of a published post on a platform EANyra cannot collect yet (Threads). Give the ' +
        'account, the post URL and the counts the author reads in the app (likes, reposts, replies, views); ' +
        'recording the same URL again updates them. With draft_id the draft is marked published and linked, ' +
        'so content_performance_get and content_plan_get count the post. Only enter numbers the author gave or ' +
        'confirmed; never estimate them. For LinkedIn Post analytics use post_analytics_record.',
      inputSchema: {
        type: 'object', required: ['platform', 'account', 'url'],
        properties: {
          platform: { type: 'string', enum: MANUAL_METRICS_PLATFORMS },
          account: { type: 'string', minLength: 1, description: 'Configured account, e.g. "threads/example_handle".' },
          persona: { type: 'string', minLength: 1, description: 'Optional; must be the account\'s persona.' },
          url: { type: 'string', minLength: 1, description: 'Public URL of the post.' },
          draft_id: { type: 'integer', minimum: 1, description: 'The draft this post was published from.' },
          text: { type: 'string', maxLength: 20000, description: 'Post text when there is no draft.' },
          posted_at: { type: 'string', description: 'When it was published (ISO date); default the draft\'s publish time or now.' },
          likes: { type: 'integer', minimum: 0 },
          reposts: { type: 'integer', minimum: 0 },
          replies: { type: 'integer', minimum: 0 },
          views: { type: 'integer', minimum: 0 },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: args => content.recordPostMetrics(args),
    },
    {
      name: 'post_analytics_record',
      description:
        'Save a snapshot of a published post\'s analytics as the author reads it on the platform (LinkedIn → Post ' +
        'analytics): impressions, members reached, out-of-network share, reactions, comments, reposts, saves, sends, ' +
        'profile viewers and followers from the post, document page views, and the "top demographics" pairs. Every ' +
        'call adds a new snapshot with captured_at (when the numbers were read; default now), so enter the same post ' +
        'again after 12 hours and after 7 days instead of overwriting. Only draft_id is needed: a draft not yet ' +
        'published is marked published (url optional). Optionally set the exact publish time, the post format and ' +
        'what the post tests (test_variable, test_value), so content_performance_get can compare posts by one ' +
        'variable. Only enter numbers the author gave or confirmed; never estimate them.',
      inputSchema: {
        type: 'object', required: ['draft_id'],
        properties: {
          draft_id: id,
          captured_at: { type: 'string', description: 'When the numbers were read, ISO date-time; default now.' },
          ...Object.fromEntries(POST_ANALYTICS_COUNT_KEYS.map(key => [key, { type: 'integer', minimum: 0, description: POST_ANALYTICS_COUNTS[key] }])),
          [OUT_OF_NETWORK]: { type: 'number', minimum: 0, maximum: 100, description: 'Share of impressions from outside the network, percent (85 for 85%).' },
          demographics: {
            type: 'array', maxItems: MAX_DEMOGRAPHICS, description: 'Top demographics as LinkedIn lists them.',
            items: {
              type: 'object', required: ['dimension', 'value'],
              properties: {
                dimension: { type: 'string', minLength: 1, maxLength: 80, description: 'e.g. seniority, company_size, industry, job_title, location, company.' },
                value: { type: 'string', minLength: 1, maxLength: 200, description: 'e.g. Senior, 2-10 employees, IT Services.' },
                percent: { type: 'number', minimum: 0, maximum: 100 },
              },
            },
          },
          url: { type: 'string', description: 'Public URL of the post; optional.' },
          published_at: { type: 'string', description: 'Exact publish time, ISO date-time with offset; replaces the time the draft was marked published.' },
          format: { type: 'string', enum: POST_FORMATS, description: 'What kind of post it is (document = PDF carousel).' },
          test_variable: { type: 'string', maxLength: 80, description: 'What this post tests, e.g. "hashtags", "posting_time", "slide_text_size".' },
          test_value: { type: 'string', maxLength: 200, description: 'This post\'s value of the tested variable, e.g. "none", "Tue 09:00", "large".' },
          note: { type: 'string', maxLength: 2000 },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      handler: args => content.recordPostAnalytics(args),
    },
    {
      name: 'post_analytics_get',
      description:
        'Every hand-entered analytics snapshot of one draft\'s post, oldest first, with age_hours after publishing, ' +
        'engagement rate, demographics, and the change from the first to the last snapshot. Also the publish weekday ' +
        'and hour (author\'s local time), the post format and what it tests.',
      inputSchema: { type: 'object', required: ['draft_id'], properties: { draft_id: id } },
      annotations: { readOnlyHint: true, openWorldHint: false },
      handler: ({ draft_id }) => content.postAnalytics(draft_id),
    },
    {
      name: 'linkedin_profile_metrics_record',
      description:
        'Enter the LinkedIn profile numbers the author reads on their profile dashboard for one day: search ' +
        'appearances (past 7 days), profile viewers (past 7 days: profile_views_7d; past 90 days: profile_views — enter the field ' +
        'that matches the window LinkedIn shows), post impressions (past 7 days), followers, ' +
        'connections. LinkedIn does not give these to EANyra, so they are entered by hand; linkedin_profile_stats ' +
        'returns the history. Entering the same day again changes only the numbers given. Only enter numbers the ' +
        'author gave or confirmed; never estimate them.',
      inputSchema: {
        type: 'object',
        properties: {
          account: { type: 'string', minLength: 1, description: 'Configured LinkedIn account, e.g. "linkedin/example_name"; may be omitted when there is only one.' },
          persona: { type: 'string', minLength: 1, description: 'Optional; must be the account\'s persona. Required for personas that must be named.' },
          day: { type: 'string', description: 'The day the numbers were read, YYYY-MM-DD; default today.' },
          ...Object.fromEntries(PROFILE_METRIC_KEYS.map(key => [key, { type: 'integer', minimum: 0, description: PROFILE_METRICS[key] }])),
          note: { type: 'string', maxLength: 2000, description: 'Optional context, e.g. "after the carousel post".' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: ({ metrics: _metrics, ...args }, scope) => content.recordProfileMetrics({ ...args, platform: 'linkedin' }, scope),
    },
    {
      name: 'profile_metrics_record',
      description:
        'Enter the profile numbers the author reads on a platform\'s own dashboard for one day, for any platform ' +
        'that has them (they are not collected, so they are entered by hand). Per platform: ' +
        PROFILE_METRIC_PLATFORMS.map(platform => `${platform}: ${Object.entries(PLATFORM_CATALOG[platform].profileMetrics)
          .map(([key, definition]) => `${key} (${definition.label})`).join(', ')}`).join('; ') + '. ' +
        'profile_metrics_get returns the history. Entering the same day again changes only the numbers given. Only ' +
        'enter numbers the author gave or confirmed; never estimate them.',
      inputSchema: {
        type: 'object', required: ['metrics'],
        properties: {
          platform: { type: 'string', enum: PROFILE_METRIC_PLATFORMS, description: 'May be omitted when account has the "platform/" prefix, or persona has one such account.' },
          account: { type: 'string', minLength: 1, description: 'Configured account, e.g. "threads/example.handle"; may be omitted when there is only one.' },
          persona: { type: 'string', minLength: 1, description: 'Optional; must be the account\'s persona. Required for personas that must be named.' },
          day: { type: 'string', description: 'The day the numbers were read, YYYY-MM-DD; default today.' },
          metrics: {
            type: 'object', description: 'The numbers by metric key of that platform, e.g. {"followers": 52, "views_7d": 1800}.',
            additionalProperties: { type: 'integer', minimum: 0 },
          },
          note: { type: 'string', maxLength: 2000, description: 'Optional context, e.g. "after the viral post".' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: (args, scope) => content.recordProfileMetrics(args, scope),
    },
    {
      name: 'draft_prepare_telegram',
      description:
        'Prepare a Telegram draft for publishing without sending it: stores the exact text in the durable ' +
        'Telegram outbox and returns request_id and content_hash. Then, only with the author\'s approval of ' +
        'this exact text and channel, call telegram_post_publish with them. The draft becomes published ' +
        'automatically once Telegram confirms the post. Calling it again for unchanged text is safe.',
      inputSchema: {
        type: 'object', required: ['id'],
        properties: { id, disable_preview: { type: 'boolean', default: true } },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async handler({ id: draftId, disable_preview = true }) {
        const { draft, request_id } = await content.telegramRequestFor(draftId);
        const prepared = await publications.execute('prepare', {
          request_id, account: draft.account, text: draft.text, disable_preview,
        });
        return {
          draft_id: draft.id,
          ...prepared,
          next_action: 'Show the channel and text to the author. Publish only after approval: telegram_post_publish with this request_id and content_hash.',
        };
      },
    },
  ];
}
