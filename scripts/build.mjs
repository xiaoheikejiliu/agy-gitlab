import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const DIST = join(ROOT, 'dist');

mkdirSync(DIST, { recursive: true });

// 1. Bundle frontend UI (including @modelcontextprotocol/ext-apps) into a single self-contained HTML
const uiBuild = await esbuild.build({
  entryPoints: [join(ROOT, 'src', 'ui', 'app.mjs')],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  minify: true,
  sourcemap: false,
});

const bundledJs = uiBuild.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const rawCss = readFileSync(join(ROOT, 'src', 'ui', 'styles.css'), 'utf8');
const rawTemplate = readFileSync(join(ROOT, 'src', 'ui', 'template.html'), 'utf8');

const finalHtml = rawTemplate
  .replace('/*__INLINE_CSS__*/', () => rawCss)
  .replace('/*__INLINE_JS__*/', () => bundledJs);

const appHtmlPath = join(DIST, 'app.html');
writeFileSync(appHtmlPath, finalHtml, 'utf8');

const htmlBytes = statSync(appHtmlPath).size;
if (htmlBytes === 0 || htmlBytes > 10 * 1024 * 1024) {
  throw new Error(`Invalid dist/app.html size: ${htmlBytes} bytes (must be >0 and <=10 MiB)`);
}

// 2. Bundle MCP Server into a single zero-runtime-dependency ESM file
const serverOutPath = join(DIST, 'mcp-server.mjs');
await esbuild.build({
  entryPoints: [join(ROOT, 'src', 'mcp', 'server.mjs')],
  outfile: serverOutPath,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: ['node20'],
  minify: false,
  banner: {
    js: [
      "import { createRequire as __agyCreateRequire } from 'node:module';",
      "const require = __agyCreateRequire(import.meta.url);",
    ].join('\n'),
  },
});

const serverBytes = statSync(serverOutPath).size;
console.log(
  `Built gitlab-hub:\n  - dist/app.html       (${(htmlBytes / 1024).toFixed(1)} KB)\n  - dist/mcp-server.mjs (${(serverBytes / 1024).toFixed(1)} KB)`
);
