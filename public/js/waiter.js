// Waiter screen (/pelayan): pickup at the pass, delivery verification, guest requests, tables and
// assisted orders. Actions that are safe to repeat are queued with their request id while offline.
import { fmtDuration, label, OCCUPANCY_LABEL, REQUEST_KIND_LABEL, ORDER_STATUS_LABEL } from '/shared/model.js';
import { ActionQueue } from '/shared/queue.js';
import { Cart, defaultOptionIds } from '/shared/cart.js';
import { priceLine, selectionErrors, adjustmentText } from '/shared/pricing.js';
import { html, raw, icon, rp, clock, clockS, newKey, initials, serverClock, startStaff, startHeartbeat, connectLive, debounce, toast, busy, sheet, confirmSheet, store, ERROR_TEXT } from '/js/lib.js';

const app = document.getElementById('app');
const S = { board: null, live: 'connecting', scope: store.get('tt.waiter.scope') || 'mine', pane: 'pickup', me: null };
let api; let logout; let queue;

async function main() {
  ({ api, me: S.me, logout } = await startStaff(app, { key: 'waiter', title: 'Pelayan', subtitle: 'Masuk untuk melihat tugas ambil, antar dan permintaan meja.', allowed: ['WAITER', 'MANAGER', 'OWNER'] }));
  queue = new ActionQueue(localStorage, 'tt.queue.' + S.me.id, async (a) => {
    try { return { ok: true, body: await api.post(a.path, a.body, a.id) }; }
    catch (e) { if (e.network) throw e; return { ok: false, status: e.status, body: { error: e.extra } }; }
  });
  queue.onChange(() => paintSync());
  startHeartbeat(api);
  await load();
  connectLive({
    getToken: () => store.get('tt.staff.waiter'),
    onStatus: (s) => { S.live = s; if (s === 'online') queue.flush().then(load); paintSync(); render(); if (s === 'auth') location.reload(); },
    onChange: debounce(() => load(), 150),
  });
  window.addEventListener('online', () => queue.flush().then(load));
  window.addEventListener('offline', () => { S.live = 'reconnecting'; render(); });
  setInterval(tickTimers, 1000);
  setInterval(() => { if (queue.pending.length) queue.flush().then(load); }, 10000);
}

async function load() {
  try { S.board = await api.get('/api/waiter/board?scope=' + S.scope); S.lastSync = Date.now(); render(); }
  catch (e) { if (e.network) { S.live = 'reconnecting'; render(); } else toast(ERROR_TEXT(e), 'bad'); }
}
const online = () => S.live === 'online' && navigator.onLine !== false;

// Manual orders whose result is unknown (connection lost while sending). Kept with their request id,
// so sending again can never create a second order: the server returns the first one if it got it.
const manualKey = () => 'tt.manual.' + S.me.id;
const manualPending = () => { try { return JSON.parse(store.get(manualKey()) || '[]'); } catch { return []; } };
const setManualPending = (list) => store.set(manualKey(), list.length ? JSON.stringify(list) : null);
const pendingFor = (pathPart) => queue.pending.some((a) => a.path.includes(pathPart));
async function sendManual(entry) {
  try {
    const o = await api.post('/api/staff-orders', entry.body, entry.key);
    setManualPending(manualPending().filter((x) => x.key !== entry.key));
    toast(`${o.replayed ? 'Sudah diterima server sebelumnya: ' : ''}pesanan ${o.display_no} untuk Meja ${o.table_label} ada di dapur.`, 'good', 6000);
    return o;
  } catch (e) {
    if (e.network) {
      setManualPending([...manualPending().filter((x) => x.key !== entry.key), entry]);
      toast(`Pesanan Meja ${entry.table_label} BELUM PASTI terkirim. Disimpan di perangkat; kirim ulang aman, tidak akan dobel.`, 'warn', 8000);
      return null;
    }
    setManualPending(manualPending().filter((x) => x.key !== entry.key));
    throw e;
  } finally { render(); }
}
function manualPendingBanner() {
  const list = manualPending();
  if (!list.length) return '';
  return html`<div class="note warn" role="alert" style="margin:12px 16px 0">${icon('alert')}<div class="col" style="gap:6px"><strong>Pesanan manual belum terkonfirmasi diterima server</strong>
    ${list.map((p) => html`<span class="row wrap small">Meja ${p.table_label} · ${p.body.lines.reduce((n, l) => n + l.qty, 0)} item · dibuat ${clock(p.at)}
      <button type="button" class="btn" data-resend="${p.key}">Kirim ulang / cek</button><button type="button" class="btn ghost" data-drop-manual="${p.key}">Buang</button></span>`)}
    <span class="tiny">Kirim ulang memakai nomor permintaan yang sama: kalau server sudah menerimanya, tidak akan ada pesanan kedua.</span></div></div>`;
}

