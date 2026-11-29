// Test harness: a real server on a random port with a fresh SQLite file seeded from the dev config.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../scripts/seed.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const config = JSON.parse(readFileSync(join(root, 'config', 'restaurant.dev.json'), 'utf8'));
export const pinOf = (username) => config.staff.find((s) => s.username === username).pin;

export async function startServer() {
  const dir = mkdtempSync(join(tmpdir(), 'tabletrack-test-'));
  const dbPath = join(dir, 'test.db');
  const sdb = openDb(dbPath);
  sdb.migrate();
  const seeded = seed(sdb, config);
  sdb.close();
  let app = createApp({ dbPath, tickMs: 0, quiet: true });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  /** Stop the server process state completely and start a new one on the same database file and port. */
  async function restart() {
    await app.close();
    app = createApp({ dbPath, tickMs: 0, quiet: true });
    await new Promise((r) => app.server.listen(port, '127.0.0.1', r));
    return app;
  }

  async function call(method, path, { token, body, key } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (method === 'POST') headers['Idempotency-Key'] = key || 'k' + randomUUID().replace(/-/g, '');
    // A keep-alive socket left over from a restarted server fails once with ECONNRESET. Like the browser
    // client, retry once; POSTs keep the same Idempotency-Key so a retry can never apply twice.
    let res;
    for (let attempt = 0; ; attempt++) {
      try { res = await fetch(base + path, { method, headers, body: method === 'POST' ? JSON.stringify(body || {}) : undefined }); break; }
      catch (e) { if (attempt === 0 && e.cause?.code === 'ECONNRESET') continue; throw new Error(`${method} ${path}: ${e.cause?.code || e.message}`); }
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  }
  const get = (path, token) => call('GET', path, { token });
  const post = (path, body, token, key) => call('POST', path, { token, body, key });

  async function login(username) {
    const r = await post('/api/auth/login', { username, pin: pinOf(username), device_key: 'dev-' + username + '-0000000000000000' });
    if (r.status !== 200) throw new Error(`login ${username}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.token;
  }

  /** Waiter opens a table, guest scans its QR link. Returns { token (guest), sessionId }. */
  async function seatGuests(label, waiterToken, guests = 2) {
    const tableId = seeded.tables[label];
    const open = await post(`/api/tables/${tableId}/open`, { guests }, waiterToken);
    if (open.status !== 200) throw new Error(`open table ${label}: ${open.status} ${JSON.stringify(open.body)}`);
    const q = new URL('http://x' + seeded.links[label].guest_link).searchParams;
    const join = await post('/api/guest/join', { table_id: q.get('t'), v: q.get('v'), sig: q.get('k') });
    if (join.status !== 200) throw new Error(`join ${label}: ${join.status} ${JSON.stringify(join.body)}`);
    return { token: join.body.token, sessionId: join.body.session_id, tableId };
  }

  /** Live event stream (Server-Sent Events) as the browser pages use it. */
  function stream(token) {
    const ctrl = new AbortController();
    const events = [];
    const waiters = [];
    const ready = (async () => {
      const res = await fetch(base + '/api/stream', { headers: { Authorization: 'Bearer ' + token }, signal: ctrl.signal });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, i); buf = buf.slice(i + 2);
              const ev = /^event: (.+)$/m.exec(block)?.[1];
              const data = /^data: (.+)$/m.exec(block)?.[1];
              if (!ev || !data) continue;
              const e = { event: ev, ...JSON.parse(data) };
              events.push(e);
              for (const w of [...waiters]) if (w.pred(e)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(e); }
            }
          }
        } catch { /* aborted */ }
      })();
    })();
    const next = (pred, ms = 2000) => {
      const hit = events.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => { if (waiters.includes(w)) { waiters.splice(waiters.indexOf(w), 1); reject(new Error('no matching event')); } }, ms);
      });
    };
    return { ready, events, next, close: () => ctrl.abort() };
  }

  const close = async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); };
  return { get app() { return app; }, base, seeded, call, get, post, login, seatGuests, stream, restart, close, dbPath };
}

/** Menu item and option ids by name, from the menu API. */
export function menuIndex(menu) {
  const item = (name) => menu.items.find((m) => m.name === name);
  const opt = (itemName, optName) => item(itemName).groups.flatMap((g) => g.options).find((o) => o.name === optName).id;
  return { item, opt };
}
