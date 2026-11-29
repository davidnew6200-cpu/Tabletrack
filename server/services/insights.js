// Operational Intelligence & Root-Cause Analytics (TableTrack 3.0, Milestone 4).
// Everything here is computed from recorded timestamps and events. Each statement is labelled as one of:
//   fact        — measured directly (a median, a count, a share)
//   possible    — a contributing factor the data is consistent with (never stated as the cause)
//   suggestion  — what to look into
// Recommendations are stored (deduplicated per rule, scope and window) with their status history; interventions
// record what a manager changed so the same metric can be compared before and after, with the sample sizes shown.
import { bad, conflict, notFound } from '../http.js';
import { uid, now, audit, restaurantOf, businessDate } from '../core.js';
import { emit } from '../events.js';
import { zonedMs, stats } from './reports.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const sec = (a, b) => (a != null && b != null && b >= a ? Math.round((b - a) / 1000) : null);
const mmss = (s) => { if (s == null) return '–'; const v = Math.max(0, Math.round(s)); return v >= 600 ? `${Math.floor(v / 60)} mnt` : `${Math.floor(v / 60)}:${String(v % 60).padStart(2, '0')}`; };
const pct = (a, b) => (b ? Math.round((a / b) * 100) : null);
const avg = (a) => { const v = a.filter((x) => x != null); return v.length ? Math.round(v.reduce((s, x) => s + x, 0) / v.length) : null; };
const MIN_N = 10;           // below this a rule does not fire
const ENOUGH_N = 30;        // from this the confidence is "enough data"
const confidence = (n) => (n >= ENOUGH_N ? 'ENOUGH' : 'LIMITED');

export const STAGES = [
  { key: 'accept', label: 'Kirim → diterima dapur', of: (i) => sec(i.submitted_at, i.acknowledged_at) },
  { key: 'queue', label: 'Diterima → mulai masak', of: (i) => sec(i.acknowledged_at, i.started_at) },
  { key: 'prep', label: 'Mulai masak → siap', of: (i) => sec(i.started_at, i.ready_at) },
  { key: 'pass', label: 'Siap → diambil', of: (i) => sec(i.ready_at, i.picked_up_at) },
  { key: 'carry', label: 'Diambil → diantar', of: (i) => sec(i.picked_up_at, i.delivered_at) },
];
/** Segments with a target, used to locate where time past target accumulates. */
const SEGMENTS = [
  { key: 'accept', label: 'menunggu diterima dapur', of: (i) => sec(i.submitted_at, i.acknowledged_at), target: (r) => r.ack_target_sec },
  { key: 'kitchen', label: 'di dapur (antre + masak)', of: (i) => sec(i.acknowledged_at, i.ready_at), target: (r, i) => Math.max(60, i.ready_target_sec - r.ack_target_sec) },
  { key: 'pass', label: 'menunggu diambil di pass', of: (i) => sec(i.ready_at, i.picked_up_at), target: (r) => r.pickup_target_sec },
  { key: 'carry', label: 'dibawa ke meja', of: (i) => sec(i.picked_up_at, i.delivered_at), target: (r) => r.delivery_target_sec },
];

/** Day-by-day windows: `days` days ending at `date`, each limited to the shift hours when given (a shift may cross midnight). */
export function windowsOf(r, { date, days = 7, from, to }) {
  const end = date || businessDate(now(), r.timezone);
  const d = Math.max(1, Math.min(60, Number(days) || 7));
  if (!DATE_RE.test(end) || (from && !TIME_RE.test(from)) || (to && !TIME_RE.test(to))) throw bad('RANGE_INVALID', 'Tanggal atau jam tidak valid.');
  const out = [];
  for (let k = d - 1; k >= 0; k--) {
    const day = new Date(Date.parse(end + 'T00:00:00Z') - k * 86_400_000).toISOString().slice(0, 10);
    const s = zonedMs(day, from || '00:00', r.timezone);
    let e = to ? zonedMs(day, to, r.timezone) : zonedMs(day, '00:00', r.timezone) + 86_400_000;
    if (e <= s) e += 86_400_000;
    out.push({ day, start: s, end: e });
  }
  return { end, days: d, from: from || null, to: to || null, windows: out, start: out[0].start, stop: out.at(-1).end,
    key: `${out[0].day}..${end}${from || to ? ` ${from || '00:00'}-${to || '24:00'}` : ''}` };
}
const inWindows = (w, ms) => w.windows.some((x) => ms >= x.start && ms < x.end);

function itemRows(db, r, w) {
  return db.all(`SELECT i.*, o.submitted_at, o.table_id, t.zone_id, s.code AS station_code, s.name AS station_name, s.ready_target_sec
                 FROM order_items i JOIN orders o ON o.id = i.order_id JOIN dining_tables t ON t.id = o.table_id JOIN stations s ON s.id = i.station_id
                 WHERE o.restaurant_id = ? AND o.submitted_at >= ? AND o.submitted_at < ?`, r.id, w.start, w.stop).filter((i) => inWindows(w, i.submitted_at));
}

