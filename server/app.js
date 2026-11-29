// HTTP application: routes, authentication, idempotency and static pages.
import { createServer } from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { Router, HttpError, bad, readJson, sendJson, serveStatic, forbidden } from './http.js';
import { Hub } from './events.js';
import { sha256 } from './auth.js';
import { uid, now, audit, requireStaff, requireGuest, loadMenu, restaurantOf, isManager } from './core.js';
import { resolveActor, checkPin, login, logout, heartbeat } from './services/access.js';
import { createOrder, orderView, sessionBill } from './services/orders.js';
import * as items from './services/items.js';
import * as tables from './services/tables.js';
import * as views from './services/views.js';
import * as admin from './services/admin.js';
import { serviceRecap } from './services/reports.js';
import { taskAction, taskDetail, openTasksFor, syncSourceTasks, staffWorkload } from './services/guardian.js';
import { setPin } from './services/kitchenflow.js';
import * as insights from './services/insights.js';
import { actOnIncident, incidentDetail, createIncident } from './services/incidents.js';
import { tick } from './ticker.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PAGES = { '/': 'index.html', '/pesan': 'guest.html', '/pelayan': 'waiter.html', '/dapur': 'kitchen.html', '/tv': 'kds.html', '/manajer': 'manager.html', '/kasir': 'manager.html' };
// Pages may only be shown inside other sites listed in FRAME_ANCESTORS (e.g. a Wix site); none by default.
const FRAME_ANCESTORS = (process.env.FRAME_ANCESTORS || '').split(/\s+/).filter((s) => /^https:\/\/(\*\.)?[a-z0-9.-]+$/i.test(s));
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; "
  + `frame-ancestors ${FRAME_ANCESTORS.length ? "'self' " + FRAME_ANCESTORS.join(' ') : "'none'"}; base-uri 'none'; form-action 'self'`;

/** Behind a hosting proxy (TRUST_PROXY=1) the visitor's address is the first X-Forwarded-For entry. */
const clientIp = (req) => (process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-for']
  ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.socket.remoteAddress);

