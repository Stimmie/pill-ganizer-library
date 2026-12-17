#!/usr/bin/env node
// Builds the offline medication library from openFDA bulk downloads (and, optionally, RxNorm ids).
//
//   node tools/library/generate.mjs --out out                 # real run (needs api.fda.gov + download.open.fda.gov)
//   node tools/library/generate.mjs --out out --ndc ndc.json --label labels.json --no-rxnorm --min-ndc 0 --min-labels 0
//
//   node tools/library/generate.mjs --out out --sign-only --sign-key-env LIBRARY_SIGNING_KEY   # sign out/manifest.json
// Output in --out: ndc-001.json.gz …, labels-001.json.gz …, manifest.json (+ manifest.json.sig with
// --sign-key-env). See README.md for the format.
// Memory stays small: zips are downloaded to --work-dir and read as streams, one record at a time.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';

import { loadSections } from './sections.mjs';
import { signManifestFile } from './sign.mjs';
import { jsonArrayObjects, openZipJsonEntry } from './stream.mjs';
import { buildManifest, LabelPicker, LIBRARY_SCHEMA, NDC_COLUMNS, parseTopDrugs, trimNdcProduct } from './transform.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DOWNLOAD_INDEX = 'https://api.fda.gov/download.json';
const RXNAV = 'https://rxnav.nlm.nih.gov/REST';
const DEFAULT_REPO = 'Stimmie/pill-ganizer-library';

function log(...a) {
  console.log(`[library] ${a.join(' ')}`);
}

async function fetchWithRetry(url, init = {}, tries = 6) {
  let last;
  for (let i = 0; i < tries; i++) {
    let wait = 1000 * 2 ** i;
    try {
      const res = await fetch(url, { ...init, headers: { 'User-Agent': 'pill-ganizer-library-generator', ...(init.headers ?? {}) } });
      if (res.ok) return res;
      last = new Error(`HTTP ${res.status} for ${url}`);
      // Other 4xx answers will not change on a retry.
      if (res.status < 500 && res.status !== 429) break;
      if (res.status === 429) {
        // Rate limited (openFDA's bulk download server does this): honour Retry-After, else back off for longer.
        const after = Number(res.headers.get('retry-after'));
        wait = Number.isFinite(after) && after > 0 ? after * 1000 : 15_000 * 2 ** i;
      }
      await res.body?.cancel().catch(() => {});
    } catch (e) {
      last = e;
    }
    if (i < tries - 1) await new Promise((r) => setTimeout(r, Math.min(wait, 300_000)));
  }
  throw last;
}

/** A local path, or a URL downloaded to the work dir. Returns the local path and whether to delete it after. */
async function localCopy(src, workDir) {
  if (!/^https?:\/\//.test(src)) return { path: src, temp: false };
  const path = join(workDir, src.split('/').pop().replace(/[^\w.-]/g, '_'));
  log('download', src);
  const res = await fetchWithRetry(src);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(path));
  return { path, temp: true };
}

/** Every record of a source (zip with one JSON file, or plain JSON), one at a time. */
async function* records(src, workDir) {
  const { path, temp } = await localCopy(src, workDir);
  try {
    const stream = path.endsWith('.zip') ? (await openZipJsonEntry(path)).stream : createReadStream(path);
    yield* jsonArrayObjects(stream);
  } finally {
    if (temp) await rm(path, { force: true });
  }
}

/** Writes rows into numbered gzip files of at most `perFile` rows each. */
class ChunkWriter {
  constructor(outDir, prefix, kind, perFile, baseUrl, extra = {}) {
    Object.assign(this, { outDir, prefix, kind, perFile, baseUrl, extra });
    this.rows = [];
    this.files = [];
    this.count = 0;
  }
  async add(row) {
    this.rows.push(row);
    this.count++;
    if (this.rows.length >= this.perFile) await this.flush();
  }
  async flush() {
    if (!this.rows.length) return;
    const name = `${this.prefix}-${String(this.files.length + 1).padStart(3, '0')}.json.gz`;
    const body = gzipSync(Buffer.from(JSON.stringify({ schema: LIBRARY_SCHEMA, kind: this.kind, ...this.extra, rows: this.rows })), { level: 9 });
    await writeFile(join(this.outDir, name), body);
    this.files.push({
      name,
      url: `${this.baseUrl}/${name}`,
      bytes: body.length,
      sha256: createHash('sha256').update(body).digest('hex'),
      kind: this.kind,
      rows: this.rows.length,
    });
    this.rows = [];
  }
}

