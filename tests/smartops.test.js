// TableTrack 3.0 — the four modules on one real scenario, persistence across a server restart, and a peak-hour load.
//   Table 8 orders → the kitchen flow sees the soup station overloaded and the soup at risk → the guardian raises
//   tasks → the task engine recommends a waiter → the manager assigns it → the waiter acts → the dish is cooked and
//   delivered → the insights show the task outcomes and the step times; tasks and recommendations survive a restart.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, menuIndex } from './helpers.js';
import { scanGuardian } from '../server/services/guardian.js';

let s; let sari; let rudi; let budi; let ayu; let dina; let M; let cfg;
before(async () => {
  s = await startServer();
  [sari, rudi, budi, ayu, dina] = await Promise.all(['sari', 'rudi', 'budi', 'ayu', 'dina'].map((u) => s.login(u)));
  cfg = (await s.get('/api/admin/config', dina)).body;
});
after(async () => { await s.close(); });

const R = () => s.app.db.get('SELECT * FROM restaurants');
const st = (code) => cfg.stations.find((x) => x.code === code);
const mi = (name) => cfg.menu.items.find((x) => x.name === name);
function scanIn(sec) { const db = s.app.db; db.tx(() => scanGuardian(db, R(), Date.now() + sec * 1000)); }
const COOK = { KUAH: () => budi, DAGING: () => budi, GORENGAN: () => budi, PELENGKAP: () => ayu, MINUMAN: () => ayu };

test('end to end: kitchen risk → guardian task → recommendation → manager assignment → staff action → delivery → insights; survives a restart', async () => {
  const k = st('KUAH');
  await s.post('/api/admin/stations', { id: k.id, code: k.code, name: k.name, display_group: k.display_group, ready_target_sec: k.ready_target_sec, active: true, capacity: 1 }, dina);
  const ts = mi('Tom Yum Soup');
  await s.post('/api/admin/menu-items', { id: ts.id, name: ts.name, base_price: ts.base_price, category_id: ts.category_id, station_id: ts.station_id, available: true, active: true, prep_estimate_sec: 300 }, dina);
  const g8 = await s.seatGuests('8', sari, 3); const g9 = await s.seatGuests('9', sari, 2);
  M = menuIndex((await s.get('/api/menu', g8.token)).body);
  const soup = { menu_item_id: M.item('Tom Yum Soup').id, option_ids: [M.opt('Tom Yum Soup', 'Sedang')], qty: 1, quoted_unit_price: 38000 };
  const tea = { menu_item_id: M.item('Iced Tea').id, option_ids: [M.opt('Iced Tea', 'Normal')], qty: 1, quoted_unit_price: 8000 };
  const o8 = (await s.post('/api/guest/orders', { lines: [soup, tea] }, g8.token)).body;
  await s.post('/api/guest/orders', { lines: [soup] }, g9.token);

  // Kitchen flow: the station is over capacity, the soup carries an explained priority.
  const board = (await s.get('/api/kitchen/board?group=DAPUR_PANAS', budi)).body;
  assert.equal(board.load.find((x) => x.code === 'KUAH').status, 'OVER');
  assert.ok(board.columns.waiting.every((t) => t.priority && t.priority.reasons.length));
  // Guardian: overload task for managers now; delay-risk tasks once the soups are predicted to miss the target.
  scanIn(1);
  const over = s.app.db.get(`SELECT * FROM tasks WHERE kind = 'STATION_OVERLOAD' AND state = 'OPEN'`);
  assert.ok(over, 'overload task raised');
  scanIn(330);
  const risk = s.app.db.get(`SELECT * FROM tasks WHERE kind = 'DELAY_RISK' AND order_id = ?`, o8.id);
  assert.ok(risk, 'delay-risk task for table 8');
  // Task engine: recommends the zone B waiter; the manager assigns it; the waiter acknowledges and reports back.
  const detail = (await s.get('/api/tasks/' + risk.id, dina)).body;
  assert.equal(detail.recommended.best.name, 'Sari');
  const assigned = (await s.post(`/api/tasks/${risk.id}/assign`, { version: detail.version, staff_id: detail.recommended.best.staff_id }, dina)).body;
  assert.deepEqual([assigned.assigned_name, assigned.awaiting_ack], ['Sari', true]);
  const acked = (await s.post(`/api/tasks/${risk.id}/ack`, { version: assigned.version }, sari)).body;
  const done = (await s.post(`/api/tasks/${risk.id}/done`, { version: acked.version, note: 'Dapur: kuah 3 menit lagi, tamu Meja 8 sudah dikabari' }, sari)).body;
  assert.deepEqual([done.state, done.outcome], ['DONE', 'HANDLED']);
  // The manager takes the overload task and helps at the station.
  await s.post(`/api/tasks/${over.id}/claim`, { version: over.version }, dina);
  // Kitchen cooks everything; waiter picks up and delivers table 8.
  for (const action of ['accept', 'start', 'ready']) {
    for (const it of s.app.db.all(`SELECT i.id, i.version, s.code FROM order_items i JOIN stations s ON s.id = i.station_id WHERE i.state IN ('SUBMITTED','ACKNOWLEDGED','PREPARING')`)) {
      await s.post('/api/kitchen/act', { action, items: [{ id: it.id, version: it.version }] }, COOK[it.code]());
    }
  }
  const items8 = (await s.get('/api/orders/' + o8.id, dina)).body.items;
  await s.post('/api/pickups', { items: items8.map((i) => ({ id: i.id, version: i.version })) }, sari);
  const code8 = cfg.tables.find((t) => t.label === '8').verify_code;
  assert.equal((await s.post('/api/deliveries', { item_ids: items8.map((i) => i.id), table_code: code8 }, sari)).status, 200);
  const overNow = s.app.db.get('SELECT state, outcome FROM tasks WHERE id = ?', over.id);
  assert.deepEqual([overNow.state, overNow.outcome], ['DONE', 'RESOLVED_BY_EVENT'], 'overload closed once the station emptied');
  // Insights: the response is recorded next to the measured times.
  const x = (await s.get('/api/insights?days=1', dina)).body;
  const kinds = Object.fromEntries(x.task_outcomes.map((t) => [t.kind, t]));
  assert.equal(kinds.DELAY_RISK.handled, 1);
  assert.equal(kinds.STATION_OVERLOAD.resolved_by_event, 1);
  assert.ok(x.stages.find((v) => v.key === 'prep').n >= 3);
  // Audit trail for every decision.
  for (const a of ['task.assign', 'task.ack', 'task.done', 'task.claim']) assert.ok(s.app.db.get('SELECT 1 FROM audit_log WHERE action = ?', a), a);
  // Restart: open work and history are still there.
  const g7 = await s.seatGuests('7', sari, 2);
  await s.post('/api/guest/assistance', { kind: 'CUTLERY' }, g7.token);
  const openBefore = s.app.db.all(`SELECT id FROM tasks WHERE state IN ('OPEN','CLAIMED')`).map((r) => r.id).sort();
  const recBefore = s.app.db.get('SELECT count(*) AS n FROM ops_recommendations').n;
  await s.restart();
  const sari2 = await s.login('sari');
  const after = (await s.get('/api/waiter/board?scope=all', sari2)).body.tasks.map((t) => t.id);
  assert.ok(openBefore.every((id) => after.includes(id) || s.app.db.get('SELECT eligible_role FROM tasks WHERE id = ?', id).eligible_role === 'MANAGER'), 'open tasks survive a restart');
  assert.equal(s.app.db.get('SELECT count(*) AS n FROM ops_recommendations').n, recBefore);
  assert.equal(s.app.db.get('SELECT count(*) AS n FROM task_events WHERE task_id = ?', risk.id).n >= 4, true);
});

