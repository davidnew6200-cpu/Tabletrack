// Kitchen tablet (/dapur). Every button changes a real item state on the server; the screen then
// re-reads the board. Nothing is shown as done until the server has saved it.
import { lateness, fmtDuration } from '/shared/model.js';
import { html, raw, icon, clock, clockS, initials, serverClock, startStaff, startHeartbeat, connectLive, debounce, toast, busy, sheet, confirmSheet, store, ERROR_TEXT } from '/js/lib.js';

const app = document.getElementById('app');
const ROLE = { COOK: 'Koki', MANAGER: 'Manajer', OWNER: 'Pemilik' };
const S = { board: null, group: null, station: null, live: 'connecting', last: null, me: null };
let api; let logout;
const groupKey = () => 'tt.kitchen.group.' + S.me.id;

async function main() {
  ({ api, me: S.me, logout } = await startStaff(app, { key: 'kitchen', title: 'Kontrol dapur', subtitle: 'Masuk dengan akun koki untuk mengubah status pesanan.', allowed: ['COOK', 'MANAGER', 'OWNER'] }));
  S.group = store.get(groupKey());
  startHeartbeat(api);
  await load();
  connectLive({
    getToken: () => store.get('tt.staff.kitchen'),
    onStatus: (s) => { const was = S.live; S.live = s; if (s === 'auth') location.reload(); if (S.board && (was === 'online') !== (s === 'online')) render(); else paintStatus(); },
    onChange: debounce((e) => { if (e.topic === '*' || ['order', 'item', 'menu', 'config', 'incident'].includes(e.topic)) load(); }, 150),
  });
  setInterval(tickTimers, 1000);
  setInterval(() => { if (!document.querySelector('dialog[open]')) load(); }, 30000); // priorities change as time passes
}

async function load() {
  try {
    const qs = new URLSearchParams();
    if (S.group) qs.set('group', S.group);
    if (S.station) qs.set('station', S.station);
    S.board = await api.get('/api/kitchen/board?' + qs);
    S.lastSync = Date.now();
    if (S.group !== S.board.group) { S.group = S.board.group; store.set(groupKey(), S.group); }
    render();
  } catch (e) { toast(ERROR_TEXT(e), 'bad'); }
}

const GROUP_NAME = (g) => g.split('_').map((w) => w[0] + w.slice(1).toLowerCase()).join(' ');
const COL = {
  waiting: { title: 'Baru & antre', dot: 'var(--new)', hint: (t) => `urut prioritas · terima ≤ ${Math.round(t.ack_target_sec / 60)} mnt` },
  preparing: { title: 'Diproses', dot: 'var(--conn-warn)', hint: () => 'urut prioritas · sematan dulu' },
  ready: { title: 'Siap diambil', dot: 'var(--ready-strong)', hint: (t) => `ambil ≤ ${Math.round(t.pickup_target_sec / 60)} mnt` },
};

