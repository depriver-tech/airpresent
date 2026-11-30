#!/usr/bin/env node
/*
 * AirPresent — local wireless whiteboard & presentation mirroring.
 * Zero dependencies: Node's built-in http/https/crypto only.
 *
 *   node server.js                 start (opens the Presenter View)
 *   node server.js --no-open       start without opening a browser
 *   node server.js --port 3000     choose the HTTP port (default 3000)
 *   node server.js --reset         start with an empty board
 *   node server.js --make-cert     create a local HTTPS certificate (for PowerPoint Web Viewer)
 *   node server.js --install       install as a background app + PowerPoint add-in (macOS)
 *   node server.js --uninstall     remove the background app and the add-in
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const { execFile, execFileSync, spawnSync } = require('child_process');
const { Mirror } = require('./mirror');

// ───────────────────────────── config ─────────────────────────────
const argv = process.argv.slice(2);
const hasFlag = (f) => argv.includes(f);
const optVal = (f, d) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

const PORT = Number(optVal('--port', process.env.PORT || 3000));
const HTTPS_PORT = Number(optVal('--https-port', process.env.HTTPS_PORT || 3443));
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'board.json');
const CERT_DIR = path.join(ROOT, 'certs');
const CERT_KEY = path.join(CERT_DIR, 'key.pem');
const CERT_PEM = path.join(CERT_DIR, 'cert.pem');
const MAX_PAGES = 300;
const MAX_UNDO = 300;
const TOOLS = new Set(['pen', 'hl', 'erase']);
const APP_FILES = ['server.js', 'mirror.js', 'ink.js', 'host.html', 'draw.html', 'package.json', 'README.md'];
const APP_HOME = path.join(os.homedir(), 'Library', 'Application Support', 'AirPresent');
const LAUNCH_LABEL = 'com.airpresent.server';
const LAUNCH_PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', LAUNCH_LABEL + '.plist');
const WEF_DIR = path.join(os.homedir(), 'Library', 'Containers', 'com.microsoft.Powerpoint', 'Data', 'Documents', 'wef');
const ADDIN_ID = 'e6c1b0a2-7f4d-4c8e-9b3a-2d5f8a1c7e90';
const IS_SERVICE = hasFlag('--service');

const C = { dim: '\x1b[2m', b: '\x1b[1m', g: '\x1b[32m', y: '\x1b[33m', c: '\x1b[36m', r: '\x1b[31m', x: '\x1b[0m' };
const log = (...a) => console.log(`${C.dim}${new Date().toLocaleTimeString()}${C.x}`, ...a);

// ───────────────────────────── network ─────────────────────────────
function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if ((a.family !== 'IPv4' && a.family !== 4) || a.internal) continue;
      if (/^(utun|awdl|llw|bridge|vmnet|vboxnet|docker|veth|gif|stf|anpi)/.test(name)) continue;
      if (a.address.startsWith('169.254.')) continue;
      let score = 0;
      if (/^en\d+$/.test(name)) score += 10;
      if (name === 'en0') score += 5;
      if (a.address.startsWith('192.168.')) score += 3;
      else if (a.address.startsWith('10.') || /^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) score += 2;
      out.push({ iface: name, address: a.address, score });
    }
  }
  return out.sort((a, b) => b.score - a.score).map(({ iface, address }) => ({ iface, address }));
}
const drawUrl = (ip) => `http://${ip}:${PORT}/draw`;

// ───────────────────────────── QR code (byte mode, ECC level M, v1–10) ─────────────────────────────
const QR = (() => {
  const ECC = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
  const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
  const mul = (x, y) => { let z = 0; for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11d); z ^= ((y >>> i) & 1) * x; } return z; };
  const divisor = (d) => {
    const r = new Array(d).fill(0); r[d - 1] = 1; let root = 1;
    for (let i = 0; i < d; i++) { for (let j = 0; j < d; j++) { r[j] = mul(r[j], root); if (j + 1 < d) r[j] ^= r[j + 1]; } root = mul(root, 2); }
    return r;
  };
  const remainder = (data, div) => {
    const res = new Array(div.length).fill(0);
    for (const b of data) { const f = b ^ res.shift(); res.push(0); for (let i = 0; i < div.length; i++) res[i] ^= mul(div[i], f); }
    return res;
  };
  const rawModules = (v) => { let r = (16 * v + 128) * v + 64; if (v >= 2) { const n = Math.floor(v / 7) + 2; r -= (25 * n - 10) * n - 55; if (v >= 7) r -= 36; } return r; };
  const alignPos = (v) => {
    if (v === 1) return [];
    const n = Math.floor(v / 7) + 2, step = Math.ceil((v * 4 + 4) / (n * 2 - 2)) * 2, res = [6];
    for (let pos = v * 4 + 10; res.length < n; pos -= step) res.splice(1, 0, pos);
    return res;
  };
  const MASKS = [
    (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ];

  function encode(text) {
    const bytes = [...Buffer.from(String(text), 'utf8')];
    let ver = 1, cap = 0;
    for (; ver <= 10; ver++) {
      cap = (Math.floor(rawModules(ver) / 8) - ECC[ver] * BLOCKS[ver]) * 8;
      if (4 + (ver <= 9 ? 8 : 16) + bytes.length * 8 <= cap) break;
    }
    if (ver > 10) throw new Error('QR text too long');
    const bits = [];
    const put = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
    put(4, 4); put(bytes.length, ver <= 9 ? 8 : 16); bytes.forEach((b) => put(b, 8));
    put(0, Math.min(4, cap - bits.length)); put(0, (8 - (bits.length % 8)) % 8);
    for (let pad = 0xec; bits.length < cap; pad ^= 0xec ^ 0x11) put(pad, 8);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) { let b = 0; for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j]; data.push(b); }

    const nb = BLOCKS[ver], ecl = ECC[ver], raw = Math.floor(rawModules(ver) / 8);
    const nShort = nb - (raw % nb), shortLen = Math.floor(raw / nb), div = divisor(ecl), blocks = [];
    for (let i = 0, k = 0; i < nb; i++) {
      const len = shortLen - ecl + (i < nShort ? 0 : 1), dat = data.slice(k, k + len); k += len;
      blocks.push({ dat, ecc: remainder(dat, div) });
    }
    const cw = [];
    for (let i = 0; i <= shortLen - ecl; i++) for (const b of blocks) if (i < b.dat.length) cw.push(b.dat[i]);
    for (let i = 0; i < ecl; i++) for (const b of blocks) cw.push(b.ecc[i]);

    const size = ver * 4 + 17;
    const M = Array.from({ length: size }, () => new Array(size).fill(false));
    const F = Array.from({ length: size }, () => new Array(size).fill(false));
    const set = (x, y, d) => { M[y][x] = d; F[y][x] = true; };
    for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
    const finder = (cx, cy) => {
      for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx, y = cy + dy; if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const d = Math.max(Math.abs(dx), Math.abs(dy)); set(x, y, d !== 2 && d !== 4);
      }
    };
    finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
    const al = alignPos(ver), na = al.length;
    for (let i = 0; i < na; i++) for (let j = 0; j < na; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === na - 1) || (i === na - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(al[i] + dx, al[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
    const drawFormat = (mask) => {
      const d = mask; let r = d; // ECC level M = 0b00
      for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >>> 9) * 0x537);
      const fb = ((d << 10) | r) ^ 0x5412, b = (i) => ((fb >>> i) & 1) === 1;
      for (let i = 0; i <= 5; i++) set(8, i, b(i));
      set(8, 7, b(6)); set(8, 8, b(7)); set(7, 8, b(8));
      for (let i = 9; i < 15; i++) set(14 - i, 8, b(i));
      for (let i = 0; i < 8; i++) set(size - 1 - i, 8, b(i));
      for (let i = 8; i < 15; i++) set(8, size - 15 + i, b(i));
      set(8, size - 8, true);
    };
    drawFormat(0);
    if (ver >= 7) {
      let r = ver; for (let i = 0; i < 12; i++) r = (r << 1) ^ ((r >>> 11) * 0x1f25);
      const vb = (ver << 12) | r;
      for (let i = 0; i < 18; i++) { const bt = ((vb >>> i) & 1) === 1, a = size - 11 + (i % 3), c = Math.floor(i / 3); set(a, c, bt); set(c, a, bt); }
    }
    let bi = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert++) for (let j = 0; j < 2; j++) {
        const x = right - j, up = ((right + 1) & 2) === 0, y = up ? size - 1 - vert : vert;
        if (!F[y][x] && bi < cw.length * 8) { M[y][x] = ((cw[bi >>> 3] >>> (7 - (bi & 7))) & 1) === 1; bi++; }
      }
    }
    const applyMask = (k) => { for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!F[y][x] && MASKS[k](x, y)) M[y][x] = !M[y][x]; };
    const penalty = () => {
      let p = 0, dark = 0;
      const lines = [];
      for (let y = 0; y < size; y++) { let row = '', col = ''; for (let x = 0; x < size; x++) { row += M[y][x] ? 1 : 0; col += M[x][y] ? 1 : 0; if (M[y][x]) dark++; } lines.push(row, col); }
      for (const l of lines) {
        for (const m of l.match(/0{5,}|1{5,}/g) || []) p += m.length - 2;
        for (let i = 0; (i = l.indexOf('1011101', i)) !== -1; i++) {
          if (l.slice(Math.max(0, i - 4), i) === '0000' || l.slice(i + 7, i + 11) === '0000') p += 40;
        }
      }
      for (let y = 0; y < size - 1; y++) for (let x = 0; x < size - 1; x++) {
        const c = M[y][x]; if (c === M[y][x + 1] && c === M[y + 1][x] && c === M[y + 1][x + 1]) p += 3;
      }
      return p + Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10;
    };
    let best = 0, bestP = Infinity;
    for (let k = 0; k < 8; k++) { applyMask(k); drawFormat(k); const p = penalty(); if (p < bestP) { bestP = p; best = k; } applyMask(k); }
    applyMask(best); drawFormat(best);
    return M;
  }

  function svg(text) {
    const M = encode(text), q = 4, n = M.length + q * 2; let d = '';
    M.forEach((row, y) => row.forEach((on, x) => { if (on) d += `M${x + q} ${y + q}h1v1h-1z`; }));
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges"><rect width="${n}" height="${n}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
  }

  function terminal(text) {
    const M = encode(text), q = 2, n = M.length, get = (x, y) => x >= 0 && y >= 0 && x < n && y < n && M[y][x];
    const lines = [];
    for (let y = -q; y < n + q; y += 2) {
      let s = '  ', prev = '';
      for (let x = -q; x < n + q; x++) {
        const code = `\x1b[${get(x, y) ? 30 : 97};${get(x, y + 1) ? 40 : 107}m`;
        s += (code === prev ? '' : code) + '▀'; prev = code;
      }
      lines.push(s + '\x1b[0m');
    }
    return lines.join('\n');
  }
  return { encode, svg, terminal };
})();

// ───────────────────────────── board state ─────────────────────────────
let board = { pages: [{ strokes: [] }], current: 0 };
let undoStack = [], redoStack = [];
const strokeIdx = new Map(); // id -> { s, page }

function reindex() {
  strokeIdx.clear();
  board.pages.forEach((p, i) => p.strokes.forEach((s) => strokeIdx.set(s.id, { s, page: i })));
}
function ensurePage(i) {
  while (board.pages.length <= i && board.pages.length < MAX_PAGES) board.pages.push({ strokes: [] });
  return board.pages[i];
}
function loadBoard() {
  if (hasFlag('--reset')) return;
  try {
    const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (Array.isArray(d.pages) && d.pages.length) {
      board = { pages: d.pages.map((p) => ({ strokes: (p.strokes || []).map((s) => ({ ...s, done: true })) })), current: Math.min(d.current | 0, d.pages.length - 1) };
    }
  } catch { /* first run */ }
  reindex();
}
let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 800);
}
function saveNow() {
  clearTimeout(saveTimer);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(board));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) { log(`${C.r}Could not save board:${C.x}`, e.message); }
}

