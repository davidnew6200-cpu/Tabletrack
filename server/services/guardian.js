// Smart Order Guardian + Intelligent Staff Task Engine (TableTrack 3.0, Milestones 1 and 3).
//
// One task model for all operational work. Kinds and what raises them:
//   PICKUP_OVERDUE      food ready at the pass longer than the pickup target (one per table)       → zone waiters
//   DELIVERY_OVERDUE    food carried longer than the delivery target (one per table and carrier)   → that waiter
//   ITEM_LEFT_BEHIND    a dish still in the kitchen n min after the rest of its order was delivered → zone waiters
//   REPEATED_MISSING    a table session reached n missing-item reports                             → managers
//   DELAY_RISK          the kitchen flow predicts a dish will miss its target, or it already has    → zone waiters
//   STATION_OVERLOAD    a station has more open dishes than its capacity                           → managers
//   ASSIST_REQUEST      mirrors an open guest request (Saya ke sana / Selesai stay in sync)         → zone waiters
//   SOLDOUT_FOLLOWUP    mirrors an unavailable dish the guest has not been told about yet           → zone waiters
//   TABLE_CLEANING      mirrors a table waiting to be cleaned                                      → zone waiters
//   MISSING_INVESTIGATION mirrors a dish a guest reported missing, until the manager decides       → zone waiters
// One task per problem episode (subject_key, unique for ever). Tasks close by themselves when the underlying
// condition ends. Claims are exclusive and version-checked; managers reassign, reprioritise, cancel; anyone
// eligible can hand a task to the managers (escalate). Every action is logged in task_events and the audit log.
import { bad, conflict, forbidden, notFound } from '../http.js';
import { uid, now, audit, isManager } from '../core.js';
import { emit } from '../events.js';
import { REQUEST_KIND_LABEL } from '../../shared/model.js';
import { kitchenState } from './kitchenflow.js';
import { updateRequest, tableCleaned } from './tables.js';
import { followupDone } from './items.js';
import { actOnIncident } from './incidents.js';

const KITCHEN = ['SUBMITTED', 'ACKNOWLEDGED', 'PREPARING'];
const OPEN = ['OPEN', 'CLAIMED'];
/** Item tasks whose outcome is the dish moving on; nobody ticks these off by hand (that would hide food at the pass). */
const EVENT_ONLY = new Set(['PICKUP_OVERDUE', 'DELIVERY_OVERDUE']);
/** Kinds raised because something is going wrong; the waiter screen shows these in "Perlu ditangani". */
export const EXCEPTION_KINDS = ['PICKUP_OVERDUE', 'DELIVERY_OVERDUE', 'ITEM_LEFT_BEHIND', 'DELAY_RISK', 'REPEATED_MISSING', 'STATION_OVERLOAD'];
/** Kinds that mirror existing work; finishing the task performs the existing action. */
export const SOURCE_KINDS = ['ASSIST_REQUEST', 'SOLDOUT_FOLLOWUP', 'TABLE_CLEANING', 'MISSING_INVESTIGATION'];
const NOTE_REQUIRED = new Set(['ITEM_LEFT_BEHIND', 'DELAY_RISK', 'REPEATED_MISSING', 'STATION_OVERLOAD', 'MISSING_INVESTIGATION']);
const clock = (ms, tz) => new Date(ms).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', timeZone: tz });
const staffName = (db, id) => (id ? db.get('SELECT display_name FROM staff WHERE id = ?', id)?.display_name : null);
const actorId = (actor) => (actor?.type === 'staff' ? actor.id : null);
const actorRole = (actor) => (actor?.type === 'staff' ? actor.role : 'SYSTEM');
const SYS = (restaurantId) => ({ type: 'system', restaurant_id: restaurantId, role: 'SYSTEM' });

function nextTaskNo(db, restaurantId) {
  const n = db.get(`SELECT coalesce(max(CAST(substr(display_no, 4) AS INTEGER)), 0) AS n FROM tasks WHERE restaurant_id = ?`, restaurantId).n + 1;
  return 'TG-' + String(n).padStart(3, '0');
}
function logTask(db, taskId, actor, action, from, to, note = null, at = now()) {
  db.run('INSERT INTO task_events (task_id, at, actor_id, actor_role, action, from_state, to_state, note) VALUES (?,?,?,?,?,?,?,?)',
    taskId, at, actorId(actor), actorRole(actor), action, from, to, note);
}
const touch = (db, t) => emit(db, t.restaurant_id, 'task', { entityId: t.id, tableId: t.table_id, sessionId: t.session_id });