// ---------------------------------------------------------------- render
function render() {
  const b = S.board;
  if (!b) return;
  const pickCount = b.pickup.reduce((n, g) => n + g.items.length, 0);
  const delCount = b.deliveries.reduce((n, g) => n + g.items.length, 0);
  const reqCount = b.requests.length + b.followups.length + b.reports.length;
  app.innerHTML = String(html`
  ${b.mode === 'DEMO' ? html`<div class="banner demo">MODE DEMO · data latihan</div>` : ''}
  ${!online() ? html`<div class="banner offline" role="alert">${icon('alert', 'sm')} Offline — tampilan ini data server terakhir pukul ${clockS(S.lastSync)} dan bisa sudah berubah. Pengambilan dan pembukaan meja butuh koneksi; antar dengan kode dan permintaan disimpan lalu dikirim otomatis.</div>` : ''}
  ${manualPendingBanner()}
  <header class="topbar">
    <div class="row wrap" style="gap:12px">
      <span class="brand-mark">${icon('brand')}</span><span class="brand-name hide-sm">TableTrack</span><span class="role-pill">Pelayan</span>
      <span class="row small sub hide-sm">Tugas Anda: <strong style="color:var(--ink)">${b.me.zone_name || 'Semua zona'}</strong></span>
      <div class="seg" role="group" aria-label="Cakupan meja"><button type="button" data-scope="mine" aria-pressed="${S.scope === 'mine'}">Zona saya</button><button type="button" data-scope="all" aria-pressed="${S.scope === 'all'}">Semua</button></div>
    </div>
    <div class="row wrap" style="gap:12px">
      <span data-sync></span>
      <span class="conn">${online() ? html`<span class="dot ok"></span>Online` : html`<span class="dot bad"></span>Offline`}</span>
      <span class="mono hide-sm" style="font-size:17px;font-weight:700" data-clock>${clock(serverClock.now())}</span>
      <span class="row"><span class="avatar">${initials(b.me.name)}</span><span class="hide-sm" style="font-weight:700">${b.me.name}</span></span>
      <button type="button" class="btn icon-only" data-logout aria-label="Keluar">${icon('logout')}</button>
    </div>
  </header>
  <nav class="w-nav" aria-label="Jenis tugas">
    <button type="button" data-pane-btn="pickup" aria-pressed="${S.pane === 'pickup'}">Ambil ${pickCount}</button>
    <button type="button" data-pane-btn="deliver" aria-pressed="${S.pane === 'deliver'}">Antar ${delCount}</button>
    <button type="button" data-pane-btn="requests" aria-pressed="${S.pane === 'requests'}">Minta ${reqCount}</button>
    <button type="button" data-pane-btn="tables" aria-pressed="${S.pane === 'tables'}">Meja</button>
  </nav>
  ${tasksStrip()}
  <main class="w-grid">
    <section class="w-sec panel ${S.pane === 'pickup' ? 'on' : ''}" data-pane="pickup" aria-labelledby="h-pick">
      <h2 id="h-pick">${icon('bell')} Ambil di pass <span class="pill" style="color:var(--ready-fg);background:var(--ready-bg)">${pickCount} item · ${b.pickup.length} meja</span></h2>
      <p class="small muted" style="margin:-4px 0 0">Urut dari yang paling lama siap. Waktu = tunggu sejak dapur menandai siap.</p>
      ${b.pickup.length ? b.pickup.map(pickupCard) : html`<p class="empty">Tidak ada item siap diambil${S.scope === 'mine' ? ' di zona Anda' : ''}.</p>`}
      <p class="tiny muted" style="margin:0">Konfirmasi ambil butuh koneksi agar satu item tidak tercatat diambil dua pelayan.</p>
    </section>
    <section class="w-sec ${S.pane === 'tables' ? 'on' : ''}" data-pane="tables" aria-labelledby="h-tables">
      <div class="row between"><h2 id="h-tables" style="margin:0;font-size:19px;font-weight:800">Meja</h2>
        <button type="button" class="btn outline" data-manual-order>${icon('plus', 'sm')} Pesanan manual</button></div>
      <div class="w-tables">${b.tables.map(tableTile)}</div>
      <p class="tiny muted" style="margin:0">Garis putus-putus = kosong · garis biru = terisi · arsir = dibersihkan · bingkai merah = ada item terlambat.</p>
    </section>
    <div class="col" style="gap:16px">
      <section class="w-sec panel ${S.pane === 'deliver' ? 'on' : ''}" data-pane="deliver" aria-labelledby="h-del">
        <h2 id="h-del">${icon('send')} Antar <span class="pill" style="color:var(--carried-fg);background:var(--carried-bg)">${delCount} item</span></h2>
        ${b.deliveries.length ? b.deliveries.map(deliveryCard) : html`<p class="empty">Anda tidak sedang membawa item.</p>`}
        ${pendingList()}
      </section>
      <section class="w-sec panel ${S.pane === 'requests' ? 'on' : ''}" data-pane="requests" aria-labelledby="h-req">
        <h2 id="h-req">${icon('hand')} Permintaan meja <span class="pill count">${reqCount}</span></h2>
        ${b.requests.map((q) => html`<div class="w-task"><div class="row between"><span class="tbl" style="font-size:19px">Meja ${q.table_label}</span><span class="small muted">${clock(q.created_at)}</span></div>
          <span style="font-weight:700">${REQUEST_KIND_LABEL[q.kind]}${q.note ? ': ' + q.note : ''}</span>
          ${pendingFor(q.id) ? html`<span class="st st-pending" style="align-self:flex-start">Menunggu kirim — belum diterima server</span>`
            : html`<div class="row">${q.state === 'OPEN' ? html`<button type="button" class="btn grow" data-req="${q.id}" data-a="ack">Saya ke sana</button>` : html`<span class="st st-READY">Ditangani</span>`}
            <button type="button" class="btn primary grow" data-req="${q.id}" data-a="done">Selesai</button></div>`}</div>`)}
        ${b.followups.map((f) => html`<div class="w-task late"><div class="row between"><span class="tbl" style="font-size:19px">Meja ${f.table_label}</span><span class="st st-UNAVAILABLE">Tidak tersedia</span></div>
          <span><strong>${f.name} ×${f.qty}</strong> · ${f.display_no}<br><span class="small muted">${f.reason || ''}</span></span>
          <span class="small">Sampaikan ke tamu dan tawarkan pengganti (buat pesanan manual bila perlu).</span>
          ${pendingFor(f.id) ? html`<span class="st st-pending" style="align-self:flex-start">Menunggu kirim — belum diterima server</span>`
            : html`<button type="button" class="btn primary" data-followup="${f.id}">Sudah disampaikan ke tamu</button>`}</div>`)}
        ${b.reports.map((r) => html`<div class="w-task late"><div class="row between"><span class="tbl" style="font-size:19px">${r.table_label ? 'Meja ' + r.table_label : r.display_no}</span><span class="st st-DISPUTED">${r.state === 'NEW' ? 'Laporan baru' : 'Sedang dicek'}</span></div>
          <span style="font-weight:700">${r.title}</span>
          ${r.state === 'NEW' ? html`<button type="button" class="btn" data-ack-incident="${r.id}">Saya cek sekarang</button>` : html`<span class="small muted">Menunggu keputusan manajer.</span>`}</div>`)}
        ${reqCount ? '' : html`<p class="empty">Tidak ada permintaan terbuka.</p>`}
      </section>
    </div>
  </main>`);
  paintSync();
  tickTimers();
}

// ---------------------------------------------------------------- guardian tasks
// Raised by the server when food risks being forgotten. Shown only when there is something to do.
const TASK_HINT = { PICKUP_OVERDUE: 'Selesai sendiri saat item diambil di pass.', DELIVERY_OVERDUE: 'Selesai sendiri saat dikonfirmasi diantar di meja.',
  DELAY_RISK: 'Selesai sendiri saat item siap; atau tulis hasil cek Anda.' };
