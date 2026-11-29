// Manager console (/manajer). Every number is computed by the server from the same records the other
// screens use; every change is validated and written to the audit log by the server.
import { INCIDENT_KIND_LABEL, INCIDENT_STATE_LABEL, ORDER_STATUS_LABEL, OCCUPANCY_LABEL, REQUEST_KIND_LABEL, label, fmtDuration } from '/shared/model.js';
import { pct } from '/shared/pricing.js';
import { html, raw, icon, rp, clock, clockS, initials, serverClock, startStaff, startHeartbeat, connectLive, debounce, toast, busy, sheet, confirmSheet, store, ERROR_TEXT } from '/js/lib.js';

const app = document.getElementById('app');
const ROLE = { WAITER: 'Pelayan', COOK: 'Koki', CASHIER: 'Kasir', MANAGER: 'Manajer', OWNER: 'Pemilik' };
const S = { tab: null, ops: null, cfg: null, orders: null, audit: null, me: null, live: 'connecting', orderFilter: { table: '', status: '' }, recap: null, recapFilter: { date: '', from: '', to: '' },
  workload: null, insights: null, interventions: null, insightFilter: { date: '', days: '7', from: '', to: '' } };
let api; let logout;
// /kasir is the same console limited to orders and payments, with its own sign-in so it can stay
// open next to a manager session in the same browser.
const CASHIER_PAGE = location.pathname.startsWith('/kasir');
const TAB_KEY = CASHIER_PAGE ? 'tt.kasir.tab' : 'tt.mgr.tab';
const isMgr = () => ['MANAGER', 'OWNER'].includes(S.me.role);
const TABS = () => (isMgr() && !CASHIER_PAGE
  ? [['ops', 'Operasional'], ['incidents', 'Insiden'], ['staff_tasks', 'Tugas & staf'], ['orders', 'Pesanan & bayar'], ['recap', 'Rekap layanan'], ['insights', 'Wawasan'], ['menu', 'Menu & harga'], ['tables', 'Meja & stasiun'], ['staff', 'Staf & perangkat'], ['settings', 'Pengaturan'], ['audit', 'Audit']]
  : [['orders', 'Pesanan & bayar']]);

async function main() {
  ({ api, me: S.me, logout } = await startStaff(app, CASHIER_PAGE
    ? { key: 'cashier', title: 'Kasir', subtitle: 'Masuk dengan akun kasir untuk melihat tagihan dan mencatat pembayaran.', allowed: ['CASHIER', 'MANAGER', 'OWNER'] }
    : { key: 'manager', title: 'Konsol manajer', subtitle: 'Masuk sebagai manajer, pemilik, atau kasir.', allowed: ['MANAGER', 'OWNER', 'CASHIER'] }));
  S.tab = store.get(TAB_KEY) && TABS().some(([k]) => k === store.get(TAB_KEY)) ? store.get(TAB_KEY) : TABS()[0][0];
  startHeartbeat(api);
  await load();
  connectLive({
    getToken: () => store.get(CASHIER_PAGE ? 'tt.staff.cashier' : 'tt.staff.manager'),
    onStatus: (s) => { S.live = s; paintConn(); if (s === 'auth') location.reload(); },
    onChange: debounce(() => load(true), 400),
  });
  setInterval(() => { const c = app.querySelector('[data-clock]'); if (c) c.textContent = clock(serverClock.now()); }, 1000);
}

async function load(fromEvent = false) {
  try {
    if (isMgr()) S.ops = await api.get('/api/manager/ops');
    if (['menu', 'tables', 'staff', 'settings'].includes(S.tab) && (!fromEvent || !app.querySelector('dialog[open]'))) S.cfg = await api.get('/api/admin/config');
    if (S.tab === 'orders') {
      [S.orders, S.openBills] = await Promise.all([
        api.get('/api/orders?' + new URLSearchParams(Object.entries(S.orderFilter).filter(([, v]) => v))),
        api.get('/api/bills/open'),
      ]);
    }
    if (S.tab === 'audit' && !fromEvent) S.audit = await api.get('/api/admin/audit?limit=100');
    if (S.tab === 'recap' && !fromEvent) S.recap = await api.get('/api/reports/service?' + new URLSearchParams(Object.entries(S.recapFilter).filter(([, v]) => v)));
    if (S.tab === 'staff_tasks') S.workload = await api.get('/api/staff/workload');
    if (S.tab === 'insights' && !fromEvent) {
      [S.insights, S.interventions] = await Promise.all([api.get('/api/insights?' + new URLSearchParams(Object.entries(S.insightFilter).filter(([, v]) => v))), api.get('/api/interventions')]);
    }
    // The recap and insights are snapshots: live events must not wipe a half-typed filter. "Terapkan" refreshes them.
    if (fromEvent && (S.tab === 'recap' || S.tab === 'insights' || app.querySelector('dialog[open]'))) { paintHeaderOnly(); return; }
    render();
  } catch (e) { toast(ERROR_TEXT(e), 'bad'); }
}

function header() {
  const name = S.ops?.restaurant || '';
  return html`${S.ops?.mode === 'DEMO' ? html`<div class="banner demo">MODE DEMO · data latihan, terpisah dari restoran sungguhan</div>` : ''}
  <header class="topbar"><div class="brand"><span class="brand-mark">${icon('brand')}</span><span class="brand-name">TableTrack</span><span class="role-pill">${ROLE[S.me.role]}</span><span class="sub">${name}</span></div>
    <div class="row" style="gap:14px"><span class="conn" data-conn></span><span class="mono" style="font-weight:700;font-size:17px" data-clock>${clock(serverClock.now())}</span>
      <span class="row"><span class="avatar">${initials(S.me.name)}</span><strong>${S.me.name}</strong></span><button type="button" class="btn icon-only" data-logout aria-label="Keluar">${icon('logout')}</button></div></header>
  <nav class="m-nav" aria-label="Bagian">${TABS().map(([k, l]) => html`<button type="button" data-tab="${k}" aria-pressed="${S.tab === k}">${l}${k === 'incidents' && S.ops?.kpis.open_incidents ? ` (${S.ops.kpis.open_incidents})` : ''}</button>`)}</nav>`;
}
function paintConn() { const el = app.querySelector('[data-conn]'); if (el) el.innerHTML = String(S.live === 'online' ? html`<span class="dot ok"></span>Langsung` : html`<span class="dot bad"></span>Menyambung…`); }
function paintHeaderOnly() { const n = app.querySelector('.m-nav'); if (n) n.outerHTML = String(html`<nav class="m-nav" aria-label="Bagian">${TABS().map(([k, l]) => html`<button type="button" data-tab="${k}" aria-pressed="${S.tab === k}">${l}${k === 'incidents' && S.ops?.kpis.open_incidents ? ` (${S.ops.kpis.open_incidents})` : ''}</button>`)}</nav>`); }

function render() {
  const body = { ops: opsView, incidents: incidentsView, staff_tasks: staffTasksView, orders: ordersView, recap: recapView, insights: insightsView, menu: menuView, tables: tablesView, staff: staffView, settings: settingsView, audit: auditView }[S.tab]();
  app.innerHTML = String(html`${header()}<main class="m-main">${body}</main>`);
  paintConn();
}

// ---------------------------------------------------------------- M1 operations
function kpi(k, v, d, bad = false) { return html`<div class="kpi ${bad ? 'bad' : ''}"><span class="k">${k}</span><span class="v">${v}</span><span class="d">${d}</span></div>`; }
function opsView() {
  const o = S.ops; const k = o.kpis;
  const stage = k.late_by_stage;
  return html`
  ${!o.charges_configured ? html`<div class="note warn">${icon('alert')}<span>Pajak dan biaya layanan belum diatur. Tagihan saat ini tanpa pajak/layanan. <button type="button" class="btn" data-tab="settings">Atur sekarang</button></span></div>` : ''}
  <section class="m-kpis" aria-label="Indikator operasional">
    ${kpi('Pesanan aktif', k.active_orders, 'Pesanan dengan item belum selesai diantar (termasuk laporan item).')}
    ${kpi('Item terlambat', k.late_items, `Lewat target · terima ${stage.ack} · siap ${stage.ready} · ambil ${stage.pickup} · antar ${stage.delivery}`, k.late_items > 0)}
    ${kpi('Belum diterima dapur', k.unack_tickets, k.unack_oldest_sec != null ? `Tiket menunggu · terlama ${fmtDuration(k.unack_oldest_sec)}` : 'Tiket menunggu tombol Terima.', stage.ack > 0)}
    ${kpi('Siap belum diambil', k.ready_items, k.ready_oldest_sec != null ? `Item di pass · terlama ${fmtDuration(k.ready_oldest_sec)}` : 'Item di pass menunggu pelayan.')}
    ${kpi('Meja terisi', `${k.occupied_tables}/${k.tables}`, 'Meja dengan sesi aktif.')}
    ${kpi('Permintaan meja', k.open_requests, 'Panggilan pelayan / alat makan / tagihan yang belum selesai.')}
    ${kpi('Insiden terbuka', k.open_incidents, `Baru ${k.incidents_by_state.NEW} · diakui ${k.incidents_by_state.ACKNOWLEDGED} · ditugaskan ${k.incidents_by_state.ASSIGNED} · eskalasi ${k.incidents_by_state.ESCALATED}`, k.incidents_by_state.NEW > 0)}
    ${kpi('Perangkat terputus', `${k.devices_disconnected}/${k.devices_monitored}`, 'Tablet dapur & TV yang dipantau, tanpa sinyal > 60 dtk.', k.devices_disconnected > 0)}
    ${kpi('Pesanan hari ini', k.orders_today, `Selesai diantar ${k.orders_fulfilled_today} · dibatalkan ${k.orders_cancelled_today} · tanggal bisnis ${o.business_date}`)}
    ${k.tasks ? kpi('Tugas terbuka', k.tasks.open, `Belum diambil ${k.tasks.unclaimed} · mendesak ${k.tasks.high}. Dibuat otomatis saat makanan berisiko terlupa.`, k.tasks.high > 0) : ''}
  </section>
  ${attentionView()}
  ${o.tasks ? tasksView() : ''}
  <div class="m-two">
    <section class="panel m-sec"><h2>Stasiun dapur</h2><div class="m-scroll"><table class="data"><thead><tr><th>Stasiun</th><th>Belum diterima</th><th>Antre</th><th>Diproses</th><th>Siap</th><th>Terlambat</th><th>Beban</th><th>Berisiko</th><th>Target siap</th></tr></thead>
      <tbody>${o.stations.map((s) => { const L = o.kitchen?.load.find((x) => x.code === s.code); return html`<tr><td><strong>${s.name}</strong><br><span class="tiny muted">${s.code} · ${s.display_group}</span></td><td>${s.unack}</td><td>${s.queued}</td><td>${s.preparing}</td><td>${s.ready}</td>
        <td>${s.kitchen_late ? html`<span class="late-flag">${s.kitchen_late}</span>` : 0}</td>
        <td>${L ? (L.capacity ? html`<span class="${L.status === 'OVER' ? 'late-flag' : ''}">${L.open}/${L.capacity} · ${{ OVER: 'penuh', NEAR: 'hampir penuh', OK: 'aman' }[L.status]}</span>` : html`<span class="tiny muted">${L.open} terbuka · kapasitas belum diatur</span>`) : '–'}
          ${L?.est_work_sec ? html`<br><span class="tiny muted">±${fmtDuration(L.est_work_sec)} kerja${L.unknown_items ? `, ${L.unknown_items} tanpa estimasi` : ''}</span>` : ''}</td>
        <td>${L?.at_risk || 0}</td><td>${fmtDuration(s.ready_target_sec)}</td></tr>`; })}</tbody></table></div>
      ${o.kitchen ? html`<p class="tiny muted" style="margin:8px 0 0">Skor prioritas dapur = ${o.kitchen.weights.age} × waktu terpakai + ${o.kitchen.weights.risk} × risiko lewat target + ${o.kitchen.weights.queue} × beban stasiun + ${o.kitchen.weights.dep} × ditunggu menu lain. Bobot diatur di Pengaturan.</p>` : ''}</section>
    <section class="panel m-sec"><h2>Insiden terbuka</h2>${o.incidents.length ? html`<ul class="list">${o.incidents.slice(0, 8).map((i) => html`<li class="row between"><span class="col" style="gap:0"><span><span class="chip sev-${i.severity}">${i.severity}</span> <strong>${i.title}</strong></span>
      <span class="tiny muted">${i.display_no} · ${INCIDENT_STATE_LABEL[i.state]} · ${clock(i.opened_at)}${i.owner_name ? ' · ' + i.owner_name : ''}</span></span><button type="button" class="btn" data-incident="${i.id}">Buka</button></li>`)}</ul>` : html`<p class="empty">Tidak ada insiden terbuka.</p>`}</section>
  </div>
  <div class="m-two">
    <section class="panel m-sec"><h2>Meja</h2><div class="m-grid2">${o.tables.map((t) => html`<div class="card pad col" style="gap:2px;${t.late ? 'border:2px solid var(--late)' : ''}"><strong style="font-size:18px">Meja ${t.label}</strong>
      <span class="small muted">${OCCUPANCY_LABEL[t.occupancy]} · ${t.zone_name || ''}</span><span class="small">${t.kitchen} dapur · ${t.ready} siap · ${t.carried} dibawa${t.late ? html` · <strong style="color:var(--late)">${t.late} terlambat</strong>` : ''}</span></div>`)}</div></section>
    <section class="panel m-sec"><h2>Perangkat</h2><ul class="list">${o.devices.map((d) => html`<li class="row between"><span class="col" style="gap:0"><strong>${d.name}</strong><span class="tiny muted">${d.kind}${d.staff_name ? ' · ' + d.staff_name : ''}${d.monitored ? ' · dipantau' : ''}</span></span>
      <span class="conn"><span class="dot ${d.connection === 'CONNECTED' ? 'ok' : d.connection === 'UNSTABLE' ? 'warn' : 'bad'}"></span>${{ CONNECTED: 'Terhubung', UNSTABLE: 'Tidak stabil', DISCONNECTED: d.last_seen_at ? 'Terputus · ' + clock(d.last_seen_at) : 'Belum pernah tersambung' }[d.connection]}</span></li>`)}</ul></section>
  </div>
  <section class="panel m-sec"><h2>Aktivitas terbaru</h2><ul class="list">${o.recent.map((a) => html`<li class="small"><span class="mono">${clockS(a.at)}</span> · <strong>${a.actor_name || a.actor_role}</strong> · ${a.action}${a.reason ? ' · ' + a.reason : ''}</li>`)}</ul></section>`;
}

// ---------------------------------------------------------------- guardian tasks
const TASK_KIND = { PICKUP_OVERDUE: 'Terlambat diambil', DELIVERY_OVERDUE: 'Terlambat diantar', ITEM_LEFT_BEHIND: 'Item tertinggal', REPEATED_MISSING: 'Laporan berulang',
  DELAY_RISK: 'Risiko terlambat', STATION_OVERLOAD: 'Stasiun penuh', ASSIST_REQUEST: 'Permintaan tamu', SOLDOUT_FOLLOWUP: 'Kabari menu habis', TABLE_CLEANING: 'Bersihkan meja', MISSING_INVESTIGATION: 'Cek laporan item' };
