// Pure transforms for the offline medication library (no network, no files). Tested in transform.check.mjs.
//
//   trimNdcProduct(record, today)  openFDA NDC Directory record -> compact row (or null when dropped)
//   normalizeGeneric(name)         "LISINOPRIL AND HYDROCHLOROTHIAZIDE" -> "hydrochlorothiazide / lisinopril"
//   LabelPicker                    keeps the best FDA label per curated generic name while labels stream past
//
// The row shapes here are the contract with the app (src/features/drugs/library/format.ts). Change both
// together and bump LIBRARY_SCHEMA in both places when a change is not backwards compatible.

/** Format of the files and manifest. The app refuses manifests whose min_app_schema is higher than it knows. */
export const LIBRARY_SCHEMA = 1;

/** Column order of one NDC row (a JSON array; trailing empty columns are dropped). */
export const NDC_COLUMNS = [
  'product_ndc',
  'brand_name',
  'brand_name_suffix',
  'generic_name',
  'labeler_name',
  'dosage_form',
  'route', // string[]
  'product_type', // 'R' prescription, 'O' OTC
  'active_ingredients', // [name, strength][]
  'packaging', // [package_ndc, description][]
  'rxcui', // string[]
  'marketing_end_date', // YYYYMMDD or null
];

const PRODUCT_TYPES = { 'HUMAN PRESCRIPTION DRUG': 'R', 'HUMAN OTC DRUG': 'O' };

const MAX_TEXT = 200;
const MAX_PACKAGES = 30;
const MAX_INGREDIENTS = 12;
const MAX_RXCUI = 6;

const str = (v, max = MAX_TEXT) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const strList = (v, max) => (Array.isArray(v) ? v.map((x) => str(x)).filter(Boolean).slice(0, max) : []);
const ymd = (v) => (typeof v === 'string' && /^\d{8}$/.test(v) ? v : null);

/** Drop trailing null / empty-array columns. */
function compact(row) {
  let end = row.length;
  while (end > 1 && (row[end - 1] == null || (Array.isArray(row[end - 1]) && !row[end - 1].length))) end--;
  return row.slice(0, end);
}

/**
 * One openFDA NDC Directory product as a compact row, or null when it is left out: not a finished product,
 * the listing has expired, or it is not a human prescription / OTC drug (allergenic extracts, vaccines,
 * plasma products and so on are not things people keep in a pill organiser).
 * @param {Record<string, any>} rec
 * @param {string} today YYYYMMDD
 */
export function trimNdcProduct(rec, today) {
  if (!rec || typeof rec !== 'object') return null;
  if (rec.finished === false) return null;
  const productNdc = str(rec.product_ndc, 20);
  if (!productNdc || !/^\d{4,5}-\d{3,4}$/.test(productNdc)) return null;
  const listingEnd = ymd(rec.listing_expiration_date);
  if (listingEnd && listingEnd < today) return null;
  const type = PRODUCT_TYPES[String(rec.product_type ?? '').toUpperCase()];
  if (!type) return null;
  const ingredients = (Array.isArray(rec.active_ingredients) ? rec.active_ingredients : [])
    .map((i) => [str(i?.name), str(i?.strength, 60)])
    .filter(([n, s]) => n || s)
    .slice(0, MAX_INGREDIENTS);
  const packaging = (Array.isArray(rec.packaging) ? rec.packaging : [])
    .map((p) => [str(p?.package_ndc, 20), str(p?.description)])
    .filter(([n]) => n && /^\d{4,5}-\d{3,4}-\d{1,2}$/.test(n))
    .slice(0, MAX_PACKAGES);
  return compact([
    productNdc,
    str(rec.brand_name),
    str(rec.brand_name_suffix, 60),
    str(rec.generic_name),
    str(rec.labeler_name),
    str(rec.dosage_form, 80),
    strList(rec.route, 4),
    type,
    ingredients,
    packaging,
    strList(rec.openfda?.rxcui, MAX_RXCUI).filter((r) => /^\d{1,10}$/.test(r)),
    ymd(rec.marketing_end_date),
  ]);
}

// ---------- generic names ----------

/** Salt / hydrate words dropped from the END of an ingredient name ("metformin hydrochloride" -> "metformin"). */
const SALT_WORDS = new Set([
  'hydrochloride', 'hcl', 'dihydrochloride', 'hydrobromide', 'sodium', 'potassium', 'calcium', 'magnesium',
  'besylate', 'maleate', 'succinate', 'tartrate', 'bitartrate', 'mesylate', 'citrate', 'sulfate', 'fumarate',
  'hemifumarate', 'acetate', 'phosphate', 'bromide', 'chloride', 'dihydrate', 'monohydrate', 'trihydrate',
  'hemihydrate', 'sesquihydrate', 'anhydrous', 'hyclate', 'disodium', 'dipropionate', 'propionate', 'furoate',
  'xinafoate', 'valerate', 'pivalate', 'monosodium', 'disoproxil', 'alafenamide', 'medoxomil', 'cilexetil',
  'erbumine', 'lactate', 'napsylate', 'nitrate', 'oxalate', 'pamoate', 'benzoate', 'carbonate', 'gluconate',
  'decanoate', 'enanthate', 'cypionate', 'dimesylate', 'sodium,', 'salt',
]);

