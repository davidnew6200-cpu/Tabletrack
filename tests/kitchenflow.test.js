// TableTrack 3.0 Milestone 2 — Smart Kitchen Flow: explainable priority score, estimates, station workload,
// serving courses, cook pins, kitchen alerts, overload and delay-risk tasks, simultaneous orders.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, menuIndex } from './helpers.js';
import { kitchenState, estimates, DEFAULT_WEIGHTS } from '../server/services/kitchenflow.js';
import { scanGuardian } from '../server/services/guardian.js';
import { randomUUID } from 'node:crypto';

let s; let sari; let rudi; let budi; let ayu; let dina; let M; let cfg;
before(async () => {
  s = await startServer();
  [sari, rudi, budi, ayu, dina] = await Promise.all(['sari', 'rudi', 'budi', 'ayu', 'dina'].map((u) => s.login(u)));
  cfg = (await s.get('/api/admin/config', dina)).body;
});
after(async () => { await s.close(); });

const R = () => s.app.db.get('SELECT * FROM restaurants');
const station = (code) => cfg.stations.find((x) => x.code === code);
const menuItem = (name) => cfg.menu.items.find((x) => x.name === name);
const soup = () => ({ menu_item_id: M.item('Tom Yum Soup').id, option_ids: [M.opt('Tom Yum Soup', 'Sedang')], qty: 1, quoted_unit_price: 38000 });
const beef = () => ({ menu_item_id: M.item('Beef Slice').id, option_ids: [M.opt('Beef Slice', 'Regular')], qty: 1, quoted_unit_price: 48000 });
const tea = () => ({ menu_item_id: M.item('Iced Tea').id, option_ids: [M.opt('Iced Tea', 'Normal')], qty: 1, quoted_unit_price: 8000 });
async function order(label, lines) {
  const g = await s.seatGuests(label, Number(label) <= 6 ? rudi : sari, 2);
  if (!M) M = menuIndex((await s.get('/api/menu', g.token)).body);
  const o = await s.post('/api/guest/orders', { lines: lines() }, g.token);
  assert.equal(o.status, 201, JSON.stringify(o.body));
  return { g, o: o.body };
}
const saveStation = (code, extra) => { const st = station(code); return s.post('/api/admin/stations', { id: st.id, code: st.code, name: st.name, display_group: st.display_group, ready_target_sec: st.ready_target_sec, active: true, ...extra }, dina); };
const saveItem = (name, extra) => { const m = menuItem(name); return s.post('/api/admin/menu-items', { id: m.id, name: m.name, base_price: m.base_price, category_id: m.category_id, station_id: m.station_id, available: true, active: true, ...extra }, dina); };
const kstate = (secAhead = 0) => kitchenState(s.app.db, R(), Date.now() + secAhead * 1000);
const itemOf = (st, id) => st.items.find((i) => i.id === id);
function scanIn(sec) { const db = s.app.db; db.tx(() => scanGuardian(db, R(), Date.now() + sec * 1000)); }

