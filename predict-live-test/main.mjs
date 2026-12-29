// S4 + S7 Predict.fun live micro-test (local Mac only).
// Default DRY-RUN: live signals + Predict market/book, would-be orders
// logged, nothing signed or sent. Real orders require --live plus typing
// the confirmation word. Secrets only from local .env:
//   PREDICT_API_KEY, PREDICT_PRIVATE_KEY (fresh small BSC wallet),
//   optional PREDICT_FUNDER (defaults to signer), BSC_RPC_URL.
// No third-party dependencies: Keccak-256 / secp256k1 / EIP-712 below.
// Supports both market protocols: LEGACY (POST /v1/orders, CTF Exchange
// domain) and PREDICT (POST /v2/orders IOC, Exchange domain), chosen per
// market from the category `protocol` field.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const VERSION = '2026.12.29-6';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = new Set(process.argv.slice(2));
const LIVE = argv.has('--live');
const ONCE = argv.has('--once');
const APPROVE = argv.has('--approve-usdt');
const S7_ONLY = argv.has('--s7-only');
const CHECK_ORDERS = argv.has('--check-orders');
const REDEEM_ONLY = argv.has('--redeem');

let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); } catch {}
const C = {
  capitalCapU: 20, stopLossU: 999, dailyLossLimitU: 999, sharesPerOrder: 5,
  maxConsecutiveApiFails: 5, maxConsecutiveSkips: 20, quoteMaxAgeSec: 30,
  tailLow: 0.15, tailHigh: 0.85, dashboardPort: 43139,
  s4: { volPercentileMin: 70, relVolMin: 1.5, priceCap: 0.80, minWindowAgeSec: 60, minRemainingSec: 60 },
  s7: { bucketSec: 120, priceLow: 0.60, priceHigh: 0.70, maxSpread: 0.02, volPercentileMax: 80, boundaryMinUsd: 15, boundarySigmaK: 0.25 },
  ...cfg,
};
C.s4 = { volPercentileMin: 70, relVolMin: 1.5, priceCap: 0.80, minWindowAgeSec: 60, minRemainingSec: 60, ...(cfg.s4 || {}) };
C.s7 = { bucketSec: 120, priceLow: 0.60, priceHigh: 0.70, maxSpread: 0.02, volPercentileMax: 80, boundaryMinUsd: 15, boundarySigmaK: 0.25, ...(cfg.s7 || {}) };

const API = 'https://api.predict.fun';
const USDT = '0x55d398326f99059fF775485246999027B3197955';
const EXCHANGE_PREDICT = '0x00000000009b45227835cf7dFfe6385d4EE937CC';
const EXCHANGE_LEGACY = { // [isNegRisk][isYieldBearing]
  'false:false': '0x8BC070BEdAB741406F4B1Eb65A72bee27894B689',
  'true:false': '0x365fb81bd4A24D6303cd2F19c349dE6894D8d58A',
  'false:true': '0x6bEb5a40C032AFc305961162d8204CDA16DECFa5',
  'true:true': '0x8A289d458f5a134bA40015085A8F50Ffb681B41d',
};
const ZERO = '0x0000000000000000000000000000000000000000';
// 赎回合约（官方 Deployed contracts 页 / SDK Constants）：
// LEGACY 标准市场调 ConditionalTokens（yield 版调 YieldBearingConditionalTokens）
// 的 redeemPositions(USDT, 0x0, conditionId, [indexSet])，无需授权；
// LEGACY 负风险调 NegRiskAdapter.redeemPositions(conditionId, [yesAmt, noAmt])，
// 需先把 outcome token 授权给 adapter；PREDICT 协议调 Gateway.redeem（需 API 授权）。
const CTF_LEGACY = {
  'false:false': '0x22DA1810B194ca018378464a58f6Ac2B10C9d244', // ConditionalTokens
  'false:true': '0x9400F8Ad57e9e0F352345935d6D3175975eb1d9F', // YieldBearingConditionalTokens
};
const NEG_RISK_ADAPTER = {
  'false': '0xc3Cf7c252f65E0d8D88537dF96569AE94a7F1A6E',
  'true': '0x41dCe1A4B8FB5e6327701750aF6231B7CD0B2A40', // YieldBearingNegRiskAdapter
};
const NEG_RISK_CTF = { // 负风险 outcome token 所在合约（授权 setApprovalForAll 用）
  'false': '0x22DA1810B194ca018378464a58f6Ac2B10C9d244',
  'true': '0xF64b0b318AAf83BD9071110af24D24445719A07F',
};
const GATEWAY_PREDICT = '0x00000000002617C0f2EFfe3a27B1C482f9c41090';

const logDir = path.join(ROOT, 'logs');
fs.mkdirSync(logDir, { recursive: true });
const dayTag = () => new Date().toISOString().slice(0, 10);
function logEvent(type, data) {
  const row = { ts: new Date().toISOString(), mode: LIVE ? 'live' : 'dry-run', venue: 'predict.fun', type, ...data };
  fs.appendFileSync(path.join(logDir, `orders-${dayTag()}.jsonl`), JSON.stringify(row) + '\n');
  return row;
}
const say = (...a) => console.log(new Date().toLocaleTimeString('zh-CN', { hour12: false }), ...a);

// ---------- env ----------
function readEnvFile() {
  const p = path.join(ROOT, '.env');
  if (!fs.existsSync(p)) return {};
  const mode = fs.statSync(p).mode & 0o777;
  if (mode & 0o077) say(`警告：.env 权限是 ${mode.toString(8)}，建议 chmod 600 .env`);
  const out = {};
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.+?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}
const ENV = { ...readEnvFile(), ...process.env };
const API_KEY = ENV.PREDICT_API_KEY || '';
// BSC 公共 RPC 节点池：.env 的 BSC_RPC_URL（可逗号分隔多个）优先，
// 后面跟公共节点，单节点挂了自动轮换（见 rpc()）。
const RPC_URLS = [...new Set([
  ...(ENV.BSC_RPC_URL || '').split(',').map(s => s.trim()).filter(Boolean),
  'https://bsc-dataseed.binance.org',
  'https://bsc-dataseed1.binance.org',
  'https://bsc-dataseed2.binance.org',
  'https://bsc-dataseed3.binance.org',
  'https://bsc-dataseed4.binance.org',
  'https://bsc-dataseed1.defibit.io',
  'https://bsc-dataseed1.ninicoin.io',
  'https://bsc-rpc.publicnode.com',
  'https://1rpc.io/bnb',
])];

// ---------- Keccak-256 (pure JS, BigInt lanes) ----------
const KECCAK_RC = [0x0000000000000001n,0x0000000000008082n,0x800000000000808an,0x8000000080008000n,0x000000000000808bn,0x0000000080000001n,0x8000000080008081n,0x8000000000008009n,0x000000000000008an,0x0000000000000088n,0x0000000080008009n,0x000000008000000an,0x000000008000808bn,0x800000000000008bn,0x8000000000008089n,0x8000000000008003n,0x8000000000008002n,0x8000000000000080n,0x000000000000800an,0x800000008000000an,0x8000000080008081n,0x8000000000008080n,0x0000000080000001n,0x8000000080008008n];
const KECCAK_RHO = [0,1,62,28,27,36,44,6,55,20,3,10,43,25,39,41,45,15,21,8,18,2,61,56,14];
const M64 = (1n << 64n) - 1n;
const rotl = (x, n) => n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M64;
function keccakF(state) {
  for (let round = 0; round < 24; round++) {
    const c = [], d = [];
    for (let x = 0; x < 5; x++) c[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
    for (let x = 0; x < 5; x++) d[x] = c[(x + 4) % 5] ^ rotl(c[(x + 1) % 5], 1);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) state[x + 5 * y] ^= d[x];
    const b = new Array(25);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++)
      b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(state[x + 5 * y], KECCAK_RHO[x + 5 * y]);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++)
      state[x + 5 * y] = b[x + 5 * y] ^ ((~b[(x + 1) % 5 + 5 * y] & M64) & b[(x + 2) % 5 + 5 * y]);
    state[0] ^= KECCAK_RC[round];
  }
}
function keccak256(buf) {
  const rate = 136, state = new Array(25).fill(0n);
  const padded = Buffer.alloc(Math.ceil((buf.length + 1) / rate) * rate);
  buf.copy(padded); padded[buf.length] = 0x01; padded[padded.length - 1] |= 0x80;
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) state[i] ^= padded.readBigUInt64LE(off + i * 8);
    keccakF(state);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) out.writeBigUInt64LE(state[i], i * 8);
  return out;
}

// ---------- secp256k1 ----------
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
           0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n];
const mod = (a, m = P) => ((a % m) + m) % m;
function modInv(a, m = P) {
  let [oldR, r] = [mod(a, m), m], [oldS, s] = [1n, 0n];
  while (r) { const q = oldR / r; [oldR, r] = [r, oldR - q * r]; [oldS, s] = [s, oldS - q * s]; }
  return mod(oldS, m);
}
function pointAdd([x1, y1], [x2, y2]) {
  if (x1 === null) return [x2, y2];
  if (x2 === null) return [x1, y1];
  let lam;
  if (x1 === x2) {
    if (mod(y1 + y2) === 0n) return [null, null];
    lam = mod(3n * x1 * x1 * modInv(2n * y1));
  } else lam = mod((y2 - y1) * modInv(x2 - x1));
  const x3 = mod(lam * lam - x1 - x2);
  return [x3, mod(lam * (x1 - x3) - y1)];
}
function pointMul(k, point = G) {
  let r = [null, null], add = point;
  while (k > 0n) { if (k & 1n) r = pointAdd(r, add); add = pointAdd(add, add); k >>= 1n; }
  return r;
}
const bigToBuf32 = v => Buffer.from(v.toString(16).padStart(64, '0'), 'hex');
function addressFromPriv(priv) {
  const [x, y] = pointMul(priv);
  const hash = keccak256(Buffer.concat([bigToBuf32(x), bigToBuf32(y)]));
  return '0x' + hash.subarray(12).toString('hex');
}
function signHash(priv, hashBuf) {
  const z = BigInt('0x' + hashBuf.toString('hex'));
  for (;;) {
    const k = mod(BigInt('0x' + crypto.randomBytes(32).toString('hex')), N - 1n) + 1n;
    const [rx, ry] = pointMul(k);
    if (rx >= N) continue;
    const r = mod(rx, N);
    if (r === 0n) continue;
    let s = mod(modInv(k, N) * mod(z + r * priv, N), N);
    if (s === 0n) continue;
    let v = 27 + Number(ry & 1n);
    if (s > N / 2n) { s = N - s; v = v === 27 ? 28 : 27; }
    return '0x' + Buffer.concat([bigToBuf32(r), bigToBuf32(s), Buffer.from([v])]).toString('hex');
  }
}
const personalSign = (priv, message) => {
  const msg = Buffer.from(message, 'utf8');
  return signHash(priv, keccak256(Buffer.concat([
    Buffer.from(`\x19Ethereum Signed Message:\n${msg.length}`, 'utf8'), msg])));
};

// ---------- EIP-712 ----------
const word = v => bigToBuf32(BigInt(v));
const addrWord = a => Buffer.concat([Buffer.alloc(12), Buffer.from(a.replace(/^0x/, ''), 'hex')]);
function domainSeparator(name, version, chainId, contract) {
  return keccak256(Buffer.concat([
    keccak256(Buffer.from('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')),
    keccak256(Buffer.from(name)), keccak256(Buffer.from(version)),
    word(chainId), addrWord(contract)]));
}
const eip712Digest = (domainSep, structHash) =>
  keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), domainSep, structHash]));

function signLegacyOrder(priv, maker, o, exchange) {
  const typeHash = keccak256(Buffer.from(
    'Order(uint256 salt,address maker,address signer,address taker,uint256 tokenId,uint256 makerAmount,uint256 takerAmount,uint256 expiration,uint256 nonce,uint256 feeRateBps,uint8 side,uint8 signatureType)'));
  const structHash = keccak256(Buffer.concat([typeHash, word(o.salt), addrWord(maker), addrWord(maker),
    addrWord(ZERO), word(o.tokenId), word(o.makerAmount), word(o.takerAmount), word(o.expiration),
    word(0), word(o.feeRateBps), word(0), word(0)]));
  const digest = eip712Digest(domainSeparator('predict.fun CTF Exchange', '1', 56, exchange), structHash);
  return { signature: signHash(priv, digest), hash: '0x' + digest.toString('hex') };
}
function signPredictOrder(priv, maker, o) {
  const typeHash = keccak256(Buffer.from(
    'Order(uint256 salt,address maker,uint256 positionId,uint256 makerAmount,uint256 takerAmount,uint8 side,uint256 expiration,bytes32 builder)'));
  const structHash = keccak256(Buffer.concat([typeHash, word(o.salt), addrWord(maker),
    word(o.positionId), word(o.makerAmount), word(o.takerAmount), word(0), word(o.expiration),
    Buffer.alloc(32)]));
  const digest = eip712Digest(domainSeparator('predict.fun Exchange', '1', 56, EXCHANGE_PREDICT), structHash);
  return { signature: signHash(priv, digest), hash: '0x' + digest.toString('hex') };
}