function pushOp(op) {
  undoStack.push(op);
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  redoStack = [];
}
function removeFromPage(page, id) {
  const pg = board.pages[page]; if (!pg) return -1;
  const i = pg.strokes.findIndex((s) => s.id === id);
  if (i >= 0) pg.strokes.splice(i, 1);
  return i;
}
function applyOp(op, dir) { // dir: 'undo' | 'redo'
  const pg = ensurePage(op.page);
  if (op.type === 'add') {
    if (dir === 'undo') op.i = removeFromPage(op.page, op.s.id);
    else { pg.strokes.splice(op.i >= 0 ? Math.min(op.i, pg.strokes.length) : pg.strokes.length, 0, op.s); strokeIdx.set(op.s.id, { s: op.s, page: op.page }); }
  } else if (op.type === 'erase') {
    if (dir === 'undo') for (let k = op.items.length - 1; k >= 0; k--) { const it = op.items[k]; pg.strokes.splice(Math.min(it.i, pg.strokes.length), 0, it.s); strokeIdx.set(it.s.id, { s: it.s, page: op.page }); }
    else for (const it of op.items) removeFromPage(op.page, it.s.id);
  } else if (op.type === 'clear') {
    if (dir === 'undo') { pg.strokes = op.strokes.concat(pg.strokes); op.strokes.forEach((s) => strokeIdx.set(s.id, { s, page: op.page })); }
    else { op.strokes = pg.strokes.filter((s) => s.done); pg.strokes = pg.strokes.filter((s) => !s.done); }
  }
}
function history(dir) {
  const from = dir === 'undo' ? undoStack : redoStack, to = dir === 'undo' ? redoStack : undoStack;
  const op = from.pop(); if (!op) return;
  applyOp(op, dir); to.push(op);
  if (op.page !== board.current) { board.current = op.page; broadcast({ t: 'nav', page: op.page, count: board.pages.length }); }
  broadcast({ t: 'page', page: op.page, strokes: board.pages[op.page].strokes });
  broadcastHistory(); scheduleSave();
}
const historyMsg = () => ({ t: 'history', undo: undoStack.length > 0, redo: redoStack.length > 0 });
const broadcastHistory = () => broadcast(historyMsg());

