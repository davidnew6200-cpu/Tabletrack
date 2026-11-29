// Tables, table sessions, guest join, assistance requests and manual payment records.
import { HttpError, bad, conflict, forbidden, notFound, unprocessable } from '../http.js';
import { uid, now, audit, isManager, restaurantOf } from '../core.js';
import { emit } from '../events.js';
import { newToken, sha256, signatureMatches } from '../auth.js';
import { sessionBill } from './orders.js';
import { ACTIVE_STATES } from '../../shared/model.js';

export function getTable(db, actor, id) {
  const t = db.get('SELECT * FROM dining_tables WHERE id = ? AND restaurant_id = ?', id, actor.restaurant_id);
  if (!t) throw notFound('Meja tidak ditemukan.');
  return t;
}
const openSessionOf = (db, tableId) => db.get(`SELECT * FROM table_sessions WHERE table_id = ? AND state IN ('ACTIVE','BILL_REQUESTED')`, tableId);

function setOccupancy(db, actor, t, to, reason = null) {
  db.run('UPDATE dining_tables SET occupancy = ?, occupancy_changed_at = ?, occupancy_changed_by = ?, version = version + 1 WHERE id = ?', to, now(), actor.id, t.id);
  audit(db, actor, 'table.' + to.toLowerCase(), 'dining_table', t.id, { before: { occupancy: t.occupancy }, after: { occupancy: to }, reason });
  emit(db, actor.restaurant_id, 'table', { entityId: t.id, tableId: t.id });
}

/** Seat guests: VACANT or RESERVED → OCCUPIED, and open the table session guests join by QR. */
export function openTable(db, actor, tableId, { guests }) {
  const t = getTable(db, actor, tableId);
  if (!t.active) throw unprocessable('TABLE_INACTIVE', 'Meja ini nonaktif.');
  if (!Number.isInteger(guests) || guests < 1 || guests > 50) throw bad('GUESTS_REQUIRED', 'Isi jumlah tamu (1–50).');
  if (!['VACANT', 'RESERVED'].includes(t.occupancy)) throw conflict('TABLE_NOT_VACANT', `Meja ${t.label} sedang ${t.occupancy === 'OCCUPIED' ? 'terisi' : 'dibersihkan'}.`);
  if (openSessionOf(db, t.id)) throw conflict('SESSION_ALREADY_OPEN', `Meja ${t.label} sudah punya sesi aktif.`);
  const r = restaurantOf(db, actor.restaurant_id);
  const id = uid();
  const at = now();
  db.run(`INSERT INTO table_sessions (id, restaurant_id, table_id, state, guests, opened_at, opened_by, expires_at) VALUES (?,?,?,'ACTIVE',?,?,?,?)`,
    id, actor.restaurant_id, t.id, guests, at, actor.id, at + r.session_max_hours * 3600_000);
  setOccupancy(db, actor, t, 'OCCUPIED');
  audit(db, actor, 'session.open', 'table_session', id, { after: { table: t.label, guests }, sessionId: id });
  emit(db, actor.restaurant_id, 'session', { entityId: id, sessionId: id, tableId: t.id });
  return { session_id: id, table: t.label };
}

