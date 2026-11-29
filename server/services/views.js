// Read models for each screen. All of them derive from the same rows, so counts cannot disagree.
import { ACTIVE_STATES, KITCHEN_STATES, NOT_BILLED, lateness, connectionOf, label, deriveOrderStatus } from '../../shared/model.js';
import { notFound } from '../http.js';
import { now, restaurantOf, optionsText } from '../core.js';
import { sessionBill } from './orders.js';
import { openTasksFor, taskCounts } from './guardian.js';
import { kitchenState, ticketOrder } from './kitchenflow.js';

const ph = (arr) => arr.map(() => '?').join(',');

/** Item-level completion of a table: what is done, what is still owed, what was dropped. */
export function completionOf(items) {
  const n = (...states) => items.filter((i) => states.includes(i.state)).length;
  const dropped = n('UNAVAILABLE', 'CANCELLED', 'VOIDED');
  return {
    total: items.length, delivered: n('DELIVERED'), kitchen: n('SUBMITTED', 'ACKNOWLEDGED', 'PREPARING'), ready: n('READY'), carried: n('PICKED_UP'),
    disputed: n('DISPUTED'), dropped, owed: items.length - dropped, outstanding: n('SUBMITTED', 'ACKNOWLEDGED', 'PREPARING', 'READY', 'PICKED_UP', 'DISPUTED'),
  };
}
const targetsOf = (r) => ({ ack_target_sec: r.ack_target_sec, pickup_target_sec: r.pickup_target_sec, delivery_target_sec: r.delivery_target_sec });

/** Active items with everything needed for timers and lateness. */
function activeItems(db, restaurantId, states = ACTIVE_STATES) {
  return db.all(`SELECT i.*, o.display_no, o.submitted_at, o.session_id, o.table_id, t.label AS table_label, t.zone_id,
                 s.code AS station_code, s.name AS station_name, s.display_group, s.ready_target_sec,
                 pu.display_name AS picked_up_by_name
                 FROM order_items i JOIN orders o ON o.id = i.order_id JOIN dining_tables t ON t.id = o.table_id
                 JOIN stations s ON s.id = i.station_id LEFT JOIN staff pu ON pu.id = i.picked_up_by
                 WHERE i.restaurant_id = ? AND i.state IN (${ph(states)}) ORDER BY o.submitted_at, i.rowid`, restaurantId, ...states);
}
const withLate = (items, at, t) => items.map((i) => { const l = lateness(i, at, t); return { ...i, late_stage: l?.stage || null, over_sec: l ? l.overSec : null, is_late: !!l && l.overSec > 0 }; });
const itemOut = (i) => ({ id: i.id, version: i.version, name: i.name_snapshot, qty: i.qty, options_text: optionsText(i.options_json), note: i.note,
  state: i.state, unit_price: i.unit_price, line_total: i.unit_price * i.qty });