// ───────────────────────────── input sanitising ─────────────────────────────
const numArr = (a, max = 6000) => (Array.isArray(a) ? a.slice(0, max).map((n) => (Number.isFinite(+n) ? Math.round(+n * 100) / 100 : 0)) : []);
const cleanColor = (c) => (typeof c === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(c) ? c : '#1d1d1f');
const cleanId = (id) => String(id || '').slice(0, 48);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ───────────────────────────── realtime protocol ─────────────────────────────
const clients = new Set();
const seqByKey = new Map(); // client key -> last processed sequence number (exactly-once delivery across reconnects)

function broadcast(msg, except) {
  const data = Buffer.from(JSON.stringify(msg));
  for (const c of clients) if (c !== except && c.ready) c.sendRaw(data);
}
// ───────────────────────────── tablet screen mirroring ─────────────────────────────
const START_CODE = Buffer.from([0, 0, 0, 1]);
const mirror = new Mirror({
  onStatus: (st) => { broadcast(st); },
  onFrame: (key, nals) => {
    const parts = [Buffer.from([key ? 1 : 0])];
    for (const n of nals) parts.push(START_CODE, n);
    const pkt = Buffer.concat(parts);
    for (const c of clients) if (c.ready && c.mirror) c.sendBinary(pkt);
  },
  log: (msg) => log(`${C.c}▣${C.x} ${msg}`),
});
mirror.wantedFn = () => { for (const c of clients) if (c.ready && c.mirror) return true; return false; };

function peers() {
  let hosts = 0, tablets = 0;
  for (const c of clients) if (c.ready) c.role === 'host' ? hosts++ : tablets++;
  return { t: 'peers', hosts, tablets };
}

