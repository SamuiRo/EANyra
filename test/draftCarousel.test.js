import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Sequelize } from 'sequelize';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { registerModels } from '../src/core/teapot/models/index.js';
import { SchemaMigrator } from '../src/core/teapot/SchemaMigrator.js';
import { UserContextRepository } from '../src/core/teapot/repositories/UserContextRepository.js';
import { EAVexaClient, CarouselError } from '../src/core/media/EAVexaClient.js';
import { createWebServer } from '../src/web/server.js';
import { WebAuth, tokenVerifier } from '../src/web/auth.js';

const serverPath = fileURLToPath(new URL('../src/core/mcp/start.js', import.meta.url));
const KEY = 'example-eavexa-key-0123456789';

/**
 * A stand-in for `eavexa serve`: records every request and answers with
 * whatever the test's `reply(request)` returns ({ status, body, delay, hold }).
 */
async function mockEAVexa(t, reply) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const request = { method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null };
    requests.push(request);
    const answer = await reply(request);
    if (answer.hold) await answer.hold;
    if (answer.delay) await new Promise(resolve => setTimeout(resolve, answer.delay));
    if (answer.redirect) {
      res.writeHead(307, { Location: answer.redirect });
      res.end();
      return;
    }
    res.writeHead(answer.status ?? 200, { 'Content-Type': 'application/json' });
    res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body ?? {}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

/** What EAVexa 2.4.0 answers: slides ready with their preview in out_dir, the PDF as document_file. */
async function renderLikeEAVexa(request, { write = true } = {}) {
  const { draft, out_dir: outDir } = request.body;
  const name = `draft_${draft.id}`;
  let page = 0;
  const media = draft.media.map(item => {
    if (item.kind !== 'slide') return item;
    page += 1;
    return { ...item, status: 'ready', file: path.join(outDir, `${name}-${String(page).padStart(2, '0')}.png`) };
  });
  const pdf = path.join(outDir, `${name}.pdf`);
  if (write) {
    await fs.mkdir(outDir, { recursive: true });
    await fs.writeFile(pdf, '%PDF-1.4 example\n');
    for (const item of media) if (item.kind === 'slide') await fs.writeFile(item.file, 'example png');
  }
  return { status: 200, body: { ok: true, draft_id: draft.id, document_file: pdf, media, result: { type: 'pdf', pages: page } } };
}

const SAMPLE = { draft: { id: 7, media: [{ position: 1, kind: 'slide', description: 'Cover', status: 'todo', file: null }] }, out_dir: os.tmpdir() };

const rejects = async (promise, code) => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof CarouselError, `expected a CarouselError, got ${error}`);
    assert.equal(error.code, code, error.message);
    return error;
  }
  assert.fail(`expected ${code}`);
};

test('EAVexa client: sends the draft with X-API-Key and returns the carousel', async t => {
  const eavexa = await mockEAVexa(t, request => renderLikeEAVexa(request, { write: false }));
  const client = new EAVexaClient({ url: `${eavexa.url}/`, apiKey: KEY });
  assert.equal(client.configured, true);
  const answer = await client.renderDraftCarousel(SAMPLE);
  assert.equal(answer.draft_id, 7);
  assert.equal(eavexa.requests[0].method, 'POST');
  assert.equal(eavexa.requests[0].url, '/v1/drafts/carousel');
  assert.equal(eavexa.requests[0].headers['x-api-key'], KEY);
  assert.deepEqual(eavexa.requests[0].body, SAMPLE);

  // No key configured (open eavexa serve) = no header at all.
  await new EAVexaClient({ url: eavexa.url }).renderDraftCarousel(SAMPLE);
  assert.equal(eavexa.requests[1].headers['x-api-key'], undefined);
});

