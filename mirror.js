/*
 * AirPresent screen mirroring — streams the tablet's whole screen (any app, e.g. Samsung Notes)
 * to the presenter view. Uses only `adb` (Android platform tools) and Android's built-in
 * `screenrecord` H.264 encoder; the browser decodes with WebCodecs. Works over USB or
 * Android 11+ Wireless debugging (Wi-Fi or the tablet's hotspot).
 */
'use strict';

const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

function findAdb() {
  const dirs = (process.env.PATH || '').split(':').filter(Boolean);
  const cands = [
    process.env.ADB,
    path.join(os.homedir(), 'Library/Android/sdk/platform-tools/adb'),
    '/opt/homebrew/bin/adb', '/usr/local/bin/adb',
    ...dirs.map((d) => path.join(d, 'adb')),
  ].filter(Boolean);
  for (const c of cands) { try { fs.accessSync(c, fs.constants.X_OK); return c; } catch { /* next */ } }
  return null;
}

const run = (adb, args, timeout = 10000) => new Promise((res) => {
  execFile(adb, args, { timeout }, (err, stdout, stderr) => {
    res({ ok: !err, out: String(stdout || ''), err: String(stderr || '') || (err ? err.message : '') });
  });
});

// Splits an Annex-B H.264 byte stream into access units (one per video frame).
class NalParser {
  constructor(onUnit, onBroken) {
    this.buf = Buffer.alloc(0);
    this.pending = [];
    this.onUnit = onUnit;
    this.onBroken = onBroken;
    this.flushed = false;
    this.timer = null;
  }
  push(chunk) {
    if (this.flushed && !(chunk.length >= 3 && chunk[0] === 0 && chunk[1] === 0 && (chunk[2] === 1 || (chunk[2] === 0 && chunk[3] === 1)))) {
      this.flushed = false; this.buf = Buffer.alloc(0); this.onBroken(); // a frame was split by a network stall
      return;
    }
    this.flushed = false;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    this.scan(false);
    clearTimeout(this.timer);
    // screenrecord only emits frames when the screen changes: flush the last frame after a short quiet gap
    this.timer = setTimeout(() => this.scan(true), 35);
  }
  scan(final) {
    const b = this.buf, starts = [];
    for (let i = 0; i + 2 < b.length; i++) if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) { starts.push(i); i += 2; }
    if (!starts.length) return;
    const last = final ? starts.length : starts.length - 1;
    for (let k = 0; k < last; k++) {
      let end = k + 1 < starts.length ? starts[k + 1] : b.length;
      while (end > starts[k] + 3 && b[end - 1] === 0) end--;
      this.nal(Buffer.from(b.subarray(starts[k] + 3, end)));
    }
    if (final) { this.buf = Buffer.alloc(0); this.flushed = true; }
    else this.buf = b.subarray(starts[starts.length - 1]);
  }
  nal(n) {
    if (!n.length) return;
    const type = n[0] & 0x1f;
    if (type === 1 || type === 5) { this.onUnit(type === 5, [...this.pending, n]); this.pending = []; }
    else if (type === 7 || type === 8 || type === 6) this.pending.push(n);
  }
  reset() { clearTimeout(this.timer); this.buf = Buffer.alloc(0); this.pending = []; this.flushed = false; }
}