const sinceDue = (ms) => fmtDuration(Math.max(0, (serverClock.now() - ms) / 1000));
const TASK_ACTION = { CREATE: 'Dibuat', ESCALATE: 'Naik ke mendesak', CLAIM: 'Diambil', RELEASE: 'Dilepas', ASSIGN: 'Dialihkan', PRIORITY: 'Prioritas diubah',
  DONE: 'Selesai', AUTO_CLOSE: 'Selesai otomatis', CANCEL: 'Dibatalkan', ACK: 'Dikonfirmasi', ESCALATE_MANAGER: 'Diteruskan ke manajer' };
function assignee(t) {
  if (t.assigned_name) {
    return html`${t.assigned_name}${t.assigned_by_system ? html`<br><span class="tiny muted">otomatis (yang membawa)</span>` : t.assigned_by_name && t.assigned_by_name !== t.assigned_name ? html`<br><span class="tiny muted">oleh ${t.assigned_by_name}</span>` : ''}${t.awaiting_ack ? html`<br><span class="tiny" style="color:var(--late-soft-fg)">belum dikonfirmasi</span>` : ''}`;
  }
  const rec = t.recommended?.best;
  return html`<span class="muted">Belum diambil</span>${rec ? html`<br><span class="tiny">Saran: <strong>${rec.name}</strong> · ${rec.reasons.slice(0, 2).join(', ')}</span>
    <br><button type="button" class="btn" style="min-height:34px;margin-top:4px" data-task-assign="${t.id}" data-staff="${rec.staff_id}" data-v="${t.version}">Tugaskan ke ${rec.name}</button>` : t.recommended?.all_full ? html`<br><span class="tiny" style="color:var(--late-soft-fg)">Semua staf yang cocok sedang penuh</span>` : ''}`;
}
function tasksView(list = S.ops.tasks || [], title = 'Tugas terbuka') {
  return html`<section class="panel m-sec"><h2>${title} <span class="pill count">${list.length}</span></h2>
    ${list.length ? html`<div class="m-scroll"><table class="data"><thead><tr><th>No.</th><th>Jenis</th><th>Tugas</th><th>Ditangani / saran</th><th>Lewat batas</th><th></th></tr></thead><tbody>
      ${list.map((t) => html`<tr><td class="mono">${t.display_no}${t.priority === 'HIGH' ? html`<br><span class="chip sev-HIGH">Mendesak</span>` : ''}</td><td>${TASK_KIND[t.kind] || t.kind}${t.escalated_at ? html`<br><span class="tiny muted">diteruskan ke manajer</span>` : ''}</td>
        <td><strong>${t.title}</strong>${t.detail ? html`<br><span class="small muted">${t.detail}</span>` : ''}</td>
        <td>${assignee(t)}</td>
        <td class="mono">${sinceDue(t.due_at)}</td><td><button type="button" class="btn primary" data-task="${t.id}">Kelola</button></td></tr>`)}</tbody></table></div>`
    : html`<p class="empty">Tidak ada tugas terbuka. Tugas muncul sendiri saat makanan berisiko terlupa atau terlambat, saat stasiun penuh, dan untuk permintaan tamu, kabar menu habis, meja yang perlu dibersihkan dan laporan item belum diterima.</p>`}</section>`;
}

/** What needs a manager now, most serious first, each with the reason and where to act. */
function attentionView() {
  const o = S.ops; const k = o.kpis; const kit = o.kitchen;
  if (!kit) return '';
  const list = [];
  const taskedStations = new Set((o.tasks || []).filter((t) => t.kind === 'STATION_OVERLOAD').map((t) => t.station_id));
  for (const L of kit.load.filter((x) => (x.status === 'OVER' || x.status === 'NEAR') && !taskedStations.has(x.station_id))) {
    list.push({ lv: L.status === 'OVER' ? 3 : 2, text: `Stasiun ${L.name} ${L.status === 'OVER' ? 'penuh' : 'hampir penuh'} (${L.open}/${L.capacity})`, why: `${L.queued} antre, ${L.preparing} dimasak, ${L.at_risk} berisiko lewat target` });
  }
  for (const i of kit.at_risk.filter((x) => x.priority.at_risk).slice(0, 4)) list.push({ lv: 2, text: `${i.name} ×${i.qty} Meja ${i.table_label} berisiko terlambat (${i.station_name})`, why: i.priority.reasons.slice(0, 3).join(' · ') });
  for (const t of (o.tasks || []).filter((x) => x.state === 'OPEN' && x.priority === 'HIGH').slice(0, 4)) {
    list.push({ lv: 3, text: `${t.display_no} belum diambil: ${t.title}`, why: t.recommended?.best ? `Saran: ${t.recommended.best.name} (${t.recommended.best.reasons.slice(0, 2).join(', ')})` : 'Tidak ada staf yang cocok dan tersedia', task: t.id });
  }
  if (k.tasks?.awaiting_ack) list.push({ lv: 1, text: `${k.tasks.awaiting_ack} tugas belum dikonfirmasi penanggung jawabnya`, why: 'Tugas yang diberikan sistem atau manajer, belum ditekan "Oke".', tab: 'staff_tasks' });
  if (k.recommendations_new) list.push({ lv: 1, text: `${k.recommendations_new} rekomendasi baru dari data layanan`, why: 'Berdasarkan waktu yang tercatat; buka untuk melihat buktinya.', tab: 'insights' });
  list.sort((a, b) => b.lv - a.lv);
  return html`<section class="panel m-sec"><h2>Perlu perhatian sekarang <span class="pill count">${list.length}</span></h2>
    ${list.length ? html`<ul class="list">${list.map((x) => html`<li class="row between" style="align-items:flex-start"><span class="col" style="gap:2px"><strong ${x.lv === 3 ? raw('style="color:var(--late)"') : ''}>${x.text}</strong><span class="small muted">${x.why}</span></span>
      ${x.task ? html`<button type="button" class="btn" data-task="${x.task}">Kelola</button>` : x.tab ? html`<button type="button" class="btn" data-tab="${x.tab}">Buka</button>` : ''}</li>`)}</ul>`
    : html`<p class="empty">Tidak ada yang mendesak: tidak ada stasiun penuh, item berisiko, atau tugas mendesak yang belum diambil.</p>`}</section>`;
}

// ---------------------------------------------------------------- staff tasks and workload
function staffTasksView() {
  const w = S.workload;
  if (!w) return html`<p class="empty">Memuat…</p>`;
  return html`
  <section class="panel m-sec"><h2>Beban kerja staf</h2>
    <p class="small muted" style="margin:-4px 0 10px">Bukan peringkat. Tugas yang lama bisa berarti tugasnya sulit, zonanya ramai, atau dapurnya lambat. Batas ${w.limit} tugas aktif per orang (Pengaturan). "Online" = perangkatnya terhubung dalam 2 menit terakhir; lokasi tidak diketahui.</p>
    <div class="m-scroll"><table class="data"><thead><tr><th>Nama</th><th>Peran</th><th>Zona</th><th>Online</th><th>Tugas aktif</th><th>Lewat batas</th><th>Belum dikonfirmasi</th><th>Jenis tugas</th></tr></thead><tbody>
    ${w.people.map((p) => html`<tr><td><strong>${p.name}</strong></td><td>${ROLE[p.role]}</td><td>${p.zone_name || 'Semua'}</td><td>${p.online ? html`<span class="dot ok"></span> ya` : html`<span class="muted">tidak</span>`}</td>
      <td>${p.active}${p.full ? html` <span class="chip sev-MEDIUM">batas</span>` : ''}</td><td>${p.overdue}</td><td>${p.awaiting_ack}</td><td class="small">${p.kinds.map((k) => TASK_KIND[k] || k).join(', ') || '–'}</td></tr>`)}</tbody></table></div></section>
  <section class="panel m-sec"><h2>Per zona</h2>
    <div class="m-scroll"><table class="data"><thead><tr><th>Zona</th><th>Meja terisi</th><th>Item siap menunggu</th><th>Tugas terbuka</th><th>Belum diambil</th><th>Lewat batas</th><th>Pelayan online</th><th>Catatan</th></tr></thead><tbody>
    ${w.zones.map((z) => html`<tr><td><strong>${z.name}</strong></td><td>${z.occupied_tables}</td><td>${z.ready_waiting}</td><td>${z.open}</td><td>${z.unclaimed}</td><td>${z.overdue}</td><td>${z.waiters_online}/${z.waiters}</td>
      <td>${z.needs_help ? html`<strong style="color:var(--late)">Butuh bantuan.</strong> <span class="small">${z.note}</span>` : html`<span class="muted">–</span>`}</td></tr>`)}</tbody></table></div></section>
  ${tasksView(w.unclaimed, 'Belum diambil')}
  ${w.overdue.length ? tasksView(w.overdue, 'Lewat batas') : ''}
  ${w.awaiting_ack.length ? tasksView(w.awaiting_ack, 'Belum dikonfirmasi penanggung jawab') : ''}`;
}

