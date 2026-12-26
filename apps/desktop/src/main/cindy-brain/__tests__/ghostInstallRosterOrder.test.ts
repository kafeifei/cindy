import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { ghostInstallApprovalToken } from '../../../shared/ghost.js';
import {
  findInstalledGhostForDeliveryTarget,
  installedGhostStoragePart,
} from '../../../shared/pluginIdentity.js';
import { GhostManager, type GhostManagerOptions } from '../GhostManager.js';
import { createDesktopGhostPackageInstaller } from '../ghostPackageInstall.desktop.js';
import { obtainGhostInstallConsent } from '../ghostInstallConsent.js';
import { withGhostInstallLock } from '../ghostInstallLock.js';
import { confirmForgeOidcInstall, forgeOidcInstallConfirmFacts } from '../forgeOidcInstallConfirmBridge.js';
import { runGhostSnapshotWorkerRequest } from '../ghostSnapshotWorkerProcess.js';
import { readGhostActivityTimestampsById } from '../ghostOrderMetadata.js';
import {
  markGhostRecommendationInstalled,
  recordGhostAdded,
  recordGhostUpdated,
} from '../ghostRecommendationStore.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';
import { writeTestCindyPackage } from './cindyPackageFixture.js';

const state = vi.hoisted(() => ({ root: '' }));
vi.mock('../../appSessionState.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../appSessionState.js')>();
  return {
    ...actual,
    ownerScopedUserDataPath: (...parts: string[]) => path.join(state.root, 'owner', ...parts),
    activeOwnerScopeKey: () => 'owner',
    isAppSessionBoundaryPending: () => false,
  };
});

let directory = '';
beforeEach(async () => {
  directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-install-roster-order-')));
  state.root = path.join(directory, 'data');
});
afterEach(async () => {
  await fs.rm(directory, { recursive: true, force: true });
});

type Activity = Map<string, { installedAt?: number; updatedAt?: number }>;

async function setup() {
  const notifications: Activity[] = [];
  const options: GhostManagerOptions = {
    getRootDir: () => path.join(directory, 'plugins'),
    mutateSnapshot: async ({ parentDir, ...request }) => runGhostSnapshotWorkerRequest(request, parentDir),
    onChanged: () => {
      notifications.push(readGhostActivityTimestampsById(manager.list()));
    },
  };
  const manager = new GhostManager(options);
  const install = createDesktopGhostPackageInstaller({
    reject: rejection => { throw new Error(rejection.reason); },
    rememberAddition: instanceKey => recordGhostAdded(instanceKey),
    rememberUpdate: instanceKey => recordGhostUpdated(instanceKey),
    startIfResident: () => {},
    bindUsage: async () => {},
    warn: () => {},
  });
  const broadcastGhostsChanged = () => {
    notifications.push(readGhostActivityTimestampsById(manager.list()));
  };
  return { manager, notifications, install, broadcastGhostsChanged };
}