async function rxJson(path) {
  const res = await fetchWithRetry(`${RXNAV}${path}`, { headers: { Accept: 'application/json' } });
  return res.json();
}

/** The RxNorm ingredient id per curated name (NLM asks for at most 20 requests a second). */
async function rxnormExtras(rows) {
  const out = new Map();
  let failed = 0;
  const pause = () => new Promise((r) => setTimeout(r, 120));
  for (const row of rows) {
    try {
      const id = await rxJson(`/rxcui.json?name=${encodeURIComponent(row.name)}&search=2`);
      await pause();
      const rxcui = id?.idGroup?.rxnormId?.[0];
      if (!rxcui) continue;
      // Only the ingredient's own id. RxNorm's brand list for an ingredient also holds combination brands
      // (Janumet, Glucovance under metformin), which would open the single-ingredient label. Brand names and
      // product ids come from the chosen label itself, which has already passed the ingredient check.
      if (/^\d{1,10}$/.test(rxcui)) out.set(row.key, { rxcuis: [rxcui], brands: [] });
    } catch (e) {
      failed++;
      log('rxnorm skipped one name:', e instanceof Error ? e.message.replace(/\?.*$/, '') : 'error');
    }
  }
  log(`rxnorm: ${out.size} of ${rows.length} names linked, ${failed} failed`);
  return out;
}

