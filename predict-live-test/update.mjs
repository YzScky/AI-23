// One-command updater: downloads manifest + main.mjs, verifies SHA256,
// backs up old version, replaces, prompts restart. No secrets involved.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const BASE = (process.env.UPDATE_BASE ||
  'https://raw.githubusercontent.com/YzScky/AI-23/main/predict-live-test/').replace(/\/?$/, '/');

async function get(url) {
  // raw.githubusercontent.com caches up to 5 min (max-age=300) and ignores
  // no-cache headers, so bust the cache with a unique query param.
  const bust = `${url}${url.includes('?') ? '&' : '?'}t=${Date.now()}`;
  const r = await fetch(bust, {
    headers: { 'cache-control': 'no-cache, no-store', pragma: 'no-cache' },
    cache: 'no-store',
  });
  if (!r.ok) throw new Error(`${url} HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

const manifest = JSON.parse((await get(BASE + 'manifest.json')).toString('utf8'));
console.log(`最新版本 ${manifest.version}，下载中…`);
const code = await get(BASE + 'main.mjs');
const hash = sha256(code);
if (hash !== manifest.sha256) {
  console.error(`SHA256 校验失败：期望 ${manifest.sha256}，实际 ${hash}，未替换。`);
  process.exit(1);
}
const target = path.join(ROOT, 'src', 'main.mjs');
if (fs.existsSync(target) && sha256(fs.readFileSync(target)) === hash) {
  console.log('已是最新版本，不用更新。');
  process.exit(0);
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backup = path.join(ROOT, 'src', `main.mjs.bak-${stamp}`);
if (fs.existsSync(target)) fs.copyFileSync(target, backup);
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target + '.tmp', code);
fs.renameSync(target + '.tmp', target);
console.log(`更新完成 v${manifest.version}（SHA256 校验通过，旧版备份 ${path.basename(backup)}）`);
console.log('请重启程序：Ctrl+C 停旧程序，再跑实盘命令。');
