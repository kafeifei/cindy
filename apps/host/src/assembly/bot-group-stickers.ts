import {
  BOT_GROUP_STICKER_ADD_CHANNEL,
  BOT_GROUP_STICKER_LIST_CHANNEL,
  BOT_GROUP_STICKER_REMOVE_CHANNEL,
  matchesHostIpcOwnerStamp,
  type BotGroupStickerAddInput,
} from '@cindy/maker-shared/host-ipc-registry';
import { createBlobStore } from '../../../desktop/src/main/cindy-media/blobStore.js';
import type { LedgerDb } from '../../../desktop/src/main/cindy-media/ledger.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createBotGroupStickersService } from '../../../desktop/src/main/maker-ipc/botGroupStickersCore.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

const stickerFields = {
  id: 'required',
  name: 'required',
  mimeType: 'required',
  ext: 'required',
  size: 'required',
  url: 'required',
  createdAt: 'required',
} as const;

const listResultFields = {
  'result|0': { ok: 'required', stickers: 'required' },
  'result|0.stickers[]': stickerFields,
  'result|1': { ok: 'required', errorCode: 'required' },
} as const;

function ownerFor(ctx: HostAssemblyContext) {
  const stamp = ctx.localDbAdmission.readOwnerStamp();
  return ctx.localDbAdmission.isOwnerBoundaryPending() ? { ...stamp, dataOwnerId: null } : stamp;
}

export function bindBotGroupStickers(ctx: HostAssemblyContext, options?: { db?: () => LedgerDb | null }) {
  const owner = () => ownerFor(ctx);
  const blobStore = createBlobStore({ pinnedMaintenance: true, getUserDataDir: () => ctx.profileDir });
  const service = createBotGroupStickersService({
    profileDir: ctx.profileDir,
    ownerId: () => owner().dataOwnerId,
    db: () => {
      if (options?.db) return options.db();
      const ownerId = owner().dataOwnerId;
      const snapshot = getCurrentDbClientSnapshot();
      if (!ownerId || !snapshot || snapshot.userId !== ownerId) return null;
      return snapshot.client.drizzle;
    },
    blobStore,
  });

  return {
    [BOT_GROUP_STICKER_LIST_CHANNEL]: (_args: readonly unknown[], request: import('@cindy/maker-shared/host-ipc-registry').HostIpcHandlerContext) => {
      request.assertCallerAuthorized?.();
      request.registerReplyCheck?.(() => !request.signal.aborted && matchesHostIpcOwnerStamp(request.owner, owner()));
      return service.list();
    },
    [BOT_GROUP_STICKER_ADD_CHANNEL]: ([input]: readonly unknown[], request: import('@cindy/maker-shared/host-ipc-registry').HostIpcHandlerContext) => {
      const assertAdmission = captureHostTaskWriteAdmission(ctx.localDbAdmission, request);
      request.registerReplyCheck?.(() => !request.signal.aborted && matchesHostIpcOwnerStamp(request.owner, owner()));
      return service.add(input as BotGroupStickerAddInput, () => {
        request.assertCallerAuthorized?.();
        assertAdmission();
      });
    },
    [BOT_GROUP_STICKER_REMOVE_CHANNEL]: ([input]: readonly unknown[], request: import('@cindy/maker-shared/host-ipc-registry').HostIpcHandlerContext) => {
      const assertAdmission = captureHostTaskWriteAdmission(ctx.localDbAdmission, request);
      request.registerReplyCheck?.(() => !request.signal.aborted && matchesHostIpcOwnerStamp(request.owner, owner()));
      return service.remove(input as { id: string }, () => {
        request.assertCallerAuthorized?.();
        assertAdmission();
      });
    },
  };
}

export const botGroupStickersAssembly = {
  family: 'bot-group-stickers',
  resultFields: {
    [BOT_GROUP_STICKER_ADD_CHANNEL]: {
      'result|0': { ok: 'required', stickers: 'required', sticker: 'required' },
      'result|0.stickers[]': stickerFields,
      'result|0.sticker': stickerFields,
      'result|1': { ok: 'required', errorCode: 'required' },
    },
    [BOT_GROUP_STICKER_LIST_CHANNEL]: listResultFields,
    [BOT_GROUP_STICKER_REMOVE_CHANNEL]: listResultFields,
  },
  replyChannels: [
    BOT_GROUP_STICKER_ADD_CHANNEL,
    BOT_GROUP_STICKER_LIST_CHANNEL,
    BOT_GROUP_STICKER_REMOVE_CHANNEL,
  ],
  replyScope: (ctx) => {
    const sameDatabase = captureReplyIdentity(getCurrentDbClientSnapshot);
    return () => sameDatabase() && !ctx.localDbAdmission.isOwnerBoundaryPending();
  },
  bind: (ctx) => bindBotGroupStickers(ctx),
} satisfies HostFamilyAssembly;
