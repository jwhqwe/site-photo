// 도면함: a DWG read on the phone (js/dwg-worker.js) and drawn by the app, one sheet frame per page.
// Lines, solid fills and text are drawn onto a canvas; only what is on screen is drawn, in the clipping the drawing
// itself uses (a plan inserted into a sheet stops at the sheet's edge, as in AutoCAD).

const FONT = '"Apple SD Gothic Neo", "Noto Sans KR", "Malgun Gothic", sans-serif';
const PAGE = 1190; // longest side of a page in the viewer's units (like an A3 PDF page in points)

// read a DWG in a worker; the worker is closed afterwards so the phone gets the library's memory back
export function readDwg(blob, onStep) {
  return new Promise((resolve, reject) => {
    let w;
    try { w = new Worker(new URL('./dwg-worker.js', import.meta.url), { type: 'module' }); } catch (e) { reject(new Error('이 브라우저에서는 DWG를 열 수 없어요')); return; }
    const timer = setTimeout(() => { w.terminate(); reject(new Error('DWG를 여는 데 너무 오래 걸려서 멈췄어요')); }, 180000);
    const end = () => { clearTimeout(timer); w.terminate(); };
    w.onmessage = (ev) => {
      const m = ev.data || {};
      if (m.step) { if (onStep) onStep(m.step); return; }
      end();
      if (m.error) reject(new Error(m.error)); else resolve(m.done);
    };
    w.onerror = (ev) => { end(); reject(new Error((ev && ev.message) || '폰 메모리가 모자라서 DWG를 열지 못했어요')); };
    blob.arrayBuffer().then((buf) => w.postMessage({ buf }, [buf]), (e) => { end(); reject(e); });
  });
}

export const isDwgHead = (h) => h.length >= 6 && h[0] === 0x41 && h[1] === 0x43 && h[2] === 0x31 && h[3] >= 0x30 && h[3] <= 0x39; // "AC1…"

