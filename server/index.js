// Start the TableTrack server.  node server/index.js [--db data/tabletrack.db] [--port 8080] [--host 0.0.0.0]
//
// Hosted first run (no shell on the server): set TABLETRACK_AUTO_SETUP=1 and OWNER_PIN (6 digits). If the
// database does not exist yet, it is created from TABLETRACK_CONFIG (default config/restaurant.dev.json).
// The owner signs in with OWNER_PIN; every other account gets a random, unknown PIN that the owner
// replaces in Manajer → Staf & perangkat. Test PINs from the config file are never used on a hosted server.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { randomInt } from 'node:crypto';
import { createApp } from './app.js';
import { openDb } from './db.js';
import { seed } from '../scripts/seed.js';

const { values } = parseArgs({ options: {
  db: { type: 'string', default: process.env.TABLETRACK_DB || 'data/tabletrack.db' },
  port: { type: 'string', default: process.env.PORT || '8080' },
  host: { type: 'string', default: process.env.HOST || '127.0.0.1' },
} });

const dbPath = resolve(values.db);
if (!existsSync(dbPath)) {
  if (process.env.TABLETRACK_AUTO_SETUP !== '1') {
    console.error(`Database ${dbPath} belum ada. Jalankan "npm run setup" (restoran nyata) atau "npm run demo" (data demo) terlebih dahulu.`);
    process.exit(1);
  }
  const ownerPin = process.env.OWNER_PIN || '';
  if (!/^\d{6}$/.test(ownerPin)) {
    console.error('Setup otomatis butuh OWNER_PIN berisi 6 angka (atur di pengaturan environment hosting).');
    process.exit(1);
  }
  const config = JSON.parse(readFileSync(resolve(process.env.TABLETRACK_CONFIG || 'config/restaurant.dev.json'), 'utf8'));
  if (!config.staff.some((s) => s.role === 'OWNER')) { console.error('Konfigurasi tidak punya akun OWNER.'); process.exit(1); }
  const setupDb = openDb(dbPath);
  setupDb.migrate();
  seed(setupDb, { ...config, kds_devices: [] }, {
    pinFor: (s) => (s.role === 'OWNER' ? ownerPin : String(randomInt(0, 1_000_000)).padStart(6, '0')),
  });
  setupDb.close();
  const owner = config.staff.find((s) => s.role === 'OWNER').username;
  console.log(`Restoran baru dibuat. Masuk di /manajer sebagai "${owner}" dengan OWNER_PIN, lalu atur PIN staf lain di Manajer → Staf & perangkat.`);
}
const app = createApp({ dbPath });
const r = app.db.get('SELECT name, mode FROM restaurants LIMIT 1');
if (!r) { console.error('Database tidak berisi restoran. Jalankan setup terlebih dahulu.'); process.exit(1); }

app.server.listen(Number(values.port), values.host, () => {
  console.log(`TableTrack · ${r.name}${r.mode === 'DEMO' ? ' · MODE DEMO' : ''}`);
  console.log(`Berjalan di http://${values.host === '0.0.0.0' ? 'localhost' : values.host}:${values.port}  (database: ${dbPath})`);
});
const stop = () => { console.log('Menghentikan server…'); app.close().then(() => process.exit(0)); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
