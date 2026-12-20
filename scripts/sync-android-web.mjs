import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WEB_SRC = path.join(ROOT, 'android', 'web');
const ASSETS_WWW = path.join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'www');

async function copyDir(from, to) {
  await fs.mkdir(to, { recursive: true });
  const entries = await fs.readdir(from, { withFileTypes: true });
  for (const e of entries) {
    if (e.name === 'vendor') continue;
    const srcPath = path.join(from, e.name);
    const dstPath = path.join(to, e.name);
    if (e.isDirectory()) {
      await copyDir(srcPath, dstPath);
    } else if (e.isFile()) {
      await fs.copyFile(srcPath, dstPath);
    }
  }
}

async function sync() {
  if (!existsSync(WEB_SRC)) {
    throw new Error(`Missing android/web directory at ${WEB_SRC}`);
  }

  // Clean destination and rebuild self-contained offline assets
  await fs.rm(ASSETS_WWW, { recursive: true, force: true });
  await copyDir(WEB_SRC, ASSETS_WWW);

  const vendorDir = path.join(ASSETS_WWW, 'vendor');
  const silkVendorDir = path.join(vendorDir, 'silk-wasm');
  await fs.mkdir(silkVendorDir, { recursive: true });

  // Copy silk-wasm ESM + WASM binary
  const silkLib = path.join(ROOT, 'node_modules', 'silk-wasm', 'lib');
  await fs.copyFile(path.join(silkLib, 'index.mjs'), path.join(silkVendorDir, 'index.mjs'));
  await fs.copyFile(path.join(silkLib, 'silk.wasm'), path.join(silkVendorDir, 'silk.wasm'));

  // Copy @breezystack/lamejs ESM bundle
  const lameDist = path.join(ROOT, 'node_modules', '@breezystack', 'lamejs', 'dist', 'lamejs.js');
  await fs.copyFile(lameDist, path.join(vendorDir, 'lamejs.js'));

  console.log(`[android:sync] Synced offline SilkWave Mobile assets -> ${ASSETS_WWW}`);
}

sync().catch((err) => {
  console.error('[android:sync] Failed:', err?.message || err);
  process.exit(1);
});
