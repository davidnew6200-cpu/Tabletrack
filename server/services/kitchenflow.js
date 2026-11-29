// Smart Kitchen Flow (TableTrack 3.0, Milestone 2). Rule-based and explainable: every number has a stated source.
//
// Priority score of a dish that is not ready yet (higher = do sooner):
//   score = w.age · t/T  +  w.risk · max(0, (t + d − T) / T)  +  w.queue · min(2, q/c)  +  w.dep · D
//     t  seconds since the order was sent            T  the station's ready target
//     d  remaining preparation estimate (0 when no estimate exists — then the risk term is 0 and the screen says so)
//     q/c the station's open dishes over its capacity (0 when capacity is not set)
//     D  1 when a later course of the same table waits for this dish (e.g. soup base before meat)
// Estimates: median start→ready of the last 14 days when there are at least 20 dishes of that item; otherwise the
// manager's configured estimate; otherwise none. A cook's pin always wins over the score.
import { now, audit } from '../core.js';
import { bad, forbidden, notFound } from '../http.js';
import { emit } from '../events.js';

export const DEFAULT_WEIGHTS = Object.freeze({ age: 1, risk: 1.5, queue: 0.5, dep: 1 });
export const HISTORY_DAYS = 14;
export const MIN_SAMPLES = 20;
const KITCHEN = ['SUBMITTED', 'ACKNOWLEDGED', 'PREPARING'];
const DONE_FOR_COURSE = ['READY', 'PICKED_UP', 'DELIVERED', 'UNAVAILABLE', 'CANCELLED', 'VOIDED', 'DISPUTED'];
const mmss = (s) => { const v = Math.max(0, Math.round(s)); return v >= 600 ? `${Math.floor(v / 60)} mnt` : `${Math.floor(v / 60)}:${String(v % 60).padStart(2, '0')}`; };

export function weightsOf(r) {
  try { const w = JSON.parse(r.priority_weights || '{}'); return { ...DEFAULT_WEIGHTS, ...Object.fromEntries(Object.entries(w).filter(([k, v]) => k in DEFAULT_WEIGHTS && Number.isFinite(v))) }; }
  catch { return { ...DEFAULT_WEIGHTS }; }
}

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length % 2 ? s[(s.length - 1) / 2] : Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2); };

/** Map menu_item_id → { sec, source: 'history' | 'configured', n } for items that have an estimate. */
export function estimates(db, restaurantId, at = now()) {
  const hist = new Map();
  for (const x of db.all(`SELECT menu_item_id, (ready_at - started_at) / 1000 AS sec FROM order_items
                          WHERE restaurant_id = ? AND ready_at IS NOT NULL AND started_at IS NOT NULL AND ready_at >= ? AND ready_at > started_at`,
  restaurantId, at - HISTORY_DAYS * 86_400_000)) {
    if (!hist.has(x.menu_item_id)) hist.set(x.menu_item_id, []);
    hist.get(x.menu_item_id).push(x.sec);
  }
  const out = new Map();
  for (const m of db.all('SELECT id, prep_estimate_sec FROM menu_items WHERE restaurant_id = ?', restaurantId)) {
    const h = hist.get(m.id) || [];
    if (h.length >= MIN_SAMPLES) out.set(m.id, { sec: median(h), source: 'history', n: h.length });
    else if (m.prep_estimate_sec) out.set(m.id, { sec: m.prep_estimate_sec, source: 'configured', n: h.length });
  }
  return out;
}

/**
 * Everything the kitchen board, the guardian and the manager need about dishes not yet ready:
 * items with their priority, per-station load and the kitchen alerts. One pass, from persisted rows only.
 */
