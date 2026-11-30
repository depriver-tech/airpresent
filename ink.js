/*
 * AirPresent ink engine — shared by the tablet (draw.html) and the presenter view (host.html).
 *  • Board: 16:9 page model, pressure-aware stroke renderer, laser pointer, overlay layer
 *  • Link:  WebSocket with auto-reconnect, heartbeat and exactly-once replay of offline actions
 */
(function (g) {
  'use strict';

  const PAGE_W = 1920, PAGE_H = 1080;   // every coordinate lives in this virtual page space
  const PAPER = '#ffffff';
  const HL_ALPHA = 0.42;
  const LASER_LIFE = 650;
  const now = () => performance.now();

  // ── stroke rendering ────────────────────────────────────────────────
  // Pen width follows pressure; highlighter and eraser are constant width.
  const widthAt = (s, pr) => (s.tool === 'pen' ? s.size * (0.28 + pr * 1.05) : s.size);

  function applyStyle(ctx, s) {
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = s.tool === 'hl' ? HL_ALPHA : 1;
    ctx.strokeStyle = ctx.fillStyle = s.tool === 'erase' ? PAPER : s.color;
  }

  /*
   * A stroke of n points is rendered as n(+1) "pieces" so it can be drawn incrementally
   * as points stream in (lowest possible latency), and identically when redrawn later:
   *   piece 0      dot at p0
   *   piece 1      line p0 → mid(p0,p1)
   *   piece i<n    quadratic mid(p[i-2],p[i-1]) —ctrl p[i-1]→ mid(p[i-1],p[i])
   *   piece n      line mid(p[n-2],p[n-1]) → p[n-1]   (only once the stroke is finished)
   */
  function drawPieces(ctx, s, from) {
    const p = s.pts, n = (p.length / 3) | 0;
    const avail = n + (s.done && n >= 2 ? 1 : 0);
    if (from >= avail) return from;
    ctx.save();
    applyStyle(ctx, s);
    for (let i = from; i < avail; i++) {
      if (i === 0) {
        ctx.beginPath(); ctx.arc(p[0], p[1], widthAt(s, p[2]) / 2, 0, Math.PI * 2); ctx.fill();
        continue;
      }
      ctx.beginPath();
      if (i === 1) {
        ctx.lineWidth = widthAt(s, p[2]);
        ctx.moveTo(p[0], p[1]); ctx.lineTo((p[0] + p[3]) / 2, (p[1] + p[4]) / 2);
      } else if (i < n) {
        const a = (i - 2) * 3, b = a + 3, c = b + 3;
        ctx.lineWidth = widthAt(s, p[b + 2]);
        ctx.moveTo((p[a] + p[b]) / 2, (p[a + 1] + p[b + 1]) / 2);
        ctx.quadraticCurveTo(p[b], p[b + 1], (p[b] + p[c]) / 2, (p[b + 1] + p[c + 1]) / 2);
      } else {
        const a = (n - 2) * 3, b = a + 3;
        ctx.lineWidth = widthAt(s, p[b + 2]);
        ctx.moveTo((p[a] + p[b]) / 2, (p[a + 1] + p[b + 1]) / 2); ctx.lineTo(p[b], p[b + 1]);
      }
      ctx.stroke();
    }
    ctx.restore();
    return avail;
  }

  // Highlighter: one path so translucency stays even (no darker overlaps inside one stroke).
  function drawPath(ctx, s) {
    const p = s.pts, n = (p.length / 3) | 0;
    if (!n) return;
    ctx.save();
    applyStyle(ctx, s);
    ctx.lineWidth = s.size;
    ctx.beginPath();
    ctx.moveTo(p[0], p[1]);
    if (n === 1) ctx.lineTo(p[0] + 0.01, p[1]);
    else {
      ctx.lineTo((p[0] + p[3]) / 2, (p[1] + p[4]) / 2);
      for (let i = 1; i < n - 1; i++) {
        const b = i * 3, c = b + 3;
        ctx.quadraticCurveTo(p[b], p[b + 1], (p[b] + p[c]) / 2, (p[b + 1] + p[c + 1]) / 2);
      }
      ctx.lineTo(p[(n - 1) * 3], p[(n - 1) * 3 + 1]);
    }
    ctx.stroke();
    ctx.restore();
  }

  // ── Board ───────────────────────────────────────────────────────────
  class Board {
    constructor(host, opts = {}) {
      this.opts = Object.assign({ margin: 0, insets: { top: 0, bottom: 0 } }, opts);
      this.host = host;
      this.page = document.createElement('div');
      this.page.className = 'ap-page';
      this.base = document.createElement('canvas');
      this.over = document.createElement('canvas');
      this.base.className = this.over.className = 'ap-layer';
      this.page.append(this.base, this.over);
      host.appendChild(this.page);
      // Opaque, desynchronized base layer = lowest-latency ink path on Android Chrome.
      this.bctx = this.base.getContext('2d', { alpha: false, desynchronized: true }) || this.base.getContext('2d');
      this.octx = this.over.getContext('2d');

      this.pages = [{ strokes: [] }];
      this.current = 0;
      this.index = new Map();
      this.laser = [];
      this.scale = 1;
      this.raf = 0;
      this.onChange = opts.onChange || (() => {});

      const refit = () => this.fit();
      if (window.ResizeObserver) new ResizeObserver(refit).observe(host);
      window.addEventListener('resize', refit);
      window.addEventListener('orientationchange', () => setTimeout(refit, 250));
      this.fit();
    }

    get strokes() { return this.pages[this.current].strokes; }
    get count() { return this.pages.length; }

    setInsets(insets) { this.opts.insets = Object.assign({ top: 0, bottom: 0 }, insets); this.fit(); }

    fit() {
      const r = this.host.getBoundingClientRect(), m = this.opts.margin, ins = this.opts.insets;
      const aw = Math.max(1, r.width - m * 2), ah = Math.max(1, r.height - m * 2 - ins.top - ins.bottom);
      let w = aw, h = (aw * PAGE_H) / PAGE_W;
      if (h > ah) { h = ah; w = (ah * PAGE_W) / PAGE_H; }
      w = Math.floor(w); h = Math.floor(h);
      const left = Math.round((r.width - w) / 2);
      const top = Math.round(ins.top + m + (ah - h) / 2);
      Object.assign(this.page.style, { left: left + 'px', top: top + 'px', width: w + 'px', height: h + 'px' });
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      const pw = Math.max(1, Math.round(w * dpr)), ph = Math.max(1, Math.round(h * dpr));
      if (this.base.width !== pw || this.base.height !== ph) {
        this.base.width = this.over.width = pw;
        this.base.height = this.over.height = ph;
      }
      this.scale = pw / PAGE_W;
      this.bctx.setTransform(this.scale, 0, 0, this.scale, 0, 0);
      this.octx.setTransform(this.scale, 0, 0, this.scale, 0, 0);
      this.redraw();
    }

    // Convert a pointer position to page coordinates using a cached page rect.
    toPage(e, rect) {
      return [
        Math.round(((e.clientX - rect.left) * PAGE_W / rect.width) * 10) / 10,
        Math.round(((e.clientY - rect.top) * PAGE_H / rect.height) * 10) / 10,
      ];
    }

    redraw() {
      const c = this.bctx;
      c.save(); c.setTransform(1, 0, 0, 1, 0, 0); c.fillStyle = PAPER; c.fillRect(0, 0, this.base.width, this.base.height); c.restore();
      for (const s of this.strokes) {
        if (s.tool === 'hl') { if (s.done) drawPath(c, s); }
        else s._k = drawPieces(c, s, 0);
      }
      this.markOverlay();
    }

    ensure(i) { while (this.pages.length <= i) this.pages.push({ strokes: [] }); }
    hydrate(s, page) { s.page = page; s._k = 0; s._bb = null; this.index.set(s.id, s); return s; }

    addStroke(s) {
      this.ensure(s.page);
      if (this.index.has(s.id)) return this.index.get(s.id);
      this.pages[s.page].strokes.push(this.hydrate(s, s.page));
      this.live(s);
      return s;
    }
    live(s) {
      if (s.page !== this.current) return;
      if (s.tool === 'hl') this.markOverlay();
      else s._k = drawPieces(this.bctx, s, s._k || 0);
    }
    appendPts(id, pts) {
      const s = this.index.get(id);
      if (!s) return null;
      for (let i = 0; i < pts.length; i++) s.pts.push(pts[i]);
      s._bb = null;
      this.live(s);
      return s;
    }
    finish(s) {
      if (!s || s.done) return;
      s.done = true; s._bb = null;
      if (s.page !== this.current) return;
      if (s.tool === 'hl') { drawPath(this.bctx, s); this.markOverlay(); }
      else this.live(s);
    }
    remove(page, ids) {
      const pg = this.pages[page];
      if (!pg) return;
      const set = new Set(ids), before = pg.strokes.length;
      pg.strokes = pg.strokes.filter((s) => !set.has(s.id));
      ids.forEach((id) => this.index.delete(id));
      if (page === this.current && pg.strokes.length !== before) this.redraw();
    }
    setPage(page, strokes) {
      this.ensure(page);
      this.pages[page].strokes.forEach((s) => this.index.delete(s.id));
      this.pages[page].strokes = strokes.map((s) => this.hydrate(s, page));
      if (page === this.current) this.redraw();
    }
    load(state) {
      this.index.clear();
      this.pages = (state.pages || []).map((p, i) => ({ strokes: (p.strokes || []).map((s) => this.hydrate(s, i)) }));
      if (!this.pages.length) this.pages = [{ strokes: [] }];
      this.current = Math.max(0, Math.min(state.current | 0, this.pages.length - 1));
      this.redraw();
      this.onChange(this);
    }
    goto(page, count) {
      if (count) this.ensure(count - 1);
      this.ensure(page);
      this.current = page;
      this.redraw();
      this.onChange(this);
    }

    // Apply a message from the server.
    apply(m) {
      switch (m.t) {
        case 'init': this.load(m.state); break;
        case 'begin': this.addStroke({ id: m.id, page: m.page, tool: m.tool, color: m.color, size: m.size, pts: m.pts.slice(), done: false }); break;
        case 'pts': this.appendPts(m.id, m.pts); break;
        case 'end': this.finish(this.index.get(m.id)); break;
        case 'cancel': this.remove(m.page, [m.id]); break;
        case 'erase': this.remove(m.page, m.ids); break;
        case 'page': this.setPage(m.page, m.strokes); break;
        case 'nav': this.goto(m.page, m.count); break;
        case 'laser': this.laserAdd(m.pts); break;
        case 'laser-end': this.laserBreak(); break;
        default: return false;
      }
      return true;
    }

    // ── laser pointer ──
    laserAdd(pts) {
      const t = now();
      for (let i = 0; i + 1 < pts.length; i += 2) this.laser.push({ x: pts[i], y: pts[i + 1], t, brk: false });
      this.markOverlay();
    }
    laserBreak() { const l = this.laser[this.laser.length - 1]; if (l) { l.brk = true; l.t = now(); } this.markOverlay(); }
    drawLaser(c) {
      const t = now(), L = this.laser;
      while (L.length > 1 && t - L[0].t > LASER_LIFE) L.shift();
      if (L.length === 1 && L[0].brk && t - L[0].t > LASER_LIFE) L.shift();
      if (!L.length) return false;
      c.save();
      c.lineCap = c.lineJoin = 'round';
      for (let pass = 0; pass < 2; pass++) {
        for (let i = 1; i < L.length; i++) {
          const a = L[i - 1], b = L[i];
          if (a.brk) continue;
          const k = 1 - (t - b.t) / LASER_LIFE;
          if (k <= 0) continue;
          c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y);
          if (pass === 0) { c.strokeStyle = `rgba(255,45,45,${0.28 * k})`; c.lineWidth = 22 * k + 6; }
          else { c.strokeStyle = `rgba(255,${(90 + 140 * k) | 0},${(90 + 140 * k) | 0},${k})`; c.lineWidth = 5 * k + 2; }
          c.stroke();
        }
      }
      const head = L[L.length - 1];
      const hk = head.brk ? 1 - (t - head.t) / LASER_LIFE : 1;
      if (hk > 0) {
        const grd = c.createRadialGradient(head.x, head.y, 0, head.x, head.y, 22);
        grd.addColorStop(0, `rgba(255,255,255,${hk})`);
        grd.addColorStop(0.25, `rgba(255,60,60,${hk})`);
        grd.addColorStop(1, 'rgba(255,0,0,0)');
        c.fillStyle = grd; c.beginPath(); c.arc(head.x, head.y, 22, 0, Math.PI * 2); c.fill();
      }
      c.restore();
      return true;
    }

    // ── overlay layer: in-progress highlighter, laser, cursors ──
    markOverlay() { if (!this.raf) this.raf = requestAnimationFrame(() => this.frame()); }
    frame() {
      this.raf = 0;
      const c = this.octx;
      c.save(); c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, this.over.width, this.over.height); c.restore();
      for (const s of this.strokes) if (s.tool === 'hl' && !s.done) drawPath(c, s);
      let again = this.drawLaser(c);
      if (this.opts.overlay && this.opts.overlay(c, this)) again = true;
      if (again) this.markOverlay();
    }

    snapshot() { return this.base.toDataURL('image/png'); }
  }

  // ── Link: resilient realtime connection ─────────────────────────────
  class Link {
    constructor(role, handlers) {
      this.role = role;
      this.h = handlers;
      this.key = (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36));
      this.seq = 0;
      this.pending = [];   // reliable messages not yet acknowledged by the server
      this.ws = null;
      this.ready = false;
      this.retry = 0;
      this.lastSeen = 0;
      this.state = 'connecting';
      const kick = () => { if (!this.ws) this.connect(); };
      document.addEventListener('visibilitychange', () => { if (!document.hidden) kick(); });
      window.addEventListener('online', kick);
      window.addEventListener('focus', kick);
      this.connect();
    }
    status(s) { if (s !== this.state) { this.state = s; this.h.status && this.h.status(s); } }
    connect() {
      clearTimeout(this.timer);
      if (this.ws) return;
      const url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws?role=' + this.role;
      let ws;
      try { ws = new WebSocket(url); } catch { this.schedule(); return; }
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      this.status('connecting');
      const openTimeout = setTimeout(() => { if (this.ws === ws && ws.readyState !== 1) this.drop(); }, 5000);
      ws.onopen = () => {
        clearTimeout(openTimeout);
        if (this.ws !== ws) return;
        this.retry = 0;
        this.lastSeen = Date.now();
        ws.send(JSON.stringify({ t: 'hello', role: this.role, key: this.key, ops: this.pending }));
        this.ready = true;
        this.status('online');
        this.startHeartbeat();
      };
      ws.onmessage = (e) => {
        if (this.ws !== ws) return;
        this.lastSeen = Date.now();
        if (typeof e.data !== 'string') { if (this.h.binary) this.h.binary(e.data); return; }
        let m; try { m = JSON.parse(e.data); } catch { return; }
        if (m.t === 'pong') { this.ack(m.ack); return; }
        this.h.message(m);
      };
      ws.onclose = () => { clearTimeout(openTimeout); if (this.ws === ws) this.drop(); };
      ws.onerror = () => {};
    }
    drop() {
      const ws = this.ws;
      this.ws = null; this.ready = false;
      clearInterval(this.hb);
      if (ws) { ws.onopen = ws.onmessage = ws.onclose = null; try { ws.close(); } catch {} }
      this.status('offline');
      this.schedule();
    }
    schedule() {
      clearTimeout(this.timer);
      const d = Math.min(3000, 250 * Math.pow(1.7, this.retry++));
      this.timer = setTimeout(() => this.connect(), d);
    }
    startHeartbeat() {
      clearInterval(this.hb);
      this.hb = setInterval(() => {
        if (!this.ws) return;
        if (Date.now() - this.lastSeen > 6000) { this.drop(); return; } // silent Wi-Fi loss
        this.raw({ t: 'ping' });
      }, 2000);
    }
    ack(n) {
      if (!n) return;
      let i = 0;
      while (i < this.pending.length && this.pending[i].s <= n) i++;
      if (i) this.pending.splice(0, i);
    }
    raw(m) { if (this.ready && this.ws && this.ws.readyState === 1) { this.ws.send(JSON.stringify(m)); return true; } return false; }
    // Reliable send: sequenced, replayed after reconnect, de-duplicated by the server.
    send(m) {
      m.s = ++this.seq;
      this.pending.push(m);
      if (this.pending.length > 50000) this.pending.shift();
      this.raw(m);
    }
    // Volatile send (laser, hover): dropped while offline.
    volatile(m) { this.raw(m); }
  }

  g.AirInk = { Board, Link, PAGE_W, PAGE_H, drawPieces, drawPath };
})(window);
