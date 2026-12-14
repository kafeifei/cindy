import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

export const BOT_GROUP_STICKER_ADD_CHANNEL = 'maker:bot-group:stickers-add';
export const BOT_GROUP_STICKER_LIST_CHANNEL = 'maker:bot-group:stickers-list';
export const BOT_GROUP_STICKER_REMOVE_CHANNEL = 'maker:bot-group:stickers-remove';

export const BOT_GROUP_STICKER_MAX_BYTES = 5 * 1024 * 1024;
export const BOT_GROUP_STICKER_BASE64_LIMIT = 4 * Math.ceil(BOT_GROUP_STICKER_MAX_BYTES / 3);
export const BOT_GROUP_STICKER_ADD_BODY_LIMIT = BOT_GROUP_STICKER_BASE64_LIMIT + 4096;
export const BOT_GROUP_STICKER_MAX_COUNT = 100;
export const BOT_GROUP_STICKER_MIME_TYPES = ['image/png', 'image/gif', 'image/webp'] as const;
export const BOT_GROUP_STICKER_EXTS = ['.png', '.gif', '.webp'] as const;
export const BOT_GROUP_STICKER_ERROR_CODES = [
  'UNSUPPORTED_TYPE',
  'FILE_TOO_LARGE',
  'LIMIT_REACHED',
  'INVALID_IMAGE',
  'STORAGE_UNAVAILABLE',
  'OWNER_CHANGED',
] as const;

export type BotGroupStickerMimeType = (typeof BOT_GROUP_STICKER_MIME_TYPES)[number];
export type BotGroupStickerExt = (typeof BOT_GROUP_STICKER_EXTS)[number];
export type BotGroupStickerErrorCode = (typeof BOT_GROUP_STICKER_ERROR_CODES)[number];

export interface BotGroupSticker {
  readonly id: string;
  readonly name: string;
  readonly mimeType: BotGroupStickerMimeType;
  readonly ext: BotGroupStickerExt;
  readonly size: number;
  readonly url: string;
  readonly createdAt: number;
}

export interface BotGroupStickerAddInput {
  readonly name: string;
  readonly mimeType: BotGroupStickerMimeType;
  readonly data: string;
}

export type BotGroupStickerFailure = {
  readonly ok: false;
  readonly errorCode: BotGroupStickerErrorCode;
};

export type BotGroupStickerListResult =
  | { readonly ok: true; readonly stickers: BotGroupSticker[] }
  | BotGroupStickerFailure;

export type BotGroupStickerAddResult =
  | { readonly ok: true; readonly stickers: BotGroupSticker[]; readonly sticker: BotGroupSticker }
  | BotGroupStickerFailure;

const text = { type: 'string' } as const;
const integer = { type: 'number', integer: true } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;

const stickerSchema = object({
  id: { ...text, nonBlank: true, maxLength: 64 },
  name: { ...text, nonBlank: true, maxLength: 255 },
  mimeType: { ...text, enum: BOT_GROUP_STICKER_MIME_TYPES },
  ext: { ...text, enum: BOT_GROUP_STICKER_EXTS },
  size: integer,
  url: { ...text, nonBlank: true, maxLength: 512 },
  createdAt: integer,
});

const stickersArray = { type: 'array', items: stickerSchema, maxItems: BOT_GROUP_STICKER_MAX_COUNT } as const;
const failureSchema = object({
  ok: { type: 'boolean', literal: false },
  errorCode: { ...text, enum: BOT_GROUP_STICKER_ERROR_CODES },
});

const listResult: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    object({ ok: { type: 'boolean', literal: true }, stickers: stickersArray }),
    failureSchema,
  ],
};

const addResult: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    object({ ok: { type: 'boolean', literal: true }, stickers: stickersArray, sticker: stickerSchema }),
    failureSchema,
  ],
};

const contract = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer' } as const;

export const BOT_GROUP_STICKERS_IPC = [
  {
    ...contract,
    channel: BOT_GROUP_STICKER_ADD_CHANNEL,
    access: 'write',
    awaitsAcceptedWork: true,
    params: [object({
      name: { ...text, nonBlank: true, maxLength: 255 },
      mimeType: { ...text, enum: BOT_GROUP_STICKER_MIME_TYPES },
      data: { ...text, nonBlank: true, maxLength: BOT_GROUP_STICKER_BASE64_LIMIT },
    })],
    result: addResult,
  },
  {
    ...contract,
    channel: BOT_GROUP_STICKER_LIST_CHANNEL,
    access: 'read',
    params: [],
    result: listResult,
  },
  {
    ...contract,
    channel: BOT_GROUP_STICKER_REMOVE_CHANNEL,
    access: 'write',
    awaitsAcceptedWork: true,
    params: [object({ id: { ...text, nonBlank: true, maxLength: 64 } })],
    result: listResult,
  },
] as const satisfies readonly HostIpcEntry[];