// ---------------------------------------------------------------- guest
export function guestView(db, actor) {
  const s = db.get(`SELECT ts.*, t.label AS table_label, st.display_name AS opened_by_name FROM table_sessions ts
                    JOIN dining_tables t ON t.id = ts.table_id JOIN staff st ON st.id = ts.opened_by WHERE ts.id = ?`, actor.session_id);
  if (!s) throw notFound('Sesi tidak ditemukan.');
  const r = restaurantOf(db, actor.restaurant_id);
  const at = now();
  // Staff already alerted about an item = an open guardian task or delay incident exists for it.
  const alerted = new Set(db.all(`SELECT item_id FROM tasks WHERE session_id = ? AND state IN ('OPEN','CLAIMED') AND item_id IS NOT NULL
                                  UNION SELECT i.item_id FROM incidents i JOIN orders o ON o.id = i.order_id WHERE o.session_id = ? AND i.state <> 'RESOLVED' AND i.item_id IS NOT NULL`, s.id, s.id)
    .map((x) => x.item_id));
  // Pickup and delivery tasks are per table: they cover every dish of this session waiting in that step.
  const openKinds = new Set(db.all(`SELECT kind FROM tasks WHERE session_id = ? AND state IN ('OPEN','CLAIMED')`, s.id).map((x) => x.kind));
  const covered = (i) => alerted.has(i.id) || (i.state === 'READY' && openKinds.has('PICKUP_OVERDUE')) || (i.state === 'PICKED_UP' && openKinds.has('DELIVERY_OVERDUE'));
  const allItems = [];
  const orders = db.all('SELECT * FROM orders WHERE session_id = ? ORDER BY submitted_at DESC', s.id).map((o, idx, all) => {
    const items = db.all('SELECT i.*, st.ready_target_sec FROM order_items i JOIN stations st ON st.id = i.station_id WHERE i.order_id = ? ORDER BY i.rowid', o.id);
    allItems.push(...items);
    return {
      id: o.id, display_no: o.display_no, number_in_session: all.length - idx, submitted_at: o.submitted_at, source: o.source, status: o.status,
      items: items.map((i) => {
        // Honest delay signal: only "taking longer than the target", never an invented new time.
        const late = lateness({ ...i, submitted_at: o.submitted_at }, at, targetsOf(r));
        const delayed = !!late && late.overSec > 0;
        return { ...itemOut(i), label: label(i.state, 'guest'), delivered_at: i.delivered_at, closed_reason: i.closed_reason,
          can_cancel: i.state === 'SUBMITTED', can_report: i.state === 'DELIVERED', delayed, staff_alerted: delayed && covered(i) };
      }),
    };
  });
  const requests = db.all(`SELECT id, kind, state, created_at FROM assistance_requests WHERE session_id = ? AND state IN ('OPEN','ACKNOWLEDGED') ORDER BY created_at`, s.id);
  return {
    server_now: now(), mode: r.mode, restaurant: r.name,
    session: { id: s.id, state: s.state, table_label: s.table_label, guests: s.guests, opened_at: s.opened_at, opened_by: s.opened_by_name, closed_at: s.closed_at },
    charges: { service_bp: r.service_bp, tax_bp: r.tax_bp, tax_on_service: !!r.tax_on_service, configured: !!r.charges_configured, rounding_unit: r.rounding_unit },
    orders, requests, bill: sessionBill(db, s.id), completion: completionOf(allItems),
  };
}

