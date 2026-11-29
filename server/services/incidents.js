// Incidents: anything that needs an owner. Workflow NEW → ACKNOWLEDGED → ASSIGNED → ESCALATED → RESOLVED.
import { INCIDENT_FLOW } from '../../shared/model.js';
import { bad, conflict, forbidden, notFound, unprocessable } from '../http.js';
import { uid, now, audit, nextIncidentNo, isManager } from '../core.js';
import { emit } from '../events.js';

/** Create an incident. If one is already open for the same kind and subject, return that one instead. */
export function createIncident(db, actor, { kind, severity, subjectKey, title, detail = null, tableId = null, orderId = null, itemId = null, deviceId = null, stationId = null }) {
  const open = db.get(`SELECT * FROM incidents WHERE kind = ? AND subject_key = ? AND state <> 'RESOLVED'`, kind, subjectKey);
  if (open) return open;
  const id = uid();
  const no = nextIncidentNo(db, actor.restaurant_id);
  const at = now();
  db.run(`INSERT INTO incidents (id, restaurant_id, display_no, kind, severity, state, subject_key, title, detail, table_id, order_id, item_id, device_id, station_id, opened_at, opened_by)
          VALUES (?,?,?,?,?,'NEW',?,?,?,?,?,?,?,?,?,?)`, id, actor.restaurant_id, no, kind, severity, subjectKey, title, detail,
  tableId, orderId, itemId, deviceId, stationId, at, actor.type === 'staff' ? actor.id : null);
  db.run('INSERT INTO incident_events (incident_id, at, actor_id, action, note) VALUES (?,?,?,?,?)', id, at, actor.type === 'staff' ? actor.id : null, 'OPEN', title);
  audit(db, actor, 'incident.open', 'incident', id, { after: { kind, severity, title } });
  emit(db, actor.restaurant_id, 'incident', { entityId: id, tableId });
  return db.get('SELECT * FROM incidents WHERE id = ?', id);
}

const ACTION_TARGET = { acknowledge: 'ACKNOWLEDGED', assign: 'ASSIGNED', escalate: 'ESCALATED', resolve: 'RESOLVED', reopen: 'ACKNOWLEDGED' };
const MANAGER_ONLY = new Set(['assign', 'resolve', 'reopen']);

export function actOnIncident(db, actor, id, { action, version, owner_id, decision, note }) {
  const inc = db.get('SELECT * FROM incidents WHERE id = ? AND restaurant_id = ?', id, actor.restaurant_id);
  if (!inc) throw notFound('Insiden tidak ditemukan.');
  if (version !== undefined && version !== inc.version) throw conflict('VERSION_CONFLICT', 'Insiden sudah diubah orang lain. Tampilan diperbarui.', { current_state: inc.state });
  if (action !== 'note' && MANAGER_ONLY.has(action) && !isManager(actor)) throw forbidden('Hanya manajer yang bisa melakukan ini.');
  const at = now();
  if (action === 'note') {
    if (!(note && note.trim().length >= 3)) throw bad('NOTE_REQUIRED', 'Catatan kosong.');
    db.run('INSERT INTO incident_events (incident_id, at, actor_id, action, note) VALUES (?,?,?,?,?)', id, at, actor.id, 'NOTE', note.trim());
    db.run('UPDATE incidents SET version = version + 1 WHERE id = ?', id);
    emit(db, actor.restaurant_id, 'incident', { entityId: id });
    return db.get('SELECT * FROM incidents WHERE id = ?', id);
  }
  const to = ACTION_TARGET[action];
  if (!to) throw bad('UNKNOWN_ACTION', 'Aksi tidak dikenal.');
  if (!INCIDENT_FLOW[inc.state].includes(to)) throw unprocessable('ILLEGAL_TRANSITION', `Insiden ${inc.state} tidak bisa diubah dengan aksi ini.`);
  let owner = inc.owner_id;
  if (action === 'acknowledge' && !owner) owner = actor.id;
  if (action === 'assign') {
    const target = db.get('SELECT id, display_name FROM staff WHERE id = ? AND restaurant_id = ? AND active = 1', owner_id, actor.restaurant_id);
    if (!target) throw bad('OWNER_REQUIRED', 'Pilih staf penanggung jawab.');
    owner = target.id;
  }
  if (action === 'escalate') {
    if (owner_id) {
      const target = db.get(`SELECT id FROM staff WHERE id = ? AND restaurant_id = ? AND active = 1 AND role IN ('MANAGER','OWNER')`, owner_id, actor.restaurant_id);
      if (!target) throw bad('OWNER_REQUIRED', 'Eskalasi harus ke manajer.');
      owner = target.id;
    } else if (!isManager(actor)) {
      const mgr = db.get(`SELECT id FROM staff WHERE restaurant_id = ? AND active = 1 AND role = 'MANAGER' ORDER BY display_name LIMIT 1`, actor.restaurant_id);
      owner = mgr?.id || owner || actor.id;
    } else owner = owner || actor.id;
  }
  if (action === 'resolve') {
    if (!decision) throw bad('DECISION_REQUIRED', 'Pilih keputusan.');
    if (!(note && note.trim().length >= 5)) throw bad('NOTE_REQUIRED', 'Catatan penyelesaian minimal 5 karakter.');
  }
  db.run(`UPDATE incidents SET state = ?, owner_id = ?, decision = CASE WHEN ? = 'RESOLVED' THEN ? ELSE decision END,
          resolution_note = CASE WHEN ? = 'RESOLVED' THEN ? ELSE resolution_note END,
          resolved_at = CASE WHEN ? = 'RESOLVED' THEN ? ELSE NULL END, version = version + 1 WHERE id = ?`,
  to, owner || null, to, decision || null, to, note?.trim() || null, to, at, id);
  db.run('INSERT INTO incident_events (incident_id, at, actor_id, action, note) VALUES (?,?,?,?,?)', id, at, actor.id, action.toUpperCase(), note?.trim() || decision || null);
  audit(db, actor, 'incident.' + action, 'incident', id, { before: { state: inc.state }, after: { state: to, owner }, reason: note || null });
  emit(db, actor.restaurant_id, 'incident', { entityId: id, tableId: inc.table_id });
  return db.get('SELECT * FROM incidents WHERE id = ?', id);
}

