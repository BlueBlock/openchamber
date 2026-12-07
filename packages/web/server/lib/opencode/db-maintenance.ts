import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { getOpenCodeDataDir } from './config-files.js';
import { loadSqliteOpener, type SqliteConnection } from '../message-search/sqlite.js';

export interface DbMaintenanceSettings {
  auto: boolean;
  sessionRetentionDays: number;
  pruneAbandonedDays: number;
  purgeCompletedV1: boolean;
  lastMaintenanceAt: number | null;
}

export const AUTO_MAINTENANCE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
export const BLOAT_RATIO_THRESHOLD = 0.25;
export const BLOAT_BYTES_THRESHOLD = 100 * 1024 * 1024;

const DAY_MS = 24 * 60 * 60 * 1000;
const MIGRATION_STATE_KEY = 'migration.v1-v2';
const LEGACY_V1_TABLES = ['part', 'message', 'session_share', 'todo', 'session'] as const;
const BACKUP_PREFIX = 'opencode.db.pre-compact-';

const numberField = z.union([z.number(), z.bigint()]).transform((value) => Number(value));
const nullableNumberField = z.union([z.number(), z.bigint(), z.null()]).transform((value) => (value === null ? null : Number(value)));

const nameRowSchema = z.object({ name: z.string() });
const countRowSchema = z.object({ value: numberField });
const pageSizeRowSchema = z.object({ page_size: numberField });
const pageCountRowSchema = z.object({ page_count: numberField });
const freelistCountRowSchema = z.object({ freelist_count: numberField });
const kvRowSchema = z.object({ value: z.string(), time_updated: numberField });
const migrationStateSchema = z.object({ phase: z.string() });
const integrityRowSchema = z.object({ integrity_check: z.string() });
const sessionV2RowSchema = z.object({
  id: z.string(),
  parent_id: z.string().nullable(),
  fork_session_id: z.string().nullable(),
  time_created: numberField,
  time_updated: numberField,
  time_archived: nullableNumberField,
  metadata: z.string().nullable(),
});
const pinnedMetadataSchema = z.object({
  openchamber: z.object({
    pinned: z.object({
      at: z.number().finite(),
    }),
  }),
});

const isPinnedSessionMetadata = (raw: string | null): boolean => {
  if (!raw) return false;
  try {
    return pinnedMetadataSchema.safeParse(JSON.parse(raw)).success;
  } catch {
    return false;
  }
};
const msgCountRowSchema = z.object({ session_id: z.string(), value: numberField });
const nullableSessionIdRowSchema = z.object({ session_id: z.string().nullable() });
const idListRowSchema = z.object({ id: z.string() });
const aggregateIdRowSchema = z.object({ aggregate_id: z.string() });

export interface OpenCodeDbStats {
  exists: boolean;
  dbPath: string;
  dbBytes: number;
  walBytes: number;
  shmBytes: number;
  totalBytes: number;
  pageSize: number;
  pageCount: number;
  freelistCount: number;
  freelistBytes: number;
  reclaimableBytes: number;
  bloatRatio: number;
  migrationCompleted: boolean;
  unmigratedV1Sessions: number;
  v1RowCount: number;
  orphanEventSeqCount: number;
  sessionCount: number;
  archivedCount: number;
}

export interface AutoMaintenanceDecision {
  due: boolean;
  reason: 'auto-disabled' | 'no-database' | 'bloat-threshold' | 'pending-v1-purge' | 'rate-limited' | 'scheduled' | 'clean';
}

export interface DbMaintenanceOptions {
  env?: NodeJS.ProcessEnv;
  dbPath?: string;
  settings: DbMaintenanceSettings;
  force?: boolean;
  topUpStatus?: 'skipped' | 'imported' | 'scheduled' | 'unsafe' | 'unavailable';
  archivedSessionIds?: Iterable<string>;
  pinnedSessionIds?: Iterable<string>;
  fileSystem?: Pick<typeof fs, 'existsSync' | 'statSync' | 'copyFileSync' | 'readdirSync' | 'rmSync'>;
  logger?: Pick<Console, 'log' | 'warn'>;
  now?: () => number;
  onAfterCompact?: (db: SqliteConnection) => void;
}

