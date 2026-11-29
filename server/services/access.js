// Who is calling: staff (PIN login), guests (table session token) and read-only kitchen TVs.
import { HttpError, bad } from '../http.js';
import { uid, now, audit } from '../core.js';
import { newToken, sha256, verifyPin } from '../auth.js';
import { createIncident } from './incidents.js';
import { emit } from '../events.js';

const STAFF_TTL_MS = 12 * 3600_000;
const MAX_FAILED = 5;
const LOCK_MS = 5 * 60_000;
const KIND_FOR_ROLE = { WAITER: 'WAITER_DEVICE', COOK: 'KITCHEN_TABLET', CASHIER: 'MANAGER_CONSOLE', MANAGER: 'MANAGER_CONSOLE', OWNER: 'MANAGER_CONSOLE' };

export function resolveActor(db, req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!token) return null;
  const hash = sha256(token);
  const at = now();
  if (token.startsWith('st_')) {
    const row = db.get(`SELECT a.*, s.restaurant_id, s.role, s.display_name, s.zone_id, s.stations, s.active FROM auth_sessions a JOIN staff s ON s.id = a.staff_id
                        WHERE a.token_hash = ?`, hash);
    if (!row || row.revoked_at || row.expires_at < at || !row.active) throw new HttpError(401, 'AUTH_EXPIRED', 'Sesi masuk berakhir. Silakan masuk lagi.');
    return { type: 'staff', id: row.staff_id, role: row.role, restaurant_id: row.restaurant_id, display_name: row.display_name, zone_id: row.zone_id,
      stations: row.stations ? new Set(row.stations.split(',').filter(Boolean)) : null, device_id: row.device_id };
  }
  if (token.startsWith('gt_')) {
    const row = db.get(`SELECT g.*, s.restaurant_id, s.table_id, s.state, s.closed_at FROM guest_tokens g JOIN table_sessions s ON s.id = g.session_id WHERE g.token_hash = ?`, hash);
    if (!row || row.expires_at < at) throw new HttpError(401, 'SESSION_ENDED', 'Sesi meja sudah berakhir. Pindai QR lagi atau minta bantuan pelayan.');
    return { type: 'guest', session_id: row.session_id, table_id: row.table_id, restaurant_id: row.restaurant_id, session_state: row.state };
  }
  if (token.startsWith('dv_')) {
    const d = db.get('SELECT * FROM devices WHERE token_hash = ? AND active = 1', hash);
    if (!d) throw new HttpError(401, 'DEVICE_REVOKED', 'Perangkat ini tidak lagi terdaftar.');
    return { type: 'device', id: d.id, kind: d.kind, display_group: d.display_group, restaurant_id: d.restaurant_id, read_only: true, device_id: d.id };
  }
  throw new HttpError(401, 'AUTH_INVALID', 'Token tidak dikenal.');
}

/**
 * Check a staff PIN, counting failures. Runs in its own transaction so a failed attempt is kept even when
 * the request that needed the PIN is rejected. Five failures lock the account for 5 minutes and alert managers.
 */
export function checkPin(db, staffId, pin) {
  return db.tx(() => {
    const s = db.get('SELECT * FROM staff WHERE id = ?', staffId);
    if (!s || !s.active) throw new HttpError(401, 'AUTH_INVALID', 'Nama pengguna atau PIN salah.');
    const at = now();
    if (s.locked_until && s.locked_until > at) throw new HttpError(423, 'ACCOUNT_LOCKED', `Akun dikunci sampai ${new Date(s.locked_until).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}.`);
    if (verifyPin(pin, s.pin_hash)) {
      if (s.failed_pins) db.run('UPDATE staff SET failed_pins = 0 WHERE id = ?', s.id);
      return true;
    }
    const failed = s.failed_pins + 1;
    if (failed >= MAX_FAILED) {
      db.run('UPDATE staff SET failed_pins = 0, locked_until = ? WHERE id = ?', at + LOCK_MS, s.id);
      const actor = { type: 'staff', id: s.id, role: s.role, restaurant_id: s.restaurant_id };
      audit(db, actor, 'auth.lockout', 'staff', s.id, { reason: `${MAX_FAILED} PIN salah` });
      createIncident(db, { type: 'system', restaurant_id: s.restaurant_id, role: 'SYSTEM' }, { kind: 'ACCOUNT_LOCKED', severity: 'MEDIUM', subjectKey: s.id,
        title: `Akun ${s.display_name} dikunci 5 menit`, detail: `${MAX_FAILED} kali PIN salah berturut-turut.` });
    } else {
      db.run('UPDATE staff SET failed_pins = ? WHERE id = ?', failed, s.id);
    }
    return false;
  });
}

