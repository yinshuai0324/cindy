import { isBrowserHostClient } from '@/lib/isBrowserHostClient';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { SettingsCard, SettingsBlock } from '@/components/ui/settings-rows';

import { GhostPluginPage } from '@/features/plugin/GhostPluginPage';
import { SkillhubHomeView } from '@/features/skillhub/SkillhubHomeView';
import { LocalSkillhubStoreSync } from '@/features/skillhub/SkillhubFeatureLayout';
import { useCatalogDevice } from '@/features/plugin/useCatalogDevice';

export function SettingsCatalogPanel() {
  return isBrowserHostClient() ? <BrowserCatalog /> : <DesktopCatalog />;
}

function DesktopCatalog() {
  const [catalogTab, setCatalogTab] = useState<'plugins' | 'skills'>('plugins');
  const [skillsVisited, setSkillsVisited] = useState(false);
  const showSkills = catalogTab === 'skills' || skillsVisited;

  return (
    <div className="h-full min-h-0">
      <div className={catalogTab === 'plugins' ? 'h-full min-h-0' : 'hidden'}>
        <GhostPluginPage
          embedded
          active={catalogTab === 'plugins'}
          onSelectCatalogTab={(tab) => {
            if (tab === 'skills') setSkillsVisited(true);
            setCatalogTab(tab);
          }}
        />
      </div>
      {showSkills ? (
        <SettingsSkillsPane active={catalogTab === 'skills'} onSelectTab={setCatalogTab} />
      ) : null}
    </div>
  );
}

function SettingsSkillsPane({
  active,
  onSelectTab,
}: {
  active: boolean;
  onSelectTab: (tab: 'plugins' | 'skills') => void;
}) {
  const { device } = useCatalogDevice();
  return (
    <div className={active ? 'h-full min-h-0' : 'hidden'}>
      {!device ? <LocalSkillhubStoreSync /> : null}
      <SkillhubHomeView embedded active={active} onSelectCatalogTab={onSelectTab} />
    </div>
  );
}

type Catalog = NonNullable<Window['electronAPI']['webSettings']>['catalog'];
type CatalogTab = Parameters<Catalog>[0];
type CatalogItem = Awaited<ReturnType<Catalog>>['items'][number];

function BrowserCatalog() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<CatalogTab>('installed');
  const plugins = tab === 'installed' || tab === 'plugins';
  const sections = plugins
    ? [['installed', t('settings.ghosts.page.installedSection')], ['plugins', t('settings.ghosts.page.marketSection')]] as const
    : [['skills', t('skillhub.home.catalogFilter.public')], ['localSkills', t('skillhub.home.local')]] as const;
  return (
    <div className="flex h-full min-h-0 flex-col gap-4 pt-7">
      <div className="flex flex-wrap gap-2">
        <Button data-settings-search-action="Browse host plugins" variant={plugins ? 'cta' : 'secondary'} aria-pressed={plugins}
          onClick={() => setTab('installed')}>{t('settings.tabs.ghosts')}</Button>
        <Button data-settings-search-action="Browse host skills" variant={!plugins ? 'cta' : 'secondary'} aria-pressed={!plugins}
          onClick={() => setTab('skills')}>{t('skillhub.home.title')}</Button>
      </div>
      <p className="text-13 text-[var(--text-secondary)]">{t('settings.browserReadOnly')}</p>
      <div className="flex gap-5 border-b border-[var(--border-default)]">
        {sections.map(([key, title]) => (
          <button key={key} type="button" data-settings-search-action="Switch between host and public catalogs"
            aria-pressed={tab === key} onClick={() => setTab(key)}
            className="pb-2 text-14 font-medium text-[var(--text-secondary)] aria-pressed:border-b-2 aria-pressed:text-[var(--text-primary)]">
            {title}
          </button>
        ))}
      </div>
      <CatalogList key={tab} tab={tab} label={plugins ? t('settings.ghosts.page.search') : t('skillhub.home.search')} />
    </div>
  );
}

function CatalogList({ tab, label }: { tab: CatalogTab; label: string }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [request, setRequest] = useState<{ query: string; cursor: string | null }>({ query: '', cursor: null });
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const local = tab === 'installed' || tab === 'localSkills';
  useEffect(() => {
    let active = true;
    setStatus('loading');
    if (!request.cursor) setItems([]);
    const load = async () => {
      const api = window.electronAPI.webSettings;
      if (!api) throw new Error('SETTINGS_UNAVAILABLE');
      const page = await api.catalog(tab, request.query, request.cursor);
      if (!active) return;
      if (!Array.isArray(page?.items)) throw new Error('INVALID_CATALOG');
      setItems(previous => request.cursor ? [...previous, ...page.items] : page.items);
      setNext(page.nextCursor);
      setStatus('ready');
    };
    void load().catch(() => { if (active) setStatus('error'); });
    return () => { active = false; };
  }, [tab, request]);
  const visible = local ? items.filter(item => [item.name, item.description].join(' ').toLowerCase()
    .includes(query.trim().toLowerCase())) : items;
  return (
    <>
      <form className="flex gap-2" onSubmit={event => {
        event.preventDefault();
        if (!local) setRequest({ query: query.trim(), cursor: null });
      }}>
        <input type="search" data-settings-search-action="Search the selected catalog" aria-label={label} placeholder={label}
          value={query} maxLength={100} onChange={event => {
            setQuery(event.target.value);
            if (!local && !event.target.value) setRequest({ query: '', cursor: null });
          }}
          className="min-w-0 flex-1 rounded-xl border border-[var(--border-default)] bg-transparent px-3 py-2 text-14" />
        {!local && <Button data-settings-search-action="Submit a catalog search" type="submit" variant="secondary">{label}</Button>}
      </form>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pb-8" aria-busy={status === 'loading'}>
        {visible.length > 0 && <SettingsCard>
          {visible.map((item, index) => <SettingsBlock key={index}>
            <p className="break-words text-14 font-medium">{item.name} {item.version}</p>
            {item.description && <p className="mt-1 break-words text-13 text-[var(--text-secondary)]">{item.description}</p>}
          </SettingsBlock>)}
        </SettingsCard>}
        {status === 'ready' && !visible.length && <p role="status">{t('bots.remoteSettings.empty')}</p>}
        {status === 'loading' && <p role="status">{t('ccAgent.common.loading')}</p>}
        {status === 'error' && <Button data-settings-search-action="Retry reading this catalog" variant="secondary"
          onClick={() => setRequest({ ...request })}>{t('commonUi.retry')}</Button>}
        {status === 'ready' && next && <Button data-settings-search-action="Read the next catalog page" variant="secondary"
          onClick={() => setRequest({ ...request, cursor: next })}>{t('skillhub.home.loadMore')}</Button>}
      </div>
    </>
  );
}