async function taskSheet(id) {
  let t;
  try { t = await api.get('/api/tasks/' + id); } catch (e) { toast(ERROR_TEXT(e), 'bad'); return; }
  const open = ['OPEN', 'CLAIMED'].includes(t.state);
  const acts = [{ label: 'Tutup', value: null }];
  if (open) {
    if (t.can_claim) acts.push({ label: 'Saya tangani', value: 'claim' });
    acts.push({ label: 'Alihkan', value: 'assign' }, { label: t.priority === 'HIGH' ? 'Jadikan normal' : 'Jadikan mendesak', value: 'priority' });
    if (t.can_done) acts.push({ label: 'Selesai', kind: 'primary', value: 'done' });
    acts.push({ label: 'Batalkan', kind: 'danger', value: 'cancel' });
  }
  const r = await sheet({
    title: `${t.display_no} · ${TASK_KIND[t.kind] || t.kind}`, wide: true,
    body: html`<p style="margin:0"><strong>${t.title}</strong>${t.priority === 'HIGH' ? html` <span class="chip sev-HIGH">Mendesak</span>` : ''}</p>
      ${t.detail ? html`<p class="sub" style="margin:0">${t.detail}</p>` : ''}
      <p class="small" style="margin:0">${t.state === 'OPEN' ? 'Belum diambil siapa pun' : t.state === 'CLAIMED' ? `Ditangani ${t.assigned_name}` : t.state === 'DONE' ? `Selesai: ${t.outcome_note || ''}` : `Dibatalkan: ${t.outcome_note || ''}`} · batas terlewati ${clock(t.due_at)}${t.manual_done ? '' : ' · selesai sendiri saat item bergerak'}</p>
      ${t.state === 'OPEN' && t.recommended?.best ? html`<p class="small" style="margin:0">Saran penanggung jawab: <strong>${t.recommended.best.name}</strong> (${t.recommended.best.reasons.join(', ')}). Pilihan lain: ${t.recommended.alternatives.filter((a) => a.staff_id !== t.recommended.best.staff_id).map((a) => `${a.name} (${a.reasons.slice(0, 2).join(', ')})`).join('; ') || '–'}.</p>` : ''}
      ${t.last_confirmed ? html`<div class="note">${icon('info')}<span>Status terakhir yang terkonfirmasi: <strong>${label(t.last_confirmed.to_state, 'manager')}</strong> · ${clockS(t.last_confirmed.at)} · ${t.last_confirmed.actor_name || t.last_confirmed.actor_role}${t.last_confirmed.device_name ? ' · ' + t.last_confirmed.device_name : ''}</span></div>` : ''}
      <h3 style="margin:4px 0 0;font-size:16px">Riwayat tugas</h3>
      <ul class="list card">${t.events.map((e) => html`<li class="small"><span class="mono">${clockS(e.at)}</span> · ${e.actor_name || 'Sistem'} · <strong>${TASK_ACTION[e.action] || e.action}</strong>${e.action === 'PRIORITY' ? (e.note === 'HIGH' ? ' · mendesak' : ' · normal') : e.note ? ' · ' + e.note : ''}</li>`)}</ul>
      ${t.item_trail.length ? html`<h3 style="margin:4px 0 0;font-size:16px">Riwayat item</h3><ul class="list card">${t.item_trail.map((e) => html`<li class="small"><span class="mono">${clockS(e.at)}</span> · ${e.from_state || '–'} → <strong>${e.to_state}</strong> · ${e.actor_name || e.actor_role}${e.device_name ? ' · ' + e.device_name : ''}${e.reason ? ' · ' + e.reason : ''}</li>`)}</ul>` : ''}`,
    actions: acts,
  });
  if (!r) return;
  const body = { version: t.version };
  if (r === 'assign') {
    const staff = S.ops.staff.filter((s) => (t.eligible_role === 'MANAGER' ? ['MANAGER', 'OWNER'] : ['WAITER', 'MANAGER', 'OWNER']).includes(s.role));
    const f = await sheet({ title: `Alihkan ${t.display_no}`, body: html`<div class="field"><label for="ta">Ke staf</label><select class="input" id="ta" name="staff_id" required>
      ${staff.map((s) => html`<option value="${s.id}" ${s.id === t.assigned_to ? raw('selected') : ''}>${s.display_name} · ${ROLE[s.role]}</option>`)}</select></div>
      <p class="small muted" style="margin:0">Penanggung jawab lama tidak bisa lagi menyelesaikan tugas ini. Keputusan tercatat di audit.</p>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Alihkan', kind: 'primary', value: 'ok', submit: true }] });
    if (!f) return;
    body.staff_id = f.data.staff_id;
  }
  if (r === 'priority') body.priority = t.priority === 'HIGH' ? 'NORMAL' : 'HIGH';
  if (r === 'done' || r === 'cancel') {
    const f = await sheet({ title: r === 'done' ? `Selesaikan ${t.display_no}` : `Batalkan ${t.display_no}`,
      body: html`<div class="field"><label for="tr">${r === 'done' ? 'Hasilnya' : 'Alasan'}</label><textarea class="input" id="tr" name="text" minlength="${r === 'done' ? 3 : 5}" maxlength="300" required></textarea></div>`,
      actions: [{ label: 'Kembali', value: null }, { label: r === 'done' ? 'Simpan' : 'Batalkan tugas', kind: r === 'done' ? 'primary' : 'danger-fill', value: 'ok', submit: true }] });
    if (!f) return;
    if (r === 'done') body.note = f.data.text; else body.reason = f.data.text;
  }
  try { const res = await api.post(`/api/tasks/${id}/${r}`, body); toast(`${res.display_no}: ${res.state === 'DONE' ? 'selesai' : res.state === 'CANCELLED' ? 'dibatalkan' : res.assigned_name ? 'ditangani ' + res.assigned_name : 'diperbarui'}.`, 'good'); }
  catch (e) { toast(ERROR_TEXT(e), 'bad', 6000); }
  await load();
}

// ---------------------------------------------------------------- M2 incidents
function incidentsView() {
  const list = S.ops.incidents;
  return html`<section class="panel m-sec"><h2>Insiden terbuka (${list.length})</h2>
    ${list.length ? html`<div class="m-scroll"><table class="data"><thead><tr><th>No.</th><th>Tingkat</th><th>Jenis</th><th>Judul</th><th>Status</th><th>Penanggung jawab</th><th>Dibuka</th><th></th></tr></thead><tbody>
      ${list.map((i) => html`<tr><td class="mono">${i.display_no}</td><td><span class="chip sev-${i.severity}">${i.severity}</span></td><td>${INCIDENT_KIND_LABEL[i.kind] || i.kind}</td><td><strong>${i.title}</strong><br><span class="small muted">${i.detail || ''}</span></td>
        <td>${INCIDENT_STATE_LABEL[i.state]}</td><td>${i.owner_name || '–'}</td><td>${clock(i.opened_at)}</td><td><button type="button" class="btn primary" data-incident="${i.id}">Tangani</button></td></tr>`)}</tbody></table></div>`
    : html`<p class="empty">Tidak ada insiden terbuka. Insiden dibuat otomatis (item terlambat, perangkat terputus, akun terkunci) atau oleh staf (item habis, masalah dapur, laporan pelanggan).</p>`}</section>`;
}

async function incidentSheet(id) {
  let inc;
  try { inc = await api.get('/api/incidents/' + id); } catch (e) { toast(ERROR_TEXT(e), 'bad'); return; }
  const open = inc.state !== 'RESOLVED';
  const staff = S.ops.staff;
  const item = inc.item_id ? await api.get('/api/orders/' + inc.order_id).then((o) => o.items.find((x) => x.id === inc.item_id)).catch(() => null) : null;
  const acts = [{ label: 'Tutup', value: null }];
  if (open && inc.state === 'NEW') acts.push({ label: 'Akui', value: 'acknowledge' });
  if (open) acts.push({ label: 'Tugaskan', value: 'assign' }, { label: 'Eskalasi', value: 'escalate' }, { label: 'Selesaikan', kind: 'primary', value: 'resolve' });
  if (!open) acts.push({ label: 'Buka ulang', value: 'reopen' });
  acts.push({ label: 'Catatan', value: 'note' });
  const r = await sheet({
    title: `${inc.display_no} · ${inc.title}`, wide: true,
    body: html`<p style="margin:0"><span class="chip sev-${inc.severity}">${inc.severity}</span> ${INCIDENT_KIND_LABEL[inc.kind] || inc.kind} · <strong>${INCIDENT_STATE_LABEL[inc.state]}</strong>${inc.owner_name ? ` · ${inc.owner_name}` : ''}${inc.table_label ? ` · Meja ${inc.table_label}` : ''}</p>
      ${inc.detail ? html`<p class="sub" style="margin:0">${inc.detail}</p>` : ''}
      ${inc.resolution_note ? html`<div class="note good">${icon('check')}<span>${inc.decision}: ${inc.resolution_note}</span></div>` : ''}
      ${inc.last_confirmed ? html`<p class="small" style="margin:0">Status terakhir yang terkonfirmasi: <strong>${label(inc.last_confirmed.to_state, 'manager')}</strong> · ${clockS(inc.last_confirmed.at)} · ${inc.last_confirmed.actor_name || inc.last_confirmed.actor_role}${inc.last_confirmed.device_name ? ' · ' + inc.last_confirmed.device_name : ''}</p>` : ''}
      ${inc.suggested_action ? html`<div class="note">${icon('info')}<span><strong>Saran tindakan:</strong> ${inc.suggested_action}</span></div>` : ''}
      ${inc.related_tasks?.length ? html`<p class="small" style="margin:0">Tugas terkait: ${inc.related_tasks.map((x) => `${x.display_no} (${x.state === 'DONE' ? 'selesai' : x.state === 'CANCELLED' ? 'batal' : x.assigned_name ? 'ditangani ' + x.assigned_name : 'belum diambil'})`).join(', ')}</p>` : ''}
      ${item ? html`<div class="card pad col"><strong>Item: ${item.name} ×${item.qty} · ${label(item.state, 'manager')}</strong>
        <div class="row wrap">${item.state === 'DISPUTED' ? html`<button type="button" class="btn" data-dispute="DELIVERED">Konfirmasi sudah diantar</button><button type="button" class="btn danger" data-dispute="VOIDED">Void (tidak ditagih)</button>` : ''}
          ${['ACKNOWLEDGED', 'PREPARING', 'READY', 'PICKED_UP'].includes(item.state) ? html`<button type="button" class="btn danger" data-void-item="${item.id}" data-v="${item.version}">Void item</button>` : ''}</div></div>` : ''}
      <h3 style="margin:4px 0 0;font-size:16px">Riwayat insiden</h3>
      <ul class="list card">${inc.events.map((e) => html`<li class="small"><span class="mono">${clockS(e.at)}</span> · ${e.actor_name || 'Sistem'} · <strong>${e.action}</strong>${e.note ? ' · ' + e.note : ''}</li>`)}</ul>
      ${inc.item_trail.length ? html`<h3 style="margin:4px 0 0;font-size:16px">Riwayat item</h3><ul class="list card">${inc.item_trail.map((e) => html`<li class="small"><span class="mono">${clockS(e.at)}</span> · ${e.from_state || '–'} → <strong>${e.to_state}</strong> · ${e.actor_name || e.actor_role}${e.reason ? ' · ' + e.reason : ''}</li>`)}</ul>` : ''}`,
    actions: acts,
    onOpen: (d) => d.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-dispute],[data-void-item]');
      if (!b) return;
      const isVoid = b.hasAttribute('data-void-item');
      const f = await sheet({ title: isVoid ? 'Void item' : b.dataset.dispute === 'VOIDED' ? 'Void item yang dilaporkan' : 'Konfirmasi sudah diantar',
        body: html`<div class="field"><label for="dn">Alasan / catatan</label><input class="input" id="dn" name="note" minlength="3" maxlength="200" required></div>
          <div class="field"><label for="dp">PIN Anda</label><input class="input mono" id="dp" name="pin" type="password" inputmode="numeric" maxlength="6" required></div>`,
        actions: [{ label: 'Batal', value: null }, { label: 'Simpan', kind: 'primary', value: 'ok', submit: true }],
        onSubmit: async (_v, x) => {
          if (isVoid) await api.post(`/api/items/${b.dataset.voidItem}/void`, { version: Number(b.dataset.v), reason: x.note, pin: x.pin });
          else await api.post(`/api/items/${item.id}/resolve-dispute`, { decision: b.dataset.dispute, note: x.note, pin: x.pin });
          toast('Status item disimpan dan tercatat di audit.', 'good');
        } });
      if (f) { d.close(); d.remove(); incidentSheet(id); load(); }
    }),
  });
  if (!r) return;
  const body = { action: r, version: inc.version };
  if (r === 'assign' || r === 'escalate') {
    const f = await sheet({ title: r === 'assign' ? 'Tugaskan ke' : 'Eskalasi ke manajer', body: html`<div class="field"><label for="ow">Staf</label><select class="input" id="ow" name="owner_id" required>
      ${staff.filter((s) => r === 'assign' || ['MANAGER', 'OWNER'].includes(s.role)).map((s) => html`<option value="${s.id}">${s.display_name} · ${ROLE[s.role]}</option>`)}</select></div>
      <div class="field"><label for="on2">Catatan (opsional)</label><input class="input" id="on2" name="note" maxlength="200"></div>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Simpan', kind: 'primary', value: 'ok', submit: true }] });
    if (!f) return;
    Object.assign(body, { owner_id: f.data.owner_id, note: f.data.note || undefined });
  }
  if (r === 'resolve') {
    const f = await sheet({ title: 'Selesaikan insiden', body: html`<div class="field"><label for="dc">Keputusan</label><select class="input" id="dc" name="decision" required>
      ${['DIPERBAIKI', 'DIGANTI', 'DIKONFIRMASI_DIANTAR', 'TIDAK_DITAGIH', 'TIDAK_PERLU_TINDAKAN', 'LAINNYA'].map((x) => html`<option value="${x}">${x.replace(/_/g, ' ').toLowerCase()}</option>`)}</select></div>
      <div class="field"><label for="rn2">Catatan penyelesaian</label><textarea class="input" id="rn2" name="note" minlength="5" maxlength="300" required></textarea></div>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Selesaikan', kind: 'primary', value: 'ok', submit: true }] });
    if (!f) return;
    Object.assign(body, { decision: f.data.decision, note: f.data.note });
  }
  if (r === 'note') {
    const f = await sheet({ title: 'Tambah catatan', body: html`<div class="field"><label for="nn">Catatan</label><textarea class="input" id="nn" name="note" minlength="3" maxlength="300" required></textarea></div>`,
      actions: [{ label: 'Batal', value: null }, { label: 'Simpan', kind: 'primary', value: 'ok', submit: true }] });
    if (!f) return;
    body.note = f.data.note; delete body.version;
  }
  try { const res = await api.post(`/api/incidents/${id}/act`, body); toast(`${res.display_no}: ${INCIDENT_STATE_LABEL[res.state]}.`, 'good'); }
  catch (e) { toast(ERROR_TEXT(e), 'bad'); }
  await load();
  if (r !== 'resolve') incidentSheet(id);
}

// ---------------------------------------------------------------- orders, bills and manual payments
const SESSION_STATE = { ACTIVE: 'Meja aktif', BILL_REQUESTED: 'Minta tagihan', EXPIRED: 'Sesi habis', CLOSED: 'Meja ditutup' };
const dayLabel = (ms) => new Date(ms).toLocaleDateString('id-ID', { day: 'numeric', month: 'short' });
function openBillsView() {
  const bills = S.openBills?.bills || [];
  const todayStart = new Date(serverClock.now()); todayStart.setHours(0, 0, 0, 0);
  return html`<section class="panel m-sec"><h2>Tagihan belum lunas <span class="pill count">${bills.length}</span></h2>
    <p class="small muted" style="margin:-4px 0 10px">Semua meja yang masih punya sisa tagihan, dari tanggal berapa pun — termasuk yang dibuka sebelum tengah malam.</p>
    ${bills.length ? html`<div class="m-scroll"><table class="data"><thead><tr><th>Meja</th><th>Dibuka</th><th>Status meja</th><th>Pesanan</th><th>Total</th><th>Dibayar</th><th>Sisa</th><th></th></tr></thead><tbody>
      ${bills.map((b) => html`<tr><td><strong>${b.table_label}</strong></td>
        <td>${b.opened_at < todayStart.getTime() ? html`<strong style="color:var(--late-soft-fg)">${dayLabel(b.opened_at)}</strong> ` : ''}${clock(b.opened_at)}</td>
        <td>${SESSION_STATE[b.state] || b.state}</td><td>${b.orders}</td><td>${rp(b.total)}</td><td>${rp(b.paid)}</td><td><strong>${rp(b.due)}</strong></td>
        <td><button type="button" class="btn primary" data-bill="${b.session_id}" data-table="${b.table_label}">Tagihan meja</button></td></tr>`)}</tbody></table></div>`
    : html`<p class="empty">Tidak ada tagihan yang belum lunas.</p>`}</section>`;
}
function ordersView() {
  const o = S.orders;
  return html`${openBillsView()}<section class="panel m-sec"><h2>Pesanan ${o.date}</h2>
    <form class="row wrap" data-order-filter style="margin-bottom:10px"><label class="row">Tanggal <input class="input" type="date" name="date" style="width:auto" value="${S.orderFilter.date || o.date}"></label>
      <label class="row">Meja <input class="input" name="table" style="width:90px" value="${S.orderFilter.table}"></label>
      <label class="row">Status <select class="input" name="status" style="width:auto"><option value="">Semua</option>${Object.entries(ORDER_STATUS_LABEL).map(([k, v]) => html`<option value="${k}" ${S.orderFilter.status === k ? raw('selected') : ''}>${v}</option>`)}</select></label>
      <button class="btn" type="submit">Terapkan</button></form>
    ${o.orders.length ? html`<div class="m-scroll"><table class="data"><thead><tr><th>No.</th><th>Meja</th><th>Waktu</th><th>Sumber</th><th>Status</th><th>Baris</th><th>Subtotal</th><th></th></tr></thead><tbody>
      ${o.orders.map((x) => html`<tr><td class="mono">${x.display_no}</td><td>${x.table_label}</td><td>${clock(x.submitted_at)}</td><td>${x.source === 'STAFF' ? 'Pelayan' : 'Pelanggan'}</td><td>${ORDER_STATUS_LABEL[x.status] || x.status}</td>
        <td>${x.lines}</td><td>${rp(x.subtotal)}</td><td class="row"><button type="button" class="btn" data-order="${x.id}">Detail</button><button type="button" class="btn" data-bill="${x.session_id}" data-table="${x.table_label}">Tagihan meja</button></td></tr>`)}</tbody></table></div>`
    : html`<p class="empty">Belum ada pesanan untuk filter ini.</p>`}
    <p class="small muted" style="margin:8px 0 0">TableTrack tidak memproses pembayaran elektronik. Catat di sini pembayaran yang sudah diterima di kasir/EDC/QRIS terpisah.</p></section>`;
}

// ---------------------------------------------------------------- service recap (field test, shift review)
const dur = (s) => (s == null ? '–' : fmtDuration(s));
const share = (x) => (x && x.n ? `${Math.round((x.ok / x.n) * 100)}% (${x.ok}/${x.n})` : '–');
const RECAP_STAGES = [
  ['accept', 'Kirim → diterima dapur', 'Sampai koki menekan Terima'],
  ['cook', 'Diterima → siap', 'Antre dan memasak; target per stasiun'],
  ['pass', 'Siap → diambil pelayan', 'Makanan menunggu di pass'],
  ['carry', 'Diambil → diantar', 'Dari pass sampai kode meja dikonfirmasi'],
  ['ready_to_delivered', 'Siap → diantar', 'Angka utama uji lapangan'],
  ['total', 'Kirim → diantar', 'Seluruh perjalanan item'],
];
const MANUAL_REASON = { QR_DAMAGED: 'kode rusak', CAMERA_FAILED: 'kamera gagal', OTHER: 'lainnya' };
const when = (ms) => new Date(ms).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function recapView() {
  const x = S.recap; const f = S.recapFilter;
  if (!x) return html`<p class="empty">Memuat…</p>`;
  const s = x.summary; const st = x.stages; const a = x.accuracy; const p = x.problems; const m = x.money;
  return html`
  <section class="panel m-sec"><h2>Rekap layanan</h2>
    <p class="small muted" style="margin:-4px 0 10px">Dihitung dari catatan TableTrack untuk pesanan yang dikirim dalam rentang ini. Untuk uji lapangan: pilih jam shift uji, lalu bandingkan dengan catatan pengamat dan laporan POS.</p>
    <form class="row wrap no-print" data-recap-filter>
      <label class="row">Tanggal <input class="input" type="date" name="date" style="width:auto" value="${f.date || x.business_date}"></label>
      <label class="row">Dari <input class="input" type="time" name="from" style="width:auto" value="${f.from || x.from}"></label>
      <label class="row">Sampai <input class="input" type="time" name="to" style="width:auto" value="${f.to || (x.to === '24:00' ? '' : x.to)}"></label>
      <button class="btn primary" type="submit">Terapkan</button>
      <button class="btn" type="button" data-recap-csv ${x.items.length ? '' : raw('disabled')}>Unduh CSV per item</button>
      <button class="btn" type="button" data-recap-print>Cetak</button>
    </form>
    <p class="small" style="margin:8px 0 0"><strong>Rentang:</strong> ${when(x.start)} – ${when(x.end)} · dibuat ${clock(x.server_now)}. Kosongkan “Sampai” untuk sampai akhir hari; jam selesai lebih kecil dari jam mulai berarti lewat tengah malam.</p>
  </section>
  <section class="m-kpis" aria-label="Ringkasan">
    ${kpi('Pesanan', s.orders, `HP tamu ${s.guest_orders} · dicatat pelayan ${s.staff_orders} · ${s.tables_served} meja`)}
    ${kpi('Item', s.items, `${s.portions} porsi · diantar ${s.delivered} · masih berjalan ${s.still_open}`)}
    ${kpi('Siap → diantar (median)', dur(st.ready_to_delivered.median), `P90 ${dur(st.ready_to_delivered.p90)} · dalam target ${share(st.ready_to_delivered)}`)}
    ${kpi('Salah meja dicegah', a.wrong_table_attempts, `Kode meja tidak cocok saat antar · verifikasi manual ${a.deliveries_manual}`)}
    ${kpi('Item tidak tersedia', p.unavailable_items, p.unavailable_items ? `Sudah dikabarkan ke tamu ${p.followed_up} · median ${dur(p.followup.median)}` : 'Tidak ada item habis dalam rentang ini.')}
    ${kpi('Dikembalikan / dilaporkan', `${a.returned_to_pass} / ${a.reported_missing}`, 'Dikembalikan ke pass / dilaporkan tamu belum diterima', a.reported_missing > 0)}
  </section>
  <section class="panel m-sec"><h2>Waktu per tahap</h2>
    <div class="m-scroll"><table class="data"><thead><tr><th>Tahap</th><th>Median</th><th>P90</th><th>Terlama</th><th>Dalam target</th><th>Item</th></tr></thead><tbody>
    ${RECAP_STAGES.map(([k, l, d]) => { const v = st[k]; return html`<tr class="${k === 'ready_to_delivered' ? 'm-key' : ''}"><td><strong>${l}</strong><br><span class="tiny muted">${d}${v.target_sec ? ` · target ${fmtDuration(v.target_sec)}` : ''}</span></td>
      <td>${dur(v.median)}</td><td>${dur(v.p90)}</td><td>${dur(v.max)}</td><td>${v.ok == null ? '–' : share(v)}</td><td>${v.n}</td></tr>`; })}</tbody></table></div>
    <p class="tiny muted" style="margin:8px 0 0">Median: separuh item lebih cepat dari angka ini. P90: 9 dari 10 item lebih cepat. Durasi m:ss, atau menit bila 10 menit ke atas.</p></section>
  <section class="panel m-sec"><h2>Per stasiun</h2>
    ${x.stations.length ? html`<div class="m-scroll"><table class="data"><thead><tr><th>Stasiun</th><th>Item (porsi)</th><th>Terima · median</th><th>Diterima → siap · median / P90</th><th>Siap dalam target</th><th>Siap → diantar · median</th><th>Tidak tersedia</th></tr></thead><tbody>
      ${x.stations.map((r) => html`<tr><td><strong>${r.name}</strong></td><td>${r.items} (${r.portions})</td><td>${dur(r.accept.median)}</td><td>${dur(r.cook.median)} / ${dur(r.cook.p90)}</td>
        <td>${r.cook_n ? `${Math.round((r.cook_ok / r.cook_n) * 100)}% (${r.cook_ok}/${r.cook_n})` : '–'}${r.ready_target_sec ? html`<br><span class="tiny muted">target ${fmtDuration(r.ready_target_sec)}</span>` : ''}</td>
        <td>${dur(r.ready_to_delivered.median)}</td><td>${r.unavailable}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">Belum ada pesanan dalam rentang ini.</p>`}</section>
  <div class="m-two">
    <section class="panel m-sec"><h2>Ketepatan antar</h2>
      <ul class="list">
        <li class="row between"><span>Diantar dengan kode meja${a.deliveries_qr ? ` · ${a.deliveries_qr} lewat pindai QR` : ''}</span><strong>${a.deliveries_code}</strong></li>
        <li class="row between"><span>Verifikasi manual (dengan PIN)${a.deliveries_manual ? ` · ${Object.entries(a.manual_reasons).map(([k, n]) => `${MANUAL_REASON[k] || k} ${n}`).join(', ')}` : ''}</span><strong>${a.deliveries_manual}</strong></li>
        <li class="row between"><span>Kode salah meja (antar dicegah)</span><strong>${a.wrong_table_attempts}</strong></li>
        <li class="row between"><span>Dikembalikan ke pass</span><strong>${a.returned_to_pass}</strong></li>
        <li class="row between"><span>Dilaporkan tamu belum diterima</span><strong>${a.reported_missing}</strong></li>
      </ul>
      ${a.mismatches.length ? html`<div class="m-scroll" style="margin-top:8px"><table class="data"><thead><tr><th>Waktu</th><th>Pelayan</th><th>Menuju meja</th><th>Kode milik</th></tr></thead><tbody>
        ${a.mismatches.map((w) => html`<tr><td class="mono">${clockS(w.at)}</td><td>${w.staff_name || '–'}</td><td>${w.table || '–'}</td><td>${w.code_of ? 'Meja ' + w.code_of : 'tidak dikenal'}</td></tr>`)}</tbody></table></div>` : ''}</section>
    <section class="panel m-sec"><h2>Masalah & permintaan meja</h2>
      <ul class="list">
        <li class="row between"><span>Item tidak tersedia · sudah dikabarkan ke tamu</span><strong>${p.unavailable_items} · ${p.followed_up}</strong></li>
        <li class="row between"><span>Item dibatalkan · di-void</span><strong>${s.cancelled} · ${s.voided}</strong></li>
        <li class="row between"><span>Insiden dibuka${p.incident_resolve.n ? ` · median selesai ${dur(p.incident_resolve.median)}` : ''}</span><strong>${p.incidents.reduce((t, i) => t + i.n, 0)}</strong></li>
      </ul>
      ${p.incidents.length ? html`<div class="m-scroll" style="margin-top:8px"><table class="data"><thead><tr><th>Insiden</th><th>Dibuka</th><th>Selesai</th></tr></thead><tbody>
        ${p.incidents.map((i) => html`<tr><td>${INCIDENT_KIND_LABEL[i.kind] || i.kind}</td><td>${i.n}</td><td>${i.resolved}</td></tr>`)}</tbody></table></div>` : ''}
      ${x.requests.length ? html`<div class="m-scroll" style="margin-top:8px"><table class="data"><thead><tr><th>Permintaan</th><th>Jumlah</th><th>Selesai</th><th>Sampai ditanggapi · median</th><th>Sampai selesai · median</th></tr></thead><tbody>
        ${x.requests.map((q) => html`<tr><td>${REQUEST_KIND_LABEL[q.kind] || q.kind}</td><td>${q.n}</td><td>${q.done}</td><td>${dur(q.to_ack.median)}</td><td>${dur(q.to_done.median)}</td></tr>`)}</tbody></table></div>` : html`<p class="small muted" style="margin:8px 0 0">Tidak ada permintaan meja dalam rentang ini.</p>`}</section>
  </div>
  <section class="panel m-sec"><h2>Pembayaran tercatat</h2>
    ${m.payments.length ? html`<div class="m-scroll"><table class="data"><thead><tr><th>Metode</th><th>Transaksi</th><th>Jumlah</th></tr></thead><tbody>
      ${m.payments.map((q) => html`<tr><td>${METHODS[q.method] || q.method}</td><td>${q.n}</td><td>${rp(q.total)}</td></tr>`)}
      <tr class="m-key"><td>Total</td><td>${m.payments.reduce((t, q) => t + q.n, 0)}</td><td>${rp(m.payments_total)}</td></tr></tbody></table></div>`
    : html`<p class="empty">Belum ada pembayaran yang dicatat dalam rentang ini.</p>`}
    <ul class="list" style="margin-top:8px">
      ${m.voided_payments ? html`<li class="row between"><span>Catatan pembayaran dibatalkan (tidak dihitung)</span><strong>${m.voided_payments} · ${rp(m.voided_total)}</strong></li>` : ''}
      <li class="row between"><span>Tagihan meja yang dilayani dalam rentang ini · total / dibayar / sisa</span><strong>${rp(m.billed_total)} / ${rp(m.billed_paid)} / ${rp(m.billed_due)}</strong></li>
      <li class="row between"><span>Tagihan belum lunas saat ini (semua tanggal)</span><strong>${m.open_bills_now} meja · ${rp(m.open_due_now)}</strong></li>
    </ul>
    <p class="small muted" style="margin:8px 0 0">Bandingkan per metode dengan laporan “Payment Method” di POS untuk jam yang sama. TableTrack hanya menjumlahkan pembayaran yang dicatat kasir di sini; ia tidak membaca data mesin EDC, QRIS, atau POS.</p></section>
  <p class="small muted" style="margin:0">Tidak diukur sistem: berapa kali staf mengecek status secara manual, dan perbandingan dengan cara kerja lama. Itu dicatat pengamat di lembar uji lapangan.</p>`;
}

function downloadRecapCsv() {
  const x = S.recap;
  const ts = (ms) => { if (!ms) return ''; const d = new Date(ms); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };
  const cell = (v) => { const t = v == null ? '' : String(v); return /[;"\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const head = ['No pesanan', 'Meja', 'Sumber', 'Item', 'Porsi', 'Stasiun', 'Status', 'Dikirim', 'Diterima dapur', 'Siap', 'Diambil', 'Diantar',
    'Terima (dtk)', 'Diterima-siap (dtk)', 'Tunggu di pass (dtk)', 'Antar (dtk)', 'Siap-diantar (dtk)', 'Total (dtk)', 'Verifikasi antar'];
  const lines = x.items.map((i) => [i.order_no, i.table, i.source === 'STAFF' ? 'Pelayan' : 'Tamu', i.name, i.qty, i.station, label(i.state, 'manager'),
    ts(i.submitted_at), ts(i.acknowledged_at), ts(i.ready_at), ts(i.picked_up_at), ts(i.delivered_at),
    i.accept_sec, i.cook_sec, i.pass_sec, i.carry_sec, i.ready_to_delivered_sec, i.total_sec, i.delivery_method === 'CODE' ? 'Kode meja' : i.delivery_method === 'MANUAL' ? 'Manual' : '']);
  // Semicolons and a BOM so Excel with Indonesian regional settings opens the columns and accents correctly.
  const csv = '﻿' + [head, ...lines].map((r) => r.map(cell).join(';')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `tabletrack-rekap-${x.business_date}-${x.from.replace(':', '')}-${x.to.replace(':', '')}.csv`;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

// ---------------------------------------------------------------- operational intelligence (Wawasan)
const REC_LABEL = { PICKUP_DELAY: 'Tunggu di pass', STATION_SLOW: 'Stasiun lewat target', ACCEPT_DELAY: 'Tiket terlambat diterima', MANUAL_VERIFY: 'Verifikasi manual tinggi',
  SOLDOUT_REPEAT: 'Menu sering habis', DEVICE_DISCONNECT: 'Perangkat sering terputus', MISSING_REPEAT: 'Laporan item belum diterima', VOLUME_SPIKE: 'Lonjakan pesanan', TASK_SLOW_CLAIM: 'Tugas lambat diambil' };
const REC_STATE = { NEW: 'Baru', ACKNOWLEDGED: 'Diakui', DISMISSED: 'Diabaikan', ACTED: 'Ditindaklanjuti' };
const CONF = { ENOUGH: 'Cukup data', LIMITED: 'Data terbatas' };
const IV_CAT = { STAFFING: 'Staf', KITCHEN: 'Dapur', TARGETS: 'Target waktu', PROCEDURE: 'Prosedur', EQUIPMENT: 'Peralatan', OTHER: 'Lainnya' };
const VERDICT = { INSUFFICIENT: 'Data belum cukup', IMPROVED: 'Membaik', WORSE: 'Memburuk', NO_CLEAR_CHANGE: 'Tidak jelas berubah' };
const bar = (p) => html`<span style="display:inline-block;width:80px;height:8px;background:var(--line-2);border-radius:4px;vertical-align:middle;overflow:hidden"><span style="display:block;height:100%;width:${Math.max(0, Math.min(100, p || 0))}%;background:var(--late)"></span></span>`;
const hh = (h) => `${String(h).padStart(2, '0')}.00`;
const dayShort = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('id-ID', { weekday: 'short', day: 'numeric', month: 'short' });

function insightsView() {
  const x = S.insights; const f = S.insightFilter;
  if (!x) return html`<p class="empty">Memuat…</p>`;
  const st = x.stages; const b = x.bottleneck; const ev = x.evidence;
  return html`
  <section class="panel m-sec"><h2>Wawasan operasional</h2>
    <p class="small muted" style="margin:-4px 0 10px">${x.note}</p>
    <form class="row wrap" data-insight-filter>
      <label class="row">Sampai <input class="input" type="date" name="date" style="width:auto" value="${f.date || x.window.end}"></label>
      <label class="row">Rentang <select class="input" name="days" style="width:auto">${['1', '7', '14', '28'].map((d) => html`<option value="${d}" ${String(x.window.days) === d ? raw('selected') : ''}>${d === '1' ? '1 hari' : d + ' hari'}</option>`)}</select></label>
      <label class="row">Jam dari <input class="input" type="time" name="from" style="width:auto" value="${f.from || x.window.from || ''}"></label>
      <label class="row">sampai <input class="input" type="time" name="to" style="width:auto" value="${f.to || x.window.to || ''}"></label>
      <button class="btn primary" type="submit">Terapkan</button></form>
    <p class="small" style="margin:8px 0 0"><strong>Rentang:</strong> ${x.window.key} · ${x.items} item · ${ev.orders} pesanan${ev.volume_change_pct != null ? ` (${ev.volume_change_pct >= 0 ? '+' : ''}${ev.volume_change_pct}% dari rentang sebelumnya)` : ''}</p>
    <div class="note ${b.top ? 'warn' : 'good'}" style="margin-top:10px">${icon(b.top ? 'alert' : 'check')}<span><strong>Fakta:</strong> ${b.statement}</span></div>
  </section>
  <section class="panel m-sec"><h2>Rekomendasi <span class="pill count">${x.recommendations.length}</span></h2>
    ${x.recommendations.length ? x.recommendations.map(recCard) : html`<p class="empty">Tidak ada rekomendasi untuk rentang ini: tidak ada aturan yang terpenuhi dengan data yang cukup (minimal 10 item atau kejadian per aturan).</p>`}
  </section>
  <section class="panel m-sec"><h2>Waktu per tahap</h2>
    <div class="m-scroll"><table class="data"><thead><tr><th>Tahap</th><th>Median</th><th>Rata-rata</th><th>P90</th><th>Dalam target</th><th>Lewat target</th><th>Item</th></tr></thead><tbody>
    ${st.map((s) => html`<tr><td><strong>${s.label}</strong>${s.target_sec ? html`<br><span class="tiny muted">target ${fmtDuration(s.target_sec)}</span>` : ''}</td><td>${dur(s.median)}</td><td>${dur(s.avg)}</td><td>${dur(s.p90)}</td>
      <td>${s.compliance == null ? '–' : s.compliance + '%'}</td><td>${s.over ?? '–'}</td><td>${s.n}</td></tr>`)}
    <tr class="m-key"><td>Kirim → siap (target per stasiun)</td><td>${dur(x.kitchen.median)}</td><td>–</td><td>${dur(x.kitchen.p90)}</td><td>${x.kitchen.compliance == null ? '–' : x.kitchen.compliance + '%'}</td><td>${x.kitchen.over}</td><td>${x.kitchen.n}</td></tr>
    <tr class="m-key"><td>Siap → diantar</td><td>${dur(x.ready_to_delivered.median)}</td><td>${dur(x.ready_to_delivered.avg)}</td><td>${dur(x.ready_to_delivered.p90)}</td><td colspan="2">${x.delayed_items} item lewat target di salah satu tahap</td><td>${x.ready_to_delivered.n}</td></tr></tbody></table></div>
    <h3 style="margin:12px 0 6px;font-size:16px">Di mana waktu lewat target terkumpul</h3>
    <div class="m-scroll"><table class="data"><thead><tr><th>Tahap</th><th>Total lewat target</th><th>Bagian</th><th>Item</th></tr></thead><tbody>
    ${b.segments.map((s) => html`<tr ${b.top === s.key ? raw('class="m-key"') : ''}><td>Makanan ${s.label}</td><td>${dur(s.excess_sec)}</td><td>${bar(s.share)} ${s.share}%</td><td>${s.items}</td></tr>`)}</tbody></table></div></section>
  <div class="m-two">
    <section class="panel m-sec"><h2>Per jam pesanan dikirim</h2>
      ${x.trends.by_hour.length ? html`<div class="m-scroll"><table class="data"><thead><tr><th>Jam</th><th>Item</th><th>Dapur · median</th><th>Tunggu di pass · median</th><th>Lewat target</th></tr></thead><tbody>
      ${x.trends.by_hour.map((h) => html`<tr><td class="mono">${hh(h.hour)}</td><td>${h.n}</td><td>${dur(h.kitchen_median)}</td><td>${dur(h.pass_median)}</td><td>${bar(h.late_pct)} ${h.late_pct ?? 0}%</td></tr>`)}</tbody></table></div>` : html`<p class="empty">Belum ada data.</p>`}</section>
    <section class="panel m-sec"><h2>Per hari</h2>
      <div class="m-scroll"><table class="data"><thead><tr><th>Hari</th><th>Item</th><th>Dapur</th><th>Pass</th><th>Siap → diantar</th><th>Lewat</th></tr></thead><tbody>
      ${x.trends.by_day.map((d) => html`<tr><td>${dayShort(d.day)}</td><td>${d.n}</td><td>${dur(d.kitchen_median)}</td><td>${dur(d.pass_median)}</td><td>${dur(d.ready_to_delivered_median)}</td><td>${d.late_pct ?? '–'}${d.late_pct != null ? '%' : ''}</td></tr>`)}</tbody></table></div></section>
  </div>
  <div class="m-two">
    <section class="panel m-sec"><h2>Per stasiun</h2>
      <div class="m-scroll"><table class="data"><thead><tr><th>Stasiun</th><th>Item</th><th>Antre · median</th><th>Masak · median</th><th>Kirim → siap P90</th><th>Dalam target</th></tr></thead><tbody>
      ${x.trends.by_station.map((s) => html`<tr><td><strong>${s.name}</strong><br><span class="tiny muted">target ${fmtDuration(s.target_sec)}</span></td><td>${s.n}</td><td>${dur(s.queue_median)}</td><td>${dur(s.prep_median)}</td><td>${dur(s.kitchen.p90)}</td><td>${s.compliance == null ? '–' : s.compliance + '%'}</td></tr>`)}</tbody></table></div></section>
    <section class="panel m-sec"><h2>Per menu (minimal 5 porsi)</h2>
      ${x.trends.by_item.length ? html`<div class="m-scroll"><table class="data"><thead><tr><th>Menu</th><th>Porsi</th><th>Masak · median</th><th>Lewat target</th><th>Habis</th><th>Dilaporkan</th></tr></thead><tbody>
      ${x.trends.by_item.map((i) => html`<tr><td><strong>${i.name}</strong><br><span class="tiny muted">${i.station}</span></td><td>${i.n}</td><td>${dur(i.prep_median)}</td><td>${i.over_pct ?? 0}%</td><td>${i.unavailable}</td><td>${i.disputed}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">Belum ada menu dengan minimal 5 porsi.</p>`}</section>
  </div>
  <div class="m-two">
    <section class="panel m-sec"><h2>Fakta pendukung</h2>
      <ul class="list">
        <li class="row between"><span>Pesanan (rentang sebelumnya)</span><strong>${ev.orders} (${ev.prev_orders})</strong></li>
        <li class="row between"><span>Jam tersibuk</span><strong>${ev.peak_hour ? `${hh(ev.peak_hour.hour)} · ${ev.peak_hour.n} item` : '–'}</strong></li>
        <li class="row between"><span>Verifikasi antar manual</span><strong>${ev.manual_deliveries}/${ev.deliveries}${ev.manual_rate != null ? ` (${ev.manual_rate}%)` : ''}</strong></li>
        <li class="row between"><span>Laporan masalah dapur</span><strong>${ev.kitchen_problems}${ev.kitchen_problems_by_station.length ? ` · ${ev.kitchen_problems_by_station.map(([k, n]) => `${k} ${n}`).join(', ')}` : ''}</strong></li>
        <li class="row between"><span>Perangkat terputus</span><strong>${ev.device_disconnects}</strong></li>
        <li class="row between"><span>Menu habis</span><strong>${ev.sold_out}${ev.sold_out_by_item.length ? ` · ${ev.sold_out_by_item.slice(0, 3).map(([k, n]) => `${k} ${n}`).join(', ')}` : ''}</strong></li>
        <li class="row between"><span>Dilaporkan belum diterima</span><strong>${ev.disputes}</strong></li>
        <li class="row between"><span>Tugas penjaga · median sampai diambil</span><strong>${ev.exception_tasks} · ${dur(ev.task_claim_median_sec)}</strong></li>
      </ul></section>
    <section class="panel m-sec"><h2>Respons tugas</h2>
      ${x.task_outcomes.length ? html`<div class="m-scroll"><table class="data"><thead><tr><th>Jenis</th><th>Jumlah</th><th>Sampai diambil</th><th>Sampai selesai</th><th>Selesai sendiri</th><th>Ditangani</th><th>Batal</th><th>Terbuka</th></tr></thead><tbody>
      ${x.task_outcomes.map((t) => html`<tr><td>${TASK_KIND[t.kind] || t.kind}</td><td>${t.n}</td><td>${dur(t.claim_median_sec)}</td><td>${dur(t.done_median_sec)}</td><td>${t.resolved_by_event}</td><td>${t.handled}</td><td>${t.cancelled}</td><td>${t.open}</td></tr>`)}</tbody></table></div>` : html`<p class="empty">Belum ada tugas dalam rentang ini.</p>`}</section>
  </div>
  ${interventionsView()}
  ${x.recommendation_history.length ? html`<section class="panel m-sec"><details><summary style="font-weight:800;cursor:pointer;min-height:44px;display:flex;align-items:center">Riwayat rekomendasi (${x.recommendation_history.length})</summary>
    <ul class="list">${x.recommendation_history.map((r) => html`<li class="small"><strong>${REC_LABEL[r.code] || r.code}</strong> · ${r.window_key} · ${REC_STATE[r.state]} · ${r.observed}</li>`)}</ul></details></section>` : ''}`;
}

const EVIDENCE_LABEL = { n: 'jumlah data', pass_median_sec: 'median tunggu di pass', pass_p90_sec: 'P90 tunggu di pass', compliance_pct: 'dalam target (%)', worst_hour: 'jam terburuk',
  worst_hour_median_sec: 'median jam terburuk', share_of_excess_pct: 'bagian dari waktu lewat target (%)', station: 'stasiun', kitchen_median_sec: 'median kirim → siap',
  kitchen_p90_sec: 'P90 kirim → siap', queue_median_sec: 'median antre', prep_median_sec: 'median masak', target_sec: 'target', accept_median_sec: 'median sampai diterima',
  accept_p90_sec: 'P90 sampai diterima', manual_rate_pct: 'manual (%)', manual: 'manual', deliveries: 'pengantaran', item: 'menu', reports: 'laporan', disconnects: 'terputus',
  disputes: 'laporan belum diterima', orders: 'pesanan', prev_orders: 'pesanan sebelumnya', rtd_median_sec: 'median siap → diantar', prev_rtd_median_sec: 'sebelumnya',
  tasks: 'tugas', claim_median_sec: 'median sampai diambil' };
const REC_EVENT = { CREATE: 'dibuat', ACK: 'diakui', DISMISS: 'diabaikan', ACT: 'ditindaklanjuti' };
function recCard(r) {
  const e = r.evidence;
  const nums = Object.entries(e).filter(([k, v]) => !['possible', 'by_item', 'by_zone', 'peak_hour'].includes(k) && v != null && typeof v !== 'object')
    .map(([k, v]) => `${EVIDENCE_LABEL[k] || k.replace(/_/g, ' ')}: ${/_sec$/.test(k) ? dur(v) : k === 'worst_hour' ? hh(v) : v}`);
  return html`<article class="card pad col" style="gap:6px;margin-bottom:10px">
    <div class="row between"><strong>${REC_LABEL[r.code] || r.code}${r.scope_key ? ` · ${r.code === 'PICKUP_DELAY' ? hh(r.scope_key) : r.scope_key}` : ''}</strong>
      <span class="row"><span class="chip">${CONF[r.confidence]}</span><span class="chip ${r.state === 'NEW' ? 'sev-MEDIUM' : ''}">${REC_STATE[r.state]}</span></span></div>
    <span><strong>Fakta:</strong> ${r.observed}</span>
    <span class="tiny muted">Angka: ${nums.join(' · ')}</span>
    ${e.possible?.length ? html`<span class="small"><strong>Kemungkinan (belum terbukti):</strong> ${e.possible.join('; ')}</span>` : ''}
    <span class="small"><strong>Saran:</strong> ${r.suggestion}</span>
    ${r.state === 'NEW' || r.state === 'ACKNOWLEDGED' ? html`<div class="row wrap">
      ${r.state === 'NEW' ? html`<button type="button" class="btn" data-rec-ack="${r.id}" data-v="${r.version}">Akui</button>` : ''}
      <button type="button" class="btn primary" data-rec-act="${r.id}" data-v="${r.version}">Tindak lanjuti…</button>
      <button type="button" class="btn ghost" data-rec-dismiss="${r.id}" data-v="${r.version}">Abaikan…</button></div>` : ''}
    <span class="tiny muted">Riwayat: ${r.events.map((v) => `${clock(v.at)} ${REC_EVENT[v.action] || v.action.toLowerCase()} oleh ${v.actor_name || 'sistem'}${v.note && v.action !== 'CREATE' ? ` (${v.note})` : ''}`).join(' · ')}</span>
  </article>`;
}

function interventionsView() {
  const d = S.interventions;
  if (!d) return '';
  return html`<section class="panel m-sec"><div class="row between"><h2>Perubahan & hasilnya</h2><button type="button" class="btn primary" data-iv-new>${icon('plus', 'sm')} Catat perubahan</button></div>
    <p class="small muted" style="margin:-4px 0 10px">Catat apa yang Anda ubah (mis. tambah satu runner jam 18–20). TableTrack membandingkan ukuran yang dipilih pada jangka yang sama sebelum dan sesudahnya. Perbandingan bukan bukti sebab-akibat.</p>
    ${d.interventions.length ? html`<div class="m-scroll"><table class="data"><thead><tr><th>Perubahan</th><th>Mulai</th><th>Ukuran</th><th>Sebelum</th><th>Sesudah</th><th>Hasil</th><th></th></tr></thead><tbody>
    ${d.interventions.map((iv) => { const e = iv.evaluation; const fmt = (v) => (v.value == null ? '–' : v.unit === '%' ? v.value + '%' : dur(v.value)); return html`<tr><td><strong>${iv.title}</strong><br><span class="tiny muted">${IV_CAT[iv.category]} · ${iv.created_by_name || ''}${iv.recommendation_id ? ' · dari rekomendasi' : ''}</span></td>
      <td>${new Date(iv.started_at).toLocaleDateString('id-ID', { day: 'numeric', month: 'short' })} ${clock(iv.started_at)}${iv.ended_at ? html`<br><span class="tiny muted">selesai ${clock(iv.ended_at)}</span>` : ''}</td>
      <td>${iv.metric_label}<br><span class="tiny muted">${iv.window_days} hari</span></td><td>${fmt(e.before)} <span class="tiny muted">(${e.before.n})</span></td><td>${fmt(e.after)} <span class="tiny muted">(${e.after.n})</span></td>
      <td><strong>${VERDICT[e.verdict]}</strong><br><span class="tiny">${e.text}</span></td><td>${iv.ended_at ? '' : html`<button type="button" class="btn" data-iv-end="${iv.id}">Akhiri</button>`}</td></tr>`; })}</tbody></table></div>`
    : html`<p class="empty">Belum ada perubahan yang dicatat.</p>`}</section>`;
}

async function interventionForm(recId = null, recVersion = null) {
  const d = S.interventions;
  const stations = (S.cfg?.stations || S.ops?.stations || []);
  return sheet({
    title: recId ? 'Tindak lanjuti rekomendasi' : 'Catat perubahan',
    body: html`<div class="field"><label for="ivt">Apa yang diubah</label><input class="input" id="ivt" name="title" required minlength="3" maxlength="80" placeholder="mis. Tambah satu runner jam 18–20"></div>
      <div class="row wrap"><label class="field grow"><span class="label">Jenis</span><select class="input" name="category">${Object.entries(IV_CAT).map(([k, v]) => html`<option value="${k}">${v}</option>`)}</select></label>
        <label class="field grow"><span class="label">Ukuran yang dibandingkan</span><select class="input" name="metric">${Object.entries(d.metrics).map(([k, v]) => html`<option value="${k}">${v}</option>`)}
          ${stations.map((s) => html`<option value="station_cook:${s.code}">Diterima → siap, stasiun ${s.name}</option>`)}</select></label>
        <label class="field"><span class="label">Jangka (hari)</span><input class="input" name="window_days" type="number" min="1" max="60" value="7"></label></div>
      <div class="field"><label for="ivd">Catatan (opsional)</label><input class="input" id="ivd" name="description" maxlength="400"></div>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Simpan', kind: 'primary', value: 'ok', submit: true }],
    onSubmit: async (_v, x) => {
      const body = { title: x.title, category: x.category, metric: x.metric, window_days: Number(x.window_days), description: x.description || undefined };
      if (recId) await api.post(`/api/insights/recommendations/${recId}/act`, { ...body, version: recVersion });
      else await api.post('/api/interventions', body);
      toast('Perubahan dicatat. Hasilnya dibandingkan setelah ada cukup data.', 'good');
    },
  });
}

async function orderSheet(id) {
  let o;
  try { o = await api.get('/api/orders/' + id); } catch (e) { toast(ERROR_TEXT(e), 'bad'); return; }
  await sheet({
    title: `${o.display_no} · Meja ${o.table_label}`, wide: true,
    body: html`<p class="sub" style="margin:0">${clockS(o.submitted_at)} · ${o.source === 'STAFF' ? 'dicatat ' + (o.staff_name || 'pelayan') : 'dari ponsel pelanggan'} · ${ORDER_STATUS_LABEL[o.status] || o.status}</p>
      ${o.items.map((i) => html`<div class="card pad col"><div class="row between"><strong>${i.name} ×${i.qty}</strong><span class="row"><span class="st st-${i.state}">${label(i.state, 'manager')}</span><strong>${['UNAVAILABLE', 'CANCELLED', 'VOIDED'].includes(i.state) ? 'tidak ditagih' : rp(i.line_total)}</strong></span></div>
        <span class="small muted">Harga dasar ${rp(i.base_price)} · ${i.options.map((x) => `${x.name}${x.amount ? ' +' + rp(x.amount) : ''}`).join(' · ') || 'tanpa pilihan'} · harga satuan ${rp(i.unit_price)} · stasiun ${i.station_code}${i.note ? ' · catatan: ' + i.note : ''}${i.closed_reason ? ' · ' + i.closed_reason : ''}</span>
        <ul class="list">${i.events.map((e) => html`<li class="tiny"><span class="mono">${clockS(e.at)}</span> · ${e.from_state || 'baru'} → <strong>${e.to_state}</strong> · ${e.actor_name || e.actor_role}${e.reason ? ' · ' + e.reason : ''}</li>`)}</ul>
        ${isMgr() && ['ACKNOWLEDGED', 'PREPARING', 'READY', 'PICKED_UP'].includes(i.state) ? html`<button type="button" class="btn danger" style="align-self:flex-start" data-void="${i.id}" data-v="${i.version}">Void item</button>` : ''}</div>`)}`,
    onOpen: (d) => d.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-void]');
      if (!b) return;
      await sheet({ title: 'Void item', body: html`<div class="field"><label for="vr">Alasan</label><input class="input" id="vr" name="reason" minlength="3" maxlength="200" required></div><div class="field"><label for="vp">PIN Anda</label><input class="input mono" id="vp" name="pin" type="password" inputmode="numeric" maxlength="6" required></div>`,
        actions: [{ label: 'Batal', value: null }, { label: 'Void', kind: 'danger-fill', value: 'ok', submit: true }],
        onSubmit: async (_v, x) => { await api.post(`/api/items/${b.dataset.void}/void`, { version: Number(b.dataset.v), reason: x.reason, pin: x.pin }); toast('Item di-void dan tidak ditagih.', 'good'); d.close(); d.remove(); orderSheet(id); load(); } });
    }),
  });
}

const METHODS = { CASH: 'Tunai', CARD_EDC: 'Kartu (mesin EDC)', QRIS_EXTERNAL: 'QRIS (aplikasi/mesin terpisah)', TRANSFER: 'Transfer bank', OTHER: 'Lainnya' };
async function billSheet(sessionId, tableLabel) {
  let b;
  try { b = await api.get(`/api/sessions/${sessionId}/bill`); } catch (e) { toast(ERROR_TEXT(e), 'bad'); return; }
  const r = await sheet({
    title: `Tagihan Meja ${tableLabel}`, wide: true,
    body: html`<div class="card pad col">
        <div class="row between"><span>Subtotal (${b.order_count} pesanan)</span><strong>${rp(b.subtotal)}</strong></div>
        ${b.service ? html`<div class="row between"><span>Biaya layanan</span><strong>${rp(b.service)}</strong></div>` : ''}${b.tax ? html`<div class="row between"><span>Pajak</span><strong>${rp(b.tax)}</strong></div>` : ''}
        <div class="row between" style="font-size:18px"><strong>Total</strong><strong>${rp(b.total)}</strong></div>
        <div class="row between"><span>Sudah dibayar</span><strong>${rp(b.paid)}</strong></div>
        <div class="row between"><span>${b.change ? 'Kembalian' : 'Sisa'}</span><strong>${rp(b.change || b.due)}</strong></div>
        <div class="row between"><span>Status</span><strong>${{ NONE: '–', UNPAID: 'Belum dibayar', PARTIAL: 'Sebagian', PAID: 'Lunas' }[b.payment_status]}</strong></div></div>
      <h3 style="margin:0;font-size:16px">Pembayaran tercatat</h3>
      ${b.payments.length ? html`<ul class="list card">${b.payments.map((p) => html`<li class="row between"><span class="${p.voided_at ? 'muted' : ''}">${clockS(p.recorded_at)} · ${METHODS[p.method]} · <strong>${rp(p.amount)}</strong>${p.reference ? ' · ref ' + p.reference : ''} · ${p.recorded_by_name}${p.voided_at ? ` · DIBATALKAN: ${p.void_reason}` : ''}</span>
        ${!p.voided_at && isMgr() ? html`<button type="button" class="btn danger" data-void-pay="${p.id}">Batalkan</button>` : ''}</li>`)}</ul>` : html`<p class="empty">Belum ada pembayaran tercatat.</p>`}
      ${b.due > 0 ? html`<h3 style="margin:0;font-size:16px">Catat pembayaran yang sudah diterima</h3>
        <div class="row wrap"><label class="field grow"><span class="label">Jumlah (Rp)</span><input class="input" name="amount" type="number" min="1" step="1" value="${b.due}"></label>
        <label class="field grow"><span class="label">Metode</span><select class="input" name="method">${Object.entries(METHODS).map(([k, v]) => html`<option value="${k}">${v}</option>`)}</select></label>
        <label class="field grow"><span class="label">No. referensi (wajib selain tunai)</span><input class="input" name="reference" maxlength="60"></label></div>` : ''}`,
    actions: b.due > 0 ? [{ label: 'Tutup', value: null }, { label: 'Catat pembayaran', kind: 'primary', value: 'pay', submit: true }] : [{ label: 'Tutup', value: null }],
    onOpen: (d) => d.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-void-pay]');
      if (!btn) return;
      await sheet({ title: 'Batalkan catatan pembayaran', body: html`<div class="field"><label for="pr">Alasan</label><input class="input" id="pr" name="reason" minlength="5" maxlength="200" required></div><div class="field"><label for="pp">PIN Anda</label><input class="input mono" id="pp" name="pin" type="password" inputmode="numeric" maxlength="6" required></div>`,
        actions: [{ label: 'Kembali', value: null }, { label: 'Batalkan pembayaran', kind: 'danger-fill', value: 'ok', submit: true }],
        onSubmit: async (_v, x) => { await api.post(`/api/payments/${btn.dataset.voidPay}/void`, { reason: x.reason, pin: x.pin }); toast('Catatan pembayaran dibatalkan.', 'good'); d.close(); d.remove(); billSheet(sessionId, tableLabel); } });
    }),
    onSubmit: async (_v, x) => {
      const amount = Number(x.amount);
      if (!Number.isInteger(amount) || amount <= 0) throw new Error('Jumlah harus bilangan bulat rupiah > 0.');
      const res = await api.post(`/api/sessions/${sessionId}/payments`, { amount, method: x.method, reference: x.reference || undefined });
      toast(`Pembayaran ${rp(amount)} dicatat · status ${res.bill.payment_status === 'PAID' ? 'LUNAS' : 'sebagian'}.`, 'good');
      return 'paid';
    },
  });
  if (r === 'paid') return billSheet(sessionId, tableLabel);
  return load(); // refresh the open-bills list after the sheet closes
}