/** Close a table. Blocked while items are active/disputed or the bill is unpaid, unless a manager overrides with a reason and PIN. */
export function closeTable(db, actor, tableId, { override_reason }, { pinVerified = false } = {}) {
  const t = getTable(db, actor, tableId);
  const s = openSessionOf(db, t.id) || db.get(`SELECT * FROM table_sessions WHERE table_id = ? AND state = 'EXPIRED' AND id = (
                                               SELECT id FROM table_sessions WHERE table_id = ? ORDER BY opened_at DESC LIMIT 1)`, t.id, t.id);
  if (t.occupancy !== 'OCCUPIED') throw conflict('TABLE_NOT_OCCUPIED', `Meja ${t.label} tidak sedang terisi.`);
  const blocking = [];
  if (s) {
    const active = db.get(`SELECT count(*) AS n FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.session_id = ?
                           AND i.state IN (${[...ACTIVE_STATES, 'DISPUTED'].map(() => '?').join(',')})`, s.id, ...ACTIVE_STATES, 'DISPUTED').n;
    if (active) blocking.push(`${active} item belum selesai`);
    const bill = sessionBill(db, s.id);
    if (bill.payment_status === 'UNPAID' || bill.payment_status === 'PARTIAL') blocking.push(`tagihan belum lunas (sisa Rp ${bill.due.toLocaleString('id-ID')})`);
  }
  if (blocking.length) {
    if (!isManager(actor)) throw conflict('CLOSE_BLOCKED', `Meja ${t.label} belum bisa ditutup: ${blocking.join(', ')}.`, { blocking });
    if (!(override_reason && override_reason.trim().length >= 5)) throw conflict('CLOSE_BLOCKED', `Meja ${t.label}: ${blocking.join(', ')}. Isi alasan untuk menutup paksa.`, { blocking, override_possible: true });
    if (!pinVerified) throw new HttpError(401, 'PIN_INVALID', 'PIN salah.');
  }
  const r = restaurantOf(db, actor.restaurant_id);
  if (s && (s.state === 'ACTIVE' || s.state === 'BILL_REQUESTED')) {
    db.run(`UPDATE table_sessions SET state = 'CLOSED', closed_at = ?, closed_by = ?, version = version + 1 WHERE id = ?`, now(), actor.id, s.id);
    db.run(`UPDATE assistance_requests SET state = 'CANCELLED' WHERE session_id = ? AND state IN ('OPEN','ACKNOWLEDGED')`, s.id);
    db.run('UPDATE guest_tokens SET expires_at = min(expires_at, ?) WHERE session_id = ?', now() + 30 * 60_000, s.id);
    audit(db, actor, 'session.close', 'table_session', s.id, { reason: blocking.length ? override_reason : null, sessionId: s.id, after: { blocking } });
    emit(db, actor.restaurant_id, 'session', { entityId: s.id, sessionId: s.id, tableId: t.id });
  }
  setOccupancy(db, actor, t, r.cleaning_enabled ? 'CLEANING' : 'VACANT', blocking.length ? override_reason : null);
  return { table: t.label, occupancy: r.cleaning_enabled ? 'CLEANING' : 'VACANT', overridden: blocking };
}

/**
 * Extend a table's ordering session (also one that already expired) so the guests keep one session and
 * one bill. Guest phones of that session keep working; an open "session expired" incident is closed.
 */
export function extendSession(db, actor, tableId, { hours }) {
  const t = getTable(db, actor, tableId);
  const h = Number(hours);
  if (!Number.isInteger(h) || h < 1 || h > 6) throw bad('HOURS_INVALID', 'Pilih perpanjangan 1–6 jam.');
  const s = db.get('SELECT * FROM table_sessions WHERE table_id = ? ORDER BY opened_at DESC LIMIT 1', t.id);
  if (!s || !['ACTIVE', 'BILL_REQUESTED', 'EXPIRED'].includes(s.state) || t.occupancy !== 'OCCUPIED') {
    throw conflict('NO_SESSION', `Meja ${t.label} tidak punya sesi yang bisa diperpanjang. Buka meja untuk tamu baru.`);
  }
  const at = now();
  const expires = Math.max(at, s.expires_at) + h * 3600_000;
  db.run(`UPDATE table_sessions SET state = CASE WHEN state = 'EXPIRED' THEN 'ACTIVE' ELSE state END, closed_at = NULL,
          expires_at = ?, version = version + 1 WHERE id = ?`, expires, s.id);
  db.run('UPDATE guest_tokens SET expires_at = ? WHERE session_id = ? AND expires_at < ?', expires, s.id, expires);
  const inc = db.get(`SELECT * FROM incidents WHERE kind = 'SESSION_EXPIRED' AND subject_key = ? AND state <> 'RESOLVED'`, s.id);
  if (inc) {
    const note = `Sesi diperpanjang ${h} jam oleh ${actor.display_name || 'staf'}.`;
    db.run(`UPDATE incidents SET state = 'RESOLVED', decision = 'SESI_DIPERPANJANG', resolution_note = ?, resolved_at = ?, version = version + 1 WHERE id = ?`, note, at, inc.id);
    db.run('INSERT INTO incident_events (incident_id, at, actor_id, action, note) VALUES (?,?,?,?,?)', inc.id, at, actor.id, 'RESOLVE', note);
    emit(db, actor.restaurant_id, 'incident', { entityId: inc.id, tableId: t.id });
  }
  audit(db, actor, 'session.extend', 'table_session', s.id, { before: { state: s.state, expires_at: s.expires_at }, after: { state: s.state === 'EXPIRED' ? 'ACTIVE' : s.state, expires_at: expires, hours: h }, sessionId: s.id });
  emit(db, actor.restaurant_id, 'session', { entityId: s.id, sessionId: s.id, tableId: t.id });
  return { session_id: s.id, table: t.label, expires_at: expires, reactivated: s.state === 'EXPIRED' };
}

