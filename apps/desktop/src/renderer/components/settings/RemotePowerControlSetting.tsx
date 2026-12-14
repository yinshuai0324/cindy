import { useTranslation } from 'react-i18next';
import { Switch } from '@/components/ui/switch';
import { useRemotePowerControlSetting } from '@/hooks/useRemotePowerControlSetting';
import { remoteControlSettings } from './RemoteControlSection.settings-search';

export function RemotePowerControlSetting() {
  const { t } = useTranslation();
  const { remotePowerControlEnabled, setRemotePowerControlEnabled } = useRemotePowerControlSetting();
  const headless = '__CINDY_HOST_WEB__' in window && window.__CINDY_HOST_WEB__ === true;

  if (!window.electronAPI?.deviceLink?.setRemotePowerControlEnabled) return null;
  if (window.electronAPI.hostSettings?.hostOwned === true) return null;

  return (
    <section
      id={remoteControlSettings.remotePowerControl.targetId}
      aria-label={t(remoteControlSettings.remotePowerControl.titleKey)}
      className="flex items-center justify-between gap-4 rounded-lg bg-[var(--settings-input-bg)] p-3"
    >
      <div className="flex flex-col gap-1">
        <p className="text-13 font-medium text-[var(--text-primary)]">
          {t(remoteControlSettings.remotePowerControl.titleKey)}
        </p>
        <p className="text-12 text-[var(--text-tertiary)]">
          {headless ? t('settings.devices.hostPowerUnavailable') : t(remoteControlSettings.remotePowerControl.descriptionKey)}
        </p>
      </div>
      <Switch
        data-setting-id={remoteControlSettings.remotePowerControl.id}
        aria-label={t(remoteControlSettings.remotePowerControl.titleKey)}
        checked={remotePowerControlEnabled}
        disabled={headless}
        onCheckedChange={(next) => void setRemotePowerControlEnabled(next)}
      />
    </section>
  );
}
