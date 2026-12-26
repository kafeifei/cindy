import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { app, dialog } from 'electron';
import { normalizeBinaryVersion, readBinaryVersionOutput } from './binary-version-probe.js';
import { systemRuntimeVersionSupportsPin } from './linux-runtime-fallback.js';
import { configuredEngineRoot } from './managed-root.js';
import { t } from '../i18n.desktop.js';

type Kind = 'claude-code' | 'codex';
interface Selection { binary: string; identity: string; version: string }
const pending = new Map<Kind, symbol>();
const active = new Map<Kind, Selection | undefined>();
const settings = (kind: Kind) => path.join(app.getPath('userData'), 'local-' + kind + '.json');

function read(kind: Kind): Selection | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(settings(kind), 'utf8'));
    if (typeof value.binary === 'string' && typeof value.version === 'string' &&
      typeof value.identity === 'string') return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
  }
  console.warn('Invalid local engine selection', kind);
  return { binary: '', identity: '', version: '' };
}

function identity(binary: string): string {
  if (!/^[a-z]:[\\/][^:]*\.exe$/i.test(binary)) throw new Error('Invalid executable');
  fs.accessSync(binary, fs.constants.X_OK);
  const file = fs.statSync(binary, { bigint: true });
  if (!file.isFile()) throw new Error('Invalid executable');
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':');
}

function compatible(kind: Kind, output: string): boolean {
  const match = kind === 'codex' ? /^codex-cli (\S+)$/.exec(output) : /^(\S+) \(Claude Code\)$/.exec(output);
  return !!match && !!normalizeBinaryVersion(match[1]) && systemRuntimeVersionSupportsPin(kind, match[1]);
}

function valid(kind: Kind, selected: Selection): boolean {
  try {
    return compatible(kind, selected.version) && identity(selected.binary) === selected.identity;
  } catch {
    return false;
  }
}

// Keep the running source stable until restart, including during background updates.
export function localEngine(kind: Kind | 'pi'): Selection | null | undefined {
  if (process.platform !== 'win32' || kind === 'pi') return;
  if (!active.has(kind)) active.set(kind, read(kind));
  const selected = active.get(kind);
  return selected && !valid(kind, selected) ? null : selected;
}

export async function windowsSource(kind: Kind, action: 'get' | 'choose' | 'reset', initial = false) {
  if (process.platform !== 'win32' || (kind !== 'codex' && kind !== 'claude-code') ||
    !['get', 'choose', 'reset'].includes(action)) throw new Error('Invalid source request');
  localEngine(kind);
  const file = settings(kind);
  if (action === 'reset') {
    pending.delete(kind);
    fs.rmSync(file, { force: true });
  } else if (action === 'choose') {
    const name = kind === 'codex' ? 'Codex' : 'Claude Code';
    const binary = dialog.showOpenDialogSync({
      title: name + ' — ' + t('settings.about.storage.localEngine'),
      properties: ['openFile'], filters: [{ name, extensions: ['exe'] }],
    })?.[0];
    if (binary) {
      for (const root of [app.getPath('userData'), configuredEngineRoot()].filter(Boolean)) {
        const relative = path.win32.relative(root, binary);
        if (/^(claude-code|codex-package|agent-runtime|agent-binary-downloads)\\/i.test(relative)) {
          throw new Error('Managed executable');
        }
      }
      const request = Symbol();
      pending.set(kind, request);
      const before = identity(binary);
      const version = await readBinaryVersionOutput(binary);
      if (pending.get(kind) !== request) throw new Error('Selection superseded');
      const selected = { binary, identity: before, version };
      if (!valid(kind, selected)) throw new Error('Incompatible executable');
      const temp = file + '.' + randomUUID();
      try {
        fs.writeFileSync(temp, JSON.stringify(selected), { flag: 'wx' });
        fs.renameSync(temp, file);
      } finally {
        fs.rmSync(temp, { force: true });
      }
    }
  }
  const selected = read(kind);
  if (initial) active.set(kind, selected);
  return { path: selected?.binary ?? '', invalid: !!selected && !valid(kind, selected) };
}
