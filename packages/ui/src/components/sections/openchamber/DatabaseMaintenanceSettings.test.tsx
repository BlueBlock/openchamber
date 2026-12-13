import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';

import { I18nProvider } from '@/lib/i18n';
import * as dbMaintenance from '@/lib/dbMaintenance';
import * as persistence from '@/lib/persistence';
import { useSessionPinnedStore } from '@/stores/useSessionPinnedStore';
import { useUIStore } from '@/stores/useUIStore';

let DatabaseMaintenanceSettings: typeof import('./DatabaseMaintenanceSettings').DatabaseMaintenanceSettings;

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

  beforeEach(async () => {
    dom = new Window({ url: 'http://localhost/' });
    const values = {
      window: dom,
      document: dom.document,
      navigator: dom.navigator,
      HTMLElement: dom.HTMLElement,
      HTMLButtonElement: dom.HTMLButtonElement,
      HTMLInputElement: dom.HTMLInputElement,
      Element: dom.Element,
      Node: dom.Node,
      DocumentFragment: dom.DocumentFragment,
      MutationObserver: dom.MutationObserver,
      ResizeObserver: dom.ResizeObserver,
      Event: dom.Event,
      FocusEvent: dom.FocusEvent,
      PointerEvent: dom.PointerEvent,
      MouseEvent: dom.MouseEvent,
      KeyboardEvent: dom.KeyboardEvent,
      DOMRect: dom.DOMRect,
      getComputedStyle: dom.getComputedStyle.bind(dom),
      requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
      cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
      setTimeout: dom.setTimeout.bind(dom),
      clearTimeout: dom.clearTimeout.bind(dom),
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    for (const [key, value] of Object.entries(values)) {
      globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    }
    ({ DatabaseMaintenanceSettings } = await import('./DatabaseMaintenanceSettings'));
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
        await new Promise((resolve) => setTimeout(resolve, 0));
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

  const findCustomizeButton = () =>
    container.querySelector<HTMLButtonElement>('[data-settings-action="toggle-custom-rules"]');

  test('renders collapsed Maintenance profile by default with storage summary and hides granular controls until Customize rules is clicked', async () => {
    await renderComponent(makeStatus());

    expect(container.textContent).toContain('Maintenance profile');
    expect(container.textContent).toContain('Keep everything');
    expect(container.textContent).toContain('Compacts databases automatically and clears finished 1.x leftovers. Keeps all chats.');
    expect(container.textContent).toContain('OpenCode DB:');
    expect(container.textContent).toContain('82');
    expect(container.textContent).toContain('Search index:');
    expect(container.textContent).toContain('Last maintained: never');
    expect(container.querySelector('[data-settings-item="sessions.db-session-retention"]')).toBeNull();
    expect(container.querySelector('[data-settings-item="sessions.db-maintenance-auto"]')).toBeNull();
  });

  test('expands Customize rules on click and updates individual retention and boolean settings', async () => {
    const updateSpy = spyOn(persistence, 'updateDesktopSettings').mockResolvedValue({ ok: true });
    restores.push(() => updateSpy.mockRestore());

    await renderComponent(makeStatus());

    const toggle = findCustomizeButton();
    expect(toggle).toBeTruthy();
    expect(toggle?.textContent?.trim()).toBe('Customize rules');

    await act(async () => {
      toggle?.click();
    });
    await settle();

    expect(toggle?.textContent?.trim()).toBe('Hide custom rules');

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

  test('selecting Maintenance profile presets persists the full 4-key bundle', async () => {
    const updateSpy = spyOn(persistence, 'updateDesktopSettings').mockResolvedValue({ ok: true });
    restores.push(() => updateSpy.mockRestore());

    await renderComponent(makeStatus());

    const selectPreset = async (label: string) => {
      const trigger = container.querySelector<HTMLElement>(
        '[data-settings-item="sessions.db-maintenance-preset"] [role="combobox"]',
      );
      expect(trigger).toBeTruthy();
      await act(async () => {
        trigger?.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, pointerId: 1, pointerType: 'mouse' }));
        trigger?.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
        trigger?.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, pointerId: 1, pointerType: 'mouse' }));
        trigger?.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true }));
        trigger?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      });
      await settle();

      const option = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find(
        (item) => item.textContent?.includes(label),
      );
      expect(option).toBeTruthy();
      await act(async () => {
        option?.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, pointerId: 1, pointerType: 'mouse' }));
        option?.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
        option?.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, pointerId: 1, pointerType: 'mouse' }));
        option?.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true }));
        option?.click();
      });
      await settle();
    };

    await selectPreset('Tidy quick chats');
    expect(updateSpy).toHaveBeenLastCalledWith({
      dbMaintenanceAuto: true,
      dbPurgeCompletedV1: true,
      dbSessionRetentionDays: 0,
      dbPruneAbandonedDays: 7,
    });

    await selectPreset('Space saver');
    expect(updateSpy).toHaveBeenLastCalledWith({
      dbMaintenanceAuto: true,
      dbPurgeCompletedV1: true,
      dbSessionRetentionDays: 60,
      dbPruneAbandonedDays: 7,
    });

    await selectPreset('Manual only');
    expect(updateSpy).toHaveBeenLastCalledWith({
      dbMaintenanceAuto: false,
      dbPurgeCompletedV1: true,
      dbSessionRetentionDays: 0,
      dbPruneAbandonedDays: 0,
    });
  });

  test('resolves to Custom and auto-expands rules when loaded settings do not match a preset', async () => {
    await renderComponent(
      makeStatus({
        settings: {
          auto: true,
          purgeCompletedV1: true,
          sessionRetentionDays: 90,
          pruneAbandonedDays: 0,
          lastMaintenanceAt: null,
        },
      }),
    );

    expect(container.textContent).toContain('Custom');
    expect(container.querySelector('[data-settings-item="sessions.db-session-retention"]')).not.toBeNull();
    expect(findCustomizeButton()).toBeNull();
  });

  test('shows overlap warning only when Session retention is also deleting unarchived sessions', async () => {
    const initial = useUIStore.getState();
    restores.push(() =>
      useUIStore.setState({
        autoDeleteEnabled: initial.autoDeleteEnabled,
        autoDeleteAfterDays: initial.autoDeleteAfterDays,
        sessionRetentionOnlyArchived: initial.sessionRetentionOnlyArchived,
        sessionRetentionAction: initial.sessionRetentionAction,
      }),
    );

    useUIStore.setState({
      autoDeleteEnabled: true,
      autoDeleteAfterDays: 30,
      sessionRetentionOnlyArchived: false,
      sessionRetentionAction: 'delete',
    });

    const status = makeStatus({
      settings: {
        auto: true,
        purgeCompletedV1: true,
        sessionRetentionDays: 60,
        pruneAbandonedDays: 7,
        lastMaintenanceAt: null,
      },
    });
    await renderComponent(status);
    expect(container.textContent).toContain('Session retention above already deletes unarchived sessions after 30 days.');

    await act(async () => {
      useUIStore.setState({ sessionRetentionAction: 'archive' });
    });
    await settle();
    expect(container.textContent).not.toContain('Session retention above already deletes unarchived sessions');

    await act(async () => {
      useUIStore.setState({ autoDeleteEnabled: false, sessionRetentionAction: 'delete' });
    });
    await settle();
    expect(container.textContent).not.toContain('Session retention above already deletes unarchived sessions');
  });

  test('disables Compact now when sessions are busy and forwards pinned session IDs on compact', async () => {
    await renderComponent(makeStatus({ activeSessionCount: 2 }));

    const busyButton = findCompactButton();
    expect(busyButton).toBeTruthy();
    expect(busyButton?.hasAttribute('disabled')).toBe(true);
    expect(container.textContent).toContain('Wait for active sessions to finish before compacting.');

    await act(async () => {
      root.unmount();
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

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