// ---------------------------------------------------------------- configuration: menu, prices, options
function menuView() {
  const c = S.cfg; const m = c.menu;
  const stationName = (id) => c.stations.find((s) => s.id === id)?.name || '–';
  return html`<section class="panel m-sec"><div class="row between"><h2>Menu & harga</h2><span class="row"><button type="button" class="btn" data-new-cat>${icon('plus', 'sm')} Kategori</button><button type="button" class="btn primary" data-edit-item="">${icon('plus', 'sm')} Menu baru</button></span></div>
    <p class="small muted" style="margin:0 0 10px">Perubahan harga hanya berlaku untuk pesanan baru. Pesanan yang sudah dikirim menyimpan harga saat itu. Pelanggan dengan harga lama diminta menyetujui harga baru.</p>
    ${m.categories.map((cat) => html`<h3 style="margin:14px 0 6px;font-size:16px" class="row">${cat.name} <button type="button" class="btn ghost" style="min-height:32px" data-edit-cat="${cat.id}">${icon('edit', 'sm')}</button></h3>
      <div class="m-scroll"><table class="data"><thead><tr><th>Menu</th><th>Harga dasar</th><th>Pilihan & penyesuaian</th><th>Stasiun</th><th>Status</th><th></th></tr></thead><tbody>
      ${m.items.filter((i) => i.category_id === cat.id).map((i) => html`<tr><td><strong>${i.name}</strong>${i.tag ? html` <span class="chip">${i.tag}</span>` : ''}<br><span class="tiny muted">${i.description}</span></td><td>${rp(i.base_price)}</td>
        <td>${i.groups.length ? i.groups.map((g) => html`<div class="small"><strong>${g.name}</strong> (${g.min_select}–${g.max_select}): ${g.options.map((o) => `${o.name}${o.adjustment_type === 'FIXED' ? ' +' + rp(o.adjustment_value) : o.adjustment_type === 'PERCENT' ? ' +' + pct(o.adjustment_value) : ''}${o.active ? '' : ' (nonaktif)'}`).join(', ')}</div>`) : html`<span class="tiny muted">—</span>`}</td>
        <td>${stationName(i.station_id)}</td><td>${!i.active ? 'Disembunyikan' : i.available ? 'Tersedia' : html`<strong style="color:var(--late)">Habis</strong>`}</td>
        <td class="row"><button type="button" class="btn" data-edit-item="${i.id}">Ubah</button><button type="button" class="btn" data-options="${i.id}">Pilihan</button></td></tr>`)}</tbody></table></div>`)}</section>`;
}