test('EAVexa client: each failure is a clear error that never shows the address or the key', async t => {
  let mode = 'ok';
  const eavexa = await mockEAVexa(t, async request => {
    if (mode === '401') return { status: 401, body: { ok: false, error: { code: 'UNAUTHORIZED', message: 'Missing or invalid X-API-Key' } } };
    if (mode === 'render') return { status: 422, body: { ok: false, error: { code: 'MISSING_REQUIRED_VAR', message: 'slides[2]: Template "example-carousel" requires var "TITLE"' } } };
    if (mode === 'old') return { status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: 'No route' } } };
    if (mode === 'html') return { status: 200, body: '<html>not eavexa</html>' };
    if (mode === 'empty') return { status: 200, body: { ok: true, draft_id: 7 } };
    if (mode === 'slow') return { delay: 1500, ...(await renderLikeEAVexa(request, { write: false })) };
    if (mode === 'redirect') return { redirect: 'http://127.0.0.1:9/steal' };
    return renderLikeEAVexa(request, { write: false });
  });
  const client = new EAVexaClient({ url: eavexa.url, apiKey: KEY, timeoutMs: 300 });
  const port = new URL(eavexa.url).port;
  const clean = error => {
    assert.ok(!error.message.includes(KEY), 'the key is not in the message');
    assert.ok(!error.message.includes(port), 'the address is not in the message');
    return error;
  };

  const notSet = clean(await rejects(new EAVexaClient({}).renderDraftCarousel(SAMPLE), 'not_configured'));
  assert.match(notSet.message, /EAVEXA_URL/);
  assert.equal(notSet.status, 503);
  for (const url of ['ftp://127.0.0.1:8123', 'not a url', `http://user:${KEY}@127.0.0.1:8123`]) {
    const client2 = new EAVexaClient({ url, apiKey: KEY });
    assert.equal(client2.configured, false, url);
    clean(await rejects(client2.renderDraftCarousel(SAMPLE), 'not_configured'));
  }

  mode = '401';
  const unauthorized = clean(await rejects(client.renderDraftCarousel(SAMPLE), 'unauthorized'));
  assert.match(unauthorized.message, /EAVEXA_API_KEY/);
  assert.equal(unauthorized.status, 502, 'never 401: the web UI reads 401 as a lost session');

  mode = 'render';
  const failed = clean(await rejects(client.renderDraftCarousel(SAMPLE), 'render_failed'));
  assert.match(failed.message, /slides\[2\].*TITLE.*MISSING_REQUIRED_VAR/);

  mode = 'old';
  assert.match((await rejects(client.renderDraftCarousel(SAMPLE), 'render_failed')).message, /2\.4\.0/);
  mode = 'html';
  clean(await rejects(client.renderDraftCarousel(SAMPLE), 'bad_response'));
  mode = 'empty';
  clean(await rejects(client.renderDraftCarousel(SAMPLE), 'bad_response'));

  mode = 'slow';
  const slow = clean(await rejects(client.renderDraftCarousel(SAMPLE), 'timeout'));
  assert.equal(slow.status, 504);

  // The key is never sent on to a redirect target.
  mode = 'redirect';
  clean(await rejects(client.renderDraftCarousel(SAMPLE), 'unreachable'));

  // Nothing listening on the address.
  const closed = http.createServer();
  await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
  const closedPort = closed.address().port;
  await new Promise(resolve => closed.close(resolve));
  const down = await rejects(new EAVexaClient({ url: `http://127.0.0.1:${closedPort}`, apiKey: KEY }).renderDraftCarousel(SAMPLE), 'unreachable');
  assert.match(down.message, /eavexa serve/);
  assert.ok(!down.message.includes(String(closedPort)) && !down.message.includes(KEY));
});

test('web UI: a carousel failure answers with its code and never with 401', async t => {
  const tools = [{
    name: 'draft_make_carousel', description: 'x',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'integer', minimum: 1 } } },
    handler: async () => { throw new CarouselError('unauthorized', 'EAVexa refused the API key (HTTP 401).'); },
  }];
  const server = createWebServer({ port: 0, auth: new WebAuth({ verifyPassword: tokenVerifier('example-token') }), mode: 'token', tools, info: { carousel: true } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'Content-Type': 'application/json', 'X-EANyra': '1' };
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers, body: JSON.stringify({ password: 'example-token' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const session = await (await fetch(`${base}/api/session`, { headers: { Cookie: cookie } })).json();
  assert.equal(session.carousel, true);
  const response = await fetch(`${base}/api/tools/draft_make_carousel`, { method: 'POST', headers: { ...headers, Cookie: cookie }, body: JSON.stringify({ id: 1 }) });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'EAVexa refused the API key (HTTP 401).', code: 'unauthorized' });
});