function normalizePart(part) {
  const words = part
    .toLowerCase()
    .replace(/[^a-z0-9\- ]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  while (words.length > 1 && SALT_WORDS.has(words[words.length - 1])) words.pop();
  return words.join(' ');
}

/**
 * Comparable key for a generic name: lower case, salts dropped from the end of each ingredient, the
 * ingredients of a combination sorted and joined with " / ". "" for nothing usable.
 * @param {unknown} name
 */
export function normalizeGeneric(name) {
  if (typeof name !== 'string') return '';
  const parts = name
    .split(/\s*\/\s*|\s*,\s*|\s+and\s+|\s*&\s*|\s*\+\s*/i)
    .map(normalizePart)
    .filter(Boolean);
  return [...new Set(parts)].sort().join(' / ');
}

/** The curated list (top-drugs.txt text) as unique keys, in file order, with the name as written. */
export function parseTopDrugs(text) {
  const out = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const name = line.replace(/#.*$/, '').trim().toLowerCase();
    if (!name) continue;
    const key = normalizeGeneric(name);
    if (key && !out.has(key)) out.set(key, name);
  }
  return out;
}

const titleCase = (s) => s.toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase());

// ---------- labels ----------

/**
 * Keeps, for every curated generic name, the best FDA label seen so far: a prescription label before an OTC
 * one, then the one with the most of the app's sections, then the newest (effective_time). Also gathers the
 * brand names and product RxCUIs of every label of that generic (for offline search and drug pages).
 * Holds at most one label per curated name in memory.
 */
export class LabelPicker {
  /**
   * @param {Map<string, string>} topDrugs key -> name (parseTopDrugs)
   * @param {{ mapSections: (l: any) => Record<string, string | null>, labelSetId: (l: any) => string | null }} sections
   *   the app's own section mapping (src/features/drugs/label-sections.ts), so the library holds exactly the
   *   text the app shows
   */
  constructor(topDrugs, sections) {
    this.top = topDrugs;
    this.sections = sections;
    /** @type {Map<string, { score: number[], row: any, brands: Set<string>, rxcuis: Set<string> }>} */
    this.best = new Map();
    this.seen = 0;
  }

  /** Look at one openFDA label record. */
  add(label) {
    this.seen++;
    const of = label?.openfda;
    if (!of || typeof of !== 'object') return;
    const generics = Array.isArray(of.generic_name) ? of.generic_name : [];
    const keys = [...new Set(generics.map(normalizeGeneric))].filter((k) => this.top.has(k));
    if (!keys.length) return;
    const type = String(of.product_type?.[0] ?? '').toUpperCase();
    const kind = PRODUCT_TYPES[type];
    if (!kind) return;
    const setId = this.sections.labelSetId(label);
    const effective = ymd(label.effective_time);
    if (!setId || !effective) return;
    // A label that names more than one curated generic (generic_name [METFORMIN HCL, GLIPIZIDE AND METFORMIN])
    // is a combination or a multi-product label: it lends its brand names only. It is never a key's chosen
    // label and never a source of RxNorm ids, or plain metformin could open the glipizide/metformin label.
    const shared = keys.length > 1;
    const brands = strList(of.brand_name, 20);
    const rxcuis = strList(of.rxcui, 200).filter((r) => /^\d{1,10}$/.test(r));
    for (const key of keys) {
      let slot = this.best.get(key);
      if (!slot) this.best.set(key, (slot = { score: null, row: null, brands: new Set(), rxcuis: new Set() }));
      // Only a label whose active ingredients are the key's (a combination product's label is never a
      // single-ingredient drug's label, nor its brand names that drug's, nor the other way round).
      if (!ingredientsMatch(of, key)) continue;
      for (const b of brands) if (slot.brands.size < 12) slot.brands.add(titleCase(b));
      if (shared) continue;
      if (kind === 'R') for (const r of rxcuis) if (slot.rxcuis.size < 80) slot.rxcuis.add(r);
      const texts = this.sections.mapSections(label);
      const filled = Object.values(texts).filter(Boolean).length;
      if (!filled) continue;
      const score = [kind === 'R' ? 1 : 0, filled, Number(effective)];
      if (slot.score && !better(score, slot.score)) continue;
      slot.score = score;
      slot.row = {
        key,
        name: this.top.get(key),
        set_id: setId,
        effective_time: effective,
        version: str(label.version, 10),
        product_type: kind,
        sections: Object.fromEntries(Object.entries(texts).filter(([, v]) => v)),
      };
      if (kind === 'O') for (const r of rxcuis) if (slot.rxcuis.size < 80) slot.rxcuis.add(r);
    }
  }

