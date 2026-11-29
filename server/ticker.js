// Background checks every few seconds: overdue items, silent devices, expired sessions, housekeeping.
import { ACTIVE_STATES, lateness } from '../shared/model.js';
import { now, audit } from './core.js';
import { createIncident } from './services/incidents.js';
import { scanGuardian } from './services/guardian.js';
import { emit } from './events.js';

const STAGE_TEXT = { ack: 'belum diterima dapur', ready: 'lewat target siap', pickup: 'belum diambil pelayan', delivery: 'belum diantar' };

export function tick(db) {
  const at = now();
  for (const r of db.all('SELECT * FROM restaurants')) {
    db.tx(() => {
      const sys = { type: 'system', id: null, role: 'SYSTEM', restaurant_id: r.id };
      const t = { ack_target_sec: r.ack_target_sec, pickup_target_sec: r.pickup_target_sec, delivery_target_sec: r.delivery_target_sec };
      const items = db.all(`SELECT i.*, o.submitted_at, o.display_no, o.table_id, tb.label AS table_label, s.ready_target_sec FROM order_items i
                            JOIN orders o ON o.id = i.order_id JOIN stations s ON s.id = i.station_id JOIN dining_tables tb ON tb.id = o.table_id
                            WHERE i.restaurant_id = ? AND i.state IN (${ACTIVE_STATES.map(() => '?').join(',')})`, r.id, ...ACTIVE_STATES);
      for (const i of items) {
        const l = lateness(i, at, t);
        if (!l || l.overSec < r.delay_incident_sec) continue;
        const subject = `${i.id}:${l.stage}`;
        if (db.get('SELECT 1 FROM incidents WHERE kind = ? AND subject_key = ?', 'ITEM_DELAYED', subject)) continue;
        createIncident(db, sys, { kind: 'ITEM_DELAYED', severity: l.overSec > 2 * r.delay_incident_sec ? 'HIGH' : 'MEDIUM', subjectKey: subject,
          title: `${i.name_snapshot} ×${i.qty} ${STAGE_TEXT[l.stage]}`, detail: `Meja ${i.table_label} · ${i.display_no} · lewat target ${Math.floor(l.overSec / 60)} mnt ${l.overSec % 60} dtk`,
          tableId: i.table_id, orderId: i.order_id, itemId: i.id, stationId: i.station_id });
      }
      for (const d of db.all(`SELECT * FROM devices WHERE restaurant_id = ? AND active = 1 AND monitored = 1 AND last_seen_at IS NOT NULL AND last_seen_at < ?`, r.id, at - 60_000)) {
        createIncident(db, sys, { kind: 'DEVICE_DISCONNECTED', severity: 'HIGH', subjectKey: d.id, title: `${d.name} terputus`,
          detail: `Tidak ada sinyal sejak ${new Date(d.last_seen_at).toLocaleTimeString('id-ID', { timeZone: r.timezone })}.`, deviceId: d.id });
      }
      for (const s of db.all(`SELECT ts.*, t.label FROM table_sessions ts JOIN dining_tables t ON t.id = ts.table_id WHERE ts.restaurant_id = ? AND ts.state IN ('ACTIVE','BILL_REQUESTED') AND ts.expires_at < ?`, r.id, at)) {
        db.run(`UPDATE table_sessions SET state = 'EXPIRED', closed_at = ?, version = version + 1 WHERE id = ?`, at, s.id);
        audit(db, sys, 'session.expire', 'table_session', s.id, { sessionId: s.id });
        createIncident(db, sys, { kind: 'SESSION_EXPIRED', severity: 'LOW', subjectKey: s.id, title: `Sesi Meja ${s.label} kedaluwarsa`,
          detail: `Sesi melewati batas ${r.session_max_hours} jam. Pelanggan tidak bisa memesan sampai pelayan memilih Perpanjang sesi (tagihan tetap satu) atau menutup meja.`, tableId: s.table_id });
        emit(db, r.id, 'session', { entityId: s.id, sessionId: s.id, tableId: s.table_id });
      }
      scanGuardian(db, r, at);
    });
  }
  db.run('DELETE FROM idempotency_keys WHERE created_at < ?', at - 24 * 3600_000);
  db.run('DELETE FROM outbox WHERE at < ?', at - 2 * 24 * 3600_000);
  db.run('DELETE FROM auth_sessions WHERE expires_at < ?', at - 24 * 3600_000);
  db.run('DELETE FROM guest_tokens WHERE expires_at < ?', at - 24 * 3600_000);
}