const IMAGES = ['beef-slice.jpg', 'tom-yum-soup.jpg', 'chicken-soup.jpg', 'vegetable-platter.jpg', 'shrimp-paste.jpg', 'iced-tea.jpg', 'mineral-water.jpg', 'hotpot-table.jpg', 'beef-slice-hero.jpg'];
async function editItem(id) {
  const c = S.cfg; const i = c.menu.items.find((x) => x.id === id) || { name: '', description: '', base_price: 0, category_id: c.menu.categories[0]?.id, station_id: c.stations[0]?.id, image_url: '', tag: '', available: true, active: true, sort: c.menu.items.length };
  await sheet({
    title: id ? `Ubah ${i.name}` : 'Menu baru',
    body: html`<div class="field"><label for="fn">Nama</label><input class="input" id="fn" name="name" required maxlength="60" value="${i.name}"></div>
      <div class="row wrap"><label class="field grow"><span class="label">Harga dasar (Rp, bilangan bulat)</span><input class="input" name="base_price" type="number" min="0" step="1" required value="${i.base_price}"></label>
        <label class="field grow"><span class="label">Label (opsional)</span><input class="input" name="tag" maxlength="20" value="${i.tag || ''}"></label></div>
      <div class="row wrap"><label class="field grow"><span class="label">Kategori</span><select class="input" name="category_id">${c.menu.categories.map((x) => html`<option value="${x.id}" ${x.id === i.category_id ? raw('selected') : ''}>${x.name}</option>`)}</select></label>
        <label class="field grow"><span class="label">Stasiun dapur (routing)</span><select class="input" name="station_id">${c.stations.map((x) => html`<option value="${x.id}" ${x.id === i.station_id ? raw('selected') : ''}>${x.name} · ${x.code}</option>`)}</select></label></div>
      <div class="field"><label for="fd">Deskripsi</label><input class="input" id="fd" name="description" maxlength="160" value="${i.description}"></div>
      <label class="field"><span class="label">Foto</span><select class="input" name="image_url"><option value="">Tanpa foto</option>${IMAGES.map((f) => html`<option value="/img/menu/${f}" ${i.image_url === '/img/menu/' + f ? raw('selected') : ''}>${f}</option>`)}</select></label>
      <label class="opt"><input type="checkbox" name="available" ${i.available ? raw('checked') : ''}> Tersedia (bisa dipesan)</label>
      <label class="opt"><input type="checkbox" name="active" ${i.active ? raw('checked') : ''}> Tampil di menu</label>
      <fieldset class="card pad col" style="margin:0"><legend class="label">Alur dapur (opsional)</legend>
        <div class="row wrap"><label class="field grow"><span class="label">Estimasi masak (menit)</span><input class="input" name="prep_min" type="number" min="0.5" max="120" step="0.5" value="${i.prep_estimate_sec ? i.prep_estimate_sec / 60 : ''}" placeholder="kosong = belum diatur"></label>
          <label class="field grow"><span class="label">Urutan sajian</span><select class="input" name="course"><option value="">Bebas (mis. minuman)</option>${[1, 2, 3].map((n) => html`<option value="${n}" ${i.course === n ? raw('selected') : ''}>${n === 1 ? '1 · disajikan dulu (mis. kuah)' : n === 2 ? '2 · setelah urutan 1 (mis. daging)' : '3 · terakhir'}</option>`)}</select></label></div>
        <label class="opt"><input type="checkbox" name="hold" ${i.hold_until_ready ? raw('checked') : ''}> Cepat dingin/layu: sarankan tunggu sampai urutan sebelumnya siap</label>
        <p class="tiny muted" style="margin:0">Setelah 20 porsi dalam 14 hari, TableTrack memakai median waktu masak sebenarnya. Saran tidak pernah mengunci tombol koki.</p></fieldset>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Simpan', kind: 'primary', value: 'ok', submit: true }],
    onSubmit: async (_v, x) => {
      const prep = x.prep_min ? Math.round(Number(String(x.prep_min).replace(',', '.')) * 60) : null;
      await api.post('/api/admin/menu-items', { id: id || undefined, name: x.name, base_price: Number(x.base_price), tag: x.tag, category_id: x.category_id, station_id: x.station_id, description: x.description, image_url: x.image_url || '', available: !!x.available, active: !!x.active, sort: i.sort ?? 0,
        prep_estimate_sec: prep, course: x.course ? Number(x.course) : null, hold_until_ready: !!x.hold });
      toast('Menu disimpan.', 'good'); await load();
    },
  });
}

async function editCategory(id) {
  const cat = S.cfg.menu.categories.find((x) => x.id === id) || { name: '', sort: S.cfg.menu.categories.length };
  await sheet({ title: id ? 'Ubah kategori' : 'Kategori baru', body: html`<div class="field"><label for="cn">Nama</label><input class="input" id="cn" name="name" required maxlength="40" value="${cat.name}"></div><div class="field"><label for="cs">Urutan</label><input class="input" id="cs" name="sort" type="number" min="0" value="${cat.sort}"></div>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Simpan', kind: 'primary', value: 'ok', submit: true }],
    onSubmit: async (_v, x) => { await api.post('/api/admin/categories', { id: id || undefined, name: x.name, sort: Number(x.sort) }); toast('Kategori disimpan.', 'good'); await load(); } });
}

