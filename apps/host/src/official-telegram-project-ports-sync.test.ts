import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.js';
import { projectAliases, recentWorkdirs } from '../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath } from '../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../desktop/src/main/localDb/startupCore.js';
import { imChatProjectDefaults } from '../../desktop/src/main/im/shared/chatOverrides.js';
import { writeImChatSettings } from '../../desktop/src/main/im/shared/chatSettingsStore.js';
import { getImProjectPorts, syncImProjectWorkspaces } from '../../desktop/src/main/im/shared/imProjectPorts.js';
import { bindImRuntimePorts } from '../../desktop/src/main/im/shared/runtimePorts.js';
import { getSharedProjectPref, setSharedProjectPref } from '../../desktop/src/main/hook-control/sharedProjectPrefs.js';
import { IM_DEFAULT_SETTINGS } from '../../desktop/src/shared/imDefaultSettings.js';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { HOST_PREVIEW_OFFICIAL_SETTINGS_FILE } from './official-settings-file.js';
import { createHostOfficialTelegramRuntime } from './official-telegram-runtime.js';
import { hostRuntimeLayout } from './runtime-layout.mjs';

type RuntimePorts = Parameters<typeof createHostOfficialTelegramRuntime>[0];

async function createProjectSyncFixture(
  t: TestContext, ownerId: string, options: { initialAliases?: readonly string[]; alias: string },
) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'official-project-ports-sync-')));
  let closeRuntime: (() => Promise<void>) | undefined;
  let restorePorts: (() => void) | undefined;
  let closeDatabase: (() => void) | undefined;
  t.after(async () => {
    try {
      await closeRuntime?.();
    } finally {
      restorePorts?.();
      closeDatabase?.();
      fs.rmSync(profile, { recursive: true, force: true });
    }
  });
  configureHostOwner({ userDataDir: profile, ownerId });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, ownerId);
  closeDatabase = () => {
    clearCurrentDbClient(client);
    opened.db.close();
  };
  const ownerRoot = ownerScopedUserDataPath();
  const projectDir = path.join(profile, 'project-alpha');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(ownerRoot, { recursive: true });
  const now = Date.now();
  await client.drizzle.insert(recentWorkdirs).values({ path: projectDir, lastUsedAt: now });
  await client.drizzle.insert(projectAliases).values({ projectKey: `local:${projectDir}`, alias: options.alias, updatedAt: now });
  const workspaces = Object.fromEntries((options.initialAliases ?? []).map(alias => [alias, projectDir]));
  fs.writeFileSync(path.join(ownerRoot, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE), JSON.stringify({
    version: 2, urlOverride: null, workspaces, accounts: {},
  }));
  restorePorts = bindImRuntimePorts({ readDefaults: () => structuredClone(IM_DEFAULT_SETTINGS) } as never);
  const stamp = getActiveDataOwnerPushStamp();
  const hiddenProjects: string[] = [];
  const runtime = createHostOfficialTelegramRuntime({
    owner: { client }, ownerRoot, isCurrent: () => getActiveDataOwnerPushStamp().ownerGeneration === stamp.ownerGeneration,
    assertWritable() {}, accountFingerprint: 'fixture-account', agents: [], deviceInfo: {},
    getAuthToken: async () => null, refreshAuthToken: async () => null, getTelegramUrl: () => '',
    createTransport: () => ({ send: () => false, close() {}, connect() {} }),
    input: { profileHoldGeneration: () => 0 }, readHiddenProjects: () => hiddenProjects, listProviders: async () => [],
    publish() {}, isBusyForArchive: () => false,
  } as unknown as RuntimePorts);
  closeRuntime = () => runtime.close();
  runtime.start();
  const installed = getImProjectPorts();
  assert.ok(installed);
  return { client, projectDir, runtime, installed, hiddenProjects };
}

