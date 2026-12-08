// Checks for the library generator with small hand-made fixtures (no network). Run: npm test
import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, gunzipSync } from 'node:zlib';

import { loadSections } from './sections.mjs';
import { privateKeyBase64, privateKeyFromBase64, publicKeyBase64, publicKeyFromBase64, verifyBytes } from './sign.mjs';
import { jsonArrayObjects, openZipJsonEntry } from './stream.mjs';
import { comparePublished, ingredientsMatch, LabelPicker, normalizeGeneric, NDC_COLUMNS, parseTopDrugs, trimNdcProduct } from './transform.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const sections = await loadSections();

// ---------- names ----------
assert.equal(normalizeGeneric('METFORMIN HYDROCHLORIDE'), 'metformin');
assert.equal(normalizeGeneric('Lisinopril and Hydrochlorothiazide'), 'hydrochlorothiazide / lisinopril');
assert.equal(normalizeGeneric('hydrochlorothiazide / lisinopril'), 'hydrochlorothiazide / lisinopril');
assert.equal(normalizeGeneric('Potassium Chloride'), 'potassium', 'one word is always kept');
assert.equal(normalizeGeneric('MAGNESIUM OXIDE'), 'magnesium oxide', 'only trailing salts are dropped');
assert.equal(normalizeGeneric('Amlodipine Besylate'), 'amlodipine');
assert.equal(normalizeGeneric(null), '');
const top = parseTopDrugs('# comment\nlisinopril\nmetformin\nMetformin Hydrochloride\n\nlisinopril / hydrochlorothiazide\n');
assert.deepEqual([...top.keys()], ['lisinopril', 'metformin', 'hydrochlorothiazide / lisinopril'], 'deduplicated keys');
const realTop = parseTopDrugs(readFileSync(join(HERE, 'top-drugs.txt'), 'utf8'));
assert.ok(realTop.size >= 400, `curated list has ${realTop.size} names`);

// ---------- NDC ----------
const today = '20261207';
const ndcRec = {
  product_ndc: '68180-513',
  generic_name: 'Lisinopril',
  brand_name: 'Lisinopril',
  labeler_name: 'Lupin Pharmaceuticals, Inc.',
  dosage_form: 'TABLET',
  route: ['ORAL'],
  product_type: 'HUMAN PRESCRIPTION DRUG',
  finished: true,
  listing_expiration_date: '20271231',
  active_ingredients: [{ name: 'LISINOPRIL', strength: '5 mg/1' }],
  packaging: [
    { package_ndc: '68180-513-01', description: '100 TABLET in 1 BOTTLE (68180-513-01)', marketing_start_date: '20020701' },
    { package_ndc: 'bad', description: 'x' },
  ],
  openfda: { rxcui: ['314076'], spl_set_id: ['x'] },
  spl_id: 'not kept',
};
const row = trimNdcProduct(ndcRec, today);
assert.deepEqual(row, [
  '68180-513',
  'Lisinopril',
  null,
  'Lisinopril',
  'Lupin Pharmaceuticals, Inc.',
  'TABLET',
  ['ORAL'],
  'R',
  [['LISINOPRIL', '5 mg/1']],
  [['68180-513-01', '100 TABLET in 1 BOTTLE (68180-513-01)']],
  ['314076'],
]);
assert.equal(NDC_COLUMNS.length, 12);
assert.equal(trimNdcProduct({ ...ndcRec, finished: false }, today), null, 'unfinished dropped');
assert.equal(trimNdcProduct({ ...ndcRec, listing_expiration_date: '20251231' }, today), null, 'expired listing dropped');
assert.equal(trimNdcProduct({ ...ndcRec, product_type: 'STANDARDIZED ALLERGENIC' }, today), null, 'allergenics dropped');
assert.equal(trimNdcProduct({ ...ndcRec, product_ndc: 'x' }, today), null, 'bad ndc dropped');
assert.equal(trimNdcProduct({ ...ndcRec, product_type: 'HUMAN OTC DRUG', marketing_end_date: '20270101' }, today)[7], 'O');
assert.equal(trimNdcProduct({ ...ndcRec, marketing_end_date: '20270101' }, today)[11], '20270101', 'marketing end kept');