function render() {
  const b = S.board;
  const total = b.stations.reduce((n, s) => n + s.tickets, 0);
  app.innerHTML = String(html`
  ${b.mode === 'DEMO' ? html`<div class="banner demo">MODE DEMO · data latihan, bukan pesanan sungguhan</div>` : ''}
  ${S.live !== 'online' && S.live !== 'connecting' ? html`<div class="banner offline" role="alert">${icon('alert', 'sm')} Terputus dari server — tiket di bawah adalah data terakhir pukul ${clockS(S.lastSync)}. Pesanan baru tidak muncul dan tombol tidak tersimpan sampai tersambung lagi.</div>` : ''}
  <header class="topbar">
    <div class="row wrap" style="gap:14px">
      <span class="brand-mark">${icon('brand')}</span>
      <h1 style="margin:0;font-size:20px;font-weight:800">Kontrol ${GROUP_NAME(b.group)}</h1>
      ${b.groups.length > 1 ? html`<label class="row small"><span class="sr">Grup dapur</span><select class="input" style="min-height:44px;width:auto" data-group>
        ${b.groups.map((g) => html`<option value="${g}" ${g === b.group ? raw('selected') : ''}>${GROUP_NAME(g)}</option>`)}</select></label>` : ''}
      <nav class="k-tabs" aria-label="Filter stasiun">
        <button type="button" data-station="" aria-pressed="${!S.station}">Semua ${total}</button>
        ${b.stations.map((s) => html`<button type="button" data-station="${s.code}" aria-pressed="${S.station === s.code}">${s.name} ${s.tickets}</button>`)}
      </nav>
    </div>
    <div class="row" style="gap:14px">
      <span class="conn" data-status></span>
      <span class="mono" style="font-size:18px;font-weight:700" data-clock>${clock(serverClock.now())}</span>
      <span class="row" style="font-weight:700"><span class="avatar" style="background:#E6EBF2;color:#2A3647">${initials(S.me.name)}</span>${S.me.name} · ${ROLE[S.me.role] || S.me.role}</span>
      <button type="button" class="btn" data-logout>Ganti pengguna</button>
    </div>
  </header>
  <div class="k-tools">
    <span class="row small sub">${icon('info', 'sm')} TV dapur hanya menampilkan perubahan yang sudah tersimpan di server.</span>
    <div class="row wrap">
      <button type="button" class="btn" data-availability>${icon('book', 'sm')} Ketersediaan menu</button>
      <button type="button" class="btn" data-problem>${icon('wrench', 'sm')} Laporkan masalah</button>
      <button type="button" class="btn danger" data-manager>${icon('siren', 'sm')} Panggil manajer</button>
    </div>
  </div>
  ${flowStrip()}
  <main class="k-cols">${['waiting', 'preparing', 'ready'].map((k) => column(k))}</main>
  <footer class="k-foot">
    <span class="row">${S.last ? html`${icon('check', 'sm')} Terakhir ${clockS(S.last.at)} · ${S.last.text} · tersimpan di server` : 'Belum ada aksi di perangkat ini.'}</span>
    <span>${b.sold_out.length ? html`<strong>Habis:</strong> ${b.sold_out.map((m) => `${m.name} (sejak ${clock(m.unavailable_since)})`).join(', ')}` : 'Semua menu tersedia.'}</span>
  </footer>`);
  paintStatus();
  tickTimers();
}

// ---------------------------------------------------------------- kitchen flow: station load, alerts, priority
const LOAD_LABEL = { OVER: 'Penuh', NEAR: 'Hampir penuh', OK: 'Aman', UNKNOWN: 'Kapasitas belum diatur' };
const PRIO_LABEL = { HIGH: 'Prioritas tinggi', MEDIUM: 'Prioritas sedang', LOW: 'Prioritas rendah', HOLD: 'Saran: tunggu' };
function flowStrip() {
  const b = S.board;
  if (!b.load) return '';
  return html`<section class="k-flow" aria-label="Beban stasiun dan peringatan dapur">
    <div class="k-loads">${b.load.map((L) => html`<div class="k-load ${L.status}">
      <div class="row between"><strong>${L.name}</strong><span class="small">${L.capacity ? `${L.open}/${L.capacity}` : `${L.open} terbuka`} · ${LOAD_LABEL[L.status]}</span></div>
      ${L.capacity ? html`<span class="bar"><span style="width:${Math.min(100, Math.round((L.open / L.capacity) * 100))}%"></span></span>` : ''}
      <span class="tiny muted">${L.queued} antre · ${L.preparing} dimasak${L.at_risk ? ` · ${L.at_risk} berisiko` : ''}${L.est_work_sec ? ` · ±${fmtDuration(L.est_work_sec)} kerja${L.unknown_items ? ` (+${L.unknown_items} tanpa estimasi)` : ''}` : L.unknown_items ? ' · belum ada estimasi' : ''}</span></div>`)}</div>
    ${b.alerts?.length ? html`<ul class="k-alerts" role="status">${b.alerts.slice(0, 3).map((a) => html`<li class="lv${a.level}">${icon('alert', 'sm')} ${a.text}</li>`)}</ul>` : ''}
  </section>`;
}
function prioLine(t) {
  const p = t.priority;
  if (!p) return '';
  return html`<div class="k-prio ${p.level}"><span class="chip">${t.pinned_at ? '★ Disematkan · ' : ''}${PRIO_LABEL[p.level]}</span>
    <span class="tiny">${p.reasons.slice(0, 3).join(' · ')}</span></div>`;
}

function column(key) {
  const c = COL[key];
  const tickets = S.board.columns[key];
  return html`<section class="k-col" aria-label="${c.title}">
    <h2><span class="sq" style="background:${c.dot}"></span>${c.title}<span class="pill count">${tickets.length}</span><span class="hint">${c.hint(S.board.targets)}</span></h2>
    ${tickets.length ? tickets.map(card) : html`<p class="empty card">Tidak ada tiket.</p>`}
  </section>`;
}

