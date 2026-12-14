import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import type { PluginMarketApi } from '../../../desktop/src/main/plugin-market/api.js';
import { SkillhubMarketService, type SkillhubMarketFetcher } from '../../../desktop/src/main/skillhub/marketService.js';
import type { HostAuxiliaryModels } from '../agent/auxiliary-models.js';
import { readHostMemorySettings } from '../agent/memory-settings.js';
import type { HostProviderCatalogAssemblyPorts } from '../assembly/provider-catalog.js';
import type { HostIpcHandlerContext } from './index.js';
import type { MakerBinaryVersionDeps } from './maker-binary-version.js';
import { codexCompactionWire } from './maker-compaction.js';
import { createMemoryEntryServiceFactory, type MakerMemoryEntriesDeps } from './maker-memory-entries.js';
import { subagentSettingsWire } from './maker-model-settings.js';

type Context = Pick<HostIpcHandlerContext, 'owner' | 'signal'>;

interface SettingsPorts extends MakerMemoryEntriesDeps, MakerBinaryVersionDeps {
  installed(): Array<{ name: string; description?: string; version: string }>;
  profileDir: string;
  catalog: Pick<HostProviderCatalogAssemblyPorts, 'listPresets' | 'getModelRegistry'>;
  auxiliary: Pick<HostAuxiliaryModels['ipc'], 'readSettings' | 'readHealth' | 'readRouteHealth'>;
  pluginMarketApi: Pick<PluginMarketApi, 'catalog'>;
  skillhubMarketFetch(ctx: Context): SkillhubMarketFetcher;
  localSkills(ownerId: string): Promise<Array<{ name: string; description?: string }>>;
  piPackages(): unknown;
  duplicates(): unknown;
}

function ownerId(ctx: Context) {
  ctx.signal.throwIfAborted();
  if (!ctx.owner.dataOwnerId) throw new Error('OWNER_CHANGED');
  return ctx.owner.dataOwnerId;
}

function search(query?: string | null) {
  return query?.trim().slice(0, 100) || undefined;
}

export function createWebSettingsReads(ports: SettingsPorts) {
  const memory = createMemoryEntryServiceFactory(ports.memoryEntries);
  return {
    installed: () => ({ items: ports.installed(), nextCursor: null }),
    async version(ctx: Context, kind: string) {
      if (kind !== 'codex' && kind !== 'claude-code' && kind !== 'pi') throw new Error('INVALID_AGENT');
      const result = await ports.readHarnessVersion(kind, false, ctx.signal);
      return { ...result, binaryPath: null };
    },
    codexCompaction: codexCompactionWire,
    piPackages: ports.piPackages,
    duplicates: ports.duplicates,
    providerPresets: () => ({ presets: ports.catalog.listPresets(), modelRegistry: ports.catalog.getModelRegistry() }),
    subagents: () => subagentSettingsWire(true),
    auxiliary: () => ports.auxiliary.readSettings(),
    auxiliaryHealth: () => ports.auxiliary.readHealth(),
    auxiliaryRoute: () => ports.auxiliary.readRouteHealth(),
    memory(ctx: Context) {
      const id = ownerId(ctx);
      const settings = readHostMemorySettings(ownerScopedPath(ports.profileDir, id), id);
      if (!settings) throw new Error('SETTINGS_UNAVAILABLE');
      return settings;
    },
    memoryScopes: (ctx: Context) => memory(ctx, 'read').scopes(),
    memoryList: (ctx: Context, scope: string, query?: string) => memory(ctx, 'read').list(scope, query),
    memoryEntry: (ctx: Context, scope: string, filename: string) => memory(ctx, 'read').read(scope, filename),
    async localSkills(ctx: Context) {
      return { items: await ports.localSkills(ownerId(ctx)), nextCursor: null };
    },
    async skills(ctx: Context, query?: string, cursor?: string) {
      if (cursor != null && !/^[1-9]\d{0,5}$/.test(cursor)) throw new Error('INVALID_CURSOR');
      const market = new SkillhubMarketService({ fetch: ports.skillhubMarketFetch(ctx) });
      const page = await market.listMarket({ q: search(query), scope: 'market', limit: 24, cursor: cursor || undefined });
      return { items: page.items.map(({ name, description }) => ({ name, description })), nextCursor: page.nextCursor };
    },
    async plugins(_ctx: Context, query?: string, cursor?: string) {
      const page = await ports.pluginMarketApi.catalog({ scope: 'public', query: search(query), limit: 24, cursor, counts: false });
      return {
        items: page.plugins.map(({ name, description, currentRelease }) => ({ name, description, version: currentRelease.version })),
        nextCursor: page.nextCursor,
      };
    },
  };
}