function stageTable(r, rows) {
  const out = STAGES.map((s) => { const v = rows.map(s.of); return { key: s.key, label: s.label, ...stats(v), avg: avg(v) }; });
  // Target compliance for the steps that have a target (same rules as the live screens).
  const add = (key, vals, limit) => { const x = out.find((o) => o.key === key); const v = vals.filter((q) => q != null); x.target_sec = limit; x.over = v.filter((q) => q > limit).length; x.compliance = pct(v.length - x.over, v.length); };
  add('accept', rows.map((i) => sec(i.submitted_at, i.acknowledged_at)), r.ack_target_sec);
  add('pass', rows.map((i) => sec(i.ready_at, i.picked_up_at)), r.pickup_target_sec);
  add('carry', rows.map((i) => sec(i.picked_up_at, i.delivered_at)), r.delivery_target_sec);
  const cook = rows.filter((i) => i.ready_at); // ready target counts from the moment the order was sent
  const cookOver = cook.filter((i) => sec(i.submitted_at, i.ready_at) > i.ready_target_sec).length;
  const rtd = rows.map((i) => sec(i.ready_at, i.delivered_at));
  return { stages: out, kitchen: { n: cook.length, over: cookOver, compliance: pct(cook.length - cookOver, cook.length), ...stats(cook.map((i) => sec(i.submitted_at, i.ready_at))) },
    ready_to_delivered: { ...stats(rtd), avg: avg(rtd) }, delayed_items: rows.filter((i) => SEGMENTS.some((s) => { const v = s.of(i); return v != null && v > s.target(r, i); })).length };
}

function bottleneck(r, rows) {
  const sums = SEGMENTS.map((s) => ({ key: s.key, label: s.label, excess_sec: rows.reduce((t, i) => { const v = s.of(i); return t + (v == null ? 0 : Math.max(0, v - s.target(r, i))); }, 0),
    items: rows.filter((i) => { const v = s.of(i); return v != null && v > s.target(r, i); }).length }));
  const total = sums.reduce((t, x) => t + x.excess_sec, 0);
  for (const x of sums) x.share = total ? Math.round((x.excess_sec / total) * 100) : 0;
  const top = [...sums].sort((a, b) => b.excess_sec - a.excess_sec)[0];
  const statement = !total ? 'Tidak ada tahap yang melewati target dalam rentang ini.'
    : top.share >= 40 ? `Sebagian besar waktu lewat target (${top.share}% dari ${mmss(total)}) terjadi saat makanan ${top.label}.`
      : `Waktu lewat target tersebar di beberapa tahap; terbesar saat makanan ${top.label} (${top.share}%).`;
  return { total_excess_sec: total, segments: sums, top: total ? top.key : null, statement };
}

function trends(r, rows, w) {
  const hourOf = (ms) => Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: r.timezone }).format(new Date(ms)));
  const group = (keyOf) => { const m = new Map(); for (const i of rows) { const k = keyOf(i); if (!m.has(k)) m.set(k, []); m.get(k).push(i); } return m; };
  const late = (list) => list.filter((i) => SEGMENTS.some((s) => { const v = s.of(i); return v != null && v > s.target(r, i); })).length;
  const byHour = [...group((i) => hourOf(i.submitted_at)).entries()].sort((a, b) => a[0] - b[0]).map(([h, list]) => ({
    hour: h, n: list.length, pass_median: stats(list.map((i) => sec(i.ready_at, i.picked_up_at))).median,
    kitchen_median: stats(list.map((i) => sec(i.submitted_at, i.ready_at))).median, ready_to_delivered_median: stats(list.map((i) => sec(i.ready_at, i.delivered_at))).median,
    late: late(list), late_pct: pct(late(list), list.length) }));
  const byDay = w.windows.map((x) => { const list = rows.filter((i) => i.submitted_at >= x.start && i.submitted_at < x.end); return {
    day: x.day, n: list.length, kitchen_median: stats(list.map((i) => sec(i.submitted_at, i.ready_at))).median,
    pass_median: stats(list.map((i) => sec(i.ready_at, i.picked_up_at))).median, ready_to_delivered_median: stats(list.map((i) => sec(i.ready_at, i.delivered_at))).median,
    late_pct: pct(late(list), list.length) }; });
  const byStation = [...group((i) => i.station_code).entries()].map(([code, list]) => { const cook = list.filter((i) => i.ready_at); const over = cook.filter((i) => sec(i.submitted_at, i.ready_at) > i.ready_target_sec).length; return {
    code, name: list[0].station_name, n: list.length, target_sec: list[0].ready_target_sec, kitchen: stats(cook.map((i) => sec(i.submitted_at, i.ready_at))),
    prep_median: stats(list.map((i) => sec(i.started_at, i.ready_at))).median, queue_median: stats(list.map((i) => sec(i.acknowledged_at, i.started_at))).median,
    cooked: cook.length, over, compliance: pct(cook.length - over, cook.length) }; }).sort((a, b) => (a.compliance ?? 101) - (b.compliance ?? 101));
  const byItem = [...group((i) => i.menu_item_id).entries()].filter(([, list]) => list.length >= 5).map(([id, list]) => { const cook = list.filter((i) => i.ready_at); const over = cook.filter((i) => sec(i.submitted_at, i.ready_at) > i.ready_target_sec).length; return {
    menu_item_id: id, name: list[0].name_snapshot, station: list[0].station_name, n: list.length, prep_median: stats(list.map((i) => sec(i.started_at, i.ready_at))).median,
    kitchen_p90: stats(cook.map((i) => sec(i.submitted_at, i.ready_at))).p90, over, over_pct: pct(over, cook.length),
    unavailable: list.filter((i) => i.state === 'UNAVAILABLE').length, disputed: list.filter((i) => i.disputed_at).length }; })
    .sort((a, b) => (b.over_pct ?? 0) - (a.over_pct ?? 0)).slice(0, 10);
  return { by_hour: byHour, by_day: byDay, by_station: byStation, by_item: byItem };
}

