// Order submission. The server is the only place an order is created or priced.
import { createHash } from 'node:crypto';
import { priceLine, selectionErrors, billFor } from '../../shared/pricing.js';
import { NOT_BILLED } from '../../shared/model.js';
import { bad, conflict, unprocessable } from '../http.js';
import { uid, now, audit, businessDate, nextOrderNo, loadMenuItem, recomputeOrder, restaurantOf, optionsText } from '../core.js';
import { emit } from '../events.js';

const MAX_LINES = 30;
const MAX_QTY = 20;
const DUPLICATE_WINDOW_MS = 120_000;

/** The session an actor may order for. Guests: their own. Staff: the session given, if open in their restaurant. */
export function openSessionFor(db, actor, sessionId) {
  const id = actor.type === 'guest' ? actor.session_id : sessionId;
  const s = db.get(`SELECT ts.*, t.label AS table_label, t.occupancy FROM table_sessions ts JOIN dining_tables t ON t.id = ts.table_id
                    WHERE ts.id = ? AND ts.restaurant_id = ?`, id, actor.restaurant_id);
  if (!s) throw bad('SESSION_UNKNOWN', 'Sesi meja tidak ditemukan.');
  if (s.state !== 'ACTIVE' && s.state !== 'BILL_REQUESTED') throw conflict('SESSION_CLOSED', `Sesi Meja ${s.table_label} sudah ditutup. Minta pelayan membuka sesi baru.`);
  if (s.occupancy !== 'OCCUPIED') throw conflict('TABLE_NOT_OCCUPIED', `Meja ${s.table_label} tidak tercatat terisi.`);
  return s;
}

function normaliseLines(lines) {
  if (!Array.isArray(lines) || lines.length === 0) throw bad('CART_EMPTY', 'Keranjang masih kosong.');
  if (lines.length > MAX_LINES) throw bad('CART_TOO_LARGE', `Maksimal ${MAX_LINES} baris per pesanan.`);
  return lines.map((l, i) => {
    const qty = l.qty;
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) throw bad('INVALID_QTY', `Jumlah baris ${i + 1} harus 1–${MAX_QTY}.`);
    const note = typeof l.note === 'string' ? l.note.trim() : '';
    if (note.length > 100) throw bad('NOTE_TOO_LONG', 'Catatan maksimal 100 karakter.');
    const optionIds = Array.isArray(l.option_ids) ? l.option_ids.map(String) : [];
    return { menu_item_id: String(l.menu_item_id || ''), option_ids: optionIds, qty, note: note || null,
      quoted_unit_price: Number.isInteger(l.quoted_unit_price) ? l.quoted_unit_price : null };
  });
}

const signatureOf = (lines) => createHash('sha256').update(JSON.stringify(lines
  .map((l) => [l.menu_item_id, [...l.option_ids].sort(), l.qty, l.note || ''])
  .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))).digest('hex');

/**
 * Validate and price a cart against the current menu without writing anything.
 * Returns { priced, changes }. A change means the guest must see and approve it before sending.
 */
export function quoteCart(db, restaurant, lines) {
  const priced = [];
  const changes = [];
  for (const [i, l] of lines.entries()) {
    const item = loadMenuItem(db, restaurant.id, l.menu_item_id);
    if (!item || !item.active) { changes.push({ line: i, type: 'REMOVED', name: item?.name || 'Item', message: 'Item tidak lagi ada di menu.' }); continue; }
    if (!item.available) { changes.push({ line: i, type: 'UNAVAILABLE', name: item.name, since: item.unavailable_since, message: `${item.name} sedang habis.` }); continue; }
    const errs = selectionErrors(item, l.option_ids);
    const unavailableOpt = errs.find((e) => e.code === 'OPTION_UNAVAILABLE' || e.code === 'OPTION_UNKNOWN');
    if (unavailableOpt) { changes.push({ line: i, type: 'OPTION_UNAVAILABLE', name: item.name, message: `Pilihan untuk ${item.name} sudah berubah. Pilih ulang.` }); continue; }
    if (errs.length) throw unprocessable('INVALID_OPTIONS', `Pilihan ${item.name} belum lengkap: ${errs.map((e) => e.group || e.code).join(', ')}.`, { line: i, errors: errs });
    const p = priceLine(item, l.option_ids, l.qty, restaurant.rounding_unit);
    if (l.quoted_unit_price !== null && l.quoted_unit_price !== p.unit_price) {
      changes.push({ line: i, type: 'PRICE', name: item.name, from: l.quoted_unit_price, to: p.unit_price, message: `Harga ${item.name} berubah.` });
    }
    priced.push({ line: i, item, ...l, ...p });
  }
  return { priced, changes };
}