function handle(c, m) {
  if (!m || typeof m.t !== 'string') return;
  if (m.s) { // sequenced (reliable) message
    const last = seqByKey.get(c.key) || 0;
    if (m.s <= last) return;
    seqByKey.set(c.key, m.s);
  }
  switch (m.t) {
    case 'begin': {
      const id = cleanId(m.id), page = clamp(m.page | 0, 0, MAX_PAGES - 1);
      if (!id || strokeIdx.has(id) || !ensurePage(page)) return;
      const s = { id, tool: TOOLS.has(m.tool) ? m.tool : 'pen', color: cleanColor(m.color), size: clamp(+m.size || 4, 0.5, 200), pts: numArr(m.pts), done: false };
      board.pages[page].strokes.push(s);
      strokeIdx.set(id, { s, page });
      c.open.add(id);
      broadcast({ t: 'begin', id, page, tool: s.tool, color: s.color, size: s.size, pts: s.pts }, c);
      break;
    }
    case 'pts': {
      const e = strokeIdx.get(cleanId(m.id)); if (!e) return;
      const pts = numArr(m.pts);
      if (e.s.pts.length + pts.length > 120000) return;
      for (const v of pts) e.s.pts.push(v);
      broadcast({ t: 'pts', id: e.s.id, pts }, c);
      break;
    }
    case 'end': endStroke(c, cleanId(m.id)); break;
    case 'cancel': {
      const e = strokeIdx.get(cleanId(m.id)); if (!e) return;
      removeFromPage(e.page, e.s.id); strokeIdx.delete(e.s.id); c.open.delete(e.s.id);
      broadcast({ t: 'cancel', page: e.page, id: e.s.id }, c);
      break;
    }
    case 'erase': {
      const page = m.page | 0, pg = board.pages[page]; if (!pg || !Array.isArray(m.ids)) return;
      const items = [];
      for (const raw of m.ids.slice(0, 2000)) {
        const id = cleanId(raw), i = pg.strokes.findIndex((s) => s.id === id);
        if (i >= 0) { items.push({ i, s: pg.strokes[i] }); pg.strokes.splice(i, 1); }
      }
      if (!items.length) return;
      const top = undoStack[undoStack.length - 1];
      if (m.gid && top && top.type === 'erase' && top.gid === m.gid && top.page === page) { top.items.push(...items); redoStack = []; }
      else pushOp({ type: 'erase', page, gid: m.gid || null, items });
      broadcast({ t: 'erase', page, ids: items.map((it) => it.s.id) }, c);
      broadcastHistory(); scheduleSave();
      break;
    }
    case 'clear': {
      const page = m.page | 0, pg = board.pages[page]; if (!pg) return;
      const done = pg.strokes.filter((s) => s.done);
      if (done.length) { pushOp({ type: 'clear', page, strokes: done }); pg.strokes = pg.strokes.filter((s) => !s.done); }
      broadcast({ t: 'page', page, strokes: pg.strokes });
      broadcastHistory(); scheduleSave();
      break;
    }
    case 'undo': history('undo'); break;
    case 'redo': history('redo'); break;
    case 'goto': {
      const page = clamp(m.page | 0, 0, Math.min(board.pages.length, MAX_PAGES - 1));
      ensurePage(page); board.current = page;
      broadcast({ t: 'nav', page, count: board.pages.length });
      scheduleSave();
      break;
    }
    case 'reset': {
      board = { pages: [{ strokes: [] }], current: 0 }; undoStack = []; redoStack = []; reindex();
      for (const cl of clients) cl.open.clear();
      broadcast({ t: 'init', state: board, history: historyMsg() });
      scheduleSave(); log(`${C.y}Board reset${C.x}`);
      break;
    }
    case 'laser': broadcast({ t: 'laser', pts: numArr(m.pts, 400) }, c); break;
    case 'laser-end': broadcast({ t: 'laser-end' }, c); break;
    case 'hover': broadcast({ t: 'hover', x: m.x == null ? null : +m.x, y: +m.y }, c); break;
    case 'ping': c.send({ t: 'pong', ack: seqByKey.get(c.key) || 0 }); break;
    case 'mirror-sub': { const on = !!m.on; if (on !== c.mirror) { c.mirror = on; mirror.refresh(); } break; }
    case 'mirror-key': mirror.restart(); break;
  }
}

function endStroke(c, id) {
  const e = strokeIdx.get(id); if (!e || e.s.done) return;
  e.s.done = true; c.open.delete(id);
  pushOp({ type: 'add', page: e.page, s: e.s, i: -1 });
  broadcast({ t: 'end', id }, c);
  broadcastHistory(); scheduleSave();
}