/** Timer basis and label per state (server timestamps). */
function timing(t) {
  if (t.state === 'SUBMITTED') return { since: t.submitted_at, label: 'sejak dikirim · belum diterima' };
  if (t.state === 'ACKNOWLEDGED') return { since: t.submitted_at, label: `sejak dikirim · diterima ${clock(t.acknowledged_at)}` };
  if (t.state === 'PREPARING') return { since: t.started_at || t.submitted_at, label: 'lama dimasak', total: t.submitted_at };
  return { since: t.ready_at, label: 'tunggu diambil' };
}

function card(t) {
  const tm = timing(t);
  const notes = t.items.filter((i) => i.note).map((i) => i.note);
  const ids = t.items.map((i) => i.id).join(',');
  const ALERT = /alergi|allerg/i;
  if (S.me.stations && !S.me.stations.includes(t.station_code)) {
    return html`<article class="k-card" data-ticket="${t.key}" data-since="${tm.since}" data-total="${tm.total || ''}">
      <div class="row between"><span class="row" style="align-items:baseline;min-width:0"><span class="tbl">Meja ${t.table_label}</span><span class="stn">${t.station_code}</span><span class="ref">${t.display_no}</span></span>
        <span class="row" style="flex:none"><span class="timer" data-timer>–</span><span class="late-flag" data-late hidden></span></span></div>
      ${t.items.map((i) => html`<span class="line">${i.qty}× ${i.name}${i.options_text ? html`<span style="font-weight:600"> · ${i.options_text}</span>` : ''}</span>`)}
      <span class="tiny muted" data-tlabel>${tm.label}</span>
      <span class="knote">Stasiun ${t.station_code} bukan stasiun Anda — hanya lihat.</span></article>`;
  }
  return html`<article class="k-card" data-ticket="${t.key}" data-since="${tm.since}" data-total="${tm.total || ''}">
    <div class="row between">
      <span class="row" style="align-items:baseline;min-width:0"><span class="tbl">Meja ${t.table_label}</span><span class="stn">${t.station_code}</span><span class="ref">${t.display_no}</span></span>
      <span class="row" style="flex:none"><span class="timer" data-timer>–</span><span class="late-flag" data-late hidden></span></span>
    </div>
    <div class="row between" style="align-items:flex-start">
      <span class="col" style="gap:2px">${t.items.map((i) => html`<span class="line">${i.qty}× ${i.name}${i.options_text ? html`<span style="font-weight:600"> · ${i.options_text}</span>` : ''}</span>`)}
        <span class="tiny muted" data-tlabel>${tm.label}</span><span class="tiny muted">dikirim ${clock(t.submitted_at)}</span></span>
      <span class="col" style="gap:6px;flex:none">
        ${t.state !== 'READY' ? html`<button type="button" class="btn icon-only" data-more="${t.key}" aria-label="Aksi lain untuk ${t.display_no} Meja ${t.table_label}: item habis atau masalah">${icon('dots')}</button>` : ''}
        ${t.state !== 'READY' ? html`<button type="button" class="btn icon-only" data-pin="${t.order_id}" data-pin-station="${t.station_code}" data-pinned="${t.pinned_at ? '1' : ''}" aria-pressed="${t.pinned_at ? 'true' : 'false'}" aria-label="${t.pinned_at ? 'Lepas sematan' : 'Sematkan ke atas'} ${t.display_no}">${t.pinned_at ? '★' : '☆'}</button>` : ''}
      </span>
    </div>
    ${t.state !== 'READY' ? prioLine(t) : ''}
    ${notes.map((n) => html`<span class="knote ${ALERT.test(n) ? 'alert' : ''}">${n}</span>`)}
    ${t.state === 'SUBMITTED' ? html`<div class="acts"><button type="button" class="btn new" data-act="accept" data-ids="${ids}">Terima</button><button type="button" class="btn new-outline" data-act="accept_start" data-ids="${ids}">Terima &amp; mulai</button></div>` : ''}
    ${t.state === 'ACKNOWLEDGED' ? html`<div class="acts"><button type="button" class="btn prep" data-act="start" data-ids="${ids}">Mulai masak</button></div>` : ''}
    ${t.state === 'PREPARING' ? html`<div class="acts"><button type="button" class="btn ready" data-act="ready" data-ids="${ids}">Tandai siap</button></div>` : ''}
    ${t.state === 'READY' ? html`<div class="row between"><span class="small sub">${t.zone_waiter ? `Pelayan zona: ${t.zone_waiter}` : 'Pelayan zona belum diatur'}</span>
      <button type="button" class="btn" data-correct="${ids}">Koreksi</button></div>` : ''}
  </article>`;
}