// ---------- labels ----------
const label = (over = {}, of = {}) => ({
  set_id: '11111111-2222-3333-4444-555555555555',
  effective_time: '20240101',
  version: '3',
  indications_and_usage: ['Lisinopril is indicated for hypertension.'],
  adverse_reactions: ['Dizziness, cough.'],
  spl_unclassified_section: ['not kept'],
  openfda: { generic_name: ['LISINOPRIL'], brand_name: ['ZESTRIL'], product_type: ['HUMAN PRESCRIPTION DRUG'], rxcui: ['314076'], ...of },
  ...over,
});
const picker = new LabelPicker(top, sections);
picker.add(label());
picker.add(label({ set_id: '21111111-2222-3333-4444-555555555555', effective_time: '20250101', drug_interactions: ['NSAIDs.'] }, { brand_name: ['PRINIVIL'], rxcui: ['314077'] }));
picker.add(label({ set_id: '31111111-2222-3333-4444-555555555555', effective_time: '20260101' }, { product_type: ['HUMAN OTC DRUG'] }));
picker.add(label({}, { generic_name: ['SOMETHING ELSE'] }));
picker.add({ openfda: {} });
picker.add(label({ set_id: '41111111-2222-3333-4444-555555555555' }, { generic_name: ['METFORMIN HYDROCHLORIDE'], brand_name: ['METFORMIN HYDROCHLORIDE'] }));
const rows = picker.rows(new Map([['lisinopril', { rxcuis: ['29046', '203644'], brands: ['ZESTRIL', 'QBRELIS'] }]]));
assert.equal(rows.length, 2);
const lis = rows.find((r) => r.key === 'lisinopril');
assert.equal(lis.set_id, '21111111-2222-3333-4444-555555555555', 'most complete Rx label wins over a newer OTC one');
assert.equal(lis.effective_time, '20250101');
assert.equal(lis.product_type, 'R');
assert.equal(lis.name, 'lisinopril');
assert.ok(lis.sections.uses.includes('hypertension'));
assert.equal(lis.sections.drug_interactions, 'NSAIDs.');
assert.equal(lis.sections.absorption, undefined, 'empty sections left out');
assert.ok(!JSON.stringify(lis).includes('not kept'), 'only the app sections are kept');
assert.deepEqual(lis.rxcuis.slice(0, 2), ['29046', '203644'], 'RxNorm ids first');
assert.ok(lis.rxcuis.includes('314077'));
assert.deepEqual(lis.brand_names, ['Zestril', 'Qbrelis', 'Prinivil']);
const met = rows.find((r) => r.key === 'metformin');
assert.deepEqual(met.brand_names, [], 'a "brand" equal to the generic is dropped');

// One RxNorm id must never lead to two labels (or the wrong one).
const comboTop = parseTopDrugs('metformin\nglipizide\nglipizide / metformin\nlisinopril\n');
const combo = new LabelPicker(comboTop, sections);
const metLabel = (id, of = {}) =>
  label({ set_id: `${id}1111111-2222-3333-4444-555555555555` }, { generic_name: ['METFORMIN HYDROCHLORIDE'], brand_name: ['GLUCOPHAGE'], substance_name: ['METFORMIN HYDROCHLORIDE'], rxcui: ['860975'], ...of });