// ───────────────────────────── minimal RFC 6455 WebSocket ─────────────────────────────
class WSClient {
  constructor(socket, role) {
    this.socket = socket; this.role = role; this.key = crypto.randomUUID();
    this.buf = Buffer.alloc(0); this.frags = []; this.alive = true; this.ready = false; this.closed = false;
    this.open = new Set(); // strokes this client is currently drawing
    this.mirror = false;   // presenter view wants the tablet screen stream
    socket.on('data', (d) => this.feed(d));
    socket.on('close', () => this.onClose());
    socket.on('error', () => socket.destroy());
  }
  feed(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (!this.closed && this.parse());
  }
  parse() {
    const b = this.buf; if (b.length < 2) return false;
    const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f, off = 2;
    if (len === 126) { if (b.length < 4) return false; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return false; if (b.readUInt32BE(2)) { this.socket.destroy(); return false; } len = b.readUInt32BE(6); off = 10; }
    if (len > 32 * 1024 * 1024) { this.socket.destroy(); return false; }
    let mask = null;
    if (masked) { if (b.length < off + 4) return false; mask = b.subarray(off, off + 4); off += 4; }
    if (b.length < off + len) return false;
    const payload = Buffer.from(b.subarray(off, off + len));
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    this.buf = b.subarray(off + len);
    this.alive = true;
    if (op === 0x8) { this.frame(0x8, Buffer.alloc(0)); this.socket.end(); this.closed = true; return false; }
    if (op === 0x9) { this.frame(0xa, payload); return true; }
    if (op === 0xa) return true;
    if (op === 0x1 || op === 0x2) this.frags = [payload];
    else if (op === 0x0) this.frags.push(payload);
    if (fin && this.frags.length) { const msg = Buffer.concat(this.frags).toString('utf8'); this.frags = []; this.onMessage(msg); }
    return true;
  }
  frame(op, data) {
    if (this.socket.destroyed) return;
    const len = data.length; let h;
    if (len < 126) { h = Buffer.alloc(2); h[1] = len; }
    else if (len < 65536) { h = Buffer.alloc(4); h[1] = 126; h.writeUInt16BE(len, 2); }
    else { h = Buffer.alloc(10); h[1] = 127; h.writeUInt32BE(0, 2); h.writeUInt32BE(len, 6); }
    h[0] = 0x80 | op;
    this.socket.write(Buffer.concat([h, data]));
  }
  sendRaw(buf) { this.frame(0x1, buf); }
  sendBinary(buf) { if (this.socket.writableLength < 8 * 1024 * 1024) this.frame(0x2, buf); }
  send(obj) { this.frame(0x1, Buffer.from(JSON.stringify(obj))); }
  onMessage(text) {
    let m; try { m = JSON.parse(text); } catch { return; }
    if (m.t === 'hello') {
      if (typeof m.key === 'string' && m.key) this.key = m.key.slice(0, 64);
      if (m.role === 'host' || m.role === 'draw') this.role = m.role;
      if (Array.isArray(m.ops)) for (const op of m.ops) handle(this, op); // replay anything sent while offline
      this.ready = true;
      this.send({ t: 'init', state: board, history: historyMsg() });
      this.send(mirror.status());
      broadcast(peers());
      log(`${C.g}●${C.x} ${this.role === 'host' ? 'Presenter view' : 'Tablet'} connected ${C.dim}(${this.socket.remoteAddress?.replace('::ffff:', '')})${C.x}`);
      return;
    }
    if (this.ready) handle(this, m);
  }
  onClose() {
    if (this.closed && !clients.has(this)) return;
    this.closed = true; clients.delete(this);
    for (const id of [...this.open]) endStroke(this, id); // commit strokes that were mid-flight
    if (this.mirror) { this.mirror = false; mirror.refresh(); }
    if (this.ready) {
      broadcast(peers());
      log(`${C.y}○${C.x} ${this.role === 'host' ? 'Presenter view' : 'Tablet'} disconnected`);
    }
  }
}

function onUpgrade(req, socket) {
  const url = new URL(req.url, 'http://x');
  const key = req.headers['sec-websocket-key'];
  if (url.pathname !== '/ws' || !key || String(req.headers.upgrade).toLowerCase() !== 'websocket') { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true); // no Nagle buffering: every stroke packet leaves immediately
  socket.setKeepAlive(true, 5000);
  const c = new WSClient(socket, url.searchParams.get('role') === 'host' ? 'host' : 'draw');
  clients.add(c);
}
setInterval(() => { // drop dead sockets (e.g. Wi-Fi vanished without a FIN)
  for (const c of clients) {
    if (!c.alive) { c.socket.destroy(); continue; }
    c.alive = false; c.frame(0x9, Buffer.alloc(0));
  }
}, 15000).unref();

// ───────────────────────────── HTTP ─────────────────────────────
const FILES = {
  '/host': ['host.html', 'text/html; charset=utf-8'],
  '/draw': ['draw.html', 'text/html; charset=utf-8'],
  '/ink.js': ['ink.js', 'text/javascript; charset=utf-8'],
};
const OFFICE_JS = '<script src="https://appsforoffice.microsoft.com/lib/1/hosted/office.js"></script>';
const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5b8cff"/><stop offset="1" stop-color="#8a5bff"/></linearGradient></defs><rect width="64" height="64" rx="15" fill="url(#g)"/><path d="M16 44c6-2 9-14 14-20s10-2 7 6-6 12 2 10 10-10 12-12" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);

function onRequest(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const send = (code, type, body, extra = {}) => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
    res.end(body);
  };
  if (p === '/') return send(302, 'text/plain', '', { Location: isLocal(req) ? '/host' : '/draw' });
  if (FILES[p]) {
    fs.readFile(path.join(ROOT, FILES[p][0]), (err, buf) => (err ? send(500, 'text/plain', 'Missing ' + FILES[p][0]) : send(200, FILES[p][1], buf)));
    return;
  }
  if (p === '/api/info') {
    const addresses = lanAddresses().map((a) => ({ ...a, url: drawUrl(a.address) }));
    return send(200, 'application/json', JSON.stringify({ name: 'AirPresent', port: PORT, httpsPort: httpsServer ? HTTPS_PORT : null, addresses }));
  }
  if (p === '/qr.svg') {
    const text = (url.searchParams.get('u') || '').slice(0, 200);
    try { return send(200, 'image/svg+xml', QR.svg(text || 'AirPresent')); } catch (e) { return send(400, 'text/plain', e.message); }
  }
  if (p === '/addin') { // PowerPoint add-in: the presenter view + Office.js
    fs.readFile(path.join(ROOT, 'host.html'), 'utf8', (err, html) => (err ? send(500, 'text/plain', 'Missing host.html')
      : send(200, 'text/html; charset=utf-8', html.replace('<!--OFFICE-->', OFFICE_JS))));
    return;
  }
  const icon = /^\/icon-(16|32|64|80|128)\.png$/.exec(p);
  if (icon) return send(200, 'image/png', iconPng(+icon[1]), { 'Cache-Control': 'max-age=86400' });
  if (p === '/manifest.xml') return send(200, 'application/xml', manifestXml(), { 'Content-Disposition': 'attachment; filename="airpresent-manifest.xml"' });
  if (p.startsWith('/api/mirror/')) return mirrorApi(req, res, p, send);
  if (p === '/icon.svg' || p === '/favicon.ico') return send(200, 'image/svg+xml', ICON, { 'Cache-Control': 'max-age=86400' });
  send(404, 'text/plain', 'Not found');
}

