// Hosted first run: the real server process creates the database from config with OWNER_PIN only,
// test PINs from the config never work, and the forwarded client address is used behind a proxy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, pinOf } from './helpers.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function startProcess(env) {
  const child = spawn(process.execPath, ['server/index.js'], { cwd: root, env: { ...process.env, ...env } });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start: ' + out)), 15000);
    child.stdout.on('data', () => { if (out.includes('Berjalan di')) { clearTimeout(t); resolve(); } });
    child.on('exit', (code) => { clearTimeout(t); reject(Object.assign(new Error('exited ' + code + ': ' + out), { code, out })); });
  });
  return { child, ready, output: () => out };
}

const post = (base, path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'k' + crypto.randomUUID().replace(/-/g, '') }, body: JSON.stringify(body) })
  .then(async (r) => ({ status: r.status, body: await r.json() }));

test('pages cannot be embedded in other sites unless FRAME_ANCESTORS allows it', async () => {
  const { startServer } = await import('./helpers.js');
  const s = await startServer();
  try {
    const csp = (await fetch(s.base + '/manajer')).headers.get('content-security-policy');
    assert.match(csp, /frame-ancestors 'none'/);
  } finally { await s.close(); }
});

test('auto setup refuses to start without a 6-digit OWNER_PIN', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tt-host-'));
  const p = startProcess({ TABLETRACK_DB: join(dir, 'db.sqlite'), TABLETRACK_AUTO_SETUP: '1', OWNER_PIN: '12', PORT: '8197' });
  await assert.rejects(p.ready, /OWNER_PIN/);
  rmSync(dir, { recursive: true, force: true });
});

test('hosted first run: owner signs in with OWNER_PIN, config test PINs do not work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tt-host-'));
  const port = 8198;
  const ownerPin = '908172';
  const p = startProcess({ TABLETRACK_DB: join(dir, 'db.sqlite'), TABLETRACK_AUTO_SETUP: '1', OWNER_PIN: ownerPin, PORT: String(port), HOST: '127.0.0.1', TRUST_PROXY: '1',
    FRAME_ANCESTORS: 'https://*.wixsite.com https://evil.example/path javascript:alert(1)' });
  try {
    await p.ready;
    assert.match(p.output(), /Restoran baru dibuat/);
    const base = `http://127.0.0.1:${port}`;
    const csp = (await fetch(base + '/pesan')).headers.get('content-security-policy');
    assert.match(csp, /frame-ancestors 'self' https:\/\/\*\.wixsite\.com;/, 'listed Wix origin may embed the pages; invalid entries are dropped');
    assert.equal((await fetch(base + '/api/health').then((r) => r.json())).ok, true);
    const owner = await post(base, '/api/auth/login', { username: 'owner', pin: ownerPin });
    assert.equal(owner.status, 200);
    assert.equal(owner.body.staff.role, 'OWNER');
    assert.equal((await post(base, '/api/auth/login', { username: 'owner', pin: pinOf('owner') })).status, 401, 'config owner PIN is not used');
    assert.equal((await post(base, '/api/auth/login', { username: 'dina', pin: pinOf('dina') })).status, 401, 'config staff PINs are not used');
    const cfg = await fetch(base + '/api/admin/config', { headers: { Authorization: 'Bearer ' + owner.body.token } }).then((r) => r.json());
    assert.equal(cfg.tables.length, config.floors.flatMap((f) => f.zones.flatMap((z) => z.tables)).length);
    assert.equal(cfg.devices.filter((d) => d.kind === 'KDS_TV').length, 0, 'no TV tokens are created that nobody could see');
  } finally {
    p.child.kill();
    await new Promise((r) => p.child.once('exit', r));
    rmSync(dir, { recursive: true, force: true });
  }
});
