// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotGroupSticker } from '@cindy/maker-shared/host-ipc-registry';

import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { Tooltip } from '@/components/ui/tooltip';
import { clearDraft } from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import { BotGroupComposer, type BotGroupComposerAttachments } from '../BotGroupComposer';
import { BotGroupTimelineItem } from '../BotGroupTimelineItem';
import { pendingBotGroupMessage } from '../BotGroupTimelineModel';
import { resetBotGroupOutboxForTests, type BotGroupOutboxEntry } from '../botGroupOutbox';
import { resetBotGroupStoreForTests } from '../botGroupStore';

const mocks = vi.hoisted(() => ({
  voiceBusy: false,
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  sendBotGroupMessage: vi.fn(),
  stickersList: vi.fn(),
  stickersAdd: vi.fn(),
  stickersRemove: vi.fn(),
  owner: { dataOwnerId: 'owner-a', generation: 1 },
}));

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && 'name' in options ? `${key}:${String(options.name)}`
        : options && 'max' in options ? `${key}:${String(options.max)}` : key,
    i18n: { language: 'en-US', resolvedLanguage: 'en' },
  }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: mocks.toastError, warning: mocks.toastWarning, info: vi.fn() },
}));

vi.mock('@/contexts/dataOwnerGeneration', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/contexts/dataOwnerGeneration')>()),
  getDataOwnerGeneration: () => mocks.owner,
  isDataOwnerGenerationCurrent: (owner: { dataOwnerId: string | null; generation: number }) =>
    owner.dataOwnerId === mocks.owner.dataOwnerId && owner.generation === mocks.owner.generation,
  isDataOwnerPushCurrent: () => true,
}));

vi.mock('@/voice-input/VoiceInputButton', () => ({
  VoiceInputButton: () => null,
}));

vi.mock('@/voice-input/FieldVoiceInputNotice', () => ({
  FieldVoiceInputNotice: () => null,
}));

vi.mock('../useBotGroupVoiceInput', () => ({
  useBotGroupVoiceInput: ({ text }: { text: string }) => ({
    state: mocks.voiceBusy ? 'listening' : 'idle',
    isBusy: mocks.voiceBusy,
    isListening: mocks.voiceBusy,
    displayText: text,
    samplesRef: { current: [] },
    shortcutLabel: '',
    noticeProps: { message: null, tone: 'neutral', onDismiss: () => undefined },
    ownsDraft: () => false,
    start: async () => false,
    stop: async () => undefined,
    cancel: async () => undefined,
  }),
}));

vi.mock('../groupMaskPresentation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../groupMaskPresentation')>()),
  useGroupMaskControls: () => null,
}));

const GIF_FILE_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
const MEMBERS = [{ botId: 'bot-1', name: 'Buddy', avatar: '', avatarColor: 'blue', status: 'active' as const }];

function makeFile(name: string, type: string, bytes: Uint8Array<ArrayBuffer>): File {
  const copy = bytes.slice();
  const file = new File([copy], name, { type });
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength),
  });
  return file;
}

