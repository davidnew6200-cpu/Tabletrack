// Restaurant configuration: settings, stations, menu, prices and options, tables, staff, devices, audit.
import { bad, conflict, forbidden, notFound } from '../http.js';
import { uid, now, audit, loadMenu, restaurantOf } from '../core.js';
import { emit } from '../events.js';
import { hashPin, newToken, newVerifyCode, sha256, tableSignature } from '../auth.js';
import { weightsOf, DEFAULT_WEIGHTS } from './kitchenflow.js';

const str = (v, name, max = 80, required = true) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (required && !s) throw bad('FIELD_REQUIRED', `${name} wajib diisi.`);
  if (s.length > max) throw bad('FIELD_TOO_LONG', `${name} maksimal ${max} karakter.`);
  return s || null;
};
const int = (v, name, min, max) => {
  if (!Number.isInteger(v) || v < min || v > max) throw bad('FIELD_INVALID', `${name} harus bilangan bulat ${min}–${max}.`);
  return v;
};
const flag = (v) => (v ? 1 : 0);

export const tableLink = (r, t) => `/pesan?t=${encodeURIComponent(t.id)}&v=${t.qr_version}&k=${tableSignature(r.qr_secret, t.id, t.qr_version)}`;

export function getConfig(db, actor) {
  const r = restaurantOf(db, actor.restaurant_id);
  const { qr_secret: _secret, ...settings } = r;
  return {
    settings,
    floors: db.all('SELECT * FROM floors WHERE restaurant_id = ? ORDER BY sort, name', r.id),
    zones: db.all('SELECT * FROM zones WHERE restaurant_id = ? ORDER BY name', r.id),
    stations: db.all('SELECT * FROM stations WHERE restaurant_id = ? ORDER BY sort, name', r.id),
    menu: loadMenu(db, r.id),
    tables: db.all('SELECT * FROM dining_tables WHERE restaurant_id = ? ORDER BY sort, label', r.id).map((t) => ({ ...t, guest_link: tableLink(r, t) })),
    staff: db.all(`SELECT id, username, display_name, role, zone_id, stations, active, locked_until FROM staff WHERE restaurant_id = ? ORDER BY role, display_name`, r.id),
    devices: db.all('SELECT id, name, kind, display_group, monitored, last_seen_at, active, created_at FROM devices WHERE restaurant_id = ? ORDER BY kind, name', r.id),
  };
}

export function saveSettings(db, actor, b) {
  const r = restaurantOf(db, actor.restaurant_id);
  const next = {
    name: str(b.name ?? r.name, 'Nama restoran'),
    service_bp: int(b.service_bp ?? r.service_bp, 'Biaya layanan', 0, 5000),
    tax_bp: int(b.tax_bp ?? r.tax_bp, 'Pajak', 0, 5000),
    tax_on_service: flag(b.tax_on_service ?? r.tax_on_service),
    rounding_unit: [1, 100, 500, 1000].includes(b.rounding_unit ?? r.rounding_unit) ? (b.rounding_unit ?? r.rounding_unit) : (() => { throw bad('FIELD_INVALID', 'Pembulatan harus 1, 100, 500, atau 1000.'); })(),
    ack_target_sec: int(b.ack_target_sec ?? r.ack_target_sec, 'Target terima', 30, 3600),
    pickup_target_sec: int(b.pickup_target_sec ?? r.pickup_target_sec, 'Target ambil', 30, 3600),
    delivery_target_sec: int(b.delivery_target_sec ?? r.delivery_target_sec, 'Target antar', 30, 3600),
    delay_incident_sec: int(b.delay_incident_sec ?? r.delay_incident_sec, 'Ambang insiden', 30, 3600),
    cleaning_enabled: flag(b.cleaning_enabled ?? r.cleaning_enabled),
    session_max_hours: int(b.session_max_hours ?? r.session_max_hours, 'Batas sesi', 1, 24),
    straggler_sec: int(b.straggler_sec ?? r.straggler_sec, 'Batas item tertinggal', 60, 3600),
    missing_repeat_threshold: int(b.missing_repeat_threshold ?? r.missing_repeat_threshold, 'Batas laporan berulang', 1, 10),
    task_limit_per_staff: int(b.task_limit_per_staff ?? r.task_limit_per_staff, 'Batas tugas per staf', 1, 20),
    priority_weights: (() => {
      const cur = weightsOf(r);
      if (!b.priority_weights) return JSON.stringify(cur);
      const out = {};
      for (const k of Object.keys(DEFAULT_WEIGHTS)) {
        const v = b.priority_weights[k] ?? cur[k];
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 5) throw bad('FIELD_INVALID', `Bobot "${k}" harus angka 0–5.`);
        out[k] = Math.round(v * 100) / 100;
      }
      return JSON.stringify(out);
    })(),
  };
  db.run(`UPDATE restaurants SET name=?, service_bp=?, tax_bp=?, tax_on_service=?, rounding_unit=?, ack_target_sec=?, pickup_target_sec=?, delivery_target_sec=?,
          delay_incident_sec=?, cleaning_enabled=?, session_max_hours=?, straggler_sec=?, missing_repeat_threshold=?, task_limit_per_staff=?, priority_weights=?, charges_configured=1 WHERE id=?`,
  next.name, next.service_bp, next.tax_bp, next.tax_on_service, next.rounding_unit, next.ack_target_sec, next.pickup_target_sec, next.delivery_target_sec,
  next.delay_incident_sec, next.cleaning_enabled, next.session_max_hours, next.straggler_sec, next.missing_repeat_threshold, next.task_limit_per_staff, next.priority_weights, r.id);
  const before = Object.fromEntries(Object.keys(next).map((k) => [k, r[k]]));
  audit(db, actor, 'settings.update', 'restaurant', r.id, { before, after: next });
  emit(db, r.id, 'settings', { entityId: r.id });
  return next;
}