describe('desktop plugin install roster timestamps', () => {
  it('refreshes the installed list with the install time after a local share install', async () => {
    const { manager, notifications, install, broadcastGhostsChanged } = await setup();
    const file = await writeTestCindyPackage(path.join(directory, 'shared.cindy'), {
      schemaVersion: 3,
      minCindyVersion: '0.0.0',
      id: 'shared-example',
      name: 'Shared Example',
      version: '1.0.0',
      entry: 'main.js',
    });
    const sha256 = createHash('sha256').update(await fs.readFile(file)).digest('hex');
    const factory = createGhostProductionCallbacks<{
      installLocalPluginSharePackage: (file: string, options: Record<string, unknown>) => Promise<InstalledGhost>;
    }>({ functions: ['installLocalPluginSharePackage'] });
    const installShare = factory({
      getGhostManager: () => manager,
      captureGhostMutationOwner: () => ({ mode: 'local', dataOwnerId: 'owner', generation: 1 }),
      isSameGhostMutationOwner: () => true,
      beginGhostMutation: () => () => {},
      findInstalledGhostForDeliveryTarget,
      obtainGhostInstallConsent,
      installAndDock: install,
      withGhostInstallLock,
      rejectReservedGhostId() {},
      rejectBrokerWithoutDeclaredRedirectPort() {},
      rejectUnauthorizedTokenBroker() {},
      throwInstallError: (value: { reason: string }) => { throw new Error(value.reason); },
      throwIpcError: (code: string) => { throw new Error(code); },
      markGhostRecommendationInstalled,
      broadcastGhostsChanged,
      installedGhostStoragePart,
      log: { warn: vi.fn() },
    }).installLocalPluginSharePackage;
    const ghost = await installShare(file, {
      ghostId: 'shared-example',
      version: '1.0.0',
      sha256,
      prompt: async () => true,
      assertCurrent() {},
    });
    const key = installedGhostStoragePart(ghost);
    expect(notifications.length).toBeGreaterThan(0);
    expect(notifications.at(-1)?.get(key)?.installedAt).toEqual(expect.any(Number));
  });

  it('refreshes the installed list with the install time after a Forge install', async () => {
    const { manager, notifications, install, broadcastGhostsChanged } = await setup();
    const file = await writeTestCindyPackage(path.join(directory, 'helper.cindy'), {
      schemaVersion: 3,
      minCindyVersion: '0.0.0',
      id: 'helper',
      name: 'Helper',
      version: '1.0.0',
      entry: 'main.js',
    });
    const inspected = await manager.inspect(file, 'stored-release');
    expect('rejection' in inspected).toBe(false);
    if ('rejection' in inspected) return;
    const factory = createGhostProductionCallbacks<{
      installOrUpdateLocalGhostPackageFromForge: (
        file: string,
        options: Record<string, unknown>,
      ) => Promise<{ action: string; ghost: InstalledGhost }>;
    }>({ functions: ['installOrUpdateLocalGhostPackageFromForge'] });
    const installForge = factory({
      getGhostManager: () => manager,
      rejectReservedGhostId() {},
      rejectBrokerWithoutDeclaredRedirectPort() {},
      rejectUnauthorizedTokenBroker() {},
      getAuthState: () => ({ isAuthenticated: true, user: { membershipKind: 'personal', orgSlug: null } }),
      forgeInstallOriginForMembership: () => 'agent-forge',
      isValidPluginNamespace: () => true,
      isValidNewGhostId: () => true,
      readLocalGhostUpdateSource: () => ({ sourceChanged: false, authorizationOverrides: {} }),
      ghostInstallApprovalToken,
      obtainGhostInstallConsent,
      findInstalledGhostForDeliveryTarget,
      forgeOidcInstallConfirmFacts: () => null,
      confirmForgeOidcInstall,
      beginGhostMutation: () => () => {},
      withGhostInstallLock,
      installAndDock: install,
      updateLocalGhostPackageLocked: async () => { throw new Error('unused'); },
      markGhostRecommendationInstalled,
      broadcastGhostsChanged,
      isSameGhostMutationOwner: () => true,
      syncForgeDebugIdentityConfirmation() {},
      throwIpcError: (code: string) => { throw new Error(code); },
      log: { info() {}, warn: vi.fn() },
    }).installOrUpdateLocalGhostPackageFromForge;
    const result = await installForge(file, {
      ghostId: 'helper',
      packageSha256: inspected.packageSha256,
      mutationOwner: { mode: 'local', dataOwnerId: 'owner', generation: 1 },
      consentPrompt: async () => true,
    });
    expect(result.action).toBe('installed');
    const key = installedGhostStoragePart(result.ghost);
    expect(notifications.length).toBeGreaterThan(0);
    expect(notifications.at(-1)?.get(key)?.installedAt).toEqual(expect.any(Number));
  });
});
