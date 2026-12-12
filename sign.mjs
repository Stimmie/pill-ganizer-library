// Ed25519 signing of the library manifest (Node's built-in crypto, no packages).
//
// The app downloads manifest.json and manifest.json.sig (the detached signature: base64 of the 64-byte
// Ed25519 signature over the exact bytes of manifest.json) and refuses a manifest whose signature does not
// check out with the public key built into the app (src/features/drugs/library/signature.ts). The manifest
// holds each file's sha256, so the signature covers every file.
//
// Keys are raw 32-byte Ed25519 values in base64: the private key is the RFC 8032 seed. Make a pair with
// keygen.mjs; the private key lives only in the GitHub secret LIBRARY_SIGNING_KEY (and the file keygen wrote).
import { Buffer } from 'node:buffer';
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

// DER prefixes that wrap a raw 32-byte key as PKCS#8 (private) / SPKI (public) for Ed25519.
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** Raw 32-byte value from base64, or an error that does not echo the input. */
function raw32(b64, what) {
  const bytes = Buffer.from(String(b64 ?? '').trim(), 'base64');
  if (bytes.length !== 32) throw new Error(`${what} must be 32 bytes in base64 (got ${bytes.length} bytes)`);
  return bytes;
}

export function privateKeyFromBase64(seedB64) {
  return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw32(seedB64, 'the signing key')]), format: 'der', type: 'pkcs8' });
}

export function publicKeyFromBase64(pubB64) {
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw32(pubB64, 'the public key')]), format: 'der', type: 'spki' });
}

/** Raw public key (base64) of a private KeyObject. */
export function publicKeyBase64(privateKey) {
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  return Buffer.from(spki.subarray(spki.length - 32)).toString('base64');
}

/** Raw private key (base64 seed) of a private KeyObject. */
export function privateKeyBase64(privateKey) {
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' });
  return Buffer.from(pkcs8.subarray(pkcs8.length - 32)).toString('base64');
}

/** Detached signature (base64) over `bytes`. */
export function signBytes(bytes, privateKey) {
  return sign(null, bytes, privateKey).toString('base64');
}

export function verifyBytes(bytes, sigB64, publicKey) {
  const sig = Buffer.from(String(sigB64).trim(), 'base64');
  return sig.length === 64 && verify(null, bytes, publicKey, sig);
}

/**
 * Sign `manifestPath` with the base64 seed in the environment variable `envName`; writes `<manifest>.sig`.
 * Checks the new signature before returning. Returns the public key (base64) so the log can show which key
 * signed it (the public key is not secret).
 */
export async function signManifestFile(manifestPath, envName) {
  // Node script, not app code: the variable name is a command-line choice.
  // eslint-disable-next-line expo/no-dynamic-env-var
  const seed = process.env[envName];
  if (!seed) throw new Error(`${envName} is not set: cannot sign the manifest (see tools/library/README.md, "Signing")`);
  const key = privateKeyFromBase64(seed);
  const bytes = await readFile(manifestPath);
  const sig = signBytes(bytes, key);
  const pub = publicKeyBase64(key);
  if (!verifyBytes(bytes, sig, publicKeyFromBase64(pub))) throw new Error('signature check failed');
  await writeFile(`${manifestPath}.sig`, sig + '\n');
  return pub;
}