export function createApp({ dbPath, tickMs = 5000, quiet = false } = {}) {
  const db = openDb(dbPath);
  db.migrate();
  db.hub = new Hub();
  const r = new Router();
  const limits = new Map();

  const limit = (key, max, windowMs) => {
    const at = now();
    const e = limits.get(key) || { n: 0, start: at };
    if (at - e.start > windowMs) { e.n = 0; e.start = at; }
    e.n++; limits.set(key, e);
    if (e.n > max) throw new HttpError(429, 'RATE_LIMITED', 'Terlalu banyak percobaan. Tunggu sebentar.');
  };

  /** Run a state-changing handler exactly once per (actor, Idempotency-Key). Retries get the stored response. */
  const idem = (ctx, fn) => {
    const key = ctx.req.headers['idempotency-key'];
    if (!key || !/^[A-Za-z0-9_-]{8,100}$/.test(key)) throw bad('IDEMPOTENCY_KEY_REQUIRED', 'Permintaan tanpa ID unik ditolak.');
    const a = ctx.actor;
    const scope = a.type === 'guest' ? 'session:' + a.session_id : a.type + ':' + (a.id || 'anon');
    const hash = sha256(ctx.req.method + ' ' + ctx.path + ' ' + JSON.stringify(ctx.body ?? {}));
    return db.tx(() => {
      const row = db.get('SELECT * FROM idempotency_keys WHERE scope = ? AND key = ?', scope, key);
      if (row) {
        if (row.request_hash !== hash) throw new HttpError(422, 'IDEMPOTENCY_KEY_REUSED', 'ID permintaan sudah dipakai untuk permintaan lain.');
        return { status: row.status_code, body: { ...JSON.parse(row.response_json), replayed: true } };
      }
      const out = fn(key);
      // Mirrored tasks (requests, sold-out follow-ups, cleaning, missing-item checks) follow every change at once.
      if (a?.restaurant_id) syncSourceTasks(db, a.restaurant_id);
      const res = out && out.status ? out : { status: 200, body: out };
      db.run('INSERT INTO idempotency_keys (scope, key, request_hash, status_code, response_json, created_at) VALUES (?,?,?,?,?,?)',
        scope, key, hash, res.status, JSON.stringify(res.body), now());
      return res;
    });
  };
  const staffPin = (ctx, pin) => {
    if (!pin) throw bad('PIN_REQUIRED', 'Masukkan PIN Anda.');
    const ok = checkPin(db, ctx.actor.id, String(pin));
    if (!ok) throw new HttpError(401, 'PIN_INVALID', 'PIN salah.');
    return true;
  };

  // ---------------------------------------------------------------- public and session
  r.get('/api/health', () => ({ ok: true, server_now: now() }));
  r.post('/api/auth/login', (c) => { limit('login:' + c.ip, 30, 60_000); return login(db, c.body); });
  r.post('/api/auth/logout', (c) => { requireStaff(c.actor); logout(db, c.req); return { ok: true }; });
  r.get('/api/auth/me', (c) => {
    if (!c.actor) throw new HttpError(401, 'AUTH_REQUIRED', 'Silakan masuk.');
    const rest = restaurantOf(db, c.actor.restaurant_id);
    const base = { type: c.actor.type, restaurant: rest.name, mode: rest.mode, server_now: now() };
    if (c.actor.type === 'staff') return { ...base, id: c.actor.id, name: c.actor.display_name, role: c.actor.role, zone_id: c.actor.zone_id, stations: c.actor.stations ? [...c.actor.stations] : null };
    if (c.actor.type === 'device') return { ...base, id: c.actor.id, kind: c.actor.kind, display_group: c.actor.display_group };
    return { ...base, session_id: c.actor.session_id };
  });
  r.post('/api/devices/heartbeat', (c) => { if (!c.actor || c.actor.type === 'guest') throw forbidden(); return heartbeat(db, c.actor); });
  r.get('/api/menu', (c) => {
    if (!c.actor) throw new HttpError(401, 'AUTH_REQUIRED', 'Pindai QR di meja untuk melihat menu.');
    const rest = restaurantOf(db, c.actor.restaurant_id);
    return { server_now: now(), rounding_unit: rest.rounding_unit, ...loadMenu(db, rest.id, { forGuests: true }) };
  });

  // ---------------------------------------------------------------- guest
  r.post('/api/guest/join', (c) => { limit('join:' + c.ip, 40, 60_000); return tables.guestJoin(db, c.body); });
  r.get('/api/guest/view', (c) => views.guestView(db, requireGuest(c.actor)));
  r.get('/api/guest/requests/:key', (c) => {
    requireGuest(c.actor);
    const o = db.get('SELECT id FROM orders WHERE session_id = ? AND request_id = ?', c.actor.session_id, c.params.key);
    return o ? { found: true, order: orderView(db, o.id) } : { found: false };
  });
  r.post('/api/guest/orders', (c) => {
    requireGuest(c.actor);
    return idem(c, (key) => ({ status: 201, body: createOrder(db, c.actor, { lines: c.body.lines, confirmDuplicate: !!c.body.confirm_duplicate, requestId: key }) }));
  });
  r.post('/api/guest/items/:id/cancel', (c) => { requireGuest(c.actor); return idem(c, (key) => items.cancelItem(db, c.actor, { item_id: c.params.id, version: c.body.version }, key)); });
  r.post('/api/guest/assistance', (c) => { requireGuest(c.actor); return idem(c, () => tables.createRequest(db, c.actor, c.body)); });
  r.post('/api/guest/report-missing', (c) => {
    requireGuest(c.actor);
    if (!['ACTIVE', 'BILL_REQUESTED'].includes(c.actor.session_state)) throw new HttpError(409, 'SESSION_CLOSED', 'Sesi sudah ditutup. Sampaikan ke pelayan atau kasir.');
    return idem(c, (key) => items.reportMissing(db, c.actor, c.body, key));
  });

  // ---------------------------------------------------------------- kitchen
  const kitchenReader = (c) => {
    if (c.actor?.type === 'device' && c.actor.kind === 'KDS_TV') return c.actor;
    return requireStaff(c.actor, 'COOK');
  };
  r.get('/api/kitchen/board', (c) => views.kitchenBoard(db, kitchenReader(c), { group: c.query.get('group'), station: c.query.get('station') }));
  r.post('/api/kitchen/act', (c) => { requireStaff(c.actor, 'COOK'); return idem(c, (key) => ({ results: items.kitchenAct(db, c.actor, c.body, key) })); });
  r.post('/api/kitchen/unavailable', (c) => { requireStaff(c.actor, 'COOK'); return idem(c, (key) => items.reportUnavailable(db, c.actor, c.body, key)); });
  r.post('/api/kitchen/pin', (c) => { requireStaff(c.actor, 'COOK'); return idem(c, () => setPin(db, c.actor, c.body)); });
  r.post('/api/kitchen/problem', (c) => {
    requireStaff(c.actor, 'COOK', 'WAITER');
    const KINDS = { EQUIPMENT: 'Peralatan rusak', INGREDIENT: 'Bahan bermasalah', DEVICE: 'Perangkat bermasalah', SAFETY: 'Keamanan / kebersihan', INCORRECT_INSTRUCTION: 'Instruksi pesanan tidak jelas', OTHER: 'Lainnya' };
    const kind = KINDS[c.body.kind] ? c.body.kind : null;
    if (!kind) throw bad('KIND_REQUIRED', 'Pilih jenis masalah.');
    const note = String(c.body.note || '').trim();
    if (note.length < 5) throw bad('NOTE_REQUIRED', 'Jelaskan masalahnya (minimal 5 karakter).');
    return idem(c, () => {
      let it = null;
      if (c.body.item_id) it = items.getItem(db, c.actor, c.body.item_id);
      const st = c.body.station_code ? db.get('SELECT * FROM stations WHERE restaurant_id = ? AND code = ?', c.actor.restaurant_id, c.body.station_code) : null;
      const inc = createIncident(db, c.actor, { kind: it ? 'ORDER_PROBLEM' : 'KITCHEN_PROBLEM', severity: kind === 'SAFETY' || kind === 'EQUIPMENT' ? 'HIGH' : 'MEDIUM',
        subjectKey: uid(), title: `${KINDS[kind]}${st ? ' · ' + st.name : ''}${it ? ' · Meja ' + it.table_label + ' ' + it.name_snapshot : ''}`,
        detail: `${note} — dilaporkan ${c.actor.display_name}`, stationId: st?.id || it?.station_id || null, itemId: it?.id || null, orderId: it?.order_id || null, tableId: it?.table_id || null });
      return { incident_no: inc.display_no, id: inc.id };
    });
  });
  r.post('/api/kitchen/call-manager', (c) => {
    requireStaff(c.actor, 'COOK');
    return idem(c, () => {
      const st = c.body.station_code ? db.get('SELECT * FROM stations WHERE restaurant_id = ? AND code = ?', c.actor.restaurant_id, c.body.station_code) : null;
      const subjectKey = 'assist:' + (st?.id || c.actor.id);
      const existing = db.get(`SELECT id FROM incidents WHERE kind = 'MANAGER_ASSIST' AND subject_key = ? AND state <> 'RESOLVED'`, subjectKey);
      const inc = createIncident(db, c.actor, { kind: 'MANAGER_ASSIST', severity: 'HIGH', subjectKey,
        title: `Dapur memanggil manajer${st ? ' · ' + st.name : ''}`, detail: (String(c.body.note || '').trim() || 'Tanpa catatan') + ` — ${c.actor.display_name}`, stationId: st?.id || null });
      return { incident_no: inc.display_no, id: inc.id, already_open: !!existing };
    });
  });
  r.post('/api/menu/:id/availability', (c) => { requireStaff(c.actor, 'COOK'); return idem(c, () => admin.setAvailability(db, c.actor, c.params.id, c.body)); });

  // ---------------------------------------------------------------- waiter
  r.get('/api/waiter/board', (c) => views.waiterBoard(db, requireStaff(c.actor, 'WAITER'), { scope: c.query.get('scope') === 'all' ? 'all' : 'mine' }));
  r.get('/api/tables/:id/sheet', (c) => views.tableSheet(db, requireStaff(c.actor, 'WAITER', 'CASHIER'), c.params.id));
  r.post('/api/tables/:id/open', (c) => { requireStaff(c.actor, 'WAITER'); return idem(c, () => tables.openTable(db, c.actor, c.params.id, c.body)); });
  r.post('/api/tables/:id/close', (c) => {
    requireStaff(c.actor, 'WAITER');
    const pinVerified = isManager(c.actor) && c.body.override_reason && c.body.pin ? staffPin(c, c.body.pin) : false;
    return idem(c, () => tables.closeTable(db, c.actor, c.params.id, c.body, { pinVerified }));
  });
  r.post('/api/tables/:id/cleaned', (c) => { requireStaff(c.actor, 'WAITER'); return idem(c, () => tables.tableCleaned(db, c.actor, c.params.id)); });
  r.post('/api/tables/:id/extend', (c) => { requireStaff(c.actor, 'WAITER'); return idem(c, () => tables.extendSession(db, c.actor, c.params.id, c.body)); });
  r.post('/api/staff-orders', (c) => {
    requireStaff(c.actor, 'WAITER');
    return idem(c, (key) => ({ status: 201, body: createOrder(db, c.actor, { sessionId: c.body.session_id, lines: c.body.lines, confirmDuplicate: !!c.body.confirm_duplicate, requestId: key }) }));
  });
  r.post('/api/pickups', (c) => { requireStaff(c.actor, 'WAITER'); return idem(c, (key) => ({ results: items.pickup(db, c.actor, c.body.items, key) })); });
  r.post('/api/pickups/return', (c) => { requireStaff(c.actor, 'WAITER'); return idem(c, (key) => items.returnToPass(db, c.actor, c.body, key)); });
  r.post('/api/deliveries', (c) => {
    requireStaff(c.actor, 'WAITER');
    const pinVerified = c.body.manual ? staffPin(c, c.body.manual.pin) : false;
    try {
      return idem(c, (key) => items.deliver(db, c.actor, { item_ids: c.body.item_ids, table_code: c.body.table_code, table_qr: c.body.table_qr, manual: c.body.manual }, { requestId: key, pinVerified }));
    } catch (e) {
      if (e instanceof HttpError && e.code === 'TABLE_MISMATCH') {
        db.tx(() => audit(db, c.actor, 'delivery.mismatch', 'dining_table', null, { after: e.extra, reason: e.message }));
      }
      if (e instanceof HttpError && e.code === 'QR_INVALID') {
        db.tx(() => audit(db, c.actor, 'delivery.qr_invalid', 'dining_table', null, { reason: e.message }));
      }
      throw e;
    }
  });
  r.post('/api/assistance/:id/:action', (c) => {
    requireStaff(c.actor, 'WAITER');
    if (!['ack', 'done'].includes(c.params.action)) throw bad('UNKNOWN_ACTION', 'Aksi tidak dikenal.');
    return idem(c, () => tables.updateRequest(db, c.actor, c.params.id, c.params.action));
  });
  // Guardian tasks. Waiters see their zone's tasks (or all with scope=all) plus their own; managers see all.
  r.get('/api/tasks', (c) => {
    const a = requireStaff(c.actor, 'WAITER');
    const me = db.get('SELECT zone_id FROM staff WHERE id = ?', a.id);
    return { server_now: now(), tasks: openTasksFor(db, a, { zoneId: me?.zone_id || null, scope: c.query.get('scope') === 'all' ? 'all' : 'mine' }) };
  });
  r.get('/api/tasks/:id', (c) => taskDetail(db, requireStaff(c.actor, 'WAITER'), c.params.id));
  r.post('/api/tasks/:id/:action', (c) => {
    requireStaff(c.actor, 'WAITER');
    if (!['claim', 'release', 'ack', 'done', 'escalate', 'assign', 'priority', 'cancel'].includes(c.params.action)) throw bad('UNKNOWN_ACTION', 'Aksi tidak dikenal.');
    return idem(c, () => taskAction(db, c.actor, c.params.id, c.params.action, c.body));
  });
  r.get('/api/staff/workload', (c) => staffWorkload(db, requireStaff(c.actor, 'MANAGER')));
  r.post('/api/items/:id/cancel', (c) => { requireStaff(c.actor, 'WAITER'); return idem(c, (key) => items.cancelItem(db, c.actor, { item_id: c.params.id, version: c.body.version, reason: c.body.reason }, key)); });
  r.post('/api/items/:id/followup-done', (c) => { requireStaff(c.actor, 'WAITER'); return idem(c, (key) => items.followupDone(db, c.actor, { item_id: c.params.id }, key)); });
  r.post('/api/items/:id/void', (c) => {
    requireStaff(c.actor, 'MANAGER');
    staffPin(c, c.body.pin);
    return idem(c, (key) => items.voidItem(db, c.actor, { item_id: c.params.id, version: c.body.version, reason: c.body.reason }, key));
  });
  r.post('/api/items/:id/resolve-dispute', (c) => {
    requireStaff(c.actor, 'MANAGER');
    staffPin(c, c.body.pin);
    return idem(c, (key) => items.resolveDispute(db, c.actor, { item_id: c.params.id, decision: c.body.decision, note: c.body.note }, key));
  });

  // ---------------------------------------------------------------- manager and cashier
  r.get('/api/manager/ops', (c) => views.managerOps(db, requireStaff(c.actor, 'MANAGER')));
  r.get('/api/reports/service', (c) => serviceRecap(db, requireStaff(c.actor, 'MANAGER'), { date: c.query.get('date'), from: c.query.get('from'), to: c.query.get('to') }));
  // Operational intelligence: computing the insights also stores the recommendations they produce (deduplicated per window).
  r.get('/api/insights', (c) => {
    const a = requireStaff(c.actor, 'MANAGER');
    return db.tx(() => insights.operationalInsights(db, a, { date: c.query.get('date'), days: c.query.get('days'), from: c.query.get('from'), to: c.query.get('to') }));
  });
  r.post('/api/insights/recommendations/:id/:action', (c) => { requireStaff(c.actor, 'MANAGER'); return idem(c, () => insights.actOnRecommendation(db, c.actor, c.params.id, c.params.action, c.body)); });
  r.get('/api/interventions', (c) => insights.listInterventions(db, requireStaff(c.actor, 'MANAGER')));
  r.post('/api/interventions', (c) => { requireStaff(c.actor, 'MANAGER'); return idem(c, () => insights.createIntervention(db, c.actor, c.body)); });
  r.post('/api/interventions/:id/end', (c) => { requireStaff(c.actor, 'MANAGER'); return idem(c, () => insights.endIntervention(db, c.actor, c.params.id)); });
  r.get('/api/incidents/:id', (c) => incidentDetail(db, requireStaff(c.actor, 'MANAGER'), c.params.id));
  r.post('/api/incidents/:id/act', (c) => { requireStaff(c.actor, 'WAITER', 'COOK', 'CASHIER'); return idem(c, () => actOnIncident(db, c.actor, c.params.id, c.body)); });
  r.get('/api/bills/open', (c) => views.openBills(db, requireStaff(c.actor, 'CASHIER')));
  r.get('/api/orders', (c) => views.orderHistory(db, requireStaff(c.actor, 'CASHIER'), { date: c.query.get('date'), table: c.query.get('table'), status: c.query.get('status') }));
  r.get('/api/orders/:id', (c) => views.orderDetail(db, requireStaff(c.actor, 'CASHIER'), c.params.id));
  r.get('/api/sessions/:id/bill', (c) => {
    requireStaff(c.actor, 'CASHIER', 'WAITER');
    tables.assertWaiterCanSeeSession(db, c.actor, c.params.id);
    return { ...sessionBill(db, c.params.id), payments: db.all(`SELECT p.*, s.display_name AS recorded_by_name FROM payments p JOIN staff s ON s.id = p.recorded_by WHERE p.session_id = ? ORDER BY p.recorded_at`, c.params.id) };
  });
  r.post('/api/sessions/:id/payments', (c) => { requireStaff(c.actor, 'CASHIER'); return idem(c, () => tables.recordPayment(db, c.actor, c.params.id, c.body)); });
  r.post('/api/payments/:id/void', (c) => { requireStaff(c.actor, 'MANAGER'); staffPin(c, c.body.pin); return idem(c, () => tables.voidPayment(db, c.actor, c.params.id, c.body)); });

  // ---------------------------------------------------------------- configuration
  r.get('/api/admin/config', (c) => admin.getConfig(db, requireStaff(c.actor, 'MANAGER')));
  r.get('/api/admin/audit', (c) => admin.auditList(db, requireStaff(c.actor, 'MANAGER'), { limit: Number(c.query.get('limit')) || 100, before: Number(c.query.get('before')) || null, action: c.query.get('action') }));
  const saveRoute = (path, fn, role = 'MANAGER') => r.post(path, (c) => { requireStaff(c.actor, role); return idem(c, () => fn(db, c.actor, c.body)); });
  saveRoute('/api/admin/settings', admin.saveSettings);
  saveRoute('/api/admin/stations', admin.saveStation);
  saveRoute('/api/admin/categories', admin.saveCategory);
  saveRoute('/api/admin/menu-items', admin.saveMenuItem);
  saveRoute('/api/admin/option-groups', admin.saveOptionGroup);
  saveRoute('/api/admin/options', admin.saveOption);
  saveRoute('/api/admin/tables', admin.saveTable);
  saveRoute('/api/admin/staff', admin.saveStaff);
  saveRoute('/api/admin/devices', admin.createKdsDevice);
  r.post('/api/admin/option-groups/:id/delete', (c) => { requireStaff(c.actor, 'MANAGER'); return idem(c, () => admin.deleteOptionGroup(db, c.actor, c.params.id)); });
  r.post('/api/admin/tables/:id/rotate', (c) => { requireStaff(c.actor, 'MANAGER'); return idem(c, () => admin.rotateTableCode(db, c.actor, c.params.id)); });
  r.post('/api/admin/devices/:id/revoke', (c) => { requireStaff(c.actor, 'MANAGER'); return idem(c, () => admin.revokeDevice(db, c.actor, c.params.id)); });

  // ---------------------------------------------------------------- live stream
  const streamHandler = (c) => {
    if (!c.actor) throw new HttpError(401, 'AUTH_REQUIRED', 'Silakan masuk.');
    db.hub.attach(db, c.req, c.res, c.actor);
    return undefined;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (path.startsWith('/api/')) {
        const m = path === '/api/stream' && req.method === 'GET' ? { handler: streamHandler, params: {} } : r.match(req.method, path);
        if (!m) throw new HttpError(404, 'NOT_FOUND', 'Alamat API tidak dikenal.');
        const body = req.method === 'POST' ? await readJson(req) : {};
        const ctx = { db, req, res, path, params: m.params, query: url.searchParams, body, ip: clientIp(req) };
        ctx.actor = resolveActor(db, req);
        const out = m.handler(ctx);
        if (out === undefined) return; // streaming
        const status = out && out.status && out.body !== undefined ? out.status : 200;
        sendJson(res, status, out && out.status && out.body !== undefined ? out.body : out);
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Metode tidak didukung.');
      const page = PAGES[path];
      if (page) res.setHeader('Content-Security-Policy', CSP);
      const ok = await serveStatic(res, [['/shared/', join(root, 'shared')], ['/', join(root, 'public')]], page ? '/' + page : path);
      if (!ok) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Halaman tidak ditemukan.'); }
    } catch (e) {
      if (e instanceof HttpError) { sendJson(res, e.status, { error: { code: e.code, message: e.message, ...e.extra } }); return; }
      if (!quiet) console.error(e);
      if (!res.headersSent) sendJson(res, 500, { error: { code: 'SERVER_ERROR', message: 'Terjadi kesalahan di server. Tidak ada perubahan yang disimpan.' } });
    }
  });

  const timer = tickMs ? setInterval(() => { try { tick(db); } catch (e) { if (!quiet) console.error('tick failed', e); } }, tickMs) : null;
  timer?.unref?.();
  return {
    server, db, tick: () => tick(db),
    close: () => new Promise((resolveClose) => {
      clearInterval(timer);
      db.hub.closeAll();
      server.close(() => { db.close(); resolveClose(); });
      server.closeIdleConnections();
    }),
  };
}