describe('BotGroupComposer custom stickers', () => {
  let storedStickers: BotGroupSticker[];

  beforeEach(() => {
    storedStickers = [];
    mocks.voiceBusy = false;
    mocks.toastError.mockReset();
    mocks.toastWarning.mockReset();
    mocks.sendBotGroupMessage.mockReset().mockResolvedValue({ ok: true, messageId: 'msg-1' });
    mocks.stickersList.mockReset().mockImplementation(async () => ({ ok: true, stickers: [...storedStickers] }));
    mocks.stickersAdd.mockReset().mockImplementation(async (input: { name: string; mimeType: BotGroupSticker['mimeType']; data: string }) => {
      const ext = input.mimeType === 'image/gif' ? '.gif' : input.mimeType === 'image/webp' ? '.webp' : '.png';
      const sticker: BotGroupSticker = {
        id: `sticker-${storedStickers.length + 1}`,
        name: input.name,
        mimeType: input.mimeType,
        ext,
        size: Buffer.from(input.data, 'base64').byteLength,
        url: `cindy-media://blobs/${'a'.repeat(63)}${storedStickers.length + 1}${ext}`,
        createdAt: 1000 + storedStickers.length,
      };
      storedStickers = [sticker, ...storedStickers];
      return { ok: true, stickers: [...storedStickers], sticker };
    });
    mocks.stickersRemove.mockReset().mockImplementation(async ({ id }: { id: string }) => {
      storedStickers = storedStickers.filter((item) => item.id !== id);
      return { ok: true, stickers: [...storedStickers] };
    });
    resetBotGroupOutboxForTests();
    resetBotGroupStoreForTests();
    clearDraft('bot-group:g1');
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        platform: 'darwin',
        getFilePath: () => '',
        maker: {
          listBotGroups: vi.fn().mockResolvedValue({ ok: true, groups: [] }),
          sendBotGroupMessage: mocks.sendBotGroupMessage,
          stopBotGroupRound: vi.fn(),
          botGroupStickers: {
            list: mocks.stickersList,
            add: mocks.stickersAdd,
            remove: mocks.stickersRemove,
          },
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    clearDraft('bot-group:g1');
  });

  it('adds local GIF from empty picker, persists across remount, sends standalone image-only message without disturbing unsent draft or pending attachments, and removes sticker', async () => {
    const existingAttachment: AttachedFile = {
      id: 'att-1',
      name: 'notes.pdf',
      path: '/tmp/notes.pdf',
      ext: '.pdf',
      size: 512,
      category: 'pdf',
      mimeType: 'application/pdf',
    };
    const clearFiles = vi.fn();
    const addFiles = vi.fn();
    const addClipboardImage = vi.fn();
    const attachments: BotGroupComposerAttachments = {
      attachments: [existingAttachment],
      addFiles,
      addClipboardImage,
      rejections: [],
      dismissRejection: vi.fn(),
      removeFile: vi.fn(),
      updateFile: vi.fn(),
      restoreFiles: vi.fn(() => [existingAttachment]),
      clearFiles,
    };

    const view = render(
      <Tooltip.Provider>
        <BotGroupComposer
          groupId="g1"
          draftKey="bot-group:g1"
          attachmentScope="bot-group:g1"
          attachments={attachments}
          members={MEMBERS}
          running={false}
        />
      </Tooltip.Provider>,
    );

    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textbox, { target: { value: 'keep this draft' } });

    const moreButton = screen.getByRole('button', { name: 'bots.groupChat.composer.more' });
    const stickerButton = screen.getByRole('button', { name: 'bots.groupChat.stickers.buttonLabel' });
    expect(moreButton.nextElementSibling).toBe(stickerButton);

    await act(async () => {
      fireEvent.click(stickerButton);
    });

    await waitFor(() => {
      expect(screen.getByText('bots.groupChat.stickers.emptyHint')).toBeTruthy();
    });

    const stickerInput = document.querySelector('input[data-testid="bot-group-sticker-file-input"]') as HTMLInputElement;
    expect(stickerInput).toBeTruthy();
    await act(async () => {
      fireEvent.change(stickerInput, { target: { files: [makeFile('party.gif', 'image/gif', GIF_FILE_BYTES)] } });
    });

    await waitFor(() => {
      expect(mocks.stickersAdd).toHaveBeenCalledWith({
        name: 'party.gif',
        mimeType: 'image/gif',
        data: Buffer.from(GIF_FILE_BYTES).toString('base64'),
      });
    });

    view.unmount();
    render(
      <Tooltip.Provider>
        <BotGroupComposer
          groupId="g1"
          draftKey="bot-group:g1"
          attachmentScope="bot-group:g1"
          attachments={attachments}
          members={MEMBERS}
          running={false}
        />
      </Tooltip.Provider>,
    );

    const remountedTextbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(remountedTextbox, { target: { value: 'still unsent draft' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.stickers.buttonLabel' }));
    });

    const sendStickerButton = await screen.findByRole('button', { name: 'bots.groupChat.stickers.sendLabel:party.gif' });
    await act(async () => {
      fireEvent.click(sendStickerButton);
    });

    await waitFor(() => {
      expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1);
    });
    expect(mocks.sendBotGroupMessage).toHaveBeenCalledWith(expect.objectContaining({
      groupId: 'g1',
      text: '',
      mentions: { all: false, botIds: [] },
      attachments: [expect.objectContaining({
        name: 'party.gif',
        category: 'image',
        mimeType: 'image/gif',
        url: storedStickers[0]!.url,
      })],
    }));
    expect(remountedTextbox.value).toBe('still unsent draft');
    expect(clearFiles).not.toHaveBeenCalled();
    expect(addFiles).not.toHaveBeenCalled();
    expect(addClipboardImage).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.stickers.buttonLabel' }));
    });
    const removeButton = await screen.findByRole('button', { name: 'bots.groupChat.stickers.removeLabel:party.gif' });
    await act(async () => {
      fireEvent.click(removeButton);
    });
    await waitFor(() => {
      expect(mocks.stickersRemove).toHaveBeenCalledWith({ id: 'sticker-1' });
      expect(screen.getByText('bots.groupChat.stickers.emptyHint')).toBeTruthy();
    });
  });

  it('rejects unsupported file formats before calling IPC', async () => {
    render(
      <Tooltip.Provider>
        <BotGroupComposer
          groupId="g1"
          draftKey="bot-group:g1"
          attachmentScope="bot-group:g1"
          members={MEMBERS}
          running={false}
        />
      </Tooltip.Provider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.stickers.buttonLabel' }));
    });
    await waitFor(() => {
      expect(screen.getByText('bots.groupChat.stickers.emptyHint')).toBeTruthy();
    });

    const stickerInput = document.querySelector('input[data-testid="bot-group-sticker-file-input"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(stickerInput, { target: { files: [makeFile('doc.txt', 'text/plain', new Uint8Array([65, 66]))] } });
    });

    expect(mocks.stickersAdd).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith('bots.groupChat.stickers.unsupportedType');
  });

  it('sends standalone sticker in thread mode without touching unsent reply draft and never restores failed group sticker into attachment tray', async () => {
    storedStickers = [{
      id: 'sticker-gif',
      name: 'wave.gif',
      mimeType: 'image/gif',
      ext: '.gif',
      size: GIF_FILE_BYTES.byteLength,
      url: `cindy-media://blobs/${'b'.repeat(64)}.gif`,
      createdAt: 2000,
    }];

    const sendReply = vi.fn().mockResolvedValue({ ok: true, messageId: 'reply-1' });
    const restoreFiles = vi.fn(() => []);
    const attachments: BotGroupComposerAttachments = {
      attachments: [],
      addFiles: vi.fn(),
      addClipboardImage: vi.fn(),
      rejections: [],
      dismissRejection: vi.fn(),
      removeFile: vi.fn(),
      updateFile: vi.fn(),
      restoreFiles,
      clearFiles: vi.fn(),
    };

    const threadView = render(
      <Tooltip.Provider>
        <BotGroupComposer
          mode="thread"
          groupId="g1"
          draftKey="bot-group:g1:thread:r1"
          attachmentScope="bot-group:g1:thread:r1"
          attachments={attachments}
          members={MEMBERS}
          running={false}
          sendReply={sendReply}
        />
      </Tooltip.Provider>,
    );

    const threadTextbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(threadTextbox, { target: { value: 'unsent thread reply' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.stickers.buttonLabel' }));
    });
    const sendThreadSticker = await screen.findByRole('button', { name: 'bots.groupChat.stickers.sendLabel:wave.gif' });
    await act(async () => {
      fireEvent.click(sendThreadSticker);
    });

    await waitFor(() => {
      expect(sendReply).toHaveBeenCalledWith(expect.objectContaining({
        text: '',
        mentions: { all: false, botIds: [] },
        attachments: [expect.objectContaining({ name: 'wave.gif', mimeType: 'image/gif', url: storedStickers[0]!.url })],
      }));
    });
    expect(threadTextbox.value).toBe('unsent thread reply');
    threadView.unmount();

    mocks.sendBotGroupMessage.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: 'fail' });
    render(
      <Tooltip.Provider>
        <BotGroupComposer
          groupId="g1"
          draftKey="bot-group:g1"
          attachmentScope="bot-group:g1"
          attachments={attachments}
          members={MEMBERS}
          running={false}
        />
      </Tooltip.Provider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.stickers.buttonLabel' }));
    });
    const sendFailedSticker = await screen.findByRole('button', { name: 'bots.groupChat.stickers.sendLabel:wave.gif' });
    await act(async () => {
      fireEvent.click(sendFailedSticker);
    });

    await waitFor(() => {
      expect(mocks.sendBotGroupMessage).toHaveBeenCalledTimes(1);
      expect(mocks.toastError).toHaveBeenCalledWith('bots.groupChat.composer.sendFailed');
    });
    expect(restoreFiles).not.toHaveBeenCalled();
  });

  it('hides Edit while keeping Retry on failed standalone sticker bubbles and disables trigger during voice dictation', () => {
    const failedStickerOutbox: BotGroupOutboxEntry = {
      input: {
        groupId: 'g1',
        text: '',
        mentions: { all: false, botIds: [] },
        clientId: 'sticker-c1',
      },
      signature: 'sig',
      draft: '',
      tracked: [],
      quote: null,
      files: [{
        id: 'f-1',
        name: 'wave.gif',
        path: 'clipboard://sticker-s1',
        ext: '.gif',
        size: 128,
        category: 'image',
        mimeType: 'image/gif',
        url: `cindy-media://blobs/${'b'.repeat(64)}.gif`,
        originalName: 'wave.gif',
      }],
      attachmentScope: 'bot-group:g1',
      attachments: [{
        id: 'f-1',
        name: 'wave.gif',
        category: 'image',
        mimeType: 'image/gif',
        size: 128,
        url: `cindy-media://blobs/${'b'.repeat(64)}.gif`,
        path: null,
      }],
      createdAt: 1000,
      status: 'failed',
      retryable: true,
      errorKey: 'bots.groupChat.composer.sendFailed',
      after: 0,
      entryRevision: 1,
    };

    render(
      <Tooltip.Provider>
        <BotGroupTimelineItem
          message={{
            ...pendingBotGroupMessage({
              clientId: failedStickerOutbox.input.clientId,
              text: '',
              mentions: { all: false, botIds: [] },
              attachments: [...failedStickerOutbox.attachments],
              quote: null,
              createdAt: 1000,
              afterSequence: 0,
            }),
            outbox: failedStickerOutbox,
          }}
          authorName="Me"
          members={MEMBERS}
          mentionLabels={[]}
          locale="en-US"
          continued={false}
          shareScope="bot-group:g1"
          sharing={false}
          onChanged={vi.fn()}
          pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        />
      </Tooltip.Provider>,
    );

    expect(screen.queryByRole('button', { name: 'bots.groupChat.outbox.edit' })).toBeNull();
    expect(screen.getByRole('button', { name: 'bots.retry' })).toBeTruthy();

    mocks.voiceBusy = true;
    render(
      <Tooltip.Provider>
        <BotGroupComposer
          groupId="g1"
          draftKey="bot-group:g1"
          attachmentScope="bot-group:g1"
          members={MEMBERS}
          running={false}
        />
      </Tooltip.Provider>,
    );
    expect((screen.getByRole('button', { name: 'bots.groupChat.stickers.buttonLabel' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
