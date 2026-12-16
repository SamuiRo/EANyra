/**
 * Avatars of registry resources and characters: image files kept in the
 * instance's media folder (<MEDIA_DIR>/avatars), never in the repository.
 * The web UI shows them through /api/media/file like other media.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const MAX_AVATAR_BYTES = 3 * 1024 * 1024;

const fail = message => Object.assign(new Error(message), { status: 400 });

/** The image type from the file's first bytes, never from its name. */
export function imageType(bytes) {
  if (bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (bytes.length > 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'gif';
  return null;
}

/**
 * Save an image as avatars/<name>-<hash>.<type>. The same picture saved twice
 * gives the same file.
 * @param {{ mediaDir: string, name?: string, bytes: Buffer }} input
 * @returns {Promise<{ avatar: string, bytes: number, type: string }>}
 */
export async function saveAvatar({ mediaDir, name = 'avatar', bytes }) {
  if (!bytes?.length) throw fail('The image is empty.');
  if (bytes.length > MAX_AVATAR_BYTES) throw fail(`The image is larger than ${MAX_AVATAR_BYTES / 1024 / 1024} MB.`);
  const type = imageType(bytes);
  if (!type) throw fail('Only png, jpg, webp and gif images can be avatars.');
  const base = String(name).normalize('NFKD').replace(/[^\w\s-]/g, '').trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'avatar';
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 10);
  const file = `${base}-${hash}.${type}`;
  const dir = path.join(mediaDir, 'avatars');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, file), bytes);
  return { avatar: `avatars/${file}`, bytes: bytes.length, type };
}

/** Read an image from a local file the author named (agents import the author's avatar folder). */
export async function readLocalImage(filePath) {
  const raw = String(filePath ?? '').trim();
  if (!path.isAbsolute(raw) || /^[\\/]{2}/.test(raw)) throw fail('from_path must be an absolute local path (no network shares).');
  const stat = await fs.stat(raw).catch(() => null);
  if (!stat?.isFile()) throw fail(`${raw} is not a file.`);
  if (stat.size > MAX_AVATAR_BYTES) throw fail(`The image is larger than ${MAX_AVATAR_BYTES / 1024 / 1024} MB.`);
  return fs.readFile(raw);
}