function evidence(db, r, w, rows, tbl, tr) {
  const between = (col) => `${col} >= ? AND ${col} < ?`;
  const inW = (list, col) => list.filter((x) => inWindows(w, x[col]));
  const orders = inW(db.all(`SELECT submitted_at FROM orders WHERE restaurant_id = ? AND ${between('submitted_at')}`, r.id, w.start, w.stop), 'submitted_at').length;
  const span = w.stop - w.start;
  const prevW = { ...w, windows: w.windows.map((x) => ({ ...x, start: x.start - span, end: x.end - span })), start: w.start - span, stop: w.stop - span };
  const prevRows = itemRows(db, r, prevW);
  const prevOrders = db.all(`SELECT submitted_at FROM orders WHERE restaurant_id = ? AND ${between('submitted_at')}`, r.id, prevW.start, prevW.stop).filter((x) => inWindows(prevW, x.submitted_at)).length;
  const deliveries = inW(db.all(`SELECT method, created_at FROM deliveries WHERE restaurant_id = ? AND ${between('created_at')}`, r.id, w.start, w.stop), 'created_at');
  const manual = deliveries.filter((d) => d.method === 'MANUAL').length;
  const incidents = inW(db.all(`SELECT i.kind, i.opened_at, s.code AS station_code, s.name AS station_name, oi.name_snapshot AS item_name, oi.menu_item_id
                                FROM incidents i LEFT JOIN stations s ON s.id = i.station_id LEFT JOIN order_items oi ON oi.id = i.item_id
                                WHERE i.restaurant_id = ? AND ${between('i.opened_at')}`, r.id, w.start, w.stop), 'opened_at');
  const count = (kind) => incidents.filter((i) => i.kind === kind);
  const tasks = inW(db.all(`SELECT kind, zone_id, created_at, claimed_at, done_at, outcome FROM tasks WHERE restaurant_id = ? AND ${between('created_at')}`, r.id, w.start, w.stop), 'created_at');
  const exceptionTasks = tasks.filter((t) => ['PICKUP_OVERDUE', 'DELIVERY_OVERDUE', 'ITEM_LEFT_BEHIND', 'DELAY_RISK'].includes(t.kind));
  const claimSecs = exceptionTasks.filter((t) => t.claimed_at).map((t) => sec(t.created_at, t.claimed_at));
  const prevRtd = stats(prevRows.map((i) => sec(i.ready_at, i.delivered_at))).median;
  const zones = new Map(db.all('SELECT id, name FROM zones WHERE restaurant_id = ?', r.id).map((z) => [z.id, z.name]));
  const byZone = [...new Set(exceptionTasks.map((t) => t.zone_id))].map((z) => ({ zone: zones.get(z) || 'tanpa zona', tasks: exceptionTasks.filter((t) => t.zone_id === z).length }))
    .sort((a, b) => b.tasks - a.tasks);
  const peak = [...tr.by_hour].sort((a, b) => b.n - a.n)[0] || null;
  return {
    orders, prev_orders: prevOrders, volume_change_pct: prevOrders ? Math.round(((orders - prevOrders) / prevOrders) * 100) : null,
    items: rows.length, peak_hour: peak ? { hour: peak.hour, n: peak.n } : null,
    ready_to_delivered_median: tbl.ready_to_delivered.median, prev_ready_to_delivered_median: prevRtd,
    deliveries: deliveries.length, manual_deliveries: manual, manual_rate: pct(manual, deliveries.length),
    kitchen_problems: count('KITCHEN_PROBLEM').length, kitchen_problems_by_station: Object.entries(count('KITCHEN_PROBLEM').reduce((m, i) => ({ ...m, [i.station_name || '–']: (m[i.station_name || '–'] || 0) + 1 }), {})),
    device_disconnects: count('DEVICE_DISCONNECTED').length,
    sold_out: count('ITEM_UNAVAILABLE').length, sold_out_by_item: Object.entries(count('ITEM_UNAVAILABLE').reduce((m, i) => ({ ...m, [i.item_name || '–']: (m[i.item_name || '–'] || 0) + 1 }), {})).sort((a, b) => b[1] - a[1]),
    disputes: rows.filter((i) => i.disputed_at).length,
    disputes_by_item: Object.entries(rows.filter((i) => i.disputed_at).reduce((m, i) => ({ ...m, [i.name_snapshot]: (m[i.name_snapshot] || 0) + 1 }), {})).sort((a, b) => b[1] - a[1]),
    exception_tasks: exceptionTasks.length, task_claim_median_sec: stats(claimSecs).median, tasks_unclaimed_closed: exceptionTasks.filter((t) => !t.claimed_at && t.done_at).length,
    tasks_by_zone: byZone,
  };
}

