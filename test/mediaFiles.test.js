import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { MediaFiles, isInside } from '../src/core/media/MediaFiles.js';
import { createWebServer } from '../src/web/server.js';
import { WebAuth, tokenVerifier } from '../src/web/auth.js';
import { checkMediaFiles } from '../src/web/start.js';

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const PDF = Buffer.from('%PDF-1.4\n% example\n');

/** media/ (EANyra), vexa-out/ (added folder), outside/ and media-evil/ (not allowed). */
async function layout(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'eanyra-media-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const at = (...parts) => path.join(dir, ...parts);
  for (const folder of ['media/sub', 'vexa-out', 'outside', 'media-evil']) await fs.mkdir(at(folder), { recursive: true });
  await fs.writeFile(at('media', 'slide-1.png'), PNG);
  await fs.writeFile(at('media', 'sub', 'example-carousel.pdf'), PDF);
  await fs.writeFile(at('media', 'notes.txt'), 'text');
  await fs.writeFile(at('media', 'image.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  await fs.writeFile(at('vexa-out', 'page-1.png'), PNG);
  await fs.writeFile(at('vexa-out', 'page-1.png.meta.json'), '{}');
  await fs.writeFile(at('outside', 'secret.png'), PNG);
  await fs.writeFile(at('outside', 'secret.pdf'), PDF);
  await fs.writeFile(at('media-evil', 'x.png'), PNG);
  const media = new MediaFiles({ mediaDir: at('media'), extraDirs: [at('vexa-out')] });
  return { dir, at, media };
}

const reasonOf = async (media, value) => {
  try {
    await media.resolve(value);
    return 'ok';
  } catch (error) {
    return error.reason ?? error.message;
  }
};

test('isInside: strictly inside, never the folder itself, a sibling with the same prefix, or ..', () => {
  const root = path.resolve('/srv/media');
  assert.equal(isInside(root, path.join(root, 'a.png')), true);
  assert.equal(isInside(root, path.join(root, 'sub', 'a.png')), true);
  assert.equal(isInside(root, root), false);
  assert.equal(isInside(root, path.resolve('/srv/media-evil/a.png')), false);
  assert.equal(isInside(root, path.resolve('/srv/other/a.png')), false);
  assert.equal(isInside(root, path.join(root, '..', 'a.png')), false);
  // A file whose name starts with two dots is still inside.
  assert.equal(isInside(root, path.join(root, '..a.png')), true);
});

test('media files: allowed folders only, with .. , absolute paths, links and odd paths refused', async t => {
  const { at, media } = await layout(t);

  // Inside: absolute, relative to the media folder, normalized, file:// URL, the added EAVexa folder.
  const slide = await media.resolve(at('media', 'slide-1.png'));
  assert.deepEqual([slide.kind, slide.type, slide.size], ['image', 'image/png', PNG.length]);
  assert.equal(await reasonOf(media, 'slide-1.png'), 'ok');
  assert.equal(await reasonOf(media, 'sub/../slide-1.png'), 'ok');
  assert.equal(await reasonOf(media, at('media', 'sub', '..', 'slide-1.png')), 'ok');
  assert.equal(await reasonOf(media, pathToFileURL(at('media', 'slide-1.png')).href), 'ok');
  assert.equal((await media.resolve(at('media', 'sub', 'example-carousel.pdf'))).kind, 'pdf');
  assert.equal(await reasonOf(media, at('vexa-out', 'page-1.png')), 'ok');
  if (process.platform === 'win32') assert.equal(await reasonOf(media, at('media', 'SLIDE-1.PNG').toUpperCase()), 'ok');

  // .. out of the allowed folders, relative and absolute, both separators.
  assert.equal(await reasonOf(media, '../outside/secret.png'), 'outside');
  assert.equal(await reasonOf(media, '..\\outside\\secret.png'), process.platform === 'win32' ? 'outside' : 'missing');
  assert.equal(await reasonOf(media, 'sub/../../outside/secret.png'), 'outside');
  assert.equal(await reasonOf(media, `${at('media')}${path.sep}..${path.sep}outside${path.sep}secret.png`), 'outside');
  assert.equal(await reasonOf(media, at('vexa-out', '..', 'outside', 'secret.pdf')), 'outside');
  // An absolute path outside, a sibling folder with the same prefix, the folder itself.
  assert.equal(await reasonOf(media, at('outside', 'secret.png')), 'outside');
  assert.equal(await reasonOf(media, at('media-evil', 'x.png')), 'outside');
  assert.equal(await reasonOf(media, at('media')), 'outside');
  assert.equal(await reasonOf(media, pathToFileURL(at('outside', 'secret.png')).href), 'outside');
  // Not even checked on disk: an outside path that does not exist is "outside", not "missing".
  assert.equal(await reasonOf(media, at('outside', 'nothing.png')), 'outside');

  // Odd paths are refused before the file system is touched.
  for (const value of ['\\\\server\\share\\a.png', '//server/share/a.png', '\\\\?\\C:\\media\\a.png', '\\\\.\\C:\\a.png',
    'http://127.0.0.1:8123/a.png', 'data:image/png;base64,AAAA', 'javascript:alert(1)', 'slide-1.png\u0000.pdf',
    'a\nb.png', '', '   ', 'x'.repeat(1001)]) {
    assert.equal(await reasonOf(media, value), 'invalid', JSON.stringify(value.slice(0, 40)));
  }
  if (process.platform === 'win32') assert.equal(await reasonOf(media, `${at('media', 'slide-1.png')}:stream`), 'invalid');

  // Inside, but not a shown file: missing, other types, EAVexa's .meta.json, a folder.
  assert.equal(await reasonOf(media, 'later.png'), 'missing');
  assert.equal(await reasonOf(media, 'notes.txt'), 'type');
  assert.equal(await reasonOf(media, 'image.svg'), 'type');
  assert.equal(await reasonOf(media, at('vexa-out', 'page-1.png.meta.json')), 'type');
  assert.equal(await reasonOf(media, 'sub'), 'type');
});

test('media files: a symlink or junction inside an allowed folder cannot lead out of it', async t => {
  const { at, media } = await layout(t);
  // A directory junction needs no rights on Windows; elsewhere it is a plain symlink.
  await fs.symlink(at('outside'), at('media', 'door'), 'junction');
  assert.equal(await reasonOf(media, 'door/secret.png'), 'outside');
  assert.equal(await reasonOf(media, at('media', 'door', 'secret.pdf')), 'outside');
  // A link to a folder that is allowed stays allowed.
  await fs.symlink(at('vexa-out'), at('media', 'vexa'), 'junction');
  assert.equal(await reasonOf(media, 'vexa/page-1.png'), 'ok');

  let fileLink = true;
  await fs.symlink(at('outside', 'secret.png'), at('media', 'link.png'), 'file').catch(() => { fileLink = false; });
  if (fileLink) assert.equal(await reasonOf(media, 'link.png'), 'outside');
  else t.diagnostic('file symlinks need Developer Mode on this Windows: only the junction case ran');

  // An allowed folder that is itself a link: files are checked against its real place.
  await fs.symlink(at('vexa-out'), at('vexa-link'), 'junction');
  const linked = new MediaFiles({ mediaDir: at('media'), extraDirs: [at('vexa-link')] });
  assert.equal(await reasonOf(linked, at('vexa-link', 'page-1.png')), 'ok');
  assert.equal(await reasonOf(linked, at('vexa-out', 'page-1.png')), 'ok');
  assert.equal(await reasonOf(linked, at('vexa-link', '..', 'outside', 'secret.png')), 'outside');
});

test('web: media files are served only after login, only from allowed folders, with their own type', async t => {
  const { at, media } = await layout(t);
  const auth = new WebAuth({ verifyPassword: tokenVerifier('secret-token') });
  const server = createWebServer({ port: 0, auth, mode: 'token', tools: [], media,
    routes: { 'POST /api/media/check': ({ body }) => checkMediaFiles(media, body.paths) } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const get = value => fetch(`${base}/api/media/file?path=${encodeURIComponent(value)}`, { headers: cookie ? { Cookie: cookie } : {} });
  const post = (route, body) => fetch(base + route, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-EANyra': '1', ...(cookie ? { Cookie: cookie } : {}) } });

  assert.equal((await get(at('media', 'slide-1.png'))).status, 401);
  const login = await post('/api/login', { password: 'secret-token' });
  cookie = login.headers.get('set-cookie').split(';')[0];

  const image = await get(at('media', 'slide-1.png'));
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
  assert.match(image.headers.get('content-disposition'), /^inline; filename\*=UTF-8''slide-1\.png$/);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), PNG);

  const pdf = await get('sub/example-carousel.pdf');
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.match(pdf.headers.get('content-security-policy'), /default-src 'none'/);
  assert.deepEqual(Buffer.from(await pdf.arrayBuffer()), PDF);
  assert.equal((await get(at('vexa-out', 'page-1.png'))).status, 200);

  for (const [value, status] of [
    ['../outside/secret.png', 403], [at('outside', 'secret.pdf'), 403], [at('media', '..', 'outside', 'secret.png'), 403],
    ['\\\\server\\share\\a.png', 400], ['later.png', 404], ['notes.txt', 403], [at('vexa-out', 'page-1.png.meta.json'), 403],
  ]) {
    const response = await get(value);
    assert.equal(response.status, status, value);
    assert.match(response.headers.get('content-type'), /application\/json/);
  }
  // The raw request line cannot smuggle .. past the check either.
  assert.equal((await fetch(`${base}/api/media/file?path=..%2Foutside%2Fsecret.png`, { headers: { Cookie: cookie } })).status, 403);
  assert.equal((await fetch(`${base}/api/media/file`, { headers: { Cookie: cookie } })).status, 400);

  // What the card asks: which files it may show, and how.
  const check = await (await post('/api/media/check', { paths: [at('media', 'slide-1.png'), '../outside/secret.png', 'later.png', 'notes.txt'] })).json();
  assert.deepEqual(check.roots, [at('media'), at('vexa-out')]);
  const slide = check.files[at('media', 'slide-1.png')];
  assert.deepEqual([slide.ok, slide.kind], [true, 'image']);
  assert.equal(slide.url, `/api/media/file?path=${encodeURIComponent(at('media', 'slide-1.png'))}`);
  assert.deepEqual(['../outside/secret.png', 'later.png', 'notes.txt'].map(value => check.files[value].reason), ['outside', 'missing', 'type']);
  assert.equal((await post('/api/media/check', { paths: 'x' })).status, 400);
  assert.equal((await post('/api/media/check', { paths: Array.from({ length: 101 }, (_, i) => `${i}.png`) })).status, 400);
});
