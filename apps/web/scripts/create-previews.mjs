import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = path.resolve(root, '../..', 'previews');
// file:// previews must work without a server to resolve modules, CSS or fonts.
const bundle = await build({
  root,
  configLoader: 'runner',
  build: {
    write: false,
    cssCodeSplit: false,
    modulePreload: false,
    assetsInlineLimit: () => true,
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
const chunks = bundle.output.filter((item) => item.type === 'chunk');
const styles = bundle.output.filter(
  (item) => item.type === 'asset' && item.fileName.endsWith('.css'),
);
if (chunks.length !== 1 || styles.length !== 1)
  throw new Error('Standalone preview requires one JavaScript bundle and one stylesheet.');
const mime = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};
const data = (file) =>
  `data:${mime[path.extname(file)] || 'application/octet-stream'};base64,${fs.readFileSync(file).toString('base64')}`;
const assetMap = {};

function visit(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) visit(file);
    else if (mime[path.extname(file)]) {
      const relative = path
        .relative(path.join(root, 'public/assets'), file)
        .split(path.sep)
        .join('/');
      assetMap[`/assets/${relative}`] = data(file);
    }
  }
}

visit(path.join(root, 'public/assets'));
const css = styles[0].source.replace(/url\(([^)]+)\)/g, (match, value) => {
  const target = value.replace(/^['"]|['"]$/g, '');
  return assetMap[target] ? `url("${assetMap[target]}")` : match;
});
const js = chunks[0].code.replace(/<\/script/gi, '<\\/script');
fs.mkdirSync(output, { recursive: true });

for (const [file, route, title] of [
  ['landing.html', 'landing', 'NUVIA — Landing'],
  ['business.html', 'business-information', 'NUVIA — Business'],
]) {
  const content = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${css}</style></head><body><div id="root"></div><script>window.NUVIA_PREVIEW=true;window.NUVIA_ASSETS=${JSON.stringify(assetMap)};if(!location.hash)location.hash="/${route}";</script><script type="module">${js}</script></body></html>`;
  fs.writeFileSync(path.join(output, file), content);
  console.log(`Created previews/${file}`);
}