// ---------------------------------------------------------------- kitchen (tablet and read-only TV)
export function kitchenBoard(db, actor, { group = null, station = null } = {}) {
  const r = restaurantOf(db, actor.restaurant_id);
  const at = now();
  const stations = db.all('SELECT * FROM stations WHERE restaurant_id = ? AND active = 1 ORDER BY sort, name', r.id);
  const groups = [...new Set(stations.map((s) => s.display_group))];
  const ownGroup = actor.stations ? stations.find((s) => actor.stations.has(s.code))?.display_group : null;
  const g = actor.type === 'device' ? actor.display_group : (groups.includes(group) ? group : ownGroup || groups[0]);
  const inGroup = stations.filter((s) => s.display_group === g);
  const codes = new Set(inGroup.filter((s) => !station || s.code === station).map((s) => s.code));
  const items = withLate(activeItems(db, r.id, KITCHEN_STATES).filter((i) => codes.has(i.station_code)), at, targetsOf(r));
  const ks = kitchenState(db, r, at);
  const prio = new Map(ks.items.map((i) => [i.id, i.priority]));
  const tickets = new Map();
  for (const i of items) {
    const key = `${i.order_id}|${i.station_id}|${i.state}`;
    if (!tickets.has(key)) {
      tickets.set(key, { key, order_id: i.order_id, display_no: i.display_no, table_label: i.table_label, station_code: i.station_code, station_name: i.station_name,
        state: i.state, submitted_at: i.submitted_at, acknowledged_at: i.acknowledged_at, started_at: i.started_at, ready_at: i.ready_at,
        ready_target_sec: i.ready_target_sec, late: false, over_sec: null, items: [], priority: null, pinned_at: null });
    }
    const t = tickets.get(key);
    t.items.push(itemOut(i));
    if (i.is_late) { t.late = true; t.over_sec = Math.max(t.over_sec ?? 0, i.over_sec); }
    for (const f of ['acknowledged_at', 'started_at', 'ready_at']) if (i[f] && (!t[f] || i[f] < t[f])) t[f] = i[f];
    if (i.kitchen_pinned_at && (!t.pinned_at || i.kitchen_pinned_at < t.pinned_at)) t.pinned_at = i.kitchen_pinned_at;
    // A ticket shows the priority of its most urgent dish (a held dish only when every dish is held).
    const p = prio.get(i.id);
    if (p && (!t.priority || (t.priority.level === 'HOLD' && p.level !== 'HOLD') || (p.level !== 'HOLD' && p.score > t.priority.score))) t.priority = p;
  }
  const all = [...tickets.values()];
  const columns = {
    waiting: all.filter((t) => t.state === 'SUBMITTED' || t.state === 'ACKNOWLEDGED').sort(ticketOrder),
    preparing: all.filter((t) => t.state === 'PREPARING').sort(ticketOrder),
    ready: all.filter((t) => t.state === 'READY').sort((a, b) => (b.late - a.late) || (a.ready_at - b.ready_at)),
  };
  const zoneWaiters = new Map(db.all(`SELECT zone_id, group_concat(display_name, ', ') AS names FROM staff WHERE restaurant_id = ? AND role = 'WAITER' AND active = 1 GROUP BY zone_id`, r.id)
    .map((x) => [x.zone_id, x.names]));
  for (const t of columns.ready) {
    const z = db.get('SELECT t.zone_id FROM orders o JOIN dining_tables t ON t.id = o.table_id WHERE o.id = ?', t.order_id).zone_id;
    t.zone_waiter = zoneWaiters.get(z) || null;
  }
  const history = db.all(`SELECT i.name_snapshot, i.qty, i.picked_up_at, o.display_no, t.label AS table_label, s.code AS station_code, st.display_name AS picked_by
                          FROM order_items i JOIN orders o ON o.id = i.order_id JOIN dining_tables t ON t.id = o.table_id
                          JOIN stations s ON s.id = i.station_id LEFT JOIN staff st ON st.id = i.picked_up_by
                          WHERE i.restaurant_id = ? AND i.picked_up_at IS NOT NULL AND s.code IN (${ph([...codes])})
                          ORDER BY i.picked_up_at DESC LIMIT 5`, r.id, ...codes);
  const soldOut = db.all(`SELECT m.id, m.name, m.unavailable_since, s.code AS station_code FROM menu_items m JOIN stations s ON s.id = m.station_id
                          WHERE m.restaurant_id = ? AND m.active = 1 AND m.available = 0 AND s.display_group = ? ORDER BY m.name`, r.id, g);
  const allInGroup = withLate(activeItems(db, r.id, KITCHEN_STATES).filter((i) => inGroup.some((s) => s.code === i.station_code)), at, targetsOf(r));
  const counts = {};
  for (const s of inGroup) counts[s.code] = new Set(allInGroup.filter((i) => i.station_code === s.code).map((i) => `${i.order_id}|${i.state}`)).size;
  return {
    server_now: at, mode: r.mode, group: g, groups, read_only: actor.type === 'device',
    stations: inGroup.map((s) => ({ code: s.code, name: s.name, ready_target_sec: s.ready_target_sec, tickets: counts[s.code] || 0 })),
    station_filter: station, targets: targetsOf(r), columns, history, sold_out: soldOut,
    late_count: all.filter((t) => t.late).length,
    load: ks.load.filter((L) => inGroup.some((s) => s.id === L.station_id)),
    alerts: ks.alerts.filter((a) => !a.station || inGroup.some((s) => s.code === a.station)),
    weights: ks.weights,
  };
}

