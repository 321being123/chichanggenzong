'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DIST_DIR = path.join(PUBLIC_DIR, 'dist');
const ASSETS_DIR = path.join(DIST_DIR, 'assets');
const MANIFEST_PATH = path.join(DIST_DIR, 'manifest.json');

function collectHtmlAssetRefs() {
  const htmlFiles = fs.readdirSync(PUBLIC_DIR).filter((f) => f.endsWith('.html')).sort();
  const refs = new Set();
  const pattern = /(?:src|href)=["']([^"']+)["']/gi;
  for (const file of htmlFiles) {
    const html = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
    let m;
    while ((m = pattern.exec(html)) !== null) {
      const raw = m[1].split('?')[0].trim();
      if (!raw || /^(?:https?:|data:|#|\/\/)/i.test(raw)) continue;
      const clean = raw.startsWith('/') ? raw : '/' + raw.replace(/^\.\//, '');
      if (clean.startsWith('/vendor/') || clean.startsWith('/dist/')) continue;
      if (!clean.endsWith('.js') && !clean.endsWith('.css') && !clean.endsWith('.mjs')) continue;
      const diskPath = path.join(PUBLIC_DIR, clean.slice(1));
      if (fs.existsSync(diskPath) && fs.statSync(diskPath).isFile()) {
        refs.add(clean);
      }
    }
  }
  return Array.from(refs).sort();
}

// 统一按 LF 规范化文本资产字节：保证 Windows(CRLF) 与 Linux/Git(LF) 计算出的 SHA-256 与输出字节完全一致
function readNormalizedAsset(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const normalized = raw.replace(/\r\n/g, '\n');
  const buf = Buffer.from(normalized, 'utf8');
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
  return { buf, hash };
}

function buildManifestEntries(refs) {
  const entries = {};
  const filesToWrite = [];
  for (const ref of refs) {
    const srcPath = path.join(PUBLIC_DIR, ref.slice(1));
    const { buf, hash } = readNormalizedAsset(srcPath);
    const parsed = path.posix.parse(ref);
    const relDir = parsed.dir.replace(/^\/+/, '');
    const hashedName = `${parsed.name}.${hash}${parsed.ext}`;
    const distUrl = `/dist/assets/${relDir ? relDir + '/' : ''}${hashedName}`;
    const outPath = path.join(ASSETS_DIR, relDir, hashedName);
    entries[ref] = distUrl;
    filesToWrite.push({ outPath, buf, hash, distUrl, ref });
  }
  return { entries, filesToWrite };
}

function runCheck() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    throw new Error('缺少 public/dist/manifest.json，请先运行 npm run build:frontend');
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const refs = collectHtmlAssetRefs();
  const { entries, filesToWrite } = buildManifestEntries(refs);
  const expectedKeys = Object.keys(entries);
  const actualKeys = Object.keys(manifest.assets || {}).sort();
  if (JSON.stringify(expectedKeys) !== JSON.stringify(actualKeys)) {
    throw new Error('public/dist/manifest.json 资产清单与 public/*.html 不一致，请重新运行 npm run build:frontend');
  }
  for (const item of filesToWrite) {
    if (manifest.assets[item.ref] !== item.distUrl) {
      throw new Error(`资产哈希漂移: ${item.ref} -> expected ${item.distUrl}, got ${manifest.assets[item.ref]}`);
    }
    if (!fs.existsSync(item.outPath)) {
      throw new Error(`缺少构建产物文件: ${item.outPath}`);
    }
    // 复算产物实际字节哈希，防止产物内容与文件名哈希脱节
    const actual = readNormalizedAsset(item.outPath);
    if (actual.hash !== item.hash) {
      throw new Error(`产物内容哈希不符: ${item.outPath} -> expected ${item.hash}, got ${actual.hash}`);
    }
  }
  console.log(`前端构建产物校验通过：${filesToWrite.length} 个资源哈希与内容均与 manifest.json 一致`);
}

function runBuild() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const refs = collectHtmlAssetRefs();
  const { entries, filesToWrite } = buildManifestEntries(refs);
  fs.rmSync(ASSETS_DIR, { recursive: true, force: true });
  fs.mkdirSync(ASSETS_DIR, { recursive: true });
  for (const item of filesToWrite) {
    fs.mkdirSync(path.dirname(item.outPath), { recursive: true });
    fs.writeFileSync(item.outPath, item.buf);
  }
  const manifest = {
    version: String(pkg.appVersion || pkg.version || ''),
    assets: entries,
  };
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(`前端构建完成：生成 ${filesToWrite.length} 个 LF 规范化内容哈希产物 -> public/dist/manifest.json`);
}

if (process.argv.includes('--check')) {
  runCheck();
} else {
  runBuild();
}
