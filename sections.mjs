// Loads the app's label section mapping (label-sections.ts): a copy beside this script (library repo), or
// the app's own file (app repo). Node strips the TypeScript types itself (22.18+).
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

export async function loadSections() {
  const candidates = [join(HERE, 'label-sections.ts'), join(HERE, '../../src/features/drugs/label-sections.ts')];
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error('label-sections.ts not found (copy src/features/drugs/label-sections.ts next to this script)');
  // In the app repo the file sits under the app's package.json, which has no "type" (Metro and Expo's config
  // files are CommonJS), so Node prints a MODULE_TYPELESS_PACKAGE_JSON hint. Drop only that hint.
  const emit = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const code = rest[0] && typeof rest[0] === 'object' ? rest[0].code : rest[1];
    if (code === 'MODULE_TYPELESS_PACKAGE_JSON') return;
    return emit.call(process, warning, ...rest);
  };
  try {
    return await import(pathToFileURL(found).href);
  } finally {
    process.emitWarning = emit;
  }
}