export function kitchenState(db, r, at = now()) {
  const w = weightsOf(r);
  const est = estimates(db, r.id, at);
  const stations = db.all('SELECT * FROM stations WHERE restaurant_id = ? AND active = 1 ORDER BY sort, name', r.id);
  // Open dishes of open sessions (kitchen states and READY, for courses and pickup alerts).
  const rows = db.all(`SELECT i.*, o.display_no, o.submitted_at, o.session_id, o.table_id, t.label AS table_label, t.zone_id,
                       m.course, m.hold_until_ready, s.code AS station_code, s.name AS station_name, s.ready_target_sec
                       FROM order_items i JOIN orders o ON o.id = i.order_id JOIN dining_tables t ON t.id = o.table_id
                       JOIN menu_items m ON m.id = i.menu_item_id JOIN stations s ON s.id = i.station_id
                       WHERE i.restaurant_id = ? AND i.state IN ('SUBMITTED','ACKNOWLEDGED','PREPARING','READY') ORDER BY o.submitted_at, i.rowid`, r.id);
  // Course context per session: unfinished first-course dishes and the later dishes that wait on them.
  const sessionCourses = new Map();
  const sessIds = [...new Set(rows.map((x) => x.session_id))];
  for (const sid of sessIds) {
    const all = db.all(`SELECT i.id, i.name_snapshot, i.qty, i.state, m.course FROM order_items i JOIN orders o ON o.id = i.order_id JOIN menu_items m ON m.id = i.menu_item_id
                        WHERE o.session_id = ? AND m.course IS NOT NULL`, sid);
    sessionCourses.set(sid, all);
  }

  const load = new Map(stations.map((s) => [s.id, { station_id: s.id, code: s.code, name: s.name, display_group: s.display_group, capacity: s.capacity ?? null,
    ready_target_sec: s.ready_target_sec, queued: 0, preparing: 0, ready: 0, open: 0, ratio: null, status: 'UNKNOWN', est_work_sec: 0, unknown_items: 0, at_risk: 0, late: 0 }]));
  for (const i of rows) {
    const L = load.get(i.station_id); if (!L) continue;
    if (i.state === 'READY') { L.ready++; continue; }
    if (i.state === 'PREPARING') L.preparing++; else L.queued++;
    L.open++;
  }
  for (const L of load.values()) {
    if (L.capacity) { L.ratio = Math.round((L.open / L.capacity) * 100) / 100; L.status = L.ratio >= 1 ? 'OVER' : L.ratio >= 0.8 ? 'NEAR' : 'OK'; }
  }

  const items = [];
  for (const i of rows.filter((x) => KITCHEN.includes(x.state))) {
    const L = load.get(i.station_id);
    const T = i.ready_target_sec;
    const t = Math.max(0, (at - i.submitted_at) / 1000);
    const e = est.get(i.menu_item_id) || null;
    const remaining = e ? (i.state === 'PREPARING' && i.started_at ? Math.max(0, e.sec - (at - i.started_at) / 1000) : e.sec) : null;
    if (L) { if (remaining == null) L.unknown_items++; else L.est_work_sec += Math.round(remaining * i.qty); }
    const ageTerm = t / T;
    const riskTerm = remaining == null ? 0 : Math.max(0, (t + remaining - T) / T);
    const queueTerm = L?.ratio == null ? 0 : Math.min(2, L.ratio);
    const course = sessionCourses.get(i.session_id) || [];
    const waitingOnMe = i.course ? course.filter((x) => x.course > i.course && !DONE_FOR_COURSE.includes(x.state)) : [];
    const blockers = i.course ? course.filter((x) => x.course < i.course && !DONE_FOR_COURSE.includes(x.state)) : [];
    const dep = waitingOnMe.length ? 1 : 0;
    const hold = !!i.hold_until_ready && blockers.length > 0 && i.state !== 'PREPARING';
    const parts = { age: Math.round(ageTerm * 100) / 100, risk: Math.round(riskTerm * 100) / 100, queue: Math.round(queueTerm * 100) / 100, dep };
    const score = Math.round((w.age * ageTerm + w.risk * riskTerm + w.queue * queueTerm + w.dep * dep) * 100) / 100;
    const reasons = [`${Math.round(ageTerm * 100)}% target terpakai`];
    if (remaining != null) reasons.push(`perkiraan masak ${mmss(remaining)} lagi (${e.source === 'history' ? `riwayat ${e.n} porsi` : 'estimasi manajer'})`);
    else reasons.push('belum ada estimasi waktu masak');
    if (riskTerm > 0) reasons.push(`diperkirakan lewat target ${mmss(t + remaining - T)}`);
    if (queueTerm >= 0.8) reasons.push(`stasiun ${L.name} ${L.status === 'OVER' ? 'penuh' : 'hampir penuh'} (${L.open}/${L.capacity})`);
    if (dep) reasons.push(`ditunggu ${waitingOnMe.slice(0, 2).map((x) => x.name_snapshot).join(', ')}`);
    if (hold) reasons.push(`saran: tunggu ${blockers.slice(0, 2).map((x) => x.name_snapshot).join(', ')} siap dulu (cepat dingin/layu)`);
    const atRisk = riskTerm > 0 || ageTerm >= 1;
    if (L) { if (atRisk) L.at_risk++; if (ageTerm >= 1) L.late++; }
    items.push({ ...i, priority: { score, level: hold ? 'HOLD' : atRisk || score >= 1.5 ? 'HIGH' : score >= 0.8 ? 'MEDIUM' : 'LOW', parts, reasons,
      estimate: e, remaining_sec: remaining == null ? null : Math.round(remaining), at_risk: atRisk, hold, depends_on: blockers.map((x) => x.name_snapshot), needed_by: waitingOnMe.map((x) => x.name_snapshot) } });
  }

  // Kitchen alerts: computed from the state above, one per subject, most serious first, at most 6.
  const alerts = [];
  for (const L of load.values()) {
    if (L.status === 'OVER') alerts.push({ key: `over:${L.code}`, level: 3, station: L.code, text: `Stasiun ${L.name} penuh: ${L.open} item terbuka, kapasitas ${L.capacity}.` });
    else if (L.status === 'NEAR') alerts.push({ key: `near:${L.code}`, level: 2, station: L.code, text: `Stasiun ${L.name} hampir penuh: ${L.open}/${L.capacity}.` });
  }
  for (const i of items) {
    if (i.priority.needed_by.length && i.priority.at_risk) alerts.push({ key: `dep:${i.id}`, level: 3, station: i.station_code, text: `${i.name_snapshot} Meja ${i.table_label} ${i.priority.parts.age >= 1 ? 'terlambat' : 'berisiko terlambat'} dan ditunggu ${i.priority.needed_by.slice(0, 2).join(', ')}.` });
    else if (!i.priority.at_risk && i.priority.parts.age >= 0.8) alerts.push({ key: `deadline:${i.id}`, level: 1, station: i.station_code, text: `${i.name_snapshot} Meja ${i.table_label}: ${Math.round(i.priority.parts.age * 100)}% target terpakai.` });
  }
  const byTableStation = new Map();
  for (const i of items) { const k = `${i.table_id}|${i.station_id}`; byTableStation.set(k, [...(byTableStation.get(k) || []), i]); }
  for (const list of byTableStation.values()) {
    if (list.length >= 3) alerts.push({ key: `pile:${list[0].table_id}:${list[0].station_code}`, level: 2, station: list[0].station_code, text: `${list.length} item Meja ${list[0].table_label} menunggu di ${list[0].station_name}.` });
  }
  const readyLate = rows.filter((x) => x.state === 'READY' && x.ready_at && at - x.ready_at > r.pickup_target_sec * 1000);
  if (readyLate.length) alerts.push({ key: 'ready-waiting', level: 2, station: null, text: `${readyLate.length} item siap menunggu diambil lebih dari ${Math.round(r.pickup_target_sec / 60)} mnt.` });
  alerts.sort((a, b) => b.level - a.level);
  const seen = new Set();
  const dedup = alerts.filter((a) => (seen.has(a.key) ? false : seen.add(a.key)));
  return { at, weights: w, items, load: [...load.values()], alerts: dedup };
}