/** Rule-based recommendations. Each carries the fact, the numbers, possible contributing factors and a suggestion. */
function recommendationsOf(r, w, tbl, bott, tr, ev) {
  const out = [];
  const stage = (k) => tbl.stages.find((s) => s.key === k);
  const pass = stage('pass');
  if (pass.n >= MIN_N && pass.compliance != null && pass.compliance < 80) {
    const worst = [...tr.by_hour].filter((h) => h.pass_median != null && h.n >= 3).sort((a, b) => b.pass_median - a.pass_median)[0];
    out.push({ code: 'PICKUP_DELAY', scope_key: worst ? `${worst.hour}` : '', n: pass.n, link: 'insights',
      observed: `Makanan menunggu di pass lebih lama dari target pada ${100 - pass.compliance}% item (${pass.over} dari ${pass.n}); median ${mmss(pass.median)}, target ${mmss(r.pickup_target_sec)}.`,
      evidence: { pass_median_sec: pass.median, pass_p90_sec: pass.p90, compliance_pct: pass.compliance, n: pass.n, worst_hour: worst?.hour ?? null, worst_hour_median_sec: worst?.pass_median ?? null, share_of_excess_pct: bott.segments.find((s) => s.key === 'pass')?.share ?? 0 },
      possible: ['Jumlah pelayan atau runner pada jam ramai', 'Tugas ambil yang lama tidak diambil', 'Letak pass jauh dari zona meja'],
      suggestion: worst ? `Tinjau jumlah pelayan/runner antara ${String(worst.hour).padStart(2, '0')}.00–${String((worst.hour + 1) % 24).padStart(2, '0')}.00, saat tunggu di pass paling panjang (median ${mmss(worst.pass_median)}).` : 'Tinjau jumlah pelayan/runner pada jam ramai.' });
  }
  for (const s of tr.by_station) {
    if (s.cooked >= MIN_N && s.compliance != null && s.compliance < 75) {
      out.push({ code: 'STATION_SLOW', scope_key: s.code, n: s.cooked, link: 'insights',
        observed: `Stasiun ${s.name} melewati target siap pada ${100 - s.compliance}% item (${s.over} dari ${s.cooked}); median ${mmss(s.kitchen.median)}, target ${mmss(s.target_sec)}.`,
        evidence: { station: s.code, compliance_pct: s.compliance, n: s.cooked, kitchen_median_sec: s.kitchen.median, kitchen_p90_sec: s.kitchen.p90, queue_median_sec: s.queue_median, prep_median_sec: s.prep_median, target_sec: s.target_sec },
        possible: [s.queue_median != null && s.prep_median != null && s.queue_median > s.prep_median ? 'Antrean sebelum mulai masak lebih panjang dari waktu masaknya' : 'Waktu masak itu sendiri panjang', 'Kapasitas stasiun saat jam ramai', 'Target siap terlalu ketat untuk menu ini'],
        suggestion: `Tinjau kapasitas dan alur persiapan ${s.name}: bantuan saat jam ramai, persiapan awal (mise en place), atau sesuaikan target bila memang tidak realistis.` });
    }
  }
  const accept = stage('accept');
  if (accept.n >= MIN_N && accept.compliance != null && accept.compliance < 80) {
    out.push({ code: 'ACCEPT_DELAY', scope_key: '', n: accept.n, link: 'insights',
      observed: `Tiket baru terlambat ditekan "Terima" pada ${100 - accept.compliance}% item (${accept.over} dari ${accept.n}); median ${mmss(accept.median)}, target ${mmss(r.ack_target_sec)}.`,
      evidence: { accept_median_sec: accept.median, accept_p90_sec: accept.p90, compliance_pct: accept.compliance, n: accept.n },
      possible: ['Tablet dapur jauh dari tempat koki bekerja', 'Koki terbiasa menunggu tiket kertas', 'Banyak tiket masuk bersamaan'],
      suggestion: 'Periksa posisi tablet dapur dan siapa yang bertugas menekan Terima saat ramai.' });
  }
  if (ev.deliveries >= MIN_N && ev.manual_rate >= 15) {
    out.push({ code: 'MANUAL_VERIFY', scope_key: '', n: ev.deliveries, link: 'recap',
      observed: `Verifikasi antar manual dipakai pada ${ev.manual_rate}% pengantaran (${ev.manual_deliveries} dari ${ev.deliveries}).`,
      evidence: { manual_rate_pct: ev.manual_rate, manual: ev.manual_deliveries, deliveries: ev.deliveries },
      possible: ['Kartu kode meja rusak atau sulit dibaca', 'Pelayan menganggap mengetik kode terlalu lama'],
      suggestion: 'Periksa kartu kode/QR di meja dan tanyakan ke pelayan apa yang menyulitkan.' });
  }
  for (const [name, n] of ev.sold_out_by_item.filter(([, k]) => k >= 3)) {
    out.push({ code: 'SOLDOUT_REPEAT', scope_key: name, n, link: 'insights', observed: `${name} dilaporkan habis ${n} kali dalam rentang ini.`,
      evidence: { item: name, reports: n }, possible: ['Stok awal kurang untuk permintaan', 'Persiapan bahan terlambat'], suggestion: `Periksa jumlah stok awal dan persiapan ${name} sebelum buka.` });
  }
  if (ev.device_disconnects >= 3) {
    out.push({ code: 'DEVICE_DISCONNECT', scope_key: '', n: ev.device_disconnects, link: 'ops', observed: `Perangkat dapur terputus ${ev.device_disconnects} kali.`,
      evidence: { disconnects: ev.device_disconnects }, possible: ['Sinyal Wi-Fi lemah di dapur', 'Tablet atau TV kehabisan daya / mode tidur'], suggestion: 'Periksa Wi-Fi dan pengaturan daya perangkat dapur.' });
  }
  const repeatItem = ev.disputes_by_item.find(([, k]) => k >= 2);
  if (ev.disputes >= 3 || repeatItem) {
    out.push({ code: 'MISSING_REPEAT', scope_key: repeatItem ? repeatItem[0] : '', n: ev.disputes, link: 'recap',
      observed: `${ev.disputes} item dilaporkan tamu belum diterima${repeatItem ? `; ${repeatItem[0]} ${repeatItem[1]} kali` : ''}.`,
      evidence: { disputes: ev.disputes, by_item: ev.disputes_by_item.slice(0, 5) }, possible: ['Item diantar ke meja lain', 'Item kecil (minuman, saus) tertinggal saat antar', 'Laporan karena tamu tidak melihat item datang'],
      suggestion: 'Tinjau riwayat antar item yang dilaporkan (siapa mengambil, kapan diverifikasi) sebelum menyimpulkan.' });
  }
  if (ev.prev_orders >= 10 && ev.orders >= 20 && ev.volume_change_pct >= 50 && ev.prev_ready_to_delivered_median && ev.ready_to_delivered_median
      && ev.ready_to_delivered_median >= ev.prev_ready_to_delivered_median * 1.2) {
    out.push({ code: 'VOLUME_SPIKE', scope_key: '', n: ev.orders, link: 'insights',
      observed: `Pesanan naik ${ev.volume_change_pct}% (${ev.prev_orders} → ${ev.orders}) dan median siap → diantar naik dari ${mmss(ev.prev_ready_to_delivered_median)} ke ${mmss(ev.ready_to_delivered_median)}.`,
      evidence: { orders: ev.orders, prev_orders: ev.prev_orders, rtd_median_sec: ev.ready_to_delivered_median, prev_rtd_median_sec: ev.prev_ready_to_delivered_median, peak_hour: ev.peak_hour },
      possible: ['Staf tidak bertambah saat pesanan naik'], suggestion: `Pertimbangkan tambahan staf pada jam ramai${ev.peak_hour ? ` (sekitar ${String(ev.peak_hour.hour).padStart(2, '0')}.00)` : ''}.` });
  }
  if (ev.exception_tasks >= 5 && ev.task_claim_median_sec != null && ev.task_claim_median_sec > 180) {
    out.push({ code: 'TASK_SLOW_CLAIM', scope_key: '', n: ev.exception_tasks, link: 'staff',
      observed: `Tugas penjaga diambil rata-rata setelah ${mmss(ev.task_claim_median_sec)} (median, ${ev.exception_tasks} tugas).`,
      evidence: { tasks: ev.exception_tasks, claim_median_sec: ev.task_claim_median_sec, by_zone: ev.tasks_by_zone },
      possible: ['Pelayan tidak melihat layar saat sibuk', 'Pembagian zona tidak seimbang'], suggestion: 'Tinjau pembagian zona dan jumlah pelayan; tunjuk satu orang pemantau tugas saat jam ramai.' });
  }
  return out.map((x) => ({ ...x, confidence: confidence(x.n) }));
}