// ---------------------------------------------------------------- waiter
export function waiterBoard(db, actor, { scope = 'mine' } = {}) {
  const r = restaurantOf(db, actor.restaurant_id);
  const at = now();
  const me = db.get('SELECT s.*, z.name AS zone_name FROM staff s LEFT JOIN zones z ON z.id = s.zone_id WHERE s.id = ?', actor.id);
  const items = withLate(activeItems(db, r.id), at, targetsOf(r));
  const tables = db.all(`SELECT t.*, f.name AS floor_name, z.name AS zone_name FROM dining_tables t JOIN floors f ON f.id = t.floor_id
                         LEFT JOIN zones z ON z.id = t.zone_id WHERE t.restaurant_id = ? AND t.active = 1 ORDER BY f.sort, t.sort, t.label`, r.id);
  const waitersByZone = new Map(db.all(`SELECT zone_id, group_concat(display_name, ', ') AS names FROM staff WHERE restaurant_id = ? AND role = 'WAITER' AND active = 1 GROUP BY zone_id`, r.id)
    .map((x) => [x.zone_id, x.names]));
  const sessions = new Map(db.all(`SELECT * FROM table_sessions WHERE restaurant_id = ? AND state IN ('ACTIVE','BILL_REQUESTED','EXPIRED')
                                   AND (closed_at IS NULL OR state = 'EXPIRED') ORDER BY opened_at`, r.id).map((s) => [s.table_id, s]));
  const requests = db.all(`SELECT q.*, t.label AS table_label, t.zone_id FROM assistance_requests q JOIN dining_tables t ON t.id = q.table_id
                           WHERE q.restaurant_id = ? AND q.state IN ('OPEN','ACKNOWLEDGED') ORDER BY q.created_at`, r.id);
  const disputes = db.all(`SELECT i.id, i.name_snapshot, i.qty, o.table_id FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.restaurant_id = ? AND i.state = 'DISPUTED'`, r.id);
  const followups = db.all(`SELECT i.id, i.name_snapshot, i.qty, i.closed_reason, o.table_id, o.display_no, t.label AS table_label, t.zone_id FROM order_items i
                            JOIN orders o ON o.id = i.order_id JOIN dining_tables t ON t.id = o.table_id
                            WHERE i.restaurant_id = ? AND i.state = 'UNAVAILABLE' AND i.followup_done_at IS NULL
                            AND o.session_id IN (SELECT id FROM table_sessions WHERE state IN ('ACTIVE','BILL_REQUESTED'))`, r.id);
  const inScope = (zoneId) => scope === 'all' || !me.zone_id || zoneId === me.zone_id;
  const tableOut = tables.map((t) => {
    const s = t.occupancy === 'OCCUPIED' ? sessions.get(t.id) : null;
    const mine = items.filter((i) => i.table_id === t.id);
    const kitchen = mine.filter((i) => ['SUBMITTED', 'ACKNOWLEDGED', 'PREPARING'].includes(i.state));
    const ready = mine.filter((i) => i.state === 'READY');
    const carried = mine.filter((i) => i.state === 'PICKED_UP');
    const delivered = s ? db.get(`SELECT count(*) AS n FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.session_id = ? AND i.state = 'DELIVERED'`, s.id).n : 0;
    return {
      id: t.id, label: t.label, seats: t.seats, zone_id: t.zone_id, zone_name: t.zone_name, floor_name: t.floor_name,
      occupancy: t.occupancy, occupancy_changed_at: t.occupancy_changed_at, waiters: waitersByZone.get(t.zone_id) || null,
      mine: !!me.zone_id && t.zone_id === me.zone_id,
      session: s ? { id: s.id, state: s.state, guests: s.guests, opened_at: s.opened_at, expires_at: s.expires_at } : null,
      counts: {
        kitchen: kitchen.length, kitchen_late: kitchen.filter((i) => i.is_late).length, ready: ready.length, ready_late: ready.filter((i) => i.is_late).length,
        carried: carried.length, delivered, requests: requests.filter((q) => q.table_id === t.id).length,
        disputes: disputes.filter((d) => d.table_id === t.id).length, followups: followups.filter((f) => f.table_id === t.id).length,
      },
    };
  });
  const pickupItems = items.filter((i) => i.state === 'READY' && inScope(i.zone_id));
  const group = (arr) => {
    const m = new Map();
    for (const i of arr) {
      if (!m.has(i.table_id)) m.set(i.table_id, { table_id: i.table_id, table_label: i.table_label, items: [], late: false, oldest: Infinity });
      const g = m.get(i.table_id);
      g.items.push({ ...itemOut(i), display_no: i.display_no, station_code: i.station_code, ready_at: i.ready_at, picked_up_at: i.picked_up_at,
        is_late: i.is_late, over_sec: i.over_sec, picked_up_by_name: i.picked_up_by_name });
      g.late = g.late || i.is_late;
      g.oldest = Math.min(g.oldest, i.ready_at || i.picked_up_at || at);
    }
    return [...m.values()].sort((a, b) => (b.late - a.late) || (a.oldest - b.oldest));
  };
  return {
    server_now: at, mode: r.mode, scope,
    me: { id: me.id, name: me.display_name, role: me.role, zone_id: me.zone_id, zone_name: me.zone_name },
    targets: targetsOf(r),
    tables: tableOut,
    pickup: group(pickupItems),
    deliveries: group(items.filter((i) => i.state === 'PICKED_UP' && (i.picked_up_by === actor.id))),
    requests: requests.filter((q) => inScope(q.zone_id)).map((q) => ({ id: q.id, kind: q.kind, note: q.note, state: q.state, table_label: q.table_label, created_at: q.created_at })),
    followups: followups.filter((f) => inScope(f.zone_id)).map((f) => ({ id: f.id, name: f.name_snapshot, qty: f.qty, reason: f.closed_reason, table_label: f.table_label, display_no: f.display_no })),
    reports: db.all(`SELECT i.id, i.display_no, i.title, i.state, t.label AS table_label, t.zone_id, i.opened_at FROM incidents i LEFT JOIN dining_tables t ON t.id = i.table_id
                     WHERE i.restaurant_id = ? AND i.state <> 'RESOLVED' AND i.kind IN ('ITEM_REPORTED_MISSING','ORDER_PROBLEM') ORDER BY i.opened_at`, r.id)
      .filter((x) => inScope(x.zone_id)),
    tasks: openTasksFor(db, actor, { zoneId: me.zone_id, scope }),
  };
}