// ---------- generic fetch ----------
async function fetchJson(url, { timeoutMs = 8000, headers = {}, method = 'GET', body = null } = {}) {
  const at = Date.now();
  try {
    const r = await fetch(url, { method, signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/json', ...headers },
      body: body == null ? undefined : JSON.stringify(body) });
    const data = await r.json().catch(() => null);
    return { ok: r.ok, status: r.status, data, at, error: r.ok ? null : `HTTP ${r.status} ${data?.error || ''} ${data?.message || ''}`.trim() };
  } catch (e) { return { ok: false, at, error: e.name === 'TimeoutError' ? `timeout(${timeoutMs}ms)` : e.message }; }
}
const BINANCE_HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com'];
let binanceHostIdx = 0;
async function fetchBinance(pathName, timeoutMs) {
  const errors = [];
  for (let i = 0; i < BINANCE_HOSTS.length; i++) {
    const idx = (binanceHostIdx + i) % BINANCE_HOSTS.length;
    const r = await fetchJson(BINANCE_HOSTS[idx] + pathName, { timeoutMs });
    if (r.ok) { binanceHostIdx = idx; return r; }
    errors.push(`${new URL(BINANCE_HOSTS[idx]).hostname}: ${r.error}`);
  }
  return { ok: false, error: errors.join(' / '), at: Date.now() };
}
let klinesCache = null, klinesRefreshing = null;
async function refreshKlines(limit = 1000) {
  if (klinesRefreshing) return klinesRefreshing;
  klinesRefreshing = (async () => {
    const r = await fetchBinance(`/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=${limit}`, 8000);
    if (!r.ok) return r;
    const now = Date.now();
    const candles = r.data.map(row => ({ time: Math.floor(Number(row[0]) / 1000), open: +row[1],
      high: +row[2], low: +row[3], close: +row[4], volume: +row[5], closed: Number(row[6]) < now }))
      .filter(c => [c.time, c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite));
    if (candles.length) klinesCache = { at: r.at, candles };
    return { ok: candles.length > 0, data: candles, at: r.at };
  })();
  try { return await klinesRefreshing; } finally { klinesRefreshing = null; }
}
async function fetchKlines1m() {
  if (klinesCache) {
    if (Date.now() - klinesCache.at >= 10000) refreshKlines().catch(() => {});
    return { ok: true, data: klinesCache.candles, at: klinesCache.at, cached: true };
  }
  return refreshKlines();
}
async function fetchSpot() {
  const r = await fetchBinance('/api/v3/ticker/price?symbol=BTCUSDT', 3000);
  const p = Number(r.data?.price);
  return { ok: r.ok && p > 0, data: p, error: r.ok && !(p > 0) ? 'bad price' : r.error, at: r.at };
}

// ---------- signals (same calibre as Polymarket edition / cloud paper) ----------
const closedCs = cs => (cs || []).filter(c => c.closed !== false);
function volPercentile(candles1m) {
  const cs = closedCs(candles1m);
  if (cs.length < 200) return { sigma: null, percentile: null, relVol: null };
  const rets = [];
  for (let i = 1; i < cs.length; i++) rets.push(Math.log(cs[i].close / cs[i - 1].close));
  const sigmaAt = end => {
    const w = rets.slice(end - 60, end);
    if (w.length < 60) return null;
    const mean = w.reduce((s, v) => s + v, 0) / w.length;
    return Math.sqrt(w.reduce((s, v) => s + (v - mean) ** 2, 0) / w.length);
  };
  const sigma = sigmaAt(rets.length);
  const samples = [];
  for (let end = 60; end < rets.length; end += 15) { const s = sigmaAt(end); if (s > 0) samples.push(s); }
  const percentile = sigma > 0 && samples.length
    ? samples.filter(s => s <= sigma).length / samples.length * 100 : null;
  const buckets = new Map();
  for (const c of cs) {
    const b = Math.floor(c.time / 900) * 900;
    const cur = buckets.get(b) || { vol: 0, n: 0 };
    cur.vol += c.volume; cur.n += 1; buckets.set(b, cur);
  }
  const closed15 = [...buckets.entries()].filter(([, v]) => v.n === 15)
    .sort((a, b) => a[0] - b[0]).map(([, v]) => v.vol);
  let relVol = null;
  if (closed15.length >= 21) {
    const base = closed15.slice(-21, -1).reduce((s, v) => s + v, 0) / 20;
    if (base > 0) relVol = closed15[closed15.length - 1] / base;
  }
  return { sigma, percentile, relVol };
}
function windowBreakout(candles1m, windowStart, spot) {
  const inside = (candles1m || []).filter(c => c.time >= windowStart && c.closed !== false);
  if (inside.length < 1 || !(spot > 0)) return null;
  const high = Math.max(...inside.map(c => c.high)), low = Math.min(...inside.map(c => c.low));
  if (spot > high) return { side: 'Up', high, low };
  if (spot < low) return { side: 'Down', high, low };
  return null;
}

// 边界过滤（对齐 Polymarket 结算口径）：Polymarket 用 Chainlink 60 秒
// TWAP 结算，Predict 用 Chainlink 即时价，窗口收盘离 strike 太近时两边
// 易判反（实测基差约 $40、sd 约 $6.6）。本地用 1 秒 spot 采样算 60s
// TWAP 近似 Polymarket 口径：TWAP 偏离开盘价太小（<阈值）或偏离方向与
// 热门边不一致时 S7 不开单。阈值 = max($15, 0.25×剩余时间波动σ)；
// 固定 $40 会误杀大半 0.60-0.70 带内单（该带偏离本身约 $25-40），故取
// 基差 sd 的约 2 倍作地板、随波动放大。
const spotHistory = []; // {t: ms, p}
function recordSpot(spot) {
  const now = Date.now();
  spotHistory.push({ t: now, p: spot });
  while (spotHistory.length && now - spotHistory[0].t > 180000) spotHistory.shift();
}
function twap60(spot, candles1m) {
  const now = Date.now();
  const w = spotHistory.filter(x => now - x.t <= 60000);
  if (w.length >= 30) return { value: w.reduce((a, x) => a + x.p, 0) / w.length, samples: w.length };
  // 刚启动采样不足：用上一根已收 1m K 线收盘与现价均值近似
  const cs = closedCs(candles1m);
  const prev = cs.length ? cs[cs.length - 1].close : spot;
  return { value: (prev + spot) / 2, samples: w.length };
}
function windowOpenPrice(candles1m, windowStart) {
  const c = (candles1m || []).find(x => x.time === windowStart)
    || (candles1m || []).filter(x => x.time >= windowStart).sort((a, b) => a.time - b.time)[0];
  return c ? c.open : null;
}
function boundaryCheck({ twap, open, favSide, spot, sigma, remaining }) {
  if (open == null || !(twap > 0)) return { ok: false, dev: null, threshold: null, reason: '开盘价无数据' };
  const dev = twap - open;
  const remainSigmaUsd = sigma > 0 ? spot * sigma * Math.sqrt(Math.max(remaining, 1) / 60) : 0;
  const threshold = Math.max(C.s7.boundaryMinUsd, C.s7.boundarySigmaK * remainSigmaUsd);
  if (Math.abs(dev) < threshold)
    return { ok: false, dev, threshold, reason: `边界太近(TWAP偏离$${dev.toFixed(0)}<阈值$${threshold.toFixed(0)})` };
  const twapSide = dev > 0 ? 'Up' : 'Down';
  if (favSide && twapSide !== favSide)
    return { ok: false, dev, threshold, reason: `TWAP方向${twapSide}与热门${favSide}不一致(偏离$${dev.toFixed(0)})` };
  return { ok: true, dev, threshold, reason: null };
}

// ---------- Predict API ----------
const apiHeaders = (jwt = null) => ({
  'x-api-key': API_KEY, 'content-type': 'application/json',
  ...(jwt ? { authorization: `Bearer ${jwt}` } : {}),
});
const marketCache = new Map(); // `${tf}:${windowStart}` -> {at, data}
async function fetchWindowMarket(tf, windowStart) {
  const key = `${tf}:${windowStart}`;
  const hit = marketCache.get(key);
  if (hit && Date.now() - hit.at < 90000) return { ok: true, at: hit.at, data: hit.data, cached: true };
  if (!API_KEY) return { ok: false, at: Date.now(), error: '缺 PREDICT_API_KEY（.env 未填）' };
  const r = await fetchJson(`${API}/v1/series/btc-updown-${tf}/rounds?first=10`,
    { timeoutMs: 5000, headers: apiHeaders() });
  if (!r.ok) return hit ? { ok: true, at: hit.at, data: hit.data, cached: true, stale: true } : r;
  const rounds = Array.isArray(r.data?.data) ? r.data.data : [];
  const round = rounds.find(x => String(x.slug || '').endsWith(`-${windowStart}`))
    || rounds.find(x => Number(x.startsAt) === windowStart || Number(x.startTime) === windowStart)
    || null;
  const m = round?.markets?.[0];
  if (!round || !m) return { ok: false, at: r.at, error: `窗口市场未找到（slug btc-updown-${tf}-${windowStart}，rounds 返回 ${rounds.length} 个）` };
  const up = (m.outcomes || []).find(o => o.indexSet === 1) || m.outcomes?.[0] || {};
  const down = (m.outcomes || []).find(o => o.indexSet === 2) || m.outcomes?.[1] || {};
  const data = {
    slug: round.slug, categoryId: round.id, protocol: round.protocol || m.protocol || 'LEGACY',
    marketId: m.id, status: m.status, tradingStatus: m.tradingStatus,
    isNegRisk: !!m.isNegRisk, isYieldBearing: !!m.isYieldBearing,
    feeRateBps: m.feeRateBps ?? null, makerFeeBps: m.makerFeeBps ?? null,
    feeExponent: m.feeExponent ?? null, decimalPrecision: m.decimalPrecision ?? 2,
    upToken: up.onChainId || null, downToken: down.onChainId || null,
    upPosition: up.positionId || null, downPosition: down.positionId || null,
    upName: up.name, downName: down.name,
    variant: round.variantDetails || round.variantData || null,
  };
  marketCache.set(key, { at: r.at, data });
  return { ok: true, at: r.at, data };
}
const bookCache = new Map();
async function fetchBook(marketId, maxAgeMs) {
  const hit = bookCache.get(marketId);
  if (hit && Date.now() - hit.at < maxAgeMs) return { ok: true, at: hit.at, data: hit.data, cached: true };
  const r = await fetchJson(`${API}/v1/markets/${marketId}/orderbook`,
    { timeoutMs: 3000, headers: apiHeaders() });
  if (!r.ok) return r;
  const d = r.data?.data || {};
  const levels = rows => (rows || []).map(x => Array.isArray(x)
    ? { price: +x[0], size: +x[1] } : { price: +x.price, size: +x.size })
    .filter(x => Number.isFinite(x.price) && x.size > 0);
  // Book is quoted for indexSet 1 (Up); Down prices are complements.
  const asks = levels(d.asks).sort((a, b) => a.price - b.price);
  const bids = levels(d.bids).sort((a, b) => b.price - a.price);
  const up = { bestAsk: asks[0]?.price ?? null, bestBid: bids[0]?.price ?? null, asks, bids };
  const down = {
    bestAsk: bids[0] ? Math.round((1 - bids[0].price) * 1000) / 1000 : null,
    bestBid: asks[0] ? Math.round((1 - asks[0].price) * 1000) / 1000 : null,
    asks: bids.map(b => ({ price: Math.round((1 - b.price) * 1000) / 1000, size: b.size })),
    bids: asks.map(a => ({ price: Math.round((1 - a.price) * 1000) / 1000, size: a.size })),
  };
  const data = { up, down, updateTimestampMs: d.updateTimestampMs || null };
  bookCache.set(marketId, { at: r.at, data });
  return { ok: true, at: r.at, data };
}
async function fetchOutcome(marketId) {
  const r = await fetchJson(`${API}/v1/markets/${marketId}`, { timeoutMs: 5000, headers: apiHeaders() });
  if (!r.ok) return null;
  const m = r.data?.data;
  const won = (m?.outcomes || []).find(o => o.status === 'WON');
  if (!won) return null;
  return won.indexSet === 1 ? 'Up' : 'Down';
}