export function dwgSource(d) {
  // boxes of everything, to draw only what is on screen
  const ns = d.ss.length - 1, nf = d.fr.length - 1;
  const sb = new Float32Array(ns * 4), fb = new Float32Array(nf * 4);
  const box = (c, a, b, out, o) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = a; i < b; i++) { const x = c[2 * i], y = c[2 * i + 1]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    out[o] = x0; out[o + 1] = y0; out[o + 2] = x1; out[o + 3] = y1;
  };
  for (let i = 0; i < ns; i++) box(d.sc, d.ss[i], d.ss[i + 1], sb, 4 * i);
  for (let i = 0; i < nf; i++) box(d.fc, d.fs[d.fr[i]], d.fs[d.fr[i + 1]], fb, 4 * i);
  const clipPath = (ctx, id, X, Y) => {
    while (id) {
      const c = d.clips[id - 1], p = c.p;
      ctx.beginPath();
      ctx.moveTo(X(p[0]), Y(p[1]));
      for (let i = 2; i < p.length; i += 2) ctx.lineTo(X(p[i]), Y(p[i + 1]));
      ctx.closePath();
      ctx.clip();
      id = c.parent;
    }
  };
  let sheet = 0;
  return {
    kind: 'dwg',
    pages: d.sheets.length,
    label: (n) => (d.labels && d.labels[n - 1]) || '',
    async open(n) {
      sheet = n - 1;
      const [x0, y0, x1, y1] = d.sheets[sheet];
      const u = PAGE / Math.max(x1 - x0, y1 - y0);
      return { w: (x1 - x0) * u, h: (y1 - y0) * u };
    },
    // k: canvas pixels per page unit; (tx, ty): where the page's corner is on the canvas
    render(ctx, k, tx = 0, ty = 0) {
      const W = ctx.canvas.width, H = ctx.canvas.height;
      const [sx0, sy0, sx1, sy1] = d.sheets[sheet];
      const K = k * PAGE / Math.max(sx1 - sx0, sy1 - sy0);
      const X = (x) => tx + (x - sx0) * K, Y = (y) => ty + (sy1 - y) * K;
      // what part of the drawing is on the canvas
      const vx0 = Math.max(sx0, sx0 - tx / K), vx1 = Math.min(sx1, sx0 + (W - tx) / K);
      const vy1 = Math.min(sy1, sy1 + ty / K), vy0 = Math.max(sy0, sy1 - (H - ty) / K);
      if (vx1 <= vx0 || vy1 <= vy0) return { promise: Promise.resolve(), cancel() {} };
      const on = (b, i) => b[i] <= vx1 && b[i + 2] >= vx0 && b[i + 1] <= vy1 && b[i + 3] >= vy0;
      ctx.save();
      ctx.beginPath(); ctx.rect(X(sx0), Y(sy1), (sx1 - sx0) * K, (sy1 - sy0) * K); ctx.clip();
      ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      let clip = -1, font = '';
      // a clip change restores the canvas state (style, font): set them again after it
      const setClip = (id) => { if (id === clip) return; if (clip !== -1) ctx.restore(); ctx.save(); clipPath(ctx, id, X, Y); clip = id; font = ''; };
      // solid fills (walls, columns), then lines, then text
      const COL = ['#ffffff', '#8f8f8f', '#222222'];
      for (let i = 0; i < nf; i++) {
        if (!on(fb, 4 * i)) continue;
        setClip(d.fclip[i]);
        ctx.fillStyle = COL[d.fcol[i]] || COL[1];
        ctx.beginPath();
        for (let r = d.fr[i]; r < d.fr[i + 1]; r++) {
          const a = d.fs[r], b = d.fs[r + 1];
          ctx.moveTo(X(d.fc[2 * a]), Y(d.fc[2 * a + 1]));
          for (let j = a + 1; j < b; j++) ctx.lineTo(X(d.fc[2 * j]), Y(d.fc[2 * j + 1]));
          ctx.closePath();
        }
        ctx.fill('evenodd');
      }
      ctx.strokeStyle = '#111'; ctx.lineWidth = 1;
      let n = 0;
      const flush = () => { if (n) { ctx.stroke(); n = 0; } ctx.beginPath(); };
      ctx.beginPath();
      for (let i = 0; i < ns; i++) {
        if (!on(sb, 4 * i)) continue;
        const c = d.sclip[i];
        if (c !== clip) { flush(); setClip(c); ctx.strokeStyle = '#111'; ctx.lineWidth = 1; ctx.beginPath(); }
        const a = d.ss[i], b = d.ss[i + 1];
        ctx.moveTo(X(d.sc[2 * a]), Y(d.sc[2 * a + 1]));
        for (let j = a + 1; j < b; j++) ctx.lineTo(X(d.sc[2 * j]), Y(d.sc[2 * j + 1]));
        if (++n >= 1500) flush();
      }
      flush();
      for (const t of d.texts) {
        const px = t.h * K;
        if (px < 2 || px > 4000) continue;
        const reach = t.h * Math.max(1, t.t.length) * (t.w || 1) * 1.2;
        if (t.x + reach < vx0 || t.x - reach > vx1 || t.y + reach < vy0 || t.y - reach > vy1) continue;
        setClip(t.clip);
        const f = `${Math.round(px * 2) / 2}px ${FONT}`;
        if (f !== font) { ctx.font = f; font = f; }
        ctx.fillStyle = '#111';
        ctx.textAlign = t.ha === 1 ? 'center' : t.ha === 2 ? 'right' : 'left';
        ctx.textBaseline = t.va === 1 ? 'bottom' : t.va === 2 ? 'middle' : t.va === 3 ? 'top' : 'alphabetic';
        const x = X(t.x), y = Y(t.y);
        if (!t.r && (t.w || 1) === 1) { ctx.fillText(t.t, x, y); continue; }
        ctx.save(); ctx.translate(x, y); ctx.rotate(-t.r); if (t.w && t.w !== 1) ctx.scale(t.w, 1); ctx.fillText(t.t, 0, 0); ctx.restore();
      }
      if (clip !== -1) ctx.restore();
      ctx.restore();
      return { promise: Promise.resolve(), cancel() {} };
    },
    destroy() {},
  };
}
