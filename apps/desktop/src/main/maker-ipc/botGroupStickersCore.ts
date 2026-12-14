import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BOT_GROUP_STICKER_BASE64_LIMIT,
  BOT_GROUP_STICKER_MAX_BYTES,
  BOT_GROUP_STICKER_MAX_COUNT,
  type BotGroupSticker,
  type BotGroupStickerAddInput,
  type BotGroupStickerAddResult,
  type BotGroupStickerExt,
  type BotGroupStickerListResult,
  type BotGroupStickerMimeType,
} from '@cindy/maker-shared/host-ipc-registry';
import type { createBlobStore } from '../cindy-media/blobStore.js';
import * as ledger from '../cindy-media/ledger.js';
import type { LedgerDb } from '../cindy-media/ledger.js';
import { createMediaPublicationLock } from '../cindy-media/mediaPublicationLock.js';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { renameAtomicFile } from '../remote-agent/host/atomicJsonFile.js';

export { BOT_GROUP_STICKER_MAX_BYTES, BOT_GROUP_STICKER_MAX_COUNT };

const FILE_NAME = 'bot-group-stickers.json';
const FORMAT_VERSION = 1;
const MAX_NAME_CHARS = 120;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const EXT_BY_MIME: Record<BotGroupStickerMimeType, BotGroupStickerExt> = {
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

const tails = new Map<string, Promise<void>>();

function inOrder<T>(file: string, task: () => Promise<T>): Promise<T> {
  const key = process.platform === 'win32' ? file.toLowerCase() : file;
  const run = (tails.get(key) ?? Promise.resolve()).then(task);
  const tail = run.then(() => undefined, () => undefined);
  tails.set(key, tail);
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return run;
}

export function detectStickerImageMime(buffer: Buffer): BotGroupStickerMimeType | null {
  if (buffer.length >= 8
    && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return 'image/png';
  }
  if (buffer.length >= 6) {
    const header = buffer.subarray(0, 6).toString('ascii');
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif';
  }
  if (buffer.length >= 12
    && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function decodeStrictBase64(data: string): Buffer | null {
  if (!data || data.length % 4 !== 0 || !BASE64_RE.test(data)) return null;
  const decoded = Buffer.from(data, 'base64');
  return decoded.length > 0 ? decoded : null;
}

function stripControlAndSeparators(rawName: string): string {
  let out = '';
  for (const ch of rawName) {
    const code = ch.charCodeAt(0);
    out += code < 0x20 || code === 0x7f || ch === '/' || ch === '\\' ? ' ' : ch;
  }
  return out;
}

function sanitizeStickerName(rawName: string, ext: BotGroupStickerExt): string {
  const base = path.basename(stripControlAndSeparators(rawName)).trim();
  const stem = base.replace(/\.(?:png|gif|webp)$/i, '').trim() || 'sticker';
  const maxStem = Math.max(1, MAX_NAME_CHARS - ext.length);
  return `${stem.slice(0, maxStem)}${ext}`;
}

function parseStoredStickers(raw: unknown): BotGroupSticker[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const record = raw as { version?: unknown; stickers?: unknown };
  if (record.version !== FORMAT_VERSION || !Array.isArray(record.stickers)) return [];
  const result: BotGroupSticker[] = [];
  for (const item of record.stickers) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.id !== 'string' || !candidate.id.trim()) continue;
    if (typeof candidate.name !== 'string' || !candidate.name.trim()) continue;
    if (candidate.mimeType !== 'image/png' && candidate.mimeType !== 'image/gif' && candidate.mimeType !== 'image/webp') continue;
    const expectedExt = EXT_BY_MIME[candidate.mimeType];
    if (candidate.ext !== expectedExt) continue;
    if (typeof candidate.size !== 'number' || !Number.isInteger(candidate.size) || candidate.size <= 0) continue;
    if (typeof candidate.url !== 'string' || !candidate.url.startsWith('cindy-media://blobs/')) continue;
    if (typeof candidate.createdAt !== 'number' || !Number.isInteger(candidate.createdAt)) continue;
    result.push({
      id: candidate.id,
      name: candidate.name,
      mimeType: candidate.mimeType,
      ext: expectedExt,
      size: candidate.size,
      url: candidate.url,
      createdAt: candidate.createdAt,
    });
  }
  return result;
}

async function readIfPresent(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function atomicWriteJson(file: string, stickers: readonly BotGroupSticker[], assertWritable: () => void): Promise<void> {
  assertWritable();
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  assertWritable();
  const staged = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const payload = JSON.stringify({ version: FORMAT_VERSION, stickers }, null, 2) + '\n';
  const handle = await fs.open(staged, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameAtomicFile(staged, file, assertWritable);
  } finally {
    await fs.rm(staged, { force: true }).catch(() => undefined);
  }
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

export interface BotGroupStickersServiceDeps {
  profileDir: string;
  ownerId(): string | null;
  db(): LedgerDb | null;
  blobStore: Pick<ReturnType<typeof createBlobStore>, 'writeBlob' | 'parseBlobUrl' | 'resolveSafe'>;
  maxStickers?: number;
}

export function createBotGroupStickersService(deps: BotGroupStickersServiceDeps) {
  const maxStickers = deps.maxStickers ?? BOT_GROUP_STICKER_MAX_COUNT;

  const resolvePaths = async (expectedOwnerId: string) => {
    const physicalProfile = await fs.realpath(path.resolve(deps.profileDir));
    return {
      physicalProfile,
      file: ownerScopedPath(physicalProfile, expectedOwnerId, FILE_NAME),
    };
  };

  async function loadValid(file: string): Promise<BotGroupSticker[]> {
    const raw = await readIfPresent(file);
    if (!raw) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    const candidates = parseStoredStickers(parsed);
    const valid: BotGroupSticker[] = [];
    for (const sticker of candidates) {
      const blob = deps.blobStore.parseBlobUrl(sticker.url);
      if (!blob) continue;
      let absPath: string;
      try {
        absPath = deps.blobStore.resolveSafe(sticker.url).absPath;
      } catch {
        continue;
      }
      if (await isRegularFile(absPath)) valid.push(sticker);
    }
    return valid;
  }

  return {
    async list(): Promise<BotGroupStickerListResult> {
      const ownerId = deps.ownerId();
      if (!ownerId) return { ok: false, errorCode: 'OWNER_CHANGED' };
      const { file } = await resolvePaths(ownerId);
      const stickers = await inOrder(file, () => loadValid(file));
      if (deps.ownerId() !== ownerId) return { ok: false, errorCode: 'OWNER_CHANGED' };
      return { ok: true, stickers };
    },

    async add(input: BotGroupStickerAddInput, assertWritable?: () => void): Promise<BotGroupStickerAddResult> {
      const ownerId = deps.ownerId();
      if (!ownerId) return { ok: false, errorCode: 'OWNER_CHANGED' };
      const db = deps.db();
      if (!db) return { ok: false, errorCode: 'STORAGE_UNAVAILABLE' };

      if (input.data.length > BOT_GROUP_STICKER_BASE64_LIMIT) return { ok: false, errorCode: 'FILE_TOO_LARGE' };
      const buffer = decodeStrictBase64(input.data);
      if (!buffer) return { ok: false, errorCode: 'INVALID_IMAGE' };
      if (buffer.byteLength > BOT_GROUP_STICKER_MAX_BYTES) return { ok: false, errorCode: 'FILE_TOO_LARGE' };
      const detectedMime = detectStickerImageMime(buffer);
      if (!detectedMime) return { ok: false, errorCode: 'UNSUPPORTED_TYPE' };

      const checkWritable = () => {
        if (deps.ownerId() !== ownerId) throw new Error('OWNER_CHANGED');
        assertWritable?.();
      };
      checkWritable();
      const { physicalProfile, file } = await resolvePaths(ownerId);
      checkWritable();

      return inOrder(file, () =>
        createMediaPublicationLock(() => physicalProfile).withRootLock(async () => {
          checkWritable();
          const current = await loadValid(file);
          checkWritable();

          const ext = EXT_BY_MIME[detectedMime];
          const expectedUrl = `cindy-media://blobs/${createHash('sha256').update(buffer).digest('hex')}${ext}`;
          const existingBeforeWrite = current.find((item) => item.url === expectedUrl);
          if (!existingBeforeWrite && current.length >= maxStickers) {
            return { ok: false, errorCode: 'LIMIT_REACHED' } as const;
          }

          const written = await deps.blobStore.writeBlob({
            buffer,
            mimeType: detectedMime,
            assertStillValid: checkWritable,
          });
          checkWritable();

          const existing = current.find((item) => item.url === written.url);
          if (existing) {
            await ledger.recordBlob(
              { hash: written.hash, ext: written.ext, mimeType: detectedMime, bytes: written.bytes, isCache: false },
              db,
            );
            checkWritable();
            const hasExistingRef = await ledger.hasRef(
              { hash: written.hash, refKind: 'bot-group-sticker', refId: existing.id },
              db,
            );
            if (!hasExistingRef) {
              await ledger.addRef(
                { hash: written.hash, refKind: 'bot-group-sticker', refId: existing.id, originKind: 'user' },
                db,
              );
            }
            checkWritable();
            const reordered = [existing, ...current.filter((item) => item.id !== existing.id)];
            await atomicWriteJson(file, reordered, checkWritable);
            return { ok: true, stickers: reordered, sticker: existing } as const;
          }

          const sticker: BotGroupSticker = {
            id: randomUUID(),
            name: sanitizeStickerName(input.name, ext),
            mimeType: detectedMime,
            ext,
            size: written.bytes,
            url: written.url,
            createdAt: Date.now(),
          };
          await ledger.recordBlob(
            { hash: written.hash, ext: written.ext, mimeType: detectedMime, bytes: written.bytes, isCache: false },
            db,
          );
          checkWritable();
          await ledger.addRef(
            { hash: written.hash, refKind: 'bot-group-sticker', refId: sticker.id, originKind: 'user' },
            db,
          );
          const next = [sticker, ...current];
          try {
            await atomicWriteJson(file, next, checkWritable);
          } catch (error) {
            await ledger.removeRefs({ refKind: 'bot-group-sticker', refId: sticker.id }, db).catch(() => undefined);
            throw error;
          }
          return { ok: true, stickers: next, sticker } as const;
        }),
      );
    },

    async remove(input: { id: string }, assertWritable?: () => void): Promise<BotGroupStickerListResult> {
      const ownerId = deps.ownerId();
      if (!ownerId) return { ok: false, errorCode: 'OWNER_CHANGED' };
      const db = deps.db();
      if (!db) return { ok: false, errorCode: 'STORAGE_UNAVAILABLE' };

      const checkWritable = () => {
        if (deps.ownerId() !== ownerId) throw new Error('OWNER_CHANGED');
        assertWritable?.();
      };
      checkWritable();
      const { file } = await resolvePaths(ownerId);
      checkWritable();

      return inOrder(file, async () => {
        checkWritable();
        const current = await loadValid(file);
        checkWritable();
        const next = current.filter((item) => item.id !== input.id);
        if (next.length !== current.length) {
          await atomicWriteJson(file, next, checkWritable);
          await ledger.removeRefs({ refKind: 'bot-group-sticker', refId: input.id }, db);
        }
        return { ok: true, stickers: next } as const;
      });
    },
  };
}
