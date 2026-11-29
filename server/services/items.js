// Item state changes. Every change: version check, transition table, role and station scope,
// item history row, audit row, outbox event and order-status recompute, all in the caller's transaction.
import { transitionRule } from '../../shared/model.js';
import { HttpError, bad, conflict, forbidden, notFound, unprocessable } from '../http.js';
import { uid, now, audit, roleOf, recomputeOrder, isManager } from '../core.js';
import { emit } from '../events.js';
import { signatureMatches } from '../auth.js';
import { createIncident } from './incidents.js';
import { settleItemTasks } from './guardian.js';

export function getItem(db, actor, itemId) {
  const it = db.get(`SELECT i.*, o.session_id, o.table_id, o.display_no, s.code AS station_code, t.label AS table_label
                     FROM order_items i JOIN orders o ON o.id = i.order_id JOIN stations s ON s.id = i.station_id
                     JOIN dining_tables t ON t.id = o.table_id WHERE i.id = ? AND i.restaurant_id = ?`, itemId, actor.restaurant_id);
  if (!it) throw notFound('Item pesanan tidak ditemukan.');
  if (actor.type === 'guest' && it.session_id !== actor.session_id) throw notFound('Item pesanan tidak ditemukan.');
  return it;
}

function checkStation(actor, it) {
  if (actor.type === 'staff' && actor.role === 'COOK' && actor.stations && !actor.stations.has(it.station_code)) {
    throw forbidden(`Anda tidak terdaftar di stasiun ${it.station_code}.`);
  }
}

const staffName = (db, id) => db.get('SELECT display_name FROM staff WHERE id = ?', id)?.display_name || 'staf lain';

/** Apply one transition. Throws HttpError on version conflict, illegal transition or missing reason. */
export function transition(db, actor, it, to, { version, reason = null, requestId = null, extra = {} } = {}) {
  if (version !== undefined && version !== null && it.version !== version) {
    throw conflict('VERSION_CONFLICT', `Status item sudah berubah menjadi ${it.state}. Tampilan diperbarui.`, { current_state: it.state, current_version: it.version });
  }
  const role = roleOf(actor);
  const rule = transitionRule(it.state, to, role);
  if (!rule) {
    if (it.state === 'PICKED_UP' && to === 'PICKED_UP') {
      throw conflict('ALREADY_PICKED_UP', `Sudah diambil oleh ${staffName(db, it.picked_up_by)}.`, { picked_up_by: staffName(db, it.picked_up_by), picked_up_at: it.picked_up_at });
    }
    throw unprocessable('ILLEGAL_TRANSITION', `Status ${it.state} tidak bisa diubah menjadi ${to}.`, { current_state: it.state });
  }
  if (rule.reason && !(reason && String(reason).trim().length >= 3)) throw unprocessable('REASON_REQUIRED', 'Alasan wajib diisi.');
  if (role === 'COOK') checkStation(actor, it);
  const at = now();
  const by = actor.type === 'staff' ? actor.id : null;
  const set = { state: to };
  if (to === 'ACKNOWLEDGED') Object.assign(set, { acknowledged_at: at, acknowledged_by: by });
  if (to === 'PREPARING' && it.state === 'SUBMITTED') Object.assign(set, { acknowledged_at: at, acknowledged_by: by, started_at: at, started_by: by });
  if (to === 'PREPARING' && it.state === 'ACKNOWLEDGED') Object.assign(set, { started_at: at, started_by: by });
  if (to === 'PREPARING' && it.state === 'READY') Object.assign(set, { ready_at: null, ready_by: null });
  if (to === 'READY' && it.state === 'PREPARING') Object.assign(set, { ready_at: at, ready_by: by });
  if (to === 'READY' && it.state === 'PICKED_UP') Object.assign(set, { picked_up_at: null, picked_up_by: null });
  if (to === 'PICKED_UP') Object.assign(set, { picked_up_at: at, picked_up_by: by });
  if (to === 'DELIVERED' && it.state === 'PICKED_UP') Object.assign(set, { delivered_at: at, delivery_id: extra.deliveryId });
  if (to === 'DISPUTED') Object.assign(set, { disputed_at: at });
  if (['UNAVAILABLE', 'CANCELLED', 'VOIDED'].includes(to)) Object.assign(set, { closed_reason: reason });
  Object.assign(set, extra.fields || {});
  const cols = Object.keys(set);
  const r = db.run(`UPDATE order_items SET ${cols.map((c) => c + ' = ?').join(', ')}, version = version + 1 WHERE id = ? AND version = ?`,
    ...cols.map((c) => set[c]), it.id, it.version);
  if (r.changes !== 1) throw conflict('VERSION_CONFLICT', 'Item baru saja diubah di perangkat lain.');
  db.run('INSERT INTO item_events (item_id, at, from_state, to_state, actor_id, actor_role, reason, device_id) VALUES (?,?,?,?,?,?,?,?)',
    it.id, at, it.state, to, by, role === 'DEVICE' ? 'SYSTEM' : role, reason, actor.device_id || null);
  audit(db, actor, 'item.' + to.toLowerCase(), 'order_item', it.id, { before: { state: it.state }, after: { state: to }, reason, requestId, sessionId: it.session_id });
  recomputeOrder(db, it.order_id);
  settleItemTasks(db, actor, it.id);
  emit(db, actor.restaurant_id, 'item', { entityId: it.id, sessionId: it.session_id, tableId: it.table_id });
  return { ...it, ...set, version: it.version + 1 };
}

