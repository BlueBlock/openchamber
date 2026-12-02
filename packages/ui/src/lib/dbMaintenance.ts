import { z } from 'zod';
import { runtimeFetch } from '@/lib/runtime-fetch';

const opencodeStatsSchema = z.object({
  exists: z.boolean(),
  dbBytes: z.number(),
  walBytes: z.number(),
  totalBytes: z.number(),
  freelistBytes: z.number(),
  reclaimableBytes: z.number(),
  bloatRatio: z.number(),
  v1RowCount: z.number(),
  orphanEventSeqCount: z.number(),
  sessionCount: z.number(),
  archivedCount: z.number(),
}).nullable();

const messageSearchStatsSchema = z.object({
  state: z.enum(['unsupported', 'off', 'on', 'failed']),
  dbBytes: z.number(),
  walBytes: z.number(),
  shmBytes: z.number(),
  totalBytes: z.number(),
  freelistBytes: z.number(),
  reclaimableBytes: z.number(),
});

const settingsSchema = z.object({
  auto: z.boolean(),
  sessionRetentionDays: z.number(),
  pruneAbandonedDays: z.number(),
  purgeCompletedV1: z.boolean(),
  lastMaintenanceAt: z.number().nullable(),
});

const statusSchema = z.object({
  managed: z.boolean(),
  activeSessionCount: z.number(),
  running: z.boolean(),
  settings: settingsSchema,
  opencode: opencodeStatsSchema,
  messageSearch: messageSearchStatsSchema,
});

const compactResponseSchema = statusSchema.extend({
  opencodeOutcome: z.object({
    status: z.enum(['completed', 'skipped', 'rolled-back', 'unavailable']),
    prunedSessions: z.number(),
    purgedV1Rows: z.number(),
    cleanedOrphans: z.number(),
    reason: z.string().optional(),
  }).optional(),
});

export type DbMaintenanceStatus = z.infer<typeof statusSchema>;
export type DbMaintenanceCompactResponse = z.infer<typeof compactResponseSchema>;

const readErrorMessage = async (response: Response, fallback: string) => {
  try {
    const payload = await response.json() as { error?: unknown };
    if (typeof payload?.error === 'string' && payload.error.trim()) {
      return payload.error.trim();
    }
  } catch {
    return fallback;
  }
  return fallback;
};

export const readDbMaintenanceStatus = async (signal?: AbortSignal): Promise<DbMaintenanceStatus> => {
  const response = await runtimeFetch('/api/openchamber/db-maintenance/status', { signal });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, `Database status failed (${response.status})`));
  }
  const parsed = statusSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new Error('Database maintenance status response was invalid');
  }
  return parsed.data;
};

export const runDbMaintenanceCompact = async (pinnedSessionIds: readonly string[]): Promise<DbMaintenanceCompactResponse> => {
  const response = await runtimeFetch('/api/openchamber/db-maintenance/compact', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pinnedSessionIds }),
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, `Database compaction failed (${response.status})`));
  }
  const parsed = compactResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new Error('Database compaction response was invalid');
  }
  return parsed.data;
};
