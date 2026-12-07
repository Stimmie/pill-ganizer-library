#!/usr/bin/env node
// Gate before publishing a new library (run by the GitHub workflow):
//   node check-publish.mjs --dir out [--previous manifest.json]
// Fails when a file's size or sha256 differs from the new manifest, a file is missing, or a count dropped
// by more than 20% against the previous published manifest (or the version did not move forward).
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { comparePublished } from './transform.mjs';

const { values: o } = parseArgs({
  options: { dir: { type: 'string', default: 'out' }, previous: { type: 'string' }, 'max-drop': { type: 'string', default: '0.2' } },
});

const next = JSON.parse(await readFile(join(o.dir, 'manifest.json'), 'utf8'));
const prev = o.previous && existsSync(o.previous) ? JSON.parse(await readFile(o.previous, 'utf8')) : null;
const problems = comparePublished(next, prev, Number(o['max-drop']));
for (const f of next.files ?? []) {
  const p = join(o.dir, f.name);
  if (!existsSync(p)) {
    problems.push(`${f.name} is missing`);
    continue;
  }
  const body = await readFile(p);
  if (body.length !== f.bytes) problems.push(`${f.name}: ${body.length} bytes, manifest says ${f.bytes}`);
  if (createHash('sha256').update(body).digest('hex') !== f.sha256) problems.push(`${f.name}: sha256 mismatch`);
}
if (!next.files?.length) problems.push('manifest lists no files');
if (problems.length) {
  console.error(`[library] NOT publishing:\n  - ${problems.join('\n  - ')}`);
  process.exit(1);
}
console.log(`[library] OK to publish ${next.version}: ${JSON.stringify(next.counts)}${prev ? ` (previous ${prev.version}: ${JSON.stringify(prev.counts)})` : ' (first release)'}`);