// ───────────────────────────── add-in assets ─────────────────────────────
const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(buf) { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]), crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
const iconCache = new Map();
function iconPng(size) { // rasterises the AirPresent logo (gradient tile + white ink stroke), 4× supersampled
  if (iconCache.has(size)) return iconCache.get(size);
  const line = [[16, 44], [22, 40.5], [26, 32], [30, 25], [35, 20.5], [39.5, 22], [38, 30], [33.5, 38], [36, 41.5], [41.5, 38], [46, 33.5], [49, 32]];
  const seg = (px, py, [ax, ay], [bx, by]) => { const dx = bx - ax, dy = by - ay; let t = ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy); t = Math.max(0, Math.min(1, t)); return Math.hypot(ax + t * dx - px, ay + t * dy - py); };
  const raw = Buffer.alloc((size * 4 + 1) * size), S = 4;
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
        const u = ((x + (sx + 0.5) / S) / size) * 64, v = ((y + (sy + 0.5) / S) / size) * 64;
        const R = 15, qx = Math.max(R - u, 0, u - (64 - R)), qy = Math.max(R - v, 0, v - (64 - R));
        if (qx * qx + qy * qy > R * R) continue;
        let d = Infinity; for (let i = 1; i < line.length; i++) d = Math.min(d, seg(u, v, line[i - 1], line[i]));
        if (d <= 2.6) { r += 255; g += 255; b += 255; }
        else { const t = (u + v) / 128; r += 91 + (138 - 91) * t; g += 140 + (91 - 140) * t; b += 255; }
        a += 255;
      }
      const o = y * (size * 4 + 1) + 1 + x * 4, n = S * S;
      raw[o] = r / n; raw[o + 1] = g / n; raw[o + 2] = b / n; raw[o + 3] = a / n;
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
  iconCache.set(size, png);
  return png;
}

function manifestXml() {
  const base = `https://localhost:${HTTPS_PORT}`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<OfficeApp xmlns="http://schemas.microsoft.com/office/appforoffice/1.1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="ContentApp">
  <Id>${ADDIN_ID}</Id>
  <Version>1.0.0.0</Version>
  <ProviderName>AirPresent</ProviderName>
  <DefaultLocale>en-US</DefaultLocale>
  <DisplayName DefaultValue="AirPresent" />
  <Description DefaultValue="Live tablet ink and tablet screen mirroring on your slide. Write with an S Pen and it appears in the slideshow in real time." />
  <IconUrl DefaultValue="${base}/icon-32.png" />
  <HighResolutionIconUrl DefaultValue="${base}/icon-80.png" />
  <SupportUrl DefaultValue="https://github.com/depriver-tech/airpresent" />
  <AppDomains>
    <AppDomain>${base}</AppDomain>
  </AppDomains>
  <Hosts>
    <Host Name="Presentation" />
  </Hosts>
  <DefaultSettings>
    <SourceLocation DefaultValue="${base}/addin" />
    <RequestedWidth>960</RequestedWidth>
    <RequestedHeight>540</RequestedHeight>
  </DefaultSettings>
  <Permissions>Restricted</Permissions>
  <AllowSnapshot>true</AllowSnapshot>
</OfficeApp>
`;
}

// Pair / connect a tablet for screen mirroring. Local requests only: these run adb on this Mac.
function mirrorApi(req, res, p, send) {
  if (!isLocal(req)) return send(403, 'application/json', JSON.stringify({ ok: false, message: 'Only available on this Mac' }));
  if (p === '/api/mirror/status') return send(200, 'application/json', JSON.stringify(mirror.status()));
  if (req.method !== 'POST') return send(405, 'text/plain', 'POST only');
  let body = '';
  req.on('data', (d) => { body += d; if (body.length > 2000) req.destroy(); });
  req.on('end', async () => {
    let q = {}; try { q = JSON.parse(body || '{}'); } catch { /* empty */ }
    const host = String(q.host || '').trim(), code = String(q.code || '').trim();
    if (!/^[\w.-]+:\d{2,5}$/.test(host)) return send(400, 'application/json', JSON.stringify({ ok: false, message: 'Enter IP address and port, e.g. 192.168.43.1:37099' }));
    let r;
    if (p === '/api/mirror/pair') {
      if (!/^\d{6}$/.test(code)) return send(400, 'application/json', JSON.stringify({ ok: false, message: 'The pairing code has 6 digits' }));
      r = await mirror.pair(host, code);
    } else if (p === '/api/mirror/connect') r = await mirror.connect(host);
    else return send(404, 'text/plain', 'Not found');
    send(200, 'application/json', JSON.stringify(r));
  });
}

// ───────────────────────────── HTTPS certificate helper ─────────────────────────────
function makeCert() {
  fs.mkdirSync(CERT_DIR, { recursive: true });
  const san = ['DNS:localhost', 'IP:127.0.0.1', ...lanAddresses().map((a) => 'IP:' + a.address)].join(',');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '825',
    '-keyout', CERT_KEY, '-out', CERT_PEM, '-subj', '/CN=AirPresent Local',
    '-addext', `subjectAltName=${san}`, '-addext', 'extendedKeyUsage=serverAuth', '-addext', 'basicConstraints=critical,CA:FALSE'], { stdio: 'ignore' });
  console.log(`\n${C.g}✔ Certificate created${C.x} in ${CERT_DIR}\n`);
  console.log(`Trust it once so PowerPoint accepts ${C.c}https://localhost:${HTTPS_PORT}${C.x} (macOS asks for your password):\n`);
  console.log(`  security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db "${CERT_PEM}"\n`);
  console.log(`Then restart:  ${C.b}node server.js${C.x}\n`);
}
if (hasFlag('--make-cert')) { makeCert(); process.exit(0); }