// ---------- BSC RPC（多节点轮换 + 重试） ----------
let rpcIdx = 0; // 上次成功的节点，下次从它开始
const rpcHost = url => { try { return new URL(url).hostname; } catch { return url; } };
async function rpc(method, params) {
  const errors = [];
  for (let pass = 0; pass < 2; pass++) { // 全部节点轮换一遍，失败再重试一轮
    for (let i = 0; i < RPC_URLS.length; i++) {
      const idx = (rpcIdx + i) % RPC_URLS.length;
      const r = await fetchJson(RPC_URLS[idx], { method: 'POST', timeoutMs: 4000,
        headers: { 'content-type': 'application/json' },
        body: { jsonrpc: '2.0', id: 1, method, params } });
      if (r.ok && !r.data?.error && r.data?.result !== undefined) {
        rpcIdx = idx;
        return r.data.result;
      }
      const rpcErr = r.data?.error;
      if (r.ok && rpcErr) {
        const msg = String(rpcErr.message || JSON.stringify(rpcErr));
        // 同一笔已签名交易重发到别的节点：已在链上/内存池 = 已发送成功
        if (method === 'eth_sendRawTransaction'
            && /already known|already imported|nonce too low/i.test(msg))
          return '0x' + keccak256(Buffer.from(String(params[0]).replace(/^0x/, ''), 'hex')).toString('hex');
        // 确定性错误（余额不足/gas/chain id 等）换节点也一样，立即报错不轮换
        if (rpcErr.code !== -32005
            && !/rate|limit|timeout|internal|too many|server error|unavailable|try again/i.test(msg))
          throw new Error(`BSC RPC ${method} 失败：${msg.slice(0, 200)}`);
        errors.push(`${rpcHost(RPC_URLS[idx])}: ${msg.slice(0, 80)}`);
      } else {
        errors.push(`${rpcHost(RPC_URLS[idx])}: ${r.error || `HTTP ${r.status} 无结果`}`);
      }
    }
    if (pass === 0) await new Promise(res => setTimeout(res, 500));
  }
  throw new Error(`BSC RPC ${method} 失败（${RPC_URLS.length} 个节点重试 2 轮均失败）：${[...new Set(errors)].join(' / ')}`);
}
const selector = sig => keccak256(Buffer.from(sig)).subarray(0, 4).toString('hex');
async function usdtBalance(address) {
  const data = '0x' + selector('balanceOf(address)') + addrWord(address).toString('hex');
  return Number(BigInt(await rpc('eth_call', [{ to: USDT, data }, 'latest']))) / 1e18;
}
const MAX_UINT256 = (1n << 256n) - 1n; // 无限授权额度
async function usdtAllowanceRaw(owner, spender) {
  const data = '0x' + selector('allowance(address,address)') +
    addrWord(owner).toString('hex') + addrWord(spender).toString('hex');
  return BigInt(await rpc('eth_call', [{ to: USDT, data }, 'latest']));
}
async function usdtAllowance(owner, spender) {
  return Number(await usdtAllowanceRaw(owner, spender)) / 1e18;
}
const fmtAllowance = raw => raw >= MAX_UINT256 / 2n ? '无限' : `${(Number(raw) / 1e18).toFixed(2)}U`;
function rlpEncode(item) {
  if (Array.isArray(item)) {
    const payload = Buffer.concat(item.map(rlpEncode));
    return Buffer.concat([rlpLength(payload.length, 0xc0), payload]);
  }
  const buf = item;
  if (buf.length === 1 && buf[0] < 0x80) return buf;
  return Buffer.concat([rlpLength(buf.length, 0x80), buf]);
}
function rlpLength(len, offset) {
  if (len < 56) return Buffer.from([offset + len]);
  let lenHex = len.toString(16); if (lenHex.length % 2) lenHex = '0' + lenHex;
  const lenBuf = Buffer.from(lenHex, 'hex');
  return Buffer.concat([Buffer.from([offset + 55 + lenBuf.length]), lenBuf]);
}
const intBuf = v => { if (v === 0n) return Buffer.alloc(0); let h = v.toString(16); if (h.length % 2) h = '0' + h; return Buffer.from(h, 'hex'); };
// 无限授权（max uint256）：一次授权，之后下单不再消耗额度、不用重复授权。
async function approveUsdt(priv, address, spender, amountRaw = MAX_UINT256) {
  const data = Buffer.from(selector('approve(address,uint256)') +
    addrWord(spender).toString('hex') + word(amountRaw).toString('hex'), 'hex');
  let gasLimit = 100000n;
  try {
    const est = BigInt(await rpc('eth_estimateGas', [{ from: address, to: USDT, data: '0x' + data.toString('hex') }]));
    gasLimit = est * 13n / 10n + 5000n;
    if (gasLimit < 60000n) gasLimit = 60000n;
  } catch (e) {
    // 个别 USDT 实现要求先把非零额度清零再改新值：清零后重试无限授权
    if (amountRaw !== 0n) {
      say(`授权模拟失败（${e.message}），先清零额度再重试…`);
      await approveUsdt(priv, address, spender, 0n);
      return approveUsdt(priv, address, spender, amountRaw);
    }
    throw e;
  }
  const nonce = BigInt(await rpc('eth_getTransactionCount', [address, 'pending']));
  const gasPrice = BigInt(await rpc('eth_gasPrice', []));
  const tx = [intBuf(nonce), intBuf(gasPrice), intBuf(gasLimit),
    Buffer.from(USDT.slice(2), 'hex'), Buffer.alloc(0), data, intBuf(56n), Buffer.alloc(0), Buffer.alloc(0)];
  const sig = signHash(priv, keccak256(rlpEncode(tx)));
  const r = BigInt('0x' + sig.slice(2, 66)), s = BigInt('0x' + sig.slice(66, 130));
  const v = BigInt(parseInt(sig.slice(130), 16) - 27) + 56n * 2n + 35n;
  const signed = '0x' + rlpEncode([tx[0], tx[1], tx[2], tx[3], tx[4], tx[5], intBuf(v), intBuf(r), intBuf(s)]).toString('hex');
  const hash = await rpc('eth_sendRawTransaction', [signed]);
  // 等回执确认成功才算授权完成（BSC 出块快，最多等约 60 秒）
  for (let i = 0; i < 30; i++) {
    await new Promise(res => setTimeout(res, 2000));
    const receipt = await rpc('eth_getTransactionReceipt', [hash]).catch(() => null);
    if (receipt) {
      if (receipt.status === '0x1') return hash;
      throw new Error(`授权交易链上执行失败（revert）：${hash}`);
    }
  }
  say(`授权交易已发送但回执未确认：${hash}（稍后看 BSC 浏览器）`);
  return hash;
}
// 检查某 Exchange 的 USDT 授权：已是无限则跳过；不足则无限授权一次。
// askConfirm=true 时先问用户（--approve-usdt 手动模式）；实盘启动时自动授权（用户已决定无限授权）。
async function ensureUnlimitedAllowance(exchange, protocol, askConfirm) {
  const raw = await usdtAllowanceRaw(signerAddress, exchange);
  say(`${protocol} Exchange ${exchange} 当前 USDT 授权额度 ${fmtAllowance(raw)}`);
  if (raw >= MAX_UINT256 / 2n) { say('已是无限授权，不用重复授权'); return true; }
  if (askConfirm) {
    const ans = await promptLine(`无限授权 USDT 给 ${exchange}？输入「确认授权」继续，其他任意输入退出: `);
    if (ans !== '确认授权') { say('已退出，没有授权。'); return false; }
  } else {
    say('授权额度不足，自动无限授权（需少量 BNB 交 gas）…');
  }
  const txHash = await approveUsdt(priv, signerAddress, exchange);
  const after = await usdtAllowanceRaw(signerAddress, exchange).catch(() => null);
  say(`无限授权完成：${txHash}${after != null ? `，当前额度 ${fmtAllowance(after)}` : ''}`);
  logEvent('approve', { exchange, protocol, amountU: 'unlimited', txHash });
  return true;
}
// 全部已知 Exchange（4 个 LEGACY + 1 个 PREDICT）一次无限授权，之后永不重复。
async function ensureAllAllowances(askConfirm) {
  const targets = [
    ...Object.values(EXCHANGE_LEGACY).map(a => [a, 'LEGACY']),
    [EXCHANGE_PREDICT, 'PREDICT'],
  ];
  for (const [exchange, protocol] of targets) {
    const ok = await ensureUnlimitedAllowance(exchange, protocol, askConfirm);
    if (!ok) return false;
  }
  return true;
}

// ---------- 链上交易（赎回等） ----------
// 先 eth_estimateGas 模拟：会 revert 的调用直接报错、不发交易、不花 gas。
async function sendTx(privKey, from, to, dataBuf, label = '交易') {
  const data = '0x' + dataBuf.toString('hex');
  let est;
  try {
    est = BigInt(await rpc('eth_estimateGas', [{ from, to, data }]));
  } catch (e) {
    throw new Error(`${label} 模拟失败（未发送，不花 gas）：${e.message}`);
  }
  const gasLimit = est * 13n / 10n + 5000n;
  const nonce = BigInt(await rpc('eth_getTransactionCount', [from, 'pending']));
  const gasPrice = BigInt(await rpc('eth_gasPrice', []));
  const tx = [intBuf(nonce), intBuf(gasPrice), intBuf(gasLimit),
    Buffer.from(to.slice(2), 'hex'), Buffer.alloc(0), dataBuf, intBuf(56n), Buffer.alloc(0), Buffer.alloc(0)];
  const sig = signHash(privKey, keccak256(rlpEncode(tx)));
  const r = BigInt('0x' + sig.slice(2, 66)), s = BigInt('0x' + sig.slice(66, 130));
  const v = BigInt(parseInt(sig.slice(130), 16) - 27) + 56n * 2n + 35n;
  const signed = '0x' + rlpEncode([tx[0], tx[1], tx[2], tx[3], tx[4], tx[5], intBuf(v), intBuf(r), intBuf(s)]).toString('hex');
  const hash = await rpc('eth_sendRawTransaction', [signed]);
  // 等回执确认成功才算数（BSC 出块快，最多等约 60 秒）
  for (let i = 0; i < 30; i++) {
    await new Promise(res => setTimeout(res, 2000));
    const receipt = await rpc('eth_getTransactionReceipt', [hash]).catch(() => null);
    if (receipt) {
      if (receipt.status === '0x1') return { hash, receipt };
      throw new Error(`${label} 链上执行失败（revert）：${hash}`);
    }
  }
  throw new Error(`${label} 已发送但 60 秒未确认，请在 BSC 浏览器查：${hash}`);
}
// ABI 编码小工具
const bytes32Word = hex => Buffer.from(
  (/^\d+$/.test(String(hex)) ? BigInt(hex).toString(16) : String(hex).replace(/^0x/, '')).padStart(64, '0'), 'hex');
const uintArray = arr => Buffer.concat([word(arr.length), ...arr.map(v => word(BigInt(v)))]);
const uint2dArray = arrs => { // uint256[][]：长度 + 各内层偏移 + 内层数组
  const inners = arrs.map(uintArray);
  const head = [word(arrs.length)];
  let off = 32 * arrs.length;
  for (const inner of inners) { head.push(word(off)); off += inner.length; }
  return Buffer.concat([...head, ...inners]);
};
const callData = (sig, ...parts) => Buffer.concat([Buffer.from(selector(sig), 'hex'), ...parts]);

// ---------- state ----------
const stateFile = path.join(logDir, 'state.json');
let state = { orders: [], realizedPnl: 0, startBalanceU: null, halted: null };
try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch {}
const saveState = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
const orderedKeys = new Set(state.orders.map(o => `${o.strategy}:${o.tf}:${o.windowStart}`));
let consecutiveApiFails = 0, consecutiveSkips = 0;
const dash = { startedAt: Date.now(), lastTickAt: null, balanceU: null, balanceAt: null, signals: null };
let lastSignalPrintAt = 0;
const skipPrintedAt = new Map();

function dayStartCST(ts) {
  const d = new Date(ts + 8 * 3600e3);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - 8 * 3600e3;
}
function riskCheck(estCostU) {
  if (state.halted) return `已停机：${state.halted}`;
  if (state.realizedPnl <= -C.stopLossU) { state.halted = `累计亏损达止损线 ${C.stopLossU}U`; saveState(); return state.halted; }
  const todayPnl = state.orders.filter(o => o.settledAt && o.settledAt >= dayStartCST(Date.now()))
    .reduce((s, o) => s + (o.pnl || 0), 0);
  if (todayPnl <= -C.dailyLossLimitU) return `日亏达日限 ${C.dailyLossLimitU}U，今日停`;
  const openCost = state.orders.filter(o => o.status === 'filled' && !o.settledAt)
    .reduce((s, o) => s + (o.cost || 0), 0);
  const equity = C.capitalCapU + state.realizedPnl;
  if (openCost + estCostU > equity) return `可用额度不足（权益 ${equity.toFixed(2)}U，未结算占用 ${openCost.toFixed(2)}U，本单约 ${estCostU.toFixed(2)}U）`;
  return null;
}