/** Split `qty` units off a line into a new line that copies its history. Returns the new line. */
function splitLine(db, it, qty) {
  if (!(Number.isInteger(qty) && qty > 0 && qty < it.qty)) throw bad('INVALID_QTY', 'Jumlah untuk dipisah tidak valid.');
  const id = uid();
  db.run(`INSERT INTO order_items (id, order_id, restaurant_id, menu_item_id, station_id, name_snapshot, base_price, unit_price, options_json, qty, note,
            state, acknowledged_at, acknowledged_by, started_at, started_by, ready_at, ready_by, picked_up_at, picked_up_by, delivered_at, delivery_id, split_from_item_id)
          SELECT ?, order_id, restaurant_id, menu_item_id, station_id, name_snapshot, base_price, unit_price, options_json, ?, note,
            state, acknowledged_at, acknowledged_by, started_at, started_by, ready_at, ready_by, picked_up_at, picked_up_by, delivered_at, delivery_id, id
          FROM order_items WHERE id = ?`, id, qty, it.id);
  db.run('UPDATE order_items SET qty = qty - ?, version = version + 1 WHERE id = ?', qty, it.id);
  db.run('INSERT INTO item_events (item_id, at, from_state, to_state, actor_id, actor_role, reason) VALUES (?,?,?,?,?,?,?)',
    id, now(), it.state, it.state, null, 'SYSTEM', `Dipisah ${qty} dari baris ${it.id}`);
  return db.get(`SELECT i.*, o.session_id, o.table_id, o.display_no, s.code AS station_code, t.label AS table_label FROM order_items i
                 JOIN orders o ON o.id = i.order_id JOIN stations s ON s.id = i.station_id JOIN dining_tables t ON t.id = o.table_id WHERE i.id = ?`, id);
}

const KITCHEN_ACTIONS = {
  accept: { to: 'ACKNOWLEDGED' },
  accept_start: { to: 'PREPARING', from: 'SUBMITTED' },
  start: { to: 'PREPARING', from: 'ACKNOWLEDGED' },
  ready: { to: 'READY' },
  undo_ready: { to: 'PREPARING', from: 'READY' },
};

/** Kitchen ticket actions. Each item succeeds or fails on its own; results are returned per item. */
export function kitchenAct(db, actor, { action, items, reason }, requestId) {
  const a = KITCHEN_ACTIONS[action];
  if (!a) throw bad('UNKNOWN_ACTION', 'Aksi dapur tidak dikenal.');
  if (!Array.isArray(items) || !items.length || items.length > 30) throw bad('ITEMS_REQUIRED', 'Pilih item.');
  return items.map(({ id, version }) => {
    try {
      return db.tx(() => {
        const it = getItem(db, actor, id);
        if (a.from && it.state !== a.from) {
          if (it.version !== version) throw conflict('VERSION_CONFLICT', `Status item sudah berubah menjadi ${it.state}.`, { current_state: it.state });
          throw unprocessable('ILLEGAL_TRANSITION', `Status ${it.state} tidak bisa diubah dengan aksi ini.`, { current_state: it.state });
        }
        const out = transition(db, actor, it, a.to, { version, reason, requestId });
        return { id, ok: true, state: out.state, version: out.version };
      });
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      return { id, ok: false, error: { code: e.code, message: e.message, ...e.extra } };
    }
  });
}