function taskOwner(t) {
  const me = S.board.me.id;
  if (t.state === 'OPEN') return 'Belum ada yang menangani';
  if (t.assigned_to === me) return t.assigned_by_system ? 'Untuk Anda (Anda yang membawa)' : t.assigned_by_name && t.assigned_by_name !== S.board.me.name ? `Ditugaskan ke Anda oleh ${t.assigned_by_name}` : 'Anda yang menangani';
  return `Ditangani ${t.assigned_name}`;
}
function tasksStrip() {
  // Exceptions (food at risk) and anything a manager or the system assigned to me. Requests, sold-out follow-ups
  // and cleaning stay in their own lists below, so nothing appears twice.
  const me = S.board.me;
  const list = (S.board.tasks || []).filter((t) => t.exception || (t.assigned_to === me.id && t.assigned_by_name && t.assigned_by_name !== me.name));
  if (!list.length) return '';
  return html`<section class="panel w-sec on" style="margin:12px 16px 0" aria-labelledby="h-tasks">
    <h2 id="h-tasks">${icon('siren')} Perlu ditangani <span class="pill" style="color:#fff;background:var(--late)">${list.length}</span></h2>
    <div class="w-taskrow">${list.map((t) => html`<article class="w-task ${t.priority === 'HIGH' ? 'late' : ''}">
      <div class="row between"><span class="tbl" style="font-size:18px">${t.table_label ? 'Meja ' + t.table_label : t.display_no}</span>
        <span class="small">${t.priority === 'HIGH' ? html`<span class="late-flag">Mendesak</span> ` : ''}<span class="muted">${t.display_no} · lewat </span><strong class="mono" data-due="${t.due_at}">–</strong></span></div>
      <strong style="font-size:16px">${t.title}</strong>
      ${t.detail ? html`<span class="small muted">${t.detail}</span>` : ''}
      <span class="small">${taskOwner(t)}${TASK_HINT[t.kind] ? ' · ' + TASK_HINT[t.kind] : ''}</span>
      ${t.recommended_for_me && t.state === 'OPEN' ? html`<span class="st st-READY" style="align-self:flex-start">Disarankan untuk Anda · ${t.recommended.best.reasons.slice(0, 2).join(', ')}</span>` : ''}
      ${t.can_ack ? html`<button type="button" class="btn primary" data-task-ack="${t.id}" data-v="${t.version}" ${online() ? '' : raw('disabled')}>Oke, saya tangani</button>` : ''}
      ${t.can_claim || t.can_release || t.can_done ? html`<div class="w-acts">
        ${t.can_claim ? html`<button type="button" class="btn primary" data-task-claim="${t.id}" data-v="${t.version}" ${online() ? '' : raw('disabled')}>Saya tangani</button>` : ''}
        ${t.can_done ? html`<button type="button" class="btn ${t.can_claim ? '' : 'primary'}" data-task-done="${t.id}" data-v="${t.version}" ${online() ? '' : raw('disabled')}>Selesai…</button>` : ''}
        ${t.can_release ? html`<button type="button" class="btn ghost" data-task-release="${t.id}" data-v="${t.version}" ${online() ? '' : raw('disabled')}>Lepas</button>` : ''}</div>` : ''}
      ${t.can_escalate ? html`<button type="button" class="btn ghost small" style="align-self:flex-start;min-height:36px" data-task-escalate="${t.id}" data-v="${t.version}" ${online() ? '' : raw('disabled')}>Minta bantuan manajer</button>` : ''}
    </article>`)}</div>
    <p class="tiny muted" style="margin:0">Dibuat otomatis saat makanan berisiko terlupa. Mengambil tugas butuh koneksi agar tidak dikerjakan dua orang.</p>
  </section>`;
}
async function taskAct(btn, id, action, body = {}) {
  await busy(btn, async () => {
    try {
      const t = await api.post(`/api/tasks/${id}/${action}`, { version: Number(btn.dataset.v), ...body });
      toast(action === 'claim' || action === 'ack' ? `${t.display_no}: Anda yang menangani.` : action === 'release' ? `${t.display_no} dilepas.` : action === 'escalate' ? `${t.display_no} diteruskan ke manajer.` : `${t.display_no} selesai.`, 'good');
    } catch (e) { toast(ERROR_TEXT(e), e.status === 409 ? 'warn' : 'bad', 6000); }
  });
  load();
}
async function taskDone(btn, id) {
  const t = (S.board.tasks || []).find((x) => x.id === id);
  await sheet({
    title: `Selesaikan ${t?.display_no || 'tugas'}`,
    body: html`<p style="margin:0"><strong>${t?.title || ''}</strong></p>
      <div class="field"><label for="tn">Hasilnya</label><textarea class="input" id="tn" name="note" minlength="3" maxlength="300" required placeholder="mis. dapur 3 menit lagi, tamu sudah dikabari"></textarea></div>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Simpan', kind: 'primary', value: 'ok', submit: true }],
    onSubmit: async (_v, d) => { await api.post(`/api/tasks/${id}/done`, { version: Number(btn.dataset.v), note: d.note }); toast(`${t?.display_no || 'Tugas'} selesai.`, 'good'); },
  });
  load();
}

function pickupCard(g) {
  return html`<article class="w-task ${g.late ? 'late' : ''}" data-pick-table="${g.table_id}">
    <div class="row between"><span class="row"><span class="tbl">Meja ${g.table_label}</span>${g.late ? html`<span class="late-flag">${icon('alert', 'sm')} Terlambat ambil</span>` : ''}</span><span class="small muted">${g.items.length} item</span></div>
    ${g.items.map((i) => html`<div class="w-it" data-ready-at="${i.ready_at}"><span class="col" style="gap:1px"><span style="font-size:16px;font-weight:700">${i.name} ×${i.qty}${i.options_text ? ' · ' + i.options_text : ''}</span>
      <span class="small muted">${i.station_code} · ${i.display_no}${i.note ? ' · ' + i.note : ''}</span></span>
      <span class="col" style="align-items:flex-end;gap:0"><span class="t" data-wait>–</span><span class="tiny muted">tunggu ambil</span></span></div>`)}
    <button type="button" class="btn primary lg" data-pickup="${g.table_id}" ${online() ? '' : raw('disabled')}>${icon('check')} Konfirmasi ambil · ${g.items.length} item</button>
  </article>`;
}

function deliveryCard(g) {
  const pending = queue.pending.some((a) => a.body?.item_ids?.some((id) => g.items.some((i) => i.id === id)));
  return html`<article class="w-task" data-del-table="${g.table_id}">
    <div class="row between"><span class="tbl">Meja ${g.table_label}</span>${pending ? html`<span class="st st-pending">Menunggu kirim</span>` : html`<span class="st st-PICKED_UP">Dibawa</span>`}</div>
    ${g.items.map((i) => html`<div class="w-it" data-picked-at="${i.picked_up_at}"><span class="col" style="gap:1px"><span style="font-size:16px;font-weight:700">${i.name} ×${i.qty}${i.options_text ? ' · ' + i.options_text : ''}</span>
      <span class="small muted">${i.display_no}</span></span>
      <span class="row"><span class="t" data-wait style="font-size:15px">–</span><button type="button" class="btn icon-only" data-return="${i.id}" data-v="${i.version}" aria-label="Kembalikan ${i.name} ke pass">${icon('back', 'sm')}</button></span></div>`)}
    <button type="button" class="btn primary lg" data-deliver="${g.table_id}" ${pending ? raw('disabled') : ''}>${icon('qr')} Verifikasi antar ke Meja ${g.table_label}</button>
  </article>`;
}

function pendingList() {
  const f = queue.failed;
  if (!f.length) return '';
  return html`<div class="note bad" role="alert">${icon('alert')}<div class="col" style="gap:6px"><strong>Ditolak server</strong>
    ${f.map((a) => html`<span class="small">${a.label}: ${a.error?.body?.error?.message || 'gagal'} <button type="button" class="btn ghost" style="min-height:32px;padding:0 6px" data-dismiss="${a.id}">Tutup</button></span>`)}</div></div>`;
}

/** Clock time, with the date added when it is not today (tables can stay open past midnight). */
const when = (ms) => {
  const d = new Date(ms);
  return d.toDateString() === new Date(serverClock.now()).toDateString() ? clock(ms) : `${d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' })} ${clock(ms)}`;
};

/** Warn before a table's ordering session ends, and flag one that already ended. */
function sessionBadge(s) {
  if (!s) return '';
  if (s.state === 'EXPIRED') return html`<span class="late-flag" style="align-self:flex-start">Sesi habis · perpanjang</span>`;
  const left = s.expires_at - serverClock.now();
  if (left < 30 * 60_000) return html`<span class="st st-late" style="align-self:flex-start;font-size:12px">Sesi habis ${clock(s.expires_at)}</span>`;
  return '';
}

function tableTile(t) {
  const c = t.counts;
  const late = c.kitchen_late + c.ready_late > 0;
  return html`<button type="button" class="w-table ${t.occupancy} ${late ? 'late' : ''} ${S.board.me.zone_id && t.zone_id !== S.board.me.zone_id ? 'other' : ''}" data-table="${t.id}" aria-label="Meja ${t.label}, ${OCCUPANCY_LABEL[t.occupancy]}">
    <span class="row between"><span class="lbl">${t.label}</span><span class="tiny sub">${t.session ? `${t.session.guests} tamu` : OCCUPANCY_LABEL[t.occupancy]}</span></span>
    <span class="tiny muted">${t.zone_name || ''}${t.session ? ' · sejak ' + when(t.session.opened_at) : ''}</span>
    ${sessionBadge(t.session)}
    <span class="cnts">
      ${c.kitchen ? html`<span class="st-PREPARING">${c.kitchen} dapur</span>` : ''}${c.ready ? html`<span class="st-READY">${c.ready} siap</span>` : ''}
      ${c.carried ? html`<span class="st-PICKED_UP">${c.carried} dibawa</span>` : ''}${c.delivered ? html`<span class="st-DELIVERED">${c.delivered} diantar</span>` : ''}
      ${c.requests ? html`<span class="st-SUBMITTED">${c.requests} minta</span>` : ''}${c.disputes ? html`<span class="st-DISPUTED">${c.disputes} laporan</span>` : ''}
      ${c.followups ? html`<span class="st-UNAVAILABLE">${c.followups} habis</span>` : ''}
    </span></button>`;
}

function paintSync() {
  const el = app.querySelector('[data-sync]');
  if (!el || !queue) return;
  const n = queue.pending.length;
  el.innerHTML = String(n ? html`<span class="sync pending">${icon('refresh', 'sm')} ${n} menunggu kirim</span>` : queue.failed.length ? html`<span class="sync bad">${queue.failed.length} ditolak</span>` : html`<span class="sync ok">${icon('cloud', 'sm')} Tersinkron · 0 tertunda</span>`);
}

function tickTimers() {
  const now = serverClock.now();
  const c = app.querySelector('[data-clock]');
  if (c) c.textContent = clock(now);
  const t = S.board?.targets;
  if (!t) return;
  for (const n of app.querySelectorAll('[data-ready-at]')) {
    const sec = (now - Number(n.dataset.readyAt)) / 1000;
    n.querySelector('[data-wait]').textContent = fmtDuration(sec);
    n.classList.toggle('late', sec > t.pickup_target_sec);
  }
  for (const n of app.querySelectorAll('[data-picked-at]')) {
    const sec = (now - Number(n.dataset.pickedAt)) / 1000;
    n.querySelector('[data-wait]').textContent = fmtDuration(sec);
    n.classList.toggle('late', sec > t.delivery_target_sec);
  }
  for (const n of app.querySelectorAll('[data-due]')) n.textContent = fmtDuration(Math.max(0, (now - Number(n.dataset.due)) / 1000));
}

// ---------------------------------------------------------------- actions
app.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const d = b.dataset;
  if (d.scope) { S.scope = d.scope; store.set('tt.waiter.scope', S.scope); return load(); }
  if (d.paneBtn) { S.pane = d.paneBtn; return render(); }
  if (b.hasAttribute('data-logout')) { if (queue.pending.length && !(await confirmSheet('Keluar?', `${queue.pending.length} tindakan belum terkirim dan akan tetap tersimpan di perangkat ini.`, 'Keluar'))) return undefined; return logout(); }
  if (d.pickup) return pickup(b, d.pickup);
  if (d.deliver) return deliver(d.deliver);
  if (d.return) return returnToPass(d.return, Number(d.v));
  if (d.req) return queued(b, `/api/assistance/${d.req}/${d.a}`, {}, d.a === 'ack' ? 'Permintaan diterima' : 'Permintaan selesai');
  if (d.followup) return queued(b, `/api/items/${d.followup}/followup-done`, {}, 'Tindak lanjut item habis');
  if (d.ackIncident) return busy(b, async () => {
    try { const inc = await api.post(`/api/incidents/${d.ackIncident}/act`, { action: 'acknowledge' }); toast(`${inc.display_no} dicatat sedang Anda cek.`, 'good'); } catch (ex) { toast(ERROR_TEXT(ex), 'bad'); }
    load();
  });
  if (d.dismiss) { queue.dismiss(d.dismiss); return render(); }
  if (d.resend) {
    const entry = manualPending().find((p) => p.key === d.resend);
    if (entry) return busy(b, async () => { try { await sendManual(entry); load(); } catch (ex) { toast(ERROR_TEXT(ex), 'bad'); } });
    return undefined;
  }
  if (d.dropManual) {
    if (await confirmSheet('Buang pesanan ini?', 'Hanya buang bila Anda yakin pesanan sudah ada di dapur atau memang tidak jadi. Cek dulu di daftar pesanan meja.', 'Buang', 'danger-fill')) {
      setManualPending(manualPending().filter((p) => p.key !== d.dropManual)); render();
    }
    return undefined;
  }
  if (d.table) return tableSheet(d.table);
  if (b.hasAttribute('data-manual-order')) return manualOrder(null);
  if (d.taskClaim) return taskAct(b, d.taskClaim, 'claim');
  if (d.taskRelease) return taskAct(b, d.taskRelease, 'release');
  if (d.taskDone) return taskDone(b, d.taskDone);
  if (d.taskAck) return taskAct(b, d.taskAck, 'ack');
  if (d.taskEscalate) {
    if (!(await confirmSheet('Minta bantuan manajer?', 'Tugas ini dipindahkan ke manajer sebagai tugas mendesak. Anda tidak lagi menjadi penanggung jawabnya.', 'Teruskan ke manajer'))) return undefined;
    return taskAct(b, d.taskEscalate, 'escalate');
  }
  return undefined;
});

async function queued(btn, path, body, label) {
  await busy(btn, async () => {
    const r = await queue.submit({ path, body, label });
    if (r.queued) toast(`${label}: disimpan, dikirim otomatis saat online.`, 'warn');
    else if (!r.ok) toast(r.body?.error?.message || 'Ditolak server.', 'bad');
    else toast(`${label}.`, 'good');
  });
  load();
}

async function pickup(btn, tableId) {
  const g = S.board.pickup.find((x) => x.table_id === tableId);
  if (!g) return;
  await busy(btn, async () => {
    try {
      const r = await api.post('/api/pickups', { items: g.items.map((i) => ({ id: i.id, version: i.version })) });
      const failed = r.results.filter((x) => !x.ok);
      const ok = r.results.length - failed.length;
      if (ok) toast(`${ok} item diambil untuk Meja ${g.table_label}. Antar dan verifikasi di meja.`, 'good');
      for (const f of failed) {
        const it = g.items.find((i) => i.id === f.id);
        toast(f.error.code === 'ALREADY_PICKED_UP' ? `${it?.name}: ${f.error.message}` : `${it?.name}: ${f.error.message}`, 'warn', 7000);
      }
    } catch (e) { toast(ERROR_TEXT(e), 'bad'); }
  });
  load();
}

async function returnToPass(itemId, version) {
  await sheet({
    title: 'Kembalikan ke pass',
    body: html`<p style="margin:0">Item kembali ke daftar “Siap diambil” sehingga pelayan lain bisa mengambilnya.</p>
      <div class="field"><label for="rr">Alasan</label><input class="input" id="rr" name="reason" minlength="3" maxlength="100" required placeholder="mis. salah ambil, tumpah"></div>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Kembalikan', kind: 'primary', value: 'ok', submit: true }],
    onSubmit: async (_v, d) => { await api.post('/api/pickups/return', { item_id: itemId, version, reason: d.reason }); toast('Item dikembalikan ke pass.', 'good'); load(); },
  });
}

/**
 * Camera scanning of the table's QR needs a secure page (HTTPS, or localhost) and the BarcodeDetector API
 * (Chrome on Android). Elsewhere the typed code is used; it always remains available.
 */
const canScan = () => typeof window.BarcodeDetector === 'function' && !!navigator.mediaDevices?.getUserMedia && window.isSecureContext;
async function scanTableQr(box, isOpen) {
  const video = document.createElement('video');
  video.setAttribute('playsinline', ''); video.muted = true; video.style.cssText = 'width:100%;max-height:260px;border-radius:10px;background:#000';
  box.replaceChildren(video); box.hidden = false;
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } }); }
  catch { box.textContent = 'Kamera tidak bisa dibuka. Ketik kode meja.'; return null; }
  try {
    video.srcObject = stream; await video.play();
    const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
    for (let i = 0; i < 300 && isOpen(); i++) { // about one minute
      const hit = (await detector.detect(video).catch(() => [])).find((c) => /[?&]k=/.test(c.rawValue) && /[?&]t=/.test(c.rawValue));
      if (hit) return hit.rawValue;
      await new Promise((r) => setTimeout(r, 200));
    }
    return null;
  } finally { stream.getTracks().forEach((t) => t.stop()); box.hidden = true; box.replaceChildren(); }
}

/** Send a code- or QR-verified delivery (queued while offline; the request id makes a resend safe). */
async function submitDelivery(g, ids, body) {
  const r = await queue.submit({ path: '/api/deliveries', body: { item_ids: ids, ...body }, label: `Antar Meja ${g.table_label}` });
  if (r.queued) { toast('Offline: verifikasi disimpan dan dikirim otomatis. Status belum “diantar” sampai server menerima.', 'warn', 7000); return load(); }
  if (!r.ok) {
    queue.dismiss(queue.failed.at(-1)?.id);
    const err = r.body?.error || {};
    if (err.code === 'TABLE_MISMATCH') throw new Error(err.scanned_table ? `SALAH MEJA: ${err.via === 'QR' ? 'QR' : 'kode'} ini milik Meja ${err.scanned_table}, bukan Meja ${g.table_label}. Jangan letakkan makanan di sini.` : `Kode tidak cocok dengan Meja ${g.table_label}. Periksa nomor meja.`);
    throw new Error(err.message || 'Ditolak server.');
  }
  toast(`Diantar ke Meja ${r.body.table_label}${r.body.code_source === 'QR' ? ' (QR dipindai)' : ''}. Status pelanggan diperbarui.`, 'good');
  return load();
}

/** W3/W4/WS3/WS4: verify the table before items count as delivered. */
async function deliver(tableId) {
  const g = S.board.deliveries.find((x) => x.table_id === tableId);
  if (!g) return;
  const ids = g.items.map((i) => i.id);
  await sheet({
    title: `Antar ke Meja ${g.table_label}`,
    body: html`<p style="margin:0">${canScan() ? 'Pindai QR di meja, atau ketik' : 'Ketik'} kode 4 huruf yang tertera di papan meja <strong>${g.table_label}</strong>. Item tercatat diantar hanya bila meja cocok.</p>
      <ul class="list card">${g.items.map((i) => html`<li><strong>${i.name} ×${i.qty}</strong>${i.options_text ? html` <span class="small muted">· ${i.options_text}</span>` : ''}</li>`)}</ul>
      ${canScan() ? html`<button type="button" class="btn outline lg" data-scan>${icon('qr')} Pindai QR meja</button><div data-scan-box hidden></div>` : ''}
      <div class="field"><label for="vc">Kode meja</label><input class="input code" id="vc" name="code" maxlength="4" autocomplete="off" autocapitalize="characters" spellcheck="false" data-code></div>
      ${canScan() ? '' : html`<p class="tiny muted" style="margin:0">Pindai QR tersedia bila TableTrack dibuka lewat HTTPS di Chrome Android.</p>`}
      <details><summary class="small" style="font-weight:700;cursor:pointer;min-height:44px;display:flex;align-items:center">Kode rusak / tidak terbaca? Verifikasi manual</summary>
        <div class="col" style="margin-top:8px">
          <div class="field"><label for="mr">Alasan</label><select class="input" id="mr" name="manual_reason"><option value="">— pilih —</option><option value="QR_DAMAGED">Kode/QR rusak</option><option value="CAMERA_FAILED">Kamera/perangkat bermasalah</option><option value="OTHER">Lainnya</option></select></div>
          <div class="field"><label for="mnote">Catatan (wajib untuk “Lainnya”)</label><input class="input" id="mnote" name="manual_note" maxlength="100"></div>
          <div class="field"><label for="mpin">PIN Anda</label><input class="input mono" id="mpin" name="pin" type="password" inputmode="numeric" maxlength="6" autocomplete="off"></div>
          <p class="tiny muted" style="margin:0">Verifikasi manual tercatat atas nama Anda dan terlihat oleh manajer. Butuh koneksi.</p></div></details>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Konfirmasi diantar', kind: 'primary', value: 'ok', submit: true }],
    onOpen: (d) => {
      d.querySelector('[data-code]').focus();
      d.querySelector('[data-scan]')?.addEventListener('click', async (ev) => {
        const btn = ev.currentTarget; const err = d.querySelector('[data-err]');
        btn.disabled = true; err.hidden = true;
        try {
          const qr = await scanTableQr(d.querySelector('[data-scan-box]'), () => d.open);
          if (!qr) return;
          await submitDelivery(g, ids, { table_qr: qr });
          d.close(); d.remove();
        } catch (ex) { err.textContent = ex.message; err.hidden = false; } finally { btn.disabled = false; }
      });
    },
    onSubmit: async (_v, d) => {
      if (d.manual_reason) {
        if (!d.pin) throw new Error('Masukkan PIN untuk verifikasi manual.');
        const r = await api.post('/api/deliveries', { item_ids: ids, manual: { reason: d.manual_reason, note: d.manual_note || undefined, pin: d.pin } });
        toast(`Diantar ke Meja ${r.table_label} (verifikasi manual).`, 'good');
        return load();
      }
      const code = String(d.code || '').trim().toUpperCase();
      if (code.length !== 4) throw new Error('Kode meja terdiri dari 4 huruf/angka.');
      return submitDelivery(g, ids, { table_code: code });
    },
  });
}

// ---------------------------------------------------------------- table sheet
/** "4 of 6 delivered" plus every item still owed, nearest to the guest first, with who holds it. */
function completionBlock(data) {
  const c = data.completion;
  if (!c || !c.total) return '';
  const parts = [c.kitchen && `${c.kitchen} di dapur`, c.ready && `${c.ready} siap belum diambil`, c.carried && `${c.carried} dibawa`, c.disputed && `${c.disputed} dilaporkan`, c.dropped && `${c.dropped} tidak jadi`].filter(Boolean);
  return html`<div class="card pad col" style="gap:6px">
    <div class="row between"><strong style="font-size:17px">${c.delivered} dari ${c.owed} item diantar</strong>${c.outstanding ? html`<span class="st st-late">${c.outstanding} belum selesai</span>` : html`<span class="st st-DELIVERED">Semua sudah diantar</span>`}</div>
    ${parts.length ? html`<span class="small muted">${parts.join(' · ')}</span>` : ''}
    ${data.outstanding.length ? html`<ul class="list">${data.outstanding.map((i) => html`<li class="row between"><span><strong>${i.name} ×${i.qty}</strong> <span class="small muted">· ${i.display_no}</span></span>
      <span class="small"><span class="st st-${i.state}">${label(i.state, 'waiter')}</span>${i.state === 'PICKED_UP' && i.picked_up_by_name ? ` · ${i.picked_up_by_name}` : ''}${i.since ? ` · sejak ${clock(i.since)}` : ''}</span></li>`)}</ul>` : ''}
  </div>`;
}
async function tableSheet(tableId) {
  let data;
  try { data = await api.get(`/api/tables/${tableId}/sheet`); } catch (e) { toast(ERROR_TEXT(e), 'bad'); return; }
  const t = data.table;
  const s = data.session;
  const actions = [{ label: 'Tutup', value: null }];
  if (t.occupancy === 'VACANT' || t.occupancy === 'RESERVED') actions.push({ label: 'Buka meja', kind: 'primary', value: 'open' });
  if (t.occupancy === 'OCCUPIED' && s) actions.push({ label: 'Perpanjang sesi', kind: s.state === 'EXPIRED' ? 'primary' : '', value: 'extend' });
  if (t.occupancy === 'OCCUPIED' && s?.state !== 'EXPIRED') actions.push({ label: 'Pesanan manual', value: 'order' });
  if (t.occupancy === 'OCCUPIED') actions.push({ label: 'Tutup meja', kind: 'danger', value: 'close' });
  if (t.occupancy === 'CLEANING') actions.push({ label: 'Selesai dibersihkan', kind: 'primary', value: 'cleaned' });
  const r = await sheet({
    title: `Meja ${t.label} · ${OCCUPANCY_LABEL[t.occupancy]}`, wide: true,
    body: html`${s ? html`<p class="sub" style="margin:0">${s.guests} tamu · dibuka ${when(s.opened_at)} · ${s.state === 'EXPIRED' ? html`<strong style="color:var(--late-soft-fg)">sesi habis ${when(s.expires_at)}</strong>` : `sesi berlaku sampai ${when(s.expires_at)}`}</p>
        ${s.state === 'EXPIRED' ? html`<div class="note warn">${icon('alert')}<span>Tamu tidak bisa memesan lagi. <strong>Perpanjang sesi</strong> agar tamu memesan dari HP yang sama dan semua pesanan tetap di satu tagihan. Tutup meja hanya bila tamu sudah selesai.</span></div>` : ''}`
      : html`<p class="sub" style="margin:0">Tidak ada sesi aktif.</p>`}
      ${completionBlock(data)}
      ${data.orders.length ? data.orders.map((o) => html`<div class="card"><div class="row between" style="padding:10px 14px;border-bottom:1px solid var(--line-2)"><strong class="mono">${o.display_no}</strong>
          <span class="small muted">${clock(o.submitted_at)} · ${o.source === 'STAFF' ? 'pelayan' : 'pelanggan'} · ${ORDER_STATUS_LABEL[o.status] || o.status}</span></div>
        <ul class="list">${o.items.map((i) => html`<li class="row between"><span class="col" style="gap:0"><strong>${i.name} ×${i.qty}</strong><span class="small muted">${[i.options_text, i.note, i.closed_reason].filter(Boolean).join(' · ')}</span></span>
          <span class="row"><span class="st st-${i.state}">${label(i.state, 'waiter')}</span>${i.state === 'SUBMITTED' ? html`<button type="button" class="btn" data-cancel-item="${i.id}" data-v="${i.version}">Batalkan</button>` : ''}</span></li>`)}</ul></div>`)
    : (s ? html`<p class="empty">Belum ada pesanan.</p>` : '')}
      ${data.bill && data.bill.total ? html`<div class="card col" style="padding:12px 14px"><div class="row between"><span class="sub">Total meja</span><strong>${rp(data.bill.total)}</strong></div>
        <div class="row between"><span class="sub">Dibayar (dicatat kasir)</span><strong>${rp(data.bill.paid)}</strong></div>
        <div class="row between"><span class="sub">Status</span><strong>${{ NONE: '–', UNPAID: 'Belum dibayar', PARTIAL: 'Sebagian', PAID: 'Lunas' }[data.bill.payment_status]}</strong></div></div>` : ''}`,
    actions,
    onOpen: (d) => d.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-cancel-item]');
      if (!b) return;
      const rr = await sheet({ title: 'Batalkan item', body: html`<div class="field"><label for="cx">Alasan</label><input class="input" id="cx" name="reason" minlength="3" maxlength="100" required></div>`,
        actions: [{ label: 'Kembali', value: null }, { label: 'Batalkan item', kind: 'danger-fill', value: 'ok', submit: true }] });
      if (!rr) return;
      try { await api.post(`/api/items/${b.dataset.cancelItem}/cancel`, { version: Number(b.dataset.v), reason: rr.data.reason }); toast('Item dibatalkan.', 'good'); b.closest('li').querySelector('.st').textContent = 'Dibatalkan'; b.remove(); load(); }
      catch (ex) { toast(ex.code === 'ILLEGAL_TRANSITION' || ex.code === 'VERSION_CONFLICT' ? 'Dapur sudah menerima item ini. Pembatalan perlu manajer (void).' : ERROR_TEXT(ex), 'bad'); }
    }),
  });
  if (r === 'open') return openTable(t);
  if (r === 'close') return closeTable(t);
  if (r === 'cleaned') {
    try { await api.post(`/api/tables/${t.id}/cleaned`, {}); toast(`Meja ${t.label} siap dipakai.`, 'good'); } catch (e) { toast(ERROR_TEXT(e), 'bad'); }
    return load();
  }
  if (r === 'order') return manualOrder(t.id);
  if (r === 'extend') return extendSession(t, s);
  return undefined;
}