// ---------- live auth ----------
let priv = null, signerAddress = null, jwt = null, jwtAt = 0;
function promptLine(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, ans => { rl.close(); resolve(ans.trim()); });
  });
}
async function ensureJwt() {
  if (jwt && Date.now() - jwtAt < 23 * 3600e3) return jwt;
  const msgR = await fetchJson(`${API}/v1/auth/message`, { headers: apiHeaders(), timeoutMs: 5000 });
  const message = msgR.data?.data?.message || msgR.data?.data || msgR.data?.message;
  if (!msgR.ok || typeof message !== 'string') throw new Error(`取登录消息失败：${msgR.error || JSON.stringify(msgR.data).slice(0, 160)}`);
  const signature = personalSign(priv, message);
  const authR = await fetchJson(`${API}/v1/auth`, { method: 'POST', headers: apiHeaders(), timeoutMs: 5000,
    body: { signer: signerAddress, message, signature } });
  const token = authR.data?.data?.token;
  if (!authR.ok || !token) throw new Error(`JWT 登录失败：${authR.error || JSON.stringify(authR.data).slice(0, 160)}`);
  jwt = token; jwtAt = Date.now();
  return jwt;
}
async function bindReferral() {
  const code = ENV.PREDICT_REFERRAL_CODE || '88C74';
  if (!code) return;
  if (state.referralBound === code) { say(`邀请码 ${code} 已绑定（本地记录），跳过`); return; }
  try {
    const token = await ensureJwt();
    // 官方 schema: SetReferralRequest{data:SetReferralData{referralCode}}；
    // 若服务端解析报错，依次重试其它形状（解析失败不会绑定成功，重试安全）
    const shapes = [
      { data: { referralCode: code } },
      { data: { code } },
      { referralCode: code },
    ];
    for (const body of shapes) {
      say(`邀请码绑定请求 v${VERSION} POST /v1/account/referral body=${JSON.stringify(body)}`);
      const r = await fetchJson(`${API}/v1/account/referral`, { method: 'POST', headers: apiHeaders(token), timeoutMs: 8000, body });
      const msg = JSON.stringify(r.data || {}).slice(0, 200);
      if (r.ok || /already|bound|exist/i.test(msg)) {
        state.referralBound = code; saveState();
        say(`邀请码 ${code} 绑定${r.ok ? '成功' : '已存在'}：${msg}`);
        return;
      }
      say(`邀请码 ${code} 绑定未成功（不影响交易）：HTTP ${r.status ?? ''} ${r.error || msg}`);
      if (!/parse|SetReferral/i.test(`${r.error || ''} ${msg}`)) return; // 非解析错误不重试
    }
  } catch (e) { say(`邀请码绑定异常（不影响交易）：${e.message}`); }
}
function loadPriv() {
  const pk = ENV.PREDICT_PRIVATE_KEY || '';
  if (!/^0x[0-9a-fA-F]{64}$/.test(pk)) throw new Error('.env 缺 PREDICT_PRIVATE_KEY 或格式不对（0x 开头 64 位十六进制，全新小钱包私钥，只放本地）');
  priv = BigInt(pk);
  signerAddress = ENV.PREDICT_FUNDER || addressFromPriv(priv);
  return signerAddress;
}
async function initLive() {
  if (!API_KEY) throw new Error('.env 缺 PREDICT_API_KEY');
  loadPriv();
  say(`签名钱包 ${signerAddress}`);
  const [bal, bnb] = await Promise.all([
    usdtBalance(signerAddress),
    rpc('eth_getBalance', [signerAddress, 'latest']).then(v => Number(BigInt(v)) / 1e18),
  ]);
  say(`BSC USDT 余额 ${bal.toFixed(2)}U，BNB ${bnb.toFixed(4)}（授权/gas 用）`);
  dash.balanceU = bal; dash.balanceAt = Date.now();
  if (state.startBalanceU == null) { state.startBalanceU = bal; saveState(); }
  if (bnb < 0.001) say('警告：BNB 很少，授权/赎回交易可能发不出去，先充少量 BNB');
  await ensureJwt();
  say('Predict JWT 登录成功（24 小时有效，自动刷新）');
  await bindReferral();
  try { await cancelStaleOpenOrders(); } catch (e) { say(`启动清理 OPEN 订单异常（不影响运行）：${e.message}`); }
  try { await reconcileOrders(); await settle(); } catch (e) { say(`启动对账/结算异常（不影响运行）：${e.message}`); }
  // 历史未赎回赢单一并领回（余额低可能正是派彩没领，先赎回再判余额）
  try { await redeemResolvedPositions('启动检查'); }
  catch (e) { say(`启动赎回异常（运行中自动重试）：${e.message}`); }
  let balAfter = bal;
  try { balAfter = await usdtBalance(signerAddress); dash.balanceU = balAfter; dash.balanceAt = Date.now();
    say(`清理/赎回后 BSC USDT 余额 ${balAfter.toFixed(2)}U`); } catch {}
  if (balAfter < 3) throw new Error(`USDT 余额只有 ${balAfter.toFixed(2)}U，先充 20U BSC USDT 再跑`);
  // 启动检查 USDT 授权：不足自动无限授权一次（需少量 BNB），之后下单不再消耗额度
  try { await ensureAllAllowances(false); }
  catch (e) { say(`启动授权检查/无限授权异常（下单可能因额度不足失败）：${e.message}`); }
  logEvent('live_init', { signer: signerAddress, balanceU: bal, bnb });
}

// ---------- order placement ----------
const WEI = 10n ** 18n;
async function submitOrder(o, market, limitPrice, windowEnd) {
  const token = await ensureJwt();
  const priceWei = BigInt(Math.round(limitPrice * 1e6)) * 10n ** 12n;
  const qtyWei = BigInt(C.sharesPerOrder) * WEI;
  const makerAmount = priceWei * qtyWei / WEI;
  const salt = BigInt('0x' + crypto.randomBytes(8).toString('hex')) >> 1n;
  const expiration = Math.max(windowEnd, Math.floor(Date.now()/1000) + 300); // FOK不挂单；过期≥5分钟满足API校验
  if (market.protocol === 'PREDICT') {
    const positionId = o.side === 'Up' ? market.upPosition : market.downPosition;
    if (!positionId) throw new Error('市场缺 positionId（PREDICT 协议）');
    const ord = { salt, positionId: BigInt(positionId), makerAmount, takerAmount: qtyWei, expiration };
    const { signature, hash } = signPredictOrder(priv, signerAddress, ord);
    const body = { order: { salt: salt.toString(), maker: signerAddress, positionId: String(positionId),
        makerAmount: makerAmount.toString(), takerAmount: qtyWei.toString(), side: 0,
        expiration, builder: null, signature, hash },
      price: priceWei.toString(), timeInForce: 'FOK', selfTradePrevention: 'CANCEL_MAKER',
      slippageBps: 300, isMinAmountOut: false }; // FOK=同Polymarket FAK吃单：全成交或取消，绝不挂单
    const r = await fetchJson(`${API}/v2/orders`, { method: 'POST', headers: apiHeaders(token), timeoutMs: 8000, body });
    return { r, hash, makerAmount };
  }
  const tokenId = o.side === 'Up' ? market.upToken : market.downToken;
  if (!tokenId) throw new Error('市场缺 onChainId（LEGACY 协议）');
  const feeRateBps = Number(market.feeRateBps ?? 200);
  const ord = { salt, tokenId: BigInt(tokenId), makerAmount, takerAmount: qtyWei, expiration, feeRateBps };
  const exchange = EXCHANGE_LEGACY[`${market.isNegRisk}:${market.isYieldBearing}`];
  const { signature, hash } = signLegacyOrder(priv, signerAddress, ord, exchange);
  const body = { data: { order: { hash, salt: salt.toString(), maker: signerAddress, signer: signerAddress,
        taker: ZERO, tokenId: String(tokenId), makerAmount: makerAmount.toString(),
        takerAmount: qtyWei.toString(), expiration: String(expiration), nonce: '0',
        feeRateBps: String(feeRateBps), side: 0, signatureType: 0, signature },
      pricePerShare: priceWei.toString(), strategy: 'MARKET', isFillOrKill: true, selfTradePrevention: 'CANCEL_MAKER' } }; // FOK：全成交或取消
  const r = await fetchJson(`${API}/v1/orders`, { method: 'POST', headers: apiHeaders(token), timeoutMs: 8000, body });
  return { r, hash, makerAmount, exchange };
}
async function pollOrder(hash, protocol) {
  for (let i = 0; i < 6; i++) {
    await new Promise(res => setTimeout(res, 1000));
    const pathName = protocol === 'PREDICT' ? `/v2/orders/${hash}` : `/v1/orders/${hash}`;
    const r = await fetchJson(`${API}${pathName}`, { headers: apiHeaders(jwt), timeoutMs: 5000 });
    if (r.ok && r.data?.data) return r.data.data;
    if (r.status && r.status !== 404) return null;
  }
  return null;
}
const sleep = ms => new Promise(res => setTimeout(res, ms));
// Remove resting orders so makerAmount is not locked. LEGACY: POST /v1/orders/remove
// body {data:{ids}}; PREDICT: POST /v2/orders/remove body {ids}. Response lists
// removed/noop/rejected/pending; rejected = removalLockedUntil not yet passed.
async function removeOrders(ids, protocol) {
  const token = await ensureJwt();
  const pathName = protocol === 'PREDICT' ? '/v2/orders/remove' : '/v1/orders/remove';
  const body = protocol === 'PREDICT' ? { ids } : { data: { ids } };
  const r = await fetchJson(`${API}${pathName}`, { method: 'POST', headers: apiHeaders(token), timeoutMs: 8000, body });
  if (!r.ok) return { ok: false, status: r.status ?? null, error: r.error || `HTTP ${r.status}`, raw: r.data ?? null, removed: [], noop: [], rejected: ids, pending: [] };
  const d = r.data?.data || r.data || {};
  return { ok: true, status: r.status, raw: r.data ?? null, removed: d.removed || [], noop: d.noop || [], rejected: d.rejected || [], pending: d.pending || [] };
}
async function cancelOrder(orderId, protocol, removalLockedUntil) {
  if (!orderId) return null;
  const id = String(orderId);
  const lockedMs = removalLockedUntil ? Date.parse(removalLockedUntil) : NaN;
  if (Number.isFinite(lockedMs) && lockedMs > Date.now())
    await sleep(Math.min(lockedMs - Date.now() + 300, 15000));
  let last = null;
  for (let i = 0; i < 12; i++) {
    last = await removeOrders([id], protocol);
    if (last.removed.includes(id) || last.noop.includes(id)) return last;
    await sleep(1000); // rejected (still locked) or pending: retry, harmless
  }
  return last;
}
const weiToU = v => { try { return Number(BigInt(v)) / 1e18; } catch { return null; } };
function describeOrderRow(row) {
  const o = row.order || {};
  const maker = weiToU(o.makerAmount ?? row.makerAmount);
  const filled = weiToU(row.amountFilled);
  const exp = Number(o.expiration ?? row.expiration);
  return `id=${row.id} 状态=${row.status} 市场=${row.marketId ?? '-'} makerAmount=${maker == null ? '-' : maker.toFixed(4) + 'U'} 已成交=${filled == null ? '-' : filled.toFixed(4) + '份'} 过期=${Number.isFinite(exp) && exp > 0 ? new Date(exp * 1000).toLocaleString('zh-CN', { hour12: false }) : '-'}`;
}
async function listOrders(ver, statusFilter) {
  const rows = [], pages = [];
  let after = null;
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ first: '100' });
    if (statusFilter) q.set('status', statusFilter);
    if (after) q.set('after', after);
    const r = await fetchJson(`${API}/${ver}/orders?${q}`, { headers: apiHeaders(jwt), timeoutMs: 8000 });
    const pageRows = Array.isArray(r.data?.data) ? r.data.data : [];
    pages.push({ status: r.status ?? null, ok: r.ok, count: pageRows.length,
      error: r.ok ? null : (r.error || `HTTP ${r.status}`),
      raw: r.ok ? null : JSON.stringify(r.data ?? null).slice(0, 300) });
    if (!r.ok) break;
    rows.push(...pageRows);
    after = r.data?.cursor || null;
    if (!after || !pageRows.length) break;
  }
  return { rows, pages };
}
async function cancelStaleOpenOrders() {
  let total = 0;
  for (const protocol of ['LEGACY', 'PREDICT']) {
    const ver = protocol === 'PREDICT' ? 'v2' : 'v1';
    const { rows, pages } = await listOrders(ver, 'OPEN');
    for (const pg of pages)
      say(`启动清理：查 ${ver} OPEN 订单 HTTP ${pg.status ?? '无响应'}，返回 ${pg.count} 单${pg.error ? `，错误 ${pg.error} ${pg.raw || ''}` : ''}`);
    const ids = rows.filter(r => r.id != null).map(r => String(r.id));
    for (const row of rows) say(`启动清理：${ver} 挂单 ${describeOrderRow(row)}`);
    if (!ids.length) { say(`启动清理：${ver} 无 OPEN 挂单`); continue; }
    say(`启动清理：发现 ${ids.length} 个历史 OPEN 挂单（${protocol}），撤单释放锁定资金…`);
    for (let i = 0; i < ids.length; i += 100) {
      let batch = ids.slice(i, i + 100);
      for (let attempt = 0; attempt < 12 && batch.length; attempt++) {
        const res = await removeOrders(batch, protocol);
        say(`启动清理：撤单响应 HTTP ${res.status ?? '无响应'} removed=${JSON.stringify(res.removed)} noop=${JSON.stringify(res.noop)} rejected=${JSON.stringify(res.rejected)} pending=${JSON.stringify(res.pending)}${res.error ? ` 错误 ${res.error}` : ''} 原始=${JSON.stringify(res.raw).slice(0, 400)}`);
        total += res.removed.length;
        batch = [...res.rejected, ...res.pending].map(String);
        if (batch.length) await sleep(1000);
      }
      if (batch.length) say(`启动清理：${batch.length} 个订单仍撤不掉（removal lock），稍后过期自动释放`);
    }
    for (const row of rows) {
      const hash = row.order?.hash || row.hash;
      if (!hash) continue;
      const fin = await pollOrder(hash, protocol).catch(() => null);
      say(fin ? `启动清理：订单最终状态 ${describeOrderRow(fin)}`
              : `启动清理：订单 id=${row.id} 最终状态查不到（hash ${hash}）`);
    }
    for (const o of state.orders)
      if (o.orderId && ids.includes(String(o.orderId)) && o.orderStatus === 'OPEN') {
        o.orderStatus = 'CANCELLED'; o.cancelledAt = Date.now();
        if (o.status === 'submitted') o.status = 'unfilled';
      }
    saveState();
  }
  say(total ? `启动清理完成：已撤 ${total} 个历史挂单，锁定资金释放`
            : '启动清理完成：没有撤掉任何挂单（无 OPEN 或撤单未成功，见上面明细）');
  logEvent('startup_cancel_open', { removed: total });
  return total;
}
async function checkOrders() {
  if (!API_KEY) throw new Error('.env 缺 PREDICT_API_KEY');
  loadPriv();
  say(`只读查单模式（不下单、不撤单）签名钱包 ${signerAddress}`);
  // 余额只是参考，查不到不阻断查单（订单状态才是重点）
  const [bal, bnb] = await Promise.all([
    usdtBalance(signerAddress).catch(e => { say(`USDT 余额查询失败（不影响查单，继续）：${e.message}`); return null; }),
    rpc('eth_getBalance', [signerAddress, 'latest'])
      .then(v => Number(BigInt(v)) / 1e18)
      .catch(e => { say(`BNB 余额查询失败（不影响查单，继续）：${e.message}`); return null; }),
  ]);
  if (bal != null || bnb != null)
    say(`BSC USDT 余额 ${bal != null ? bal.toFixed(4) + 'U' : '查不到'}，BNB ${bnb != null ? bnb.toFixed(4) : '查不到'}`);
  await ensureJwt();
  say('Predict JWT 登录成功');
  for (const protocol of ['LEGACY', 'PREDICT']) {
    const ver = protocol === 'PREDICT' ? 'v2' : 'v1';
    const { rows, pages } = await listOrders(ver, null);
    for (const pg of pages)
      say(`查单：${ver} 全部订单 HTTP ${pg.status ?? '无响应'}，返回 ${pg.count} 单${pg.error ? `，错误 ${pg.error} ${pg.raw || ''}` : ''}`);
    const byStatus = {};
    for (const row of rows) {
      byStatus[row.status] = (byStatus[row.status] || 0) + 1;
      say(`查单：${ver} ${describeOrderRow(row)}`);
    }
    say(`查单：${ver} 共 ${rows.length} 单，状态分布 ${JSON.stringify(byStatus)}`);
  }
  for (const o of state.orders) {
    if (!o.hash || o.status === 'dry-run') continue;
    const fin = await pollOrder(o.hash, o.protocol || 'LEGACY').catch(() => null);
    say(fin ? `查单：本地 ${o.strategy} ${o.tf} ${o.side} id=${o.orderId} 本地状态=${o.status}/${o.orderStatus || '-'} → 平台最终 ${describeOrderRow(fin)}`
            : `查单：本地 ${o.strategy} ${o.tf} ${o.side} id=${o.orderId} hash=${o.hash} 平台查不到`);
  }
  // 把平台已成交的本地单修正并结算，打印结果/盈亏
  await reconcileOrders().catch(e => say('对账异常', e.message));
  await settle().catch(e => say('结算异常', e.message));
  for (const o of state.orders) {
    if (o.status === 'dry-run') continue;
    say(`查单结算：${o.strategy} ${o.tf} ${o.side} 状态=${o.status} 成交=${o.filledShares ?? 0}份 成本=${(o.cost||0).toFixed(2)}U 结果=${o.outcome || '未结算'} 盈亏=${o.pnl == null ? '—' : o.pnl.toFixed(2) + 'U'}`);
  }
  say(`查单结算：累计已实现盈亏 ${state.realizedPnl.toFixed(2)}U`);
  // 查单只读不赎回，只报告未领派彩（重启实盘自动赎回，或单独跑 --redeem）
  try {
    const pos = await fetchResolvedPositions();
    if (pos.length) say(`查单赎回：${pos.length} 个已结算赢单仓位未赎回，预计 ${pos.reduce((s, p) => s + p.expectedU, 0).toFixed(2)}U（重启实盘自动领回）`);
    else say('查单赎回：无未赎回赢单仓位');
  } catch (e) { say(`查单赎回：查仓位失败 ${e.message}`); }
  const bal2 = await usdtBalance(signerAddress)
    .catch(e => { say(`查单结束 USDT 余额查询失败：${e.message}`); return null; });
  if (bal2 != null) say(`查单结束 BSC USDT 余额 ${bal2.toFixed(4)}U`);
}

