// Reset staff PINs to the values in a configuration file (local recovery when PINs are forgotten).
// Unlocks the accounts, signs them out everywhere and records each reset in the audit log.
//   node scripts/reset-pins.js --config config/restaurant.dev.json [--db data/tabletrack.db] [--user owner]
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { openDb } from '../server/db.js';
import { hashPin } from '../server/auth.js';

const { values } = parseArgs({ options: { config: { type: 'string' }, db: { type: 'string', default: 'data/tabletrack.db' }, user: { type: 'string' } } });
if (!values.config) { console.error('Pakai: node scripts/reset-pins.js --config <file.json> [--db data/tabletrack.db] [--user <username>]'); process.exit(1); }
const config = JSON.parse(readFileSync(resolve(values.config), 'utf8'));
const db = openDb(resolve(values.db));
const targets = config.staff.filter((s) => !values.user || s.username === values.user);
if (!targets.length) { console.error('Tidak ada akun yang cocok di konfigurasi.'); process.exit(1); }
const done = [];
db.tx(() => {
  const at = Date.now();
  for (const s of targets) {
    const row = db.get('SELECT * FROM staff WHERE username = ?', s.username);
    if (!row) continue;
    db.run('UPDATE staff SET pin_hash = ?, failed_pins = 0, locked_until = NULL WHERE id = ?', hashPin(s.pin), row.id);
    db.run('UPDATE auth_sessions SET revoked_at = ? WHERE staff_id = ? AND revoked_at IS NULL', at, row.id);
    db.run(`INSERT INTO audit_log (restaurant_id, at, actor_role, action, entity, entity_id, reason) VALUES (?,?,?,?,?,?,?)`,
      row.restaurant_id, at, 'SYSTEM', 'staff.pin_reset_local', 'staff', row.id, 'PIN dikembalikan ke nilai file konfigurasi lewat skrip lokal');
    done.push(s.username);
  }
});
db.close();
console.log(`PIN direset untuk: ${done.join(', ')}. Akun-akun ini perlu masuk ulang.`);