combo.add(metLabel('5'));
// Newer and more complete, but names two curated generics: brand names only, never the label or an id source.
combo.add(label({ set_id: '61111111-2222-3333-4444-555555555555', effective_time: '20260101', drug_interactions: ['x'] }, { generic_name: ['METFORMIN HCL', 'GLIPIZIDE AND METFORMIN'], brand_name: ['METAGLIP'], substance_name: ['GLIPIZIDE', 'METFORMIN HYDROCHLORIDE'], rxcui: ['222'] }));
// A combination label listed under the plain generic name: not metformin's label (ingredients differ).
combo.add(metLabel('7', { effective_time: '20260101', brand_name: ['GLUCOVANCE'], substance_name: ['GLYBURIDE', 'METFORMIN HYDROCHLORIDE'], rxcui: ['333'] }));
// A combination's own label (matching ingredients) is the combination's.
combo.add(label({ set_id: '81111111-2222-3333-4444-555555555555' }, { generic_name: ['GLIPIZIDE AND METFORMIN HYDROCHLORIDE'], brand_name: ['GLIPIZIDE AND METFORMIN'], substance_name: ['GLIPIZIDE', 'METFORMIN HYDROCHLORIDE'], rxcui: ['861731'] }));
// Two keys each claiming the same id (e.g. a mislabelled record): the id is dropped from both.
combo.add(label({ set_id: '91111111-2222-3333-4444-555555555555' }, { rxcui: ['314076', '860975'] }));
const comboRows = combo.rows();
const plainMet = comboRows.find((r) => r.key === 'metformin');
assert.equal(plainMet.set_id, '51111111-2222-3333-4444-555555555555', 'a shared / combination label is never metformin’s label');
assert.ok(!plainMet.rxcuis.includes('222') && !plainMet.rxcuis.includes('333'), 'no ids from combination labels');
assert.ok(!plainMet.rxcuis.includes('860975'), 'an id claimed by two keys is dropped');
assert.ok(!plainMet.brand_names.includes('Glucovance') && !plainMet.brand_names.includes('Metaglip'), 'no combination brands on the plain drug');
const glipMet = comboRows.find((r) => r.key === 'glipizide / metformin');
assert.equal(glipMet.set_id, '81111111-2222-3333-4444-555555555555');
assert.deepEqual(glipMet.rxcuis, ['861731']);
assert.ok(glipMet.brand_names.includes('Metaglip'), 'a shared label still lends its brand names');
assert.equal(comboRows.find((r) => r.key === 'glipizide'), undefined, 'no label of its own: no row');
const lisOnly = comboRows.find((r) => r.key === 'lisinopril');
assert.deepEqual(lisOnly.rxcuis, ['314076']);
const allIds = comboRows.flatMap((r) => r.rxcuis);
assert.equal(new Set(allIds).size, allIds.length, 'every id belongs to one label');
assert.ok(!combo.rows(new Map([['lisinopril', { rxcuis: ['861731'] }]])).some((r) => r.rxcuis.includes('861731')), 'an RxNorm id clashing with another key is dropped');
assert.equal(ingredientsMatch({ substance_name: ['ATORVASTATIN CALCIUM TRIHYDRATE'] }, 'atorvastatin'), true, 'salt words allowed');
assert.equal(ingredientsMatch({}, 'metformin'), true, 'no ingredient list: judged by name');
assert.equal(ingredientsMatch({ substance_name: ['LISINOPRIL', 'HYDROCHLOROTHIAZIDE'] }, 'hydrochlorothiazide / lisinopril'), true);
assert.equal(ingredientsMatch({ substance_name: ['LISINOPRIL', 'HYDROCHLOROTHIAZIDE'] }, 'lisinopril'), false);

// ---------- publish gate ----------
const m = (version, counts) => ({ schema: 1, version, counts });
assert.deepEqual(comparePublished(m('2026-12-07', { labels: 100 }), null), []);
assert.deepEqual(comparePublished(m('2026-12-07', { labels: 85 }), m('2026-11-30', { labels: 100 })), []);
assert.equal(comparePublished(m('2026-12-07', { labels: 79 }), m('2026-11-30', { labels: 100 })).length, 1, '>20% drop refused');
assert.equal(comparePublished(m('2026-11-30', { labels: 100 }), m('2026-11-30', { labels: 100 })).length, 1, 'same version refused');
assert.deepEqual(comparePublished(m('2026-11-30.2', { labels: 100 }), m('2026-11-30', { labels: 100 })), [], 'same-day re-run');
assert.deepEqual(comparePublished(m('2026-11-30.10', { labels: 100 }), m('2026-11-30.9', { labels: 100 })), [], 'tenth re-run is newer');