async function maybeOrder({ strategy, tf, windowStart, side, market, bookSide, priceCap, signals, tickStartedAt }) {
  const key = `${strategy}:${tf}:${windowStart}`;
  if (orderedKeys.has(key)) return;
  const ask = bookSide?.bestAsk;
  if (ask == null) return;
  if (ask < C.tailLow || ask > C.tailHigh || ask > priceCap) {
    const pk = `${key}:cap`;
    if (Date.now() - (skipPrintedAt.get(pk) || 0) >= 60000) {
      skipPrintedAt.set(pk, Date.now());
      say(`跳过 ${strategy} ${tf} ${side}：卖一 ${ask} 超上限 ${priceCap}（信号触发但价格太贵，不追）`);
      logEvent('skip', { strategy, tf, windowStart, side, reason: 'ask_above_cap', ask, priceCap });
    }
    return;
  }
  const limitPrice = Math.min(Math.round((ask + 0.03) * 100) / 100, priceCap);
  const feeRate = Number(market.feeRateBps ?? 200) / 10000;
  const estFee = feeRate * Math.min(limitPrice, 1 - limitPrice) * C.sharesPerOrder;
  const estCostU = limitPrice * C.sharesPerOrder + estFee;
  const risk = riskCheck(estCostU);
  const base = { strategy, tf, windowStart, side, decisionAsk: ask, limitPrice,
    shares: C.sharesPerOrder, signals, decidedAt: Date.now(),
    marketId: market.marketId, protocol: market.protocol, feeRateBps: market.feeRateBps, estFee };
  if (risk) {
    consecutiveSkips++;
    say(`跳过 ${strategy} ${tf} ${side}：${risk}`);
    logEvent('skip', { ...base, reason: risk });
    if (consecutiveSkips >= C.maxConsecutiveSkips) {
      state.halted = `连续跳过 ${consecutiveSkips} 次（多半是余额/额度问题），停机检查`;
      saveState(); say(state.halted);
    }
    return;
  }
  consecutiveSkips = 0;
  orderedKeys.add(key);
  if (!LIVE) {
    // FOK模拟（与实盘一致）：限价内深度够5份才全成交，否则整单取消
    let need = C.sharesPerOrder, costShares = 0;
    for (const lvl of (bookSide?.asks || [])) {
      if (lvl.price > limitPrice || need <= 0) continue;
      const take = Math.min(need, lvl.size);
      costShares += take * lvl.price; need -= take;
    }
    if (need > 1e-9) {
      say(`[dry-run] FOK取消 ${strategy} ${tf} 买 ${side}：限价 ${limitPrice} 内深度只有 ${(C.sharesPerOrder - need).toFixed(2)}份，不够 ${C.sharesPerOrder}份，整单取消`);
      const rec = { ...base, status: 'dry-run', filledShares: 0, fokCancelled: true,
        reason: 'fok_insufficient_depth', depthWithinLimit: C.sharesPerOrder - need };
      state.orders.push(rec); saveState();
      logEvent('dry_run_fok_cancelled', rec);
      return;
    }
    const avgPrice = costShares / C.sharesPerOrder;
    say(`[dry-run] FOK全成交 ${strategy} ${tf} 买 ${side} ${C.sharesPerOrder}份 均价 ${avgPrice.toFixed(3)} 限价 ${limitPrice}（决策卖一 ${ask}，市场 ${market.marketId} ${market.protocol}，费率 ${market.feeRateBps}bps 估费 ${estFee.toFixed(3)}U）`);
    const rec = { ...base, status: 'dry-run', filledShares: C.sharesPerOrder, avgPrice,
      cost: costShares + estFee };
    state.orders.push(rec); saveState();
    logEvent('dry_run_order', rec);
    return;
  }
  const timing = { evalMs: tickStartedAt ? base.decidedAt - tickStartedAt : null, submitMs: null, totalMs: null };
  try {
    const t0 = Date.now();
    const windowEnd = base.windowStart + (base.tf === '5m' ? 300 : 900);
    const { r, hash } = await submitOrder(base, market, limitPrice, windowEnd);
    timing.submitMs = Date.now() - t0;
    if (!r.ok) throw new Error(r.error || `HTTP ${r.status}`);
    const orderId = r.data?.data?.orderId || null;
    const removalLockedUntil = r.data?.data?.removalLockedUntil || null;
    let status = await pollOrder(hash, market.protocol);
    const filledSoFar = status?.amountFilled != null ? Number(BigInt(status.amountFilled)) / 1e18 : null;
    if (orderId && (status?.status === 'OPEN' || status == null)
        && (filledSoFar == null || filledSoFar < C.sharesPerOrder)) {
      // 未成交/部分成交：立即撤单释放锁定资金（等 removalLockedUntil 后重试）
      const cancelRes = await cancelOrder(orderId, market.protocol, removalLockedUntil);
      if (cancelRes && !cancelRes.ok) say(`撤单失败 ${strategy} ${tf}：${cancelRes.error}（订单窗口结束自动过期）`);
      const after = await pollOrder(hash, market.protocol);
      if (after) status = after;
    }
    timing.totalMs = Date.now() - base.decidedAt;
    consecutiveApiFails = 0;
    const filledShares = status?.amountFilled != null ? Number(BigInt(status.amountFilled)) / 1e18 : null;
    const filled = filledShares != null ? filledShares > 0 : null;
    const rec = { ...base, timing, hash, orderId,
      status: filled == null ? 'submitted' : filled ? 'filled' : 'unfilled',
      orderStatus: status?.status || null, filledShares, removalLockedUntil, expiration: windowEnd,
      cost: filled ? limitPrice * filledShares + estFee : 0,
      avgPrice: filled ? limitPrice : null, rawResp: r.data, rawStatus: status };
    state.orders.push(rec); saveState();
    say(`实盘下单 ${strategy} ${tf} ${side}：${rec.status} 成交 ${filledShares ?? '未知'}份 限价 ${limitPrice}（决策卖一 ${ask}）订单 ${orderId || hash} 耗时 提交${timing.submitMs}ms 总${timing.totalMs}ms`);
    logEvent('live_order', rec);
  } catch (e) {
    consecutiveApiFails++;
    timing.totalMs = Date.now() - base.decidedAt;
    const rec = { ...base, status: 'error', error: String(e?.message || e).slice(0, 300), timing };
    state.orders.push(rec); saveState();
    say(`下单失败 ${strategy} ${tf}：${rec.error}（连续失败 ${consecutiveApiFails}）`);
    logEvent('live_order_error', rec);
    if (/allowance|insufficient/i.test(rec.error))
      say('提示：多半是 USDT 授权额度不足。重启程序会自动无限授权，或停程序后跑 --approve-usdt（需少量 BNB）。');
    if (consecutiveApiFails >= C.maxConsecutiveApiFails) {
      state.halted = `连续 API 失败 ${consecutiveApiFails} 次，停机`;
      saveState(); say(state.halted);
    }
  }
}

