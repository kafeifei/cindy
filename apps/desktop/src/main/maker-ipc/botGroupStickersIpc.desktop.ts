import {
  BOT_GROUP_STICKER_ADD_CHANNEL,
  BOT_GROUP_STICKER_LIST_CHANNEL,
  BOT_GROUP_STICKER_REMOVE_CHANNEL,
  checkHostIpcArgs,
  findHostIpcEntry,
  matchesHostIpcOwnerStamp,
  type BotGroupStickerAddInput,
} from '@cindy/maker-shared/host-ipc-registry';
import type { IpcMain } from 'electron';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { createBlobStore } from '../cindy-media/blobStore.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createBotGroupStickersService } from './botGroupStickersCore.js';

export function registerBotGroupStickersIpc(ipcMain: IpcMain, options: { profileDir: string }): void {
  const currentOwner = () => {
    const stamp = getActiveDataOwnerPushStamp();
    return isAppSessionBoundaryPending() ? { ...stamp, dataOwnerId: null } : stamp;
  };
  const blobStore = createBlobStore({ getUserDataDir: () => options.profileDir });
  const service = createBotGroupStickersService({
    profileDir: options.profileDir,
    ownerId: () => currentOwner().dataOwnerId,
    db: () => {
      const ownerId = currentOwner().dataOwnerId;
      const snapshot = getCurrentDbClientSnapshot();
      if (!ownerId || !snapshot || snapshot.userId !== ownerId) return null;
      return snapshot.client.drizzle;
    },
    blobStore,
  });

  const listEntry = findHostIpcEntry(BOT_GROUP_STICKER_LIST_CHANNEL)!;
  const addEntry = findHostIpcEntry(BOT_GROUP_STICKER_ADD_CHANNEL)!;
  const removeEntry = findHostIpcEntry(BOT_GROUP_STICKER_REMOVE_CHANNEL)!;

  ipcMain.handle(BOT_GROUP_STICKER_LIST_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    const problem = checkHostIpcArgs(listEntry, []);
    if (problem) throwIpcError('INVALID_PARAMS', problem);
    return service.list();
  });

  ipcMain.handle(BOT_GROUP_STICKER_ADD_CHANNEL, (event, input) => {
    assertTrustedAppRendererEvent(event);
    const problem = checkHostIpcArgs(addEntry, [input]);
    if (problem) throwIpcError('INVALID_PARAMS', problem);
    const stamp = currentOwner();
    if (!stamp.dataOwnerId) return { ok: false, errorCode: 'OWNER_CHANGED' };
    return service.add(input as BotGroupStickerAddInput, () => {
      assertTrustedAppRendererEvent(event);
      if (!matchesHostIpcOwnerStamp(stamp, currentOwner())) throwIpcError('OWNER_CHANGED', 'Active account changed');
    });
  });

  ipcMain.handle(BOT_GROUP_STICKER_REMOVE_CHANNEL, (event, input) => {
    assertTrustedAppRendererEvent(event);
    const problem = checkHostIpcArgs(removeEntry, [input]);
    if (problem) throwIpcError('INVALID_PARAMS', problem);
    const stamp = currentOwner();
    if (!stamp.dataOwnerId) return { ok: false, errorCode: 'OWNER_CHANGED' };
    return service.remove(input as { id: string }, () => {
      assertTrustedAppRendererEvent(event);
      if (!matchesHostIpcOwnerStamp(stamp, currentOwner())) throwIpcError('OWNER_CHANGED', 'Active account changed');
    });
  });
}