const optInt = (v, label, min, max) => (v === null || v === undefined || v === '' ? null : int(v, label, min, max));

export function saveStation(db, actor, b) {
  const code = str(b.code, 'Kode stasiun', 20).toUpperCase().replace(/[^A-Z0-9_]/g, '');
  const prev = b.id ? db.get('SELECT capacity FROM stations WHERE id = ? AND restaurant_id = ?', b.id, actor.restaurant_id) : null;
  const vals = [code, str(b.name, 'Nama stasiun', 40), str(b.display_group, 'Grup tampilan', 40).toUpperCase().replace(/[^A-Z0-9_]/g, '_'),
    int(b.ready_target_sec, 'Target siap', 60, 7200), int(b.sort ?? 0, 'Urutan', 0, 999), flag(b.active ?? true),
    'capacity' in b ? optInt(b.capacity, 'Kapasitas', 1, 100) : (prev?.capacity ?? null)];
  if (b.id) {
    const s = db.get('SELECT * FROM stations WHERE id = ? AND restaurant_id = ?', b.id, actor.restaurant_id);
    if (!s) throw notFound();
    db.run('UPDATE stations SET code=?, name=?, display_group=?, ready_target_sec=?, sort=?, active=?, capacity=? WHERE id=?', ...vals, s.id);
    audit(db, actor, 'station.update', 'station', s.id, { before: s, after: vals });
  } else {
    b.id = uid();
    db.run('INSERT INTO stations (id, restaurant_id, code, name, display_group, ready_target_sec, sort, active, capacity) VALUES (?,?,?,?,?,?,?,?,?)', b.id, actor.restaurant_id, ...vals);
    audit(db, actor, 'station.create', 'station', b.id, { after: vals });
  }
  emit(db, actor.restaurant_id, 'config', { entityId: b.id });
  return { id: b.id };
}

export function saveCategory(db, actor, b) {
  const name = str(b.name, 'Nama kategori', 40);
  const sort = int(b.sort ?? 0, 'Urutan', 0, 999);
  if (b.id) {
    if (!db.get('SELECT id FROM menu_categories WHERE id = ? AND restaurant_id = ?', b.id, actor.restaurant_id)) throw notFound();
    db.run('UPDATE menu_categories SET name=?, sort=? WHERE id=?', name, sort, b.id);
  } else { b.id = uid(); db.run('INSERT INTO menu_categories (id, restaurant_id, name, sort) VALUES (?,?,?,?)', b.id, actor.restaurant_id, name, sort); }
  audit(db, actor, 'category.save', 'menu_category', b.id, { after: { name, sort } });
  emit(db, actor.restaurant_id, 'menu', { entityId: b.id });
  return { id: b.id };
}