async function optionsSheet(itemId) {
  const item = () => S.cfg.menu.items.find((x) => x.id === itemId);
  const r = await sheet({
    title: `Pilihan · ${item().name}`, wide: true,
    body: html`<p class="small muted" style="margin:0">Persentase dihitung dari harga dasar ${rp(item().base_price)} dan dibulatkan sesuai pengaturan. Contoh: Large +50% → +${rp(Math.floor((item().base_price * 5000 + 5000) / 10000))}.</p>
      ${item().groups.map((g) => html`<div class="card pad col"><div class="row between"><strong>${g.name} · pilih ${g.min_select}–${g.max_select}</strong><span class="row"><button type="button" class="btn" data-g-edit="${g.id}">Ubah grup</button><button type="button" class="btn danger" data-g-del="${g.id}">Hapus grup</button></span></div>
        <table class="data"><tbody>${g.options.map((o) => html`<tr><td>${o.name}${o.is_default ? html` <span class="chip">default</span>` : ''}${o.active ? '' : html` <span class="chip">nonaktif</span>`}</td>
          <td>${o.adjustment_type === 'NONE' ? 'Termasuk' : o.adjustment_type === 'FIXED' ? '+' + rp(o.adjustment_value) : '+' + pct(o.adjustment_value)}</td><td><button type="button" class="btn" data-o-edit="${o.id}" data-g="${g.id}">Ubah</button></td></tr>`)}</tbody></table>
        <button type="button" class="btn" style="align-self:flex-start" data-o-new="${g.id}">${icon('plus', 'sm')} Pilihan</button></div>`)}`,
    actions: [{ label: 'Tutup', value: null }, { label: 'Grup pilihan baru', kind: 'primary', value: 'newgroup' }],
    onOpen: (d) => d.addEventListener('click', async (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      let changed = false;
      if (b.dataset.gEdit) changed = await editGroup(itemId, b.dataset.gEdit);
      if (b.dataset.gDel && (await confirmSheet('Hapus grup pilihan?', 'Pesanan lama tetap menyimpan pilihan yang dipakai. Keranjang pelanggan dengan pilihan ini akan diminta memilih ulang.', 'Hapus', 'danger-fill'))) {
        try { await api.post(`/api/admin/option-groups/${b.dataset.gDel}/delete`, {}); changed = true; } catch (ex) { toast(ERROR_TEXT(ex), 'bad'); }
      }
      if (b.dataset.oEdit) changed = await editOption(b.dataset.g, b.dataset.oEdit);
      if (b.dataset.oNew) changed = await editOption(b.dataset.oNew, null);
      if (changed) { d.close(); d.remove(); await load(); optionsSheet(itemId); }
    }),
  });
  if (r === 'newgroup' && (await editGroup(itemId, null))) { await load(); optionsSheet(itemId); }
}
function findGroup(id) { for (const i of S.cfg.menu.items) for (const g of i.groups) if (g.id === id) return g; return null; }
async function editGroup(itemId, groupId) {
  const g = groupId ? findGroup(groupId) : { name: '', min_select: 0, max_select: 1, sort: 0 };
  const r = await sheet({ title: groupId ? 'Ubah grup pilihan' : 'Grup pilihan baru',
    body: html`<div class="field"><label for="gnm">Nama (mis. Ukuran, Tingkat pedas, Tambahan)</label><input class="input" id="gnm" name="name" required maxlength="40" value="${g.name}"></div>
      <div class="row"><label class="field grow"><span class="label">Minimal pilih (0 = opsional)</span><input class="input" name="min" type="number" min="0" max="10" value="${g.min_select}"></label>
      <label class="field grow"><span class="label">Maksimal pilih</span><input class="input" name="max" type="number" min="1" max="10" value="${g.max_select}"></label></div>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Simpan', kind: 'primary', value: 'ok', submit: true }],
    onSubmit: async (_v, x) => { await api.post('/api/admin/option-groups', { id: groupId || undefined, menu_item_id: itemId, name: x.name, min_select: Number(x.min), max_select: Number(x.max), sort: g.sort || 0 }); toast('Grup disimpan.', 'good'); } });
  return !!r;
}
async function editOption(groupId, optionId) {
  const g = findGroup(groupId);
  const o = optionId ? g.options.find((x) => x.id === optionId) : { name: '', adjustment_type: 'NONE', adjustment_value: 0, is_default: false, active: true, sort: g.options.length };
  const r = await sheet({ title: optionId ? 'Ubah pilihan' : 'Pilihan baru',
    body: html`<div class="field"><label for="onm">Nama</label><input class="input" id="onm" name="name" required maxlength="40" value="${o.name}"></div>
      <div class="row wrap"><label class="field grow"><span class="label">Penyesuaian harga</span><select class="input" name="type">
        <option value="NONE" ${o.adjustment_type === 'NONE' ? raw('selected') : ''}>Tidak mengubah harga</option><option value="FIXED" ${o.adjustment_type === 'FIXED' ? raw('selected') : ''}>Tambah nominal (Rp)</option><option value="PERCENT" ${o.adjustment_type === 'PERCENT' ? raw('selected') : ''}>Tambah persen dari harga dasar</option></select></label>
      <label class="field grow"><span class="label">Nilai (Rp, atau % — boleh desimal, mis. 50 atau 12,5)</span><input class="input" name="value" inputmode="decimal" value="${o.adjustment_type === 'PERCENT' ? String(o.adjustment_value / 100).replace('.', ',') : o.adjustment_value}"></label></div>
      <label class="opt"><input type="checkbox" name="is_default" ${o.is_default ? raw('checked') : ''}> Pilihan default</label>
      <label class="opt"><input type="checkbox" name="active" ${o.active ? raw('checked') : ''}> Aktif (bisa dipilih)</label>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Simpan', kind: 'primary', value: 'ok', submit: true }],
    onSubmit: async (_v, x) => {
      const raw2 = String(x.value || '0').replace(',', '.');
      const value = x.type === 'PERCENT' ? Math.round(Number(raw2) * 100) : x.type === 'FIXED' ? Number(raw2) : 0;
      if (!Number.isInteger(value) || value < 0) throw new Error(x.type === 'FIXED' ? 'Nominal harus bilangan bulat rupiah.' : 'Persentase tidak valid (maks. 2 desimal).');
      await api.post('/api/admin/options', { id: optionId || undefined, group_id: groupId, name: x.name, adjustment_type: x.type, adjustment_value: value, is_default: !!x.is_default, active: !!x.active, sort: o.sort || 0 });
      toast('Pilihan disimpan.', 'good');
    } });
  return !!r;
}