export function incidentDetail(db, actor, id) {
  const inc = db.get(`SELECT i.*, s.display_name AS owner_name, t.label AS table_label FROM incidents i
                      LEFT JOIN staff s ON s.id = i.owner_id LEFT JOIN dining_tables t ON t.id = i.table_id
                      WHERE i.id = ? AND i.restaurant_id = ?`, id, actor.restaurant_id);
  if (!inc) throw notFound('Insiden tidak ditemukan.');
  const events = db.all(`SELECT e.*, s.display_name AS actor_name FROM incident_events e LEFT JOIN staff s ON s.id = e.actor_id
                         WHERE e.incident_id = ? ORDER BY e.id`, id);
  const trail = inc.item_id ? db.all(`SELECT e.*, s.display_name AS actor_name, d.name AS device_name FROM item_events e LEFT JOIN staff s ON s.id = e.actor_id
                                      LEFT JOIN devices d ON d.id = e.device_id WHERE e.item_id = ? ORDER BY e.id`, inc.item_id) : [];
  const item = inc.item_id ? db.get('SELECT state FROM order_items WHERE id = ?', inc.item_id) : null;
  const tasks = inc.item_id || inc.table_id
    ? db.all(`SELECT t.display_no, t.title, t.state, t.outcome_note, s.display_name AS assigned_name FROM tasks t LEFT JOIN staff s ON s.id = t.assigned_to
              WHERE (t.item_id = ? OR (t.item_id IS NULL AND t.table_id = ?)) ORDER BY t.created_at DESC LIMIT 5`, inc.item_id, inc.table_id) : [];
  return { ...inc, events, item_trail: trail, last_confirmed: trail.length ? trail[trail.length - 1] : null,
    suggested_action: inc.state === 'RESOLVED' ? null : suggestedAction(inc, item), related_tasks: tasks };
}

/** A plain next step per incident type and item state. A suggestion only: the manager decides. */
export function suggestedAction(inc, item) {
  switch (inc.kind) {
    case 'ITEM_DELAYED':
      if (item?.state === 'READY') return 'Minta pelayan zona mengambil item ini di pass sekarang. Tugas ambil sudah dibuat untuk zona tersebut.';
      if (item?.state === 'PICKED_UP') return 'Hubungi pelayan yang membawa item ini; pastikan diantar dan dikonfirmasi dengan kode meja.';
      if (item && ['SUBMITTED', 'ACKNOWLEDGED', 'PREPARING'].includes(item.state)) return 'Cek stasiun dapur dan kabari tamu bila masih lama. Jangan menjanjikan waktu yang belum pasti.';
      return 'Item sudah bergerak; periksa riwayat lalu selesaikan insiden.';
    case 'ITEM_REPORTED_MISSING': return 'Lihat riwayat item: siapa mengambil dan kapan dikonfirmasi diantar. Tanyakan ke pelayan itu, lalu putuskan: konfirmasi sudah diantar, atau void (tidak ditagih).';
    case 'ITEM_UNAVAILABLE': return 'Pastikan pelayan sudah mengabari tamu dan menawarkan pengganti; tandai menu habis bila stok memang kosong.';
    case 'KITCHEN_PROBLEM': return 'Datangi stasiun dan nilai apakah menu terkait perlu ditandai habis sementara.';
    case 'MANAGER_ASSIST': return 'Datangi dapur sekarang.';
    case 'DEVICE_DISCONNECTED': return 'Periksa daya dan Wi-Fi perangkat. Insiden tertutup sendiri saat perangkat tersambung lagi.';
    case 'SESSION_EXPIRED': return 'Tanyakan ke pelayan: Perpanjang sesi bila tamu masih makan (tagihan tetap satu), atau tutup meja bila sudah selesai.';
    case 'ACCOUNT_LOCKED': return 'Pastikan pemilik akun yang mencoba masuk; ganti PIN bila ada yang mencoba menebak.';
    case 'ORDER_PROBLEM': return 'Periksa pesanan terkait bersama dapur, lalu kabari tamu.';
    case 'PICKUP_DISCREPANCY': return 'Bandingkan item di pass dengan riwayat pengambilan.';
    default: return null;
  }
}