test('draft_make_carousel over MCP: saves what EAVexa returns, changes nothing on failure', { timeout: 90000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eanyra-carousel-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers) await close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const storage = path.join(dir, 'test.sqlite');
  const sequelize = new Sequelize({ dialect: 'sqlite', storage, logging: false });
  const models = registerModels(sequelize);
  await new SchemaMigrator(sequelize).migrate();
  const accountsPath = path.join(dir, 'accounts.json');
  await fs.writeFile(accountsPath, JSON.stringify([{ username: 'example_in', platform: 'linkedin' }]));
  const context = path.join(dir, 'context');
  await fs.mkdir(path.join(context, 'personas'), { recursive: true });
  await fs.mkdir(path.join(context, 'projects'), { recursive: true });
  await fs.writeFile(path.join(context, 'personas', 'example-brand.yaml'), 'accounts: ["linkedin/example_in"]\nprojects: []\n');
  assert.deepEqual((await new UserContextRepository(models, context, accountsPath).sync()).errors, []);
  await sequelize.close();

  let reply = request => renderLikeEAVexa(request);
  const eavexa = await mockEAVexa(t, request => reply(request));
  const mediaDir = path.join(dir, 'media');

  const env = { ...process.env, INSTANCE_DIR: dir, DB_PATH: storage, DATA_DIR: dir, ACCOUNTS_CONFIG_PATH: accountsPath,
    CONTEXT_DIR: context, MCP_TRANSPORT: 'stdio', TELEGRAM_PUBLISH_TRANSPORT: 'bot', TELEGRAM_BOT_TOKEN: '',
    TELEGRAM_API_ID: '0', TELEGRAM_API_HASH: '', TELEGRAM_SESSION: '', GITHUB_TOKEN: '',
    MEDIA_DIR: 'media', EAVEXA_URL: eavexa.url, EAVEXA_API_KEY: KEY, EAVEXA_TIMEOUT_MS: '20000',
    EAVEXA_CAROUSEL_TEMPLATE: 'example-carousel', EAVEXA_CAROUSEL_FORMAT: '' };
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], cwd: os.tmpdir(), env, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr += chunk; });
  const client = new Client({ name: 'carousel', version: '1.0' });
  closers.push(() => client.close());
  await client.connect(transport);
  const raw = (name, args) => client.callTool({ name, arguments: args });
  const call = async (name, args) => {
    const result = await raw(name, args);
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const error = async (name, args) => {
    const result = await raw(name, args);
    assert.equal(result.isError, true, `${name} should fail`);
    return JSON.parse(result.content[0].text).error;
  };

  const { tools } = await client.listTools();
  assert.ok(tools.some(tool => tool.name === 'draft_make_carousel'));

  const media = [
    { kind: 'slide', description: 'Cover: three lessons' },
    { kind: 'image', description: 'Screenshot of the dashboard', status: 'ready', file: 'https://example.com/shot.png' },
    { kind: 'slide', description: 'Lesson one\n- keep it short' },
  ];
  const draft = await call('draft_create', { platform: 'linkedin', account: 'example_in', text: 'Example carousel post.', media });

  // 1. Success: slides ready with their previews in the media folder, the PDF as document_file.
  const made = await call('draft_make_carousel', { id: draft.id });
  const sent = eavexa.requests.at(-1);
  assert.equal(sent.headers['x-api-key'], KEY);
  assert.equal(sent.body.out_dir, mediaDir, 'out_dir is EANyra\'s media folder, absolute');
  assert.equal(sent.body.template, 'example-carousel');
  assert.equal(sent.body.format, undefined);
  assert.deepEqual(sent.body.draft.media.map(item => item.description), media.map(item => item.description));
  assert.equal(made.carousel.slides, 2);
  assert.equal(made.carousel.previews, 2);
  assert.equal(made.draft.document_file, path.join(mediaDir, `draft_${draft.id}.pdf`));
  assert.deepEqual(made.draft.media.map(({ kind, status, file }) => ({ kind, status, file })), [
    { kind: 'slide', status: 'ready', file: path.join(mediaDir, `draft_${draft.id}-01.png`) },
    { kind: 'image', status: 'ready', file: 'https://example.com/shot.png' },
    { kind: 'slide', status: 'ready', file: path.join(mediaDir, `draft_${draft.id}-02.png`) },
  ]);
  assert.equal(made.draft.media_summary.ready, 3);
  assert.equal(made.draft.text, 'Example carousel post.');
  assert.equal(made.draft.status, 'draft');
  await fs.access(made.draft.document_file);

  // 2. EAVexa failures: a clear message, the draft exactly as it was.
  const before = await call('draft_get', { id: draft.id });
  const unchanged = async () => {
    const now = await call('draft_get', { id: draft.id });
    assert.deepEqual({ media: now.media, document_file: now.document_file, updated_at: now.updated_at },
      { media: before.media, document_file: before.document_file, updated_at: before.updated_at });
  };
  reply = () => ({ status: 401, body: { ok: false, error: { code: 'UNAUTHORIZED', message: 'Missing or invalid X-API-Key' } } });
  assert.match(await error('draft_make_carousel', { id: draft.id }), /refused the API key.*EAVEXA_API_KEY/);
  await unchanged();
  reply = () => ({ status: 500, body: { ok: false, error: { code: 'RENDER_FAILED', message: 'Chromium crashed' } } });
  assert.match(await error('draft_make_carousel', { id: draft.id }), /could not make the carousel: Chromium crashed \(RENDER_FAILED\)/);
  await unchanged();
  reply = request => renderLikeEAVexa(request, { write: false }).then(answer => ({ ...answer, body: { ...answer.body, draft_id: 999 } }));
  assert.match(await error('draft_make_carousel', { id: draft.id }), /draft 999.*Nothing was saved/);
  await unchanged();

  // 3. The author edits a slide while EAVexa renders: nothing is saved, the edit stays.
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  let received;
  const arrived = new Promise(resolve => { received = resolve; });
  reply = async request => { received(); return { hold, ...(await renderLikeEAVexa(request, { write: false })) }; };
  const racing = error('draft_make_carousel', { id: draft.id });
  await arrived;
  const edited = before.media.map(({ kind, description, status, file }) => ({ kind, description, status, ...(file ? { file } : {}) }));
  edited[0].description = 'Cover: four lessons';
  await call('draft_update', { id: draft.id, media: edited });
  release();
  assert.match(await racing, /changed while the carousel was being made/);
  const afterRace = await call('draft_get', { id: draft.id });
  assert.equal(afterRace.media[0].description, 'Cover: four lessons');
  assert.equal(afterRace.document_file, before.document_file);

  // 4. Refused before EAVexa is called: no slides, published drafts.
  const requests = eavexa.requests.length;
  const plain = await call('draft_create', { platform: 'linkedin', account: 'example_in', text: 'No slides here.', media: [{ kind: 'image', description: 'A photo' }] });
  assert.match(await error('draft_make_carousel', { id: plain.id }), /has no slides/);
  await call('draft_mark_published', { id: draft.id, url: 'https://www.linkedin.com/feed/update/urn:li:activity:7000000000000000001/' });
  assert.match(await error('draft_make_carousel', { id: draft.id }), /is published/);
  assert.equal(eavexa.requests.length, requests, 'EAVexa was not called');

  // The key is never logged.
  assert.ok(!stderr.includes(KEY), 'the EAVexa key is not in the MCP server log');
});