export function saveMenuItem(db, actor, b) {
  const rid = actor.restaurant_id;
  if (!db.get('SELECT id FROM menu_categories WHERE id = ? AND restaurant_id = ?', b.category_id, rid)) throw bad('FIELD_INVALID', 'Pilih kategori.');
  if (!db.get('SELECT id FROM stations WHERE id = ? AND restaurant_id = ?', b.station_id, rid)) throw bad('FIELD_INVALID', 'Pilih stasiun dapur.');
  const v = {
    category_id: b.category_id, station_id: b.station_id, name: str(b.name, 'Nama menu', 60), description: str(b.description ?? '', 'Deskripsi', 160, false) || '',
    base_price: int(b.base_price, 'Harga dasar', 0, 100_000_000), image_url: str(b.image_url ?? '', 'Gambar', 200, false),
    tag: str(b.tag ?? '', 'Label', 20, false), available: flag(b.available ?? true), active: flag(b.active ?? true), sort: int(b.sort ?? 0, 'Urutan', 0, 9999),
  };
  if (v.image_url && !/^\/img\/[a-z0-9/_.-]+$/i.test(v.image_url)) throw bad('FIELD_INVALID', 'Gambar harus berkas di /img/.');
  // Kitchen flow fields: kept as they are unless the request sends them.
  const old = b.id ? db.get('SELECT prep_estimate_sec, course, hold_until_ready FROM menu_items WHERE id = ? AND restaurant_id = ?', b.id, rid) : null;
  const k = {
    prep_estimate_sec: 'prep_estimate_sec' in b ? optInt(b.prep_estimate_sec, 'Estimasi masak', 30, 7200) : (old?.prep_estimate_sec ?? null),
    course: 'course' in b ? optInt(b.course, 'Urutan sajian', 1, 3) : (old?.course ?? null),
    hold_until_ready: 'hold_until_ready' in b ? flag(b.hold_until_ready) : (old?.hold_until_ready ?? 0),
  };
  const at = now();
  if (b.id) {
    const m = db.get('SELECT * FROM menu_items WHERE id = ? AND restaurant_id = ?', b.id, rid);
    if (!m) throw notFound();
    db.run(`UPDATE menu_items SET category_id=?, station_id=?, name=?, description=?, base_price=?, image_url=?, tag=?, available=?,
            unavailable_since = CASE WHEN ? = 0 THEN coalesce(unavailable_since, ?) ELSE NULL END, unavailable_by = CASE WHEN ? = 0 THEN ? ELSE NULL END,
            active=?, sort=?, updated_at=?, prep_estimate_sec=?, course=?, hold_until_ready=? WHERE id=?`,
    v.category_id, v.station_id, v.name, v.description, v.base_price, v.image_url, v.tag, v.available, v.available, at, v.available, actor.id, v.active, v.sort, at,
    k.prep_estimate_sec, k.course, k.hold_until_ready, m.id);
    audit(db, actor, 'menu.update', 'menu_item', m.id, { before: { name: m.name, base_price: m.base_price, available: m.available, station_id: m.station_id, prep_estimate_sec: m.prep_estimate_sec, course: m.course, hold_until_ready: m.hold_until_ready },
      after: { name: v.name, base_price: v.base_price, available: v.available, station_id: v.station_id, ...k } });
  } else {
    b.id = uid();
    db.run(`INSERT INTO menu_items (id, restaurant_id, category_id, station_id, name, description, base_price, image_url, tag, available, active, sort, updated_at, prep_estimate_sec, course, hold_until_ready)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, b.id, rid, v.category_id, v.station_id, v.name, v.description, v.base_price, v.image_url, v.tag, v.available, v.active, v.sort, at,
    k.prep_estimate_sec, k.course, k.hold_until_ready);
    audit(db, actor, 'menu.create', 'menu_item', b.id, { after: v });
  }
  emit(db, rid, 'menu', { entityId: b.id });
  return { id: b.id };
}

function ownedItem(db, actor, menuItemId) {
  const m = db.get('SELECT m.*, s.code AS station_code FROM menu_items m JOIN stations s ON s.id = m.station_id WHERE m.id = ? AND m.restaurant_id = ?', menuItemId, actor.restaurant_id);
  if (!m) throw notFound('Menu tidak ditemukan.');
  return m;
}

/** Availability switch: managers for any item, cooks for items of their own stations. */
export function setAvailability(db, actor, menuItemId, { available, reason }) {
  const m = ownedItem(db, actor, menuItemId);
  if (actor.role === 'COOK' && actor.stations && !actor.stations.has(m.station_code)) throw forbidden(`Menu ini milik stasiun ${m.station_code}.`);
  const a = flag(available);
  if (m.available === a) return { id: m.id, available: !!a };
  db.run('UPDATE menu_items SET available=?, unavailable_since=?, unavailable_by=?, updated_at=? WHERE id=?', a, a ? null : now(), a ? null : actor.id, now(), m.id);
  audit(db, actor, a ? 'menu.available' : 'menu.unavailable', 'menu_item', m.id, { reason: reason || null });
  emit(db, actor.restaurant_id, 'menu', { entityId: m.id });
  return { id: m.id, available: !!a };
}

export function saveOptionGroup(db, actor, b) {
  const m = ownedItem(db, actor, b.menu_item_id);
  const name = str(b.name, 'Nama grup pilihan', 40);
  const min = int(b.min_select ?? 0, 'Minimal pilih', 0, 10);
  const max = int(b.max_select ?? 1, 'Maksimal pilih', 1, 10);
  if (min > max) throw bad('FIELD_INVALID', 'Minimal pilih tidak boleh melebihi maksimal.');
  const sort = int(b.sort ?? 0, 'Urutan', 0, 999);
  if (b.id) {
    if (!db.get('SELECT id FROM option_groups WHERE id = ? AND menu_item_id = ?', b.id, m.id)) throw notFound();
    db.run('UPDATE option_groups SET name=?, min_select=?, max_select=?, sort=? WHERE id=?', name, min, max, sort, b.id);
  } else { b.id = uid(); db.run('INSERT INTO option_groups (id, menu_item_id, name, min_select, max_select, sort) VALUES (?,?,?,?,?,?)', b.id, m.id, name, min, max, sort); }
  db.run('UPDATE menu_items SET updated_at = ? WHERE id = ?', now(), m.id);
  audit(db, actor, 'option_group.save', 'option_group', b.id, { after: { menu_item: m.name, name, min, max } });
  emit(db, actor.restaurant_id, 'menu', { entityId: m.id });
  return { id: b.id };
}

/** Deleting a group is safe for history: confirmed orders keep a snapshot of the options they used. */
export function deleteOptionGroup(db, actor, groupId) {
  const g = db.get('SELECT g.* FROM option_groups g JOIN menu_items m ON m.id = g.menu_item_id WHERE g.id = ? AND m.restaurant_id = ?', groupId, actor.restaurant_id);
  if (!g) throw notFound();
  db.run('DELETE FROM options WHERE group_id = ?', g.id);
  db.run('DELETE FROM option_groups WHERE id = ?', g.id);
  audit(db, actor, 'option_group.delete', 'option_group', g.id, { before: { name: g.name } });
  emit(db, actor.restaurant_id, 'menu', { entityId: g.menu_item_id });
  return { id: g.id, deleted: true };
}

export function saveOption(db, actor, b) {
  const g = db.get('SELECT g.*, m.id AS mid FROM option_groups g JOIN menu_items m ON m.id = g.menu_item_id WHERE g.id = ? AND m.restaurant_id = ?', b.group_id, actor.restaurant_id);
  if (!g) throw notFound('Grup pilihan tidak ditemukan.');
  const type = ['NONE', 'FIXED', 'PERCENT'].includes(b.adjustment_type) ? b.adjustment_type : (() => { throw bad('FIELD_INVALID', 'Jenis penyesuaian harga tidak valid.'); })();
  const value = type === 'NONE' ? 0 : int(b.adjustment_value, type === 'PERCENT' ? 'Persentase (basis poin)' : 'Tambahan harga', 0, type === 'PERCENT' ? 20000 : 10_000_000);
  const v = [str(b.name, 'Nama pilihan', 40), type, value, flag(b.is_default), flag(b.active ?? true), int(b.sort ?? 0, 'Urutan', 0, 999)];
  if (b.id) {
    const o = db.get('SELECT * FROM options WHERE id = ? AND group_id = ?', b.id, g.id);
    if (!o) throw notFound();
    db.run('UPDATE options SET name=?, adjustment_type=?, adjustment_value=?, is_default=?, active=?, sort=? WHERE id=?', ...v, o.id);
    audit(db, actor, 'option.update', 'option', o.id, { before: { name: o.name, adjustment_type: o.adjustment_type, adjustment_value: o.adjustment_value, active: o.active }, after: v });
  } else {
    b.id = uid();
    db.run('INSERT INTO options (id, group_id, name, adjustment_type, adjustment_value, is_default, active, sort) VALUES (?,?,?,?,?,?,?,?)', b.id, g.id, ...v);
    audit(db, actor, 'option.create', 'option', b.id, { after: v });
  }
  if (v[3]) db.run('UPDATE options SET is_default = 0 WHERE group_id = ? AND id <> ? AND ? = 1', g.id, b.id, g.max_select === 1 ? 1 : 0);
  db.run('UPDATE menu_items SET updated_at = ? WHERE id = ?', now(), g.mid);
  emit(db, actor.restaurant_id, 'menu', { entityId: g.mid });
  return { id: b.id };
}

export function saveTable(db, actor, b) {
  const rid = actor.restaurant_id;
  const label = str(b.label, 'Nomor meja', 10);
  if (!db.get('SELECT id FROM floors WHERE id = ? AND restaurant_id = ?', b.floor_id, rid)) throw bad('FIELD_INVALID', 'Pilih lantai.');
  if (b.zone_id && !db.get('SELECT id FROM zones WHERE id = ? AND restaurant_id = ?', b.zone_id, rid)) throw bad('FIELD_INVALID', 'Zona tidak valid.');
  const seats = int(b.seats ?? 4, 'Kursi', 1, 50);
  const sort = int(b.sort ?? 0, 'Urutan', 0, 999);
  try {
    if (b.id) {
      const t = db.get('SELECT * FROM dining_tables WHERE id = ? AND restaurant_id = ?', b.id, rid);
      if (!t) throw notFound();
      if (!b.active && t.occupancy !== 'VACANT') throw conflict('TABLE_IN_USE', 'Meja yang sedang dipakai tidak bisa dinonaktifkan.');
      db.run('UPDATE dining_tables SET label=?, floor_id=?, zone_id=?, seats=?, sort=?, active=?, version = version + 1 WHERE id=?', label, b.floor_id, b.zone_id || null, seats, sort, flag(b.active ?? true), t.id);
      audit(db, actor, 'table.update', 'dining_table', t.id, { before: { label: t.label, active: t.active }, after: { label, active: flag(b.active ?? true) } });
    } else {
      b.id = uid();
      db.run(`INSERT INTO dining_tables (id, restaurant_id, floor_id, zone_id, label, seats, occupancy, occupancy_changed_at, verify_code, sort) VALUES (?,?,?,?,?,?, 'VACANT', ?, ?, ?)`,
        b.id, rid, b.floor_id, b.zone_id || null, label, seats, now(), newVerifyCode(), sort);
      audit(db, actor, 'table.create', 'dining_table', b.id, { after: { label } });
    }
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw conflict('TABLE_EXISTS', `Meja ${label} sudah ada.`);
    throw e;
  }
  emit(db, rid, 'table', { entityId: b.id, tableId: b.id });
  return { id: b.id };
}

/** New QR signature and delivery code. Printed QR codes and codes for this table stop working. */
export function rotateTableCode(db, actor, tableId) {
  const t = db.get('SELECT * FROM dining_tables WHERE id = ? AND restaurant_id = ?', tableId, actor.restaurant_id);
  if (!t) throw notFound();
  db.run('UPDATE dining_tables SET qr_version = qr_version + 1, verify_code = ?, version = version + 1 WHERE id = ?', newVerifyCode(), t.id);
  audit(db, actor, 'table.rotate_code', 'dining_table', t.id, {});
  emit(db, actor.restaurant_id, 'table', { entityId: t.id, tableId: t.id });
  const r = restaurantOf(db, actor.restaurant_id);
  const fresh = db.get('SELECT * FROM dining_tables WHERE id = ?', t.id);
  return { id: t.id, verify_code: fresh.verify_code, guest_link: tableLink(r, fresh) };
}

const PRIVILEGED = ['MANAGER', 'OWNER'];
export function saveStaff(db, actor, b) {
  const rid = actor.restaurant_id;
  const role = ['WAITER', 'COOK', 'CASHIER', 'MANAGER', 'OWNER'].includes(b.role) ? b.role : (() => { throw bad('FIELD_INVALID', 'Pilih peran.'); })();
  const existing = b.id ? db.get('SELECT * FROM staff WHERE id = ? AND restaurant_id = ?', b.id, rid) : null;
  if (b.id && !existing) throw notFound();
  if ((PRIVILEGED.includes(role) || PRIVILEGED.includes(existing?.role)) && actor.role !== 'OWNER') throw forbidden('Hanya pemilik yang bisa mengatur akun manajer atau pemilik.');
  if (existing && existing.id === actor.id && !b.active) throw conflict('SELF_DEACTIVATE', 'Anda tidak bisa menonaktifkan akun sendiri.');
  const username = str(b.username, 'Nama pengguna', 30).toLowerCase();
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) throw bad('FIELD_INVALID', 'Nama pengguna: huruf kecil, angka, titik, minus (3–30).');
  const name = str(b.display_name, 'Nama tampilan', 40);
  if (b.zone_id && !db.get('SELECT id FROM zones WHERE id = ? AND restaurant_id = ?', b.zone_id, rid)) throw bad('FIELD_INVALID', 'Zona tidak valid.');
  const stations = role === 'COOK' && b.stations ? String(b.stations).toUpperCase().replace(/\s/g, '') : null;
  if (!existing && !b.pin) throw bad('FIELD_REQUIRED', 'PIN awal wajib diisi.');
  let pinHash = null;
  if (b.pin) { try { pinHash = hashPin(b.pin); } catch (e) { throw bad('PIN_INVALID', e.message); } }
  try {
    if (existing) {
      db.run(`UPDATE staff SET username=?, display_name=?, role=?, zone_id=?, stations=?, active=?, pin_hash = coalesce(?, pin_hash),
              failed_pins = CASE WHEN ? IS NOT NULL THEN 0 ELSE failed_pins END, locked_until = CASE WHEN ? IS NOT NULL THEN NULL ELSE locked_until END WHERE id=?`,
      username, name, role, b.zone_id || null, stations, flag(b.active ?? true), pinHash, pinHash, pinHash, existing.id);
      if (!b.active || pinHash) db.run('UPDATE auth_sessions SET revoked_at = ? WHERE staff_id = ? AND revoked_at IS NULL', now(), existing.id);
      audit(db, actor, 'staff.update', 'staff', existing.id, { before: { role: existing.role, active: existing.active }, after: { role, active: flag(b.active ?? true), pin_reset: !!pinHash } });
    } else {
      b.id = uid();
      db.run(`INSERT INTO staff (id, restaurant_id, username, display_name, role, pin_hash, zone_id, stations, active, created_at) VALUES (?,?,?,?,?,?,?,?,1,?)`,
        b.id, rid, username, name, role, pinHash, b.zone_id || null, stations, now());
      audit(db, actor, 'staff.create', 'staff', b.id, { after: { username, role } });
    }
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw conflict('USERNAME_TAKEN', 'Nama pengguna sudah dipakai.');
    throw e;
  }
  return { id: b.id };
}

/** Register a read-only kitchen TV. The setup token is shown once and stored only as a hash. */
export function createKdsDevice(db, actor, { name, display_group }) {
  const group = str(display_group, 'Grup tampilan', 40);
  if (!db.get('SELECT 1 FROM stations WHERE restaurant_id = ? AND display_group = ?', actor.restaurant_id, group)) throw bad('FIELD_INVALID', 'Grup tampilan tidak dikenal.');
  const token = newToken('dv_');
  const id = uid();
  db.run(`INSERT INTO devices (id, restaurant_id, device_key, name, kind, display_group, token_hash, monitored, created_at) VALUES (?,?,?,?, 'KDS_TV', ?, ?, 1, ?)`,
    id, actor.restaurant_id, 'kds-' + id, str(name, 'Nama perangkat', 40), group, sha256(token), now());
  audit(db, actor, 'device.create', 'device', id, { after: { kind: 'KDS_TV', group } });
  return { id, setup_path: `/tv#setup=${token}` };
}

export function revokeDevice(db, actor, id) {
  const d = db.get('SELECT * FROM devices WHERE id = ? AND restaurant_id = ?', id, actor.restaurant_id);
  if (!d) throw notFound();
  db.run('UPDATE devices SET active = 0, token_hash = NULL, monitored = 0 WHERE id = ?', d.id);
  db.run('UPDATE auth_sessions SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL', now(), d.id);
  audit(db, actor, 'device.revoke', 'device', d.id, {});
  return { id: d.id, active: false };
}

export function auditList(db, actor, { limit = 100, before = null, action = null }) {
  return db.all(`SELECT a.*, s.display_name AS actor_name FROM audit_log a LEFT JOIN staff s ON s.id = a.actor_id
                 WHERE a.restaurant_id = ? ${before ? 'AND a.id < ?' : ''} ${action ? 'AND a.action LIKE ?' : ''} ORDER BY a.id DESC LIMIT ?`,
  actor.restaurant_id, ...(before ? [before] : []), ...(action ? [action + '%'] : []), Math.min(500, limit));
}
