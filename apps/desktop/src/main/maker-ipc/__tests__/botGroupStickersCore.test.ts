import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { createBlobStore } from '../../cindy-media/blobStore';
import * as ledger from '../../cindy-media/ledger';
import * as schema from '../../localDb/schema';
import {
  BOT_GROUP_STICKER_MAX_BYTES,
  createBotGroupStickersService,
  detectStickerImageMime,
} from '../botGroupStickersCore';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;', 'binary');
const WEBP_BYTES = Buffer.from('RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x00\x30\x01\x00\x9d\x01\x2a\x01\x00\x01\x00', 'binary');

const tempDirs: string[] = [];
const dbs: Database.Database[] = [];

afterEach(async () => {
  while (dbs.length) dbs.pop()!.close();
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function createFixture() {
  const profileDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bot-group-stickers-')));
  tempDirs.push(profileDir);
  const sqlite = new Database(':memory:');
  dbs.push(sqlite);
  sqlite.exec(`
    CREATE TABLE media_blobs (
      hash TEXT PRIMARY KEY,
      ext TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      is_cache INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      last_access_at INTEGER NOT NULL
    );
    CREATE TABLE media_refs (
      id TEXT PRIMARY KEY,
      hash TEXT NOT NULL,
      ref_kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      origin_session_id TEXT,
      origin_kind TEXT,
      origin_id TEXT,
      label TEXT,
      created_at INTEGER NOT NULL
    );
  `);
  const db = drizzle(sqlite, { schema });
  const blobStore = createBlobStore({ getUserDataDir: () => profileDir });
  const makeService = (ownerId: string | null = 'owner-a', maxStickers?: number) =>
    createBotGroupStickersService({
      profileDir,
      ownerId: () => ownerId,
      db: () => db,
      blobStore,
      maxStickers,
    });
  return { profileDir, sqlite, db, blobStore, makeService };
}

describe('botGroupStickersCore', () => {
  it('detects PNG, GIF, and WebP magic bytes and rejects non-matching files', () => {
    expect(detectStickerImageMime(PNG_BYTES)).toBe('image/png');
    expect(detectStickerImageMime(GIF_BYTES)).toBe('image/gif');
    expect(detectStickerImageMime(WEBP_BYTES)).toBe('image/webp');
    expect(detectStickerImageMime(Buffer.from('<svg></svg>'))).toBeNull();
    expect(detectStickerImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBeNull();
    expect(detectStickerImageMime(Buffer.alloc(0))).toBeNull();
  });

  it('adds PNG, animated GIF, and WebP stickers losslessly, persists across restarts, and isolates owners', async () => {
    const { sqlite, blobStore, makeService } = await createFixture();
    const serviceA = makeService('owner-a');

    expect(await serviceA.list()).toEqual({ ok: true, stickers: [] });

    const addedPng = await serviceA.add({ name: 'wave.png', mimeType: 'image/png', data: PNG_BYTES.toString('base64') });
    expect(addedPng.ok).toBe(true);
    if (!addedPng.ok) return;
    expect(addedPng.sticker).toMatchObject({ name: 'wave.png', mimeType: 'image/png', ext: '.png', size: PNG_BYTES.length });

    const addedGif = await serviceA.add({ name: 'party.gif', mimeType: 'image/gif', data: GIF_BYTES.toString('base64') });
    expect(addedGif.ok).toBe(true);
    if (!addedGif.ok) return;
    expect(addedGif.sticker).toMatchObject({ name: 'party.gif', mimeType: 'image/gif', ext: '.gif', size: GIF_BYTES.length });
    const storedGif = await fs.readFile(blobStore.resolveSafe(addedGif.sticker.url).absPath);
    expect(storedGif.equals(GIF_BYTES)).toBe(true);

    const addedWebp = await serviceA.add({ name: 'spark.webp', mimeType: 'image/webp', data: WEBP_BYTES.toString('base64') });
    expect(addedWebp.ok).toBe(true);
    if (!addedWebp.ok) return;
    expect(addedWebp.stickers.map((item) => item.name)).toEqual(['spark.webp', 'party.gif', 'wave.png']);

    const reopenedA = makeService('owner-a');
    const listedA = await reopenedA.list();
    expect(listedA).toEqual({ ok: true, stickers: addedWebp.stickers });

    const serviceB = makeService('owner-b');
    expect(await serviceB.list()).toEqual({ ok: true, stickers: [] });

    const refRows = sqlite.prepare("SELECT ref_kind, ref_id FROM media_refs WHERE ref_kind = 'bot-group-sticker'").all();
    expect(refRows).toHaveLength(3);
  });

  it('rejects disguised payloads, empty or invalid base64, oversized files, and collection overflow', async () => {
    const { makeService } = await createFixture();
    const service = makeService('owner-a', 1);

    const disguised = await service.add({
      name: 'fake.png',
      mimeType: 'image/png',
      data: Buffer.from('not-a-png').toString('base64'),
    });
    expect(disguised).toEqual({ ok: false, errorCode: 'UNSUPPORTED_TYPE' });

    const invalidBase64 = await service.add({
      name: 'bad.png',
      mimeType: 'image/png',
      data: '%%%not-base64%%%',
    });
    expect(invalidBase64).toEqual({ ok: false, errorCode: 'INVALID_IMAGE' });

    const oversized = await service.add({
      name: 'huge.png',
      mimeType: 'image/png',
      data: Buffer.concat([PNG_BYTES, Buffer.alloc(BOT_GROUP_STICKER_MAX_BYTES)]).toString('base64'),
    });
    expect(oversized).toEqual({ ok: false, errorCode: 'FILE_TOO_LARGE' });

    const first = await service.add({ name: 'first.png', mimeType: 'image/png', data: PNG_BYTES.toString('base64') });
    expect(first.ok).toBe(true);

    const duplicate = await service.add({ name: 'first-copy.png', mimeType: 'image/png', data: PNG_BYTES.toString('base64') });
    expect(duplicate.ok).toBe(true);
    if (duplicate.ok) expect(duplicate.stickers).toHaveLength(1);

    const second = await service.add({ name: 'second.gif', mimeType: 'image/gif', data: GIF_BYTES.toString('base64') });
    expect(second).toEqual({ ok: false, errorCode: 'LIMIT_REACHED' });
  });

  it('removes a sticker and unpins its sticker ref without disturbing sent group attachment refs', async () => {
    const { sqlite, db, blobStore, makeService } = await createFixture();
    const service = makeService('owner-a');

    const added = await service.add({ name: 'wave.png', mimeType: 'image/png', data: PNG_BYTES.toString('base64') });
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const blob = blobStore.parseBlobUrl(added.sticker.url)!;
    await ledger.addRef({ hash: blob.hash, refKind: 'bot-group-attachment', refId: 'group-1', originKind: 'user' }, db);

    const removed = await service.remove({ id: added.sticker.id });
    expect(removed).toEqual({ ok: true, stickers: [] });
    expect(await makeService('owner-a').list()).toEqual({ ok: true, stickers: [] });

    const stickerRefs = sqlite.prepare("SELECT * FROM media_refs WHERE ref_kind = 'bot-group-sticker'").all();
    const attachmentRefs = sqlite.prepare("SELECT * FROM media_refs WHERE ref_kind = 'bot-group-attachment'").all();
    expect(stickerRefs).toHaveLength(0);
    expect(attachmentRefs).toHaveLength(1);
  });
});
