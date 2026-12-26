import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const context = vi.hoisted(() => ({
  root: '',
  owner: 'first',
  generation: 1,
  pending: false,
  targets: [] as Array<{ channel: 'shared'; teamId: null; workspace: string; label: string }>,
  notify: (_edited: readonly string[]) => {},
}));

vi.mock('electron', () => ({ app: { getPath: () => context.root } }));
vi.mock('electron-store', async () => {
  const nodeFs = await import('node:fs');
  const nodePath = await import('node:path');
  return {
    default: class {
      private file: string;
      constructor(options: { name: string }) {
        this.file = nodePath.join(context.root, `${options.name}.json`);
      }
      private read(): Record<string, unknown> {
        try {
          return JSON.parse(
            nodeFs.readFileSync(nodePath.join(context.root, nodePath.basename(this.file)), 'utf8'),
          );
        } catch {
          return {};
        }
      }
      get(key: string, fallback?: unknown) {
        return this.read()[key] ?? fallback;
      }
      set(key: string, value: unknown) {
        nodeFs.writeFileSync(
          nodePath.join(context.root, nodePath.basename(this.file)),
          JSON.stringify({ ...this.read(), [key]: value }),
        );
      }
    },
  };
});
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
  createMakerLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../appSessionState.js', () => ({
  peekCommittedAppSession: () => ({ mode: 'cloud', dataOwnerId: context.owner, generation: context.generation }),
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: context.owner, generation: context.generation }),
  activeOwnerScopeKey: () => `${context.owner}:${context.generation}`,
  isAppSessionBoundaryPending: () => context.pending,
  dataOwnerStorageKey: (id: string) => `test-${id}`,
  ownerScopedUserDataPath: (...segments: string[]) =>
    path.join(context.root, 'owners', `test-${context.owner}`, ...segments),
}));
vi.mock('../../ownerContext.js', () => ({
  configureOwnerContext: () => {},
  ownerScopedPath: (...segments: string[]) =>
    path.join(context.root, 'owners', `test-${context.owner}`, ...segments),
  activeDataOwnerId: () => context.owner,
  hasCommittedOwner: () => true,
  isOwnerBoundaryPending: () => context.pending,
  ownerGeneration: () => context.generation,
}));
vi.mock('../../im/ownerScopedStorage.js', () => ({
  ownerScopedImUserDataPath: (...segments: string[]) =>
    path.join(context.root, 'owners', `test-${context.owner}`, ...segments),
}));
vi.mock('../../hook-control/ipc.js', () => ({
  getHostHookPreferencesContext: () => ({
    fingerprint: 'fixture',
    targets: context.targets,
    refresh() {},
    preferencesChanged() {},
  }),
  notifyHostWorkspaceProviderSourcesChanged: (edited: readonly string[]) => context.notify(edited),
}));
vi.mock('../catalog.js', () => ({
  readSettingsModelCatalog: async () => ({
    providers: [
      { id: 'user-choice', name: 'User Choice', connected: true, suspended: false, modelDiscoveryFailure: false },
    ],
    assertCurrent() {},
  }),
}));
vi.mock('../additionalModels.js', () => ({
  captureSettingsModelGuard: () => () => {},
}));

import { configureAdditionalNativeOperations } from '../additionalRuntime.js';
import { getHostSettings, updateHostSettings } from '../index.js';
import { nativeWorkspaceProviderSettings } from '../additionalWorkspaceProviders.js';
import { adoptReadyChannels } from '../../hook-control/sharedProjectPrefs.js';
import { noteSharedPrefEdited } from '../../hook-control/workspacePrefsStore.js';
import type { HostSettingsDomain } from '../../../shared/hostSettings.js';

const caller = { id: 'test-session', assertCurrent() {} };
const ownerRoot = () => path.join(context.root, 'owners', `test-${context.owner}`);
const prefsFile = () => path.join(ownerRoot(), 'hook-workspace-prefs.json');
const sourceFile = () => path.join(ownerRoot(), 'hook-workspace-provider-source.json');
const routeId = (workspace: string) =>
  createHash('sha256').update(JSON.stringify(['shared', null, workspace])).digest('base64url');

