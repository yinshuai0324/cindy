import { TAB_LABEL_KEY } from '@/lib/tabLabels';
import { defineSettings, type SettingsSearchModule } from './settingsSearchTypes';

export const settingsCatalogPanelSettings = defineSettings({
  plugins: {
    id: 'plugins',
    tab: 'ghosts',
    targetId: 'settings-panel-ghosts',
    titleKey: TAB_LABEL_KEY['ghosts'],
    keywordKeys: ['settings.ghosts.detail.dangerTitle', 'settings.ghosts.page.installedSection',
      'settings.ghosts.page.marketSection', 'settings.ghosts.page.search', 'skillhub.home.title', 'skillhub.home.local',
      'skillhub.home.search', 'skillhub.home.catalogFilter.public'],
    descriptionKeyForContext: ({ browser }) => browser ? 'settings.browserReadOnly' : undefined,
    sectionKey: 'settings.tabs.ghosts',
  },
});

export default {
  id: 'ghosts',
  order: 13,
  entries: Object.values(settingsCatalogPanelSettings),
} satisfies SettingsSearchModule;
