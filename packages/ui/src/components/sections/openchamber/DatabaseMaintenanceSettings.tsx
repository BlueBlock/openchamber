import React from 'react';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  SETTINGS_HELPER_CLASS,
  SETTINGS_OPTION_STACK_CLASS,
  SETTINGS_SELECT_ROW_TRIGGER_CLASS,
  SettingsCheckboxRow,
  SettingsChipGroup,
  SettingsFieldRow,
  SettingsInset,
  SettingsSection,
} from '@/components/sections/shared/SettingsSection';
import {
  readDbMaintenanceStatus,
  runDbMaintenanceCompact,
  type DbMaintenanceStatus,
} from '@/lib/dbMaintenance';
import { useI18n, type I18nKey } from '@/lib/i18n';
import { getCurrentIntlLocale } from '@/lib/i18n/intl';
import { updateDesktopSettings } from '@/lib/persistence';
import { useSessionPinnedStore } from '@/stores/useSessionPinnedStore';
import { useUIStore } from '@/stores/useUIStore';

type DbMaintenanceSettingsValues = DbMaintenanceStatus['settings'];

type MaintenancePresetId =
  | 'keep-everything'
  | 'tidy-quick-chats'
  | 'space-saver'
  | 'manual'
  | 'custom';

type NamedMaintenancePresetId = Exclude<MaintenancePresetId, 'custom'>;

interface MaintenancePresetDefinition {
  labelKey: I18nKey;
  summaryKey: I18nKey;
  values: Omit<DbMaintenanceSettingsValues, 'lastMaintenanceAt'>;
}

const PRESET_DEFINITIONS: Record<NamedMaintenancePresetId, MaintenancePresetDefinition> = {
  'keep-everything': {
    labelKey: 'settings.openchamber.dbMaintenance.preset.keepEverything',
    summaryKey: 'settings.openchamber.dbMaintenance.preset.keepEverythingSummary',
    values: {
      auto: true,
      purgeCompletedV1: true,
      sessionRetentionDays: 0,
      pruneAbandonedDays: 0,
    },
  },
  'tidy-quick-chats': {
    labelKey: 'settings.openchamber.dbMaintenance.preset.tidyQuickChats',
    summaryKey: 'settings.openchamber.dbMaintenance.preset.tidyQuickChatsSummary',
    values: {
      auto: true,
      purgeCompletedV1: true,
      sessionRetentionDays: 0,
      pruneAbandonedDays: 7,
    },
  },
  'space-saver': {
    labelKey: 'settings.openchamber.dbMaintenance.preset.spaceSaver',
    summaryKey: 'settings.openchamber.dbMaintenance.preset.spaceSaverSummary',
    values: {
      auto: true,
      purgeCompletedV1: true,
      sessionRetentionDays: 60,
      pruneAbandonedDays: 7,
    },
  },
  manual: {
    labelKey: 'settings.openchamber.dbMaintenance.preset.manual',
    summaryKey: 'settings.openchamber.dbMaintenance.preset.manualSummary',
    values: {
      auto: false,
      purgeCompletedV1: true,
      sessionRetentionDays: 0,
      pruneAbandonedDays: 0,
    },
  },
};

const NAMED_PRESET_ORDER: readonly NamedMaintenancePresetId[] = [
  'keep-everything',
  'tidy-quick-chats',
  'space-saver',
  'manual',
];

const DEFAULT_SETTINGS: DbMaintenanceSettingsValues = {
  ...PRESET_DEFINITIONS['keep-everything'].values,
  lastMaintenanceAt: null,
};

const RETENTION_DAY_OPTIONS = ['0', '30', '60', '90'] as const;
const ABANDONED_DAY_OPTIONS = ['0', '7', '14', '30'] as const;

const resolvePreset = (settings: DbMaintenanceSettingsValues): MaintenancePresetId => {
  for (const presetId of NAMED_PRESET_ORDER) {
    const candidate = PRESET_DEFINITIONS[presetId].values;
    if (
      settings.auto === candidate.auto
      && settings.purgeCompletedV1 === candidate.purgeCompletedV1
      && settings.sessionRetentionDays === candidate.sessionRetentionDays
      && settings.pruneAbandonedDays === candidate.pruneAbandonedDays
    ) {
      return presetId;
    }
  }
  return 'custom';
};

const isNamedPreset = (value: string): value is NamedMaintenancePresetId =>
  NAMED_PRESET_ORDER.includes(value as NamedMaintenancePresetId);