/** Insert a task unless this problem episode already had one. `assignTo` + `acknowledged` = claimed by that person. */
function raise(db, r, t) {
  if (db.get('SELECT 1 FROM tasks WHERE restaurant_id = ? AND subject_key = ?', r.id, t.subject)) return null;
  const id = uid(); const at = now();
  const state = t.assignTo ? 'CLAIMED' : 'OPEN';
  db.run(`INSERT INTO tasks (id, restaurant_id, display_no, kind, priority, state, subject_key, eligible_role, zone_id, assigned_to, assigned_by, table_id, session_id,
          order_id, item_id, station_id, source_id, title, detail, threshold_sec, due_at, created_at, claimed_at, acknowledged_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  id, r.id, nextTaskNo(db, r.id), t.kind, t.priority || 'NORMAL', state, t.subject, t.role, t.zoneId || null, t.assignTo || null,
  t.acknowledged ? t.assignTo : null, t.tableId || null, t.sessionId || null, t.orderId || null, t.itemId || null, t.stationId || null, t.sourceId || null,
  t.title, t.detail || null, t.thresholdSec ?? null, t.dueAt, at, t.assignTo ? (t.claimedAt || at) : null, t.acknowledged ? (t.claimedAt || at) : null);
  const sys = SYS(r.id);
  logTask(db, id, sys, 'CREATE', null, state, t.title, at);
  if (t.assignTo && t.acknowledged) logTask(db, id, { type: 'staff', id: t.assignTo, role: 'WAITER' }, 'CLAIM', 'OPEN', 'CLAIMED', null, at);
  audit(db, sys, 'task.create', 'task', id, { after: { kind: t.kind, title: t.title, assigned_to: t.assignTo || null }, sessionId: t.sessionId });
  const row = db.get('SELECT * FROM tasks WHERE id = ?', id);
  touch(db, row);
  return row;
}

function closeTask(db, actor, t, { outcome, note, by = actorId(actor) }) {
  const at = now();
  const to = outcome === 'CANCELLED' ? 'CANCELLED' : 'DONE';
  db.run(`UPDATE tasks SET state = ?, done_at = ?, done_by = ?, outcome = ?, outcome_note = ?, version = version + 1 WHERE id = ?`, to, at, by, outcome, note, t.id);
  logTask(db, t.id, actor, outcome === 'RESOLVED_BY_EVENT' ? 'AUTO_CLOSE' : outcome === 'CANCELLED' ? 'CANCEL' : 'DONE', t.state, to, note, at);
  audit(db, actor, 'task.' + (outcome === 'CANCELLED' ? 'cancel' : 'done'), 'task', t.id, { before: { state: t.state }, after: { state: to, outcome }, reason: note, sessionId: t.session_id });
  touch(db, t);
}

const lastEvent = (db, itemId, toState) => db.get('SELECT id, at, actor_id FROM item_events WHERE item_id = ? AND to_state = ? ORDER BY id DESC LIMIT 1', itemId, toState);
const MOVED = { PICKED_UP: 'Diambil', DELIVERED: 'Diantar', READY: 'Siap di pass', PREPARING: 'Dikembalikan ke dapur', UNAVAILABLE: 'Dinyatakan tidak tersedia',
  CANCELLED: 'Dibatalkan', VOIDED: 'Di-void', DISPUTED: 'Dilaporkan belum diterima', ACKNOWLEDGED: 'Diterima dapur', SUBMITTED: 'Menunggu dapur' };

/**
 * Items a pickup / delivery task still covers. Those tasks are per table (and per carrier for deliveries), so a busy
 * table raises one task, not one per dish. The subject key ends with the first episode id the task covered; dishes of
 * that episode or later still count, so the task stays open until the table's waiting food has all moved on.
 */
function coveredItems(db, t) {
  const p = t.subject_key.split(':');
  if (t.kind === 'PICKUP_OVERDUE') {
    return db.all(`SELECT i.id FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.table_id = ? AND i.state = 'READY'
                   AND (SELECT max(e.id) FROM item_events e WHERE e.item_id = i.id AND e.to_state = 'READY') >= ?`, t.table_id, Number(p[2]));
  }
  if (t.kind === 'DELIVERY_OVERDUE') {
    return db.all(`SELECT i.id FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.table_id = ? AND i.state = 'PICKED_UP' AND i.picked_up_by = ?
                   AND (SELECT max(e.id) FROM item_events e WHERE e.item_id = i.id AND e.to_state = 'PICKED_UP') >= ?`, t.table_id, p[3], Number(p[2]));
  }
  return [];
}
/** Does the problem behind a guardian / kitchen task still exist? (Source-mirrored tasks are handled by syncSourceTasks.) */
function stillHolds(db, t) {
  switch (t.kind) {
    case 'PICKUP_OVERDUE': case 'DELIVERY_OVERDUE': return coveredItems(db, t).length > 0;
    case 'ITEM_LEFT_BEHIND': return KITCHEN.includes(db.get('SELECT state FROM order_items WHERE id = ?', t.item_id)?.state);
    case 'DELAY_RISK': return !!db.get(`SELECT 1 FROM order_items WHERE order_id = ? AND station_id = ? AND state IN ('SUBMITTED','ACKNOWLEDGED','PREPARING')`, t.order_id, t.station_id);
    case 'STATION_OVERLOAD': {
      const s = db.get('SELECT capacity FROM stations WHERE id = ?', t.station_id);
      if (!s?.capacity) return false;
      const open = db.get(`SELECT count(*) AS n FROM order_items WHERE station_id = ? AND state IN ('SUBMITTED','ACKNOWLEDGED','PREPARING')`, t.station_id).n;
      return open / s.capacity >= 0.8; // closes once the station is clearly below capacity again
    }
    default: return true;
  }
}

/** Called inside every item transition: tasks about this item (or its table's waiting food) close once nothing is left waiting. */
export function settleItemTasks(db, actor, itemId) {
  const item = db.get('SELECT i.id, i.state, i.order_id, i.station_id, o.table_id FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.id = ?', itemId);
  if (!item) return;
  const tasks = db.all(`SELECT * FROM tasks WHERE state IN ('OPEN','CLAIMED') AND ((kind = 'ITEM_LEFT_BEHIND' AND item_id = ?)
                        OR (kind IN ('PICKUP_OVERDUE','DELIVERY_OVERDUE') AND table_id = ?) OR (kind = 'DELAY_RISK' AND order_id = ? AND station_id = ?)
                        OR (kind = 'STATION_OVERLOAD' AND station_id = ?))`, item.id, item.table_id, item.order_id, item.station_id, item.station_id);
  for (const t of tasks) {
    if (stillHolds(db, t)) continue;
    const who = actor?.type === 'staff' ? actor.display_name || staffName(db, actor.id) : null;
    const note = t.kind === 'STATION_OVERLOAD' ? 'Beban stasiun turun di bawah kapasitas'
      : t.kind === 'DELAY_RISK' ? `Semua item tiket ini keluar dari dapur${who ? ' (terakhir oleh ' + who + ')' : ''}`
        : `${MOVED[item.state] || item.state}${who ? ' oleh ' + who : ''}`;
    closeTask(db, actor || SYS(t.restaurant_id), t, { outcome: 'RESOLVED_BY_EVENT', note });
  }
}

// ---------------------------------------------------------------- tasks that mirror existing work
/**
 * Keep mirrored tasks in step with their source rows: raise a task for each open request, untold sold-out dish,
 * table waiting for cleaning and disputed dish; mirror "acknowledged"; close it when the source is finished.
 * Called after every write request and by the ticker, so it also repairs anything missed.
 */
export function syncSourceTasks(db, restaurantId, at = now()) {
  const r = db.get('SELECT * FROM restaurants WHERE id = ?', restaurantId);
  if (!r) return;
  const sys = SYS(r.id);
  // Guest requests.
  for (const q of db.all(`SELECT q.*, t.label AS table_label, t.zone_id FROM assistance_requests q JOIN dining_tables t ON t.id = q.table_id
                          WHERE q.restaurant_id = ? AND q.state IN ('OPEN','ACKNOWLEDGED')`, r.id)) {
    raise(db, r, { kind: 'ASSIST_REQUEST', subject: `assist:${q.id}:0`, role: 'WAITER', zoneId: q.zone_id, tableId: q.table_id, sessionId: q.session_id, sourceId: q.id,
      assignTo: q.state === 'ACKNOWLEDGED' ? q.acknowledged_by : null, acknowledged: q.state === 'ACKNOWLEDGED', claimedAt: q.acknowledged_at,
      thresholdSec: r.pickup_target_sec, dueAt: q.created_at, title: `${REQUEST_KIND_LABEL[q.kind] || q.kind} · Meja ${q.table_label}`, detail: q.note || null });
  }
  // Sold-out dishes the guest has not been told about (open sessions only).
  for (const i of db.all(`SELECT i.*, o.session_id, o.table_id, o.display_no, t.label AS table_label, t.zone_id FROM order_items i JOIN orders o ON o.id = i.order_id
                          JOIN dining_tables t ON t.id = o.table_id JOIN table_sessions ts ON ts.id = o.session_id
                          WHERE i.restaurant_id = ? AND i.state = 'UNAVAILABLE' AND i.followup_done_at IS NULL AND ts.state IN ('ACTIVE','BILL_REQUESTED')`, r.id)) {
    const ev = lastEvent(db, i.id, 'UNAVAILABLE');
    raise(db, r, { kind: 'SOLDOUT_FOLLOWUP', subject: `soldout:${i.id}:0`, role: 'WAITER', zoneId: i.zone_id, tableId: i.table_id, sessionId: i.session_id, orderId: i.order_id,
      itemId: i.id, sourceId: i.id, thresholdSec: r.pickup_target_sec, dueAt: ev?.at || at,
      title: `Kabari tamu: ${i.name_snapshot} ×${i.qty} tidak tersedia · Meja ${i.table_label}`, detail: `${i.closed_reason || ''} · ${i.display_no}. Tawarkan pengganti.` });
  }
  // Tables waiting to be cleaned.
  for (const t of db.all(`SELECT * FROM dining_tables WHERE restaurant_id = ? AND occupancy = 'CLEANING'`, r.id)) {
    raise(db, r, { kind: 'TABLE_CLEANING', subject: `clean:${t.id}:${t.occupancy_changed_at || 0}`, role: 'WAITER', zoneId: t.zone_id, tableId: t.id, sourceId: t.id,
      thresholdSec: 600, dueAt: t.occupancy_changed_at || at, title: `Bersihkan Meja ${t.label}`, detail: 'Tandai "Selesai dibersihkan" agar meja bisa dipakai lagi.' });
  }
  // Dishes reported missing, until the manager decides.
  for (const i of db.all(`SELECT i.*, o.session_id, o.table_id, o.display_no, t.label AS table_label, t.zone_id FROM order_items i JOIN orders o ON o.id = i.order_id
                          JOIN dining_tables t ON t.id = o.table_id WHERE i.restaurant_id = ? AND i.state = 'DISPUTED'`, r.id)) {
    raise(db, r, { kind: 'MISSING_INVESTIGATION', subject: `missing-item:${i.id}:${i.disputed_at || 0}`, role: 'WAITER', zoneId: i.zone_id, tableId: i.table_id,
      sessionId: i.session_id, orderId: i.order_id, itemId: i.id, sourceId: i.id, thresholdSec: r.pickup_target_sec, dueAt: i.disputed_at || at,
      title: `Cek laporan: ${i.name_snapshot} ×${i.qty} belum diterima · Meja ${i.table_label}`,
      detail: `${i.display_no}. Tanyakan ke tamu dan pelayan yang mengantar; manajer yang memutuskan.` });
  }
  // Mirror state changes of the sources into their open tasks.
  for (const t of db.all(`SELECT * FROM tasks WHERE restaurant_id = ? AND state IN ('OPEN','CLAIMED') AND kind IN ('ASSIST_REQUEST','SOLDOUT_FOLLOWUP','TABLE_CLEANING','MISSING_INVESTIGATION')`, r.id)) {
    if (t.kind === 'ASSIST_REQUEST') {
      const q = db.get('SELECT * FROM assistance_requests WHERE id = ?', t.source_id);
      if (!q || q.state === 'CANCELLED') { closeTask(db, sys, t, { outcome: 'CANCELLED', note: 'Permintaan dibatalkan atau meja ditutup', by: null }); continue; }
      if (q.state === 'DONE') { closeTask(db, sys, t, { outcome: 'RESOLVED_BY_EVENT', note: `Permintaan selesai${q.done_by ? ' oleh ' + staffName(db, q.done_by) : ''}`, by: q.done_by }); continue; }
      if (q.state === 'ACKNOWLEDGED' && t.state === 'OPEN') {
        db.run(`UPDATE tasks SET state = 'CLAIMED', assigned_to = ?, assigned_by = ?, claimed_at = ?, acknowledged_at = ?, version = version + 1 WHERE id = ?`,
          q.acknowledged_by, q.acknowledged_by, q.acknowledged_at, q.acknowledged_at, t.id);
        logTask(db, t.id, { type: 'staff', id: q.acknowledged_by, role: 'WAITER' }, 'CLAIM', 'OPEN', 'CLAIMED', 'Saya ke sana');
        touch(db, t);
      }
    } else if (t.kind === 'SOLDOUT_FOLLOWUP') {
      const i = db.get(`SELECT i.followup_done_at, i.followup_done_by, ts.state AS session_state FROM order_items i JOIN orders o ON o.id = i.order_id
                        JOIN table_sessions ts ON ts.id = o.session_id WHERE i.id = ?`, t.item_id);
      if (i?.followup_done_at) closeTask(db, sys, t, { outcome: 'RESOLVED_BY_EVENT', note: `Tamu sudah dikabari${i.followup_done_by ? ' oleh ' + staffName(db, i.followup_done_by) : ''}`, by: i.followup_done_by });
      else if (!i || !['ACTIVE', 'BILL_REQUESTED'].includes(i.session_state)) closeTask(db, sys, t, { outcome: 'CANCELLED', note: 'Meja sudah ditutup', by: null });
    } else if (t.kind === 'TABLE_CLEANING') {
      const tb = db.get('SELECT occupancy, occupancy_changed_by FROM dining_tables WHERE id = ?', t.table_id);
      if (tb?.occupancy !== 'CLEANING') closeTask(db, sys, t, { outcome: 'RESOLVED_BY_EVENT', note: `Meja siap dipakai${tb?.occupancy_changed_by ? ' (' + staffName(db, tb.occupancy_changed_by) + ')' : ''}`, by: tb?.occupancy_changed_by || null });
    } else if (t.kind === 'MISSING_INVESTIGATION') {
      const i = db.get('SELECT state FROM order_items WHERE id = ?', t.item_id);
      if (i?.state !== 'DISPUTED') closeTask(db, sys, t, { outcome: 'RESOLVED_BY_EVENT', note: i?.state === 'DELIVERED' ? 'Manajer: dikonfirmasi sudah diantar' : i?.state === 'VOIDED' ? 'Manajer: di-void, tidak ditagih' : 'Laporan selesai', by: null });
    }
  }
}

/** One guardian pass for a restaurant, run by the ticker inside its transaction. */
export function scanGuardian(db, r, at = now()) {
  const sys = SYS(r.id);
  const base = `SELECT i.*, o.display_no, o.table_id, o.session_id, t.label AS table_label, t.zone_id, s.name AS station_name
                FROM order_items i JOIN orders o ON o.id = i.order_id JOIN dining_tables t ON t.id = o.table_id JOIN stations s ON s.id = i.station_id
                WHERE i.restaurant_id = ?`;
  const groups = (rows, keyOf) => { const m = new Map(); for (const x of rows) { const k = keyOf(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return [...m.values()]; };
  const names = (list) => list.map((i) => `${i.name_snapshot} ×${i.qty}`).join(', ');
  const overdue = (state, target) => db.all(`${base} AND i.state = ?`, r.id, state)
    .map((i) => ({ ...i, ep: lastEvent(db, i.id, state) })).filter((i) => i.ep && i.ep.at <= at - target * 1000);
  // Ready at the pass too long, one task per table (a dish returned to the pass starts a new episode).
  for (const list of groups(overdue('READY', r.pickup_target_sec), (i) => i.table_id)) {
    const first = list.reduce((a, b) => (a.ep.id < b.ep.id ? a : b));
    if (db.get(`SELECT 1 FROM tasks WHERE kind = 'PICKUP_OVERDUE' AND table_id = ? AND state IN ('OPEN','CLAIMED')`, first.table_id)) continue;
    raise(db, r, { kind: 'PICKUP_OVERDUE', subject: `pickup:${first.table_id}:${first.ep.id}`, role: 'WAITER', zoneId: first.zone_id, tableId: first.table_id,
      sessionId: first.session_id, orderId: first.order_id, itemId: first.id, thresholdSec: r.pickup_target_sec, dueAt: first.ep.at + r.pickup_target_sec * 1000,
      title: list.length === 1 ? `Ambil ${names(list)} untuk Meja ${first.table_label}` : `Ambil ${list.length} item untuk Meja ${first.table_label}`,
      detail: `Siap di pass sejak ${clock(first.ep.at, r.timezone)}: ${names(list)}` });
  }
  // Carried too long: one task per table and carrier, assigned to the waiter carrying the food (awaiting their "Oke").
  for (const list of groups(overdue('PICKED_UP', r.delivery_target_sec), (i) => i.table_id + '|' + i.picked_up_by)) {
    const first = list.reduce((a, b) => (a.ep.id < b.ep.id ? a : b));
    // Matched by the carrier in the subject, not assigned_to: a manager may have reassigned the task.
    if (db.get(`SELECT 1 FROM tasks WHERE kind = 'DELIVERY_OVERDUE' AND table_id = ? AND subject_key LIKE ? AND state IN ('OPEN','CLAIMED')`, first.table_id, `%:${first.picked_up_by}`)) continue;
    raise(db, r, { kind: 'DELIVERY_OVERDUE', subject: `delivery:${first.table_id}:${first.ep.id}:${first.picked_up_by}`, role: 'WAITER', zoneId: first.zone_id,
      assignTo: first.picked_up_by, tableId: first.table_id, sessionId: first.session_id, orderId: first.order_id, itemId: first.id,
      thresholdSec: r.delivery_target_sec, dueAt: first.ep.at + r.delivery_target_sec * 1000,
      title: list.length === 1 ? `Antar ${names(list)} ke Meja ${first.table_label}` : `Antar ${list.length} item ke Meja ${first.table_label}`,
      detail: `Dibawa ${staffName(db, first.picked_up_by) || 'pelayan'} sejak ${clock(first.ep.at, r.timezone)}, belum dikonfirmasi di meja: ${names(list)}` });
  }
  // Left behind: still in the kitchen although the rest of the same order was delivered a while ago.
  for (const i of db.all(`${base} AND i.state IN ('SUBMITTED','ACKNOWLEDGED','PREPARING')`, r.id)) {
    const sib = db.get(`SELECT max(delivered_at) AS at, count(*) AS n FROM order_items WHERE order_id = ? AND id <> ? AND state = 'DELIVERED'`, i.order_id, i.id);
    if (!sib.at || sib.at > at - r.straggler_sec * 1000) continue;
    raise(db, r, { kind: 'ITEM_LEFT_BEHIND', subject: `left:${i.id}:0`, role: 'WAITER', zoneId: i.zone_id, tableId: i.table_id, sessionId: i.session_id,
      orderId: i.order_id, itemId: i.id, stationId: i.station_id, thresholdSec: r.straggler_sec, dueAt: sib.at + r.straggler_sec * 1000,
      title: `Cek ${i.name_snapshot} ×${i.qty} untuk Meja ${i.table_label} ke dapur`,
      detail: `${sib.n} item lain dari ${i.display_no} sudah diantar (terakhir ${clock(sib.at, r.timezone)}); item ini masih di ${i.station_name}. Kabari tamu bila perlu.` });
  }
  // Repeated missing-item reports in one open table session.
  for (const s of db.all(`SELECT o.session_id, o.table_id, t.label AS table_label, t.zone_id, count(*) AS n FROM item_events e
                          JOIN order_items i ON i.id = e.item_id JOIN orders o ON o.id = i.order_id JOIN dining_tables t ON t.id = o.table_id
                          JOIN table_sessions ts ON ts.id = o.session_id
                          WHERE i.restaurant_id = ? AND e.to_state = 'DISPUTED' AND (ts.closed_at IS NULL OR ts.state = 'EXPIRED')
                          GROUP BY o.session_id HAVING count(*) >= ?`, r.id, r.missing_repeat_threshold)) {
    raise(db, r, { kind: 'REPEATED_MISSING', subject: `missing:${s.session_id}:0`, role: 'MANAGER', zoneId: s.zone_id, tableId: s.table_id, sessionId: s.session_id,
      thresholdSec: null, dueAt: at, priority: 'HIGH',
      title: `Meja ${s.table_label}: ${s.n} laporan item belum diterima`,
      detail: 'Beberapa item di meja ini dilaporkan belum diterima. Periksa jalur antar meja ini bersama pelayan dan dapur.' });
  }
  // Kitchen flow: overloaded stations (managers) and dishes predicted to miss their target (zone waiters).
  const ks = kitchenState(db, r, at);
  for (const L of ks.load.filter((x) => x.status === 'OVER')) {
    if (db.get(`SELECT 1 FROM tasks WHERE kind = 'STATION_OVERLOAD' AND station_id = ? AND state IN ('OPEN','CLAIMED')`, L.station_id)) continue;
    const n = db.get(`SELECT count(*) AS n FROM tasks WHERE kind = 'STATION_OVERLOAD' AND station_id = ?`, L.station_id).n + 1;
    raise(db, r, { kind: 'STATION_OVERLOAD', subject: `overload:${L.station_id}:${n}`, role: 'MANAGER', stationId: L.station_id, thresholdSec: 300, dueAt: at, priority: 'HIGH',
      title: `Stasiun ${L.name} penuh: ${L.open} item terbuka, kapasitas ${L.capacity}`,
      detail: `${L.queued} antre, ${L.preparing} dimasak, ${L.at_risk} berisiko lewat target. Pertimbangkan bantuan di stasiun ini atau tandai menu habis sementara.` });
  }
  for (const list of groups(ks.items.filter((i) => i.priority.at_risk), (i) => i.order_id + '|' + i.station_id)) {
    const top = list.reduce((a, b) => (a.priority.score >= b.priority.score ? a : b));
    if (db.get(`SELECT 1 FROM tasks WHERE kind = 'ITEM_LEFT_BEHIND' AND state IN ('OPEN','CLAIMED') AND item_id IN (${list.map(() => '?').join(',')})`, ...list.map((x) => x.id))) continue;
    raise(db, r, { kind: 'DELAY_RISK', subject: `risk:${top.order_id}:${top.station_id}:0`, role: 'WAITER', zoneId: top.zone_id, tableId: top.table_id, sessionId: top.session_id,
      orderId: top.order_id, itemId: top.id, stationId: top.station_id, thresholdSec: top.ready_target_sec, dueAt: at,
      title: `Risiko terlambat: ${names(list)} Meja ${top.table_label} (${top.station_name})`,
      detail: `${top.priority.reasons.join(' · ')}. Cek ke dapur dan kabari tamu bila perlu; jangan menjanjikan waktu.` });
  }
  syncSourceTasks(db, r.id, at);
  // Safety net: tasks whose problem has gone (e.g. the item was voided), and escalation at twice the threshold.
  for (const t of db.all(`SELECT * FROM tasks WHERE restaurant_id = ? AND state IN ('OPEN','CLAIMED')`, r.id)) {
    if (!SOURCE_KINDS.includes(t.kind) && t.kind !== 'REPEATED_MISSING' && !stillHolds(db, t)) {
      const item = t.item_id ? db.get('SELECT state FROM order_items WHERE id = ?', t.item_id) : null;
      closeTask(db, sys, t, { outcome: 'RESOLVED_BY_EVENT', by: null,
        note: t.kind === 'ITEM_LEFT_BEHIND' ? (MOVED[item?.state] || 'Item tidak ada lagi') : t.kind === 'STATION_OVERLOAD' ? 'Beban stasiun turun di bawah kapasitas' : 'Tidak ada lagi item yang menunggu' });
      continue;
    }
    if (t.priority === 'NORMAL' && !t.priority_manual && t.threshold_sec && at - t.due_at >= t.threshold_sec * 1000) {
      db.run(`UPDATE tasks SET priority = 'HIGH', version = version + 1 WHERE id = ?`, t.id);
      logTask(db, t.id, sys, 'ESCALATE', t.state, t.state, 'Dua kali batas waktu terlewati');
      touch(db, t);
    }
  }
}

// ---------------------------------------------------------------- staff context and recommendations
/** Who can take work right now: eligible staff, their open tasks, whether a device of theirs was seen in the last 2 minutes. */
export function staffContext(db, restaurantId, at = now()) {
  const r = db.get('SELECT task_limit_per_staff FROM restaurants WHERE id = ?', restaurantId);
  const zones = new Map(db.all('SELECT id, name FROM zones WHERE restaurant_id = ?', restaurantId).map((z) => [z.id, z.name]));
  const staff = db.all(`SELECT id, display_name, role, zone_id FROM staff WHERE restaurant_id = ? AND active = 1 AND role IN ('WAITER','MANAGER','OWNER') ORDER BY display_name`, restaurantId);
  const active = new Map(db.all(`SELECT assigned_to, count(*) AS n FROM tasks WHERE restaurant_id = ? AND state = 'CLAIMED' GROUP BY assigned_to`, restaurantId).map((x) => [x.assigned_to, x.n]));
  const online = new Set(db.all(`SELECT DISTINCT signed_in_staff FROM devices WHERE restaurant_id = ? AND active = 1 AND signed_in_staff IS NOT NULL AND last_seen_at >= ?`, restaurantId, at - 120_000)
    .map((x) => x.signed_in_staff));
  return { limit: r?.task_limit_per_staff ?? 3, zones, staff, active, online };
}

/**
 * Suggest who should take an open task: eligible role, same zone, fewer open tasks, online, under the workload limit.
 * Location is never assumed; "online" only means a device of theirs talked to the server in the last 2 minutes.
 */
export function recommend(ctx, t) {
  const roles = t.eligible_role === 'MANAGER' ? ['MANAGER', 'OWNER'] : ['WAITER'];
  const scored = ctx.staff.filter((s) => roles.includes(s.role)).map((s) => {
    const n = ctx.active.get(s.id) || 0; const full = n >= ctx.limit; const on = ctx.online.has(s.id);
    const zoneMatch = !!t.zone_id && s.zone_id === t.zone_id; const anyZone = !t.zone_id || !s.zone_id;
    const score = (zoneMatch ? 3 : anyZone ? 1 : 0) + (on ? 2 : 0) - n * 1.5;
    const zn = ctx.zones.get(s.zone_id) || '';
    const reasons = [zoneMatch ? (/^zona/i.test(zn) ? zn : `zona ${zn}`.trim()) : s.zone_id ? 'zona lain' : 'semua zona', `${n} tugas aktif`, on ? 'sedang online' : 'tidak terlihat online'];
    if (full) reasons.push(`batas ${ctx.limit} tugas tercapai`);
    return { staff_id: s.id, name: s.display_name, score, full, online: on, reasons };
  }).sort((a, b) => (a.full - b.full) || (b.score - a.score) || a.name.localeCompare(b.name));
  const best = scored.find((x) => !x.full) || null;
  return { best, alternatives: scored.slice(0, 4), all_full: !best && scored.length > 0 };
}

// ---------------------------------------------------------------- staff actions
function getTask(db, actor, id) {
  const t = db.get('SELECT * FROM tasks WHERE id = ? AND restaurant_id = ?', id, actor.restaurant_id);
  if (!t) throw notFound('Tugas tidak ditemukan.');
  return t;
}
const mayWork = (actor, t) => (t.eligible_role === 'MANAGER' ? isManager(actor) : ['WAITER', 'MANAGER', 'OWNER'].includes(actor.role));

/** For mirrored tasks, claiming / finishing performs the existing action, so both views stay the same. */
function sourceClaim(db, actor, t) {
  if (t.kind === 'ASSIST_REQUEST') updateRequest(db, actor, t.source_id, 'ack');
  if (t.kind === 'MISSING_INVESTIGATION') {
    const inc = db.get(`SELECT * FROM incidents WHERE kind = 'ITEM_REPORTED_MISSING' AND item_id = ? AND state = 'NEW'`, t.item_id);
    if (inc) actOnIncident(db, actor, inc.id, { action: 'acknowledge' });
  }
}
function sourceDone(db, actor, t, note) {
  if (t.kind === 'ASSIST_REQUEST') updateRequest(db, actor, t.source_id, 'done');
  if (t.kind === 'SOLDOUT_FOLLOWUP') followupDone(db, actor, { item_id: t.item_id }, null);
  if (t.kind === 'TABLE_CLEANING') tableCleaned(db, actor, t.table_id);
  if (t.kind === 'MISSING_INVESTIGATION') {
    const inc = db.get(`SELECT * FROM incidents WHERE kind = 'ITEM_REPORTED_MISSING' AND item_id = ? AND state <> 'RESOLVED' ORDER BY opened_at DESC`, t.item_id);
    if (inc) actOnIncident(db, actor, inc.id, { action: 'note', note: `Hasil cek ${actor.display_name || ''}: ${note}`.trim() });
  }
}

/**
 * claim · release · ack · done · escalate · assign (manager) · priority (manager) · cancel (manager).
 * Every action checks the task's version, so a screen showing an old state cannot overwrite a newer one.
 */
export function taskAction(db, actor, id, action, body = {}) {
  const t = getTask(db, actor, id);
  if (body.version !== undefined && body.version !== null && Number(body.version) !== t.version) {
    throw conflict('VERSION_CONFLICT', 'Tugas ini baru saja berubah. Tampilan diperbarui.', { current_state: t.state, assigned_to_name: staffName(db, t.assigned_to) });
  }
  if (!OPEN.includes(t.state)) throw conflict('TASK_CLOSED', t.state === 'DONE' ? `Tugas ${t.display_no} sudah selesai.` : `Tugas ${t.display_no} sudah dibatalkan.`, { current_state: t.state });
  const at = now();
  const mine = t.assigned_to === actor.id;
  const name = (sid) => staffName(db, sid) || 'staf lain';
  const save = (sql, ...p) => { db.run(`UPDATE tasks SET ${sql}, version = version + 1 WHERE id = ?`, ...p, t.id); };
  switch (action) {
    case 'claim': {
      if (!mayWork(actor, t)) throw forbidden(t.eligible_role === 'MANAGER' ? 'Tugas ini untuk manajer.' : 'Akun ini tidak bisa mengambil tugas.');
      if (t.state === 'CLAIMED') {
        if (mine) return taskOut(db, getTask(db, actor, id));
        throw conflict('TASK_TAKEN', `Sudah ditangani ${name(t.assigned_to)}.`, { assigned_to_name: name(t.assigned_to) });
      }
      save(`state = 'CLAIMED', assigned_to = ?, assigned_by = ?, claimed_at = ?, acknowledged_at = ?`, actor.id, actor.id, at, at);
      logTask(db, t.id, actor, 'CLAIM', t.state, 'CLAIMED');
      sourceClaim(db, actor, t);
      break;
    }
    case 'ack': {
      if (!mine) throw forbidden('Hanya penanggung jawab tugas yang bisa mengonfirmasi.');
      if (t.acknowledged_at) return taskOut(db, t);
      save('acknowledged_at = ?', at);
      logTask(db, t.id, actor, 'ACK', t.state, t.state);
      break;
    }
    case 'release': {
      if (t.state !== 'CLAIMED') throw conflict('NOT_CLAIMED', 'Tugas ini belum diambil siapa pun.');
      if (!mine && !isManager(actor)) throw forbidden(`Tugas ini ditangani ${name(t.assigned_to)}.`);
      save(`state = 'OPEN', assigned_to = NULL, assigned_by = NULL, claimed_at = NULL, acknowledged_at = NULL`);
      logTask(db, t.id, actor, 'RELEASE', 'CLAIMED', 'OPEN', body.note ? String(body.note).slice(0, 200) : null);
      break;
    }
    case 'done': {
      // Pickup and delivery tasks end when the dish moves; a "done" tap must never hide food still at the pass.
      if (EVENT_ONLY.has(t.kind)) {
        throw bad('DONE_BY_ITEM', t.kind === 'PICKUP_OVERDUE' ? 'Tugas ini selesai sendiri saat item diambil di pass.' : 'Tugas ini selesai sendiri saat item dikonfirmasi diantar.');
      }
      if (!mayWork(actor, t)) throw forbidden(t.eligible_role === 'MANAGER' ? 'Tugas ini untuk manajer.' : 'Akun ini tidak bisa menyelesaikan tugas.');
      if (t.state === 'CLAIMED' && !mine && !isManager(actor)) throw forbidden(`Tugas ini sudah dialihkan ke ${name(t.assigned_to)}.`);
      const note = String(body.note || '').trim();
      if (NOTE_REQUIRED.has(t.kind) && note.length < 3) throw bad('NOTE_REQUIRED', 'Tulis hasilnya singkat, misalnya "dapur 2 menit lagi, tamu sudah dikabari".');
      if (t.state === 'OPEN') db.run('UPDATE tasks SET assigned_to = ?, claimed_at = ?, acknowledged_at = ? WHERE id = ?', actor.id, at, at, t.id);
      const fresh = getTask(db, actor, id);
      sourceDone(db, actor, fresh, note);
      if (OPEN.includes(getTask(db, actor, id).state)) closeTask(db, actor, fresh, { outcome: 'HANDLED', note: (note || 'Selesai').slice(0, 300) });
      return taskOut(db, getTask(db, actor, id));
    }
    case 'escalate': {
      if (t.eligible_role === 'MANAGER') throw conflict('ALREADY_MANAGER', 'Tugas ini sudah untuk manajer.');
      if (!mayWork(actor, t)) throw forbidden('Akun ini tidak bisa meneruskan tugas.');
      if (t.state === 'CLAIMED' && !mine && !isManager(actor)) throw forbidden(`Tugas ini ditangani ${name(t.assigned_to)}.`);
      save(`eligible_role = 'MANAGER', priority = 'HIGH', priority_manual = 1, state = 'OPEN', assigned_to = NULL, assigned_by = NULL, claimed_at = NULL, acknowledged_at = NULL, escalated_at = ?`, at);
      logTask(db, t.id, actor, 'ESCALATE_MANAGER', t.state, 'OPEN', body.note ? String(body.note).trim().slice(0, 200) : null);
      break;
    }
    case 'assign': {
      if (!isManager(actor)) throw forbidden('Hanya manajer yang bisa mengalihkan tugas.');
      const target = db.get(`SELECT id, display_name, role FROM staff WHERE id = ? AND restaurant_id = ? AND active = 1`, body.staff_id, actor.restaurant_id);
      if (!target) throw bad('STAFF_REQUIRED', 'Pilih staf aktif.');
      if (!mayWork({ role: target.role, type: 'staff' }, t)) throw bad('STAFF_NOT_ELIGIBLE', t.eligible_role === 'MANAGER' ? 'Tugas ini hanya untuk manajer.' : `${target.display_name} tidak bisa mengerjakan tugas pelayanan.`);
      if (t.assigned_to === target.id) return taskOut(db, t);
      save(`state = 'CLAIMED', assigned_to = ?, assigned_by = ?, claimed_at = ?, acknowledged_at = ?`, target.id, actor.id, at, target.id === actor.id ? at : null);
      logTask(db, t.id, actor, 'ASSIGN', t.state, 'CLAIMED', `${t.assigned_to ? name(t.assigned_to) + ' → ' : ''}${target.display_name}`);
      break;
    }
    case 'priority': {
      if (!isManager(actor)) throw forbidden('Hanya manajer yang bisa mengubah prioritas.');
      if (!['NORMAL', 'HIGH'].includes(body.priority)) throw bad('PRIORITY_INVALID', 'Prioritas tidak dikenal.');
      save(`priority = ?, priority_manual = 1`, body.priority);
      logTask(db, t.id, actor, 'PRIORITY', t.state, t.state, body.priority);
      break;
    }
    case 'cancel': {
      if (!isManager(actor)) throw forbidden('Hanya manajer yang bisa membatalkan tugas.');
      const reason = String(body.reason || '').trim();
      if (reason.length < 5) throw bad('REASON_REQUIRED', 'Alasan pembatalan minimal 5 karakter.');
      closeTask(db, actor, t, { outcome: 'CANCELLED', note: reason.slice(0, 300) });
      return taskOut(db, getTask(db, actor, id));
    }
    default: throw bad('UNKNOWN_ACTION', 'Aksi tidak dikenal.');
  }
  audit(db, actor, 'task.' + action, 'task', t.id, { before: { state: t.state, assigned_to: t.assigned_to, priority: t.priority, eligible_role: t.eligible_role },
    after: { assigned_to: body.staff_id || (action === 'claim' ? actor.id : undefined), priority: body.priority }, reason: body.note || null, sessionId: t.session_id });
  touch(db, t);
  return taskOut(db, getTask(db, actor, id));
}

// ---------------------------------------------------------------- read models
const isOverdue = (t, at) => OPEN.includes(t.state) && at - t.due_at > (t.threshold_sec || 300) * 1000;

function taskOut(db, t, viewer = null, ctx = null) {
  const row = db.get(`SELECT t.*, a.display_name AS assigned_name, b.display_name AS assigned_by_name, d.display_name AS done_by_name, tb.label AS table_label,
                      i.name_snapshot AS item_name, i.qty AS item_qty, i.state AS item_state, i.version AS item_version, st.name AS station_name
                      FROM tasks t LEFT JOIN staff a ON a.id = t.assigned_to LEFT JOIN staff b ON b.id = t.assigned_by LEFT JOIN staff d ON d.id = t.done_by
                      LEFT JOIN dining_tables tb ON tb.id = t.table_id LEFT JOIN order_items i ON i.id = t.item_id LEFT JOIN stations st ON st.id = t.station_id WHERE t.id = ?`, t.id);
  const at = now();
  const out = { id: row.id, display_no: row.display_no, kind: row.kind, priority: row.priority, priority_manual: !!row.priority_manual, state: row.state,
    eligible_role: row.eligible_role, zone_id: row.zone_id, table_id: row.table_id, table_label: row.table_label, session_id: row.session_id,
    order_id: row.order_id, item_id: row.item_id, item_name: row.item_name, item_qty: row.item_qty, item_state: row.item_state, station_id: row.station_id,
    station_name: row.station_name, source_id: row.source_id, title: row.title, detail: row.detail, threshold_sec: row.threshold_sec, due_at: row.due_at,
    created_at: row.created_at, claimed_at: row.claimed_at, acknowledged_at: row.acknowledged_at, escalated_at: row.escalated_at,
    assigned_to: row.assigned_to, assigned_name: row.assigned_name, assigned_by_name: row.assigned_by_name, assigned_by_system: !!row.assigned_to && !row.assigned_by,
    awaiting_ack: row.state === 'CLAIMED' && !row.acknowledged_at, overdue: isOverdue(row, at),
    done_at: row.done_at, done_by_name: row.done_by_name, outcome: row.outcome, outcome_note: row.outcome_note, version: row.version,
    manual_done: !EVENT_ONLY.has(row.kind), note_required: NOTE_REQUIRED.has(row.kind), exception: EXCEPTION_KINDS.includes(row.kind) };
  if (ctx && row.state === 'OPEN') out.recommended = recommend(ctx, row);
  if (viewer) {
    const open = OPEN.includes(row.state);
    out.can_claim = open && row.state === 'OPEN' && mayWork(viewer, row);
    out.can_release = open && row.state === 'CLAIMED' && (row.assigned_to === viewer.id || isManager(viewer));
    out.can_done = open && out.manual_done && mayWork(viewer, row) && (row.state === 'OPEN' || row.assigned_to === viewer.id || isManager(viewer));
    out.can_ack = open && row.state === 'CLAIMED' && row.assigned_to === viewer.id && !row.acknowledged_at;
    out.can_escalate = open && row.eligible_role === 'WAITER' && mayWork(viewer, row) && (row.state === 'OPEN' || row.assigned_to === viewer.id || isManager(viewer));
    out.recommended_for_me = !!out.recommended?.best && out.recommended.best.staff_id === viewer.id;
  }
  return out;
}

/** Open tasks a person should see: their zone's (or all, with scope=all) plus anything assigned to them. Managers see all. */
export function openTasksFor(db, actor, { zoneId = null, scope = 'mine' } = {}) {
  const rows = db.all(`SELECT * FROM tasks WHERE restaurant_id = ? AND state IN ('OPEN','CLAIMED') ORDER BY CASE priority WHEN 'HIGH' THEN 0 ELSE 1 END, due_at`, actor.restaurant_id);
  const mgr = isManager(actor);
  const ctx = staffContext(db, actor.restaurant_id);
  return rows.filter((t) => t.assigned_to === actor.id || (t.eligible_role === 'MANAGER' ? mgr : (mgr || scope === 'all' || !zoneId || !t.zone_id || t.zone_id === zoneId)))
    .map((t) => taskOut(db, t, actor, ctx));
}

export function taskDetail(db, actor, id) {
  const t = getTask(db, actor, id);
  if (actor.role === 'WAITER' && t.eligible_role === 'MANAGER' && t.assigned_to !== actor.id) throw forbidden('Tugas ini untuk manajer.');
  const events = db.all(`SELECT e.*, s.display_name AS actor_name FROM task_events e LEFT JOIN staff s ON s.id = e.actor_id WHERE e.task_id = ? ORDER BY e.id`, t.id);
  const trail = t.item_id ? db.all(`SELECT e.at, e.from_state, e.to_state, e.reason, e.actor_role, e.device_id, s.display_name AS actor_name, d.name AS device_name
                                    FROM item_events e LEFT JOIN staff s ON s.id = e.actor_id LEFT JOIN devices d ON d.id = e.device_id
                                    WHERE e.item_id = ? ORDER BY e.id`, t.item_id) : [];
  return { ...taskOut(db, t, actor, staffContext(db, actor.restaurant_id)), events, item_trail: trail, last_confirmed: trail.length ? trail[trail.length - 1] : null };
}

/** Counts for the manager overview. */
export function taskCounts(db, restaurantId) {
  const at = now();
  const rows = db.all(`SELECT state, priority, due_at, threshold_sec, acknowledged_at FROM tasks WHERE restaurant_id = ? AND state IN ('OPEN','CLAIMED')`, restaurantId);
  return { open: rows.length, unclaimed: rows.filter((r) => r.state === 'OPEN').length, high: rows.filter((r) => r.priority === 'HIGH').length,
    overdue: rows.filter((r) => isOverdue(r, at)).length, awaiting_ack: rows.filter((r) => r.state === 'CLAIMED' && !r.acknowledged_at).length };
}

/**
 * Staff workload for managers: open tasks per person and per zone, overdue and unacknowledged work, and zones that
 * need help. Not a ranking: a long task can mean a hard task, a busy zone or a slow kitchen.
 */
export function staffWorkload(db, actor) {
  const at = now();
  const ctx = staffContext(db, actor.restaurant_id, at);
  const open = db.all(`SELECT * FROM tasks WHERE restaurant_id = ? AND state IN ('OPEN','CLAIMED')`, actor.restaurant_id);
  const people = ctx.staff.map((s) => {
    const mine = open.filter((t) => t.assigned_to === s.id);
    return { id: s.id, name: s.display_name, role: s.role, zone_id: s.zone_id, zone_name: ctx.zones.get(s.zone_id) || null, online: ctx.online.has(s.id),
      active: mine.length, overdue: mine.filter((t) => isOverdue(t, at)).length, awaiting_ack: mine.filter((t) => !t.acknowledged_at).length,
      limit: ctx.limit, full: mine.length >= ctx.limit, kinds: [...new Set(mine.map((t) => t.kind))] };
  });
  const zones = [...ctx.zones.entries()].map(([id, name]) => {
    const z = open.filter((t) => t.zone_id === id && t.eligible_role === 'WAITER');
    const waiters = people.filter((p) => p.role === 'WAITER' && p.zone_id === id);
    const onlineWaiters = waiters.filter((p) => p.online);
    const tables = db.get(`SELECT count(*) AS n FROM dining_tables WHERE restaurant_id = ? AND zone_id = ? AND occupancy = 'OCCUPIED'`, actor.restaurant_id, id).n;
    const ready = db.get(`SELECT count(*) AS n FROM order_items i JOIN orders o ON o.id = i.order_id JOIN dining_tables t ON t.id = o.table_id
                          WHERE i.restaurant_id = ? AND t.zone_id = ? AND i.state = 'READY'`, actor.restaurant_id, id).n;
    const unclaimed = z.filter((t) => t.state === 'OPEN').length;
    const needsHelp = unclaimed > 0 && (onlineWaiters.length === 0 || onlineWaiters.every((p) => p.full));
    return { zone_id: id, name, open: z.length, unclaimed, overdue: z.filter((t) => isOverdue(t, at)).length, waiters: waiters.length, waiters_online: onlineWaiters.length,
      occupied_tables: tables, ready_waiting: ready, needs_help: needsHelp,
      note: needsHelp ? (onlineWaiters.length === 0 ? 'Ada tugas terbuka tetapi tidak ada pelayan zona ini yang online.' : 'Semua pelayan zona ini sudah mencapai batas tugas.') : null };
  });
  const list = open.map((t) => taskOut(db, t, actor, ctx));
  return { server_now: at, limit: ctx.limit, people, zones, overdue: list.filter((t) => t.overdue), awaiting_ack: list.filter((t) => t.awaiting_ack), unclaimed: list.filter((t) => t.state === 'OPEN') };
}
