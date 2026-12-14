import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import {
  BOT_GROUP_STICKER_ADD_CHANNEL,
  BOT_GROUP_STICKER_LIST_CHANNEL,
  BOT_GROUP_STICKER_REMOVE_CHANNEL,
  HOST_IPC_FAMILIES,
  checkHostIpcArgs,
  checkHostIpcValue,
  findHostIpcEntry,
} from '@cindy/maker-shared/host-ipc-registry';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { bindBotGroupStickers, botGroupStickersAssembly } from './bot-group-stickers.js';
import type { HostAssemblyContext } from './context.js';

const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString('base64');

test('host bot-group-stickers assembly round-trips PNG stickers, validates Host IPC schemas, and enforces owner boundaries', async () => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'host-bot-group-stickers-'));
  const sqlite = new Database(':memory:');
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
  try {
    let owner = { dataOwnerId: 'owner-a' as string | null, ownerGeneration: 1 };
    let hold = 0;
    let writable = true;
    const ctx = {
      profileDir,
      assertWritable: () => { if (!writable) throw new Error('held'); },
      profileHoldGeneration: () => hold,
      localDbAdmission: {
        readOwnerStamp: () => owner,
        isOwnerBoundaryPending: () => false,
        profileHoldGeneration: () => hold,
        assertWritable: () => { if (!writable) throw new Error('held'); },
      },
    } as unknown as HostAssemblyContext;

    assert.equal(botGroupStickersAssembly.family, 'bot-group-stickers');
    const bindings = bindBotGroupStickers(ctx, { db: () => db });
    const req = () => ({ caller: 'local' as const, owner, signal: new AbortController().signal });

    assert.ok(HOST_IPC_FAMILIES['bot-group-stickers']);
    const listEntry = findHostIpcEntry(BOT_GROUP_STICKER_LIST_CHANNEL)!;
    const addEntry = findHostIpcEntry(BOT_GROUP_STICKER_ADD_CHANNEL)!;
    const removeEntry = findHostIpcEntry(BOT_GROUP_STICKER_REMOVE_CHANNEL)!;

    assert.equal(checkHostIpcArgs(listEntry, []), null);
    const initial = await bindings[BOT_GROUP_STICKER_LIST_CHANNEL]([], req());
    assert.equal(checkHostIpcValue(listEntry.result, initial), null);
    assert.deepEqual(initial, { ok: true, stickers: [] });

    const addInput = { name: 'hi.png', mimeType: 'image/png', data: PNG_BASE64 };
    assert.equal(checkHostIpcArgs(addEntry, [addInput]), null);
    const added = await bindings[BOT_GROUP_STICKER_ADD_CHANNEL]([addInput], req()) as { ok: true; stickers: Array<{ id: string }>; sticker: { id: string } };
    assert.equal(checkHostIpcValue(addEntry.result, added), null);
    assert.equal(added.ok, true);
    assert.equal(added.stickers.length, 1);

    writable = false;
    await assert.rejects(() => bindings[BOT_GROUP_STICKER_ADD_CHANNEL]([addInput], req()));
    writable = true;

    owner = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
    const otherOwner = await bindings[BOT_GROUP_STICKER_LIST_CHANNEL]([], req());
    assert.deepEqual(otherOwner, { ok: true, stickers: [] });

    owner = { dataOwnerId: 'owner-a', ownerGeneration: 3 };
    const removeInput = { id: added.sticker.id };
    assert.equal(checkHostIpcArgs(removeEntry, [removeInput]), null);
    const removed = await bindings[BOT_GROUP_STICKER_REMOVE_CHANNEL]([removeInput], req());
    assert.equal(checkHostIpcValue(removeEntry.result, removed), null);
    assert.deepEqual(removed, { ok: true, stickers: [] });
  } finally {
    sqlite.close();
    await fs.rm(profileDir, { recursive: true, force: true });
  }
});
