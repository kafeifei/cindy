import { findCatalogModel, isModelDisabled, isProviderDisabled, remoteProviderDisableKey, type AgentKind, type CatalogModel, type ModelDisableOverrides, type ProviderView } from '@cindy/model-providers';
import type { ModelGroupAgentKind } from '../../shared/modelGroups.js';
import {
  isHostModelXaiSubscription,
  isPluginEngineModelDisabled,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
  pluginEngineProviderId,
  stripXaiSubscriptionModelPrefix,
  xaiSubscriptionModelAliases,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';

const HOST_ROUTED_AGENTS: readonly AgentKind[] = ['codex', 'pi', 'claude-code'];

function stripHostModelPrefix(modelId: string, hostProviderId: string, isXai: boolean): string {
  const trimmed = modelId.trim();
  if (isXai) return stripXaiSubscriptionModelPrefix(trimmed, hostProviderId);
  if (trimmed.startsWith(`${hostProviderId}/`)) return trimmed.slice(hostProviderId.length + 1);
  if (hostProviderId.startsWith('custom:')) {
    const storedId = hostProviderId.slice('custom:'.length);
    if (storedId && trimmed.startsWith(`${storedId}/`)) return trimmed.slice(storedId.length + 1);
  }
  return trimmed;
}

export type ModelGroupPluginSourceView = Pick<PluginEngineView, 'providerId' | 'name' | 'suspended' | 'models' | 'disabledModels' | 'defaultModelAllowed'>;

export interface ModelGroupSourceIdentity {
  agentKind: ModelGroupAgentKind;
  providerId: string;
  model: string;
  agentDeviceId?: string | null;
}

export type ModelGroupSourceStatus =
  | { kind: 'unknown' | 'normal' }
  | { kind: 'disabled'; reason: 'suspended' | 'removed' | 'model-disabled'; sourceName: string; modelName?: string };

export type ModelGroupSourceStatusQuery = (source: ModelGroupSourceIdentity) => ModelGroupSourceStatus;

let deletedCustomProviders = { scope: '', version: 0, entries: new Map<string, { name: string; agents: readonly string[]; version: number }>() };

export function recordModelGroupCustomProviderDeletion(
  scope: string,
  providerId: string,
  name: string,
  agents: readonly string[],
): void {
  if (deletedCustomProviders.scope !== scope) deletedCustomProviders = { scope, version: 0, entries: new Map() };
  const version = ++deletedCustomProviders.version;
  deletedCustomProviders.entries.set(providerId, { name, agents, version });
}

export function clearModelGroupCustomProviderDeletion(scope: string, providerId: string): void {
  if (deletedCustomProviders.scope === scope) deletedCustomProviders.entries.delete(providerId);
}

export function modelGroupCustomProviderDeletionVersion(scope: string): number {
  return deletedCustomProviders.scope === scope ? deletedCustomProviders.version : 0;
}

export function readModelGroupCustomProviderDeletions(
  scope: string,
  snapshot?: { views: readonly ProviderView[]; deletionVersion: number },
) {
  if (deletedCustomProviders.scope === scope && snapshot) {
    for (const view of snapshot.views) {
      const marker = deletedCustomProviders.entries.get(view.id);
      if (marker && view.removed !== true && snapshot.deletionVersion >= marker.version) {
        deletedCustomProviders.entries.delete(view.id);
      }
    }
  }
  return new Map(deletedCustomProviders.scope === scope ? deletedCustomProviders.entries : undefined);
}

export function modelGroupSourceStatus(
  source: ModelGroupSourceIdentity,
  views: readonly ProviderView[],
  plugins: readonly ModelGroupPluginSourceView[],
  access: ModelDisableOverrides,
  deletions?: ReadonlyMap<string, { name: string; agents: readonly string[] }>,
): ModelGroupSourceStatus {
  const { agentDeviceId, agentKind, model } = source;
  if (agentDeviceId && isProviderShareAgentDeviceId(agentDeviceId)) return { kind: 'unknown' };
  const providerId = source.providerId.trim();
  const configuredProviderId = agentDeviceId ? remoteProviderDisableKey(agentDeviceId, providerId) : providerId;
  const agent = agentKind === 'cc' ? 'claude-code' : agentKind;
  const hostProviderId = agent === 'acp' && !agentDeviceId
    ? pluginEngineHostProviderIdFromProviderId(providerId)
    : null;
  if (hostProviderId) {
    const pluginKey = pluginEngineKeyFromProviderId(providerId);
    const engine = pluginKey
      ? plugins.find(item => item.providerId === pluginEngineProviderId(pluginKey))
      : undefined;
    if (engine?.suspended === true) {
      return { kind: 'disabled', reason: 'suspended', sourceName: engine.name };
    }
    const view = views.find(item => item.id === hostProviderId);
    const deleted = !view ? deletions?.get(hostProviderId) : undefined;
    if (deleted) return { kind: 'disabled', reason: 'removed', sourceName: deleted.name };
    const sourceName = view?.name ?? hostProviderId;
    if (view?.removed === true) return { kind: 'disabled', reason: 'removed', sourceName };
    if (isProviderDisabled(access, hostProviderId) || isProviderDisabled(access, configuredProviderId) || view?.suspended === true) {
      return { kind: 'disabled', reason: 'suspended', sourceName };
    }
    const trimmedModel = model.trim();
    const isXai = isHostModelXaiSubscription(hostProviderId, view);
    const stripped = stripHostModelPrefix(trimmedModel, hostProviderId, isXai);
    const entries: CatalogModel[] = [];
    if (view) {
      if (hostProviderId.startsWith('byok-')) {
        const byok = view.byokPluginModels?.find(item => item.id === trimmedModel);
        if (byok) entries.push(byok);
        const claude = view.models['claude-code']?.find(item => item.id === trimmedModel);
        if (claude) entries.push(claude);
      } else {
        for (const hostAgent of HOST_ROUTED_AGENTS) {
          if (view.routing?.[hostAgent]?.disabled) continue;
          const matched = findCatalogModel(view, trimmedModel, hostAgent, { exact: true })
            ?? view.models[hostAgent]?.find(item =>
              item.id === trimmedModel || stripHostModelPrefix(item.id, hostProviderId, isXai) === stripped,
            );
          if (matched) entries.push(matched);
        }
      }
    }
    const accessModelIds = new Set<string>([
      trimmedModel,
      stripped,
      ...(isXai ? xaiSubscriptionModelAliases(trimmedModel, hostProviderId) : []),
      ...entries.map(item => item.id),
    ]);
    const disabledInAccess = [...accessModelIds].some(id => id && isModelDisabled(access, hostProviderId, id));
    const allEntriesDisabled = entries.length > 0 && entries.every(item => item.disabled === true);
    if (disabledInAccess || allEntriesDisabled) {
      return {
        kind: 'disabled',
        reason: 'model-disabled',
        sourceName,
        modelName: entries[0]?.name ?? model,
      };
    }
    return { kind: engine && entries.length > 0 ? 'normal' : 'unknown' };
  }
  const engine = agent === 'acp' ? plugins.find(item => item.providerId === providerId) : undefined;
  const view = agent !== 'acp' ? views.find(item => item.id === providerId && item.agents.includes(agent)) : undefined;
  const deleted = !agentDeviceId && !view ? deletions?.get(providerId) : undefined;
  if (deleted && deleted.agents.includes(agent)) return { kind: 'disabled', reason: 'removed', sourceName: deleted.name };
  const sourceName = engine?.name ?? view?.name ?? providerId;
  if (view?.removed === true) return { kind: 'disabled', reason: 'removed', sourceName };
  if (isProviderDisabled(access, configuredProviderId) || view?.suspended === true || engine?.suspended === true) {
    return { kind: 'disabled', reason: 'suspended', sourceName };
  }
  const entry = view && agent !== 'acp' ? findCatalogModel(view, model, agent, { exact: true }) : undefined;
  if (entry?.disabled === true || isModelDisabled(access, configuredProviderId, model)
    || (entry && isModelDisabled(access, configuredProviderId, entry.id))
    || (model === PLUGIN_ENGINE_DEFAULT_MODEL && engine?.defaultModelAllowed === false)
    || isPluginEngineModelDisabled(model, engine?.disabledModels?.map(item => item.id))) {
    return { kind: 'disabled', reason: 'model-disabled', sourceName,
      modelName: entry?.name ?? engine?.disabledModels?.find(item => item.id === model)?.displayName ?? model };
  }
  return { kind: entry || engine?.models.some(item => item.id === model) ? 'normal' : 'unknown' };
}