async function extendSession(t, s) {
  if (!online()) { toast('Memperpanjang sesi butuh koneksi.', 'bad'); return; }
  await sheet({
    title: `Perpanjang sesi Meja ${t.label}`,
    body: html`<p style="margin:0">${s.state === 'EXPIRED' ? `Sesi habis pukul ${clock(s.expires_at)}.` : `Sesi berlaku sampai ${clock(s.expires_at)}.`} Pesanan dan tagihan tetap satu; HP tamu langsung bisa memesan lagi.</p>
      <div class="field"><label for="xh">Tambah waktu</label><select class="input" id="xh" name="hours">${[1, 2, 3, 4].map((h) => html`<option value="${h}" ${h === 2 ? raw('selected') : ''}>${h} jam</option>`)}</select></div>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Perpanjang', kind: 'primary', value: 'ok', submit: true }],
    onSubmit: async (_v, d) => {
      const r = await api.post(`/api/tables/${t.id}/extend`, { hours: Number(d.hours) });
      toast(`Sesi Meja ${r.table} diperpanjang sampai ${clock(r.expires_at)}.`, 'good');
      load();
    },
  });
}

async function openTable(t) {
  if (!online()) { toast('Membuka meja butuh koneksi.', 'bad'); return; }
  await sheet({
    title: `Buka Meja ${t.label}`,
    body: html`<div class="field"><label for="gn">Jumlah tamu</label><input class="input" id="gn" name="guests" type="number" min="1" max="50" value="2" required></div>
      <p class="small muted" style="margin:0">Setelah dibuka, tamu memindai QR di meja untuk memesan. Keranjang mereka mulai kosong.</p>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Buka meja', kind: 'primary', value: 'ok', submit: true }],
    onSubmit: async (_v, d) => { await api.post(`/api/tables/${t.id}/open`, { guests: Number(d.guests) }); toast(`Meja ${t.label} dibuka.`, 'good'); load(); },
  });
}

