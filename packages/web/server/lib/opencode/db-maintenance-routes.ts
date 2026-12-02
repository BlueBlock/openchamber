import { z } from 'zod';
import {
  inspectOpenCodeDb,
  runOpenCodeDbMaintenance,
  type DbMaintenanceOutcome,
  type DbMaintenanceSettings,
} from './db-maintenance.js';
import type { Application } from '../shared/http-contracts.js';

const compactBodySchema = z.object({
  pinnedSessionIds: z.array(z.string().min(1)).max(1_000).optional(),
}).optional().catch(undefined);

export interface MessageSearchMaintenanceRuntime {
  storageStats: () => Promise<{
    state: 'unsupported' | 'off' | 'on' | 'failed';
    dbBytes: number;
    walBytes: number;
    shmBytes: number;
    totalBytes: number;
    freelistBytes: number;
    reclaimableBytes: number;
  }>;
  compact: () => Promise<{
    state: 'unsupported' | 'off' | 'on' | 'failed';
    dbBytes: number;
    walBytes: number;
    shmBytes: number;
    totalBytes: number;
    freelistBytes: number;
    reclaimableBytes: number;
  }>;
}

export interface DbMaintenanceRouteDependencies {
  readDbMaintenanceSettings: () => Promise<DbMaintenanceSettings>;
  persistLastMaintenanceAt: (timestamp: number) => Promise<void>;
  isManagedOpenCode: () => boolean;
  getDbEnv: () => NodeJS.ProcessEnv;
  getActiveSessionCount: () => number;
  getArchivedSessionIds: () => Promise<string[]>;
  restartOpenCodeWhileStopped: (whileStopped: () => Promise<void>) => Promise<boolean>;
  messageSearchRuntime: MessageSearchMaintenanceRuntime;
  now?: () => number;
  logger?: Pick<Console, 'warn'>;
}

const DEFAULT_SETTINGS: DbMaintenanceSettings = {
  auto: true,
  sessionRetentionDays: 0,
  pruneAbandonedDays: 0,
  purgeCompletedV1: true,
  lastMaintenanceAt: null,
};

export const registerDbMaintenanceRoutes = (
  app: Application,
  deps: DbMaintenanceRouteDependencies,
) => {
  const {
    readDbMaintenanceSettings,
    persistLastMaintenanceAt,
    isManagedOpenCode,
    getDbEnv,
    getActiveSessionCount,
    getArchivedSessionIds,
    restartOpenCodeWhileStopped,
    messageSearchRuntime,
    now = Date.now,
    logger = console,
  } = deps;

  let compactRunning = false;

  const readStatusPayload = async () => {
    const settings = await readDbMaintenanceSettings().catch(() => DEFAULT_SETTINGS);
    const managed = isManagedOpenCode();
    const opencodeStats = managed ? inspectOpenCodeDb({ env: getDbEnv() }) : null;
    const messageSearchStats = await messageSearchRuntime.storageStats();
    const activeSessionCount = getActiveSessionCount();

    return {
      managed,
      activeSessionCount,
      running: compactRunning,
      settings,
      opencode: opencodeStats
        ? {
            exists: opencodeStats.exists,
            dbBytes: opencodeStats.dbBytes,
            walBytes: opencodeStats.walBytes,
            totalBytes: opencodeStats.totalBytes,
            freelistBytes: opencodeStats.freelistBytes,
            reclaimableBytes: opencodeStats.reclaimableBytes,
            bloatRatio: opencodeStats.bloatRatio,
            v1RowCount: opencodeStats.v1RowCount,
            orphanEventSeqCount: opencodeStats.orphanEventSeqCount,
            sessionCount: opencodeStats.sessionCount,
            archivedCount: opencodeStats.archivedCount,
          }
        : null,
      messageSearch: messageSearchStats,
    };
  };

  app.get('/api/openchamber/db-maintenance/status', async (_req, res) => {
    try {
      return res.json(await readStatusPayload());
    } catch (error) {
      return res.status(500).json({
        error: error instanceof Error && error.message.trim()
          ? error.message
          : 'Could not read database maintenance status',
      });
    }
  });

  const runManagedCompact = async (
    settings: DbMaintenanceSettings,
    pinnedSessionIds: readonly string[],
  ): Promise<DbMaintenanceOutcome | null> => {
    const archivedSessionIds = await getArchivedSessionIds().catch(() => []);
    let result: DbMaintenanceOutcome | null = null;
    await restartOpenCodeWhileStopped(async () => {
      result = runOpenCodeDbMaintenance({
        env: getDbEnv(),
        settings,
        force: true,
        archivedSessionIds,
        pinnedSessionIds,
        now,
      });
    });
    return result;
  };

  app.post('/api/openchamber/db-maintenance/compact', async (req, res) => {
    if (compactRunning) {
      return res.status(409).json({ error: 'Database compaction is already in progress' });
    }
    if (getActiveSessionCount() > 0) {
      return res.status(409).json({ error: 'Finish or stop running sessions before compacting databases' });
    }

    const parsedBody = compactBodySchema.safeParse(req.body);
    const pinnedSessionIds = parsedBody.success ? parsedBody.data?.pinnedSessionIds ?? [] : [];
    const managed = isManagedOpenCode();
    const initialSearch = await messageSearchRuntime.storageStats();

    if (!managed && initialSearch.state === 'unsupported') {
      return res.status(409).json({
        error: 'Database compaction is unavailable while connected to an external OpenCode server',
      });
    }

    compactRunning = true;
    try {
      const settings = await readDbMaintenanceSettings().catch(() => DEFAULT_SETTINGS);
      const finalOutcome = managed ? await runManagedCompact(settings, pinnedSessionIds) : null;

      if (initialSearch.state !== 'unsupported') {
        await messageSearchRuntime.compact();
      }

      if (finalOutcome && finalOutcome.status === 'rolled-back') {
        return res.status(500).json({
          error: finalOutcome.reason
            ? `Database compaction rolled back from backup: ${finalOutcome.reason}`
            : 'Database compaction rolled back from backup',
        });
      }

      const completedAt = finalOutcome?.completedAt ?? now();
      if (!managed || finalOutcome?.status === 'completed') {
        await persistLastMaintenanceAt(completedAt).catch((error) => {
          logger.warn('[db-maintenance] failed to persist dbLastMaintenanceAt:', error instanceof Error ? error.message : error);
        });
      }

      const status = await readStatusPayload();
      return res.json({
        ...status,
        opencodeOutcome: finalOutcome
          ? {
              status: finalOutcome.status,
              prunedSessions: finalOutcome.prunedSessions,
              purgedV1Rows: finalOutcome.purgedV1Rows,
              cleanedOrphans: finalOutcome.cleanedOrphans,
              reason: finalOutcome.reason,
            }
          : { status: 'skipped' as const, reason: 'external-opencode', prunedSessions: 0, purgedV1Rows: 0, cleanedOrphans: 0 },
      });
    } catch (error) {
      return res.status(500).json({
        error: error instanceof Error && error.message.trim()
          ? error.message
          : 'Database compaction failed',
      });
    } finally {
      compactRunning = false;
    }
  });
};