async function main() {
  const { values: o } = parseArgs({
    options: {
      out: { type: 'string', default: 'out' },
      'work-dir': { type: 'string' },
      version: { type: 'string' },
      'base-url': { type: 'string' },
      repo: { type: 'string', default: DEFAULT_REPO },
      ndc: { type: 'string', multiple: true },
      label: { type: 'string', multiple: true },
      'no-rxnorm': { type: 'boolean', default: false },
      'top-drugs': { type: 'string', default: join(HERE, 'top-drugs.txt') },
      'ndc-per-file': { type: 'string', default: '8000' },
      'labels-per-file': { type: 'string', default: '60' },
      'max-total-mb': { type: 'string', default: '20' },
      'min-ndc': { type: 'string', default: '20000' },
      'min-labels': { type: 'string', default: '250' },
      today: { type: 'string' },
      // Name of the environment variable holding the base64 Ed25519 signing key (see sign.mjs). With it,
      // manifest.json.sig is written next to manifest.json.
      'sign-key-env': { type: 'string' },
      // Only sign an existing <out>/manifest.json (no downloads); used by the workflow's signing step.
      'sign-only': { type: 'boolean', default: false },
    },
  });
  if (o['sign-only']) {
    if (!o['sign-key-env']) throw new Error('--sign-only needs --sign-key-env <NAME>');
    const pub = await signManifestFile(join(o.out, 'manifest.json'), o['sign-key-env']);
    log(`signed ${join(o.out, 'manifest.json')} (public key ${pub})`);
    return;
  }
  const now = new Date();
  const version = o.version ?? now.toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}(\.\d+)?$/.test(version)) throw new Error('--version must look like 2026-12-07 or 2026-12-07.2');
  const today = o.today ?? now.toISOString().slice(0, 10).replace(/-/g, '');
  const baseUrl = (o['base-url'] ?? `https://github.com/${o.repo}/releases/download/${version}`).replace(/\/$/, '');
  if (!baseUrl.startsWith('https://')) throw new Error('--base-url must be https');
  const outDir = o.out;
  const workDir = o['work-dir'] ?? join(outDir, '.work');
  await mkdir(outDir, { recursive: true });
  await mkdir(workDir, { recursive: true });

  const sections = await loadSections();
  const top = parseTopDrugs(await readFile(o['top-drugs'], 'utf8'));
  log(`${top.size} curated names`);

  let ndcSources = o.ndc ?? [];
  let labelSources = o.label ?? [];
  const sourceDates = { ndc: null, label: null };
  if (!ndcSources.length || !labelSources.length) {
    const index = await (await fetchWithRetry(DOWNLOAD_INDEX)).json();
    const drug = index?.results?.drug ?? {};
    if (!ndcSources.length) ndcSources = (drug.ndc?.partitions ?? []).map((p) => p.file);
    if (!labelSources.length) labelSources = (drug.label?.partitions ?? []).map((p) => p.file);
    sourceDates.ndc = drug.ndc?.export_date ?? null;
    sourceDates.label = drug.label?.export_date ?? null;
    if (!ndcSources.length || !labelSources.length) throw new Error('download.json lists no drug/ndc or drug/label files');
  }

  // 1. NDC Directory -> ndc-NNN.json.gz
  const ndc = new ChunkWriter(outDir, 'ndc', 'ndc', Number(o['ndc-per-file']), baseUrl, { columns: NDC_COLUMNS });
  const seen = new Set();
  let packages = 0;
  let dropped = 0;
  for (const src of ndcSources) {
    for await (const rec of records(src, workDir)) {
      const row = trimNdcProduct(rec, today);
      if (!row || seen.has(row[0])) {
        dropped++;
        continue;
      }
      seen.add(row[0]);
      packages += row[9]?.length ?? 0;
      await ndc.add(row);
    }
  }
  await ndc.flush();
  log(`ndc: ${ndc.count} products kept, ${packages} packages, ${dropped} left out`);

  // 2. Drug labels -> best label per curated name
  const picker = new LabelPicker(top, sections);
  for (const src of labelSources) {
    for await (const rec of records(src, workDir)) picker.add(rec);
    log(`labels: ${picker.seen} read so far`);
  }
  let labelRows = picker.rows();
  if (!o['no-rxnorm']) labelRows = picker.rows(await rxnormExtras(labelRows));
  const labels = new ChunkWriter(outDir, 'labels', 'labels', Number(o['labels-per-file']), baseUrl);
  for (const row of labelRows) await labels.add(row);
  await labels.flush();
  const missing = [...top.keys()].filter((k) => !labelRows.some((r) => r.key === k));
  log(`labels: ${labelRows.length} of ${top.size} curated names found${missing.length ? `; missing: ${missing.slice(0, 40).join(', ')}${missing.length > 40 ? ' …' : ''}` : ''}`);

  // 3. Checks and manifest
  const files = [...ndc.files, ...labels.files];
  const counts = { ndc_products: ndc.count, ndc_packages: packages, labels: labelRows.length };
  if (counts.ndc_products < Number(o['min-ndc'])) throw new Error(`only ${counts.ndc_products} NDC products: refusing to publish`);
  if (counts.labels < Number(o['min-labels'])) throw new Error(`only ${counts.labels} labels: refusing to publish`);
  const manifest = buildManifest({ version, createdAt: now.toISOString(), files, counts, sourceDates });
  const mb = manifest.total_bytes / 1e6;
  log(`total ${mb.toFixed(2)} MB in ${files.length} files (ndc ${(ndc.files.reduce((n, f) => n + f.bytes, 0) / 1e6).toFixed(2)} MB, labels ${(labels.files.reduce((n, f) => n + f.bytes, 0) / 1e6).toFixed(2)} MB)`);
  if (mb > Number(o['max-total-mb'])) throw new Error(`library is ${mb.toFixed(1)} MB, over --max-total-mb ${o['max-total-mb']}`);
  await writeFile(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  if (o['sign-key-env']) log(`signed manifest.json (public key ${await signManifestFile(join(outDir, 'manifest.json'), o['sign-key-env'])})`);
  await rm(workDir, { recursive: true, force: true });
  log(`wrote ${join(outDir, 'manifest.json')} (version ${version})`);
}

main().catch((e) => {
  console.error(`[library] FAILED: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
