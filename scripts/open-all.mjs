// Dev convenience: start the TableTrack server if it's not already running, make sure one table has
// an open guest session, and open the waiter, kitchen, manager, cashier and customer-menu pages in Chrome.
// Run via the "Start TableTrack.bat" shortcut, or directly:  node scripts/open-all.mjs
import { existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASE = 'http://localhost:8080';
const dbPath = join(root, 'data', 'tabletrack.db');
const configPath = join(root, 'config', 'restaurant.dev.json');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const idemKey = () => 'rq_' + crypto.randomUUID().replace(/-/g, '');

async function health() {
  try { const r = await fetch(BASE + '/api/health', { signal: AbortSignal.timeout(1500) }); return r.ok; }
  catch { return false; }
}

async function waitHealthy(tries = 30) {
  for (let i = 0; i < tries; i++) { if (await health()) return true; await wait(500); }
  return false;
}

async function api(method, path, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (method === 'POST') headers['Idempotency-Key'] = idemKey();
  const res = await fetch(BASE + path, { method, headers, body: method === 'POST' ? JSON.stringify(body || {}) : undefined });
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json };
}

// ---------------------------------------------------------------- 1. make sure the server is running
if (!(await health())) {
  console.log('Server belum berjalan.');
  if (!existsSync(dbPath)) {
    console.log('Database belum ada — menjalankan setup awal…');
    await new Promise((resolve, reject) => {
      execFile(process.execPath, ['scripts/seed.js', '--config', configPath, '--db', dbPath], { cwd: root }, (err, stdout, stderr) => {
        if (stdout) console.log(stdout.trim());
        if (err) { console.error(stderr || err.message); reject(err); } else resolve();
      });
    });
  }
  console.log('Menjalankan server di jendela baru…');
  spawn('cmd.exe', ['/c', 'start', '"TableTrack Server"', 'cmd', '/k', 'node', 'server/index.js'],
    { cwd: root, detached: true, stdio: 'ignore', windowsHide: false }).unref();
  if (!(await waitHealthy())) { console.error('Server tidak merespons setelah 15 detik. Periksa jendela "TableTrack Server" untuk pesan error.'); process.exit(1); }
  console.log('Server siap.');
} else {
  console.log('Server sudah berjalan.');
}

// ---------------------------------------------------------------- 2. make sure a table has an open menu
const config = JSON.parse(readFileSync(configPath, 'utf8'));
const mgr = config.staff.find((s) => s.role === 'MANAGER');
let guestUrl = null;
try {
  const login = await api('POST', '/api/auth/login', { username: mgr.username, pin: mgr.pin });
  if (login.status !== 200) throw new Error('login gagal: ' + (login.body?.error?.code || login.status));
  const token = login.body.token;
  const cfg = await api('GET', '/api/admin/config', null, token);
  const tables = cfg.body.tables;
  let active = tables.find((t) => t.occupancy === 'OCCUPIED'); // may or may not still have a live session
  let chosen = null;
  if (active) {
    const sheet = await api('GET', `/api/tables/${active.id}/sheet`, null, token);
    if (sheet.body?.session && ['ACTIVE', 'BILL_REQUESTED'].includes(sheet.body.session.state)) chosen = active;
  }
  if (!chosen) {
    const free = tables.find((t) => ['VACANT', 'RESERVED'].includes(t.occupancy));
    if (free) {
      const open = await api('POST', `/api/tables/${free.id}/open`, { guests: 2 }, token);
      if (open.status === 200) { chosen = free; console.log(`Meja ${free.label} dibuka untuk menu pelanggan.`); }
      else console.error('Gagal membuka meja:', open.body?.error?.message || open.status);
    }
  }
  // The guest menu opens on 127.0.0.1: a browser keeps at most 6 connections per host name and every TableTrack
  // screen holds one open for live updates, so the staff screens on "localhost" keep spare connections.
  if (chosen) guestUrl = BASE.replace('localhost', '127.0.0.1') + chosen.guest_link;
  await api('POST', '/api/auth/logout', {}, token);
} catch (e) {
  console.error('Tidak bisa menyiapkan menu pelanggan:', e.message);
}

// ---------------------------------------------------------------- 3. open every screen in Chrome
const urls = [`${BASE}/pelayan`, `${BASE}/dapur`, `${BASE}/manajer`, `${BASE}/kasir`];
if (guestUrl) urls.push(guestUrl); else console.log('Tidak ada meja yang bisa dibuka — menu pelanggan dilewati.');

const chromePaths = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
];
const chrome = chromePaths.find((p) => p && existsSync(p));
if (chrome) {
  spawn(chrome, urls, { detached: true, stdio: 'ignore' }).unref();
  console.log(`Membuka ${urls.length} tab di Chrome…`);
} else {
  console.log('Chrome tidak ditemukan di lokasi biasa — membuka dengan browser utama.');
  for (const u of urls) spawn('cmd.exe', ['/c', 'start', '""', u], { detached: true, stdio: 'ignore' }).unref();
}
console.log('Selesai. Masuk sekali di tiap layar — browser akan mengingatnya untuk lain kali.');