// ---------- streaming ----------
async function collect(chunks) {
  const out = [];
  for await (const o of jsonArrayObjects(Readable.from(chunks))) out.push(o);
  return out;
}
const doc = JSON.stringify({ meta: { results: { skip: 1 }, note: 'results [ { } ]' }, results: [{ a: 1, s: 'x}{"]' }, { b: { c: [1, 2, { d: 'é' }] } }], tail: [{ no: 1 }] });
const expected = [{ a: 1, s: 'x}{"]' }, { b: { c: [1, 2, { d: 'é' }] } }];
assert.deepEqual(await collect([doc]), expected, 'whole document');
const bytes = Buffer.from(doc);
assert.deepEqual(await collect([...bytes].map((b) => Buffer.from([b]))), expected, 'one byte at a time (split UTF-8 and strings)');
assert.deepEqual(await collect([bytes.subarray(0, 37), bytes.subarray(37, 61), bytes.subarray(61)]), expected, 'odd chunks');

// ---------- zip + end-to-end ----------
function zipOne(name, data) {
  const comp = deflateRawSync(data);
  const nameBuf = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(comp.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(comp.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt32LE(0, 42);
  const cdOffset = local.length + nameBuf.length + comp.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + nameBuf.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([local, nameBuf, comp, central, nameBuf, eocd]);
}

const dir = mkdtempSync(join(tmpdir(), 'library-check-'));
try {
  const ndcDoc = { meta: {}, results: [ndcRec, { ...ndcRec, product_ndc: '0093-7146', generic_name: 'Metformin Hydrochloride', brand_name: 'Metformin', packaging: [] }, ndcRec, { ...ndcRec, product_ndc: '1111-222', finished: false }] };
  writeFileSync(join(dir, 'ndc.zip'), zipOne('drug-ndc-0001-of-0001.json', Buffer.from(JSON.stringify(ndcDoc))));
  const entry = await openZipJsonEntry(join(dir, 'ndc.zip'));
  assert.equal(entry.name, 'drug-ndc-0001-of-0001.json');
  const viaZip = [];
  for await (const o of jsonArrayObjects(entry.stream)) viaZip.push(o);
  assert.equal(viaZip.length, 4, 'zip entry streamed');

  writeFileSync(join(dir, 'labels.json'), JSON.stringify({ meta: {}, results: [label(), label({}, { generic_name: ['METFORMIN HYDROCHLORIDE'] })] }));
  writeFileSync(join(dir, 'top.txt'), 'lisinopril\nmetformin\natorvastatin\n');
  const out = join(dir, 'out');
  const run = (extra = []) =>
    spawnSync(
      process.execPath,
      [join(HERE, 'generate.mjs'), '--out', out, '--ndc', join(dir, 'ndc.zip'), '--label', join(dir, 'labels.json'), '--top-drugs', join(dir, 'top.txt'), '--no-rxnorm', '--min-ndc', '0', '--min-labels', '0', '--version', '2026-12-07', '--today', today, '--base-url', 'https://example.test/rel', ...extra],
      { encoding: 'utf8' },
    );
  const r = run();
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  assert.equal(manifest.schema, 1);
  assert.equal(manifest.version, '2026-12-07');
  assert.deepEqual(manifest.counts, { ndc_products: 2, ndc_packages: 1, labels: 2 });
  assert.equal(manifest.files.length, 2);
  for (const f of manifest.files) {
    const body = readFileSync(join(out, f.name));
    assert.equal(body.length, f.bytes);
    assert.equal(createHash('sha256').update(body).digest('hex'), f.sha256);
    assert.equal(f.url, `https://example.test/rel/${f.name}`);
    const parsed = JSON.parse(gunzipSync(body).toString('utf8'));
    assert.equal(parsed.kind, f.kind);
    assert.equal(parsed.rows.length, f.rows);
  }
  const ndcFile = JSON.parse(gunzipSync(readFileSync(join(out, 'ndc-001.json.gz'))).toString('utf8'));
  assert.deepEqual(ndcFile.columns, NDC_COLUMNS);
  assert.ok(/Library|openFDA/.test(manifest.source) && manifest.disclaimer.includes('Not medical advice'));

  // Signing: the generator signs the exact manifest bytes; the signature checks out only with the right key.
  assert.ok(!existsSync(join(out, 'manifest.json.sig')), 'no signature without --sign-key-env');
  const { privateKey: testKey } = generateKeyPairSync('ed25519');
  const seed = privateKeyBase64(testKey);
  const pub = publicKeyFromBase64(publicKeyBase64(testKey));
  const signRun = (env) => spawnSync(process.execPath, [join(HERE, 'generate.mjs'), '--out', out, '--sign-only', '--sign-key-env', 'TEST_LIBRARY_KEY'], { encoding: 'utf8', env: { ...process.env, ...env } });
  const unsigned = signRun({ TEST_LIBRARY_KEY: '' });
  assert.notEqual(unsigned.status, 0, 'no key: signing fails (nothing unsigned gets published)');
  assert.ok(!existsSync(join(out, 'manifest.json.sig')));
  const signed = signRun({ TEST_LIBRARY_KEY: seed });
  assert.equal(signed.status, 0, signed.stderr + signed.stdout);
  assert.ok(!(signed.stdout + signed.stderr).includes(seed), 'the private key is never printed');
  const manifestBytes = readFileSync(join(out, 'manifest.json'));
  const sig = readFileSync(join(out, 'manifest.json.sig'), 'utf8');
  assert.equal(Buffer.from(sig.trim(), 'base64').length, 64);
  assert.ok(verifyBytes(manifestBytes, sig, pub), 'signature checks out');
  assert.ok(!verifyBytes(Buffer.concat([manifestBytes, Buffer.from(' ')]), sig, pub), 'any change to the manifest breaks it');
  const { publicKey: otherPub } = generateKeyPairSync('ed25519');
  assert.ok(!verifyBytes(manifestBytes, sig, otherPub), 'another key does not verify it');
  assert.throws(() => privateKeyFromBase64('c2hvcnQ='), /32 bytes/, 'a malformed key is refused');
  rmSync(join(out, 'manifest.json.sig'));

  // keygen.mjs writes the private key to a file and prints only the public key.
  const keyFile = join(dir, 'key.txt');
  const kg = spawnSync(process.execPath, [join(HERE, 'keygen.mjs'), '--out', keyFile], { encoding: 'utf8' });
  assert.equal(kg.status, 0, kg.stderr);
  const writtenSeed = readFileSync(keyFile, 'utf8').trim();
  assert.ok(!kg.stdout.includes(writtenSeed) && !kg.stderr.includes(writtenSeed), 'keygen never prints the private key');
  assert.ok(kg.stdout.includes(publicKeyBase64(privateKeyFromBase64(writtenSeed))), 'keygen prints the matching public key');
  if (process.platform !== 'win32') assert.equal(statSync(keyFile).mode & 0o077, 0, 'key file is private to the user');
  assert.notEqual(spawnSync(process.execPath, [join(HERE, 'keygen.mjs'), '--out', keyFile], { encoding: 'utf8' }).status, 0, 'keygen never overwrites a key');

  const gate = (args) => spawnSync(process.execPath, [join(HERE, 'check-publish.mjs'), '--dir', out, ...args], { encoding: 'utf8' });
  assert.equal(gate([]).status, 0, 'first release passes');
  writeFileSync(join(dir, 'prev.json'), JSON.stringify({ ...manifest, version: '2026-11-30', counts: { ...manifest.counts, ndc_products: 100 } }));
  assert.equal(gate(['--previous', join(dir, 'prev.json')]).status, 1, 'count drop is refused');
  writeFileSync(join(out, 'labels-001.json.gz'), 'tampered');
  assert.equal(gate([]).status, 1, 'sha mismatch is refused');

  assert.notEqual(run(['--min-labels', '5']).status, 0, 'too few labels: refuses to write');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log('library generator checks passed');

// A combination brand appearing in two keys' brand lists (e.g. RxNorm extras) is shown for neither.
const clash = combo.rows(new Map([['metformin', { brands: ['JANUMET', 'METAGLIP'] }]]));
assert.ok(!clash.find((r) => r.key === 'metformin').brand_names.includes('Metaglip'), 'a brand claimed by two keys is dropped from the plain drug');
assert.ok(!clash.find((r) => r.key === 'glipizide / metformin').brand_names.includes('Metaglip'), 'and from the combination too');