async function reconcileOrders() {
  // 本地记未成交、平台实际已成交的单（挂单被动成交）拉回真实状态
  if (!jwt) return;
  let changed = false;
  for (const o of state.orders) {
    if (!o.hash || o.settledAt || o.status === 'dry-run' || o.status === 'error') continue;
    if (o.status === 'filled' && o.filledShares) continue;
    const fin = await pollOrder(o.hash, o.protocol || 'LEGACY').catch(() => null);
    if (!fin) continue;
    const filledShares = fin.amountFilled != null ? Number(BigInt(fin.amountFilled)) / 1e18 : null;
    if (filledShares > 0 && o.status !== 'filled') {
      const maker = fin.order?.makerAmount != null ? Number(BigInt(fin.order.makerAmount)) / 1e18 : null;
      o.status = 'filled'; o.orderStatus = fin.status; o.filledShares = filledShares;
      o.cost = (maker ?? o.limitPrice * filledShares) + (o.estFee || 0);
      o.avgPrice = maker != null && filledShares ? maker / filledShares : o.limitPrice;
      o.reconciledAt = Date.now(); changed = true;
      say(`对账修正：${o.strategy} ${o.tf} ${o.side} 平台已成交 ${filledShares}份 成本 ${o.cost.toFixed(2)}U（本地原记未成交）`);
      logEvent('reconcile_filled', { orderId: o.orderId, strategy: o.strategy, filledShares, cost: o.cost });
    } else if (fin.status && fin.status !== 'OPEN' && o.orderStatus !== fin.status) {
      o.orderStatus = fin.status; changed = true;
    }
  }
  if (changed) saveState();
}
async function settle() {
  await reconcileOrders().catch(e => say('对账异常', e.message));
  const now = Date.now();
  let newlySettledWin = false;
  for (const o of state.orders) {
    if (o.settledAt || ['error', 'skipped'].includes(o.status)) continue;
    if (o.status === 'unfilled' && !(o.filledShares > 0)) continue;
    if (o.fokCancelled) continue; // FOK整单取消，不结算
    const tfSec = o.tf === '5m' ? 300 : 900;
    if (now < (o.windowStart + tfSec + 30) * 1000 || !o.marketId) continue;
    const outcome = await fetchOutcome(o.marketId);
    if (!outcome) continue;
    o.outcome = outcome; o.settledAt = now;
    if (o.status === 'filled' || o.status === 'submitted') {
      const sh = o.filledShares || o.shares;
      o.pnl = (o.side === outcome ? sh : 0) - (o.cost || 0);
      state.realizedPnl += o.pnl;
      if (o.pnl > 0) newlySettledWin = true;
      say(`结算 ${o.strategy} ${o.tf} ${o.side} 结果 ${outcome} 盈亏 ${o.pnl >= 0 ? '+' : ''}${o.pnl.toFixed(2)}U 累计 ${state.realizedPnl.toFixed(2)}U`);
    } else {
      o.pnl = null;
      say(`[dry-run] 结算 ${o.strategy} ${o.tf} ${o.side} 结果 ${outcome}（${o.side === outcome ? '本会赢' : '本会输'}）`);
    }
    logEvent('settlement', { strategy: o.strategy, tf: o.tf, windowStart: o.windowStart,
      side: o.side, outcome, pnl: o.pnl, realizedPnl: state.realizedPnl });
    saveState();
  }
  // 赢单结算后自动链上赎回领 USDT；失败的未赎回赢单每 60 秒重试一次
  if (LIVE && priv) {
    const pendingWin = state.orders.some(o => o.settledAt && o.pnl > 0 && !o.redeemedAt);
    if (newlySettledWin || (pendingWin && Date.now() - lastRedeemAttemptAt >= 60000))
      await redeemResolvedPositions(newlySettledWin ? '结算赢单' : '重试未赎回')
        .catch(e => say(`自动赎回异常（稍后重试）：${e.message}`));
  }
}

// ---------- 自动赎回（赢单派彩领回钱包） ----------
// 结算只是记账，赢的份额要链上 redeem 才变成 USDT 回钱包（花少量 BNB gas）。
// 数据源：GET /v1/positions/{钱包}?isResolved=true（输单默认不返回）。
// LEGACY 调 CTF/adapter 的 redeemPositions；PREDICT 先向 API 要 Gateway 授权再批量 redeem。
let redeemInFlight = null, lastRedeemAttemptAt = 0;
async function fetchResolvedPositions() {
  const rows = [];
  let after = null;
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ isResolved: 'true', includeHidden: 'true', first: '100' });
    if (after) q.set('after', after);
    const r = await fetchJson(`${API}/v1/positions/${signerAddress}?${q}`,
      { headers: apiHeaders(jwt), timeoutMs: 8000 });
    if (!r.ok) throw new Error(`查已结算仓位失败：${r.error || `HTTP ${r.status}`}`);
    const pageRows = Array.isArray(r.data?.data) ? r.data.data : [];
    rows.push(...pageRows);
    after = r.data?.cursor || null;
    if (!after || !pageRows.length) break;
  }
  return rows.map(row => {
    const market = row.market || {}, outcome = row.outcome || {};
    const amountWei = (() => { try { return BigInt(row.amount ?? 0); } catch { return 0n; } })();
    const payout = outcome.payoutPerShare ?? market.payoutPerShare ?? null;
    // 协议判断：LEGACY 仓位 outcome 同样带 positionId，不能靠它区分。
    // 优先显式 protocol 字段；其次本地订单记录的 protocol（下单时已确认）；
    // 再其次有 conditionId/onChainId/indexSet 即 CTF 的 LEGACY 市场；
    // 只有无 CTF 字段、仅 positionId 时才判 PREDICT（Gateway）。
    const localOrder = state.orders.find(o => String(o.marketId) === String(market.id));
    const explicit = String(market.protocol || row.protocol || outcome.protocol || '').toUpperCase();
    const protocol = explicit === 'PREDICT' || explicit === 'LEGACY' ? explicit
      : localOrder?.protocol ? String(localOrder.protocol).toUpperCase()
      : (market.conditionId || outcome.onChainId || outcome.indexSet != null) ? 'LEGACY'
      : outcome.positionId ? 'PREDICT' : 'LEGACY';
    const raw = { marketId: market.id ?? null, protocolField: market.protocol ?? row.protocol ?? null,
      conditionId: market.conditionId ?? null, isNegRisk: market.isNegRisk ?? null,
      isYieldBearing: market.isYieldBearing ?? null,
      outcomeName: outcome.name ?? null, indexSet: outcome.indexSet ?? null,
      onChainId: outcome.onChainId ? String(outcome.onChainId).slice(0, 18) + '…' : null,
      positionId: outcome.positionId ? String(outcome.positionId).slice(0, 18) + '…' : null,
      localProtocol: localOrder?.protocol ?? null, judged: protocol };
    return { market, outcome, amountWei, payout, protocol, raw,
      shares: Number(amountWei) / 1e18,
      expectedU: Number(amountWei) / 1e18 * (payout ?? 1) };
  }).filter(p => p.amountWei > 0n && p.expectedU > 0.000001);
}
async function redeemLegacyPosition(p) {
  const { market, outcome } = p;
  let conditionId = market.conditionId;
  if (!conditionId && market.id != null) {
    // 仓位行可能不带 conditionId，按 marketId 拉市场详情补齐
    const r = await fetchJson(`${API}/v1/markets/${market.id}`,
      { headers: apiHeaders(jwt), timeoutMs: 8000 }).catch(() => null);
    const m = r?.data?.data || r?.data || {};
    conditionId = m.conditionId || m.market?.conditionId || null;
    if (m.isNegRisk != null) market.isNegRisk = m.isNegRisk;
    if (m.isYieldBearing != null) market.isYieldBearing = m.isYieldBearing;
    const outs = m.outcomes || m.market?.outcomes || [];
    const match = outs.find(o => String(o.positionId || '') === String(outcome.positionId || '')
      || String(o.onChainId || '') === String(outcome.onChainId || '')
      || o.name === outcome.name);
    if (match?.indexSet != null) outcome.indexSet = match.indexSet;
    say(`赎回：市场 ${market.id} 详情补 conditionId=${conditionId ? String(conditionId).slice(0, 18) + '…' : '无'} indexSet=${outcome.indexSet ?? '?'}`);
  }
  if (!conditionId) throw new Error('仓位缺 conditionId（市场详情也未返回）');
  const indexSet = Number(outcome.indexSet ?? (outcome.name === 'Yes' || outcome.name === 'Up' ? 1 : 2));
  if (market.isNegRisk) {
    const adapter = NEG_RISK_ADAPTER[String(!!market.isYieldBearing)];
    const ctf = NEG_RISK_CTF[String(!!market.isYieldBearing)];
    const check = '0x' + selector('isApprovedForAll(address,address)') +
      addrWord(signerAddress).toString('hex') + addrWord(adapter).toString('hex');
    const approved = BigInt(await rpc('eth_call', [{ to: ctf, data: check }, 'latest'])) !== 0n;
    if (!approved) {
      say('赎回：负风险市场需先授权 outcome token 给 NegRiskAdapter…');
      await sendTx(priv, signerAddress, ctf,
        callData('setApprovalForAll(address,bool)', addrWord(adapter), word(1)), '授权 adapter');
    }
    const amounts = indexSet === 1 ? [p.amountWei, 0n] : [0n, p.amountWei];
    return sendTx(priv, signerAddress, adapter,
      callData('redeemPositions(bytes32,uint256[])', bytes32Word(conditionId), word(64), uintArray(amounts)),
      '赎回（负风险）');
  }
  const ctf = CTF_LEGACY[`false:${!!market.isYieldBearing}`];
  return sendTx(priv, signerAddress, ctf,
    callData('redeemPositions(address,bytes32,bytes32,uint256[])',
      addrWord(USDT), Buffer.alloc(32), bytes32Word(conditionId), word(128), uintArray([indexSet])),
    '赎回');
}
async function redeemPredictPositions(list) {
  // 按 engine（positionId bits 240-247）分组，与 SDK groupRedemptions 一致
  const batches = new Map();
  for (const p of list) {
    const positionId = BigInt(p.outcome.positionId);
    const engine = (positionId >> 240n) & 0xffn;
    if (!batches.has(engine)) batches.set(engine, []);
    batches.get(engine).push({ positionId, amount: p.amountWei });
  }
  const positionIds = [...batches.values()].map(b => b.map(x => x.positionId));
  const amounts = [...batches.values()].map(b => b.map(x => x.amount));
  let auth = { validFrom: '0', refBlock: '0', nonce: '0', signature: '0x' };
  const token = await ensureJwt();
  const r = await fetchJson(`${API}/v1/gateway/authorize/redeem`, { method: 'POST',
    headers: apiHeaders(token), timeoutMs: 8000,
    body: { positionIds: positionIds.map(ids => ids.map(String)),
      amounts: amounts.map(list2 => list2.map(String)) } });
  const got = r.data?.data || r.data;
  if (r.ok && got?.signature) auth = got;
  else say(`赎回：Gateway 授权获取失败（${r.error || `HTTP ${r.status}`}），尝试无授权赎回（模拟失败不会发交易）`);
  const sigBuf = Buffer.from(String(auth.signature || '0x').replace(/^0x/, ''), 'hex');
  const sigPadded = Buffer.concat([sigBuf, Buffer.alloc((32 - sigBuf.length % 32) % 32)]);
  const tuple = Buffer.concat([word(BigInt(auth.validFrom || 0)), word(BigInt(auth.refBlock || 0)),
    word(BigInt(auth.nonce || 0)), word(128), word(sigBuf.length), sigPadded]);
  const a = uint2dArray(positionIds), b = uint2dArray(amounts);
  const data = callData('redeem(uint256[][],uint256[][],(uint256,uint256,uint256,bytes))',
    word(96), word(96 + a.length), word(96 + a.length + b.length), a, b, tuple);
  return sendTx(priv, signerAddress, GATEWAY_PREDICT, data, '赎回（Gateway）');
}
function markOrdersRedeemed(marketIds, txHash, expectedByMarket) {
  let changed = false;
  for (const o of state.orders) {
    if (o.settledAt && o.pnl > 0 && !o.redeemedAt && marketIds.has(String(o.marketId))) {
      o.redeemedAt = Date.now(); o.redeemTxHash = txHash;
      o.redeemAmountU = expectedByMarket.get(String(o.marketId)) ?? null;
      changed = true;
    }
  }
  if (changed) saveState();
}
async function redeemResolvedPositions(reason = '自动') {
  if (!priv || !signerAddress) return 0;
  if (redeemInFlight) return redeemInFlight;
  redeemInFlight = (async () => {
    lastRedeemAttemptAt = Date.now();
    const positions = await fetchResolvedPositions();
    if (!positions.length) {
      // 平台无未赎回仓位：本地久未标记的赢单视为已赎回（手动领过/已到账）
      const stale = state.orders.filter(o => o.settledAt && o.pnl > 0 && !o.redeemedAt
        && Date.now() - o.settledAt > 10 * 60e3);
      if (stale.length) {
        for (const o of stale) o.redeemedAt = Date.now();
        saveState();
        say(`赎回检查（${reason}）：平台无未赎回仓位，本地 ${stale.length} 笔赢单标记为已赎回`);
      } else say(`赎回检查（${reason}）：无未赎回赢单仓位`);
      return 0;
    }
    const balBefore = await usdtBalance(signerAddress).catch(() => null);
    say(`赎回（${reason}）：发现 ${positions.length} 个已结算赢单仓位，预计领回 ${positions.reduce((s, p) => s + p.expectedU, 0).toFixed(2)}U，开始链上赎回…`);
    for (const p of positions) say(`赎回仓位原始字段：${JSON.stringify(p.raw)} 份额=${p.shares.toFixed(2)} 预计=${p.expectedU.toFixed(2)}U`);
    let redeemedU = 0;
    const legacy = positions.filter(p => p.protocol !== 'PREDICT');
    const predict = positions.filter(p => p.protocol === 'PREDICT');
    const seenLegacy = new Set();
    for (const p of legacy) {
      const key = `${p.market.conditionId}:${p.outcome.indexSet}`;
      if (seenLegacy.has(key)) continue; // 标准市场一次赎回整仓，同 condition 不重复发
      seenLegacy.add(key);
      try {
        const { hash } = await redeemLegacyPosition(p);
        redeemedU += p.expectedU;
        say(`赎回成功：市场 ${p.market.id} ${p.shares.toFixed(2)}份 预计 ${p.expectedU.toFixed(2)}U 交易 ${hash}`);
        logEvent('redeem', { marketId: p.market.id, protocol: 'LEGACY', shares: p.shares,
          expectedU: p.expectedU, txHash: hash });
        markOrdersRedeemed(new Set([String(p.market.id)]), hash,
          new Map([[String(p.market.id), p.expectedU]]));
      } catch (e) { say(`赎回失败：市场 ${p.market.id} ${e.message}（稍后自动重试）`); }
    }
    if (predict.length) {
      try {
        const { hash } = await redeemPredictPositions(predict);
        const sum = predict.reduce((s, p) => s + p.expectedU, 0);
        redeemedU += sum;
        say(`赎回成功：PREDICT 协议 ${predict.length} 个仓位 预计 ${sum.toFixed(2)}U 交易 ${hash}`);
        logEvent('redeem', { protocol: 'PREDICT', count: predict.length, expectedU: sum, txHash: hash });
        markOrdersRedeemed(new Set(predict.map(p => String(p.market.id))), hash,
          new Map(predict.map(p => [String(p.market.id), p.expectedU])));
      } catch (e) {
        say(`赎回失败：PREDICT 协议 ${e.message}，回退 LEGACY 通道逐仓尝试…`);
        for (const p of predict) {
          try {
            const { hash } = await redeemLegacyPosition(p);
            redeemedU += p.expectedU;
            say(`赎回成功（LEGACY 回退）：市场 ${p.market.id} ${p.shares.toFixed(2)}份 预计 ${p.expectedU.toFixed(2)}U 交易 ${hash}`);
            logEvent('redeem', { marketId: p.market.id, protocol: 'LEGACY-fallback', shares: p.shares,
              expectedU: p.expectedU, txHash: hash });
            markOrdersRedeemed(new Set([String(p.market.id)]), hash,
              new Map([[String(p.market.id), p.expectedU]]));
          } catch (e2) { say(`赎回失败：市场 ${p.market.id} LEGACY 回退也失败：${e2.message}（稍后自动重试）`); }
        }
      }
    }
    const balAfter = await usdtBalance(signerAddress).catch(() => null);
    if (balAfter != null) { dash.balanceU = balAfter; dash.balanceAt = Date.now(); }
    if (redeemedU > 0)
      say(`赎回完成：预计领回 ${redeemedU.toFixed(2)}U${balBefore != null && balAfter != null
        ? `，USDT 余额 ${balBefore.toFixed(2)}U → ${balAfter.toFixed(2)}U（实际到账 ${(balAfter - balBefore).toFixed(2)}U）` : ''}`);
    return redeemedU;
  })();
  try { return await redeemInFlight; } finally { redeemInFlight = null; }
}