export function login(db, { username, pin, device_key, device_name }) {
  if (!username || !pin) throw bad('FIELD_REQUIRED', 'Isi nama pengguna dan PIN.');
  const s = db.get('SELECT * FROM staff WHERE username = ? AND active = 1', String(username).trim().toLowerCase());
  if (!s) throw new HttpError(401, 'AUTH_INVALID', 'Nama pengguna atau PIN salah.');
  if (!checkPin(db, s.id, String(pin))) throw new HttpError(401, 'AUTH_INVALID', 'Nama pengguna atau PIN salah.');
  return db.tx(() => {
    const at = now();
    let deviceId = null;
    if (device_key && /^[A-Za-z0-9_-]{16,80}$/.test(device_key)) {
      const kind = KIND_FOR_ROLE[s.role];
      const d = db.get('SELECT * FROM devices WHERE device_key = ?', device_key);
      const name = String(device_name || '').trim().slice(0, 40) || `${kind === 'KITCHEN_TABLET' ? 'Tablet dapur' : kind === 'WAITER_DEVICE' ? 'Perangkat pelayan' : 'Konsol manajer'} · ${s.display_name}`;
      if (d && d.restaurant_id === s.restaurant_id && d.kind !== 'KDS_TV') {
        deviceId = d.id;
        db.run('UPDATE devices SET kind = ?, name = ?, signed_in_staff = ?, last_seen_at = ?, monitored = ?, active = 1 WHERE id = ?',
          kind, name, s.id, at, kind === 'KITCHEN_TABLET' ? 1 : 0, d.id);
      } else if (!d) {
        deviceId = uid();
        db.run(`INSERT INTO devices (id, restaurant_id, device_key, name, kind, monitored, last_seen_at, signed_in_staff, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
          deviceId, s.restaurant_id, device_key, name, kind, kind === 'KITCHEN_TABLET' ? 1 : 0, at, s.id, at);
      }
    }
    const token = newToken('st_');
    db.run('INSERT INTO auth_sessions (token_hash, staff_id, device_id, created_at, expires_at) VALUES (?,?,?,?,?)', sha256(token), s.id, deviceId, at, at + STAFF_TTL_MS);
    const actor = { type: 'staff', id: s.id, role: s.role, restaurant_id: s.restaurant_id, device_id: deviceId };
    audit(db, actor, 'auth.login', 'staff', s.id, {});
    emit(db, s.restaurant_id, 'device', { entityId: deviceId });
    return { token, expires_at: at + STAFF_TTL_MS, staff: { id: s.id, name: s.display_name, role: s.role, zone_id: s.zone_id, stations: s.stations } };
  });
}

export function logout(db, req) {
  const token = (req.headers.authorization || '').slice(7).trim();
  db.run('UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL', now(), sha256(token));
}

/** Device heartbeat. Reconnecting a monitored device closes its open "disconnected" incident. */
export function heartbeat(db, actor) {
  const id = actor.device_id;
  if (!id) return { ok: true, tracked: false };
  return db.tx(() => {
    const d = db.get('SELECT * FROM devices WHERE id = ?', id);
    if (!d || !d.active) return { ok: true, tracked: false };
    const wasAway = !d.last_seen_at || now() - d.last_seen_at > 15_000;
    db.run('UPDATE devices SET last_seen_at = ? WHERE id = ?', now(), id);
    const open = db.get(`SELECT * FROM incidents WHERE kind = 'DEVICE_DISCONNECTED' AND subject_key = ? AND state <> 'RESOLVED'`, id);
    if (open) {
      const sys = { type: 'system', id: null, role: 'SYSTEM', restaurant_id: d.restaurant_id };
      db.run(`UPDATE incidents SET state = 'RESOLVED', decision = 'AUTO_RECOVERED', resolution_note = 'Perangkat tersambung kembali.', resolved_at = ?, version = version + 1 WHERE id = ?`, now(), open.id);
      db.run('INSERT INTO incident_events (incident_id, at, actor_id, action, note) VALUES (?,?,?,?,?)', open.id, now(), null, 'RESOLVE', 'Perangkat tersambung kembali.');
      audit(db, sys, 'incident.auto_resolve', 'incident', open.id, {});
      emit(db, d.restaurant_id, 'incident', { entityId: open.id });
    }
    if (wasAway) emit(db, d.restaurant_id, 'device', { entityId: id });
    return { ok: true, tracked: true };
  });
}