test('priority score follows the documented formula, with every part explained', async () => {
  assert.equal((await saveStation('KUAH', { capacity: 2 })).status, 200);
  assert.equal((await saveItem('Tom Yum Soup', { prep_estimate_sec: 300 })).status, 200);
  const { o } = await order('7', () => [soup()]);
  const id = o.items[0].id;
  const T0 = s.app.db.get('SELECT submitted_at FROM orders WHERE id = ?', o.id).submitted_at;
  const st = kitchenState(s.app.db, R(), T0 + 360_000); // 6 minutes after the order, Kuah target 10 minutes
  const p = itemOf(st, id).priority;
  // age 360/600 = 0.6 · risk (360 + 300 − 600)/600 = 0.1 · queue 1 open / capacity 2 = 0.5 · no dependency
  assert.deepEqual(p.parts, { age: 0.6, risk: 0.1, queue: 0.5, dep: 0 });
  assert.equal(p.score, Math.round((DEFAULT_WEIGHTS.age * 0.6 + DEFAULT_WEIGHTS.risk * 0.1 + DEFAULT_WEIGHTS.queue * 0.5) * 100) / 100);
  assert.equal(p.score, 1);
  assert.deepEqual([p.level, p.at_risk, p.estimate.source, p.remaining_sec], ['HIGH', true, 'configured', 300]);
  assert.ok(p.reasons.includes('60% target terpakai'));
  assert.ok(p.reasons.some((x) => x.startsWith('perkiraan masak 5:00 lagi (estimasi manajer)')));
  assert.ok(p.reasons.some((x) => x.startsWith('diperkirakan lewat target 1:00')));
  const L = st.load.find((x) => x.code === 'KUAH');
  assert.deepEqual([L.open, L.capacity, L.ratio, L.status, L.est_work_sec], [1, 2, 0.5, 'OK', 300]);
  // The weights are configurable and validated.
  assert.equal((await s.post('/api/admin/settings', { priority_weights: { age: 9 } }, dina)).status, 400);
  assert.equal((await s.post('/api/admin/settings', { priority_weights: { age: 2, risk: 0, queue: 0, dep: 0 } }, dina)).status, 200);
  assert.equal(itemOf(kitchenState(s.app.db, R(), T0 + 360_000), id).priority.score, 1.2, '2 × 0.6');
  await s.post('/api/admin/settings', { priority_weights: DEFAULT_WEIGHTS }, dina);
});

test('estimates: history median after 20 dishes, else the configured estimate, else none (and the screen says so)', async () => {
  const { o } = await order('8', () => [soup(), tea()]);
  const soupId = o.items.find((i) => i.name === 'Tom Yum Soup').id;
  const teaId = o.items.find((i) => i.name === 'Iced Tea').id;
  let st = kstate();
  assert.equal(itemOf(st, soupId).priority.estimate.source, 'configured');
  const t = itemOf(st, teaId).priority;
  assert.deepEqual([t.estimate, t.remaining_sec, t.parts.risk], [null, null, 0], 'no estimate, so no risk term');
  assert.ok(t.reasons.includes('belum ada estimasi waktu masak'));
  // 20 finished soups in the last 14 days, 7 minutes each from start to ready.
  const at = Date.now() - 3600_000;
  for (let k = 0; k < 20; k++) {
    s.app.db.run(`INSERT INTO order_items (id, order_id, restaurant_id, menu_item_id, station_id, name_snapshot, base_price, unit_price, options_json, qty, state, acknowledged_at, started_at, ready_at)
                  SELECT ?, order_id, restaurant_id, menu_item_id, station_id, name_snapshot, base_price, unit_price, options_json, 1, 'CANCELLED', ?, ?, ? FROM order_items WHERE id = ?`,
    randomUUID(), at, at, at + 420_000, soupId);
  }
  const e = estimates(s.app.db, R().id).get(M.item('Tom Yum Soup').id);
  assert.deepEqual([e.source, e.sec, e.n], ['history', 420, 20]);
  st = kstate();
  assert.ok(itemOf(st, soupId).priority.reasons.some((x) => x.includes('riwayat 20 porsi')));
});