// ---------- tick ----------
let ticking = false;
async function tick() { if (ticking) return; ticking = true; try { await tickInner(); } finally { ticking = false; } }
const feedErr = { sig: null, lastReportedAt: 0, failingSince: null };
let orderChain = Promise.resolve();
const enqueueOrder = a => { const p = orderChain.then(() => maybeOrder(a), () => maybeOrder(a)); orderChain = p.catch(() => {}); return p; };
let lastSettleAt = 0, lastBalanceAt = 0;

async function tickInner() {
  const tickStartedAt = Date.now();
  dash.lastTickAt = tickStartedAt;
  const nowSec = Math.floor(Date.now() / 1000);
  const [spotR, k1] = await Promise.all([fetchSpot(), fetchKlines1m()]);
  const klinesStale = k1.ok && Date.now() - k1.at > 45000;
  if (!spotR.ok || !k1.ok || klinesStale) {
    const sig = `spot=${spotR.error || 'ok'} klines=${klinesStale ? 'stale>45s' : k1.error || 'ok'}`;
    if (feedErr.failingSince == null) feedErr.failingSince = Date.now();
    if (sig !== feedErr.sig || Date.now() - feedErr.lastReportedAt >= 60000) {
      say(`数据源异常 ${sig}（本轮跳过不下单，自动重试中）`);
      feedErr.sig = sig; feedErr.lastReportedAt = Date.now();
    }
    return;
  }
  if (feedErr.failingSince != null) {
    say(`数据源已恢复（异常持续 ${Math.round((Date.now() - feedErr.failingSince) / 1000)} 秒）`);
    feedErr.sig = null; feedErr.failingSince = null;
  }
  const spot = spotR.data, vol = volPercentile(k1.data);
  recordSpot(spot);
  const tw = twap60(spot, k1.data);
  const sigState = { at: Date.now(), spot, twap60: tw.value, twapSamples: tw.samples, volPercentile: vol.percentile, relVol: vol.relVol, windows: {} };
  dash.signals = sigState;

  const processWindow = async tf => {
    const sec = tf === '5m' ? 300 : 900;
    const windowStart = Math.floor(nowSec / sec) * sec;
    const remaining = windowStart + sec - nowSec, age = sec - remaining;
    const ev = await fetchWindowMarket(tf, windowStart);
    if (!ev.ok) {
      sigState.windows[tf] = { windowStart, age, remaining, error: ev.error || '市场抓取失败',
        rangeHigh: null, rangeLow: null, breakout: null, upAsk: null, downAsk: null, s7: null,
        s4Missing: [`市场数据无（${ev.error || '抓取失败'}）`] };
      return;
    }
    const market = ev.data;
    const s4Near = vol.percentile >= 65 && vol.relVol >= 1.2 && age >= 45 && remaining >= 45;
    const bookR = await fetchBook(market.marketId, (remaining <= 180 || s4Near) ? 0 : 5000);
    const book = bookR.ok ? bookR.data : null;
    const upBook = book?.up || null, downBook = book?.down || null;
    const signals = { spot, twap60: tw.value, volPercentile: vol.percentile, relVol: vol.relVol, remaining };

    const s7FavSide = upBook?.bestAsk != null && downBook?.bestAsk != null
      ? (upBook.bestAsk >= downBook.bestAsk ? 'Up' : 'Down') : null;
    const s7FavBook = s7FavSide === 'Up' ? upBook : s7FavSide === 'Down' ? downBook : null;
    const s7FavAsk = s7FavBook?.bestAsk ?? null;
    const s7Spread = s7FavBook?.bestBid != null ? s7FavBook.bestAsk - s7FavBook.bestBid : null;
    const winOpen = windowOpenPrice(k1.data, windowStart);
    const boundary = boundaryCheck({ twap: tw.value, open: winOpen, favSide: s7FavSide,
      spot, sigma: vol.sigma, remaining });
    const s7Missing = [
      remaining > C.s7.bucketSec ? `剩${remaining}s，未到${C.s7.bucketSec}s评估点`
        : remaining <= 30 ? `已过评估窗口(剩${remaining}s)` : null,
      vol.percentile == null ? 'σ分位无数据'
        : vol.percentile > C.s7.volPercentileMax ? `σ分位${vol.percentile.toFixed(0)}>${C.s7.volPercentileMax}` : null,
      s7FavAsk == null ? '盘口无数据'
        : s7FavAsk < C.s7.priceLow ? `热门价${s7FavAsk.toFixed(3)}<${C.s7.priceLow.toFixed(2)}不在带内`
        : s7FavAsk > C.s7.priceHigh ? `热门价${s7FavAsk.toFixed(3)}>${C.s7.priceHigh.toFixed(2)}不在带内` : null,
      s7FavAsk != null && s7Spread == null ? '价差无数据'
        : s7Spread != null && s7Spread > C.s7.maxSpread ? `价差${s7Spread.toFixed(3)}>${C.s7.maxSpread.toFixed(2)}` : null,
      orderedKeys.has(`S7:${tf}:${windowStart}`) ? '本窗口已下单' : null,
      boundary.ok ? null : boundary.reason,
    ].filter(Boolean);
    const s7State = { favSide: s7FavSide, favAsk: s7FavAsk, favBid: s7FavBook?.bestBid ?? null,
      spread: s7Spread, remaining, volPercentile: vol.percentile,
      boundaryDev: boundary.dev, boundaryThreshold: boundary.threshold, windowOpen: winOpen,
      inBand: s7FavAsk != null && s7FavAsk >= C.s7.priceLow && s7FavAsk <= C.s7.priceHigh,
      ready: s7Missing.length === 0, missing: s7Missing };

    const br = windowBreakout(k1.data, windowStart, spot);
    const inside = k1.data.filter(c => c.time >= windowStart && c.closed !== false);
    sigState.windows[tf] = { windowStart, age, remaining, marketId: market.marketId,
      protocol: market.protocol, feeRateBps: market.feeRateBps, tradingStatus: market.tradingStatus,
      rangeHigh: inside.length ? Math.max(...inside.map(c => c.high)) : null,
      rangeLow: inside.length ? Math.min(...inside.map(c => c.low)) : null,
      breakout: br ? br.side : null,
      upAsk: upBook?.bestAsk ?? null, downAsk: downBook?.bestAsk ?? null, s7: s7State,
      s4Missing: [
        S7_ONLY ? 'S4已关闭(--s7-only，只跑S7)' : null,
        vol.percentile >= C.s4.volPercentileMin ? null : `σ分位${vol.percentile?.toFixed(0)}<${C.s4.volPercentileMin}`,
        vol.relVol >= C.s4.relVolMin ? null : `相对量${vol.relVol?.toFixed(2)}<${C.s4.relVolMin}`,
        br ? null : '未突破区间',
        age >= C.s4.minWindowAgeSec ? null : `窗口太新(${age}s)`,
        remaining >= C.s4.minRemainingSec ? null : `剩${remaining}s太少`,
      ].filter(Boolean) };

    if (!S7_ONLY && vol.percentile >= C.s4.volPercentileMin && vol.relVol >= C.s4.relVolMin && br
        && age >= C.s4.minWindowAgeSec && remaining >= C.s4.minRemainingSec) {
      await enqueueOrder({ strategy: 'S4', tf, windowStart, side: br.side, market, tickStartedAt,
        bookSide: br.side === 'Up' ? upBook : downBook, priceCap: C.s4.priceCap,
        signals: { ...signals, breakout: br.side, rangeHigh: br.high, rangeLow: br.low } });
    }
    if (remaining <= C.s7.bucketSec && remaining > 30
        && vol.percentile != null && vol.percentile <= C.s7.volPercentileMax
        && upBook?.bestAsk != null && downBook?.bestAsk != null) {
      const favSide = upBook.bestAsk >= downBook.bestAsk ? 'Up' : 'Down';
      const favBook = favSide === 'Up' ? upBook : downBook;
      const spread = favBook.bestBid != null ? favBook.bestAsk - favBook.bestBid : null;
      if (favBook.bestAsk >= C.s7.priceLow && favBook.bestAsk <= C.s7.priceHigh
          && spread != null && spread <= C.s7.maxSpread && boundary.ok) {
        await enqueueOrder({ strategy: 'S7', tf, windowStart, side: favSide, market, tickStartedAt,
          bookSide: favBook, priceCap: C.s7.priceHigh,
          signals: { ...signals, favAsk: favBook.bestAsk, spread, windowOpen: winOpen,
            boundaryDev: boundary.dev, boundaryThreshold: boundary.threshold } });
      }
    }
  };
  await Promise.all([processWindow('5m'), processWindow('15m')]);
  dash.signals = sigState;
  if (Date.now() - lastSignalPrintAt >= 60000) {
    lastSignalPrintAt = Date.now();
    const w = tf => { const x = sigState.windows[tf]; return x
      ? `${tf} 区间[${x.rangeLow == null ? '—' : x.rangeLow.toFixed(0)},${x.rangeHigh == null ? '—' : x.rangeHigh.toFixed(0)}] ${x.breakout ? '突破' + x.breakout : '未突破'}${x.s4Missing.length ? ' 缺:' + x.s4Missing.join('/') : ' S4条件齐'} 市场${x.marketId ?? '—'} ${x.protocol ?? ''} 费${x.feeRateBps ?? '—'}bps Up卖一${x.upAsk?.toFixed(3) ?? '—'} Down卖一${x.downAsk?.toFixed(3) ?? '—'}`
      : `${tf} 无数据`; };
    const w7 = tf => { const x = sigState.windows[tf]?.s7; return x
      ? `S7 ${tf} ${x.favSide ? '热门' + x.favSide + ' ' + x.favAsk.toFixed(3) : '无盘口'} 价差${x.spread == null ? '—' : x.spread.toFixed(3)} 剩${x.remaining}s${x.ready ? ' 条件齐' : ' 缺:' + x.missing.join('/')}`
      : `S7 ${tf} 无数据`; };
    say(`信号 现价${spot.toFixed(0)} TWAP60 ${tw.value.toFixed(0)} σ分位${vol.percentile?.toFixed(0)} 相对量${vol.relVol?.toFixed(2)} | ${w('5m')} | ${w('15m')} | ${w7('5m')} | ${w7('15m')}`);
  }
  if (LIVE && signerAddress && Date.now() - lastBalanceAt >= 30000) {
    lastBalanceAt = Date.now();
    usdtBalance(signerAddress).then(b => { dash.balanceU = b; dash.balanceAt = Date.now(); }).catch(() => {});
  }
  if (Date.now() - lastSettleAt >= 15000) {
    lastSettleAt = Date.now();
    settle().catch(e => say('结算检查异常', e.message));
  }
}

