import { createDatabaseSizeWarningSettingsStore } from '../../../desktop/src/main/database-size-warning-settings-core.js';
import { collectDatabaseSizeWarningStatus } from '../../../desktop/src/main/database-size-warning-status.js';
import { createHostMediaReaders } from './cindy-media.js';
import type { DatabaseSizeWarningDeps } from './database-size-warning.js';
import type { HostIpcHandlerContext } from './index.js';
import { createOwnerLocationReaders, type OwnerLocationReadsDeps } from './owner-location-reads.js';

type StorageContext = Pick<HostIpcHandlerContext, 'owner' | 'signal'>;

export function createWebStorageReads(deps: OwnerLocationReadsDeps, database: DatabaseSizeWarningDeps) {
  const { locations } = createOwnerLocationReaders(deps);
  const media = createHostMediaReaders(database);
  const warning = createDatabaseSizeWarningSettingsStore(database);
  return {
    database({ owner, signal }: StorageContext) {
      signal.throwIfAborted();
      if (!owner.dataOwnerId || database.getCurrentUserId() !== owner.dataOwnerId) throw new Error('OWNER_CHANGED');
      return collectDatabaseSizeWarningStatus(database);
    },
    warning() {
      const settings = warning.inspect();
      if (settings.status !== 'ready') throw new Error('SETTINGS_UNAVAILABLE');
      return { ...settings.value, isCustomized: settings.isCustomized, defaultThresholdGiB: settings.defaults.thresholdGiB };
    },
    media: media.stats,
    dialogue: (ctx: StorageContext) => locations.dialogue([], ctx),
    buddy: (ctx: StorageContext) => locations.buddy([], ctx),
    projects: (ctx: StorageContext) => locations.projects([], ctx),
    exports: (ctx: StorageContext) => locations.exports([], ctx),
  };
}