const formatMegabytes = (bytes: number): string => {
  const megabytes = bytes / 1_000_000;
  return new Intl.NumberFormat(getCurrentIntlLocale(), {
    style: 'unit',
    unit: 'megabyte',
    maximumFractionDigits: 1,
  }).format(megabytes);
};

const formatMaintenanceTimestamp = (timestamp: number): string => {
  return new Intl.DateTimeFormat(getCurrentIntlLocale(), {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(timestamp));
};

const extractPinnedSessionIds = (keys: ReadonlySet<string>): string[] => {
  const ids = new Set<string>();
  for (const key of keys) {
    try {
      const parsed: unknown = JSON.parse(key);
      if (Array.isArray(parsed) && typeof parsed[2] === 'string' && parsed[2].trim()) {
        ids.add(parsed[2].trim());
      }
    } catch {
      continue;
    }
  }
  return [...ids];
};

type PatchPayload = Partial<{
  dbMaintenanceAuto: boolean;
  dbPurgeCompletedV1: boolean;
  dbSessionRetentionDays: number;
  dbPruneAbandonedDays: number;
}>;

export const DatabaseMaintenanceSettings: React.FC = () => {
  const { t } = useI18n();
  const autoDeleteEnabled = useUIStore((state) => state.autoDeleteEnabled);
  const autoDeleteAfterDays = useUIStore((state) => state.autoDeleteAfterDays);
  const sessionRetentionOnlyArchived = useUIStore((state) => state.sessionRetentionOnlyArchived);
  const sessionRetentionAction = useUIStore((state) => state.sessionRetentionAction);

  const [status, setStatus] = React.useState<DbMaintenanceStatus | null>(null);
  const [isLoading, setIsLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState(false);
  const [isCompacting, setIsCompacting] = React.useState(false);
  const [customizeOpen, setCustomizeOpen] = React.useState(false);

  const loadStatus = React.useCallback((signal?: AbortSignal) => {
    return readDbMaintenanceStatus(signal)
      .then((next) => {
        if (signal?.aborted) return;
        setStatus(next);
        setLoadError(false);
      })
      .catch(() => {
        if (signal?.aborted) return;
        setLoadError(true);
      })
      .finally(() => {
        if (!signal?.aborted) {
          setIsLoading(false);
        }
      });
  }, []);

  React.useEffect(() => {
    const controller = new AbortController();
    void loadStatus(controller.signal);
    return () => {
      controller.abort();
    };
  }, [loadStatus]);

  const currentSettings = status?.settings ?? DEFAULT_SETTINGS;
  const activePreset = resolvePreset(currentSettings);
  const showCustomRules = customizeOpen || activePreset === 'custom';

  const persistPatch = React.useCallback(
    async (
      nextLocal: Partial<DbMaintenanceSettingsValues>,
      patch: PatchPayload,
    ) => {
      const previous = status;
      setStatus((current) =>
        current
          ? { ...current, settings: { ...current.settings, ...nextLocal } }
          : current,
      );
      try {
        const result = await updateDesktopSettings(patch);
        if (!result.ok) {
          throw new Error(t('settings.openchamber.dbMaintenance.statusError'));
        }
      } catch (error) {
        setStatus(previous);
        const message = error instanceof Error ? error.message : String(error);
        toast.error(message);
      }
    },
    [status, t],
  );

  const handlePresetChange = React.useCallback(
    (value: string) => {
      if (value === 'custom') {
        setCustomizeOpen(true);
        return;
      }
      if (!isNamedPreset(value)) return;
      const values = PRESET_DEFINITIONS[value].values;
      void persistPatch(values, {
        dbMaintenanceAuto: values.auto,
        dbPurgeCompletedV1: values.purgeCompletedV1,
        dbSessionRetentionDays: values.sessionRetentionDays,
        dbPruneAbandonedDays: values.pruneAbandonedDays,
      });
    },
    [persistPatch],
  );

  const handleCompactNow = React.useCallback(async () => {
    setIsCompacting(true);
    try {
      const pinnedIds = extractPinnedSessionIds(useSessionPinnedStore.getState().ids);
      const result = await runDbMaintenanceCompact(pinnedIds);
      setStatus(result);
      setLoadError(false);
      toast.success(t('settings.openchamber.dbMaintenance.toastSuccess'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(t('settings.openchamber.dbMaintenance.toastError', { message }));
      void loadStatus();
    } finally {
      setIsCompacting(false);
    }
  }, [loadStatus, t]);

  const retentionOptions = React.useMemo(
    () =>
      RETENTION_DAY_OPTIONS.map((value) => ({
        value,
        label:
          value === '0'
            ? t('settings.openchamber.dbMaintenance.retentionOff')
            : t('settings.openchamber.dbMaintenance.retentionDays', { days: value }),
        disabled: isCompacting || isLoading,
      })),
    [isCompacting, isLoading, t],
  );

  const abandonedOptions = React.useMemo(
    () =>
      ABANDONED_DAY_OPTIONS.map((value) => ({
        value,
        label:
          value === '0'
            ? t('settings.openchamber.dbMaintenance.retentionOff')
            : t('settings.openchamber.dbMaintenance.retentionDays', { days: value }),
        disabled: isCompacting || isLoading,
      })),
    [isCompacting, isLoading, t],
  );

  const selectedLabel =
    activePreset === 'custom'
      ? t('settings.openchamber.dbMaintenance.preset.custom')
      : t(PRESET_DEFINITIONS[activePreset].labelKey);

  const selectedSummary =
    activePreset === 'custom'
      ? t('settings.openchamber.dbMaintenance.preset.customSummary')
      : t(PRESET_DEFINITIONS[activePreset].summaryKey);

  const hasRetentionOverlap =
    autoDeleteEnabled
    && !sessionRetentionOnlyArchived
    && sessionRetentionAction === 'delete'
    && currentSettings.sessionRetentionDays > 0;

  const busy = (status?.activeSessionCount ?? 0) > 0;
  const unsupportedTarget = status ? !status.managed && status.messageSearch.state === 'unsupported' : true;
  const compactDisabled = isLoading || isCompacting || Boolean(status?.running) || busy || unsupportedTarget;

  const opencodeLine = status
    ? status.managed && status.opencode
      ? t('settings.openchamber.dbMaintenance.opencodeLine', {
          size: formatMegabytes(status.opencode.totalBytes),
          reclaimable: formatMegabytes(status.opencode.reclaimableBytes),
        })
      : t('settings.openchamber.dbMaintenance.opencodeExternal')
    : null;

  const searchLine = status
    ? status.messageSearch.state !== 'unsupported'
      ? t('settings.openchamber.dbMaintenance.searchLine', {
          size: formatMegabytes(status.messageSearch.totalBytes),
          reclaimable: formatMegabytes(status.messageSearch.reclaimableBytes),
        })
      : t('settings.openchamber.dbMaintenance.searchUnsupported')
    : null;

  const lastRunLine =
    currentSettings.lastMaintenanceAt !== null
      ? t('settings.openchamber.dbMaintenance.lastRun', {
          date: formatMaintenanceTimestamp(currentSettings.lastMaintenanceAt),
        })
      : t('settings.openchamber.dbMaintenance.lastRunNever');

  return (
    <SettingsSection
      settingsItem="sessions.db-maintenance"
      title={t('settings.openchamber.dbMaintenance.title')}
      description={t('settings.openchamber.dbMaintenance.description')}
      contentClassName="space-y-3"
    >
      <div className="space-y-1.5">
        <SettingsFieldRow
          settingsItem="sessions.db-maintenance-preset"
          label={t('settings.openchamber.dbMaintenance.profile')}
          info={t('settings.openchamber.dbMaintenance.profileInfo')}
        >
          <Select
            value={activePreset}
            onValueChange={handlePresetChange}
            disabled={isLoading || isCompacting}
          >
            <SelectTrigger
              className={SETTINGS_SELECT_ROW_TRIGGER_CLASS}
              aria-label={t('settings.openchamber.dbMaintenance.profile')}
            >
              <SelectValue>{selectedLabel}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {NAMED_PRESET_ORDER.map((presetId) => (
                <SelectItem key={presetId} value={presetId}>
                  {t(PRESET_DEFINITIONS[presetId].labelKey)}
                </SelectItem>
              ))}
              <SelectItem value="custom">
                {t('settings.openchamber.dbMaintenance.preset.custom')}
              </SelectItem>
            </SelectContent>
          </Select>
        </SettingsFieldRow>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className={SETTINGS_HELPER_CLASS}>{selectedSummary}</p>
          {activePreset !== 'custom' ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-settings-action="toggle-custom-rules"
              className="h-auto px-0 !font-normal text-muted-foreground hover:bg-transparent hover:text-foreground"
              onClick={() => setCustomizeOpen((current) => !current)}
            >
              {showCustomRules
                ? t('settings.openchamber.dbMaintenance.customizeHide')
                : t('settings.openchamber.dbMaintenance.customizeShow')}
            </Button>
          ) : null}
        </div>

        {hasRetentionOverlap ? (
          <p className="typography-meta text-[var(--status-warning)]">
            {t('settings.openchamber.dbMaintenance.overlapWarning', {
              days: autoDeleteAfterDays,
            })}
          </p>
        ) : null}
      </div>

      {showCustomRules ? (
        <div className="space-y-2 border-s border-edge ps-4">
          <div className={SETTINGS_OPTION_STACK_CLASS}>
            <SettingsCheckboxRow
              settingsItem="sessions.db-maintenance-auto"
              checked={currentSettings.auto}
              disabled={isLoading || isCompacting}
              onChange={(checked) => {
                void persistPatch({ auto: checked }, { dbMaintenanceAuto: checked });
              }}
              label={t('settings.openchamber.dbMaintenance.auto')}
              ariaLabel={t('settings.openchamber.dbMaintenance.auto')}
              info={t('settings.openchamber.dbMaintenance.autoInfo')}
            />
            <SettingsCheckboxRow
              settingsItem="sessions.db-purge-v1"
              checked={currentSettings.purgeCompletedV1}
              disabled={isLoading || isCompacting}
              onChange={(checked) => {
                void persistPatch({ purgeCompletedV1: checked }, { dbPurgeCompletedV1: checked });
              }}
              label={t('settings.openchamber.dbMaintenance.purgeV1')}
              ariaLabel={t('settings.openchamber.dbMaintenance.purgeV1')}
              info={t('settings.openchamber.dbMaintenance.purgeV1Info')}
            />
          </div>

          <SettingsFieldRow
            settingsItem="sessions.db-session-retention"
            label={t('settings.openchamber.dbMaintenance.retention')}
            info={t('settings.openchamber.dbMaintenance.retentionInfo')}
          >
            <SettingsChipGroup
              value={String(currentSettings.sessionRetentionDays)}
              options={retentionOptions}
              aria-label={t('settings.openchamber.dbMaintenance.retention')}
              onChange={(value) => {
                const days = Number(value);
                if (!Number.isFinite(days)) return;
                void persistPatch({ sessionRetentionDays: days }, { dbSessionRetentionDays: days });
              }}
            />
          </SettingsFieldRow>

          <SettingsFieldRow
            settingsItem="sessions.db-prune-abandoned"
            label={t('settings.openchamber.dbMaintenance.abandoned')}
            info={t('settings.openchamber.dbMaintenance.abandonedInfo')}
          >
            <SettingsChipGroup
              value={String(currentSettings.pruneAbandonedDays)}
              options={abandonedOptions}
              aria-label={t('settings.openchamber.dbMaintenance.abandoned')}
              onChange={(value) => {
                const days = Number(value);
                if (!Number.isFinite(days)) return;
                void persistPatch({ pruneAbandonedDays: days }, { dbPruneAbandonedDays: days });
              }}
            />
          </SettingsFieldRow>
        </div>
      ) : null}

      <SettingsInset>
        <SettingsFieldRow label={t('settings.openchamber.dbMaintenance.storageLabel')}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={compactDisabled}
            onClick={() => void handleCompactNow()}
          >
            {isCompacting || status?.running
              ? t('settings.openchamber.dbMaintenance.compacting')
              : t('settings.openchamber.dbMaintenance.compactNow')}
          </Button>
        </SettingsFieldRow>
        <div className="space-y-1 pt-1">
          {opencodeLine ? <p className={SETTINGS_HELPER_CLASS}>{opencodeLine}</p> : null}
          {searchLine ? <p className={SETTINGS_HELPER_CLASS}>{searchLine}</p> : null}
          {status ? <p className={SETTINGS_HELPER_CLASS}>{lastRunLine}</p> : null}
          {busy ? (
            <p className={SETTINGS_HELPER_CLASS}>
              {t('settings.openchamber.dbMaintenance.busyWarning')}
            </p>
          ) : null}
          {loadError ? (
            <p className={SETTINGS_HELPER_CLASS}>
              {t('settings.openchamber.dbMaintenance.statusError')}
            </p>
          ) : null}
        </div>
      </SettingsInset>
    </SettingsSection>
  );
};