// ───────────────────────────── macOS installer ─────────────────────────────
const xmlEsc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function launchctl(...a) { return spawnSync('launchctl', a, { encoding: 'utf8' }); }
function install() {
  if (process.platform !== 'darwin') { console.error('The installer is for macOS.'); process.exit(1); }
  const step = (t) => console.log(`  ${C.g}✔${C.x} ${t}`);
  console.log(`\n  ${C.b}Installing AirPresent${C.x}\n`);

  // 1. app files → ~/Library/Application Support/AirPresent (a location background apps may read)
  fs.mkdirSync(APP_HOME, { recursive: true });
  for (const f of APP_FILES) if (path.resolve(ROOT, f) !== path.resolve(APP_HOME, f)) fs.copyFileSync(path.join(ROOT, f), path.join(APP_HOME, f));
  step(`App installed in ${APP_HOME}`);

  // 2. local HTTPS certificate (PowerPoint only loads https add-ins)
  const key = path.join(APP_HOME, 'certs', 'key.pem'), pem = path.join(APP_HOME, 'certs', 'cert.pem');
  if (!fs.existsSync(pem)) {
    fs.mkdirSync(path.dirname(pem), { recursive: true });
    const san = ['DNS:localhost', 'IP:127.0.0.1'].join(',');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '825', '-keyout', key, '-out', pem,
      '-subj', '/CN=AirPresent Local', '-addext', `subjectAltName=${san}`, '-addext', 'extendedKeyUsage=serverAuth', '-addext', 'basicConstraints=critical,CA:FALSE'], { stdio: 'ignore' });
    step('HTTPS certificate created');
  }
  const verify = spawnSync('security', ['verify-cert', '-c', pem, '-p', 'ssl', '-s', 'localhost'], { encoding: 'utf8' });
  if (verify.status === 0) step('Certificate already trusted');
  else {
    console.log(`  ${C.y}…${C.x} Trusting the certificate — macOS will ask for your password`);
    const t = spawnSync('security', ['add-trusted-cert', '-r', 'trustRoot', '-p', 'ssl', '-k', path.join(os.homedir(), 'Library/Keychains/login.keychain-db'), pem], { stdio: 'inherit' });
    if (t.status === 0) step('Certificate trusted');
    else console.log(`  ${C.r}✖${C.x} Not trusted yet. Run later:\n    security add-trusted-cert -r trustRoot -p ssl -k ~/Library/Keychains/login.keychain-db "${pem}"`);
  }

  // 3. PowerPoint add-in (sideloaded manifest)
  const manifestFile = path.join(APP_HOME, 'airpresent.xml');
  fs.writeFileSync(manifestFile, manifestXml());
  if (sideload(manifestFile)) step('PowerPoint add-in registered');
  else {
    console.log(`  ${C.y}!${C.x} macOS protects PowerPoint's folder. Two Finder windows are opening:`);
    console.log(`    drag ${C.b}airpresent.xml${C.x} into PowerPoint's ${C.b}wef${C.x} folder (create a folder named "wef" if it's missing).`);
    execFile('open', ['-R', manifestFile], () => {});
    execFile('open', [fs.existsSync(WEF_DIR) ? WEF_DIR : path.dirname(WEF_DIR)], () => {});
  }

  // 4. background service: starts at login, restarts if it ever stops
  const adb = require('./mirror').findAdb();
  const pathEnv = [...new Set([path.dirname(process.execPath), adb && path.dirname(adb), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].filter(Boolean))].join(':');
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LAUNCH_LABEL}</string>
  <key>ProgramArguments</key><array>
    <string>${xmlEsc(process.execPath)}</string><string>${xmlEsc(path.join(APP_HOME, 'server.js'))}</string>
    <string>--no-open</string><string>--service</string><string>--port</string><string>${PORT}</string>
  </array>
  <key>WorkingDirectory</key><string>${xmlEsc(APP_HOME)}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xmlEsc(pathEnv)}</string>${adb ? `<key>ADB</key><string>${xmlEsc(adb)}</string>` : ''}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xmlEsc(path.join(APP_HOME, 'airpresent.log'))}</string>
  <key>StandardErrorPath</key><string>${xmlEsc(path.join(APP_HOME, 'airpresent.log'))}</string>
</dict></plist>
`;
  fs.mkdirSync(path.dirname(LAUNCH_PLIST), { recursive: true });
  fs.writeFileSync(LAUNCH_PLIST, plist);
  const uid = process.getuid();
  launchctl('bootout', `gui/${uid}/${LAUNCH_LABEL}`);
  const boot = launchctl('bootstrap', `gui/${uid}`, LAUNCH_PLIST);
  if (boot.status === 0) step('Background service started (runs at login)');
  else console.log(`  ${C.r}✖${C.x} Could not start the service: ${(boot.stderr || '').trim()}`);

  console.log(`
  ${C.b}Done.${C.x} AirPresent now runs in the background — no Terminal needed.

  Presenter view   ${C.c}http://localhost:${PORT}/host${C.x}
  PowerPoint       Restart PowerPoint → Insert → Add-ins → My Add-ins → Developer Add-ins → ${C.b}AirPresent${C.x}
  Screen mirror    ${adb ? 'adb found ✔' : `${C.y}install Android platform tools (adb) to mirror the tablet screen${C.x}`}
  Uninstall        node "${path.join(APP_HOME, 'server.js')}" --uninstall