test('peak-hour load: every free table orders at once (3 rounds) while screens refresh — every response correct and fast enough', async () => {
  const dina2 = await s.login('dina'); const budi2 = await s.login('budi'); const sari2 = await s.login('sari'); const rudi2 = await s.login('rudi');
  const labels = ['1', '2', '3', '4', '5', '6', '10', '11', '12'];
  const seated = [];
  for (const l of labels) {
    const t = cfg.tables.find((x) => x.label === l);
    const cur = s.app.db.get('SELECT occupancy FROM dining_tables WHERE id = ?', t.id).occupancy;
    if (cur !== 'VACANT') continue;
    seated.push(await s.seatGuests(l, Number(l) <= 6 ? rudi2 : sari2, 4));
  }
  const soup = { menu_item_id: M.item('Tom Yum Soup').id, option_ids: [M.opt('Tom Yum Soup', 'Sedang')], qty: 1, quoted_unit_price: 38000 };
  const tea = { menu_item_id: M.item('Iced Tea').id, option_ids: [M.opt('Iced Tea', 'Normal')], qty: 2, quoted_unit_price: 8000 };
  const water = { menu_item_id: M.item('Mineral Water').id, option_ids: [], qty: 1, quoted_unit_price: 6000 };
  const times = [];
  const timed = async (p) => { const t0 = performance.now(); const r = await p; times.push(performance.now() - t0); return r; };
  const started = performance.now();
  // Three rounds: every table orders, while kitchen, waiter and manager screens reload in parallel.
  for (let round = 0; round < 3; round++) {
    const res = await Promise.all([
      ...seated.map((g, i) => timed(s.post('/api/guest/orders', { lines: [[soup, tea], [water], [soup, water]][(i + round) % 3] }, g.token))),
      timed(s.get('/api/kitchen/board?group=DAPUR_PANAS', budi2)), timed(s.get('/api/waiter/board?scope=all', sari2)), timed(s.get('/api/manager/ops', dina2)),
      timed(s.get('/api/waiter/board', rudi2)), timed(s.get('/api/kitchen/board?group=BAR_PELENGKAP', budi2)),
    ]);
    assert.ok(res.every((r) => r.status === 200 || r.status === 201), JSON.stringify(res.filter((r) => r.status >= 300).map((r) => r.body)));
  }
  const db = s.app.db;
  const t0 = performance.now(); db.tx(() => scanGuardian(db, R(), Date.now() + 400_000)); const scanMs = performance.now() - t0;
  const total = performance.now() - started;
  const sorted = [...times].sort((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)];
  console.log(`load: ${seated.length} tables × 3 rounds, ${times.length} requests in ${Math.round(total)} ms; p95 ${Math.round(p95)} ms; guardian scan ${Math.round(scanMs)} ms`);
  assert.ok(p95 < 1500, `p95 ${p95} ms`);
  assert.ok(scanMs < 1500, `scan ${scanMs} ms`);
  const orders = db.get(`SELECT count(*) AS n FROM orders`).n;
  assert.ok(orders >= seated.length * 3, 'every order stored');
  assert.equal(db.get(`SELECT count(*) AS n FROM (SELECT subject_key FROM tasks GROUP BY restaurant_id, subject_key HAVING count(*) > 1)`).n, 0, 'no duplicate tasks');
});