export interface DbMaintenanceOutcome {
  status: 'completed' | 'skipped' | 'rolled-back' | 'unavailable';
  reason?: string;
  statsBefore?: OpenCodeDbStats;
  statsAfter?: OpenCodeDbStats;
  prunedSessions: number;
  purgedV1Rows: number;
  cleanedOrphans: number;
  backupPath?: string;
  completedAt?: number;
}

export const resolveOpenCodeDbPath = (env: NodeJS.ProcessEnv = process.env) => {
  const dataDir = getOpenCodeDataDir(env);
  const configured = (env.OPENCODE_DB ?? '').trim();
  if (configured && configured !== ':memory:') return path.resolve(dataDir, configured);
  return path.join(dataDir, 'opencode.db');
};

const emptyStats = (dbPath: string): OpenCodeDbStats => ({
  exists: false,
  dbPath,
  dbBytes: 0,
  walBytes: 0,
  shmBytes: 0,
  totalBytes: 0,
  pageSize: 0,
  pageCount: 0,
  freelistCount: 0,
  freelistBytes: 0,
  reclaimableBytes: 0,
  bloatRatio: 0,
  migrationCompleted: false,
  unmigratedV1Sessions: 0,
  v1RowCount: 0,
  orphanEventSeqCount: 0,
  sessionCount: 0,
  archivedCount: 0,
});

const safeStatSize = (fileSystem: Pick<typeof fs, 'statSync'>, target: string) => {
  try {
    return fileSystem.statSync(target).size;
  } catch {
    return 0;
  }
};

const readExistingTables = (db: SqliteConnection) => {
  const rows = db.all("SELECT name FROM sqlite_master WHERE type = 'table'");
  const tables = new Set<string>();
  for (const row of rows) {
    const parsed = nameRowSchema.safeParse(row);
    if (parsed.success) tables.add(parsed.data.name);
  }
  return tables;
};

const parseCount = (db: SqliteConnection, sql: string) => {
  const parsed = countRowSchema.safeParse(db.get(sql));
  return parsed.success ? parsed.data.value : 0;
};

const readMigrationKv = (db: SqliteConnection, tables: ReadonlySet<string>) => {
  if (!tables.has('kv')) return null;
  const parsed = kvRowSchema.safeParse(db.get('SELECT value, time_updated FROM kv WHERE key = ?', [MIGRATION_STATE_KEY]));
  return parsed.success ? parsed.data : null;
};

const isMigrationCompleted = (kvRow: { value: string; time_updated: number } | null) => {
  if (!kvRow) return false;
  try {
    const decoded: unknown = JSON.parse(kvRow.value);
    const state = migrationStateSchema.safeParse(decoded);
    return state.success && state.data.phase === 'completed';
  } catch {
    return false;
  }
};

