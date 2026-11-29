// Kitchen TV (/tv). Read-only: it shows what the server has saved and has no controls.
// Set up once by opening the link the manager creates (/tv#setup=<token>).
import { lateness, fmtDuration } from '/shared/model.js';
import { html, clock, serverClock, createApi, connectLive, debounce, store, startHeartbeat } from '/js/lib.js';

const app = document.getElementById('app');
const m = /setup=([A-Za-z0-9_-]+)/.exec(location.hash);
if (m) { store.set('tt.kds.token', m[1]); history.replaceState(null, '', '/tv'); }
const token = store.get('tt.kds.token');
const S = { board: null, live: 'connecting', lastOk: null };
const api = createApi({ getToken: () => token, onAuthLost: () => { store.set('tt.kds.token', null); location.reload(); } });

const GROUP_NAME = (g) => g.split('_').map((w) => w[0] + w.slice(1).toLowerCase()).join(' ');

async function load() {
  try { S.board = await api.get('/api/kitchen/board'); S.lastOk = Date.now(); render(); }
  catch { S.live = 'reconnecting'; render(); }
}

function render() {
  const b = S.board;
  if (!b) { app.innerHTML = String(html`<div class="tv"><div class="tv-head"><h1>TV Dapur</h1></div><p class="empty" style="color:#fff">Menghubungkan ke server…</p></div>`); return; }
  const stale = S.live !== 'online';
  const col = (key, title, cls) => html`<section class="tv-col ${cls}"><h2>${title} · ${b.columns[key].length}</h2>
    ${b.columns[key].map((t) => html`<article class="tv-card" data-ticket="${t.key}">
      <div class="top"><span class="tbl">${t.table_label}${t.pinned_at ? html`<span class="pr PIN">★</span>` : ''}${t.priority?.level === 'HIGH' ? html`<span class="pr HIGH">PRIORITAS</span>` : t.priority?.level === 'HOLD' ? html`<span class="pr HOLD">TUNGGU</span>` : ''}</span><span class="tm" data-timer>–</span></div>
      ${t.items.map((i) => html`<div class="ln">${i.qty}× ${i.name}${i.options_text ? ' · ' + i.options_text : ''}</div>`)}
      ${t.items.filter((i) => i.note).map((i) => html`<div class="tvnote">${i.note}</div>`)}
      <div class="meta">${t.station_name} · ${t.display_no}${t.state === 'SUBMITTED' ? ' · BARU' : t.state === 'ACKNOWLEDGED' ? ' · DITERIMA' : ''}${t.state === 'READY' && t.zone_waiter ? ' · ' + t.zone_waiter : ''}</div>
    </article>`)}</section>`;
  app.innerHTML = String(html`<div class="tv ${stale ? 'stale' : ''}">
    ${b.mode === 'DEMO' ? html`<div class="banner demo">MODE DEMO</div>` : ''}
    ${stale ? html`<div class="tv-down" role="alert">TERPUTUS — data terakhir ${clock(S.lastOk)}. Jangan andalkan layar ini; cek tablet dapur.</div>` : ''}
    <header class="tv-head"><h1>${GROUP_NAME(b.group)} · hanya tampilan</h1>
      <span class="tv-loads">${(b.load || []).map((L) => html`<span class="${L.status}">${L.name} ${L.capacity ? `${L.open}/${L.capacity}` : L.open}${L.status === 'OVER' ? ' PENUH' : ''}</span>`)}</span>
      <span>${b.late_count ? `${b.late_count} terlambat` : ''}</span><span class="tv-clock" data-clock>${clock(serverClock.now())}</span></header>
    <main class="tv-cols">${col('waiting', 'BARU & ANTRE', 'wait')}${col('preparing', 'DIPROSES', 'prep')}${col('ready', 'SIAP DIAMBIL', 'ready')}</main>
    <footer class="tv-foot"><span>${b.sold_out.length ? 'HABIS: ' + b.sold_out.map((x) => x.name).join(', ') : 'Semua menu tersedia'}</span>
      <span>${b.history.length ? 'Terakhir diambil: ' + b.history.slice(0, 3).map((h) => `${h.table_label} ${h.name_snapshot} (${h.picked_by || '–'})`).join(' · ') : ''}</span></footer>
  </div>`);
  tick();
}

function tick() {
  const now = serverClock.now();
  const c = app.querySelector('[data-clock]');
  if (c) c.textContent = clock(now);
  if (!S.board) return;
  const all = [...S.board.columns.waiting, ...S.board.columns.preparing, ...S.board.columns.ready];
  for (const node of app.querySelectorAll('[data-ticket]')) {
    const t = all.find((x) => x.key === node.dataset.ticket);
    if (!t) continue;
    const since = t.state === 'READY' ? t.ready_at : t.state === 'PREPARING' ? (t.started_at || t.submitted_at) : t.submitted_at;
    node.querySelector('[data-timer]').textContent = fmtDuration((now - since) / 1000, 'tv');
    const l = lateness(t, now, S.board.targets);
    node.classList.toggle('late', !!l && l.overSec > 0);
  }
}

if (!token) {
  app.innerHTML = String(html`<main class="login panel"><h1>TV dapur belum terdaftar</h1>
    <p class="sub">Minta manajer membuat tautan TV di <strong>Manajer → Perangkat</strong>, lalu buka tautan itu sekali di TV ini.</p></main>`);
} else {
  startHeartbeat(api, 15000);
  connectLive({
    getToken: () => token,
    onStatus: (s) => { S.live = s; render(); },
    onChange: debounce((e) => { if (e.topic === '*' || ['order', 'item', 'menu', 'config'].includes(e.topic)) load(); }, 200),
  });
  setInterval(tick, 1000);
  setInterval(load, 30000); // reconciliation even if an event was missed
}