test('the official runtime syncs owner projects into the ports with no official channel enabled', async t => {
  const { projectDir, installed } = await createProjectSyncFixture(t, 'project-ports-sync-owner', { alias: 'alpha' });
  assert.deepEqual(installed.projectWorkspaces(), {});

  await syncImProjectWorkspaces();
  assert.deepEqual(installed.projectWorkspaces(), { alpha: projectDir });

  const bot = 'cli_project_ports';
  writeImChatSettings('feishu', bot, 'oc_bound', { projectDir }, 'Bound');
  const defaults = imChatProjectDefaults('feishu', bot, 'g/oc_bound', projectDir);
  assert.ok(defaults);
  assert.equal(defaults.permissionMode, 'bypassPermissions');
});

test('renaming a project with no official channel enabled moves its shared preferences to the new alias', async t => {
  const { projectDir, installed } = await createProjectSyncFixture(t, 'project-rename-prefs-owner', {
    initialAliases: ['alpha'], alias: 'beta',
  });
  setSharedProjectPref('alpha', { permissionMode: 'plan' });
  assert.deepEqual(installed.projectWorkspaces(), { alpha: projectDir });

  await syncImProjectWorkspaces();

  assert.deepEqual(installed.projectWorkspaces(), { beta: projectDir });
  assert.equal(getSharedProjectPref('beta').permissionMode, 'plan');
  assert.equal(getSharedProjectPref('alpha').permissionMode, null);
});

test('removing a project with no official channel enabled clears its shared preferences', async t => {
  const { client, projectDir, runtime, installed } = await createProjectSyncFixture(t, 'project-remove-prefs-owner', {
    alias: 'alpha',
  });
  await syncImProjectWorkspaces();
  assert.deepEqual(installed.projectWorkspaces(), { alpha: projectDir });
  setSharedProjectPref('alpha', { permissionMode: 'plan' });
  assert.equal(getSharedProjectPref('alpha').permissionMode, 'plan');

  await client.drizzle.delete(recentWorkdirs).where(eq(recentWorkdirs.path, projectDir));
  await syncImProjectWorkspaces();
  assert.deepEqual(installed.projectWorkspaces(), {});

  runtime.officialSettings().store.setProviderEnabled('telegram', true);
  await syncImProjectWorkspaces();
  assert.equal(getSharedProjectPref('alpha').permissionMode, null);
});

for (const legacy of ['unregistered', 'missing', 'file', 'hidden']) {
  test(`a ${legacy} legacy workspace does not block other project updates`, async t => {
    const { client, projectDir, runtime, installed, hiddenProjects } = await createProjectSyncFixture(t, 'project-legacy-owner', {
      initialAliases: ['alpha'], alias: 'beta',
    });
    if (legacy === 'hidden') hiddenProjects.push(`local:${projectDir}`);
    else await client.drizzle.delete(recentWorkdirs).where(eq(recentWorkdirs.path, projectDir));
    if (legacy === 'missing' || legacy === 'file') fs.rmdirSync(projectDir);
    if (legacy === 'file') fs.writeFileSync(projectDir, '');
    const next = path.join(path.dirname(projectDir), 'newproj');
    fs.mkdirSync(next);
    await client.drizzle.insert(recentWorkdirs).values({ path: next, lastUsedAt: Date.now() });
    setSharedProjectPref('alpha', { permissionMode: 'plan' });
    writeImChatSettings('feishu', 'cli_legacy', 'oc_bound', { projectDir }, 'Bound');
    if (legacy !== 'unregistered') runtime.officialSettings().store.setProviderEnabled('telegram', true);

    await syncImProjectWorkspaces();
    assert.equal(installed.projectWorkspaces().newproj, next);
    assert.equal(runtime.officialSettings().store.get().projectCatalogMigrated, true);
    if (legacy === 'unregistered') {
      assert.deepEqual(installed.projectWorkspaces(), { beta: projectDir, newproj: next });
      assert.equal(getSharedProjectPref('beta').permissionMode, 'plan');
      assert.equal(imChatProjectDefaults('feishu', 'cli_legacy', 'g/oc_bound', projectDir)?.permissionMode, 'plan');
    } else {
      assert.deepEqual(installed.projectWorkspaces(), { newproj: next });
    }
    assert.equal(getSharedProjectPref('alpha').permissionMode, null);
    await client.drizzle.delete(recentWorkdirs).where(eq(recentWorkdirs.path, next));
    await syncImProjectWorkspaces();
    assert.equal(installed.projectWorkspaces().newproj, undefined);
  });
}
