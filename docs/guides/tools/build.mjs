// Build the distributable versions of the FDE user environment guide.
//
//   node docs/guides/tools/build.mjs
//
// Writes into docs/guides/:
//   fde-user-environment.html        (English, self-contained, images embedded)
//   fde-user-environment.zh.html     (Chinese)
//   fde-user-environment.slides.html (bilingual 16-slide deck with quizzes, 1920×1080)
//
// The PDFs are printed from those HTML files with Chromium (any browser works:
// open the file and "print to PDF"); the checked-in ones were produced with
//   playwright page.pdf({ format: 'A4', printBackground: true })
// against the two HTML files above.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DECK } from './slides-content.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUIDES = path.resolve(HERE, '..');
const REPO = path.resolve(GUIDES, '..', '..');
const ASSETS = path.join(REPO, 'docs', 'assets', 'fde-user-environment');
const FRONTEND_MODULES = path.join(REPO, 'portal', 'frontend', 'node_modules');

const { marked } = await import(`${FRONTEND_MODULES}/marked/lib/marked.esm.js`);

// ---------------------------------------------------------------------------
// 1. Markdown -> self-contained HTML (en / zh)
// ---------------------------------------------------------------------------

const TITLES = {
  en: 'FDE user environment — a quick tour of the workbench',
  zh: 'FDE 用户环境——工作台速览',
};
const MD_FILES = {
  en: 'fde-user-environment.md',
  zh: 'fde-user-environment.zh.md',
};
const HTML_FILES = {
  en: 'fde-user-environment.html',
  zh: 'fde-user-environment.zh.html',
};

const CSS = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #f6f7f8; color: #1b1f23;
    font-family: -apple-system, "Segoe UI", "Noto Sans CJK SC", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif;
    font-size: 15px; line-height: 1.65; }
  .page { max-width: 900px; margin: 0 auto; padding: 48px 56px 72px; background: #fff; }
  h1 { font-size: 30px; line-height: 1.25; margin: 0 0 18px; letter-spacing: -0.01em; }
  h2 { font-size: 21px; margin: 40px 0 12px; padding-top: 6px; border-top: 1px solid #e6e8eb; }
  h3 { font-size: 17px; margin: 28px 0 8px; }
  p { margin: 10px 0; }
  blockquote { margin: 14px 0; padding: 10px 16px; border-left: 3px solid #10b981; background: #f3fbf7; color: #2b3a33; }
  blockquote p { margin: 6px 0; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9em;
    background: #f2f4f6; padding: 1px 5px; border-radius: 4px; }
  pre { background: #f2f4f6; padding: 12px 14px; border-radius: 8px; overflow: auto; }
  pre code { background: none; padding: 0; }
  table { border-collapse: collapse; width: 100%; margin: 14px 0; font-size: 14px; }
  th, td { border: 1px solid #e1e4e8; padding: 7px 10px; text-align: left; vertical-align: top; }
  th { background: #f6f8fa; }
  img { max-width: 100%; height: auto; border: 1px solid #e1e4e8; border-radius: 8px; display: block; margin: 12px 0 6px; }
  a { color: #0b7a5b; }
  hr { border: 0; border-top: 1px solid #e6e8eb; margin: 28px 0; }
  @media print {
    body { background: #fff; font-size: 10.5pt; }
    .page { max-width: none; padding: 0; }
    h2 { break-after: avoid; page-break-after: avoid; }
    img, table, blockquote { break-inside: avoid; page-break-inside: avoid; }
    img { max-height: 150mm; object-fit: contain; }
    a { color: inherit; text-decoration: none; }
  }
`;

function inlineImages(html, baseDir) {
  return html.replace(/<img([^>]*?)src="([^"]+)"([^>]*?)>/g, (m, pre, src, post) => {
    if (src.startsWith('data:')) return m;
    const abs = path.resolve(baseDir, src);
    if (!fs.existsSync(abs)) { console.error('MISSING IMAGE', abs); return m; }
    const b64 = fs.readFileSync(abs).toString('base64');
    return `<img${pre}src="data:image/png;base64,${b64}"${post}>`;
  });
}

for (const lang of ['en', 'zh']) {
  const mdPath = path.join(GUIDES, MD_FILES[lang]);
  const md = fs.readFileSync(mdPath, 'utf8');
  let html = marked.parse(md, { mangle: false, headerIds: false });
  html = inlineImages(html, GUIDES);
  const page = `<!doctype html>
<html lang="${lang === 'zh' ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${TITLES[lang]}</title>
<style>${CSS}</style>
</head>
<body><div class="page">
${html}
</div></body>
</html>`;
  const out = path.join(GUIDES, HTML_FILES[lang]);
  fs.writeFileSync(out, page);
  console.log('wrote', path.relative(REPO, out), (page.length / 1024).toFixed(0) + 'KB');
}

// ---------------------------------------------------------------------------
// 2. Slides (bilingual deck, images embedded)
// ---------------------------------------------------------------------------

const used = new Set();
for (const lang of ['zh', 'en']) {
  for (const s of DECK[lang].slides) if (s.img) used.add(s.img);
}
const IMG = {};
for (const rel of used) {
  const abs = path.join(ASSETS, rel);
  if (!fs.existsSync(abs)) { console.error('MISSING IMAGE', abs); process.exit(1); }
  IMG[rel] = 'data:image/png;base64,' + fs.readFileSync(abs).toString('base64');
}

let tpl = fs.readFileSync(path.join(HERE, 'slides-template.html'), 'utf8');
tpl = tpl.replace('/*__DECK__*/', JSON.stringify(DECK));
tpl = tpl.replace('/*__IMG__*/', JSON.stringify(IMG));
const slidesOut = path.join(GUIDES, 'fde-user-environment.slides.html');
fs.writeFileSync(slidesOut, tpl);
console.log('wrote', path.relative(REPO, slidesOut), (tpl.length / 1024 / 1024).toFixed(2) + 'MB', 'images', used.size);