async function closeTable(t) {
  const isManager = ['MANAGER', 'OWNER'].includes(S.me.role);
  try {
    if (!(await confirmSheet(`Tutup Meja ${t.label}?`, 'Pelanggan tidak bisa memesan lagi dari sesi ini.', 'Tutup meja', 'danger-fill'))) return;
    const r = await api.post(`/api/tables/${t.id}/close`, {});
    toast(`Meja ${t.label} ditutup${r.occupancy === 'CLEANING' ? ' · perlu dibersihkan' : ''}.`, 'good');
  } catch (e) {
    if (e.code !== 'CLOSE_BLOCKED') { toast(ERROR_TEXT(e), 'bad'); return; }
    if (!isManager) { await sheet({ title: 'Belum bisa ditutup', body: html`<p style="margin:0">${e.message}</p><p class="small muted" style="margin:0">Selesaikan item / pembayaran, atau minta manajer menutup paksa.</p>` }); return; }
    await sheet({
      title: 'Tutup paksa (manajer)',
      body: html`<div class="note warn">${icon('alert')}<span>${e.message}</span></div>
        <div class="field"><label for="or">Alasan</label><input class="input" id="or" name="override_reason" minlength="5" maxlength="200" required></div>
        <div class="field"><label for="op">PIN Anda</label><input class="input mono" id="op" name="pin" type="password" inputmode="numeric" maxlength="6" required></div>`,
      actions: [{ label: 'Batal', value: null }, { label: 'Tutup paksa', kind: 'danger-fill', value: 'ok', submit: true }],
      onSubmit: async (_v, d) => { await api.post(`/api/tables/${t.id}/close`, { override_reason: d.override_reason, pin: d.pin }); toast(`Meja ${t.label} ditutup paksa. Tercatat di audit.`, 'warn'); },
    });
  }
  load();
}