function tickTimers() {
  const now = serverClock.now();
  const el = app.querySelector('[data-clock]');
  if (el) el.textContent = clock(now);
  if (!S.board) return;
  const all = [...S.board.columns.waiting, ...S.board.columns.preparing, ...S.board.columns.ready];
  for (const node of app.querySelectorAll('[data-ticket]')) {
    const t = all.find((x) => x.key === node.dataset.ticket);
    if (!t) continue;
    const since = Number(node.dataset.since);
    node.querySelector('[data-timer]').textContent = fmtDuration((now - since) / 1000);
    const l = lateness({ ...t, state: t.state }, now, { ...S.board.targets });
    const late = l && l.overSec > 0;
    node.classList.toggle('late', late);
    const flag = node.querySelector('[data-late]');
    flag.hidden = !late;
    if (late) flag.textContent = '+' + fmtDuration(l.overSec);
    if (t.state === 'PREPARING' && node.dataset.total) node.querySelector('[data-tlabel]').textContent = `lama dimasak · total ${fmtDuration((now - Number(node.dataset.total)) / 1000)}`;
  }
}

function paintStatus() {
  const el = app.querySelector('[data-status]');
  if (!el) return;
  el.innerHTML = String(S.live === 'online' ? html`<span class="dot ok"></span>Terhubung` : html`<span class="dot bad"></span>Menyambung ulang…`);
}

const ticketOf = (ids) => [...S.board.columns.waiting, ...S.board.columns.preparing, ...S.board.columns.ready].find((t) => t.items.map((i) => i.id).join(',') === ids);
const VERB = { accept: 'menerima', accept_start: 'menerima & mulai', start: 'mulai memasak', ready: 'menandai SIAP', undo_ready: 'mengoreksi SIAP' };

async function kitchenAction(btn, action, ids, reason) {
  const t = ticketOf(ids);
  if (!t) return load();
  await busy(btn, async () => {
    try {
      const r = await api.post('/api/kitchen/act', { action, items: t.items.map((i) => ({ id: i.id, version: i.version })), reason });
      const failed = r.results.filter((x) => !x.ok);
      if (failed.length) {
        const f = failed[0].error;
        toast(f.code === 'VERSION_CONFLICT' || f.code === 'ILLEGAL_TRANSITION' ? `Sudah diubah di perangkat lain (status sekarang: ${f.current_state || 'berubah'}). Tampilan diperbarui.` : f.message, 'warn', 6000);
      }
      const okCount = r.results.length - failed.length;
      if (okCount) S.last = { at: serverClock.now(), text: `${S.me.name} ${VERB[action]} · ${t.display_no} ${t.items.map((i) => `${i.name} ×${i.qty}`).join(', ')} (Meja ${t.table_label})` };
    } catch (e) { toast(ERROR_TEXT(e), 'bad', 6000); }
    await load();
  });
}