function upsertRecommendations(db, r, w, recs) {
  const at = now();
  const kept = [];
  for (const x of recs) {
    const evidenceJson = JSON.stringify({ ...x.evidence, possible: x.possible, n: x.n });
    const cur = db.get('SELECT * FROM ops_recommendations WHERE restaurant_id = ? AND code = ? AND scope_key = ? AND window_key = ?', r.id, x.code, x.scope_key, w.key);
    if (cur) {
      db.run('UPDATE ops_recommendations SET observed = ?, evidence_json = ?, suggestion = ?, confidence = ?, updated_at = ? WHERE id = ?', x.observed, evidenceJson, x.suggestion, x.confidence, at, cur.id);
      kept.push(cur.id);
    } else {
      const id = uid();
      db.run(`INSERT INTO ops_recommendations (id, restaurant_id, code, scope_key, window_key, window_start, window_end, observed, evidence_json, suggestion, confidence, link, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, r.id, x.code, x.scope_key, w.key, w.start, w.stop, x.observed, evidenceJson, x.suggestion, x.confidence, x.link, at, at);
      db.run('INSERT INTO ops_recommendation_events (recommendation_id, at, actor_id, action, note) VALUES (?,?,?,?,?)', id, at, null, 'CREATE', x.observed);
      kept.push(id);
    }
  }
  return kept;
}
const recOut = (db, row) => ({ id: row.id, code: row.code, scope_key: row.scope_key, window_key: row.window_key, observed: row.observed, evidence: JSON.parse(row.evidence_json),
  suggestion: row.suggestion, confidence: row.confidence, link: row.link, state: row.state, intervention_id: row.intervention_id, created_at: row.created_at, updated_at: row.updated_at, version: row.version,
  events: db.all(`SELECT e.at, e.action, e.note, s.display_name AS actor_name FROM ops_recommendation_events e LEFT JOIN staff s ON s.id = e.actor_id WHERE e.recommendation_id = ? ORDER BY e.id`, row.id) });

/** The insights page: stage analytics, bottleneck, trends, evidence and (stored) recommendations for a window. */
export function operationalInsights(db, actor, q = {}) {
  const r = restaurantOf(db, actor.restaurant_id);
  const w = windowsOf(r, q);
  const rows = itemRows(db, r, w);
  const tbl = stageTable(r, rows);
  const bott = bottleneck(r, rows);
  const tr = trends(r, rows, w);
  const ev = evidence(db, r, w, rows, tbl, tr);
  const ids = upsertRecommendations(db, r, w, recommendationsOf(r, w, tbl, bott, tr, ev));
  const current = ids.map((id) => recOut(db, db.get('SELECT * FROM ops_recommendations WHERE id = ?', id)));
  const history = db.all(`SELECT * FROM ops_recommendations WHERE restaurant_id = ? AND id NOT IN (${ids.map(() => '?').join(',') || "''"}) ORDER BY updated_at DESC LIMIT 20`, r.id, ...ids)
    .map((row) => recOut(db, row));
  // Task outcomes in the window (how the guardian and staff responded).
  const tasks = db.all(`SELECT kind, created_at, claimed_at, done_at, outcome FROM tasks WHERE restaurant_id = ? AND created_at >= ? AND created_at < ?`, r.id, w.start, w.stop)
    .filter((t) => inWindows(w, t.created_at));
  const kinds = [...new Set(tasks.map((t) => t.kind))].map((k) => { const l = tasks.filter((t) => t.kind === k); return {
    kind: k, n: l.length, claim_median_sec: stats(l.filter((t) => t.claimed_at).map((t) => sec(t.created_at, t.claimed_at))).median,
    done_median_sec: stats(l.filter((t) => t.done_at).map((t) => sec(t.created_at, t.done_at))).median,
    resolved_by_event: l.filter((t) => t.outcome === 'RESOLVED_BY_EVENT').length, handled: l.filter((t) => t.outcome === 'HANDLED').length,
    cancelled: l.filter((t) => t.outcome === 'CANCELLED').length, open: l.filter((t) => !t.done_at).length }; }).sort((a, b) => b.n - a.n);
  return { server_now: now(), window: { end: w.end, days: w.days, from: w.from, to: w.to, start: w.start, stop: w.stop, key: w.key },
    targets: { ack_target_sec: r.ack_target_sec, pickup_target_sec: r.pickup_target_sec, delivery_target_sec: r.delivery_target_sec },
    items: rows.length, ...tbl, bottleneck: bott, trends: tr, evidence: ev, recommendations: current, recommendation_history: history, task_outcomes: kinds,
    note: 'Fakta diukur langsung dari catatan. "Kemungkinan" bukan penyebab yang terbukti. Saran adalah hal yang perlu dicek.' };
}

export function actOnRecommendation(db, actor, id, action, body = {}) {
  const row = db.get('SELECT * FROM ops_recommendations WHERE id = ? AND restaurant_id = ?', id, actor.restaurant_id);
  if (!row) throw notFound('Rekomendasi tidak ditemukan.');
  if (body.version !== undefined && Number(body.version) !== row.version) throw conflict('VERSION_CONFLICT', 'Rekomendasi ini baru saja diubah. Tampilan diperbarui.');
  const at = now();
  let to; let note = null; let interventionId = row.intervention_id;
  if (action === 'ack') to = 'ACKNOWLEDGED';
  else if (action === 'dismiss') { note = String(body.reason || '').trim(); if (note.length < 5) throw bad('REASON_REQUIRED', 'Tulis alasan minimal 5 karakter.'); to = 'DISMISSED'; }
  else if (action === 'act') {
    const iv = createIntervention(db, actor, { ...body, recommendation_id: row.id });
    interventionId = iv.id; to = 'ACTED'; note = iv.title;
  } else throw bad('UNKNOWN_ACTION', 'Aksi tidak dikenal.');
  db.run('UPDATE ops_recommendations SET state = ?, intervention_id = ?, updated_at = ?, version = version + 1 WHERE id = ?', to, interventionId, at, row.id);
  db.run('INSERT INTO ops_recommendation_events (recommendation_id, at, actor_id, action, note) VALUES (?,?,?,?,?)', row.id, at, actor.id, action.toUpperCase(), note);
  audit(db, actor, 'recommendation.' + action, 'ops_recommendation', row.id, { before: { state: row.state }, after: { state: to }, reason: note });
  emit(db, actor.restaurant_id, 'insight', { entityId: row.id });
  return recOut(db, db.get('SELECT * FROM ops_recommendations WHERE id = ?', row.id));
}

// ---------------------------------------------------------------- interventions and before/after
const CATEGORIES = ['STAFFING', 'KITCHEN', 'TARGETS', 'PROCEDURE', 'EQUIPMENT', 'OTHER'];
export const METRICS = { ready_to_delivered: 'Siap → diantar', pass: 'Siap → diambil', carry: 'Diambil → diantar', accept: 'Kirim → diterima dapur', kitchen: 'Kirim → siap (dapur)', manual_rate: 'Verifikasi antar manual (%)' };
const validMetric = (db, rid, m) => m in METRICS || (/^station_cook:[A-Z0-9_]+$/.test(m) && !!db.get('SELECT 1 FROM stations WHERE restaurant_id = ? AND code = ?', rid, m.split(':')[1]));

export function createIntervention(db, actor, b) {
  const title = String(b.title || '').trim();
  if (title.length < 3 || title.length > 80) throw bad('TITLE_REQUIRED', 'Judul perubahan 3–80 karakter.');
  if (!CATEGORIES.includes(b.category)) throw bad('CATEGORY_REQUIRED', 'Pilih jenis perubahan.');
  if (!validMetric(db, actor.restaurant_id, b.metric)) throw bad('METRIC_REQUIRED', 'Pilih ukuran yang dibandingkan.');
  const days = Number(b.window_days ?? 7);
  if (!Number.isInteger(days) || days < 1 || days > 60) throw bad('WINDOW_INVALID', 'Jangka pembanding 1–60 hari.');
  const at = now();
  const started = b.started_at == null ? at : Number(b.started_at);
  if (!Number.isFinite(started) || started > at + 86_400_000 || started < at - 60 * 86_400_000) throw bad('START_INVALID', 'Tanggal mulai harus dalam 60 hari terakhir.');
  const id = uid();
  db.run(`INSERT INTO interventions (id, restaurant_id, title, category, description, metric, window_days, started_at, recommendation_id, created_by, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, actor.restaurant_id, title, b.category, b.description ? String(b.description).trim().slice(0, 400) : null, b.metric, days, started,
  b.recommendation_id || null, actor.id, at);
  audit(db, actor, 'intervention.create', 'intervention', id, { after: { title, category: b.category, metric: b.metric, started_at: started } });
  emit(db, actor.restaurant_id, 'insight', { entityId: id });
  return interventionOut(db, db.get('SELECT * FROM interventions WHERE id = ?', id));
}

export function endIntervention(db, actor, id) {
  const iv = db.get('SELECT * FROM interventions WHERE id = ? AND restaurant_id = ?', id, actor.restaurant_id);
  if (!iv) throw notFound('Perubahan tidak ditemukan.');
  if (iv.ended_at) return interventionOut(db, iv);
  db.run('UPDATE interventions SET ended_at = ? WHERE id = ?', now(), id);
  audit(db, actor, 'intervention.end', 'intervention', id, {});
  return interventionOut(db, db.get('SELECT * FROM interventions WHERE id = ?', id));
}

function metricValues(db, rid, metric, start, stop) {
  if (metric === 'manual_rate') {
    const d = db.all('SELECT method FROM deliveries WHERE restaurant_id = ? AND created_at >= ? AND created_at < ?', rid, start, stop);
    return { n: d.length, value: pct(d.filter((x) => x.method === 'MANUAL').length, d.length), unit: '%' };
  }
  const rows = db.all(`SELECT i.*, o.submitted_at, s.code AS station_code FROM order_items i JOIN orders o ON o.id = i.order_id JOIN stations s ON s.id = i.station_id
                       WHERE o.restaurant_id = ? AND o.submitted_at >= ? AND o.submitted_at < ?`, rid, start, stop);
  const f = { ready_to_delivered: (i) => sec(i.ready_at, i.delivered_at), pass: (i) => sec(i.ready_at, i.picked_up_at), carry: (i) => sec(i.picked_up_at, i.delivered_at),
    accept: (i) => sec(i.submitted_at, i.acknowledged_at), kitchen: (i) => sec(i.submitted_at, i.ready_at) };
  const [m, code] = metric.split(':');
  const vals = m === 'station_cook' ? rows.filter((i) => i.station_code === code).map((i) => sec(i.acknowledged_at, i.ready_at)) : rows.map(f[m]);
  const s = stats(vals);
  return { n: s.n, value: s.median, p90: s.p90, unit: 'sec' };
}

/** Before vs after on equal windows. Says "not enough data" below 20 samples on either side, and never claims causation. */
export function evaluateIntervention(db, iv, at = now()) {
  const D = iv.window_days * 86_400_000;
  const before = metricValues(db, iv.restaurant_id, iv.metric, iv.started_at - D, iv.started_at);
  const afterEnd = Math.min(iv.started_at + D, iv.ended_at || at, at);
  const after = afterEnd > iv.started_at ? metricValues(db, iv.restaurant_id, iv.metric, iv.started_at, afterEnd) : { n: 0, value: null, unit: before.unit };
  let verdict; let change = null;
  if (before.n < 20 || after.n < 20 || before.value == null || after.value == null) verdict = 'INSUFFICIENT';
  else {
    change = before.value ? Math.round(((after.value - before.value) / before.value) * 100) : null;
    verdict = change == null ? 'INSUFFICIENT' : change <= -10 ? 'IMPROVED' : change >= 10 ? 'WORSE' : 'NO_CLEAR_CHANGE';
  }
  const text = { INSUFFICIENT: `Data belum cukup untuk dibandingkan (sebelum ${before.n}, sesudah ${after.n}; perlu minimal 20 di tiap sisi).`,
    IMPROVED: `Ukuran membaik ${Math.abs(change)}% sesudah perubahan. Ini tidak membuktikan perubahan itu penyebabnya; faktor lain (volume, menu, staf) juga bisa berpengaruh.`,
    WORSE: `Ukuran memburuk ${change}% sesudah perubahan. Periksa faktor lain sebelum menyimpulkan.`,
    NO_CLEAR_CHANGE: `Tidak ada perubahan jelas (${change > 0 ? '+' : ''}${change}%).` }[verdict];
  return { before: { ...before, from: iv.started_at - D, to: iv.started_at }, after: { ...after, from: iv.started_at, to: afterEnd }, change_pct: change, verdict, text };
}
function interventionOut(db, iv) {
  const by = db.get('SELECT display_name FROM staff WHERE id = ?', iv.created_by)?.display_name || null;
  return { ...iv, created_by_name: by, metric_label: iv.metric.startsWith('station_cook:') ? `Diterima → siap, stasiun ${iv.metric.split(':')[1]}` : METRICS[iv.metric], evaluation: evaluateIntervention(db, iv) };
}
export function listInterventions(db, actor) {
  return { metrics: METRICS, categories: CATEGORIES, interventions: db.all('SELECT * FROM interventions WHERE restaurant_id = ? ORDER BY started_at DESC LIMIT 50', actor.restaurant_id).map((iv) => interventionOut(db, iv)) };
}