test('serving courses: soup before meat — the soup is boosted, quick-spoiling meat is suggested to wait, nothing is blocked', async () => {
  await saveItem('Tom Yum Soup', { course: 1 });
  await saveItem('Beef Slice', { course: 2, hold_until_ready: true });
  const { o } = await order('9', () => [soup(), beef()]);
  const soupId = o.items.find((i) => i.name === 'Tom Yum Soup').id;
  const beefId = o.items.find((i) => i.name === 'Beef Slice').id;
  let st = kstate();
  const sp = itemOf(st, soupId).priority; const bp = itemOf(st, beefId).priority;
  assert.equal(sp.parts.dep, 1);
  assert.ok(sp.reasons.some((x) => x.startsWith('ditunggu Beef Slice')));
  assert.deepEqual([bp.level, bp.hold], ['HOLD', true]);
  assert.ok(bp.reasons.some((x) => x.includes('tunggu Tom Yum Soup siap dulu')));
  const board = (await s.get('/api/kitchen/board?group=DAPUR_PANAS', budi)).body;
  const waiting = board.columns.waiting.filter((t) => t.table_label === '9');
  assert.equal(waiting.at(-1).items[0].name, 'Beef Slice', 'held dish sorted last');
  // The cook can still start the meat: a suggestion, not a block.
  const b = (await s.get('/api/orders/' + o.id, dina)).body.items.find((i) => i.id === beefId);
  assert.equal((await s.post('/api/kitchen/act', { action: 'accept', items: [{ id: b.id, version: b.version }] }, budi)).body.results[0].ok, true);
  for (const action of ['accept', 'start', 'ready']) {
    const it = (await s.get('/api/orders/' + o.id, dina)).body.items.find((i) => i.id === soupId);
    await s.post('/api/kitchen/act', { action, items: [{ id: it.id, version: it.version }] }, budi);
  }
  st = kstate();
  assert.equal(itemOf(st, beefId).priority.hold, false, 'no longer held once the soup is ready');
  await saveItem('Tom Yum Soup', { course: null });
  await saveItem('Beef Slice', { course: null, hold_until_ready: false });
});

test('a cook\'s pin always wins over the score; pins are station-checked and audited', async () => {
  const { o: a } = await order('10', () => [tea()]);
  const { o: b } = await order('11', () => [tea()]);
  const col = async () => (await s.get('/api/kitchen/board?group=BAR_PELENGKAP', ayu)).body.columns.waiting.map((t) => t.order_id);
  const before = await col();
  const last = [a.id, b.id].sort((x, y) => before.indexOf(y) - before.indexOf(x))[0]; // whichever is lower now
  assert.equal((await s.post('/api/kitchen/pin', { order_id: last, station_code: 'MINUMAN', pinned: true }, budi)).status, 403, 'not Budi\'s station');
  const pin = await s.post('/api/kitchen/pin', { order_id: last, station_code: 'MINUMAN', pinned: true }, ayu);
  assert.equal(pin.status, 200, JSON.stringify(pin.body));
  assert.equal((await col())[0], last, 'pinned ticket first');
  const board = (await s.get('/api/kitchen/board?group=BAR_PELENGKAP', ayu)).body;
  assert.ok(board.columns.waiting[0].pinned_at);
  assert.ok(s.app.db.get(`SELECT 1 FROM audit_log WHERE action = 'kitchen.pin' AND entity_id = ?`, last));
  await s.post('/api/kitchen/pin', { order_id: last, station_code: 'MINUMAN', pinned: false }, ayu);
  assert.ok(!(await s.get('/api/kitchen/board?group=BAR_PELENGKAP', ayu)).body.columns.waiting.some((t) => t.pinned_at));
});