class Mirror {
  constructor({ onStatus, onFrame, log }) {
    this.onStatus = onStatus; this.onFrame = onFrame; this.log = log || (() => {});
    this.adb = findAdb();
    this.devices = [];
    this.device = null;
    this.proc = null;
    this.state = this.adb ? 'nodevice' : 'noadb';
    this.detail = '';
    this.wantedFn = () => false;
    if (this.adb) {
      this.poll();
      setInterval(() => this.poll(), 3000).unref();
    }
  }
  status() {
    return {
      t: 'mirror', state: this.state, detail: this.detail, adb: !!this.adb,
      device: this.device ? { serial: this.device.serial, model: this.device.model } : null,
      devices: this.devices,
    };
  }
  setState(state, detail = '') {
    if (state === this.state && detail === this.detail) return;
    this.state = state; this.detail = detail;
    this.onStatus(this.status());
  }
  async listDevices() {
    const r = await run(this.adb, ['devices', '-l'], 6000);
    return r.out.split('\n').slice(1).map((l) => l.trim()).filter(Boolean).map((l) => {
      const [serial, state, ...rest] = l.split(/\s+/);
      const model = (rest.find((x) => x.startsWith('model:')) || 'model:Android').slice(6).replace(/_/g, ' ');
      return { serial, state, model };
    });
  }
  async poll() {
    if (this.polling || !this.adb) return;
    this.polling = true;
    try {
      this.devices = await this.listDevices();
      if (!this.devices.some((d) => d.state === 'device') && Date.now() - (this.lastMdns || 0) > 6000) {
        this.lastMdns = Date.now();
        if (await this.mdnsConnect()) this.devices = await this.listDevices();
      }
      const dev = this.devices.find((d) => d.state === 'device');
      if (!dev) {
        if (this.proc) this.stop();
        this.device = null;
        this.setState(this.devices.some((d) => d.state === 'unauthorized') ? 'unauthorized' : 'nodevice');
      } else if (!this.wantedFn()) {
        if (this.proc) this.stop();
        this.device = dev;
        this.setState('ready');
      } else if (!this.proc || this.device?.serial !== dev.serial) {
        await this.start(dev);
      }
    } finally { this.polling = false; }
  }
  // Re-connect tablets that were paired before (Android 11+ wireless debugging advertises itself via mDNS).
  async mdnsConnect() {
    const r = await run(this.adb, ['mdns', 'services'], 4000);
    const targets = [...r.out.matchAll(/_adb-tls-connect\._tcp\.?\s+(\d+\.\d+\.\d+\.\d+:\d+)/g)].map((m) => m[1]);
    let any = false;
    for (const t of targets.slice(0, 3)) { const c = await run(this.adb, ['connect', t], 4000); if (/connected to/i.test(c.out)) any = true; }
    return any;
  }
  async pair(hostPort, code) {
    if (!this.adb) return { ok: false, message: 'adb not found' };
    const r = await run(this.adb, ['pair', hostPort, code], 15000);
    const ok = /Successfully paired/i.test(r.out);
    if (ok) setTimeout(() => this.poll(), 1500);
    return { ok, message: (r.out + ' ' + r.err).trim() };
  }
  async connect(hostPort) {
    if (!this.adb) return { ok: false, message: 'adb not found' };
    const r = await run(this.adb, ['connect', hostPort], 10000);
    const ok = /connected to/i.test(r.out) && !/failed|unable/i.test(r.out);
    if (ok) setTimeout(() => this.poll(), 500);
    return { ok, message: (r.out + ' ' + r.err).trim() };
  }
  async start(dev) {
    this.stop();
    this.device = dev;
    this.setState('starting');
    // Fallback size (some encoders reject full native resolution): long side capped at 1920.
    const sz = await run(this.adb, ['-s', dev.serial, 'shell', 'wm', 'size'], 5000);
    const m = /Override size:\s*(\d+)x(\d+)/.exec(sz.out) || /Physical size:\s*(\d+)x(\d+)/.exec(sz.out);
    this.fallback = null;
    if (m) {
      const w = +m[1], h = +m[2], k = Math.min(1, 1920 / Math.max(w, h));
      this.fallback = `${Math.round((w * k) / 16) * 16}x${Math.round((h * k) / 16) * 16}`;
    }
    if (this.device !== dev) return;
    this.record(dev, null);
  }
  record(dev, size) {
    const args = ['-s', dev.serial, 'exec-out', 'screenrecord', '--output-format=h264', '--bit-rate', '12000000', '--time-limit', '180'];
    if (size) args.push('--size', size);
    args.push('-');
    const p = spawn(this.adb, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = p;
    const t0 = Date.now();
    let frames = 0, errText = '';
    const parser = new NalParser((key, nals) => {
      if (this.proc !== p) return;
      if (!frames++) { this.setState('live'); this.log(`Mirroring ${dev.model}`); }
      this.onFrame(key, nals);
    }, () => { if (this.proc === p) this.restart(); });
    this.parser = parser;
    p.stdout.on('data', (d) => parser.push(d));
    p.stderr.on('data', (d) => { errText += d; });
    p.on('error', (e) => { errText += e.message; });
    p.on('exit', () => {
      parser.reset();
      if (this.proc !== p) return;
      this.proc = null;
      if (!this.wantedFn() || this.device !== dev) return;
      if (!frames && Date.now() - t0 < 4000) {
        if (!size && this.fallback) { setTimeout(() => this.device === dev && this.record(dev, this.fallback), 300); return; }
        this.setState('error', (errText.trim().split('\n').pop() || 'Screen capture was refused by the tablet').slice(0, 200));
        return;
      }
      setTimeout(() => { if (this.device === dev && !this.proc && this.wantedFn()) this.record(dev, size); }, 150); // 3-minute rollover
    });
  }
  restart() { // new keyframe for everyone (late viewer, decoder error, split frame)
    if (!this.device || !this.wantedFn()) return;
    const now = Date.now();
    if (this.lastRestart && now - this.lastRestart < 1500) return;
    this.lastRestart = now;
    const dev = this.device, size = this.proc && this.proc.spawnargs.includes('--size') ? this.fallback : null;
    this.stop(true);
    this.device = dev;
    this.record(dev, size);
  }
  stop(silent) {
    const p = this.proc;
    this.proc = null;
    if (this.parser) this.parser.reset();
    if (p) { try { p.kill('SIGTERM'); } catch { /* gone */ } }
    if (!silent && (this.state === 'live' || this.state === 'starting')) this.setState(this.device ? 'ready' : 'nodevice');
  }
  // Called when viewers subscribe / unsubscribe.
  refresh() {
    if (!this.adb) return;
    if (!this.wantedFn()) { if (this.proc) this.stop(); return; }
    if (this.proc) this.restart(); else this.poll();
  }
}

module.exports = { Mirror, findAdb };
