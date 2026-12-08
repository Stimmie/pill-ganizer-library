#!/usr/bin/env node
// Makes the Ed25519 key pair that signs the medication library. Run it once, on your own computer:
//
//   node tools/library/keygen.mjs [--out library-signing-key.txt]
//
// Writes the PRIVATE key (base64) to the --out file (readable only by you; it refuses to overwrite one)
// and prints only the PUBLIC key. Then:
//   1. GitHub › Stimmie/pill-ganizer-library › Settings › Secrets and variables › Actions › New repository
//      secret: name LIBRARY_SIGNING_KEY, value = the contents of the --out file.
//   2. Put the printed public key in LIBRARY_PUBLIC_KEY in src/features/drugs/library/signature.ts.
//   3. Keep the --out file somewhere safe and private (a password manager), off GitHub and out of this repo,
//      or delete it: a lost key only means making a new pair and shipping an app update with the new public key.
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { privateKeyBase64, publicKeyBase64 } from './sign.mjs';

const { values: o } = parseArgs({ options: { out: { type: 'string', default: 'library-signing-key.txt' } } });
const out = resolve(o.out);
if (existsSync(out)) {
  console.error(`${out} already exists: not overwriting it. Pass --out <new file> or move the old one away.`);
  process.exit(1);
}
const { privateKey } = generateKeyPairSync('ed25519');
writeFileSync(out, privateKeyBase64(privateKey) + '\n', { mode: 0o600, flag: 'wx' });
console.log(`Private key written to ${out} (keep it secret; it is not printed here).`);
console.log('');
console.log('Public key (put this in LIBRARY_PUBLIC_KEY in src/features/drugs/library/signature.ts):');
console.log(publicKeyBase64(privateKey));
