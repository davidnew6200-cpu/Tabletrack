// Service recap for a day or a shift: how long each step took, delivery accuracy, problems, requests and the
// payments recorded. Read-only, computed from the same records every screen uses. Built for comparing a field
// test of TableTrack with the restaurant's current way of working.
import { NOT_BILLED } from '../../shared/model.js';
import { bad } from '../http.js';
import { now, restaurantOf, businessDate } from '../core.js';
import { sessionBill } from './orders.js';
import { openBills } from './views.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/;

/** Milliseconds between the timezone's wall clock and UTC at instant `ms`. */
function tzOffset(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - Math.floor(ms / 1000) * 1000;
}
/** Wall-clock date + HH:MM in the restaurant's timezone → epoch ms. */
export function zonedMs(date, time, tz) {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const first = guess - tzOffset(guess, tz);
  return guess - tzOffset(first, tz);
}

/** Median, 90th percentile (nearest rank) and maximum of a list of seconds. */
export function stats(secs) {
  const a = secs.filter((x) => Number.isFinite(x) && x >= 0).sort((x, y) => x - y);
  if (!a.length) return { n: 0, median: null, p90: null, max: null };
  const rank = (q) => a[Math.min(a.length - 1, Math.ceil(q * a.length) - 1)];
  const mid = a.length % 2 ? a[(a.length - 1) / 2] : Math.round((a[a.length / 2 - 1] + a[a.length / 2]) / 2);
  return { n: a.length, median: mid, p90: rank(0.9), max: a[a.length - 1] };
}
const sec = (a, b) => (a != null && b != null ? Math.round((b - a) / 1000) : null);
const within = (vals, limit) => { const v = vals.filter((x) => x != null); return v.length ? { ok: v.filter((x) => x <= limit).length, n: v.length } : { ok: 0, n: 0 }; };

/**
 * @param {{date?: string, from?: string, to?: string}} q  business date (restaurant timezone) and an optional
 *   shift window HH:MM–HH:MM; a window that ends at or before its start runs past midnight.
 */
