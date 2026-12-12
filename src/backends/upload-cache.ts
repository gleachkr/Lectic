import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { lecticCacheDir } from "../utils/xdg"

// Include the effective endpoint and credentials in the digest, never in
// the database. Hash the actual bytes, not the link or attachment title.
export function uploadKey(
  scope: (string | null | undefined)[], mime: string, bytes: Uint8Array,
): string {
  return createHash("sha256").update(JSON.stringify([scope, mime]))
    .update(bytes).digest("hex")
}

// Keep transactions local: no lock or open database across network calls.
// Concurrent misses can each upload a file; both expire independently.
function withCache<T>(fn: (db: Database) => T): T | undefined {
  try {
    const dir = join(lecticCacheDir(), "uploads")
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    using db = new Database(join(dir, "files.sqlite"))
    db.run(`CREATE TABLE IF NOT EXISTS uploads (
      key TEXT PRIMARY KEY, id TEXT NOT NULL, expires INTEGER NOT NULL
    )`)
    return fn(db)
  } catch {
    // Missing, busy, corrupt or read-only cache: proceed without it.
    return undefined
  }
}

// Leave time for request preparation and tool continuations. A persistent
// Astra turn also needs its full reasoning deadline left on the file.
export function requiredExpiry(turnMs = 0): number {
  return Date.now() + turnMs + 5 * 60_000
}

export function cachedUpload(key: string, neededUntil: number) {
  return withCache(db => {
    const row = db.query<{ id: string }, [string, number]>(
      "SELECT id FROM uploads WHERE key = ? AND expires > ?",
    ).get(key, neededUntil)
    return row?.id
  })
}

export function cacheUpload(
  key: string, id: string, expires: number,
): boolean {
  if (!Number.isSafeInteger(expires) || expires <= Date.now()) return false
  return withCache(db => {
    // Prune on writes only so concurrent cache hits need no write lock.
    db.run("DELETE FROM uploads WHERE expires <= ?", [Date.now()])
    db.run("INSERT OR REPLACE INTO uploads (key, id, expires) VALUES (?, ?, ?)",
      [key, id, expires])
    return true
  }) ?? false
}