/** Waiter pickup at the pass. One result per item; a second waiter gets ALREADY_PICKED_UP. */
export function pickup(db, actor, items, requestId) {
  if (!Array.isArray(items) || !items.length || items.length > 30) throw bad('ITEMS_REQUIRED', 'Pilih item yang diambil.');
  return items.map(({ id, version }) => {
    try {
      return db.tx(() => {
        const it = getItem(db, actor, id);
        if (it.state === 'PICKED_UP') {
          throw conflict('ALREADY_PICKED_UP', `Sudah diambil oleh ${staffName(db, it.picked_up_by)}.`, { picked_up_by: staffName(db, it.picked_up_by), picked_up_at: it.picked_up_at });
        }
        const out = transition(db, actor, it, 'PICKED_UP', { version, requestId });
        return { id, ok: true, state: out.state, version: out.version };
      });
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      return { id, ok: false, error: { code: e.code, message: e.message, ...e.extra } };
    }
  });
}

export function returnToPass(db, actor, { item_id, version, reason }, requestId) {
  const it = getItem(db, actor, item_id);
  if (it.state === 'PICKED_UP' && it.picked_up_by !== actor.id && !isManager(actor)) throw forbidden('Hanya pelayan yang mengambil item ini yang bisa mengembalikannya.');
  return transition(db, actor, it, 'READY', { version, reason, requestId });
}

/**
 * Delivery verification. All-or-nothing: every item must be PICKED_UP by this waiter and belong to
 * the same table, and the table code must match (or a manual reason with a verified PIN is given).
 * `pinVerified` is decided by the caller before the transaction, so failed PIN attempts are kept.
 */