/** Order lines of one session for the waiter's table sheet. */
export function tableSheet(db, actor, tableId) {
  const t = db.get('SELECT * FROM dining_tables WHERE id = ? AND restaurant_id = ?', tableId, actor.restaurant_id);
  if (!t) throw notFound('Meja tidak ditemukan.');
  const s = db.get(`SELECT * FROM table_sessions WHERE table_id = ? ORDER BY opened_at DESC LIMIT 1`, t.id);
  const raw = [];
  const orders = s ? db.all('SELECT * FROM orders WHERE session_id = ? ORDER BY submitted_at DESC', s.id).map((o) => {
    const items = db.all(`SELECT i.*, pu.display_name AS picked_up_by_name FROM order_items i LEFT JOIN staff pu ON pu.id = i.picked_up_by WHERE i.order_id = ? ORDER BY i.rowid`, o.id);
    raw.push(...items.map((i) => ({ ...i, display_no: o.display_no })));
    return { id: o.id, display_no: o.display_no, submitted_at: o.submitted_at, status: o.status, source: o.source,
      items: items.map((i) => ({ ...itemOut(i), label: label(i.state, 'waiter'), closed_reason: i.closed_reason })) };
  }) : [];
  // Outstanding items first, oldest step first, with who holds them.
  const RANK = { DISPUTED: 0, PICKED_UP: 1, READY: 2, PREPARING: 3, ACKNOWLEDGED: 4, SUBMITTED: 5 };
  const outstanding = raw.filter((i) => i.state in RANK).sort((a, b) => RANK[a.state] - RANK[b.state])
    .map((i) => ({ ...itemOut(i), display_no: i.display_no, label: label(i.state, 'waiter'), picked_up_by_name: i.picked_up_by_name, since: i.disputed_at || i.picked_up_at || i.ready_at || i.started_at || i.acknowledged_at || null }));
  return { table: { id: t.id, label: t.label, occupancy: t.occupancy, seats: t.seats }, session: s && (!s.closed_at || s.state === 'EXPIRED') ? s : null, orders,
    bill: s ? sessionBill(db, s.id) : null, completion: completionOf(raw), outstanding };
}