export function createOrder(db, actor, { sessionId, lines: rawLines, confirmDuplicate = false, requestId }) {
  const restaurant = restaurantOf(db, actor.restaurant_id);
  const session = openSessionFor(db, actor, sessionId);
  const lines = normaliseLines(rawLines);
  if (actor.type === 'guest' && lines.some((l) => l.quoted_unit_price === null)) {
    throw bad('QUOTE_REQUIRED', 'Harga yang dilihat pelanggan wajib dikirim untuk dibandingkan.');
  }
  const { priced, changes } = quoteCart(db, restaurant, lines);
  if (changes.length) {
    throw conflict('CART_CHANGED', 'Ada perubahan harga atau ketersediaan. Periksa dan setujui sebelum mengirim.', {
      changes,
      quote: priced.map((p) => ({ line: p.line, unit_price: p.unit_price, line_total: p.line_total })),
    });
  }

  const at = now();
  const signature = signatureOf(lines);
  if (!confirmDuplicate) {
    const recent = db.get(`SELECT display_no, submitted_at FROM orders WHERE session_id = ? AND line_signature = ? AND submitted_at > ?
                           ORDER BY submitted_at DESC LIMIT 1`, session.id, signature, at - DUPLICATE_WINDOW_MS);
    if (recent) {
      throw conflict('POSSIBLE_DUPLICATE', `Pesanan yang sama (${recent.display_no}) baru dikirim ${Math.round((at - recent.submitted_at) / 1000)} detik lalu. Kirim lagi sebagai pesanan baru?`,
        { order_no: recent.display_no, seconds_ago: Math.round((at - recent.submitted_at) / 1000) });
    }
  }

  const date = businessDate(at, restaurant.timezone);
  const orderId = uid();
  const displayNo = nextOrderNo(db, restaurant.id, date);
  db.run(`INSERT INTO orders (id, restaurant_id, session_id, table_id, business_date, display_no, request_id, source, submitted_at,
          submitted_by_staff, line_signature, service_bp, tax_bp, tax_on_service) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  orderId, restaurant.id, session.id, session.table_id, date, displayNo, requestId, actor.type === 'guest' ? 'GUEST' : 'STAFF', at,
  actor.type === 'staff' ? actor.id : null, signature, restaurant.service_bp, restaurant.tax_bp, restaurant.tax_on_service);

  for (const p of priced) {
    const itemId = uid();
    db.run(`INSERT INTO order_items (id, order_id, restaurant_id, menu_item_id, station_id, name_snapshot, base_price, unit_price, options_json, qty, note)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    itemId, orderId, restaurant.id, p.item.id, p.item.station_id, p.item.name, p.item.base_price, p.unit_price, JSON.stringify(p.options), p.qty, p.note);
    db.run('INSERT INTO item_events (item_id, at, from_state, to_state, actor_id, actor_role, reason) VALUES (?,?,?,?,?,?,?)',
      itemId, at, null, 'SUBMITTED', actor.type === 'staff' ? actor.id : null, actor.type === 'staff' ? actor.role : 'GUEST', null);
  }
  recomputeOrder(db, orderId);
  audit(db, actor, 'order.create', 'order', orderId, { after: { display_no: displayNo, lines: priced.length }, requestId, sessionId: session.id });
  emit(db, restaurant.id, 'order', { entityId: orderId, sessionId: session.id, tableId: session.table_id });
  return orderView(db, orderId);
}

export function orderView(db, orderId) {
  const o = db.get(`SELECT o.*, t.label AS table_label FROM orders o JOIN dining_tables t ON t.id = o.table_id WHERE o.id = ?`, orderId);
  const items = db.all('SELECT * FROM order_items WHERE order_id = ? ORDER BY rowid', orderId);
  const subtotal = items.filter((i) => !NOT_BILLED.includes(i.state)).reduce((s, i) => s + i.unit_price * i.qty, 0);
  return {
    id: o.id, display_no: o.display_no, table_label: o.table_label, session_id: o.session_id, source: o.source,
    submitted_at: o.submitted_at, status: o.status, request_id: o.request_id,
    items: items.map((i) => ({ id: i.id, name: i.name_snapshot, qty: i.qty, unit_price: i.unit_price, line_total: i.unit_price * i.qty,
      options: JSON.parse(i.options_json), options_text: optionsText(i.options_json), note: i.note, state: i.state, version: i.version })),
    bill: billFor(subtotal, { service_bp: o.service_bp, tax_bp: o.tax_bp, tax_on_service: !!o.tax_on_service }),
  };
}

/** Bill for a whole table session: each order priced with the rates it was accepted under. */
export function sessionBill(db, sessionId) {
  const orders = db.all('SELECT * FROM orders WHERE session_id = ?', sessionId);
  const total = { subtotal: 0, service: 0, tax: 0, total: 0 };
  for (const o of orders) {
    const sub = db.get(`SELECT coalesce(sum(unit_price * qty), 0) AS s FROM order_items WHERE order_id = ? AND state NOT IN ('UNAVAILABLE','CANCELLED','VOIDED')`, o.id).s;
    const b = billFor(sub, { service_bp: o.service_bp, tax_bp: o.tax_bp, tax_on_service: !!o.tax_on_service });
    for (const k of Object.keys(total)) total[k] += b[k];
  }
  const paid = db.get('SELECT coalesce(sum(amount), 0) AS p FROM payments WHERE session_id = ? AND voided_at IS NULL', sessionId).p;
  const due = total.total - paid;
  const payment_status = total.total === 0 ? 'NONE' : paid <= 0 ? 'UNPAID' : due > 0 ? 'PARTIAL' : 'PAID';
  return { ...total, paid, due: Math.max(0, due), change: Math.max(0, -due), payment_status, order_count: orders.length };
}