export function deliver(db, actor, { item_ids, table_code, table_qr, manual }, { requestId, pinVerified }) {
  if (!Array.isArray(item_ids) || !item_ids.length || item_ids.length > 30) throw bad('ITEMS_REQUIRED', 'Pilih item yang diantar.');
  const items = item_ids.map((id) => getItem(db, actor, id));
  const notMine = items.filter((i) => i.state !== 'PICKED_UP' || (i.picked_up_by !== actor.id && !isManager(actor)));
  if (notMine.length) {
    throw conflict('DELIVERY_REJECTED', 'Hanya item yang sudah Anda ambil di pass yang bisa diantar.', {
      items: notMine.map((i) => ({ id: i.id, name: i.name_snapshot, state: i.state })) });
  }
  const tableIds = new Set(items.map((i) => i.table_id));
  if (tableIds.size !== 1) throw bad('MIXED_TABLES', 'Verifikasi satu meja dalam satu kali antar.');
  const tableId = items[0].table_id;
  const table = db.get('SELECT * FROM dining_tables WHERE id = ?', tableId);
  let method; let codeSource = null;
  if (table_qr && !manual) {
    // Scanned table QR: the same signed link guests use. Only a genuine, current link for THIS table counts,
    // so a QR cannot be forged or reused to confirm another table's food.
    let q;
    try { q = new URL(String(table_qr), 'http://local').searchParams; } catch { q = new URLSearchParams(); }
    const scanned = q.get('t') ? db.get('SELECT * FROM dining_tables WHERE id = ? AND restaurant_id = ?', q.get('t'), actor.restaurant_id) : null;
    const secret = db.get('SELECT qr_secret FROM restaurants WHERE id = ?', actor.restaurant_id).qr_secret;
    if (!scanned || Number(q.get('v')) !== scanned.qr_version || !signatureMatches(secret, scanned.id, scanned.qr_version, q.get('k'))) {
      throw unprocessable('QR_INVALID', 'QR ini bukan QR meja yang berlaku. Ketik kode meja.');
    }
    if (scanned.id !== table.id) {
      throw unprocessable('TABLE_MISMATCH', `QR ini milik Meja ${scanned.label}, bukan Meja ${table.label}.`, { expected_table: table.label, scanned_table: scanned.label, via: 'QR' });
    }
    method = 'CODE'; codeSource = 'QR';
  } else if (manual) {
    if (!['QR_DAMAGED', 'CAMERA_FAILED', 'OTHER'].includes(manual.reason)) throw bad('REASON_REQUIRED', 'Pilih alasan verifikasi manual.');
    if (manual.reason === 'OTHER' && !(manual.note && manual.note.trim().length >= 5)) throw bad('NOTE_REQUIRED', 'Tulis catatan untuk alasan "Lainnya".');
    if (!pinVerified) throw new HttpError(401, 'PIN_INVALID', 'PIN salah.');
    method = 'MANUAL';
  } else {
    const code = String(table_code || '').trim().toUpperCase();
    if (!code) throw bad('CODE_REQUIRED', 'Pindai QR atau ketik kode meja.');
    if (code !== table.verify_code) {
      const other = db.get('SELECT label FROM dining_tables WHERE restaurant_id = ? AND verify_code = ?', actor.restaurant_id, code);
      throw unprocessable('TABLE_MISMATCH', other ? `Kode ini milik Meja ${other.label}, bukan Meja ${table.label}.` : `Kode tidak cocok dengan Meja ${table.label}.`,
        { expected_table: table.label, scanned_table: other?.label || null });
    }
    method = 'CODE'; codeSource = 'TYPED';
  }
  const deliveryId = uid();
  db.run(`INSERT INTO deliveries (id, restaurant_id, session_id, table_id, staff_id, device_id, method, manual_reason, manual_note, created_at, request_id, code_source)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, deliveryId, actor.restaurant_id, items[0].session_id, tableId, actor.id, actor.device_id || null, method,
  manual?.reason || null, manual?.note || null, now(), requestId, codeSource);
  const out = items.map((it) => transition(db, actor, it, 'DELIVERED', { requestId, extra: { deliveryId } }));
  audit(db, actor, method === 'MANUAL' ? 'delivery.manual' : codeSource === 'QR' ? 'delivery.qr' : 'delivery.code', 'delivery', deliveryId,
    { after: { table: table.label, items: out.map((i) => i.id) }, reason: manual?.reason || null, requestId, sessionId: items[0].session_id });
  return { delivery_id: deliveryId, method, code_source: codeSource, table_label: table.label, items: out.map((i) => ({ id: i.id, state: i.state, version: i.version })) };
}

const UNAVAILABLE_REASONS = { OUT_OF_STOCK: 'Stok habis', DAMAGED_INGREDIENT: 'Bahan tidak layak', EQUIPMENT: 'Alat bermasalah', INCORRECT_INSTRUCTION: 'Instruksi tidak bisa dibuat', OTHER: 'Lainnya' };

/** Kitchen reports an item unavailable for this ticket or for the whole menu. Creates a real incident. */
export function reportUnavailable(db, actor, { item_id, version, scope, reason_code, note, possible_qty = 0 }, requestId) {
  if (!UNAVAILABLE_REASONS[reason_code]) throw bad('REASON_REQUIRED', 'Pilih alasan.');
  if (!['ITEM', 'MENU'].includes(scope)) throw bad('SCOPE_REQUIRED', 'Pilih cakupan.');
  const reason = UNAVAILABLE_REASONS[reason_code] + (note ? ': ' + String(note).slice(0, 100) : '');
  let it = getItem(db, actor, item_id);
  checkStation(actor, it);
  if (it.version !== version) throw conflict('VERSION_CONFLICT', `Status item sudah berubah menjadi ${it.state}.`, { current_state: it.state });
  if (!['SUBMITTED', 'ACKNOWLEDGED', 'PREPARING'].includes(it.state)) throw unprocessable('ILLEGAL_TRANSITION', 'Item yang sudah siap tidak bisa ditandai tidak tersedia.');
  const affected = [];
  if (possible_qty > 0) {
    const part = splitLine(db, it, it.qty - possible_qty);
    affected.push(transition(db, actor, part, 'UNAVAILABLE', { reason, requestId }));
    it = getItem(db, actor, it.id);
  } else {
    affected.push(transition(db, actor, it, 'UNAVAILABLE', { reason, requestId }));
  }
  if (scope === 'MENU') {
    db.run('UPDATE menu_items SET available = 0, unavailable_since = ?, unavailable_by = ?, updated_at = ? WHERE id = ?', now(), actor.id, now(), it.menu_item_id);
    audit(db, actor, 'menu.unavailable', 'menu_item', it.menu_item_id, { reason, requestId });
    emit(db, actor.restaurant_id, 'menu', { entityId: it.menu_item_id });
    const others = db.all(`SELECT i.id FROM order_items i WHERE i.menu_item_id = ? AND i.restaurant_id = ? AND i.state IN ('SUBMITTED','ACKNOWLEDGED') AND i.id <> ?`,
      it.menu_item_id, actor.restaurant_id, it.id);
    for (const o of others) affected.push(transition(db, actor, getItem(db, actor, o.id), 'UNAVAILABLE', { reason, requestId }));
  }
  const tables = [...new Set(affected.map((a) => a.table_label))].map((l) => 'Meja ' + l).join(', ');
  const incident = createIncident(db, actor, {
    kind: 'ITEM_UNAVAILABLE', severity: 'MEDIUM', subjectKey: uid(),
    title: `${it.name_snapshot} tidak tersedia`, detail: `${reason}. Terdampak: ${tables} (${affected.length} baris). Pelayan perlu menawarkan pengganti atau membatalkan.`,
    tableId: it.table_id, orderId: it.order_id, itemId: affected[0].id, stationId: it.station_id,
  });
  return { affected: affected.map((a) => ({ id: a.id, table: a.table_label, state: a.state })), menu_disabled: scope === 'MENU', incident_no: incident.display_no };
}

/** Guest reports a delivered item missing (optionally part of the quantity). */
export function reportMissing(db, actor, { item_id, qty, note }, requestId) {
  let it = getItem(db, actor, item_id);
  if (it.state !== 'DELIVERED') throw unprocessable('NOT_DELIVERED', 'Hanya item yang tercatat sudah diantar yang bisa dilaporkan.');
  const n = qty ?? it.qty;
  if (!Number.isInteger(n) || n < 1 || n > it.qty) throw bad('INVALID_QTY', `Jumlah 1–${it.qty}.`);
  if (n < it.qty) it = splitLine(db, it, n);
  const out = transition(db, actor, it, 'DISPUTED', { reason: note ? String(note).slice(0, 100) : 'Dilaporkan belum diterima', requestId });
  const incident = createIncident(db, actor, {
    kind: 'ITEM_REPORTED_MISSING', severity: 'MEDIUM', subjectKey: out.id,
    title: `Item dilaporkan belum diterima: ${it.name_snapshot} ×${n}`, detail: `Meja ${it.table_label} · ${it.display_no}${note ? ' · ' + String(note).slice(0, 100) : ''}`,
    tableId: it.table_id, orderId: it.order_id, itemId: out.id, stationId: it.station_id,
  });
  return { item_id: out.id, state: out.state, incident_no: incident.display_no };
}

export function cancelItem(db, actor, { item_id, version, reason }, requestId) {
  const it = getItem(db, actor, item_id);
  if (actor.type === 'staff' && !(reason && reason.trim().length >= 3)) throw unprocessable('REASON_REQUIRED', 'Alasan pembatalan wajib diisi.');
  if (it.state !== 'SUBMITTED') throw unprocessable('ILLEGAL_TRANSITION', 'Item yang sudah diterima dapur tidak bisa dibatalkan di sini. Minta manajer.');
  return transition(db, actor, it, 'CANCELLED', { version, reason: reason || 'Dibatalkan pelanggan sebelum diterima dapur', requestId });
}

/** Manager void (PIN verified by caller). */
export function voidItem(db, actor, { item_id, version, reason }, requestId) {
  const it = getItem(db, actor, item_id);
  return transition(db, actor, it, 'VOIDED', { version, reason, requestId });
}

export function resolveDispute(db, actor, { item_id, decision, note }, requestId) {
  const it = getItem(db, actor, item_id);
  if (it.state !== 'DISPUTED') throw unprocessable('NOT_DISPUTED', 'Item ini tidak sedang dilaporkan.');
  if (!['DELIVERED', 'VOIDED'].includes(decision)) throw bad('DECISION_REQUIRED', 'Pilih keputusan.');
  return transition(db, actor, it, decision, { reason: note, requestId });
}

export function followupDone(db, actor, { item_id }, requestId) {
  const it = getItem(db, actor, item_id);
  if (it.state !== 'UNAVAILABLE') throw unprocessable('NOT_UNAVAILABLE', 'Item ini tidak berstatus tidak tersedia.');
  if (it.followup_done_at) return { id: it.id, followup_done_at: it.followup_done_at };
  db.run('UPDATE order_items SET followup_done_at = ?, followup_done_by = ?, version = version + 1 WHERE id = ?', now(), actor.id, it.id);
  audit(db, actor, 'item.followup_done', 'order_item', it.id, { requestId, sessionId: it.session_id });
  emit(db, actor.restaurant_id, 'item', { entityId: it.id, sessionId: it.session_id, tableId: it.table_id });
  return { id: it.id, followup_done_at: now() };
}
