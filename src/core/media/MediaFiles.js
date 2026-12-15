/**
 * Files of a draft's media plan and its document (slide previews, the
 * carousel PDF) served to the web UI — only from allowed folders.
 *
 * The allowed folders are EANyra's own media folder (MEDIA_DIR, by default
 * <DATA_DIR>/media) and the folders added in MEDIA_EXTRA_DIRS (for example
 * EAVexa's output folder). A file outside them is never read: the card shows
 * its path and a warning instead.
 *
 * How a path is checked, before anything is read:
 *   1. it must be one line, a plain absolute path (or file:// URL); a relative
 *      path is taken inside the media folder; UNC (\\server\share), device
 *      (\\?\, \\.\) and alternate-data-stream (file.png:x) paths are refused
 *      without touching the file system, so a draft cannot make EANyra reach
 *      out to a network share;
 *   2. the normalized path (`..` resolved) must lie inside an allowed folder;
 *   3. the real path (symlinks and junctions followed) must still lie inside
 *      the real path of an allowed folder, so a link cannot lead out;
 *   4. it must be a regular file of a known type (images, PDF, video).
 * The file is then opened by its real path and served from that handle.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MEDIA_TYPES = {
  '.png':  ['image/png', 'image'],
  '.jpg':  ['image/jpeg', 'image'],
  '.jpeg': ['image/jpeg', 'image'],
  '.webp': ['image/webp', 'image'],
  '.gif':  ['image/gif', 'image'],
  '.pdf':  ['application/pdf', 'pdf'],
  '.mp4':  ['video/mp4', 'video'],
  '.webm': ['video/webm', 'video'],
};

const REASONS = {
  invalid: 'Not a file path EANyra can show.',
  outside: 'The file is outside the allowed media folders, so EANyra does not serve it.',
  missing: 'The file does not exist (yet).',
  type:    'EANyra shows only images (png, jpg, webp, gif), PDF and video (mp4, webm).',
};

export class MediaFileError extends Error {
  constructor(reason) {
    super(REASONS[reason]);
    this.reason = reason;
    this.status = reason === 'missing' ? 404 : reason === 'invalid' ? 400 : 403;
  }
}

/** Whether `target` lies strictly inside `root` (both absolute, normalized). */
export function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export class MediaFiles {
  /** @param {{ mediaDir: string, extraDirs?: string[] }} dirs */
  constructor({ mediaDir, extraDirs = [] }) {
    this.mediaDir = path.resolve(mediaDir);
    this.roots = [...new Set([this.mediaDir, ...extraDirs.map(dir => path.resolve(dir))])];
  }

  /** The draft's value as an absolute, normalized path (no file system access). */
  toPath(value) {
    if (typeof value !== 'string') throw new MediaFileError('invalid');
    let raw = value.trim();
    if (!raw || raw.length > 1000 || [...raw].some(char => char.charCodeAt(0) < 32)) throw new MediaFileError('invalid');
    if (/^file:/i.test(raw)) {
      try { raw = fileURLToPath(raw); } catch { throw new MediaFileError('invalid'); }
    } else if (/^[a-z][a-z0-9+.-]+:/i.test(raw)) {
      throw new MediaFileError('invalid'); // http(s) and other URLs are links, not files
    }
    if (/^[\\/]{2}/.test(raw)) throw new MediaFileError('invalid'); // UNC, \\?\ and \\.\ device paths
    if (process.platform === 'win32' && raw.slice(/^[a-z]:/i.test(raw) ? 2 : 0).includes(':')) throw new MediaFileError('invalid');
    return path.resolve(this.mediaDir, raw);
  }

  /**
   * Check a file without reading it.
   * @returns {Promise<{ path: string, type: string, kind: 'image'|'pdf'|'video', size: number }>}
   */
  async resolve(value) {
    const candidate = this.toPath(value);
    // Lexical check first (the root as configured or as it is on disk), so
    // nothing outside the allowed folders is ever touched.
    if (!this.roots.some(root => isInside(root, candidate)) && !(await this.#insideRealRoots(candidate))) {
      throw new MediaFileError('outside');
    }
    let real;
    try {
      real = await fs.realpath(candidate);
    } catch {
      throw new MediaFileError('missing');
    }
    // After following links the real file must still be inside a real root.
    if (!(await this.#insideRealRoots(real))) throw new MediaFileError('outside');
    const media = MEDIA_TYPES[path.extname(real).toLowerCase()];
    if (!media) throw new MediaFileError('type');
    const stat = await fs.stat(real).catch(() => null);
    if (!stat) throw new MediaFileError('missing');
    if (!stat.isFile()) throw new MediaFileError('type');
    return { path: real, type: media[0], kind: media[1], size: stat.size };
  }

  /** Open a checked file for serving; the handle is the caller's to close. */
  async open(value) {
    const file = await this.resolve(value);
    const handle = await fs.open(file.path, 'r').catch(() => { throw new MediaFileError('missing'); });
    const stat = await handle.stat();
    if (!stat.isFile()) {
      await handle.close();
      throw new MediaFileError('type');
    }
    return { ...file, size: stat.size, handle, name: path.basename(file.path) };
  }

  /** The allowed folders as they are on disk (a root that does not exist is left out). */
  async #realRoots() {
    const roots = await Promise.all(this.roots.map(root => fs.realpath(root).catch(() => null)));
    return roots.filter(Boolean);
  }

  async #insideRealRoots(target) {
    return (await this.#realRoots()).some(root => isInside(root, target));
  }
}