// ---------------------------------------------------------------- tables and stations
function tablesView() {
  const c = S.cfg;
  const zone = (id) => c.zones.find((z) => z.id === id)?.name || '–';
  return html`<section class="panel m-sec"><div class="row between"><h2>Meja</h2><button type="button" class="btn primary" data-edit-table="">${icon('plus', 'sm')} Meja baru</button></div>
    <p class="small muted" style="margin:0 0 10px">Cetak tautan QR untuk tiap meja (awali dengan alamat server). “Kode antar” dicetak di papan meja dan dipakai pelayan untuk verifikasi antar. Ganti kode bila QR/kode bocor atau rusak.</p>
    <div class="m-scroll"><table class="data"><thead><tr><th>Meja</th><th>Zona</th><th>Kursi</th><th>Status</th><th>Kode antar</th><th>Tautan QR pelanggan</th><th></th></tr></thead><tbody>
    ${c.tables.map((t) => html`<tr><td><strong>${t.label}</strong>${t.active ? '' : ' (nonaktif)'}</td><td>${zone(t.zone_id)}</td><td>${t.seats}</td><td>${OCCUPANCY_LABEL[t.occupancy]}</td><td class="mono" style="font-size:18px;font-weight:700">${t.verify_code}</td>
      <td><a href="${t.guest_link}" target="_blank" rel="noopener" class="small mono" style="word-break:break-all">${location.origin}${t.guest_link.slice(0, 40)}…</a></td>
      <td class="row"><button type="button" class="btn" data-edit-table="${t.id}">Ubah</button><button type="button" class="btn" data-rotate="${t.id}" data-label="${t.label}">Ganti kode</button></td></tr>`)}</tbody></table></div></section>
  <section class="panel m-sec"><div class="row between"><h2>Stasiun dapur</h2><button type="button" class="btn primary" data-edit-station="">${icon('plus', 'sm')} Stasiun</button></div>
    <table class="data"><thead><tr><th>Kode</th><th>Nama</th><th>Grup tampilan (TV/tablet)</th><th>Target siap</th><th>Status</th><th></th></tr></thead><tbody>
    ${c.stations.map((s) => html`<tr><td class="mono">${s.code}</td><td>${s.name}</td><td>${s.display_group}</td><td>${fmtDuration(s.ready_target_sec)}${s.capacity ? html`<br><span class="tiny muted">kapasitas ${s.capacity}</span>` : ''}</td><td>${s.active ? 'Aktif' : 'Nonaktif'}</td><td><button type="button" class="btn" data-edit-station="${s.id}">Ubah</button></td></tr>`)}</tbody></table></section>`;
}
async function editTable(id) {
  const c = S.cfg; const t = c.tables.find((x) => x.id === id) || { label: '', floor_id: c.floors[0]?.id, zone_id: c.zones[0]?.id, seats: 4, active: 1, sort: c.tables.length };
  await sheet({ title: id ? `Ubah Meja ${t.label}` : 'Meja baru',
    body: html`<div class="row wrap"><label class="field grow"><span class="label">Nomor meja</span><input class="input" name="label" required maxlength="10" value="${t.label}"></label><label class="field grow"><span class="label">Kursi</span><input class="input" name="seats" type="number" min="1" max="50" value="${t.seats}"></label></div>
      <div class="row wrap"><label class="field grow"><span class="label">Lantai</span><select class="input" name="floor_id">${c.floors.map((f) => html`<option value="${f.id}" ${f.id === t.floor_id ? raw('selected') : ''}>${f.name}</option>`)}</select></label>
      <label class="field grow"><span class="label">Zona (pelayan)</span><select class="input" name="zone_id"><option value="">—</option>${c.zones.map((z) => html`<option value="${z.id}" ${z.id === t.zone_id ? raw('selected') : ''}>${z.name}</option>`)}</select></label></div>
      <label class="opt"><input type="checkbox" name="active" ${t.active ? raw('checked') : ''}> Aktif</label>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Simpan', kind: 'primary', value: 'ok', submit: true }],
    onSubmit: async (_v, x) => { await api.post('/api/admin/tables', { id: id || undefined, label: x.label, seats: Number(x.seats), floor_id: x.floor_id, zone_id: x.zone_id || null, active: !!x.active, sort: t.sort || 0 }); toast('Meja disimpan.', 'good'); await load(); } });
}
async function editStation(id) {
  const s = S.cfg.stations.find((x) => x.id === id) || { code: '', name: '', display_group: S.cfg.stations[0]?.display_group || 'DAPUR', ready_target_sec: 480, sort: S.cfg.stations.length, active: 1 };
  await sheet({ title: id ? `Ubah stasiun ${s.name}` : 'Stasiun baru',
    body: html`<div class="row wrap"><label class="field grow"><span class="label">Kode</span><input class="input mono" name="code" required maxlength="20" value="${s.code}"></label><label class="field grow"><span class="label">Nama</span><input class="input" name="name" required maxlength="40" value="${s.name}"></label></div>
      <div class="row wrap"><label class="field grow"><span class="label">Grup tampilan</span><input class="input mono" name="display_group" required maxlength="40" value="${s.display_group}"></label>
      <label class="field grow"><span class="label">Target siap (menit)</span><input class="input" name="target" type="number" min="1" max="120" value="${Math.round(s.ready_target_sec / 60)}"></label>
      <label class="field grow"><span class="label">Kapasitas (item sekaligus)</span><input class="input" name="capacity" type="number" min="1" max="100" value="${s.capacity ?? ''}" placeholder="kosong = belum diatur"></label></div>
      <label class="opt"><input type="checkbox" name="active" ${s.active ? raw('checked') : ''}> Aktif</label>
      <p class="tiny muted" style="margin:0">Kapasitas dipakai untuk menghitung beban stasiun (penuh / hampir penuh) dan tugas "stasiun penuh". Tanpa kapasitas, dapur hanya melihat panjang antrean.</p>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Simpan', kind: 'primary', value: 'ok', submit: true }],
    onSubmit: async (_v, x) => { await api.post('/api/admin/stations', { id: id || undefined, code: x.code, name: x.name, display_group: x.display_group, ready_target_sec: Number(x.target) * 60, sort: s.sort || 0, active: !!x.active, capacity: x.capacity ? Number(x.capacity) : null }); toast('Stasiun disimpan.', 'good'); await load(); } });
}

