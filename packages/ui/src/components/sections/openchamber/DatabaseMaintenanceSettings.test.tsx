import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';

import { I18nProvider } from '@/lib/i18n';
import * as dbMaintenance from '@/lib/dbMaintenance';
import * as persistence from '@/lib/persistence';
import { useSessionPinnedStore } from '@/stores/useSessionPinnedStore';
import { DatabaseMaintenanceSettings } from './DatabaseMaintenanceSettings';

const makeStatus = (
  overrides: Partial<dbMaintenance.DbMaintenanceStatus> = {},
): dbMaintenance.DbMaintenanceStatus => ({
  managed: true,
  activeSessionCount: 0,
  running: false,
  settings: {
    auto: true,
    sessionRetentionDays: 0,
    pruneAbandonedDays: 0,
    purgeCompletedV1: true,
    lastMaintenanceAt: null,
  },
  opencode: {
    exists: true,
    dbBytes: 80_000_000,
    walBytes: 2_000_000,
    totalBytes: 82_000_000,
    freelistBytes: 1_500_000,
    reclaimableBytes: 3_500_000,
    bloatRatio: 0.02,
    v1RowCount: 0,
    orphanEventSeqCount: 0,
    sessionCount: 57,
    archivedCount: 5,
  },
  messageSearch: {
    state: 'on',
    dbBytes: 12_000_000,
    walBytes: 500_000,
    shmBytes: 0,
    totalBytes: 12_500_000,
    freelistBytes: 200_000,
    reclaimableBytes: 700_000,
  },
  ...overrides,
});

describe('DatabaseMaintenanceSettings', () => {
  let dom: Window;
  let root: Root;
  let container: HTMLElement;
  const restores: Array<() => void> = [];
  const globals = new Map<string, PropertyDescriptor | undefined>();

  beforeEach(() => {
    dom = new Window({ url: 'http://localhost/' });
    const values = {
      window: dom,
      document: dom.document,
      navigator: dom.navigator,
      HTMLElement: dom.HTMLElement,
      Element: dom.Element,
      Node: dom.Node,
      DocumentFragment: dom.DocumentFragment,
      MutationObserver: dom.MutationObserver,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    for (const [key, value] of Object.entries(values)) {
      globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    for (const restore of restores.splice(0).reverse()) {
      restore();
    }
    dom.close();
    for (const [key, desc] of globals) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
    globals.clear();
  });

  const settle = async () => {
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  };

  const renderComponent = async (status: dbMaintenance.DbMaintenanceStatus) => {
    const readSpy = spyOn(dbMaintenance, 'readDbMaintenanceStatus').mockResolvedValue(status);
    restores.push(() => readSpy.mockRestore());

    await act(async () => {
      root.render(
        <I18nProvider>
          <DatabaseMaintenanceSettings />
        </I18nProvider>,
      );
    });
    await settle();
  };

  const findCompactButton = () =>
    Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Compact now') || button.textContent?.includes('Compacting'),
    );

  test('renders storage summary and updates retention and boolean settings via updateDesktopSettings', async () => {
    const updateSpy = spyOn(persistence, 'updateDesktopSettings').mockResolvedValue({ ok: true });
    restores.push(() => updateSpy.mockRestore());

    await renderComponent(makeStatus());

    expect(container.textContent).toContain('OpenCode DB:');
    expect(container.textContent).toContain('82');
    expect(container.textContent).toContain('Search index:');
    expect(container.textContent).toContain('Last maintained: never');

    const retentionGroup = container.querySelector('[data-settings-item="sessions.db-session-retention"]');
    const chip60 = Array.from(retentionGroup?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === '60d',
    );
    expect(chip60).toBeTruthy();

    await act(async () => {
      chip60?.click();
    });
    await settle();
    expect(updateSpy).toHaveBeenCalledWith({ dbSessionRetentionDays: 60 });

    const autoCheckbox = container.querySelector(
      '[data-settings-item="sessions.db-maintenance-auto"] [role="checkbox"]',
    ) as HTMLElement | null;
    expect(autoCheckbox).toBeTruthy();

    await act(async () => {
      autoCheckbox?.click();
    });
    await settle();
    expect(updateSpy).toHaveBeenCalledWith({ dbMaintenanceAuto: false });
  });

  test('disables Compact now and shows warning when sessions are busy', async () => {
    await renderComponent(makeStatus({ activeSessionCount: 2 }));

    const compactButton = findCompactButton();
    expect(compactButton).toBeTruthy();
    expect(compactButton?.hasAttribute('disabled')).toBe(true);
    expect(container.textContent).toContain('Wait for active sessions to finish before compacting.');
  });

  test('forwards pinned session IDs to runDbMaintenanceCompact', async () => {
    const previousPinned = useSessionPinnedStore.getState().ids;
    useSessionPinnedStore.setState({
      ids: new Set([JSON.stringify(['local', '/repo/app', 'ses_pinned_1'])]),
    });
    restores.push(() => useSessionPinnedStore.setState({ ids: previousPinned }));

    const updatedStatus = makeStatus({
      settings: {
        ...makeStatus().settings,
        lastMaintenanceAt: 1_700_000_000_000,
      },
    });
    const compactSpy = spyOn(dbMaintenance, 'runDbMaintenanceCompact').mockResolvedValue(updatedStatus);
    restores.push(() => compactSpy.mockRestore());

    await renderComponent(makeStatus());

    const compactButton = findCompactButton();
    expect(compactButton?.hasAttribute('disabled')).toBe(false);

    await act(async () => {
      compactButton?.click();
    });
    await settle();

    expect(compactSpy).toHaveBeenCalledWith(['ses_pinned_1']);
    expect(container.textContent).not.toContain('Last maintained: never');
  });
});