export function tableCleaned(db, actor, tableId) {
  const t = getTable(db, actor, tableId);
  if (t.occupancy !== 'CLEANING') throw conflict('TABLE_NOT_CLEANING', `Meja ${t.label} tidak sedang dibersihkan.`);
  setOccupancy(db, actor, t, 'VACANT');
  return { table: t.label, occupancy: 'VACANT' };
}

/** Guest scans the table QR. The table comes from the signed link only; there is no table choice. */
export function guestJoin(db, { table_id, sig, v }) {
  const t = db.get('SELECT * FROM dining_tables WHERE id = ?', String(table_id || ''));
  if (!t || !t.active) throw bad('QR_INVALID', 'Kode QR tidak dikenali. Minta bantuan pelayan.');
  const r = db.get('SELECT * FROM restaurants WHERE id = ?', t.restaurant_id);
  if (Number(v) !== t.qr_version || !signatureMatches(r.qr_secret, t.id, t.qr_version, sig)) {
    throw bad('QR_INVALID', 'Kode QR tidak dikenali atau sudah diganti. Minta bantuan pelayan.');
  }
  const s = openSessionOf(db, t.id);
  if (!s) {
    const last = db.get('SELECT state FROM table_sessions WHERE table_id = ? ORDER BY opened_at DESC LIMIT 1', t.id);
    if (last?.state === 'EXPIRED' && t.occupancy === 'OCCUPIED') {
      throw conflict('SESSION_EXPIRED', `Waktu sesi Meja ${t.label} sudah habis. Minta pelayan memperpanjang sesi; pesanan dan tagihan Anda tetap tersimpan.`, { table_label: t.label });
    }
    throw conflict('SESSION_NOT_OPEN', `Meja ${t.label} belum dibuka. Minta pelayan membuka meja untuk Anda.`, { table_label: t.label });
  }
  const token = newToken('gt_');
  db.run('INSERT INTO guest_tokens (token_hash, session_id, created_at, expires_at) VALUES (?,?,?,?)', sha256(token), s.id, now(), s.expires_at);
  return { token, session_id: s.id, table_label: t.label, restaurant: r.name };
}

const REQUEST_KINDS = ['CALL_WAITER', 'CUTLERY', 'BILL', 'OTHER'];
export function createRequest(db, actor, { kind, note }) {
  if (!REQUEST_KINDS.includes(kind)) throw bad('KIND_REQUIRED', 'Pilih jenis bantuan.');
  if (kind === 'OTHER' && !(note && note.trim())) throw bad('NOTE_REQUIRED', 'Tulis permintaan Anda.');
  const s = db.get('SELECT * FROM table_sessions WHERE id = ?', actor.session_id);
  if (!s || !['ACTIVE', 'BILL_REQUESTED'].includes(s.state)) throw conflict('SESSION_CLOSED', 'Sesi meja sudah ditutup.');
  const open = db.get(`SELECT * FROM assistance_requests WHERE session_id = ? AND kind = ? AND state IN ('OPEN','ACKNOWLEDGED')`, s.id, kind);
  if (open) return { id: open.id, state: open.state, already_open: true, created_at: open.created_at };
  const id = uid();
  db.run(`INSERT INTO assistance_requests (id, restaurant_id, session_id, table_id, kind, note, state, created_at) VALUES (?,?,?,?,?,?,'OPEN',?)`,
    id, actor.restaurant_id, s.id, s.table_id, kind, note ? String(note).trim().slice(0, 100) : null, now());
  audit(db, actor, 'request.create', 'assistance_request', id, { after: { kind } });
  emit(db, actor.restaurant_id, 'request', { entityId: id, sessionId: s.id, tableId: s.table_id });
  return { id, state: 'OPEN', created_at: now() };
}

