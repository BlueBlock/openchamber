import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  AUTO_MAINTENANCE_INTERVAL_MS,
  BLOAT_BYTES_THRESHOLD,
  BLOAT_RATIO_THRESHOLD,
  inspectOpenCodeDb,
  resolveOpenCodeDbPath,
  runOpenCodeDbMaintenance,
  shouldRunAutoMaintenance,
} from './db-maintenance.js';

const sqlite = (() => {
  try {
    return createRequire(import.meta.url)('node:sqlite');
  } catch {
    return null;
  }
})();

const MIGRATION_KEY = 'migration.v1-v2';
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY_MS;

let dir;
let dbPath;

const openDb = () => new sqlite.DatabaseSync(dbPath);

const defaultSettings = (overrides = {}) => ({
  auto: true,
  sessionRetentionDays: 0,
  pruneAbandonedDays: 0,
  purgeCompletedV1: true,
  lastMaintenanceAt: null,
  ...overrides,
});

const createDatabase = () => {
  const db = openDb();
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT);
    CREATE TABLE session_share (session_id TEXT PRIMARY KEY, url TEXT);
    CREATE TABLE todo (session_id TEXT, content TEXT);
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      fork_session_id TEXT,
      metadata TEXT,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      time_archived INTEGER
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE,
      type TEXT,
      time_created INTEGER
    );
    CREATE TABLE session_part (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE
    );
    CREATE TABLE automation (
      id TEXT PRIMARY KEY,
      session_id TEXT
    );
    CREATE TABLE event_sequence (
      aggregate_id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL
    );
    CREATE TABLE job (
      notification_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL
    );
    CREATE TABLE blob (
      hash TEXT PRIMARY KEY,
      bytes BLOB
    );
    CREATE TABLE blob_ref (
      session_id TEXT NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE,
      hash TEXT NOT NULL
    );
  `);
  db.close();
};

const readCount = (table) => {
  const db = openDb();
  const value = Number(db.prepare(`SELECT COUNT(*) AS value FROM "${table}"`).all()[0].value);
  db.close();
  return value;
};

const tableExists = (table) => {
  const db = openDb();
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").all(table)[0];
  db.close();
  return Boolean(row);
};

const readIds = (table, column = 'id') => {
  const db = openDb();
  const rows = db.prepare(`SELECT "${column}" AS val FROM "${table}" ORDER BY val ASC`).all();
  db.close();
  return rows.map((row) => row.val);
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-db-maint-'));
  dbPath = path.join(dir, 'opencode.db');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('resolveOpenCodeDbPath', () => {
  it('resolves OPENCODE_DB relative to data dir or defaults to opencode.db', () => {
    const dataDir = resolveOpenCodeDbPath({ XDG_DATA_HOME: dir });
    expect(dataDir).toBe(path.join(dir, 'opencode', 'opencode.db'));
    expect(resolveOpenCodeDbPath({ XDG_DATA_HOME: dir, OPENCODE_DB: 'custom.sqlite' }))
      .toBe(path.join(dir, 'opencode', 'custom.sqlite'));
  });
});

describe('shouldRunAutoMaintenance', () => {
  const baseStats = (overrides = {}) => ({
    exists: true,
    dbPath: '/tmp/opencode.db',
    dbBytes: 1000,
    walBytes: 0,
    shmBytes: 0,
    totalBytes: 1000,
    pageSize: 4096,
    pageCount: 100,
    freelistCount: 0,
    freelistBytes: 0,
    reclaimableBytes: 0,
    bloatRatio: 0,
    migrationCompleted: true,
    unmigratedV1Sessions: 0,
    v1RowCount: 0,
    orphanEventSeqCount: 0,
    sessionCount: 5,
    archivedCount: 0,
    ...overrides,
  });

  it('respects auto disabled and missing database', () => {
    expect(shouldRunAutoMaintenance(baseStats(), defaultSettings({ auto: false }), NOW))
      .toEqual({ due: false, reason: 'auto-disabled' });
    expect(shouldRunAutoMaintenance(baseStats({ exists: false }), defaultSettings(), NOW))
      .toEqual({ due: false, reason: 'no-database' });
  });

  it('rate-limits clean runs to once every 7 days unless bloat or v1 purge triggers', () => {
    expect(shouldRunAutoMaintenance(
      baseStats({ reclaimableBytes: 4096 }),
      defaultSettings({ lastMaintenanceAt: NOW - DAY_MS }),
      NOW,
    )).toEqual({ due: false, reason: 'rate-limited' });
    expect(shouldRunAutoMaintenance(
      baseStats(),
      defaultSettings({ lastMaintenanceAt: NOW - AUTO_MAINTENANCE_INTERVAL_MS }),
      NOW,
    )).toEqual({ due: false, reason: 'clean' });
    expect(shouldRunAutoMaintenance(
      baseStats({ reclaimableBytes: 4096 }),
      defaultSettings({ lastMaintenanceAt: NOW - AUTO_MAINTENANCE_INTERVAL_MS }),
      NOW,
    )).toEqual({ due: true, reason: 'scheduled' });
    expect(shouldRunAutoMaintenance(
      baseStats({ bloatRatio: BLOAT_RATIO_THRESHOLD + 0.01 }),
      defaultSettings({ lastMaintenanceAt: NOW - DAY_MS }),
      NOW,
    )).toEqual({ due: true, reason: 'bloat-threshold' });
    expect(shouldRunAutoMaintenance(
      baseStats({ reclaimableBytes: BLOAT_BYTES_THRESHOLD + 1 }),
      defaultSettings({ lastMaintenanceAt: NOW - DAY_MS }),
      NOW,
    )).toEqual({ due: true, reason: 'bloat-threshold' });
    expect(shouldRunAutoMaintenance(
      baseStats({ v1RowCount: 5 }),
      defaultSettings({ lastMaintenanceAt: NOW - DAY_MS, purgeCompletedV1: true }),
      NOW,
    )).toEqual({ due: true, reason: 'pending-v1-purge' });
  });
});

describe.skipIf(!sqlite)('runOpenCodeDbMaintenance', () => {
  it('protects archived roots and subtrees with archived descendants, metadata pins, automations, and surviving forks', () => {
    createDatabase();
    const db = openDb();
    db.prepare('INSERT INTO kv (key, value, time_created, time_updated) VALUES (?, ?, ?, ?)').run(
      MIGRATION_KEY,
      JSON.stringify({ phase: 'completed' }),
      1,
      50,
    );
    const oldTs = NOW - 90 * DAY_MS;
    const recentTs = NOW - 5 * DAY_MS;
    const insertSession = db.prepare(
      'INSERT INTO session_v2 (id, parent_id, fork_session_id, metadata, time_created, time_updated, time_archived) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    insertSession.run('ses_prune_old', null, null, null, oldTs, oldTs, null);
    insertSession.run('ses_arch_root', null, null, null, oldTs, oldTs, oldTs);
    insertSession.run('ses_arch_child', 'ses_arch_root', null, null, oldTs, oldTs, null);
    insertSession.run('ses_parent_with_arch_child', null, null, null, oldTs, oldTs, null);
    insertSession.run('ses_arch_descendant', 'ses_parent_with_arch_child', null, null, oldTs, oldTs, oldTs);
    insertSession.run('ses_overlay_arch', null, null, null, oldTs, oldTs, null);
    insertSession.run('ses_meta_pinned', null, null, JSON.stringify({ openchamber: { pinned: { at: 123 } } }), oldTs, oldTs, null);
    insertSession.run('ses_ui_pinned', null, null, null, oldTs, oldTs, null);
    insertSession.run('ses_auto', null, null, null, oldTs, oldTs, null);
    insertSession.run('ses_fork_ancestor', null, null, null, oldTs, oldTs, null);
    insertSession.run('ses_fork_surviving', null, 'ses_fork_ancestor', null, recentTs, recentTs, null);
    insertSession.run('ses_active_parent', null, null, null, oldTs, oldTs, null);
    insertSession.run('ses_active_child', 'ses_active_parent', null, null, oldTs, recentTs, null);

    db.prepare('INSERT INTO automation (id, session_id) VALUES (?, ?)').run('auto_1', 'ses_auto');
    for (const id of readIds('session_v2')) {
      db.prepare('INSERT INTO session_message (id, session_id, type, time_created) VALUES (?, ?, ?, ?)').run(
        `msg_${id}`,
        id,
        'user',
        oldTs,
      );
    }
    db.close();

    const outcome = runOpenCodeDbMaintenance({
      dbPath,
      settings: defaultSettings({ sessionRetentionDays: 60 }),
      archivedSessionIds: ['ses_overlay_arch'],
      pinnedSessionIds: ['ses_ui_pinned'],
      now: () => NOW,
      logger: { log: () => {}, warn: () => {} },
    });

    expect(outcome.status).toBe('completed');
    expect(outcome.prunedSessions).toBe(1);
    const remaining = readIds('session_v2');
    expect(remaining).not.toContain('ses_prune_old');
    expect(remaining).toContain('ses_arch_root');
    expect(remaining).toContain('ses_arch_child');
    expect(remaining).toContain('ses_parent_with_arch_child');
    expect(remaining).toContain('ses_arch_descendant');
    expect(remaining).toContain('ses_overlay_arch');
    expect(remaining).toContain('ses_meta_pinned');
    expect(remaining).toContain('ses_ui_pinned');
    expect(remaining).toContain('ses_auto');
    expect(remaining).toContain('ses_fork_ancestor');
    expect(remaining).toContain('ses_fork_surviving');
    expect(remaining).toContain('ses_active_parent');
    expect(remaining).toContain('ses_active_child');
    expect(readCount('session_message')).toBe(remaining.length);
  });

  it('prunes only childless unarchived roots with <= 2 messages when pruneAbandonedDays is set', () => {
    createDatabase();
    const db = openDb();
    const oldTs = NOW - 15 * DAY_MS;
    const insertSession = db.prepare(
      'INSERT INTO session_v2 (id, parent_id, fork_session_id, metadata, time_created, time_updated, time_archived) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    insertSession.run('ses_empty', null, null, null, oldTs, oldTs, null);
    insertSession.run('ses_two_msgs', null, null, null, oldTs, oldTs, null);
    insertSession.run('ses_three_msgs', null, null, null, oldTs, oldTs, null);
    insertSession.run('ses_has_child', null, null, null, oldTs, oldTs, null);
    insertSession.run('ses_sub_child', 'ses_has_child', null, null, oldTs, oldTs, null);

    const insertMsg = db.prepare('INSERT INTO session_message (id, session_id, type, time_created) VALUES (?, ?, ?, ?)');
    insertMsg.run('m1', 'ses_two_msgs', 'user', oldTs);
    insertMsg.run('m2', 'ses_two_msgs', 'assistant', oldTs);
    insertMsg.run('m3', 'ses_three_msgs', 'user', oldTs);
    insertMsg.run('m4', 'ses_three_msgs', 'assistant', oldTs);
    insertMsg.run('m5', 'ses_three_msgs', 'user', oldTs);
    db.close();

    const outcome = runOpenCodeDbMaintenance({
      dbPath,
      settings: defaultSettings({ pruneAbandonedDays: 7 }),
      force: true,
      now: () => NOW,
      logger: { log: () => {}, warn: () => {} },
    });

    expect(outcome.status).toBe('completed');
    expect(outcome.prunedSessions).toBe(2);
    expect(readIds('session_v2')).toEqual(['ses_has_child', 'ses_sub_child', 'ses_three_msgs']);
  });

  it('purges legacy v1 rows without dropping tables or mutating migration kv, and only when safe', () => {
    createDatabase();
    const db = openDb();
    db.prepare('INSERT INTO kv (key, value, time_created, time_updated) VALUES (?, ?, ?, ?)').run(
      MIGRATION_KEY,
      JSON.stringify({ phase: 'completed' }),
      1,
      50,
    );
    db.prepare('INSERT INTO session_v2 (id, time_created, time_updated) VALUES (?, ?, ?)').run('ses_1', 1, NOW);
    db.prepare('INSERT INTO session (id, project_id, time_created, time_updated) VALUES (?, ?, ?, ?)').run('ses_1', 'p', 1, 1);
    db.prepare('INSERT INTO message (id, session_id, time_created) VALUES (?, ?, ?)').run('vm_1', 'ses_1', 1);
    db.prepare('INSERT INTO part (id, message_id, session_id) VALUES (?, ?, ?)').run('vp_1', 'vm_1', 'ses_1');
    db.prepare('INSERT INTO session_share (session_id, url) VALUES (?, ?)').run('ses_1', 'https://example.invalid');
    db.prepare('INSERT INTO todo (session_id, content) VALUES (?, ?)').run('ses_1', 'x');
    db.close();

    const blockedByTopUp = runOpenCodeDbMaintenance({
      dbPath,
      settings: defaultSettings({ purgeCompletedV1: true }),
      topUpStatus: 'scheduled',
      force: true,
      now: () => NOW,
      logger: { log: () => {}, warn: () => {} },
    });
    expect(blockedByTopUp.purgedV1Rows).toBe(0);
    expect(readCount('session')).toBe(1);

    const db2 = openDb();
    db2.prepare('INSERT INTO session (id, project_id, time_created, time_updated) VALUES (?, ?, ?, ?)').run('ses_unmigrated', 'p', 1, 1);
    db2.close();
    const blockedByUnmigrated = runOpenCodeDbMaintenance({
      dbPath,
      settings: defaultSettings({ purgeCompletedV1: true }),
      topUpStatus: 'skipped',
      force: true,
      now: () => NOW,
      logger: { log: () => {}, warn: () => {} },
    });
    expect(blockedByUnmigrated.purgedV1Rows).toBe(0);

    const db3 = openDb();
    db3.prepare("DELETE FROM session WHERE id = 'ses_unmigrated'").run();
    db3.close();

    const purged = runOpenCodeDbMaintenance({
      dbPath,
      settings: defaultSettings({ purgeCompletedV1: true }),
      topUpStatus: 'skipped',
      force: true,
      now: () => NOW,
      logger: { log: () => {}, warn: () => {} },
    });

    expect(purged.status).toBe('completed');
    expect(purged.purgedV1Rows).toBe(5);
    for (const table of ['session', 'message', 'part', 'session_share', 'todo']) {
      expect(tableExists(table)).toBe(true);
      expect(readCount(table)).toBe(0);
    }
    const dbCheck = openDb();
    const kv = dbCheck.prepare('SELECT value, time_updated FROM kv WHERE key = ?').all(MIGRATION_KEY)[0];
    dbCheck.close();
    expect(JSON.parse(kv.value)).toEqual({ phase: 'completed' });
    expect(kv.time_updated).toBe(50);
  });

  it('cleans orphaned session event_sequence, job, and unreferenced blob rows while preserving non-session sequences', () => {
    createDatabase();
    const db = openDb();
    const oldTs = NOW - 90 * DAY_MS;
    db.prepare('INSERT INTO session_v2 (id, time_created, time_updated) VALUES (?, ?, ?)').run('ses_live', NOW, NOW);
    db.prepare('INSERT INTO event_sequence (aggregate_id, seq) VALUES (?, ?)').run('global', 42);
    db.prepare('INSERT INTO event_sequence (aggregate_id, seq) VALUES (?, ?)').run('ses_live', 10);
    db.prepare('INSERT INTO event_sequence (aggregate_id, seq) VALUES (?, ?)').run('ses_ghost', 99);
    db.prepare('INSERT INTO job (notification_id, session_id) VALUES (?, ?)').run('job_live', 'ses_live');
    db.prepare('INSERT INTO job (notification_id, session_id) VALUES (?, ?)').run('job_ghost', 'ses_ghost');
    db.prepare('INSERT INTO blob (hash, bytes) VALUES (?, ?)').run('hash_live', new Uint8Array([1]));
    db.prepare('INSERT INTO blob (hash, bytes) VALUES (?, ?)').run('hash_stale', new Uint8Array([2]));
    db.prepare('INSERT INTO blob_ref (session_id, hash) VALUES (?, ?)').run('ses_live', 'hash_live');
    db.prepare('INSERT INTO session_v2 (id, time_created, time_updated) VALUES (?, ?, ?)').run('ses_expired', oldTs, oldTs);
    db.prepare('INSERT INTO event_sequence (aggregate_id, seq) VALUES (?, ?)').run('ses_expired', 7);
    db.close();

    const outcome = runOpenCodeDbMaintenance({
      dbPath,
      settings: defaultSettings({ sessionRetentionDays: 30 }),
      force: true,
      now: () => NOW,
      logger: { log: () => {}, warn: () => {} },
    });

    expect(outcome.status).toBe('completed');
    expect(outcome.prunedSessions).toBe(1);
    expect(outcome.cleanedOrphans).toBe(4);
    expect(readIds('event_sequence', 'aggregate_id')).toEqual(['global', 'ses_live']);
    expect(readIds('job', 'notification_id')).toEqual(['job_live']);
    expect(readIds('blob', 'hash')).toEqual(['hash_live']);
  });

  it('keeps only the latest pre-compact backup file and rolls back verbatim when verification fails', () => {
    createDatabase();
    fs.writeFileSync(`${dbPath}.pre-compact-100`, 'stale-backup');
    const db = openDb();
    db.prepare('INSERT INTO kv (key, value, time_created, time_updated) VALUES (?, ?, ?, ?)').run(
      MIGRATION_KEY,
      JSON.stringify({ phase: 'completed' }),
      1,
      50,
    );
    db.prepare('INSERT INTO session_v2 (id, time_created, time_updated, time_archived) VALUES (?, ?, ?, ?)').run(
      'ses_archived',
      1,
      1,
      10,
    );
    const oldTs = NOW - 90 * DAY_MS;
    db.prepare('INSERT INTO session_v2 (id, time_created, time_updated) VALUES (?, ?, ?)').run('ses_pruned', oldTs, oldTs);
    db.close();

    const rolledBack = runOpenCodeDbMaintenance({
      dbPath,
      settings: defaultSettings({ sessionRetentionDays: 30 }),
      force: true,
      now: () => NOW,
      logger: { log: () => {}, warn: () => {} },
      onAfterCompact: (activeDb) => {
        activeDb.run("UPDATE kv SET value = '{\"phase\":\"broken\"}' WHERE key = ?", [MIGRATION_KEY]);
      },
    });

    expect(rolledBack.status).toBe('rolled-back');
    expect(fs.existsSync(`${dbPath}.pre-compact-100`)).toBe(false);
    expect(fs.existsSync(`${dbPath}.pre-compact-${NOW}`)).toBe(true);
    expect(readIds('session_v2')).toEqual(['ses_archived', 'ses_pruned']);

    const rolledBackArchiveCheck = runOpenCodeDbMaintenance({
      dbPath,
      settings: defaultSettings(),
      force: true,
      now: () => NOW + 1000,
      logger: { log: () => {}, warn: () => {} },
      onAfterCompact: (activeDb) => {
        activeDb.run("DELETE FROM session_v2 WHERE id = 'ses_archived'");
      },
    });

    expect(rolledBackArchiveCheck.status).toBe('rolled-back');
    expect(readIds('session_v2')).toEqual(['ses_archived', 'ses_pruned']);
    expect(inspectOpenCodeDb({ dbPath }).archivedCount).toBe(1);
  });
});
