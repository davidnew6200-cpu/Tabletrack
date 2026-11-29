// Shared server helpers: identity, audit trail, numbering, menu loading and derived order status.
import { randomUUID } from 'node:crypto';
import { deriveOrderStatus } from '../shared/model.js';
import { forbidden, HttpError } from './http.js';

export const uid = () => randomUUID();
export const now = () => Date.now();

/** Role used by the state model: staff role, 'GUEST' for a table session, 'DEVICE' for read-only screens. */
export const roleOf = (actor) => (actor.type === 'staff' ? actor.role : actor.type === 'guest' ? 'GUEST' : 'DEVICE');
const MANAGERS = ['MANAGER', 'OWNER'];

export function requireStaff(actor, ...roles) {
  if (!actor || actor.type !== 'staff') throw new HttpError(401, 'AUTH_REQUIRED', 'Silakan masuk terlebih dahulu.');
  if (!roles.length || roles.includes(actor.role) || actor.role === 'OWNER') return actor;
  if (actor.role === 'MANAGER' && !(roles.length === 1 && roles[0] === 'OWNER')) return actor;
  throw forbidden();
}
export function requireGuest(actor) {
  if (!actor || actor.type !== 'guest') throw new HttpError(401, 'SESSION_REQUIRED', 'Pindai kode QR di meja untuk memesan.');
  return actor;
}
export const isManager = (actor) => actor?.type === 'staff' && MANAGERS.includes(actor.role);

export function audit(db, actor, action, entity, entityId, { before = null, after = null, reason = null, requestId = null, sessionId = null } = {}) {
  db.run(`INSERT INTO audit_log (restaurant_id, at, actor_id, actor_role, device_id, session_id, action, entity, entity_id,
          before_json, after_json, reason, request_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  actor.restaurant_id, now(), actor.type === 'staff' ? actor.id : actor.type === 'device' ? actor.id : null, roleOf(actor) === 'DEVICE' ? 'SYSTEM' : roleOf(actor),
  actor.device_id || null, sessionId || (actor.type === 'guest' ? actor.session_id : null), action, entity, entityId,
  before == null ? null : JSON.stringify(before), after == null ? null : JSON.stringify(after), reason, requestId);
}

export const SYSTEM = (restaurantId) => ({ type: 'system', restaurant_id: restaurantId, role: 'SYSTEM' });

export function restaurantOf(db, id) {
  const r = db.get('SELECT * FROM restaurants WHERE id = ?', id);
  if (!r) throw new HttpError(404, 'RESTAURANT_NOT_FOUND', 'Restoran tidak ditemukan.');
  return r;
}

export function businessDate(ms, timezone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

// Numbers continue from the highest one issued (not a count), so they can never repeat.
export function nextOrderNo(db, restaurantId, date) {
  const n = db.get(`SELECT coalesce(max(CAST(substr(display_no, 4) AS INTEGER)), 0) AS n FROM orders WHERE restaurant_id = ? AND business_date = ?`, restaurantId, date).n + 1;
  return 'TT-' + String(n).padStart(4, '0');
}
export function nextIncidentNo(db, restaurantId) {
  const n = db.get(`SELECT coalesce(max(CAST(substr(display_no, 5) AS INTEGER)), 0) AS n FROM incidents WHERE restaurant_id = ?`, restaurantId).n + 1;
  return 'INS-' + String(n).padStart(3, '0');
}

/** Full menu tree. `forGuests` hides inactive items, groups' inactive options and internal fields. */
export function loadMenu(db, restaurantId, { forGuests = false } = {}) {
  const cats = db.all('SELECT id, name, sort FROM menu_categories WHERE restaurant_id = ? ORDER BY sort, name', restaurantId);
  const items = db.all(`SELECT m.*, s.code AS station_code, s.name AS station_name FROM menu_items m JOIN stations s ON s.id = m.station_id
                        WHERE m.restaurant_id = ? ${forGuests ? 'AND m.active = 1' : ''} ORDER BY m.sort, m.name`, restaurantId);
  const groups = db.all(`SELECT g.* FROM option_groups g JOIN menu_items m ON m.id = g.menu_item_id WHERE m.restaurant_id = ? ORDER BY g.sort, g.name`, restaurantId);
  const opts = db.all(`SELECT o.* FROM options o JOIN option_groups g ON g.id = o.group_id JOIN menu_items m ON m.id = g.menu_item_id
                       WHERE m.restaurant_id = ? ORDER BY o.sort, o.name`, restaurantId);
  const byGroup = new Map(groups.map((g) => [g.id, { id: g.id, name: g.name, min_select: g.min_select, max_select: g.max_select, sort: g.sort, options: [] }]));
  for (const o of opts) {
    if (forGuests && !o.active) continue;
    byGroup.get(o.group_id)?.options.push({ id: o.id, name: o.name, adjustment_type: o.adjustment_type, adjustment_value: o.adjustment_value,
      is_default: !!o.is_default, active: !!o.active, sort: o.sort });
  }
  const byItem = new Map();
  for (const g of groups) {
    if (!byItem.has(g.menu_item_id)) byItem.set(g.menu_item_id, []);
    byItem.get(g.menu_item_id).push(byGroup.get(g.id));
  }
  return {
    categories: cats,
    items: items.map((m) => ({
      id: m.id, category_id: m.category_id, name: m.name, description: m.description, base_price: m.base_price,
      image_url: m.image_url, tag: m.tag, available: !!m.available, unavailable_since: m.unavailable_since,
      station_id: m.station_id, station_code: m.station_code, station_name: m.station_name,
      active: !!m.active, sort: m.sort, groups: byItem.get(m.id) || [], updated_at: m.updated_at,
      ...(forGuests ? {} : { prep_estimate_sec: m.prep_estimate_sec ?? null, course: m.course ?? null, hold_until_ready: !!m.hold_until_ready }),
    })),
  };
}

/** A single menu item with all options (inactive ones included, so validation can explain them). */
export function loadMenuItem(db, restaurantId, id) {
  const m = db.get('SELECT * FROM menu_items WHERE id = ? AND restaurant_id = ?', id, restaurantId);
  if (!m) return null;
  const groups = db.all('SELECT * FROM option_groups WHERE menu_item_id = ? ORDER BY sort, name', id).map((g) => ({
    id: g.id, name: g.name, min_select: g.min_select, max_select: g.max_select,
    options: db.all('SELECT * FROM options WHERE group_id = ? ORDER BY sort, name', g.id).map((o) => ({
      id: o.id, name: o.name, adjustment_type: o.adjustment_type, adjustment_value: o.adjustment_value, is_default: !!o.is_default, active: !!o.active })),
  }));
  return { ...m, available: !!m.available, active: !!m.active, groups };
}

/** Re-derive and store an order's status after any item change. */
export function recomputeOrder(db, orderId) {
  const states = db.all('SELECT state FROM order_items WHERE order_id = ?', orderId).map((r) => r.state);
  const status = deriveOrderStatus(states);
  const closed = status === 'SELESAI_DIANTAR' || status === 'DIBATALKAN';
  db.run('UPDATE orders SET status = ?, closed_at = CASE WHEN ? THEN coalesce(closed_at, ?) ELSE NULL END WHERE id = ?', status, closed ? 1 : 0, now(), orderId);
  return status;
}

export const optionsText = (json) => {
  try { return JSON.parse(json || '[]').map((o) => o.name).join(' · '); } catch { return ''; }
};