/** A cook pins a ticket (one order at one station) to the top of its column, or unpins it. Audited. */
export function setPin(db, actor, { order_id, station_code, pinned }) {
  const st = db.get('SELECT id, code FROM stations WHERE restaurant_id = ? AND code = ?', actor.restaurant_id, String(station_code || ''));
  if (!st) throw bad('STATION_REQUIRED', 'Stasiun tidak dikenal.');
  if (actor.role === 'COOK' && actor.stations && !actor.stations.has(st.code)) throw forbidden(`Anda tidak terdaftar di stasiun ${st.code}.`);
  const items = db.all(`SELECT i.id FROM order_items i WHERE i.order_id = ? AND i.station_id = ? AND i.restaurant_id = ? AND i.state IN ('SUBMITTED','ACKNOWLEDGED','PREPARING')`,
    order_id, st.id, actor.restaurant_id);
  if (!items.length) throw notFound('Tiket ini sudah tidak ada di antrean.');
  const at = now();
  for (const i of items) db.run('UPDATE order_items SET kitchen_pinned_at = ?, kitchen_pinned_by = ? WHERE id = ?', pinned ? at : null, pinned ? actor.id : null, i.id);
  const o = db.get('SELECT session_id, table_id FROM orders WHERE id = ?', order_id);
  audit(db, actor, pinned ? 'kitchen.pin' : 'kitchen.unpin', 'order', order_id, { after: { station: st.code, items: items.length }, sessionId: o?.session_id });
  emit(db, actor.restaurant_id, 'item', { entityId: order_id, tableId: o?.table_id });
  return { order_id, station_code: st.code, pinned: !!pinned, pinned_at: pinned ? at : null };
}

/** Order kitchen tickets: pinned first (in pin order), then by priority score, held dishes last. */
export function ticketOrder(a, b) {
  const pa = a.pinned_at || null; const pb = b.pinned_at || null;
  if (pa || pb) { if (pa && pb) return pa - pb; return pa ? -1 : 1; }
  const ha = a.priority?.level === 'HOLD'; const hb = b.priority?.level === 'HOLD';
  if (ha !== hb) return ha ? 1 : -1;
  return (b.priority?.score ?? 0) - (a.priority?.score ?? 0) || a.submitted_at - b.submitted_at;
}