// ---------------------------------------------------------------- manager
export function managerOps(db, actor) {
  const r = restaurantOf(db, actor.restaurant_id);
  const at = now();
  const items = withLate(activeItems(db, r.id), at, targetsOf(r));
  const disputed = db.get(`SELECT count(*) AS n FROM order_items WHERE restaurant_id = ? AND state = 'DISPUTED'`, r.id).n;
  const activeOrderIds = new Set(items.map((i) => i.order_id));
  for (const o of db.all(`SELECT DISTINCT order_id FROM order_items WHERE restaurant_id = ? AND state = 'DISPUTED'`, r.id)) activeOrderIds.add(o.order_id);
  const late = items.filter((i) => i.is_late);
  const ready = items.filter((i) => i.state === 'READY');
  const unack = items.filter((i) => i.state === 'SUBMITTED');
  const unackTickets = new Set(unack.map((i) => i.order_id + '|' + i.station_id));
  const stations = db.all('SELECT * FROM stations WHERE restaurant_id = ? AND active = 1 ORDER BY sort, name', r.id).map((s) => {
    const a = items.filter((i) => i.station_code === s.code);
    const n = (st) => a.filter((i) => i.state === st).length;
    return { code: s.code, name: s.name, display_group: s.display_group, ready_target_sec: s.ready_target_sec,
      unack: n('SUBMITTED'), queued: n('ACKNOWLEDGED'), preparing: n('PREPARING'), ready: n('READY'),
      kitchen_late: a.filter((i) => i.is_late && (i.late_stage === 'ack' || i.late_stage === 'ready')).length };
  });
  const devices = db.all('SELECT d.*, s.display_name AS staff_name FROM devices d LEFT JOIN staff s ON s.id = d.signed_in_staff WHERE d.restaurant_id = ? AND d.active = 1 ORDER BY d.kind, d.name', r.id)
    .map((d) => ({ id: d.id, name: d.name, kind: d.kind, display_group: d.display_group, monitored: !!d.monitored, staff_name: d.staff_name,
      last_seen_at: d.last_seen_at, connection: connectionOf(d.last_seen_at, at) }));
  const monitored = devices.filter((d) => d.monitored);
  const incidents = db.all(`SELECT i.*, s.display_name AS owner_name, t.label AS table_label FROM incidents i LEFT JOIN staff s ON s.id = i.owner_id
                            LEFT JOIN dining_tables t ON t.id = i.table_id WHERE i.restaurant_id = ? AND i.state <> 'RESOLVED'
                            ORDER BY CASE i.severity WHEN 'HIGH' THEN 0 WHEN 'MEDIUM' THEN 1 ELSE 2 END, i.opened_at`, r.id);
  const tables = db.all(`SELECT t.id, t.label, t.occupancy, t.zone_id, z.name AS zone_name FROM dining_tables t LEFT JOIN zones z ON z.id = t.zone_id
                         WHERE t.restaurant_id = ? AND t.active = 1 ORDER BY t.sort, t.label`, r.id).map((t) => {
    const a = items.filter((i) => i.table_id === t.id);
    return { ...t, kitchen: a.filter((i) => KITCHEN_STATES.includes(i.state) && i.state !== 'READY').length, ready: a.filter((i) => i.state === 'READY').length,
      carried: a.filter((i) => i.state === 'PICKED_UP').length, late: a.filter((i) => i.is_late).length };
  });
  const requests = db.get(`SELECT count(*) AS n FROM assistance_requests WHERE restaurant_id = ? AND state IN ('OPEN','ACKNOWLEDGED')`, r.id).n;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: r.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));
  const todayOrders = db.all('SELECT status FROM orders WHERE restaurant_id = ? AND business_date = ?', r.id, today);
  const oldest = (arr, f) => arr.length ? Math.max(...arr.map((i) => Math.floor((at - i[f]) / 1000))) : null;
  return {
    server_now: at, mode: r.mode, restaurant: r.name, business_date: today,
    charges_configured: !!r.charges_configured,
    kpis: {
      active_orders: activeOrderIds.size, active_items: items.length + disputed, active_portions: items.reduce((s, i) => s + i.qty, 0),
      late_items: late.length, late_portions: late.reduce((s, i) => s + i.qty, 0),
      late_by_stage: Object.fromEntries(['ack', 'ready', 'pickup', 'delivery'].map((st) => [st, late.filter((i) => i.late_stage === st).length])),
      ready_items: ready.length, ready_portions: ready.reduce((s, i) => s + i.qty, 0), ready_oldest_sec: oldest(ready, 'ready_at'),
      unack_orders: new Set(unack.map((i) => i.order_id)).size, unack_tickets: unackTickets.size, unack_oldest_sec: oldest(unack, 'submitted_at'),
      occupied_tables: tables.filter((t) => t.occupancy === 'OCCUPIED').length, tables: tables.length,
      open_requests: requests, open_incidents: incidents.length,
      incidents_by_state: Object.fromEntries(['NEW', 'ACKNOWLEDGED', 'ASSIGNED', 'ESCALATED'].map((s) => [s, incidents.filter((i) => i.state === s).length])),
      devices_disconnected: monitored.filter((d) => d.connection === 'DISCONNECTED').length, devices_monitored: monitored.length,
      orders_today: todayOrders.length, orders_fulfilled_today: todayOrders.filter((o) => o.status === 'SELESAI_DIANTAR').length,
      orders_cancelled_today: todayOrders.filter((o) => o.status === 'DIBATALKAN').length,
      tasks: taskCounts(db, r.id),
      recommendations_new: db.get(`SELECT count(*) AS n FROM ops_recommendations WHERE restaurant_id = ? AND state = 'NEW'`, r.id).n,
    },
    tasks: openTasksFor(db, actor, { scope: 'all' }),
    kitchen: (() => {
      const ks = kitchenState(db, r, at);
      return { load: ks.load, alerts: ks.alerts, weights: ks.weights,
        at_risk: ks.items.filter((i) => i.priority.at_risk || i.priority.level === 'HIGH').sort((a, b) => b.priority.score - a.priority.score).slice(0, 8)
          .map((i) => ({ id: i.id, name: i.name_snapshot, qty: i.qty, table_label: i.table_label, station_name: i.station_name, state: i.state,
            submitted_at: i.submitted_at, priority: i.priority })) };
    })(),
    stations, devices, tables,
    incidents: incidents.map((i) => ({ id: i.id, display_no: i.display_no, kind: i.kind, severity: i.severity, state: i.state, title: i.title, detail: i.detail,
      owner_id: i.owner_id, owner_name: i.owner_name, table_label: i.table_label, opened_at: i.opened_at, version: i.version, item_id: i.item_id })),
    staff: db.all(`SELECT id, display_name, role FROM staff WHERE restaurant_id = ? AND active = 1 ORDER BY role, display_name`, r.id),
    recent: db.all(`SELECT a.at, a.action, a.entity, a.entity_id, a.reason, a.actor_role, s.display_name AS actor_name FROM audit_log a LEFT JOIN staff s ON s.id = a.actor_id
                    WHERE a.restaurant_id = ? ORDER BY a.id DESC LIMIT 12`, r.id),
  };
}

