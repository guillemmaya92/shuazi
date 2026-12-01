/* ── Where the dictionary tables come from ──
   The app needs whole tables (words ≈ 11 700 rows, chars, components, component_char…) before it
   can show anything. They are looked for in this order, fastest first:

   1. The copy saved on this device (IndexedDB). No network at all.
   2. The deploy snapshot: the same tables as static files (data/<table>.json, written by
      scripts/build/export-dictionary.mjs on every deploy). One compressed download from the
      CDN, which the page's <head> starts in parallel with the code (see app.html). Used only on
      a first visit, or after this device's copy was cleared. Saved as (1) afterwards.
   3. The API (Supabase), downloading page by page. The fallback when there is no snapshot.

   A saved copy is trusted for MAX_AGE_MS without asking anyone. Older than that it is STILL used
   right away, and a fresh copy is downloaded a few seconds later (after the app has started);
   if it differs, `onFresh(rows)` lets the caller swap it in and repaint. The age of a copy that
   came from the snapshot is the age of the snapshot, so a snapshot older than MAX_AGE_MS is
   refreshed from the API shortly after the first start.

   Admin edits (meaning, HSK level, add / delete a word) call invalidateDictionaryCache(): the
   saved copy is dropped and snapshots built before that moment are ignored, so the old rows can
   never come back; the next launch downloads from the API.

   Rows are stored as the JSON the server sent (before the app localizes them), as a string:
   taken synchronously, so nothing the caller does to the rows afterwards can change it, and
   comparing two copies is a plain string comparison.

   Bump CACHE_VERSION whenever the columns of a table change (js/dictionary-tables.js). Without
   IndexedDB (private mode, blocked storage) everything still works, just without the saved copy. */

const DB_NAME = 'shuazi-data';
const STORE = 'tables';
const CACHE_VERSION = 1;
const MAX_AGE_MS = 6 * 60 * 60 * 1000;   // how long a copy is trusted without asking the server
const REFRESH_DELAY_MS = 4000;           // background refreshes wait until the app has started
const SNAPSHOT_DIR = './data/';
const TABLES = ['chars', 'words', 'radicals', 'components', 'component_char', 'pos_tags'];
const keyOf = name => `v${CACHE_VERSION}:${name}`;

// Two flags in localStorage because the page <head> reads them synchronously, before any module
// runs: whether to preload the snapshot (only when there is no saved copy yet), and the moment
// after which a snapshot is acceptable again.
const SAVED_FLAG = 'shuazi-dict-saved';
const FRESH_AFTER = 'shuazi-dict-fresh-after';
const lsGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } };
const lsDel = k => { try { localStorage.removeItem(k); } catch { /* ignore */ } };

let dbPromise = null;
function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise(resolve => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = req.onblocked = () => resolve(null);
    } catch { resolve(null); }
  });
  return dbPromise;
}

async function idbGet(key) {
  const db = await openDb();
  if (!db) return null;
  return new Promise(resolve => {
    try {
      const req = db.transaction(STORE).objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}

// Resolves once the write is committed (true) or failed (false); never throws.
async function idbPut(key, value) {
  const db = await openDb();
  if (!db) return false;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(value, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = tx.onabort = () => resolve(false);
    } catch { resolve(false); }
  });
}

async function idbDelete(keys) {
  const db = await openDb();
  if (!db) return false;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      keys.forEach(k => tx.objectStore(STORE).delete(k));
      tx.oncomplete = () => resolve(true);
      tx.onerror = tx.onabort = () => resolve(false);
    } catch { resolve(false); }
  });
}

// Saves a table on the device and remembers that there is a copy (so the next first-paint
// preload is skipped).
async function save(key, json, at) {
  if (await idbPut(key, { json, at })) lsSet(SAVED_FLAG, '1');
}

const parse = (json, at) => {
  if (typeof json !== 'string') return null;
  try {
    const rows = JSON.parse(json);
    return Array.isArray(rows) && rows.length ? { json, rows, at: at || 0 } : null;
  } catch { return null; }
};

// ── Deploy snapshot ──────────────────────────────────────────────────────────
let snapshotAtPromise = null;
function snapshotAt() {
  snapshotAtPromise ||= fetch(`${SNAPSHOT_DIR}manifest.json`)
    .then(r => (r.ok ? r.json() : null))
    .then(m => Number(m?.at) || 0)
    .catch(() => 0);
  return snapshotAtPromise;
}

// The table from the snapshot, or null (no snapshot, not complete, or older than the last admin
// change made on this device).
async function loadSnapshot(name) {
  try {
    const [res, at] = await Promise.all([fetch(`${SNAPSHOT_DIR}${name}.json`), snapshotAt()]);
    if (!res.ok || !at || at <= Number(lsGet(FRESH_AFTER) || 0)) return null;
    return parse(await res.text(), at);
  } catch { return null; }
}

/**
 * The rows of a table: saved copy, else deploy snapshot, else `fetcher()` (the real API download).
 * @param name     table name (also the cache key and the snapshot file name)
 * @param fetcher  async () => rows
 * @param onFresh  called with the new rows when a background refresh found a different table
 */
export async function cachedTable(name, fetcher, { onFresh } = {}) {
  const key = keyOf(name);
  const hit = await idbGet(key);
  let copy = parse(hit?.json, hit?.at);
  if (!copy) {
    copy = await loadSnapshot(name);
    if (copy) save(key, copy.json, copy.at);   // not awaited: the app must not wait for the disk
  }

  if (copy) {
    if (Date.now() - copy.at > MAX_AGE_MS) {
      setTimeout(() => {
        fetcher().then(async fresh => {
          if (!Array.isArray(fresh) || !fresh.length) return;
          const json = JSON.stringify(fresh);
          await save(key, json, Date.now());
          if (json !== copy.json) onFresh?.(fresh);
        }).catch(e => console.warn(`${name}: background refresh failed:`, e));
      }, REFRESH_DELAY_MS);
    }
    return copy.rows;
  }

  const fresh = await fetcher();
  if (Array.isArray(fresh) && fresh.length) {
    const json = JSON.stringify(fresh);   // before the caller localizes (mutates) the rows
    save(key, json, Date.now());
  }
  return fresh;
}

// Forget every saved table and every snapshot built so far: the next launch downloads from the
// API. Called after an admin changes the dictionary, so the old rows can never come back.
export function invalidateDictionaryCache() {
  lsDel(SAVED_FLAG);
  lsSet(FRESH_AFTER, String(Date.now()));
  return idbDelete(TABLES.map(keyOf));
}