export const inspectOpenCodeDb = (options: {
  env?: NodeJS.ProcessEnv;
  dbPath?: string;
  fileSystem?: Pick<typeof fs, 'existsSync' | 'statSync'>;
} = {}): OpenCodeDbStats | null => {
  const { env = process.env, dbPath = resolveOpenCodeDbPath(env), fileSystem = fs } = options;
  const open = loadSqliteOpener();
  if (!open) return null;
  if (!fileSystem.existsSync(dbPath)) return emptyStats(dbPath);

  const dbBytes = safeStatSize(fileSystem, dbPath);
  const walBytes = safeStatSize(fileSystem, `${dbPath}-wal`);
  const shmBytes = safeStatSize(fileSystem, `${dbPath}-shm`);
  const totalBytes = dbBytes + walBytes + shmBytes;

  let db: SqliteConnection | undefined;
  try {
    db = open(dbPath);
    db.exec('PRAGMA busy_timeout = 1000');
    const pageSize = pageSizeRowSchema.safeParse(db.get('PRAGMA page_size')).data?.page_size ?? 4096;
    const pageCount = pageCountRowSchema.safeParse(db.get('PRAGMA page_count')).data?.page_count ?? 0;
    const freelistCount = freelistCountRowSchema.safeParse(db.get('PRAGMA freelist_count')).data?.freelist_count ?? 0;
    const freelistBytes = freelistCount * pageSize;
    const reclaimableBytes = freelistBytes + walBytes;
    const bloatRatio = pageCount > 0 ? freelistCount / pageCount : 0;

    const tables = readExistingTables(db);
    const kvRow = readMigrationKv(db, tables);
    const migrationCompleted = isMigrationCompleted(kvRow);

    const hasSessionV2 = tables.has('session_v2');
    const unmigratedV1Sessions = tables.has('session') && hasSessionV2
      ? parseCount(db, 'SELECT COUNT(*) AS value FROM session WHERE id NOT IN (SELECT id FROM session_v2)')
      : 0;

    let v1RowCount = 0;
    for (const table of LEGACY_V1_TABLES) {
      if (tables.has(table)) {
        v1RowCount += parseCount(db, `SELECT COUNT(*) AS value FROM "${table}"`);
      }
    }

    const orphanEventSeqCount = tables.has('event_sequence') && hasSessionV2
      ? parseCount(db, "SELECT COUNT(*) AS value FROM event_sequence WHERE aggregate_id LIKE 'ses_%' AND aggregate_id NOT IN (SELECT id FROM session_v2)")
      : 0;

    const sessionCount = hasSessionV2 ? parseCount(db, 'SELECT COUNT(*) AS value FROM session_v2') : 0;
    const archivedCount = hasSessionV2 ? parseCount(db, 'SELECT COUNT(*) AS value FROM session_v2 WHERE time_archived IS NOT NULL') : 0;

    return {
      exists: true,
      dbPath,
      dbBytes,
      walBytes,
      shmBytes,
      totalBytes,
      pageSize,
      pageCount,
      freelistCount,
      freelistBytes,
      reclaimableBytes,
      bloatRatio,
      migrationCompleted,
      unmigratedV1Sessions,
      v1RowCount,
      orphanEventSeqCount,
      sessionCount,
      archivedCount,
    };
  } finally {
    try {
      db?.close();
    } catch {
      db = undefined;
    }
  }
};

export const shouldRunAutoMaintenance = (
  stats: OpenCodeDbStats,
  settings: DbMaintenanceSettings,
  now = Date.now(),
): AutoMaintenanceDecision => {
  if (!settings.auto) return { due: false, reason: 'auto-disabled' };
  if (!stats.exists) return { due: false, reason: 'no-database' };

  if (stats.bloatRatio > BLOAT_RATIO_THRESHOLD || stats.reclaimableBytes > BLOAT_BYTES_THRESHOLD) {
    return { due: true, reason: 'bloat-threshold' };
  }
  if (settings.purgeCompletedV1 && stats.migrationCompleted && stats.unmigratedV1Sessions === 0 && stats.v1RowCount > 0) {
    return { due: true, reason: 'pending-v1-purge' };
  }
  if (settings.lastMaintenanceAt !== null && now - settings.lastMaintenanceAt < AUTO_MAINTENANCE_INTERVAL_MS) {
    return { due: false, reason: 'rate-limited' };
  }
  if (
    stats.reclaimableBytes > 0
    || stats.orphanEventSeqCount > 0
    || settings.sessionRetentionDays > 0
    || settings.pruneAbandonedDays > 0
  ) {
    return { due: true, reason: 'scheduled' };
  }
  return { due: false, reason: 'clean' };
};