  /**
   * The chosen labels, sorted by key. `extra` (optional, from RxNorm) adds ingredient / brand RxCUIs and
   * brand names per key.
   * @param {Map<string, { rxcuis?: string[], brands?: string[] }>} [extra]
   */
  rows(extra = new Map()) {
    const chosen = [...this.best.entries()].filter(([, slot]) => slot.row).sort(([a], [b]) => (a < b ? -1 : 1));
    // RxNorm's own ids first: they are what the app's search results and saved medications carry.
    const ids = new Map(chosen.map(([key, slot]) => [key, [...new Set([...(extra.get(key)?.rxcuis ?? []), ...slot.rxcuis])]]));
    // An id claimed by more than one key cannot say which label is meant: it is left out everywhere.
    const owners = new Map();
    for (const list of ids.values()) for (const r of list) owners.set(r, (owners.get(r) ?? 0) + 1);
    const brandsOf = new Map(
      chosen.map(([key, slot]) => [
        key,
        [...new Set([...(extra.get(key)?.brands ?? []).map(titleCase), ...slot.brands])].filter((b) => normalizeGeneric(b) !== key),
      ]),
    );
    // Likewise a brand name claimed by more than one key (a combination brand) is left out everywhere.
    const brandOwners = new Map();
    for (const list of brandsOf.values()) for (const b of list) brandOwners.set(b.toUpperCase(), (brandOwners.get(b.toUpperCase()) ?? 0) + 1);
    const out = [];
    for (const [key, slot] of chosen) {
      const rxcuis = ids.get(key).filter((r) => owners.get(r) === 1).slice(0, 100);
      const brands = brandsOf.get(key).filter((b) => brandOwners.get(b.toUpperCase()) === 1).slice(0, 12);
      out.push({ ...slot.row, brand_names: brands, rxcuis });
    }
    return out;
  }
}

/**
 * Whether the label's active ingredients (openfda.substance_name) are the key's ingredients, salts aside.
 * A label that does not list them is judged by its generic name alone (already matched to the key).
 */
export function ingredientsMatch(openfda, key) {
  const subs = strList(openfda?.substance_name, MAX_INGREDIENTS * 2).map(normalizeGeneric).filter(Boolean);
  if (!subs.length) return true;
  const have = [...new Set(subs.flatMap((s) => s.split(' / ')))];
  const want = key.split(' / ');
  if (have.length !== want.length) return false;
  // Same count; each wanted ingredient must be one of the label's (a word-prefix match allows for salt
  // and hydrate words the normaliser keeps, e.g. "atorvastatin calcium trihydrate").
  const same = (a, b) => a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `);
  return want.every((w) => have.some((h) => same(h, w)));
}

function better(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

// ---------- manifest ----------

export const SOURCE = 'openFDA (U.S. Food and Drug Administration) public data; RxNorm (U.S. National Library of Medicine)';
export const DISCLAIMER =
  'Public FDA drug label and NDC Directory data, trimmed for offline use. Not medical advice; it may be ' +
  'incomplete or out of date. Check with a pharmacist or doctor.';

/**
 * @param {{ version: string, createdAt: string, files: any[], counts: Record<string, number>, sourceDates?: Record<string, string | null> }} p
 */
export function buildManifest({ version, createdAt, files, counts, sourceDates = {} }) {
  return {
    schema: LIBRARY_SCHEMA,
    version,
    created_at: createdAt,
    min_app_schema: LIBRARY_SCHEMA,
    source: SOURCE,
    source_dates: sourceDates,
    disclaimer: DISCLAIMER,
    counts,
    total_bytes: files.reduce((n, f) => n + f.bytes, 0),
    files,
  };
}

/**
 * Refuse to publish when a count dropped by more than `maxDrop` (0.2 = 20%) against the previous manifest,
 * or the version does not move forward. Returns a list of problems (empty = fine).
 */
export function comparePublished(next, prev, maxDrop = 0.2) {
  const problems = [];
  if (!next || next.schema !== LIBRARY_SCHEMA) problems.push('new manifest has an unknown schema');
  if (!prev) return problems;
  // Numeric compare: "2026-12-07.10" is newer than "2026-12-07.9" (a plain string compare says it is not).
  const parts = (v) => String(v).split(/[^\d]+/).filter(Boolean).map(Number);
  const cmp = (a, b) => {
    const pa = parts(a);
    const pb = parts(b);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
    return 0;
  };
  if (!(cmp(next.version, prev.version) > 0)) problems.push(`version ${next.version} is not newer than ${prev.version}`);
  for (const [k, before] of Object.entries(prev.counts ?? {})) {
    const after = next.counts?.[k] ?? 0;
    if (before > 0 && after < before * (1 - maxDrop)) problems.push(`${k} dropped from ${before} to ${after}`);
  }
  return problems;
}
