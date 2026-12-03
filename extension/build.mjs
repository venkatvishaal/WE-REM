import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

// Locate esbuild from extension/node_modules, frontend/node_modules, or global
let esbuild;
try {
  esbuild = await import('esbuild');
} catch {
  try {
    const frontendEsbuildPath = path.resolve(__dirname, '../frontend/node_modules/esbuild/lib/main.js');
    esbuild = await import('file:///' + frontendEsbuildPath.replace(/\\/g, '/'));
  } catch (e) {
    console.error('Failed to load esbuild:', e.message);
    process.exit(1);
  }
}

const isWatch = process.argv.includes('--watch');

const commonConfig = {
  bundle: true,
  sourcemap: false,
  target: ['chrome110'],
  format: 'iife',
  minify: !isWatch,
};

const entryPoints = [
  {
    entryPoints: [path.resolve(__dirname, 'src/content/detector.ts')],
    outfile: path.resolve(__dirname, 'dist/content/detector.js'),
    ...commonConfig,
  },
  {
    // Separate bundle: it runs in the page's MAIN world, so it must not carry the detector along
    entryPoints: [path.resolve(__dirname, 'src/content/visibility-shim.ts')],
    outfile: path.resolve(__dirname, 'dist/content/visibility-shim.js'),
    ...commonConfig,
  },
  {
    entryPoints: [path.resolve(__dirname, 'src/background/service-worker.ts')],
    outfile: path.resolve(__dirname, 'dist/background/service-worker.js'),
    ...commonConfig,
  },
  {
    entryPoints: [path.resolve(__dirname, 'src/popup/popup.ts')],
    outfile: path.resolve(__dirname, 'dist/popup/popup.js'),
    ...commonConfig,
  },
];

async function build() {
  for (const config of entryPoints) {
    const mapFile = `${config.outfile}.map`;
    if (fs.existsSync(mapFile)) {
      fs.unlinkSync(mapFile);
    }
    if (isWatch) {
      const ctx = await esbuild.context(config);
      await ctx.watch();
      console.log(`Watching ${config.entryPoints[0]}...`);
    } else {
      await esbuild.build(config);
      console.log(`Built ${config.outfile}`);
    }
  }
  if (!isWatch) console.log('\nBuild complete! Load extension/ as an unpacked extension in Chrome.');
}

build().catch(err => { console.error(err); process.exit(1); });
