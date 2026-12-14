import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BOT_GROUP_STICKER_MAX_BYTES,
  BOT_GROUP_STICKER_MAX_COUNT,
  type BotGroupSticker,
  type BotGroupStickerErrorCode,
  type BotGroupStickerMimeType,
} from '@cindy/maker-shared/host-ipc-registry';
import { Plus, Smile, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

const MAX_MB = Math.round(BOT_GROUP_STICKER_MAX_BYTES / (1024 * 1024));
const ACCEPT_STICKER_TYPES = 'image/png,image/gif,image/webp,.png,.gif,.webp';

function resolveStickerMimeType(file: File): BotGroupStickerMimeType | null {
  if (file.type === 'image/png' || file.type === 'image/gif' || file.type === 'image/webp') {
    return file.type;
  }
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function stickerApi() {
  return typeof window === 'undefined' ? undefined : window.electronAPI?.maker?.botGroupStickers;
}

export function BotGroupStickerPicker({
  disabled = false,
  onSelect,
  onReturnFocus,
}: {
  disabled?: boolean;
  onSelect: (sticker: BotGroupSticker) => void;
  onReturnFocus?: () => void;
}) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const [open, setOpen] = useState(false);
  const [stickers, setStickers] = useState<BotGroupSticker[]>([]);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const focusComposerOnCloseRef = useRef(false);
  const loadedOwnerRef = useRef(getDataOwnerGeneration());

  const showError = useCallback(
    (code?: BotGroupStickerErrorCode, fallbackKey = 'bots.groupChat.stickers.addFailed') => {
      if (code === 'UNSUPPORTED_TYPE' || code === 'INVALID_IMAGE') {
        toast.error(tRef.current('bots.groupChat.stickers.unsupportedType'));
        return;
      }
      if (code === 'FILE_TOO_LARGE') {
        toast.error(tRef.current('bots.groupChat.stickers.tooLarge', { max: MAX_MB }));
        return;
      }
      if (code === 'LIMIT_REACHED') {
        toast.error(tRef.current('bots.groupChat.stickers.limitReached', { max: BOT_GROUP_STICKER_MAX_COUNT }));
        return;
      }
      toast.error(tRef.current(fallbackKey));
    },
    [],
  );

  const loadStickers = useCallback(async () => {
    const api = stickerApi();
    if (!api) return;
    const owner = getDataOwnerGeneration();
    if (!isDataOwnerGenerationCurrent(loadedOwnerRef.current)) {
      loadedOwnerRef.current = owner;
      setStickers([]);
    }
    setLoading(true);
    try {
      const result = await api.list();
      if (!isDataOwnerGenerationCurrent(owner)) return;
      loadedOwnerRef.current = owner;
      if (result.ok) {
        setStickers(result.stickers);
      } else if (result.errorCode !== 'OWNER_CHANGED') {
        toast.error(tRef.current('bots.groupChat.stickers.loadFailed'));
      }
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) toast.error(tRef.current('bots.groupChat.stickers.loadFailed'));
    } finally {
      if (isDataOwnerGenerationCurrent(owner)) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadStickers();
  }, [open, loadStickers]);

  const handleFilesSelected = async (files: File[]) => {
    if (files.length === 0) return;
    const api = stickerApi();
    if (!api) {
      toast.error(t('bots.groupChat.stickers.addFailed'));
      return;
    }
    const owner = getDataOwnerGeneration();
    setUploading(true);
    try {
      for (const file of files) {
        const mimeType = resolveStickerMimeType(file);
        if (!mimeType) {
          showError('UNSUPPORTED_TYPE');
          continue;
        }
        if (file.size <= 0) {
          showError('INVALID_IMAGE');
          continue;
        }
        if (file.size > BOT_GROUP_STICKER_MAX_BYTES) {
          showError('FILE_TOO_LARGE');
          continue;
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (!isDataOwnerGenerationCurrent(owner)) return;
        const result = await api.add({
          name: file.name,
          mimeType,
          data: bytesToBase64(bytes),
        });
        if (!isDataOwnerGenerationCurrent(owner)) return;
        if (result.ok) {
          setStickers(result.stickers);
        } else {
          if (result.errorCode !== 'OWNER_CHANGED') showError(result.errorCode);
          if (result.errorCode === 'LIMIT_REACHED' || result.errorCode === 'OWNER_CHANGED') break;
        }
      }
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) toast.error(t('bots.groupChat.stickers.addFailed'));
    } finally {
      if (isDataOwnerGenerationCurrent(owner)) setUploading(false);
    }
  };

  const handleRemove = async (id: string) => {
    const api = stickerApi();
    if (!api) return;
    const owner = getDataOwnerGeneration();
    try {
      const result = await api.remove({ id });
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (result.ok) {
        setStickers(result.stickers);
      } else if (result.errorCode !== 'OWNER_CHANGED') {
        toast.error(t('bots.groupChat.stickers.removeFailed'));
      }
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) toast.error(t('bots.groupChat.stickers.removeFailed'));
    }
  };

  const buttonLabel = t('bots.groupChat.stickers.buttonLabel');
  const atLimit = stickers.length >= BOT_GROUP_STICKER_MAX_COUNT;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tip text={buttonLabel} controlledOpen={open ? false : undefined}>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="bot-group-stickers-button"
            aria-label={buttonLabel}
            disabled={disabled}
            className={cn(
              'flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] outline-none transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-50',
              open && 'bg-[var(--surface-chip)] text-[var(--text-primary)]',
            )}
          >
            <Smile size={16} />
          </button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        className="w-72 p-3"
        onCloseAutoFocus={(event) => {
          if (!focusComposerOnCloseRef.current) return;
          focusComposerOnCloseRef.current = false;
          event.preventDefault();
          onReturnFocus?.();
        }}
      >
        <input
          ref={fileInputRef}
          data-testid="bot-group-sticker-file-input"
          type="file"
          accept={ACCEPT_STICKER_TYPES}
          multiple
          disabled={uploading}
          className="hidden"
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = '';
            void handleFilesSelected(files);
          }}
        />
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="truncate text-13 font-medium text-[var(--text-primary)]">
            {t('bots.groupChat.stickers.title')}
          </span>
          <button
            type="button"
            data-testid="bot-group-sticker-add-button"
            disabled={uploading || atLimit}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-lg px-2 text-12 font-medium text-[var(--text-secondary)] outline-none transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-50"
          >
            <Plus size={13} aria-hidden />
            <span>{t('bots.groupChat.stickers.add')}</span>
          </button>
        </div>
        {loading && stickers.length === 0 ? (
          <div className="flex h-28 items-center justify-center gap-2 text-12 text-[var(--text-tertiary)]">
            <Spinner size={14} />
            <span>{t('bots.groupChat.stickers.loading')}</span>
          </div>
        ) : stickers.length === 0 ? (
          <div className="flex flex-col items-center gap-2.5 rounded-lg border border-dashed border-[var(--border-default)] px-3 py-5 text-center">
            <p className="text-12 leading-relaxed text-[var(--text-tertiary)]">
              {t('bots.groupChat.stickers.emptyHint')}
            </p>
            <button
              type="button"
              data-testid="bot-group-sticker-empty-add"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--surface-chip)] px-3 text-12 font-medium text-[var(--text-primary)] outline-none transition-colors hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-50"
            >
              <Plus size={13} aria-hidden />
              <span>{t('bots.groupChat.stickers.addFirst')}</span>
            </button>
          </div>
        ) : (
          <div className="grid max-h-60 grid-cols-4 gap-1.5 overflow-y-auto pr-0.5">
            {stickers.map((sticker) => (
              <div
                key={sticker.id}
                className="group relative aspect-square rounded-lg border border-transparent bg-[var(--surface-elevated)] transition-colors hover:border-[var(--border-default)] hover:bg-[var(--surface-hover)]"
              >
                <button
                  type="button"
                  aria-label={t('bots.groupChat.stickers.sendLabel', { name: sticker.name })}
                  disabled={disabled}
                  onClick={() => {
                    focusComposerOnCloseRef.current = true;
                    setOpen(false);
                    onSelect(sticker);
                  }}
                  className="flex h-full w-full items-center justify-center rounded-lg p-1 outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <img
                    src={sticker.url}
                    alt={sticker.name}
                    draggable={false}
                    className="h-full w-full object-contain"
                  />
                </button>
                <button
                  type="button"
                  aria-label={t('bots.groupChat.stickers.removeLabel', { name: sticker.name })}
                  onClick={(event) => {
                    event.stopPropagation();
                    void handleRemove(sticker.id);
                  }}
                  className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)] opacity-0 outline-none transition-opacity hover:text-[var(--text-primary)] focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] group-hover:opacity-100"
                >
                  <X size={10} aria-hidden />
                </button>
              </div>
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
