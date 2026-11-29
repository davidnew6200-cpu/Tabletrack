// Create a restaurant from a configuration file. Writes structure only (floors, tables, stations, menu,
// staff, kitchen TVs) — never orders, payments or other transactions.
//   node scripts/seed.js --config config/restaurant.dev.json [--db data/tabletrack.db] [--demo]
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, readdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openDb } from '../server/db.js';
import { hashPin, newSecret, newToken, newVerifyCode, sha256 } from '../server/auth.js';
import { tableLink } from '../server/services/admin.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** `pinFor(staff)` may replace the config's PIN for an account (used by hosted first-run setup). */
export function seed(db, config, { demo = false, pinFor = (s) => s.pin } = {}) {
  if (db.get('SELECT id FROM restaurants LIMIT 1')) throw new Error('Database ini sudah berisi restoran. Setup tidak menimpa data yang ada.');
  const at = Date.now();
  const id = () => crypto.randomUUID();
  const out = { tables: {}, staff: {}, stations: {}, menu: {}, options: {}, kds: [] };
  db.tx(() => {
    const c = config.restaurant;
    const rid = id();
    out.restaurant_id = rid;
    db.run(`INSERT INTO restaurants (id, name, timezone, mode, rounding_unit, ack_target_sec, pickup_target_sec, delivery_target_sec, delay_incident_sec,
            cleaning_enabled, session_max_hours, qr_secret, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    rid, demo ? `${c.name} (DEMO)` : c.name, c.timezone || 'Asia/Jakarta', demo ? 'DEMO' : 'LIVE', c.rounding_unit ?? 1, c.ack_target_sec ?? 120,
    c.pickup_target_sec ?? 180, c.delivery_target_sec ?? 180, c.delay_incident_sec ?? 180, c.cleaning_enabled === false ? 0 : 1, c.session_max_hours ?? 6, newSecret(), at);

    const zones = {};
    let sort = 0;
    for (const [fi, f] of config.floors.entries()) {
      const fid = id();
      db.run('INSERT INTO floors (id, restaurant_id, name, sort) VALUES (?,?,?,?)', fid, rid, f.name, fi);
      for (const z of f.zones) {
        const zid = id();
        zones[z.key] = zid;
        db.run('INSERT INTO zones (id, restaurant_id, floor_id, name) VALUES (?,?,?,?)', zid, rid, fid, z.name);
        for (const label of z.tables) {
          const tid = id();
          db.run(`INSERT INTO dining_tables (id, restaurant_id, floor_id, zone_id, label, seats, occupancy, occupancy_changed_at, verify_code, sort)
                  VALUES (?,?,?,?,?,4,'VACANT',?,?,?)`, tid, rid, fid, zid, label, at, newVerifyCode(), sort++);
          out.tables[label] = tid;
        }
      }
    }
    for (const [i, s] of config.stations.entries()) {
      const sid = id();
      out.stations[s.code] = sid;
      db.run('INSERT INTO stations (id, restaurant_id, code, name, display_group, ready_target_sec, sort) VALUES (?,?,?,?,?,?,?)',
        sid, rid, s.code, s.name, s.display_group, s.ready_target_sec, i);
    }
    const cats = {};
    for (const [i, name] of config.categories.entries()) {
      cats[name] = id();
      db.run('INSERT INTO menu_categories (id, restaurant_id, name, sort) VALUES (?,?,?,?)', cats[name], rid, name, i);
    }
    for (const [i, m] of config.menu.entries()) {
      const mid = id();
      out.menu[m.name] = mid;
      if (!cats[m.category] || !out.stations[m.station]) throw new Error(`Menu ${m.name}: kategori atau stasiun tidak dikenal.`);
      if (!Number.isInteger(m.base_price) || m.base_price < 0) throw new Error(`Menu ${m.name}: harga harus bilangan bulat rupiah.`);
      db.run(`INSERT INTO menu_items (id, restaurant_id, category_id, station_id, name, description, base_price, image_url, tag, sort, updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`, mid, rid, cats[m.category], out.stations[m.station], m.name, m.description || '', m.base_price,
      m.image ? '/img/menu/' + m.image : null, m.tag || null, i, at);
      for (const [gi, g] of (m.groups || []).entries()) {
        const gid = id();
        db.run('INSERT INTO option_groups (id, menu_item_id, name, min_select, max_select, sort) VALUES (?,?,?,?,?,?)', gid, mid, g.name, g.min ?? 0, g.max ?? 1, gi);
        for (const [oi, o] of g.options.entries()) {
          const oid = id();
          out.options[`${m.name}/${o.name}`] = oid;
          db.run('INSERT INTO options (id, group_id, name, adjustment_type, adjustment_value, is_default, sort) VALUES (?,?,?,?,?,?,?)',
            oid, gid, o.name, o.type || 'NONE', o.value || 0, o.default ? 1 : 0, oi);
        }
      }
    }
    for (const s of config.staff) {
      const sid = id();
      out.staff[s.username] = sid;
      db.run(`INSERT INTO staff (id, restaurant_id, username, display_name, role, pin_hash, zone_id, stations, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        sid, rid, s.username, s.display_name, s.role, hashPin(pinFor(s)), s.zone ? zones[s.zone] : null, s.stations || null, at);
    }
    for (const d of config.kds_devices || []) {
      const token = newToken('dv_');
      const did = id();
      db.run(`INSERT INTO devices (id, restaurant_id, device_key, name, kind, display_group, token_hash, monitored, created_at) VALUES (?,?,?,?,'KDS_TV',?,?,1,?)`,
        did, rid, 'kds-' + did, d.name, d.display_group, sha256(token), at);
      out.kds.push({ id: did, name: d.name, display_group: d.display_group, token, setup_path: `/tv#setup=${token}` });
    }
    db.run(`INSERT INTO audit_log (restaurant_id, at, actor_role, action, entity, entity_id, after_json) VALUES (?,?,?,?,?,?,?)`,
      rid, at, 'SYSTEM', 'restaurant.setup', 'restaurant', rid, JSON.stringify({ mode: demo ? 'DEMO' : 'LIVE', tables: Object.keys(out.tables).length, menu: config.menu.length }));
  });
  const r = db.get('SELECT * FROM restaurants WHERE id = ?', out.restaurant_id);
  out.links = Object.fromEntries(db.all('SELECT * FROM dining_tables WHERE restaurant_id = ? ORDER BY sort', r.id)
    .map((t) => [t.label, { guest_link: tableLink(r, t), verify_code: t.verify_code }]));
  return out;
}

/** Food photos used by the approved design are copied next to the app so menu images work offline. */
export function copyMenuImages() {
  const src = join(root, '..', 'canvas', 'assets');
  const dst = join(root, 'public', 'img', 'menu');
  mkdirSync(dst, { recursive: true });
  if (!existsSync(src)) return 0;
  let n = 0;
  for (const f of readdirSync(src).filter((x) => x.endsWith('.jpg'))) { copyFileSync(join(src, f), join(dst, f)); n++; }
  return n;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { config: { type: 'string' }, db: { type: 'string', default: 'data/tabletrack.db' }, demo: { type: 'boolean', default: false } } });
  if (!values.config) { console.error('Pakai: node scripts/seed.js --config <file.json> [--db data/tabletrack.db] [--demo]'); process.exit(1); }
  const config = JSON.parse(readFileSync(resolve(values.config), 'utf8'));
  const dbPath = resolve(values.db);
  const db = openDb(dbPath);
  db.migrate();
  let out;
  try { out = seed(db, config, { demo: values.demo }); } catch (e) { console.error(e.message); process.exit(1); }
  db.close();
  copyMenuImages();
  const linksFile = join(dirname(dbPath), (values.demo ? 'demo-' : '') + 'setup-links.txt');
  const lines = [
    `TableTrack setup · ${config.restaurant.name}${values.demo ? ' (DEMO)' : ''} · ${new Date().toISOString()}`,
    'Simpan berkas ini di tempat aman. Token TV dapur hanya ditampilkan sekali.',
    '', 'QR meja (cetak sebagai QR; awali dengan alamat server, misalnya http://192.168.1.10:8080):',
    ...Object.entries(out.links).map(([label, l]) => `  Meja ${label.padEnd(3)} kode antar ${l.verify_code}   ${l.guest_link}`),
    '', 'TV dapur (buka sekali di perangkat TV):',
    ...out.kds.map((k) => `  ${k.name.padEnd(22)} ${k.setup_path}`),
    '', `Akun staf: lihat ${values.config}. Ganti semua PIN uji sebelum dipakai staf sungguhan.`,
  ];
  writeFileSync(linksFile, lines.join('\n') + '\n', 'utf8');
  console.log(`Restoran dibuat di ${dbPath}${values.demo ? ' (MODE DEMO)' : ''}.`);
  console.log(`${Object.keys(out.tables).length} meja, ${config.menu.length} menu, ${config.staff.length} akun staf.`);
  console.log(`Tautan QR meja dan TV dapur: ${linksFile}`);
}