app.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.act) return kitchenAction(b, b.dataset.act, b.dataset.ids);
  if (b.hasAttribute('data-station')) { S.station = b.dataset.station || null; return load(); }
  if (b.hasAttribute('data-logout')) return logout();
  if (b.dataset.correct) {
    const r = await sheet({ title: 'Koreksi status SIAP', body: html`<p style="margin:0">Kembalikan tiket ini ke “Diproses”. Pelayan tidak lagi melihatnya di daftar ambil.</p>
      <div class="field"><label for="cr">Alasan</label><input class="input" id="cr" name="reason" minlength="3" maxlength="100" required placeholder="mis. salah tandai, belum matang"></div>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Kembalikan ke Diproses', kind: 'primary', value: 'ok', submit: true }] });
    if (r) return kitchenAction(b, 'undo_ready', b.dataset.correct, r.data.reason);
    return undefined;
  }
  if (b.dataset.more) return moreActions(b.dataset.more);
  if (b.dataset.pin) {
    return busy(b, async () => {
      try {
        const pinned = !b.dataset.pinned;
        await api.post('/api/kitchen/pin', { order_id: b.dataset.pin, station_code: b.dataset.pinStation, pinned });
        toast(pinned ? 'Tiket disematkan di atas. Urutan sematan tidak diubah oleh prioritas otomatis.' : 'Sematan dilepas; tiket kembali diurutkan menurut prioritas.', 'good');
      } catch (ex) { toast(ERROR_TEXT(ex), 'bad'); }
      await load();
    });
  }
  if (b.hasAttribute('data-availability')) return availability();
  if (b.hasAttribute('data-problem')) return reportProblem(null);
  if (b.hasAttribute('data-manager')) return callManager(b);
  return undefined;
});
app.addEventListener('change', (e) => {
  if (e.target.matches('[data-group]')) { S.group = e.target.value; S.station = null; store.set(groupKey(), S.group); load(); }
});

const REASONS = { OUT_OF_STOCK: 'Stok habis', DAMAGED_INGREDIENT: 'Bahan tidak layak', EQUIPMENT: 'Alat bermasalah', INCORRECT_INSTRUCTION: 'Instruksi tidak bisa dibuat', OTHER: 'Lainnya' };

async function moreActions(key) {
  const all = [...S.board.columns.waiting, ...S.board.columns.preparing];
  const t = all.find((x) => x.key === key);
  if (!t) return;
  const r = await sheet({
    title: `Meja ${t.table_label} · ${t.display_no}`,
    body: html`<p style="margin:0" class="sub">Pilih tindakan untuk tiket ini.</p>`,
    actions: [{ label: 'Tutup', value: null }, { label: 'Laporkan masalah', value: 'problem' }, { label: 'Item tidak tersedia', kind: 'danger', value: 'unavailable' }],
  });
  if (r === 'problem') reportProblem(t);
  if (r === 'unavailable') unavailable(t);
}

async function unavailable(t) {
  await sheet({
    title: 'Item tidak tersedia',
    body: html`<div class="field"><label for="ui">Item</label><select class="input" id="ui" name="item" required>
        ${t.items.map((i) => html`<option value="${i.id}">${i.qty}× ${i.name}${i.options_text ? ' · ' + i.options_text : ''}</option>`)}</select></div>
      <div class="field"><label for="ur">Alasan</label><select class="input" id="ur" name="reason_code" required>
        ${Object.entries(REASONS).map(([k, v]) => html`<option value="${k}">${v}</option>`)}</select></div>
      <div class="field"><label for="uq">Porsi yang masih bisa dibuat</label><input class="input" id="uq" name="possible_qty" type="number" min="0" value="0">
        <span class="tiny muted">0 = tidak ada. Sisanya ditandai tidak tersedia dan tidak ditagih.</span></div>
      <fieldset class="col" style="border:0;padding:0;margin:0"><legend class="label">Cakupan</legend>
        <label class="opt"><input type="radio" name="scope" value="ITEM" checked> Hanya pesanan ini</label>
        <label class="opt"><input type="radio" name="scope" value="MENU"> Tandai menu habis (semua pesanan baru ditolak)</label></fieldset>
      <div class="field"><label for="un">Catatan (opsional)</label><input class="input" id="un" name="note" maxlength="100"></div>
      <p class="small muted" style="margin:0">Manajer dan pelayan zona langsung menerima insiden. Pelanggan melihat item ini “Tidak tersedia”.</p>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Laporkan tidak tersedia', kind: 'danger-fill', value: 'ok', submit: true }],
    onSubmit: async (_v, d) => {
      const it = t.items.find((i) => i.id === d.item);
      const possible = Number(d.possible_qty || 0);
      if (!(possible >= 0 && possible < it.qty)) throw new Error(`Porsi yang bisa dibuat harus 0–${it.qty - 1}.`);
      const res = await api.post('/api/kitchen/unavailable', { item_id: it.id, version: it.version, scope: d.scope, reason_code: d.reason_code, note: d.note || undefined, possible_qty: possible });
      toast(`${res.incident_no}: ${it.name} dilaporkan tidak tersedia (${res.affected.length} baris).${res.menu_disabled ? ' Menu ditandai habis.' : ''}`, 'good', 7000);
      S.last = { at: serverClock.now(), text: `${S.me.name} melaporkan ${it.name} tidak tersedia · ${t.display_no}` };
      await load();
    },
  });
}