test('Scenario 2 — kitchen congestion: load becomes visible, alerts are deduplicated, overload and delay-risk tasks are raised once and close themselves', async () => {
  await saveStation('KUAH', { capacity: 1 });
  const { o: a } = await order('12', () => [soup()]);
  const { o: b } = await order('1', () => [soup()]);
  const board = (await s.get('/api/kitchen/board?group=DAPUR_PANAS', budi)).body;
  const L = board.load.find((x) => x.code === 'KUAH');
  assert.equal(L.status, 'OVER');
  assert.ok(L.open >= 2);
  const keys = board.alerts.map((x) => x.key);
  assert.ok(keys.includes('over:KUAH'));
  assert.equal(new Set(keys).size, keys.length, 'no duplicate alerts');
  scanIn(1); scanIn(2);
  const over = s.app.db.all(`SELECT * FROM tasks WHERE kind = 'STATION_OVERLOAD' AND station_id = ?`, station('KUAH').id);
  assert.equal(over.length, 1, 'one overload task');
  assert.deepEqual([over[0].eligible_role, over[0].priority, over[0].state], ['MANAGER', 'HIGH', 'OPEN']);
  // With the 5-minute estimate the soups are predicted to miss the 10-minute target after about 5 minutes.
  scanIn(320);
  const risk = s.app.db.all(`SELECT * FROM tasks WHERE kind = 'DELAY_RISK' AND order_id IN (?, ?)`, a.id, b.id);
  assert.equal(risk.length, 2, 'one delay-risk task per ticket');
  assert.match(risk[0].title, /^Risiko terlambat: Tom Yum Soup ×1 Meja/);
  assert.match(risk[0].detail, /diperkirakan lewat target/);
  scanIn(330);
  assert.equal(s.app.db.all(`SELECT 1 FROM tasks WHERE kind = 'DELAY_RISK' AND order_id IN (?, ?)`, a.id, b.id).length, 2, 'not duplicated');
  // Cook every open soup: the risk tasks and the overload task close by themselves.
  for (const oid of s.app.db.all(`SELECT DISTINCT i.order_id FROM order_items i JOIN stations st ON st.id = i.station_id WHERE st.code = 'KUAH' AND i.state IN ('SUBMITTED','ACKNOWLEDGED','PREPARING')`).map((x) => x.order_id)) {
    for (const action of ['accept', 'start', 'ready']) {
      const its = (await s.get('/api/orders/' + oid, dina)).body.items.filter((i) => i.station_code === 'KUAH' && ['SUBMITTED', 'ACKNOWLEDGED', 'PREPARING'].includes(i.state));
      if (its.length) await s.post('/api/kitchen/act', { action, items: its.map((i) => ({ id: i.id, version: i.version })) }, budi);
    }
  }
  const after = s.app.db.all(`SELECT kind, state, outcome FROM tasks WHERE (kind = 'DELAY_RISK' AND order_id IN (?, ?)) OR kind = 'STATION_OVERLOAD'`, a.id, b.id);
  assert.ok(after.every((t) => t.state === 'DONE' && t.outcome === 'RESOLVED_BY_EVENT'), JSON.stringify(after));
  const ops = (await s.get('/api/manager/ops', dina)).body;
  assert.ok(Array.isArray(ops.kitchen.load) && ops.kitchen.load.some((x) => x.code === 'KUAH'), 'manager sees station load');
  await saveStation('KUAH', { capacity: null });
});

test('Scenario 1 — simultaneous orders from several tables: no duplicates, right stations, every dish gets a priority', async () => {
  const labels = ['2', '3', '4', '5', '6'];
  const seated = await Promise.all(labels.map((l) => s.seatGuests(l, rudi, 2)));
  const res = await Promise.all(seated.map((g) => s.post('/api/guest/orders', { lines: [soup(), tea()] }, g.token, 'sim-' + g.sessionId)));
  const again = await Promise.all(seated.map((g) => s.post('/api/guest/orders', { lines: [soup(), tea()] }, g.token, 'sim-' + g.sessionId)));
  assert.ok(res.every((r) => r.status === 201));
  assert.ok(again.every((r, k) => r.body.id === res[k].body.id && r.body.replayed), 'retries return the same order');
  const ids = res.flatMap((r) => r.body.items.map((i) => i.id));
  const st = kstate();
  assert.ok(ids.every((id) => { const p = itemOf(st, id)?.priority; return p && Number.isFinite(p.score) && ['LOW', 'MEDIUM', 'HIGH', 'HOLD'].includes(p.level) && p.reasons.length; }), 'each dish has a computed, explained priority');
  const routed = s.app.db.all(`SELECT i.name_snapshot, s.code FROM order_items i JOIN stations s ON s.id = i.station_id WHERE i.id IN (${ids.map(() => '?').join(',')})`, ...ids);
  assert.ok(routed.every((x) => (x.name_snapshot === 'Tom Yum Soup' ? x.code === 'KUAH' : x.code === 'MINUMAN')));
  assert.equal(new Set(res.map((r) => r.body.display_no)).size, 5, 'five distinct order numbers');
});