// ---------------------------------------------------------------- staff and devices
function staffView() {
  const c = S.cfg;
  const zone = (id) => c.zones.find((z) => z.id === id)?.name || '–';
  return html`<section class="panel m-sec"><div class="row between"><h2>Staf</h2><button type="button" class="btn primary" data-edit-staff="">${icon('plus', 'sm')} Staf baru</button></div>
    <table class="data"><thead><tr><th>Nama</th><th>Pengguna</th><th>Peran</th><th>Zona / stasiun</th><th>Status</th><th></th></tr></thead><tbody>
    ${c.staff.map((s) => html`<tr><td><strong>${s.display_name}</strong></td><td class="mono">${s.username}</td><td>${ROLE[s.role]}</td><td>${s.role === 'WAITER' ? zone(s.zone_id) : s.role === 'COOK' ? s.stations || 'Semua stasiun' : '–'}</td>
      <td>${!s.active ? 'Nonaktif' : s.locked_until && s.locked_until > Date.now() ? html`<strong style="color:var(--late)">Terkunci s/d ${clock(s.locked_until)}</strong>` : 'Aktif'}</td>
      <td>${['MANAGER', 'OWNER'].includes(s.role) && S.me.role !== 'OWNER' ? html`<span class="tiny muted">Hanya pemilik</span>` : html`<button type="button" class="btn" data-edit-staff="${s.id}">Ubah</button>`}</td></tr>`)}</tbody></table></section>
  <section class="panel m-sec"><div class="row between"><h2>Perangkat</h2><button type="button" class="btn primary" data-new-tv>${icon('plus', 'sm')} Daftarkan TV dapur</button></div>
    <p class="small muted" style="margin:0 0 10px">Tablet dapur dan perangkat pelayan terdaftar otomatis saat staf masuk. TV dapur memakai tautan khusus yang hanya bisa melihat.</p>
    <table class="data"><thead><tr><th>Nama</th><th>Jenis</th><th>Grup</th><th>Terakhir terlihat</th><th></th></tr></thead><tbody>
    ${c.devices.map((d) => html`<tr><td>${d.name}${d.active ? '' : ' (dicabut)'}</td><td>${d.kind}</td><td>${d.display_group || '–'}</td><td>${d.last_seen_at ? clockS(d.last_seen_at) : 'belum pernah'}</td>
      <td>${d.active ? html`<button type="button" class="btn danger" data-revoke="${d.id}" data-name="${d.name}">Cabut</button>` : ''}</td></tr>`)}</tbody></table></section>`;
}
async function editStaff(id) {
  const c = S.cfg; const s = c.staff.find((x) => x.id === id) || { username: '', display_name: '', role: 'WAITER', zone_id: null, stations: '', active: 1 };
  const roles = S.me.role === 'OWNER' ? ['WAITER', 'COOK', 'CASHIER', 'MANAGER', 'OWNER'] : ['WAITER', 'COOK', 'CASHIER'];
  await sheet({ title: id ? `Ubah ${s.display_name}` : 'Staf baru',
    body: html`<div class="row wrap"><label class="field grow"><span class="label">Nama tampilan</span><input class="input" name="display_name" required maxlength="40" value="${s.display_name}"></label>
      <label class="field grow"><span class="label">Nama pengguna</span><input class="input mono" name="username" required pattern="[a-z0-9._\\-]{3,30}" value="${s.username}"></label></div>
      <div class="row wrap"><label class="field grow"><span class="label">Peran</span><select class="input" name="role">${roles.map((r) => html`<option value="${r}" ${r === s.role ? raw('selected') : ''}>${ROLE[r]}</option>`)}</select></label>
      <label class="field grow"><span class="label">Zona (pelayan)</span><select class="input" name="zone_id"><option value="">Semua zona</option>${c.zones.map((z) => html`<option value="${z.id}" ${z.id === s.zone_id ? raw('selected') : ''}>${z.name}</option>`)}</select></label></div>
      <label class="field"><span class="label">Stasiun (koki; kode dipisah koma, kosong = semua)</span><input class="input mono" name="stations" value="${s.stations || ''}" placeholder="${c.stations.map((x) => x.code).join(',')}"></label>
      <label class="field"><span class="label">${id ? 'PIN baru (kosongkan bila tidak diganti)' : 'PIN awal (4–6 angka)'}</span><input class="input mono" name="pin" type="password" inputmode="numeric" pattern="\\d{4,6}" ${id ? '' : raw('required')} autocomplete="new-password"></label>
      <label class="opt"><input type="checkbox" name="active" ${s.active ? raw('checked') : ''}> Aktif</label>
      <p class="tiny muted" style="margin:0">Mengganti PIN atau menonaktifkan akun langsung mengeluarkan akun itu dari semua perangkat.</p>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Simpan', kind: 'primary', value: 'ok', submit: true }],
    onSubmit: async (_v, x) => { await api.post('/api/admin/staff', { id: id || undefined, display_name: x.display_name, username: x.username, role: x.role, zone_id: x.zone_id || null, stations: x.stations || null, pin: x.pin || undefined, active: !!x.active }); toast('Staf disimpan.', 'good'); await load(); } });
}

// ---------------------------------------------------------------- settings
function settingsView() {
  const s = S.cfg.settings;
  return html`<section class="panel m-sec" style="max-width:760px"><h2>Pengaturan restoran</h2>
    <form class="col" style="gap:14px" data-settings>
      <label class="field"><span class="label">Nama restoran</span><input class="input" name="name" required maxlength="80" value="${s.name}"></label>
      <fieldset class="card pad col" style="margin:0"><legend class="label">Pajak & biaya layanan</legend>
        ${!s.charges_configured ? html`<div class="note warn">${icon('alert')}<span>Belum diatur. Isi sesuai ketentuan restoran Anda (0 = tidak dikenakan). TableTrack tidak menebak tarif pajak.</span></div>` : ''}
        <div class="row wrap"><label class="field grow"><span class="label">Biaya layanan (%)</span><input class="input" name="service" inputmode="decimal" value="${String(s.service_bp / 100).replace('.', ',')}"></label>
          <label class="field grow"><span class="label">Pajak (%)</span><input class="input" name="tax" inputmode="decimal" value="${String(s.tax_bp / 100).replace('.', ',')}"></label></div>
        <label class="opt"><input type="checkbox" name="tax_on_service" ${s.tax_on_service ? raw('checked') : ''}> Pajak dihitung dari subtotal + biaya layanan</label>
        <label class="field"><span class="label">Pembulatan penyesuaian persen</span><select class="input" name="rounding_unit">${[1, 100, 500, 1000].map((u) => html`<option value="${u}" ${s.rounding_unit === u ? raw('selected') : ''}>${u === 1 ? 'Per rupiah (tanpa pembulatan)' : 'Ke Rp ' + u.toLocaleString('id-ID') + ' terdekat'}</option>`)}</select></label>
        <p class="tiny muted" style="margin:0">Tarif baru berlaku untuk pesanan berikutnya. Pesanan yang sudah dikirim menyimpan tarif saat dikirim.</p></fieldset>
      <fieldset class="card pad col" style="margin:0"><legend class="label">Target waktu & insiden (menit)</legend>
        <div class="row wrap"><label class="field grow"><span class="label">Terima oleh dapur</span><input class="input" name="ack" type="number" min="1" max="60" value="${Math.round(s.ack_target_sec / 60)}"></label>
          <label class="field grow"><span class="label">Ambil di pass</span><input class="input" name="pickup" type="number" min="1" max="60" value="${Math.round(s.pickup_target_sec / 60)}"></label>
          <label class="field grow"><span class="label">Antar ke meja</span><input class="input" name="delivery" type="number" min="1" max="60" value="${Math.round(s.delivery_target_sec / 60)}"></label>
          <label class="field grow"><span class="label">Buat insiden bila lewat target</span><input class="input" name="delay" type="number" min="1" max="60" value="${Math.round(s.delay_incident_sec / 60)}"></label></div>
        <p class="tiny muted" style="margin:0">Target siap per stasiun diatur di “Meja & stasiun”.</p></fieldset>
      ${s.straggler_sec == null ? '' : html`<fieldset class="card pad col" style="margin:0"><legend class="label">Penjaga pesanan (tugas otomatis)</legend>
        <div class="row wrap"><label class="field grow"><span class="label">Item tertinggal: menit setelah item lain diantar</span><input class="input" name="straggler" type="number" min="1" max="60" value="${Math.round(s.straggler_sec / 60)}"></label>
          <label class="field grow"><span class="label">Laporan “belum diterima” per meja sebelum manajer diberi tugas</span><input class="input" name="missing_repeat" type="number" min="1" max="10" value="${s.missing_repeat_threshold}"></label></div>
        <p class="tiny muted" style="margin:0">Tugas ambil dan antar dibuat tepat saat target ambil / antar di atas terlewati, dan menjadi mendesak pada dua kali target.</p></fieldset>`}
      ${s.priority_weights == null ? '' : (() => { const w = JSON.parse(s.priority_weights); return html`<fieldset class="card pad col" style="margin:0"><legend class="label">Prioritas dapur dan beban tugas</legend>
        <p class="tiny muted" style="margin:0">Skor = bobot waktu × (lama menunggu ÷ target) + bobot risiko × perkiraan lewat target + bobot beban × (item terbuka ÷ kapasitas) + bobot ketergantungan × (ditunggu menu lain). Nilai 0–5.</p>
        <div class="row wrap"><label class="field grow"><span class="label">Bobot waktu</span><input class="input" name="w_age" inputmode="decimal" value="${String(w.age).replace('.', ',')}"></label>
          <label class="field grow"><span class="label">Bobot risiko</span><input class="input" name="w_risk" inputmode="decimal" value="${String(w.risk).replace('.', ',')}"></label>
          <label class="field grow"><span class="label">Bobot beban stasiun</span><input class="input" name="w_queue" inputmode="decimal" value="${String(w.queue).replace('.', ',')}"></label>
          <label class="field grow"><span class="label">Bobot ketergantungan</span><input class="input" name="w_dep" inputmode="decimal" value="${String(w.dep).replace('.', ',')}"></label></div>
        <label class="field"><span class="label">Batas tugas aktif per staf (untuk saran penanggung jawab)</span><input class="input" name="task_limit" type="number" min="1" max="20" value="${s.task_limit_per_staff}"></label></fieldset>`; })()}
      <fieldset class="card pad col" style="margin:0"><legend class="label">Meja</legend>
        <label class="opt"><input type="checkbox" name="cleaning" ${s.cleaning_enabled ? raw('checked') : ''}> Meja ditandai “dibersihkan” setelah ditutup</label>
        <label class="field"><span class="label">Batas lama sesi meja (jam)</span><input class="input" name="session_max_hours" type="number" min="1" max="24" value="${s.session_max_hours}"></label></fieldset>
      <p class="err" data-settings-err hidden></p>
      <button class="btn primary lg" type="submit" style="align-self:flex-start">Simpan pengaturan</button>
    </form></section>`;
}
async function saveSettings(form, btn) {
  const f = Object.fromEntries(new FormData(form).entries());
  const bp = (v) => Math.round(Number(String(v || '0').replace(',', '.')) * 100);
  const num = (v) => Number(String(v ?? '').replace(',', '.'));
  const err = form.querySelector('[data-settings-err]');
  err.hidden = true;
  await busy(btn, async () => {
    try {
      const service_bp = bp(f.service); const tax_bp = bp(f.tax);
      if (!Number.isInteger(service_bp) || !Number.isInteger(tax_bp)) throw new Error('Persentase tidak valid (maks. 2 desimal).');
      await api.post('/api/admin/settings', { name: f.name, service_bp, tax_bp, tax_on_service: !!f.tax_on_service, rounding_unit: Number(f.rounding_unit),
        ack_target_sec: Number(f.ack) * 60, pickup_target_sec: Number(f.pickup) * 60, delivery_target_sec: Number(f.delivery) * 60, delay_incident_sec: Number(f.delay) * 60,
        cleaning_enabled: !!f.cleaning, session_max_hours: Number(f.session_max_hours),
        ...(f.straggler ? { straggler_sec: Number(f.straggler) * 60, missing_repeat_threshold: Number(f.missing_repeat) } : {}),
        ...(f.w_age !== undefined ? { task_limit_per_staff: Number(f.task_limit),
          priority_weights: { age: num(f.w_age), risk: num(f.w_risk), queue: num(f.w_queue), dep: num(f.w_dep) } } : {}) });
      toast('Pengaturan disimpan dan tercatat di audit.', 'good');
      await load();
    } catch (e) { err.textContent = ERROR_TEXT(e); err.hidden = false; }
  });
}

// ---------------------------------------------------------------- audit
function auditView() {
  return html`<section class="panel m-sec"><h2>Log audit (100 terbaru)</h2>
    <form class="row" data-audit-filter style="margin-bottom:10px"><input class="input" name="prefix" aria-label="Awalan aksi" placeholder="Awalan aksi, mis. item. atau delivery." style="max-width:320px"><button class="btn" type="submit">Saring</button></form>
    <div class="m-scroll"><table class="data"><thead><tr><th>Waktu</th><th>Pelaku</th><th>Aksi</th><th>Data</th><th>Alasan</th></tr></thead><tbody>
    ${S.audit.map((a) => html`<tr><td class="mono small">${new Date(a.at).toLocaleString('id-ID')}</td><td>${a.actor_name || a.actor_role}</td><td class="mono small">${a.action}</td>
      <td class="tiny" style="max-width:380px;word-break:break-word">${a.before_json ? 'sebelum ' + a.before_json + ' ' : ''}${a.after_json ? 'sesudah ' + a.after_json : ''}</td><td class="small">${a.reason || ''}</td></tr>`)}</tbody></table></div></section>`;
}

// ---------------------------------------------------------------- events
app.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b || b.closest('dialog')) return;
  const d = b.dataset;
  if (d.tab) { S.tab = d.tab; store.set(TAB_KEY, S.tab); return load(); }
  if (b.hasAttribute('data-logout')) return logout();
  if (d.incident) return incidentSheet(d.incident);
  if (d.task) return taskSheet(d.task);
  if (d.taskAssign) {
    return busy(b, async () => {
      try { const t = await api.post(`/api/tasks/${d.taskAssign}/assign`, { version: Number(d.v), staff_id: d.staff }); toast(`${t.display_no} ditugaskan ke ${t.assigned_name}.`, 'good'); }
      catch (ex) { toast(ERROR_TEXT(ex), 'bad', 6000); }
      await load();
    });
  }
  if (d.recAck) return busy(b, async () => { try { await api.post(`/api/insights/recommendations/${d.recAck}/ack`, { version: Number(d.v) }); } catch (ex) { toast(ERROR_TEXT(ex), 'bad'); } await load(); });
  if (d.recDismiss) {
    const r = await sheet({ title: 'Abaikan rekomendasi', body: html`<div class="field"><label for="rd">Alasan</label><input class="input" id="rd" name="reason" minlength="5" maxlength="200" required placeholder="mis. hari itu ada acara khusus"></div>`,
      actions: [{ label: 'Batal', value: null }, { label: 'Abaikan', kind: 'primary', value: 'ok', submit: true }],
      onSubmit: async (_v, x) => { await api.post(`/api/insights/recommendations/${d.recDismiss}/dismiss`, { version: Number(d.v), reason: x.reason }); toast('Rekomendasi diabaikan; alasannya tercatat.', 'good'); } });
    if (r) await load();
    return undefined;
  }
  if (d.recAct) { if (await interventionForm(d.recAct, Number(d.v))) await load(); return undefined; }
  if (b.hasAttribute('data-iv-new')) { if (await interventionForm()) await load(); return undefined; }
  if (d.ivEnd) return busy(b, async () => { try { await api.post(`/api/interventions/${d.ivEnd}/end`, {}); toast('Perubahan ditandai selesai.', 'good'); } catch (ex) { toast(ERROR_TEXT(ex), 'bad'); } await load(); });
  if (d.order) return orderSheet(d.order);
  if (d.bill) return billSheet(d.bill, d.table);
  if (b.hasAttribute('data-recap-csv')) return downloadRecapCsv();
  if (b.hasAttribute('data-recap-print')) return window.print();
  if (b.hasAttribute('data-edit-item')) return editItem(d.editItem);
  if (b.hasAttribute('data-new-cat')) return editCategory(null);
  if (d.editCat) return editCategory(d.editCat);
  if (d.options) return optionsSheet(d.options);
  if (b.hasAttribute('data-edit-table')) return editTable(d.editTable);
  if (b.hasAttribute('data-edit-station')) return editStation(d.editStation);
  if (b.hasAttribute('data-edit-staff')) return editStaff(d.editStaff);
  if (d.rotate) {
    if (!(await confirmSheet(`Ganti kode Meja ${d.label}?`, 'QR dan kode antar lama langsung tidak berlaku. Cetak ulang QR dan papan kode meja ini.', 'Ganti kode', 'danger-fill'))) return undefined;
    try { const r = await api.post(`/api/admin/tables/${d.rotate}/rotate`, {}); toast(`Kode baru Meja ${d.label}: ${r.verify_code}`, 'good', 8000); } catch (ex) { toast(ERROR_TEXT(ex), 'bad'); }
    return load();
  }
  if (b.hasAttribute('data-new-tv')) {
    await sheet({ title: 'Daftarkan TV dapur', body: html`<div class="field"><label for="tvn">Nama TV</label><input class="input" id="tvn" name="name" required maxlength="40"></div>
      <div class="field"><label for="tvg">Grup tampilan</label><select class="input" id="tvg" name="display_group">${[...new Set(S.cfg.stations.map((s) => s.display_group))].map((g) => html`<option>${g}</option>`)}</select></div>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Buat tautan', kind: 'primary', value: 'ok', submit: true }],
    onSubmit: async (_v, x) => {
      const r = await api.post('/api/admin/devices', { name: x.name, display_group: x.display_group });
      await sheet({ title: 'Tautan TV (hanya ditampilkan sekali)', body: html`<p style="margin:0">Buka tautan ini sekali di browser TV. Setelah itu TV tersambung otomatis.</p><input class="input mono" readonly value="${location.origin + r.setup_path}" style="font-size:13px">` });
      await load();
    } });
    return undefined;
  }
  if (d.revoke) {
    if (!(await confirmSheet(`Cabut ${d.name}?`, 'Perangkat ini langsung keluar dan tidak bisa tersambung lagi.', 'Cabut', 'danger-fill'))) return undefined;
    try { await api.post(`/api/admin/devices/${d.revoke}/revoke`, {}); toast('Perangkat dicabut.', 'good'); } catch (ex) { toast(ERROR_TEXT(ex), 'bad'); }
    return load();
  }
  return undefined;
});
app.addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  if (f.matches('[data-settings]')) return saveSettings(f, f.querySelector('button[type="submit"]'));
  if (f.matches('[data-insight-filter]')) { S.insightFilter = { date: f.elements.date.value, days: f.elements.days.value, from: f.elements.from.value, to: f.elements.to.value }; return load(); }
  if (f.matches('[data-recap-filter]')) { S.recapFilter = { date: f.elements.date.value, from: f.elements.from.value, to: f.elements.to.value }; return load(); }
  if (f.matches('[data-order-filter]')) { S.orderFilter = { date: f.elements.date.value, table: f.elements.table.value.trim(), status: f.elements.status.value }; return load(); }
  if (f.matches('[data-audit-filter]')) {
    const a = f.elements.prefix.value.trim();
    return api.get('/api/admin/audit?limit=100' + (a ? '&action=' + encodeURIComponent(a) : '')).then((r) => { S.audit = r; render(); }).catch((ex) => toast(ERROR_TEXT(ex), 'bad'));
  }
  return undefined;
});

main();