const PROBLEM_KINDS = { EQUIPMENT: 'Peralatan rusak', INGREDIENT: 'Bahan bermasalah', DEVICE: 'Perangkat bermasalah', SAFETY: 'Keamanan / kebersihan', INCORRECT_INSTRUCTION: 'Instruksi pesanan tidak jelas', OTHER: 'Lainnya' };
async function reportProblem(t) {
  await sheet({
    title: t ? `Masalah · Meja ${t.table_label} ${t.display_no}` : 'Laporkan masalah dapur',
    body: html`<div class="field"><label for="pk">Jenis masalah</label><select class="input" id="pk" name="kind" required>
        ${Object.entries(PROBLEM_KINDS).map(([k, v]) => html`<option value="${k}">${v}</option>`)}</select></div>
      ${t ? html`<div class="field"><label for="pi">Item</label><select class="input" id="pi" name="item_id">${t.items.map((i) => html`<option value="${i.id}">${i.qty}× ${i.name}</option>`)}</select></div>`
        : html`<div class="field"><label for="ps">Stasiun</label><select class="input" id="ps" name="station_code"><option value="">Seluruh dapur</option>
          ${S.board.stations.map((s) => html`<option value="${s.code}">${s.name}</option>`)}</select></div>`}
      <div class="field"><label for="pn">Jelaskan</label><textarea class="input" id="pn" name="note" minlength="5" maxlength="200" required></textarea></div>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Kirim laporan', kind: 'primary', value: 'ok', submit: true }],
    onSubmit: async (_v, d) => {
      const r = await api.post('/api/kitchen/problem', { kind: d.kind, note: d.note, item_id: d.item_id || undefined, station_code: d.station_code || (t ? t.station_code : undefined) });
      toast(`Laporan ${r.incident_no} terkirim ke manajer.`, 'good');
    },
  });
}

async function callManager(btn) {
  const r = await sheet({ title: 'Panggil manajer', body: html`<div class="field"><label for="mn">Keperluan (opsional)</label><input class="input" id="mn" name="note" maxlength="120"></div>
    <div class="field"><label for="mst">Stasiun</label><select class="input" id="mst" name="station_code"><option value="">Seluruh dapur</option>${S.board.stations.map((s) => html`<option value="${s.code}" ${S.station === s.code ? raw('selected') : ''}>${s.name}</option>`)}</select></div>`,
  actions: [{ label: 'Batal', value: null }, { label: 'Panggil sekarang', kind: 'danger-fill', value: 'ok', submit: true }] });
  if (!r) return;
  await busy(btn, async () => {
    try {
      const res = await api.post('/api/kitchen/call-manager', { note: r.data.note || undefined, station_code: r.data.station_code || undefined });
      toast(res.already_open ? `Panggilan ${res.incident_no} masih terbuka. Manajer sudah diberi tahu.` : `Manajer dipanggil (${res.incident_no}).`, 'good', 6000);
    } catch (e) { toast(ERROR_TEXT(e), 'bad'); }
  });
}

async function availability() {
  let menu;
  try { menu = await api.get('/api/menu'); } catch (e) { toast(ERROR_TEXT(e), 'bad'); return; }
  const codes = new Set(S.board.stations.map((s) => s.code));
  const mine = (m) => !S.me.stations || S.me.stations.includes(m.station_code);
  const items = menu.items.filter((m) => codes.has(m.station_code));
  await sheet({
    title: 'Ketersediaan menu',
    body: html`<p class="small muted" style="margin:0">Menu yang ditandai habis langsung tidak bisa dipesan pelanggan. ${S.me.stations ? 'Anda hanya bisa mengubah menu stasiun Anda.' : ''}</p>
      <ul class="list card">${items.map((m) => html`<li class="row between"><span class="col" style="gap:0"><strong>${m.name}</strong><span class="tiny muted">${m.station_name}${!m.available && m.unavailable_since ? ` · habis sejak ${clock(m.unavailable_since)}` : ''}</span></span>
        <button type="button" class="btn ${m.available ? '' : 'primary'}" data-avail="${m.id}" data-to="${m.available ? 0 : 1}" ${mine(m) ? '' : raw('disabled title="Bukan stasiun Anda"')}>${m.available ? 'Tandai habis' : 'Tersedia lagi'}</button></li>`)}</ul>`,
    onOpen: (d) => d.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-avail]');
      if (!b) return;
      const to = b.dataset.to === '1';
      if (!to && !(await confirmSheet('Tandai habis?', 'Pelanggan tidak bisa memesan menu ini sampai ditandai tersedia lagi. Pesanan yang sudah masuk tidak berubah.', 'Tandai habis', 'danger-fill'))) return;
      await busy(b, async () => {
        try {
          await api.post(`/api/menu/${b.dataset.avail}/availability`, { available: to });
          b.dataset.to = to ? '0' : '1';
          b.textContent = to ? 'Tandai habis' : 'Tersedia lagi';
          b.classList.toggle('primary', !to);
          toast(to ? 'Menu tersedia lagi.' : 'Menu ditandai habis.', 'good');
          load();
        } catch (ex) { toast(ERROR_TEXT(ex), 'bad'); }
      });
    }),
  });
}

main();
