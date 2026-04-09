// Copies ffmpeg.wasm dist files into lib/ for self-hosting.
import { cpSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const libDir = join(__dirname, 'lib');

mkdirSync(libDir, { recursive: true });

const copies = [
  ['@ffmpeg/ffmpeg/dist/umd/ffmpeg.js', 'ffmpeg.js'],
  ['@ffmpeg/ffmpeg/dist/umd/814.ffmpeg.js', '814.ffmpeg.js'],
  ['@ffmpeg/core/dist/umd/ffmpeg-core.js', 'ffmpeg-core.js'],
  ['@ffmpeg/core/dist/umd/ffmpeg-core.wasm', 'ffmpeg-core.wasm'],
];

for (const [src, dest] of copies) {
  const srcPath = join(__dirname, 'node_modules', src);
  const destPath = join(libDir, dest);
  cpSync(srcPath, destPath);
  console.log(`Copied ${dest}`);
}

console.log('ffmpeg files ready in lib/');
