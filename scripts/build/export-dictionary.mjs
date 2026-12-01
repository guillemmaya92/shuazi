#!/usr/bin/env node
// Writes the dictionary tables as static files (public/data/<table>.json + manifest.json).
//
// Why: on a FIRST visit the app has nothing saved on the device, and downloading ~3 MB of
// tables through the API means: wait for the code, wait for the Supabase library, ask how many
// rows there are, then fetch a dozen pages. The same data as a static file can be requested from
// the page's <head>, in parallel with the code, as ONE compressed download from the CDN. The
// app uses it only to start (see js/data-cache.js) and still refreshes from the API behind the
// scenes once it is older than a few hours, so a stale snapshot never stays for long.
//
// Runs in CI before the fingerprint step (see .github/workflows/deploy.yml). The data is public
// (the tables have a public read policy), so it only needs the anon key already shipped in
// public/js/config.js. It NEVER fails the deploy: if anything goes wrong it removes what it wrote
// and exits 0, and the app simply keeps loading from the API as before.
//
//   node scripts/build/export-dictionary.mjs

import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { DICTIONARY_TABLES } from '../../public/js/dictionary-tables.js';

const OUT = 'public/data';
const PAGE = 1000;          // PostgREST's default cap per request
const PARALLEL = 6;

const config = readFileSync('public/js/config.js', 'utf8');
const URL_ = /SUPA_URL\s*=\s*'([^']+)'/.exec(config)?.[1];
const KEY = /SUPA_KEY\s*=\s*'([^']+)'/.exec(config)?.[1];

async function page(table, def, from) {
  const qs = `select=${def.columns.replace(/\s+/g, '')}&order=${def.order.join(',')}`;
  const res = await fetch(`${URL_}/rest/v1/${table}?${qs}`, {
    headers: {
      apikey: KEY,
      Authorization: `Bearer ${KEY}`,
      Range: `${from}-${from + PAGE - 1}`,
      'Range-Unit': 'items',
      Prefer: 'count=exact',
    },
  });
  if (!res.ok) throw new Error(`${table}: HTTP ${res.status} ${await res.text().catch(() => '')}`.slice(0, 300));
  const total = Number(/\/(\d+)$/.exec(res.headers.get('content-range') || '')?.[1]);
  return { rows: await res.json(), total };
}

async function exportTable(table, def) {
  const first = await page(table, def, 0);
  if (!Number.isFinite(first.total)) throw new Error(`${table}: no row count in the response`);
  const starts = [];
  for (let from = PAGE; from < first.total; from += PAGE) starts.push(from);
  const pages = [first.rows];
  for (let i = 0; i < starts.length; i += PARALLEL) {
    const batch = await Promise.all(starts.slice(i, i + PARALLEL).map(from => page(table, def, from)));
    batch.forEach(b => pages.push(b.rows));
  }
  const rows = pages.flat();
  if (rows.length !== first.total) throw new Error(`${table}: got ${rows.length} rows, expected ${first.total}`);
  return rows;
}

try {
  if (!URL_ || !KEY) throw new Error('could not read SUPA_URL / SUPA_KEY from public/js/config.js');
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  const t0 = Date.now();
  for (const [table, def] of Object.entries(DICTIONARY_TABLES)) {
    const rows = await exportTable(table, def);
    // Plain JSON.stringify: byte for byte what the app itself would save for the same rows,
    // which is how it tells whether a background refresh brought anything new.
    const json = JSON.stringify(rows);
    writeFileSync(`${OUT}/${table}.json`, json);
    console.log(`  ${table.padEnd(15)} ${String(rows.length).padStart(6)} rows  ${(json.length / 1024).toFixed(0).padStart(6)} KB`);
  }
  // Written last: its presence means the snapshot is complete.
  writeFileSync(`${OUT}/manifest.json`, JSON.stringify({ at: Date.now() }));
  console.log(`Dictionary snapshot written to ${OUT}/ in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
} catch (e) {
  console.warn(`Dictionary snapshot skipped (the app will load from the API): ${e.message}`);
  rmSync(OUT, { recursive: true, force: true });
}