`);
  setTimeout(() => { execFile('open', [`http://localhost:${PORT}/host`], () => {}); process.exit(0); }, 1200);
}
// Copy the add-in manifest into PowerPoint's sideload folder. macOS (14+) shields other apps'
// containers, so fall back to asking Finder (which is allowed) to do the copy.
function sideload(manifestFile) {
  try {
    fs.mkdirSync(WEF_DIR, { recursive: true });
    fs.copyFileSync(manifestFile, path.join(WEF_DIR, 'airpresent.xml'));
    return true;
  } catch { /* protected: try Finder */ }
  const docs = path.dirname(WEF_DIR), q = (v) => JSON.stringify(v);
  const script = `tell application "Finder"
    set docs to (POSIX file ${q(docs)}) as alias
    if not (exists folder "wef" of docs) then make new folder at docs with properties {name:"wef"}
    duplicate (POSIX file ${q(manifestFile)} as alias) to folder "wef" of docs with replacing
  end tell`;
  const r = spawnSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 60000 });
  return r.status === 0;
}
function unsideload() {
  try { fs.unlinkSync(path.join(WEF_DIR, 'airpresent.xml')); return; } catch { /* protected */ }
  spawnSync('osascript', ['-e', `tell application "Finder" to delete (POSIX file ${JSON.stringify(path.join(WEF_DIR, 'airpresent.xml'))} as alias)`], { timeout: 30000 });
}
function uninstall() {
  launchctl('bootout', `gui/${process.getuid()}/${LAUNCH_LABEL}`);
  try { fs.unlinkSync(LAUNCH_PLIST); } catch { /* not there */ }
  unsideload();
  console.log(`\n  ${C.g}✔${C.x} Background service stopped and PowerPoint add-in removed.`);
  console.log(`  Your boards stay in ${APP_HOME} — delete that folder to remove everything.`);
  console.log(`  To remove the certificate: open Keychain Access and delete "AirPresent Local".\n`);
}
if (hasFlag('--install')) { install(); return; }
if (hasFlag('--uninstall')) { uninstall(); process.exit(0); }

// ───────────────────────────── start ─────────────────────────────
loadBoard();
const server = http.createServer(onRequest);
server.on('upgrade', onUpgrade);
let httpsServer = null;
if (fs.existsSync(CERT_KEY) && fs.existsSync(CERT_PEM)) {
  try {
    httpsServer = https.createServer({ key: fs.readFileSync(CERT_KEY), cert: fs.readFileSync(CERT_PEM) }, onRequest);
    httpsServer.on('upgrade', onUpgrade);
    httpsServer.on('error', (e) => { log(`${C.y}HTTPS disabled:${C.x}`, e.message); httpsServer = null; });
    httpsServer.listen(HTTPS_PORT, '0.0.0.0');
  } catch (e) { log(`${C.y}HTTPS disabled:${C.x}`, e.message); httpsServer = null; }
}

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    if (fs.existsSync(LAUNCH_PLIST)) console.error(`\n${C.g}AirPresent is already running in the background.${C.x} Open ${C.c}http://localhost:${PORT}/host${C.x}\n`);
    else console.error(`\n${C.r}Port ${PORT} is already in use.${C.x} Is AirPresent already running? Otherwise try:  node server.js --port 3001\n`);
    if (IS_SERVICE) { setTimeout(() => process.exit(1), 10000); return; } // let launchd retry gently
  }
  else console.error(e);
  if (!IS_SERVICE) process.exit(1);
});

let lastPrimary = null;
function printBanner() {
  const addrs = lanAddresses();
  const primary = addrs[0];
  lastPrimary = primary ? primary.address : null;
  console.log(`\n  ${C.b}AirPresent${C.x} is running\n`);
  console.log(`  Presenter view   ${C.c}http://localhost:${PORT}/host${C.x}`);
  if (httpsServer) console.log(`  PowerPoint URL   ${C.c}https://localhost:${HTTPS_PORT}/host?clean=1${C.x}`);
  if (!primary) {
    console.log(`\n  ${C.y}No network found.${C.x} Join Wi-Fi or your tablet's hotspot — the QR code updates automatically.\n`);
    return;
  }
  console.log(`  Tablet canvas    ${C.c}${drawUrl(primary.address)}${C.x}  ${C.dim}(${primary.iface})${C.x}`);
  console.log(`  Screen mirror    ${mirror.adb ? 'ready — connect the tablet by USB or Wireless debugging' : `${C.dim}needs Android platform tools (adb)${C.x}`}`);
  for (const a of addrs.slice(1)) console.log(`                   ${C.dim}${drawUrl(a.address)}  (${a.iface})${C.x}`);
  console.log(`\n  Scan with your tablet:\n`);
  console.log(QR.terminal(drawUrl(primary.address)));
  console.log(`\n  ${C.dim}Press Ctrl+C to stop. Your board is saved automatically.${C.x}\n`);
}

server.listen(PORT, '0.0.0.0', () => {
  printBanner();
  if (!hasFlag('--no-open') && process.platform === 'darwin') execFile('open', [`http://localhost:${PORT}/host`], () => {});
});

setInterval(() => { // follow network changes (e.g. switching to the tablet's hotspot)
  const a = lanAddresses()[0], now = a ? a.address : null;
  if (now !== lastPrimary) { log(`${C.c}Network changed${C.x}`); printBanner(); }
}, 4000).unref();

function shutdown() { saveNow(); console.log(`\n  ${C.dim}Board saved. Bye.${C.x}\n`); process.exit(0); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