const pruneOldBackups = (
  dbPath: string,
  keepPath: string,
  fileSystem: Pick<typeof fs, 'readdirSync' | 'statSync' | 'rmSync'>,
) => {
  const dir = path.dirname(dbPath);
  const entries = fileSystem.readdirSync(dir)
    .filter((name) => name.startsWith(BACKUP_PREFIX))
    .map((name) => {
      const fullPath = path.join(dir, name);
      return { fullPath, mtimeMs: (() => { try { return fileSystem.statSync(fullPath).mtimeMs; } catch { return 0; } })() };
    })
    .sort((left, right) => right.mtimeMs - left.mtimeMs || right.fullPath.localeCompare(left.fullPath));

  let keptLatest = false;
  for (const entry of entries) {
    if (entry.fullPath === keepPath) {
      keptLatest = true;
      continue;
    }
    if (!keptLatest) {
      keptLatest = true;
      continue;
    }
    try {
      fileSystem.rmSync(entry.fullPath, { force: true });
    } catch {
      continue;
    }
  }
};

const restoreBackup = (
  dbPath: string,
  backupPath: string,
  fileSystem: Pick<typeof fs, 'copyFileSync' | 'rmSync' | 'existsSync'>,
) => {
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${dbPath}${suffix}`;
    if (fileSystem.existsSync(sidecar)) {
      fileSystem.rmSync(sidecar, { force: true });
    }
  }
  fileSystem.copyFileSync(backupPath, dbPath);
};

interface SessionTreeNode {
  id: string;
  parentId: string | null;
  forkSessionId: string | null;
  timeCreated: number;
  timeUpdated: number;
  archived: boolean;
}

const selectSessionsToPrune = (
  db: SqliteConnection,
  tables: ReadonlySet<string>,
  settings: DbMaintenanceSettings,
  archivedSet: ReadonlySet<string>,
  pinnedSet: ReadonlySet<string>,
  now: number,
): string[] => {
  if (!tables.has('session_v2') || (settings.sessionRetentionDays <= 0 && settings.pruneAbandonedDays <= 0)) {
    return [];
  }

  const columns = new Set(
    db.all('PRAGMA table_info(session_v2)')
      .map((row) => nameRowSchema.safeParse(row))
      .flatMap((parsed) => (parsed.success ? [parsed.data.name] : [])),
  );
  const forkExpr = columns.has('fork_session_id') ? 'fork_session_id' : 'NULL AS fork_session_id';
  const archivedExpr = columns.has('time_archived') ? 'time_archived' : 'NULL AS time_archived';
  const metadataExpr = columns.has('metadata') ? 'metadata' : 'NULL AS metadata';

  const protectedIds = new Set<string>([...archivedSet, ...pinnedSet]);
  const nodes = new Map<string, SessionTreeNode>();
  const childrenByParent = new Map<string, string[]>();
  for (const row of db.all(`SELECT id, parent_id, ${forkExpr}, time_created, time_updated, ${archivedExpr}, ${metadataExpr} FROM session_v2`)) {
    const parsed = sessionV2RowSchema.safeParse(row);
    if (!parsed.success) continue;
    const item = parsed.data;
    if (isPinnedSessionMetadata(item.metadata)) {
      protectedIds.add(item.id);
    }
    nodes.set(item.id, {
      id: item.id,
      parentId: item.parent_id,
      forkSessionId: item.fork_session_id,
      timeCreated: item.time_created,
      timeUpdated: item.time_updated,
      archived: item.time_archived !== null || archivedSet.has(item.id),
    });
  }
  if (nodes.size === 0) return [];

  for (const node of nodes.values()) {
    if (node.parentId && node.parentId !== node.id && nodes.has(node.parentId)) {
      const list = childrenByParent.get(node.parentId) ?? [];
      list.push(node.id);
      childrenByParent.set(node.parentId, list);
    }
  }

  const messageCounts = new Map<string, number>();
  if (tables.has('session_message')) {
    for (const row of db.all('SELECT session_id, COUNT(*) AS value FROM session_message GROUP BY session_id')) {
      const parsed = msgCountRowSchema.safeParse(row);
      if (parsed.success) messageCounts.set(parsed.data.session_id, parsed.data.value);
    }
  }

  if (tables.has('automation')) {
    for (const row of db.all('SELECT session_id FROM automation WHERE session_id IS NOT NULL')) {
      const parsed = nullableSessionIdRowSchema.safeParse(row);
      if (parsed.success && parsed.data.session_id) protectedIds.add(parsed.data.session_id);
    }
  }

  const rootOf = (startId: string) => {
    let current = startId;
    const seen = new Set<string>([current]);
    for (;;) {
      const parentId = nodes.get(current)?.parentId;
      if (!parentId || !nodes.has(parentId) || seen.has(parentId)) return current;
      seen.add(parentId);
      current = parentId;
    }
  };

  const treeByRoot = new Map<string, SessionTreeNode[]>();
  for (const node of nodes.values()) {
    const rootId = rootOf(node.id);
    const members = treeByRoot.get(rootId) ?? [];
    members.push(node);
    treeByRoot.set(rootId, members);
  }

  const retentionCutoff = settings.sessionRetentionDays > 0 ? now - settings.sessionRetentionDays * DAY_MS : null;
  const abandonedCutoff = settings.pruneAbandonedDays > 0 ? now - settings.pruneAbandonedDays * DAY_MS : null;

  const prunedRoots = new Set<string>();
  const rootByNode = new Map<string, string>();
  for (const [rootId, members] of treeByRoot) {
    for (const member of members) rootByNode.set(member.id, rootId);
    const hasProtectedMember = members.some((member) => member.archived || protectedIds.has(member.id));
    if (hasProtectedMember) continue;

    let effectiveUpdated = 0;
    for (const member of members) {
      if (member.timeUpdated > effectiveUpdated) effectiveUpdated = member.timeUpdated;
    }

    const expiredByRetention = retentionCutoff !== null && effectiveUpdated < retentionCutoff;
    const isChildlessRoot = members.length === 1;
    const rootMessages = messageCounts.get(rootId) ?? 0;
    const expiredAsAbandoned = abandonedCutoff !== null && isChildlessRoot && rootMessages <= 2 && effectiveUpdated < abandonedCutoff;

    if (expiredByRetention || expiredAsAbandoned) {
      prunedRoots.add(rootId);
    }
  }

  for (let pass = 0; pass < nodes.size; pass += 1) {
    let rescued = false;
    for (const node of nodes.values()) {
      const nodeRoot = rootByNode.get(node.id);
      if (!nodeRoot || prunedRoots.has(nodeRoot)) continue;
      if (!node.forkSessionId) continue;
      const forkRoot = rootByNode.get(node.forkSessionId);
      if (forkRoot && prunedRoots.has(forkRoot)) {
        prunedRoots.delete(forkRoot);
        rescued = true;
      }
    }
    if (!rescued) break;
  }

  const orderedIds: string[] = [];
  const appendPostOrder = (id: string, visited: Set<string>) => {
    if (visited.has(id)) return;
    visited.add(id);
    for (const childId of childrenByParent.get(id) ?? []) {
      appendPostOrder(childId, visited);
    }
    orderedIds.push(id);
  };
  const visited = new Set<string>();
  for (const rootId of prunedRoots) {
    appendPostOrder(rootId, visited);
  }
  return orderedIds;
};

const purgeLegacyV1Tables = (db: SqliteConnection, tables: ReadonlySet<string>) => {
  let purged = 0;
  for (const table of LEGACY_V1_TABLES) {
    if (!tables.has(table)) continue;
    const count = parseCount(db, `SELECT COUNT(*) AS value FROM "${table}"`);
    if (count > 0) {
      db.run(`DELETE FROM "${table}"`);
      purged += count;
    }
  }
  return purged;
};

const deletePrunedSessions = (db: SqliteConnection, prunedIds: readonly string[]) => {
  for (const id of prunedIds) {
    db.run('DELETE FROM session_v2 WHERE id = ?', [id]);
  }
  return prunedIds.length;
};

const cleanupOrphans = (db: SqliteConnection, tables: ReadonlySet<string>, prunedIds: readonly string[]) => {
  let cleaned = 0;
  if (tables.has('event_sequence') && tables.has('session_v2')) {
    const targetIds = new Set<string>(prunedIds);
    for (const row of db.all("SELECT aggregate_id FROM event_sequence WHERE aggregate_id LIKE 'ses_%' AND aggregate_id NOT IN (SELECT id FROM session_v2)")) {
      const parsed = aggregateIdRowSchema.safeParse(row);
      if (parsed.success) targetIds.add(parsed.data.aggregate_id);
    }
    for (const aggregateId of targetIds) {
      db.run('DELETE FROM event_sequence WHERE aggregate_id = ?', [aggregateId]);
      cleaned += 1;
    }
  }
  if (tables.has('job') && tables.has('session_v2')) {
    const rows = db.all('SELECT notification_id AS id FROM job WHERE session_id NOT IN (SELECT id FROM session_v2)');
    for (const row of rows) {
      const parsed = idListRowSchema.safeParse(row);
      if (!parsed.success) continue;
      db.run('DELETE FROM job WHERE notification_id = ?', [parsed.data.id]);
      cleaned += 1;
    }
  }
  if (tables.has('blob') && tables.has('blob_ref')) {
    const staleBlobs = parseCount(db, 'SELECT COUNT(*) AS value FROM blob WHERE hash NOT IN (SELECT hash FROM blob_ref)');
    if (staleBlobs > 0) {
      db.run('DELETE FROM blob WHERE hash NOT IN (SELECT hash FROM blob_ref)');
      cleaned += staleBlobs;
    }
  }
  return cleaned;
};

export const runOpenCodeDbMaintenance = (options: DbMaintenanceOptions): DbMaintenanceOutcome => {
  const {
    env = process.env,
    dbPath = resolveOpenCodeDbPath(env),
    settings,
    force = false,
    topUpStatus,
    archivedSessionIds = [],
    pinnedSessionIds = [],
    fileSystem = fs,
    logger = console,
    now = Date.now,
    onAfterCompact,
  } = options;

  const open = loadSqliteOpener();
  if (!open) return { status: 'unavailable', reason: 'no-sqlite-runtime', prunedSessions: 0, purgedV1Rows: 0, cleanedOrphans: 0 };

  const statsBefore = inspectOpenCodeDb({ env, dbPath, fileSystem });
  if (!statsBefore) return { status: 'unavailable', reason: 'no-sqlite-runtime', prunedSessions: 0, purgedV1Rows: 0, cleanedOrphans: 0 };
  if (!statsBefore.exists) {
    return { status: 'skipped', reason: 'no-database', statsBefore, prunedSessions: 0, purgedV1Rows: 0, cleanedOrphans: 0 };
  }

  const timestamp = now();
  if (!force) {
    const decision = shouldRunAutoMaintenance(statsBefore, settings, timestamp);
    if (!decision.due) {
      return { status: 'skipped', reason: decision.reason, statsBefore, prunedSessions: 0, purgedV1Rows: 0, cleanedOrphans: 0 };
    }
  }

  let backupPath: string | undefined;
  let db: SqliteConnection | undefined;
  try {
    db = open(dbPath);
    db.exec('PRAGMA busy_timeout = 3000');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    db = undefined;

    backupPath = path.join(path.dirname(dbPath), `${BACKUP_PREFIX}${timestamp}`);
    fileSystem.copyFileSync(dbPath, backupPath);
    pruneOldBackups(dbPath, backupPath, fileSystem);
  } catch (error) {
    try {
      db?.close();
    } catch {
      db = undefined;
    }
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('[OpenCode] Database maintenance skipped before backup:', message);
    return { status: 'unavailable', reason: message, statsBefore, prunedSessions: 0, purgedV1Rows: 0, cleanedOrphans: 0 };
  }

  const archivedSet = new Set(archivedSessionIds);
  const pinnedSet = new Set(pinnedSessionIds);

  try {
    const activeDb = open(dbPath);
    db = activeDb;
    activeDb.exec('PRAGMA busy_timeout = 3000');
    const tables = readExistingTables(activeDb);
    const kvRowBefore = readMigrationKv(activeDb, tables);
    const archivedCountBefore = tables.has('session_v2')
      ? parseCount(activeDb, 'SELECT COUNT(*) AS value FROM session_v2 WHERE time_archived IS NOT NULL')
      : 0;

    let purgedV1Rows = 0;
    let prunedSessions = 0;
    let cleanedOrphans = 0;

    activeDb.exec('PRAGMA foreign_keys = ON');
    activeDb.transaction(() => {
      const safeToPurgeV1 = settings.purgeCompletedV1
        && topUpStatus !== 'scheduled'
        && topUpStatus !== 'unsafe'
        && isMigrationCompleted(kvRowBefore)
        && (!tables.has('session') || !tables.has('session_v2')
          || parseCount(activeDb, 'SELECT COUNT(*) AS value FROM session WHERE id NOT IN (SELECT id FROM session_v2)') === 0);

      if (safeToPurgeV1) {
        purgedV1Rows = purgeLegacyV1Tables(activeDb, tables);
      }

      const prunedIds = selectSessionsToPrune(activeDb, tables, settings, archivedSet, pinnedSet, timestamp);
      prunedSessions = deletePrunedSessions(activeDb, prunedIds);
      cleanedOrphans = cleanupOrphans(activeDb, tables, prunedIds);
    });

    activeDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    activeDb.exec('VACUUM');
    activeDb.exec('ANALYZE');
    onAfterCompact?.(activeDb);

    const integrityRow = integrityRowSchema.safeParse(activeDb.get('PRAGMA integrity_check'));
    if (!integrityRow.success || integrityRow.data.integrity_check !== 'ok') {
      throw new Error(`integrity check failed: ${integrityRow.success ? integrityRow.data.integrity_check : 'unknown'}`);
    }

    const kvRowAfter = readMigrationKv(activeDb, tables);
    const kvUnchanged = kvRowBefore === null
      ? kvRowAfter === null
      : kvRowAfter !== null && kvRowAfter.value === kvRowBefore.value && kvRowAfter.time_updated === kvRowBefore.time_updated;
    if (!kvUnchanged) {
      throw new Error('migration state kv invariant violated');
    }

    const archivedCountAfter = tables.has('session_v2')
      ? parseCount(activeDb, 'SELECT COUNT(*) AS value FROM session_v2 WHERE time_archived IS NOT NULL')
      : 0;
    if (archivedCountAfter !== archivedCountBefore) {
      throw new Error(`archived session count changed (${archivedCountBefore} -> ${archivedCountAfter})`);
    }

    activeDb.close();
    db = undefined;

    const statsAfter = inspectOpenCodeDb({ env, dbPath, fileSystem }) ?? statsBefore;
    return {
      status: 'completed',
      statsBefore,
      statsAfter,
      prunedSessions,
      purgedV1Rows,
      cleanedOrphans,
      backupPath,
      completedAt: timestamp,
    };
  } catch (error) {
    try {
      db?.close();
    } catch {
      db = undefined;
    }
    const message = error instanceof Error ? error.message : String(error);
    try {
      if (backupPath) restoreBackup(dbPath, backupPath, fileSystem);
      logger.warn(`[OpenCode] Database maintenance failed and restored backup (${backupPath}): ${message}`);
    } catch (restoreError) {
      logger.warn(
        `[OpenCode] Database maintenance failed (${message}) and backup restore failed:`,
        restoreError instanceof Error ? restoreError.message : restoreError,
      );
    }
    return {
      status: 'rolled-back',
      reason: message,
      statsBefore,
      prunedSessions: 0,
      purgedV1Rows: 0,
      cleanedOrphans: 0,
      backupPath,
    };
  }
};