export function serviceRecap(db, actor, { date, from, to } = {}) {
  const r = restaurantOf(db, actor.restaurant_id);
  const at = now();
  const day = date || businessDate(at, r.timezone);
  const f = from || '00:00';
  const t = to || '24:00';
  if (!DATE_RE.test(day) || !TIME_RE.test(f) || !TIME_RE.test(t) || f === '24:00') throw bad('RANGE_INVALID', 'Tanggal atau jam tidak valid (format JJ:MM).');
  const start = zonedMs(day, f, r.timezone);
  let end = t === '24:00' ? zonedMs(day, '00:00', r.timezone) + 86_400_000 : zonedMs(day, t, r.timezone);
  if (end <= start) end += 86_400_000; // e.g. 17:00–02:00
  const inWin = 'BETWEEN ? AND ?';
  const win = [start, end - 1];
  const rid = r.id;

  // ------------------------------------------------------------- items of orders sent in the window
  const rows = db.all(`SELECT i.*, o.display_no, o.source, o.submitted_at, o.session_id, t.label AS table_label,
                              s.name AS station_name, s.code AS station_code, s.ready_target_sec, d.method AS delivery_method
                       FROM order_items i JOIN orders o ON o.id = i.order_id JOIN dining_tables t ON t.id = o.table_id
                       JOIN stations s ON s.id = i.station_id LEFT JOIN deliveries d ON d.id = i.delivery_id
                       WHERE o.restaurant_id = ? AND o.submitted_at ${inWin} ORDER BY o.submitted_at, i.rowid`, rid, ...win);
  const unavailAt = new Map(db.all(`SELECT e.item_id, min(e.at) AS at FROM item_events e JOIN order_items i ON i.id = e.item_id JOIN orders o ON o.id = i.order_id
                                    WHERE o.restaurant_id = ? AND o.submitted_at ${inWin} AND e.to_state = 'UNAVAILABLE' GROUP BY e.item_id`, rid, ...win).map((x) => [x.item_id, x.at]));
  const items = rows.map((i) => ({
    id: i.id, order_no: i.display_no, table: i.table_label, source: i.source, name: i.name_snapshot, qty: i.qty, station: i.station_name,
    station_code: i.station_code, state: i.state, delivery_method: i.delivery_method || null,
    submitted_at: i.submitted_at, acknowledged_at: i.acknowledged_at, ready_at: i.ready_at, picked_up_at: i.picked_up_at, delivered_at: i.delivered_at,
    accept_sec: sec(i.submitted_at, i.acknowledged_at), cook_sec: sec(i.acknowledged_at, i.ready_at), pass_sec: sec(i.ready_at, i.picked_up_at),
    carry_sec: sec(i.picked_up_at, i.delivered_at), ready_to_delivered_sec: sec(i.ready_at, i.delivered_at), total_sec: sec(i.submitted_at, i.delivered_at),
    ready_target_sec: i.ready_target_sec, unavailable_at: unavailAt.get(i.id) || null, followup_done_at: i.followup_done_at,
  }));
  const col = (k, list = items) => list.map((x) => x[k]);
  const stages = {
    accept: { ...stats(col('accept_sec')), target_sec: r.ack_target_sec, ...within(col('accept_sec'), r.ack_target_sec) },
    cook: { ...stats(col('cook_sec')), target_sec: null, ...(() => { const v = items.filter((x) => x.cook_sec != null); return { ok: v.filter((x) => x.cook_sec <= x.ready_target_sec).length, n: v.length }; })() },
    pass: { ...stats(col('pass_sec')), target_sec: r.pickup_target_sec, ...within(col('pass_sec'), r.pickup_target_sec) },
    carry: { ...stats(col('carry_sec')), target_sec: r.delivery_target_sec, ...within(col('carry_sec'), r.delivery_target_sec) },
    ready_to_delivered: { ...stats(col('ready_to_delivered_sec')), target_sec: r.pickup_target_sec + r.delivery_target_sec,
      ...within(col('ready_to_delivered_sec'), r.pickup_target_sec + r.delivery_target_sec) },
    total: { ...stats(col('total_sec')), target_sec: null, ok: null, n: items.filter((x) => x.total_sec != null).length },
  };
  const stations = [...new Map(items.map((x) => [x.station_code, x.station])).entries()].map(([code, name]) => {
    const a = items.filter((x) => x.station_code === code);
    const cooked = a.filter((x) => x.cook_sec != null);
    return { code, name, items: a.length, portions: a.reduce((s, x) => s + x.qty, 0), accept: stats(col('accept_sec', a)), cook: stats(col('cook_sec', a)),
      cook_ok: cooked.filter((x) => x.cook_sec <= x.ready_target_sec).length, cook_n: cooked.length, ready_target_sec: a[0]?.ready_target_sec ?? null,
      ready_to_delivered: stats(col('ready_to_delivered_sec', a)), unavailable: a.filter((x) => x.state === 'UNAVAILABLE').length };
  });

  // ------------------------------------------------------------- orders and items still open
  const orders = db.all(`SELECT source, count(*) AS n FROM orders WHERE restaurant_id = ? AND submitted_at ${inWin} GROUP BY source`, rid, ...win);
  const byState = (s) => items.filter((x) => x.state === s).length;
  const OPEN = ['SUBMITTED', 'ACKNOWLEDGED', 'PREPARING', 'READY', 'PICKED_UP'];

  // ------------------------------------------------------------- delivery accuracy (by the time it happened)
  const deliveries = db.all(`SELECT method, manual_reason, code_source, count(*) AS n FROM deliveries WHERE restaurant_id = ? AND created_at ${inWin} GROUP BY method, manual_reason, code_source`, rid, ...win);
  const mismatches = db.all(`SELECT a.at, a.after_json, a.reason, s.display_name AS staff_name FROM audit_log a LEFT JOIN staff s ON s.id = a.actor_id
                             WHERE a.restaurant_id = ? AND a.action = 'delivery.mismatch' AND a.at ${inWin} ORDER BY a.at`, rid, ...win)
    .map((m) => { let x = {}; try { x = JSON.parse(m.after_json || '{}'); } catch { /* keep empty */ } return { at: m.at, staff_name: m.staff_name, table: x.expected_table || null, code_of: x.scanned_table || null }; });
  const events = (from, toState) => db.get(`SELECT count(*) AS n FROM item_events e JOIN order_items i ON i.id = e.item_id WHERE i.restaurant_id = ?
                                           ${from ? 'AND e.from_state = ?' : ''} AND e.to_state = ? AND e.at ${inWin}`, rid, ...(from ? [from] : []), toState, ...win).n;
  const unavailable = items.filter((x) => x.unavailable_at);
  const followed = unavailable.filter((x) => x.followup_done_at);

  // ------------------------------------------------------------- incidents and table requests opened in the window
  const incidents = db.all(`SELECT kind, count(*) AS n, sum(CASE WHEN state = 'RESOLVED' THEN 1 ELSE 0 END) AS resolved FROM incidents
                            WHERE restaurant_id = ? AND opened_at ${inWin} GROUP BY kind ORDER BY n DESC`, rid, ...win);
  const incResolve = db.all(`SELECT opened_at, resolved_at FROM incidents WHERE restaurant_id = ? AND opened_at ${inWin} AND resolved_at IS NOT NULL`, rid, ...win).map((x) => sec(x.opened_at, x.resolved_at));
  const reqRows = db.all(`SELECT kind, created_at, acknowledged_at, done_at FROM assistance_requests WHERE restaurant_id = ? AND created_at ${inWin}`, rid, ...win);
  const requests = ['CALL_WAITER', 'CUTLERY', 'BILL', 'OTHER'].map((k) => {
    const a = reqRows.filter((x) => x.kind === k);
    return { kind: k, n: a.length, done: a.filter((x) => x.done_at).length, to_ack: stats(a.map((x) => sec(x.created_at, x.acknowledged_at))), to_done: stats(a.map((x) => sec(x.created_at, x.done_at))) };
  }).filter((x) => x.n);

  // ------------------------------------------------------------- money: payments recorded in the window, bills of the window's tables
  const pay = db.all(`SELECT method, count(*) AS n, sum(amount) AS total FROM payments WHERE restaurant_id = ? AND recorded_at ${inWin} AND voided_at IS NULL GROUP BY method`, rid, ...win);
  const voided = db.get(`SELECT count(*) AS n, coalesce(sum(amount), 0) AS total FROM payments WHERE restaurant_id = ? AND recorded_at ${inWin} AND voided_at IS NOT NULL`, rid, ...win);
  const sessionIds = [...new Set(rows.map((x) => x.session_id))];
  const bills = sessionIds.map((id) => sessionBill(db, id));
  const subtotal = rows.filter((x) => !NOT_BILLED.includes(x.state)).reduce((s, x) => s + x.unit_price * x.qty, 0);
  const open = openBills(db, actor).bills;

  return {
    server_now: at, business_date: day, from: f, to: t, start, end,
    targets: { ack_target_sec: r.ack_target_sec, pickup_target_sec: r.pickup_target_sec, delivery_target_sec: r.delivery_target_sec },
    summary: {
      orders: orders.reduce((s, x) => s + x.n, 0), guest_orders: orders.find((x) => x.source === 'GUEST')?.n || 0, staff_orders: orders.find((x) => x.source === 'STAFF')?.n || 0,
      tables_served: sessionIds.length, items: items.length, portions: items.reduce((s, x) => s + x.qty, 0),
      delivered: byState('DELIVERED'), still_open: items.filter((x) => OPEN.includes(x.state)).length,
      unavailable: byState('UNAVAILABLE'), cancelled: byState('CANCELLED'), voided: byState('VOIDED'), disputed_now: byState('DISPUTED'),
    },
    stages, stations,
    accuracy: {
      deliveries_code: deliveries.filter((x) => x.method === 'CODE').reduce((s, x) => s + x.n, 0),
      deliveries_qr: deliveries.filter((x) => x.method === 'CODE' && x.code_source === 'QR').reduce((s, x) => s + x.n, 0),
      deliveries_manual: deliveries.filter((x) => x.method === 'MANUAL').reduce((s, x) => s + x.n, 0),
      manual_reasons: Object.fromEntries(deliveries.filter((x) => x.method === 'MANUAL').map((x) => [x.manual_reason, x.n])),
      wrong_table_attempts: mismatches.length, mismatches,
      returned_to_pass: events('PICKED_UP', 'READY'), reported_missing: events(null, 'DISPUTED'),
    },
    problems: {
      unavailable_items: unavailable.length, followed_up: followed.length,
      followup: stats(followed.map((x) => sec(x.unavailable_at, x.followup_done_at))),
      incidents, incident_resolve: stats(incResolve),
    },
    requests,
    money: {
      payments: pay.map((x) => ({ method: x.method, n: x.n, total: x.total })), payments_total: pay.reduce((s, x) => s + x.total, 0),
      voided_payments: voided.n, voided_total: voided.total,
      billed_subtotal: subtotal, billed_total: bills.reduce((s, b) => s + b.total, 0), billed_paid: bills.reduce((s, b) => s + b.paid, 0),
      billed_due: bills.reduce((s, b) => s + b.due, 0),
      open_bills_now: open.length, open_due_now: open.reduce((s, b) => s + b.due, 0),
    },
    items,
  };
}