/** Every table bill that still has money due, whatever day it started on (bills often run past midnight). */
export function openBills(db, actor) {
  const sessions = db.all(`SELECT ts.*, t.label AS table_label FROM table_sessions ts JOIN dining_tables t ON t.id = ts.table_id
                           WHERE ts.restaurant_id = ? AND EXISTS (SELECT 1 FROM orders o WHERE o.session_id = ts.id)
                           ORDER BY ts.opened_at DESC LIMIT 500`, actor.restaurant_id);
  const bills = [];
  for (const s of sessions) {
    const b = sessionBill(db, s.id);
    if (b.due <= 0) continue;
    const o = db.get('SELECT count(*) AS n, min(business_date) AS first_date, max(submitted_at) AS last_at FROM orders WHERE session_id = ?', s.id);
    bills.push({ session_id: s.id, table_label: s.table_label, state: s.state, opened_at: s.opened_at, closed_at: s.closed_at,
      business_date: o.first_date, last_order_at: o.last_at, orders: o.n, total: b.total, paid: b.paid, due: b.due, payment_status: b.payment_status });
  }
  bills.sort((a, b) => a.opened_at - b.opened_at);
  return { server_now: now(), bills };
}

export function orderHistory(db, actor, { date, table, status, limit = 100 }) {
  const r = restaurantOf(db, actor.restaurant_id);
  const day = date || new Intl.DateTimeFormat('en-CA', { timeZone: r.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const rows = db.all(`SELECT o.*, t.label AS table_label FROM orders o JOIN dining_tables t ON t.id = o.table_id
                       WHERE o.restaurant_id = ? AND o.business_date = ? ${table ? 'AND t.label = ?' : ''} ${status ? 'AND o.status = ?' : ''}
                       ORDER BY o.submitted_at DESC LIMIT ?`, r.id, day, ...(table ? [table] : []), ...(status ? [status] : []), Math.min(500, limit));
  return {
    date: day,
    orders: rows.map((o) => {
      const items = db.all('SELECT state, unit_price, qty FROM order_items WHERE order_id = ?', o.id);
      const subtotal = items.filter((i) => !NOT_BILLED.includes(i.state)).reduce((s, i) => s + i.unit_price * i.qty, 0);
      return { id: o.id, display_no: o.display_no, table_label: o.table_label, source: o.source, submitted_at: o.submitted_at, status: o.status,
        lines: items.length, subtotal, session_id: o.session_id };
    }),
  };
}

export function orderDetail(db, actor, id) {
  const o = db.get(`SELECT o.*, t.label AS table_label, st.display_name AS staff_name FROM orders o JOIN dining_tables t ON t.id = o.table_id
                    LEFT JOIN staff st ON st.id = o.submitted_by_staff WHERE o.id = ? AND o.restaurant_id = ?`, id, actor.restaurant_id);
  if (!o) throw notFound('Pesanan tidak ditemukan.');
  const items = db.all('SELECT i.*, s.code AS station_code FROM order_items i JOIN stations s ON s.id = i.station_id WHERE i.order_id = ? ORDER BY i.rowid', o.id).map((i) => ({
    ...itemOut(i), station_code: i.station_code, closed_reason: i.closed_reason, options: JSON.parse(i.options_json), base_price: i.base_price,
    events: db.all(`SELECT e.at, e.from_state, e.to_state, e.reason, e.actor_role, s.display_name AS actor_name FROM item_events e LEFT JOIN staff s ON s.id = e.actor_id
                    WHERE e.item_id = ? ORDER BY e.id`, i.id),
  }));
  const payments = db.all(`SELECT p.*, s.display_name AS recorded_by_name FROM payments p JOIN staff s ON s.id = p.recorded_by WHERE p.session_id = ? ORDER BY p.recorded_at`, o.session_id);
  return { ...o, items, session_bill: sessionBill(db, o.session_id), payments, derived_status: deriveOrderStatus(items.map((i) => i.state)) };
}