export function updateRequest(db, actor, id, action) {
  const q = db.get('SELECT * FROM assistance_requests WHERE id = ? AND restaurant_id = ?', id, actor.restaurant_id);
  if (!q) throw notFound('Permintaan tidak ditemukan.');
  const at = now();
  if (action === 'ack') {
    if (q.state !== 'OPEN') return { id, state: q.state };
    db.run(`UPDATE assistance_requests SET state = 'ACKNOWLEDGED', acknowledged_at = ?, acknowledged_by = ? WHERE id = ?`, at, actor.id, id);
  } else if (action === 'done') {
    if (!['OPEN', 'ACKNOWLEDGED'].includes(q.state)) return { id, state: q.state };
    db.run(`UPDATE assistance_requests SET state = 'DONE', done_at = ?, done_by = ? WHERE id = ?`, at, actor.id, id);
  } else throw bad('UNKNOWN_ACTION', 'Aksi tidak dikenal.');
  audit(db, actor, 'request.' + action, 'assistance_request', id, {});
  emit(db, actor.restaurant_id, 'request', { entityId: id, sessionId: q.session_id, tableId: q.table_id });
  return { id, state: action === 'ack' ? 'ACKNOWLEDGED' : 'DONE' };
}

const METHODS = ['CASH', 'CARD_EDC', 'QRIS_EXTERNAL', 'TRANSFER', 'OTHER'];
/** Record a payment that happened outside TableTrack (cash, EDC, external QRIS, transfer). Nothing is charged here. */
export function recordPayment(db, actor, sessionId, { amount, method, reference }) {
  const s = db.get('SELECT * FROM table_sessions WHERE id = ? AND restaurant_id = ?', sessionId, actor.restaurant_id);
  if (!s) throw notFound('Sesi tidak ditemukan.');
  if (!Number.isInteger(amount) || amount <= 0) throw bad('AMOUNT_REQUIRED', 'Jumlah pembayaran harus lebih dari 0.');
  if (!METHODS.includes(method)) throw bad('METHOD_REQUIRED', 'Pilih metode pembayaran.');
  if (method !== 'CASH' && !(reference && reference.trim().length >= 3)) throw bad('REFERENCE_REQUIRED', 'Isi nomor referensi dari mesin EDC / aplikasi pembayaran.');
  const id = uid();
  db.run(`INSERT INTO payments (id, restaurant_id, session_id, amount, method, reference, recorded_by, recorded_at) VALUES (?,?,?,?,?,?,?,?)`,
    id, actor.restaurant_id, s.id, amount, method, reference?.trim() || null, actor.id, now());
  audit(db, actor, 'payment.record', 'payment', id, { after: { amount, method, reference }, sessionId: s.id });
  emit(db, actor.restaurant_id, 'session', { entityId: s.id, sessionId: s.id, tableId: s.table_id });
  return { id, bill: sessionBill(db, s.id) };
}

export function voidPayment(db, actor, paymentId, { reason }) {
  const p = db.get('SELECT * FROM payments WHERE id = ? AND restaurant_id = ?', paymentId, actor.restaurant_id);
  if (!p) throw notFound('Pembayaran tidak ditemukan.');
  if (p.voided_at) return { id: p.id, voided: true };
  if (!(reason && reason.trim().length >= 5)) throw bad('REASON_REQUIRED', 'Alasan minimal 5 karakter.');
  db.run('UPDATE payments SET voided_at = ?, voided_by = ?, void_reason = ? WHERE id = ?', now(), actor.id, reason.trim(), p.id);
  audit(db, actor, 'payment.void', 'payment', p.id, { reason, sessionId: p.session_id });
  const s = db.get('SELECT table_id FROM table_sessions WHERE id = ?', p.session_id);
  emit(db, actor.restaurant_id, 'session', { entityId: p.session_id, sessionId: p.session_id, tableId: s.table_id });
  return { id: p.id, voided: true, bill: sessionBill(db, p.session_id) };
}

export function assertWaiterCanSeeSession(db, actor, sessionId) {
  const s = db.get('SELECT * FROM table_sessions WHERE id = ? AND restaurant_id = ?', sessionId, actor.restaurant_id);
  if (!s) throw notFound('Sesi tidak ditemukan.');
  if (actor.type !== 'staff') throw forbidden();
  return s;
}