// ---------------------------------------------------------------- assisted order (guests without phones)
async function manualOrder(tableId) {
  if (!online()) { toast('Pesanan manual butuh koneksi.', 'bad'); return; }
  let menu;
  try { menu = await api.get('/api/menu'); } catch (e) { toast(ERROR_TEXT(e), 'bad'); return; }
  const occupied = S.board.tables.filter((t) => t.occupancy === 'OCCUPIED' && t.session);
  if (!occupied.length) { toast('Belum ada meja terisi. Buka meja dulu.', 'warn'); return; }
  const mem = new Map();
  const cart = new Cart({ getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) }, 'staff');
  const avail = menu.items.filter((m) => m.available);
  const requestKey = newKey(); // one request id for this order, reused on every retry
  await sheet({
    title: 'Pesanan manual', wide: true,
    body: html`<div class="field"><label for="mt">Meja</label><select class="input" id="mt" name="table" required>${occupied.map((t) => html`<option value="${t.session.id}" ${t.id === tableId ? raw('selected') : ''}>Meja ${t.label} · ${t.session.guests} tamu</option>`)}</select></div>
      <div class="card pad col"><div class="field"><label for="mi">Menu</label><select class="input" id="mi" data-mi>${avail.map((m) => html`<option value="${m.id}">${m.name} · ${rp(m.base_price)}</option>`)}</select></div>
        <div data-opts class="col"></div>
        <div class="row between"><div class="stepper"><button type="button" data-q="-1" aria-label="Kurangi">${icon('minus', 'sm')}</button><output data-qv>1</output><button type="button" class="plus" data-q="1" aria-label="Tambah">${icon('plus', 'sm')}</button></div>
          <button type="button" class="btn primary" data-addline>Tambah ke pesanan</button></div>
        <input class="input" data-note maxlength="100" placeholder="Catatan untuk dapur (opsional)" aria-label="Catatan untuk dapur"></div>
      <div data-lines></div>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Kirim ke dapur', kind: 'primary', value: 'ok', submit: true }],
    onOpen: (d) => {
      let qty = 1;
      const item = () => avail.find((m) => m.id === d.querySelector('[data-mi]').value);
      const paintOpts = () => {
        const m = item();
        const defs = defaultOptionIds(m);
        d.querySelector('[data-opts]').innerHTML = String(html`${m.groups.map((g) => html`<fieldset class="col" style="border:0;padding:0;margin:0"><legend class="label">${g.name}${g.min_select ? ' (wajib)' : ''}</legend>
          ${g.options.map((o) => html`<label class="opt"><input type="${g.max_select === 1 ? 'radio' : 'checkbox'}" name="mo-${g.id}" value="${o.id}" ${defs.includes(o.id) ? raw('checked') : ''}><span class="grow">${o.name}</span><span class="small">${adjustmentText(m.base_price, o, menu.rounding_unit)}</span></label>`)}</fieldset>`)}`);
      };
      const paintLines = () => {
        const p = cart.priced(menu, menu.rounding_unit);
        d.querySelector('[data-lines]').innerHTML = String(p.lines.length ? html`<ul class="list card">${p.lines.map((l) => html`<li class="row between"><span><strong>${l.name} ×${l.qty}</strong> <span class="small muted">${(l.options || []).map((o) => o.name).join(' · ')}${l.note ? ' · ' + l.note : ''}</span></span>
            <span class="row"><strong>${rp(l.line_total)}</strong><button type="button" class="btn icon-only" data-rm="${l.key}" aria-label="Hapus ${l.name}">${icon('trash', 'sm')}</button></span></li>`)}
          <li class="row between"><strong>Subtotal</strong><strong>${rp(p.subtotal)}</strong></li></ul>` : html`<p class="empty">Belum ada item. Pilih menu lalu “Tambah ke pesanan”.</p>`);
      };
      paintOpts(); paintLines();
      d.querySelector('[data-mi]').addEventListener('change', paintOpts);
      d.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        if (b.dataset.q) { qty = Math.min(20, Math.max(1, qty + Number(b.dataset.q))); d.querySelector('[data-qv]').textContent = qty; }
        if (b.hasAttribute('data-addline')) {
          const m = item();
          const ids = [...d.querySelectorAll('[data-opts] input:checked')].map((x) => x.value);
          const errs = selectionErrors(m, ids);
          if (errs.length) { toast(`Lengkapi pilihan ${m.name}.`, 'warn'); return; }
          cart.add(m.id, ids, qty, d.querySelector('[data-note]').value);
          toast(`${m.name} ×${qty} · ${rp(priceLine(m, ids, qty, menu.rounding_unit).line_total)}`, 'good', 2000);
          qty = 1; d.querySelector('[data-qv]').textContent = 1; d.querySelector('[data-note]').value = '';
          paintLines();
        }
        if (b.dataset.rm) { cart.remove(b.dataset.rm); paintLines(); }
      });
    },
    onSubmit: async (_v, d) => {
      if (cart.isEmpty) throw new Error('Tambahkan minimal satu item.');
      const lines = cart.lines.map((l) => ({ menu_item_id: l.menu_item_id, option_ids: l.option_ids, qty: l.qty, note: l.note || undefined }));
      const table_label = occupied.find((t) => t.session.id === d.table)?.label || '?';
      try {
        await sendManual({ key: requestKey, body: { session_id: d.table, lines }, table_label, at: Date.now() });
      } catch (e) {
        if (e.code === 'POSSIBLE_DUPLICATE' && (await confirmSheet('Pesanan sama baru dikirim', e.message, 'Kirim lagi'))) {
          await sendManual({ key: newKey(), body: { session_id: d.table, lines, confirm_duplicate: true }, table_label, at: Date.now() });
        } else throw e;
      }
      load();
    },
  });
}

main();