function seedTelegramOwnedWithPendingFeishu() {
  fs.mkdirSync(ownerRoot(), { recursive: true });
  fs.writeFileSync(
    prefsFile(),
    JSON.stringify({
      version: 1,
      migrated: { telegram: true, feishu: true },
      sharedAdopted: { telegram: true },
      sharedOrigin: { alpha: 'telegram' },
      entries: [
        {
          channel: 'shared', teamId: null, workspace: 'alpha', model: 'tg-model',
          effort: 'high', agentKind: 'codex', permissionMode: 'ask',
        },
        {
          channel: 'telegram', teamId: null, workspace: 'alpha', model: 'tg-model',
          effort: 'high', agentKind: 'codex', permissionMode: 'ask', dirty: false,
        },
        {
          channel: 'feishu', teamId: null, workspace: 'alpha', model: 'fs-model',
          effort: 'low', agentKind: 'claude-code', permissionMode: 'default', dirty: false,
        },
      ],
    }),
  );
  fs.writeFileSync(
    sourceFile(),
    JSON.stringify({
      entries: [
        { channel: 'telegram', teamId: null, workspace: 'alpha', providerId: 'tg-prov' },
        { channel: 'shared', teamId: null, workspace: 'alpha', providerId: 'tg-prov' },
        { channel: 'feishu', teamId: null, workspace: 'alpha', providerId: 'fs-prov' },
      ],
    }),
  );
}

async function settingsRequest(domain: HostSettingsDomain, values: { set?: Record<string, unknown>; clear?: string[] }) {
  const state = await getHostSettings(caller, domain);
  if (state.status !== 'ready' || !('operationId' in state)) throw new Error(`Not ready: ${domain}`);
  return { domain, expectedRevision: state.revision, operationId: state.operationId, ...values };
}

beforeEach(() => {
  context.root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-provider-recovery-'));
  context.owner = 'first';
  context.generation += 1;
  context.pending = false;
  context.targets = [{ channel: 'shared', teamId: null, workspace: 'alpha', label: 'alpha' }];
  context.notify = (edited) => {
    for (const workspace of edited) noteSharedPrefEdited(workspace);
  };
  configureAdditionalNativeOperations({ imWorkspaceProviders: nativeWorkspaceProviderSettings } as never);
  vi.clearAllMocks();
});

afterEach(() => {
  fs.rmSync(context.root, { recursive: true, force: true });
});

describe('workspace provider settings commit recovery', () => {
  it('keeps the manually chosen shared route when prefs publication fails before another channel adoption', async () => {
    seedTelegramOwnedWithPendingFeishu();
    const originalRename = fs.renameSync;
    let sourceWritten = false;
    const deny = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === sourceFile()) sourceWritten = true;
      if (sourceWritten && to === prefsFile()) {
        throw Object.assign(new Error('write denied'), { code: 'EACCES' });
      }
      return originalRename(from, to);
    });
    try {
      await updateHostSettings(
        caller,
        await settingsRequest('imWorkspaceProviders', {
          set: { entries: [{ workspaceId: routeId('alpha'), providerId: 'user-choice' }] },
        }),
      );
    } finally {
      deny.mockRestore();
    }

    expect(fs.existsSync(prefsFile())).toBe(true);
    adoptReadyChannels();

    const prefs = JSON.parse(fs.readFileSync(prefsFile(), 'utf8')) as {
      sharedOrigin?: Record<string, string>;
      entries: Array<{ channel: string; workspace: string; model: string | null }>;
    };
    const sources = JSON.parse(fs.readFileSync(sourceFile(), 'utf8')) as {
      entries: Array<{ channel: string; workspace: string; providerId: string }>;
    };
    expect(prefs.entries.find((entry) => entry.channel === 'shared' && entry.workspace === 'alpha')?.model).toBe('tg-model');
    expect(prefs.sharedOrigin?.alpha).toBe('edited');
    expect(sources.entries.find((entry) => entry.channel === 'shared' && entry.workspace === 'alpha')?.providerId).toBe('user-choice');
  });
});