// ---------- dashboard ----------
function summarize(orders) {
  // Only successfully filled real orders count: unfilled and dry-run excluded.
  const filled = orders.filter(o => o.status !== 'dry-run' &&
    (o.status === 'filled' || o.status === 'settled' || (o.filledShares || 0) > 0));
  const settled = filled.filter(o => o.settledAt && (o.pnl != null || o.outcome));
  const wins = settled.filter(o => o.pnl != null ? o.pnl > 0 : o.side === o.outcome).length;
  return { total: filled.length, settled: settled.length, wins,
    winRate: settled.length ? wins / settled.length : null,
    pnl: filled.reduce((s, o) => s + (o.pnl || 0), 0) };
}
function dashState() {
  return { mode: LIVE ? 'live' : 'dry-run', venue: 'predict.fun', startedAt: dash.startedAt,
    uptimeSec: Math.floor((Date.now() - dash.startedAt) / 1000), lastTickAt: dash.lastTickAt,
    balanceU: dash.balanceU, realizedPnl: state.realizedPnl, halted: state.halted, signals: dash.signals,
    summary: { all: summarize(state.orders),
      S4: summarize(state.orders.filter(o => o.strategy === 'S4')),
      S7: summarize(state.orders.filter(o => o.strategy === 'S7')) },
    orders: [...state.orders].sort((a, b) => (b.decidedAt || 0) - (a.decidedAt || 0)) };
}
const DASH_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Predict S4+S7 看板</title>
<style>body{background:#0f1115;color:#e8eaed;font-family:-apple-system,"PingFang SC",sans-serif;margin:0;padding:16px}
h1{font-size:20px}.cards{display:flex;flex-wrap:wrap;gap:10px;margin:12px 0}
.card{background:#1a1e26;border:1px solid #2a2f3a;border-radius:10px;padding:12px 16px;min-width:130px}
.card .k{color:#9aa3b2;font-size:12px}.card .v{font-size:20px;margin-top:4px}
.pos{color:#3ddc84}.neg{color:#ff6b6b}.live{color:#ff6b6b;font-weight:700}.dry{color:#ffd166;font-weight:700}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{padding:7px 8px;border-bottom:1px solid #242a35;text-align:right;white-space:nowrap}
th{color:#9aa3b2}td:first-child,th:first-child{text-align:left}
.wrap{overflow-x:auto;background:#151923;border:1px solid #242a35;border-radius:10px;padding:12px 16px;margin-bottom:14px;line-height:1.7}</style></head><body>
<h1>Predict.fun S4 + S7 看板 <span id="mode"></span></h1><div class="cards" id="cards"></div>
<div class="wrap" id="signals">信号加载中…</div>
<div class="wrap"><table><thead><tr><th>时间</th><th>策略</th><th>周期</th><th>方向</th><th>决策价</th><th>限价</th><th>份额</th><th>状态</th><th>结果</th><th>盈亏U</th></tr></thead><tbody id="rows"></tbody></table></div>
<script>
const fmt=(v,d=2)=>v==null?'—':Number(v).toFixed(d);const cls=v=>v==null?'':(v>=0?'pos':'neg');
const ST={unfilled:'未成交',filled:'已成交','dry-run':'模拟',settled:'已结算',submitted:'已提交',error:'失败',skipped:'跳过',OPEN:'挂单中',FILLED:'已成交',CANCELLED:'已撤单',EXPIRED:'已过期',INVALIDATED:'已失效'};
const st=v=>ST[v]||v||'—';
const tm=ts=>ts?new Date(ts).toLocaleString('zh-CN',{hour12:false}):'—';
async function load(){try{const d=await(await fetch('/api/state')).json();
document.getElementById('mode').innerHTML=d.mode==='live'?'<span class="live">● 实盘</span>':'<span class="dry">● 演练</span>';
const s=d.summary,card=(k,v,c='')=>'<div class="card"><div class="k">'+k+'</div><div class="v '+c+'">'+v+'</div></div>';
const sum=(n,x)=>card(n+' 单数/胜率',x.total+' / '+(x.winRate==null?'—':(x.winRate*100).toFixed(0)+'%'));
document.getElementById('cards').innerHTML=card('USDT 余额',d.balanceU==null?'—':fmt(d.balanceU)+'U')+
card('累计已实现盈亏',fmt(d.realizedPnl)+'U',cls(d.realizedPnl))+sum('全部',s.all)+sum('S4',s.S4)+sum('S7',s.S7)+
card('S4 盈亏',fmt(s.S4.pnl)+'U',cls(s.S4.pnl))+card('S7 盈亏',fmt(s.S7.pnl)+'U',cls(s.S7.pnl))+
card('最近评估',d.lastTickAt?tm(d.lastTickAt).slice(11):'—')+(d.halted?card('状态','已停机','neg'):'');
const sg=d.signals;document.getElementById('signals').innerHTML=sg?('<b>信号状态</b> 现价 '+fmt(sg.spot,0)+' · σ分位 '+fmt(sg.volPercentile,0)+' · 相对量 '+fmt(sg.relVol)+
['5m','15m'].map(tf=>{const x=sg.windows&&sg.windows[tf];if(!x)return '<br>'+tf+' 加载中…';
if(x.error)return '<br>'+tf+' 市场数据暂时无（'+x.error+'）· 剩'+x.remaining+'秒';
const y=x.s7;return '<br>'+tf+' 市场'+x.marketId+' '+x.protocol+' 费'+x.feeRateBps+'bps · 区间['+fmt(x.rangeLow,0)+', '+fmt(x.rangeHigh,0)+'] '+(x.breakout?'已突破'+x.breakout:'未突破')+' · Up卖一 '+fmt(x.upAsk,3)+' Down卖一 '+fmt(x.downAsk,3)+' · 剩'+x.remaining+'秒'+(x.s4Missing.length?' · S4还缺：'+x.s4Missing.join('、'):' · <span class="pos">S4条件齐</span>')+
(y?'<br>&nbsp;&nbsp;S7 '+tf+'：热门 '+(y.favSide||'—')+' 卖一 '+fmt(y.favAsk,3)+' · 价差 '+fmt(y.spread,3)+' · 剩'+y.remaining+'秒'+(y.ready?' · <span class="pos">S7条件齐</span>':' · S7还缺：'+y.missing.join('、')):'')}).join('')):'信号加载中…';
document.getElementById('rows').innerHTML=d.orders.map(o=>'<tr><td>'+tm(o.decidedAt)+'</td><td>'+o.strategy+'</td><td>'+o.tf+'</td><td>'+(o.side==='Up'?'涨':'跌')+'</td><td>'+fmt(o.decisionAsk,3)+'</td><td>'+fmt(o.limitPrice,3)+'</td><td>'+fmt(o.filledShares||o.shares,2)+'</td><td>'+(o.fokCancelled?'模拟取消':st(o.status)+(o.redeemedAt?'·已赎回':''))+'</td><td>'+(o.outcome==='Up'?'涨':o.outcome==='Down'?'跌':(o.outcome||'—'))+'</td><td class="'+cls(o.pnl)+'">'+(o.pnl==null?'—':fmt(o.pnl))+'</td></tr>').join('')||'<tr><td colspan="10">暂无订单</td></tr>';
}catch(e){document.getElementById('mode').textContent='（连接中断，程序可能已停）'}}
load();setInterval(load,10000);</script></body></html>`;
function startDashboard() {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/state') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(dashState()));
    } else if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(DASH_HTML);
    } else { res.writeHead(404); res.end('not found'); }
  });
  server.unref();
  return new Promise(resolve => {
    server.on('error', e => { say(`看板启动失败（不影响交易）：${e.message}`); resolve(server); });
    server.listen(C.dashboardPort, '127.0.0.1', () =>
      { say(`本地看板：http://127.0.0.1:${C.dashboardPort} （浏览器打开，只在本机）`); resolve(server); });
  });
}

// ---------- self-test of crypto primitives ----------
function selfTest() {
  const empty = keccak256(Buffer.alloc(0)).toString('hex');
  if (empty !== 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470')
    throw new Error('keccak256 自检失败');
  const addr = addressFromPriv(1n);
  if (addr !== '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf')
    throw new Error('secp256k1 地址自检失败');
}

async function main() {
  selfTest();
  if (CHECK_ORDERS) { await checkOrders(); return; }
  if (REDEEM_ONLY) {
    if (!API_KEY) throw new Error('.env 缺 PREDICT_API_KEY');
    loadPriv();
    say(`手动赎回模式 签名钱包 ${signerAddress}`);
    const b0 = await usdtBalance(signerAddress).catch(() => null);
    if (b0 != null) say(`赎回前 BSC USDT 余额 ${b0.toFixed(4)}U`);
    await ensureJwt();
    await redeemResolvedPositions('手动');
    const b1 = await usdtBalance(signerAddress).catch(() => null);
    if (b1 != null) say(`赎回后 BSC USDT 余额 ${b1.toFixed(4)}U`);
    return;
  }
  if (APPROVE) {
    if (!API_KEY) throw new Error('.env 缺 PREDICT_API_KEY');
    loadPriv();
    say(`签名钱包 ${signerAddress}，给全部 Exchange 无限授权 USDT（一次授权，之后不用再授权）`);
    await ensureAllAllowances(true);
    return;
  }
  say(`Predict.fun v${VERSION} ${S7_ONLY ? '只跑S7（S4已关闭）' : 'S4+S7'} ${LIVE ? '实盘' : 'dry-run（只模拟不下单）'}模式`);
  say(`资金上限 ${C.capitalCapU}U，每单 ${C.sharesPerOrder} 份，无亏损停机（按你的决定）`);
  if (!API_KEY) say('警告：.env 未填 PREDICT_API_KEY，Predict 市场/盘口拉不到，只能看 Binance 信号');
  await startDashboard();
  say(`累计已实现盈亏 ${state.realizedPnl.toFixed(2)}U${state.halted ? `，已停机：${state.halted}` : ''}`);
  if (LIVE) {
    const ans = await promptLine('确认真金白银下单？输入「确认实盘」四个字继续，其他任意输入退出: ');
    if (ans !== '确认实盘') { say('已退出，没有下单。'); return; }
    await initLive();
  }
  await tick();
  if (ONCE) { say('单轮评估完成。'); return; }
  say('开始循环：每 1 秒评估（快节奏，S7 剩 120 秒内触发），Ctrl+C 停止。关机/关终端即停。');
  setInterval(() => tick().catch(e => say('tick 异常', e.message)), 1000);
}
main().catch(e => { console.error('启动失败：', e.message); process.exit(1); });
