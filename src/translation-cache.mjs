import { mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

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
    db.exec("PRAGMA busy_timeout = 250; PRAGMA secure_delete = ON");
    db.exec("BEGIN IMMEDIATE");
    const result = action(db);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}

function withTranslations(action) {
  return withDatabase("translations.sqlite", (db) => {
    db.exec("CREATE TABLE IF NOT EXISTS translations (id TEXT PRIMARY KEY, value TEXT, created INTEGER, expires INTEGER)");
    return action(db);
  });
}

export function clearTranslations() {
  return withTranslations((db) => {
    const version = db.prepare("PRAGMA user_version").get().user_version;
    db.exec("DELETE FROM translations; PRAGMA user_version = " + (version + 1));
  });
}

export function translationCache(config, report) {
  if (!config.persistentCache || !config.cacheTTL || !config.cacheEntries) return;
  async function access(action) {
    try {
      return await withTranslations((db) => {
        const now = Date.now();
        db.prepare("DELETE FROM translations WHERE expires <= ? OR created <= ?").run(now, now - config.cacheTTL);
        return action(db, now);
      });
    } catch {
      report("cache_storage_failure");
    }
  }
  return {
    getMany(missingKeys) {
      return access((db) => {
        const version = db.prepare("PRAGMA user_version").get().user_version;
        const keys = missingKeys(version);
        const rows = new Map();
        for (let start = 0; start < keys.length; start += 500) {
          const batch = keys.slice(start, start + 500);
          const params = batch.map(() => "?").join(",");
          const query = db.prepare("SELECT id, value, created, expires FROM translations WHERE id IN (" + params + ")");
          for (const row of query.all(...batch)) {
            rows.set(row.id, { masked: row.value, expires: Math.min(row.expires, row.created + config.cacheTTL) });
          }
        }
        return { version, rows };
      });
    },
    set(id, value, version) {
      return access((db, now) => {
        // A manual clear also invalidates translations still in flight.
        if (db.prepare("PRAGMA user_version").get().user_version !== version) return;
        db.prepare("INSERT OR REPLACE INTO translations VALUES (?, ?, ?, ?)").run(id, value, now, now + config.cacheTTL);
        db.prepare("DELETE FROM translations WHERE rowid IN (SELECT rowid FROM translations ORDER BY rowid DESC LIMIT -1 OFFSET ?)")
          .run(config.cacheEntries);
      });
    },
  };
}
