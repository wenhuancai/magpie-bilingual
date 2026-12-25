import { randomUUID } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { digest } from "./text.mjs";

// Keep connections short-lived. The settings page and several plugin workers
// can use the same profile, including during a host reload.
export async function withDatabase(fileName, action) {
  const { DatabaseSync } = await import("node:sqlite");
  const directory = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "magpie", "bilingual");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, fileName);
  const handle = await open(file, "a", 0o600);
  await handle.close();
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 250; PRAGMA secure_delete = ON");
    if (fileName === "translations.sqlite" && db.prepare("PRAGMA page_count").get().page_count === 0) {
      db.exec("PRAGMA auto_vacuum = FULL");
    }
    db.exec("BEGIN IMMEDIATE");
    const result = action(db);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}

// A new random generation fences off both local memory and in-flight writers
// after eviction, clearing, or replacement of the database by another worker.
function withTranslations(action) {
  return withDatabase("translations.sqlite", (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, generation TEXT UNIQUE NOT NULL, touched INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_by_time ON sessions(touched);
      CREATE TABLE IF NOT EXISTS records (
        id TEXT NOT NULL, generation TEXT NOT NULL REFERENCES sessions(generation) ON DELETE CASCADE,
        value TEXT, PRIMARY KEY (generation, id)
      ) WITHOUT ROWID;`);
    return action(db, Date.now());
  });
}

function hasLegacy(db) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='translations'").get();
}

export function listSessions() {
  return withTranslations((db) => db.prepare(`SELECT id, touched FROM sessions
    WHERE EXISTS (SELECT 1 FROM records WHERE generation = sessions.generation)
    ORDER BY touched DESC`).all());
}

export function clearTranslations(id) {
  return withTranslations((db) => {
    if (id !== undefined) {
      if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("BILINGUAL_INVALID_SESSION");
      db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
      // Legacy keys are one-way digests. Suppress any unclaimed rows for this
      // session until the old table expires, without discarding other sessions.
      if (hasLegacy(db)) {
        db.exec("CREATE TABLE IF NOT EXISTS legacy_exclusions (id TEXT PRIMARY KEY)");
        db.prepare("INSERT OR IGNORE INTO legacy_exclusions VALUES (?)").run(id);
      }
      return;
    }
    db.exec("DELETE FROM sessions; DROP TABLE IF EXISTS translations; DROP TABLE IF EXISTS legacy_exclusions");
    const version = db.prepare("PRAGMA user_version").get().user_version;
    db.exec("PRAGMA user_version = " + (version + 1));
  });
}

function readRows(db, generation, keys) {
  const rows = new Map();
  for (let start = 0; start < keys.length; start += 500) {
    const batch = keys.slice(start, start + 500);
    const params = batch.map(() => "?").join(",");
    // The primary key limits work to the requested rows even for a very long session.
    const query = db.prepare("SELECT id, value FROM records WHERE generation = ? AND id IN (" + params + ")");
    for (const row of query.all(generation, ...batch)) rows.set(row.id, row.value);
  }
  return rows;
}

// The previous schema only knew the digest of session + recipe + source.
// Claim matching, unexpired rows when that source is first seen again.
function migrate(db, now, session, generation, keys, ttl) {
  db.prepare("DELETE FROM translations WHERE expires <= ? OR created <= ?").run(now, now - ttl);
  if (!db.prepare("SELECT 1 FROM translations LIMIT 1").get()) {
    db.exec("DROP TABLE translations; DROP TABLE IF EXISTS legacy_exclusions");
    return;
  }
  db.exec("CREATE TABLE IF NOT EXISTS legacy_exclusions (id TEXT PRIMARY KEY)");
  if (db.prepare("SELECT 1 FROM legacy_exclusions WHERE id = ?").get(session)) return;
  const claim = db.prepare("INSERT OR IGNORE INTO records SELECT id, ?, value FROM translations WHERE id = ?");
  const remove = db.prepare("DELETE FROM translations WHERE id = ?");
  for (const key of keys) {
    claim.run(generation, key);
    remove.run(key);
  }
}

// Bound live SQLite pages including indexes. Freed pages are reused by SQLite.
function limitSize(db, maxBytes) {
  const pageSize = db.prepare("PRAGMA page_size").get().page_size;
  const pages = db.prepare("PRAGMA page_count").get().page_count;
  if (pages * pageSize <= maxBytes) return;
  const free = db.prepare("PRAGMA freelist_count");
  if (hasLegacy(db) && (pages - free.get().freelist_count) * pageSize > maxBytes) {
    db.exec("DROP TABLE translations; DROP TABLE IF EXISTS legacy_exclusions");
  }
  while ((pages - free.get().freelist_count) * pageSize > maxBytes) {
    const oldest = db.prepare("SELECT id FROM sessions ORDER BY touched, rowid LIMIT 1").get();
    if (!oldest) break;
    db.prepare("DELETE FROM sessions WHERE id = ?").run(oldest.id);
  }
}

export function translationCache(config, report) {
  if (!config.persistentCache || !config.cacheTTL || !config.cacheEntries) return;
  const idle = config.sessionIdleDays * 86400000;
  const maxBytes = config.cacheMaxMiB * 1024 * 1024;
  async function access(action) {
    try {
      return await withTranslations(action);
    } catch {
      report("cache_storage_failure");
    }
  }
  return {
    getMany(session, missingKeys, historyKeys = [], expected) {
      const id = digest(session);
      return access((db, now) => {
        db.prepare("DELETE FROM sessions WHERE touched <= ?").run(now - idle);
        const stored = db.prepare("SELECT generation, touched FROM sessions WHERE id = ?").get(id);
        let version = stored?.generation;
        if (expected !== undefined && expected !== version) return;
        if (!version) {
          version = randomUUID();
          db.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run(id, version, now);
        } else if (stored.touched !== now) {
          db.prepare("UPDATE sessions SET touched = ? WHERE id = ?").run(now, id);
        }
        const keys = missingKeys(version);
        if (hasLegacy(db)) migrate(db, now, id, version, keys, config.cacheTTL);
        limitSize(db, maxBytes);
        const rows = readRows(db, version, keys);
        const history = readRows(db, version, historyKeys);
        return { version, rows, history };
      });
    },
    setMany(version, entries) {
      return access((db) => {
        const save = db.prepare(`INSERT OR REPLACE INTO records SELECT ?, generation, ? FROM sessions
          WHERE generation = ?`);
        for (const [id, value] of entries) save.run(id, value, version);
        limitSize(db, maxBytes);
      });
    },
    remember(version, keys, value) {
      return access((db) => {
        // A NULL value is a permanent ambiguity marker for this session.
        const save = db.prepare(`INSERT INTO records SELECT ?, generation, ? FROM sessions WHERE generation = ?
          ON CONFLICT(generation, id) DO UPDATE SET value = NULL WHERE records.value IS NOT excluded.value`);
        for (const key of keys) save.run(key, value, version);
        limitSize(db, maxBytes);
      });
    },
  };
}
