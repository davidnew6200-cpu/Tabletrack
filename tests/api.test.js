// Integration tests against a real HTTP server and SQLite database (groups A, C–G, security).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, menuIndex, pinOf } from './helpers.js';

let s; let menu; let M;
let rudi; let sari; let budi; let ayu; let dina; let kasir;
let t12; let t3;

before(async () => {
  s = await startServer();
  [rudi, sari, budi, ayu, dina, kasir] = await Promise.all(['rudi', 'sari', 'budi', 'ayu', 'dina', 'kasir'].map((u) => s.login(u)));
  t12 = await s.seatGuests('12', sari, 2);
  t3 = await s.seatGuests('3', rudi, 4);
  menu = (await s.get('/api/menu', t12.token)).body;
  M = menuIndex(menu);
});
after(async () => { await s.close(); });

const beefLine = (size, qty) => ({ menu_item_id: M.item('Beef Slice').id, option_ids: [M.opt('Beef Slice', size)], qty, quoted_unit_price: size === 'Large' ? 72000 : 48000 });
const teaLine = (qty) => ({ menu_item_id: M.item('Iced Tea').id, option_ids: [M.opt('Iced Tea', 'Normal')], qty, quoted_unit_price: 8000 });
const soupLine = () => ({ menu_item_id: M.item('Tom Yum Soup').id, option_ids: [M.opt('Tom Yum Soup', 'Sedang')], qty: 1, quoted_unit_price: 38000 });
const allItems = (board) => [...board.columns.waiting, ...board.columns.preparing, ...board.columns.ready].flatMap((t) => t.items.map((i) => ({ ...i, ticket: t })));

// ------------------------------------------------------------------ A: initial state
test('A1/A3 a new table session has no orders, no bill and no demo data', async () => {
  const v = (await s.get('/api/guest/view', t12.token)).body;
  assert.equal(v.mode, 'LIVE');
  assert.deepEqual(v.orders, []);
  assert.equal(v.bill.total, 0);
  assert.equal(v.bill.payment_status, 'NONE');
  assert.equal(v.charges.configured, false, 'taxes and service are not invented');
  const again = (await s.get('/api/guest/view', t12.token)).body;
  assert.deepEqual(again.orders, [], 'refresh shows no unrelated order');
});

test('menu prices come from the database: Beef Slice 48.000, Large +50%', () => {
  const beef = M.item('Beef Slice');
  assert.equal(beef.base_price, 48000);
  const large = beef.groups[0].options.find((o) => o.name === 'Large');
  assert.deepEqual([large.adjustment_type, large.adjustment_value], ['PERCENT', 5000]);
});

// ------------------------------------------------------------------ C: submission and isolation
let orderA;
test('C3 a valid order is created by the server with a real reference and server prices', async () => {
  const r = await s.post('/api/guest/orders', { lines: [beefLine('Large', 2), teaLine(1)] }, t12.token);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  orderA = r.body;
  assert.match(orderA.display_no, /^TT-\d{4}$/);
  assert.equal(orderA.table_label, '12');
  assert.deepEqual(orderA.items.map((i) => [i.name, i.qty, i.unit_price, i.line_total, i.state]),
    [['Beef Slice', 2, 72000, 144000, 'SUBMITTED'], ['Iced Tea', 1, 8000, 8000, 'SUBMITTED']]);
  assert.equal(orderA.bill.subtotal, 152000);
  assert.equal(orderA.bill.total, 152000, 'no tax or service until the manager configures them');
  const v = (await s.get('/api/guest/view', t12.token)).body;
  assert.equal(v.orders.length, 1);
  assert.equal(v.bill.payment_status, 'UNPAID', 'never marked paid automatically');
});

test('C3 server rejects a tampered price and returns the real quote', async () => {
  const bad = { ...beefLine('Large', 1), quoted_unit_price: 1000 };
  const r = await s.post('/api/guest/orders', { lines: [bad] }, t3.token);
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'CART_CHANGED');
  assert.equal(r.body.error.changes[0].type, 'PRICE');
  assert.equal(r.body.error.changes[0].to, 72000);
  assert.equal((await s.get('/api/guest/view', t3.token)).body.orders.length, 0, 'nothing was created');
});

test('C3 invalid carts are refused: empty, missing required option, bad quantity', async () => {
  assert.equal((await s.post('/api/guest/orders', { lines: [] }, t3.token)).body.error.code, 'CART_EMPTY');
  const noSize = { menu_item_id: M.item('Beef Slice').id, option_ids: [], qty: 1, quoted_unit_price: 48000 };
  assert.equal((await s.post('/api/guest/orders', { lines: [noSize] }, t3.token)).body.error.code, 'INVALID_OPTIONS');
  assert.equal((await s.post('/api/guest/orders', { lines: [{ ...teaLine(1), qty: 0 }] }, t3.token)).body.error.code, 'INVALID_QTY');
  assert.equal((await s.post('/api/guest/orders', { lines: [{ ...teaLine(1), qty: 1.5 }] }, t3.token)).body.error.code, 'INVALID_QTY');
});

test('C4 a second table session cannot see or change the first session\'s orders', async () => {
  const v3 = (await s.get('/api/guest/view', t3.token)).body;
  assert.equal(v3.session.table_label, '3');
  assert.ok(!JSON.stringify(v3).includes(orderA.id), 'table 3 view contains nothing from table 12');
  const itemId = orderA.items[0].id;
  const r = await s.post(`/api/guest/items/${itemId}/cancel`, { version: 0 }, t3.token);
  assert.equal(r.status, 404, 'other sessions\' items do not exist for this guest');
  const lookup = await s.get(`/api/guest/requests/${orderA.request_id}`, t3.token);
  assert.equal(lookup.body.found, false);
  assert.equal((await s.get('/api/orders/' + orderA.id, t3.token)).status, 401, 'staff endpoints refuse guests');
  assert.equal((await s.get('/api/kitchen/board', t3.token)).status, 401);
});

test('guest join requires a valid signed QR link and an open table', async () => {
  const q = new URL('http://x' + s.seeded.links['5'].guest_link).searchParams;
  const closed = await s.post('/api/guest/join', { table_id: q.get('t'), v: q.get('v'), sig: q.get('k') });
  assert.equal(closed.status, 409);
  assert.equal(closed.body.error.code, 'SESSION_NOT_OPEN');
  const forged = await s.post('/api/guest/join', { table_id: q.get('t'), v: q.get('v'), sig: 'AAAAAAAAAAAAAAAAAAAAAA' });
  assert.equal(forged.body.error.code, 'QR_INVALID');
});

// ------------------------------------------------------------------ F1/F2: duplicates
test('F1 repeated Submit with one request id creates exactly one order', async () => {
  const key = 'submit-f1-' + Date.now();
  const body = { lines: [soupLine()] };
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => s.post('/api/guest/orders', body, t3.token, key)));
  const created = results.filter((r) => r.status === 201);
  assert.equal(created.length, 5, results.map((r) => r.status).join());
  assert.equal(new Set(created.map((r) => r.body.id)).size, 1, 'every reply names the same order');
  assert.equal(results.filter((r) => r.body.replayed).length, 4);
  const v = (await s.get('/api/guest/view', t3.token)).body;
  assert.equal(v.orders.length, 1);
});

test('F2 response lost: retry with the same id returns the stored order, no second order', async () => {
  const key = 'submit-f2-' + Date.now();
  const first = await s.post('/api/guest/orders', { lines: [teaLine(2)] }, t3.token, key); // pretend this reply never arrived
  assert.equal(first.status, 201);
  const lookup = await s.get(`/api/guest/requests/${key}`, t3.token);
  assert.equal(lookup.body.found, true, 'client can ask whether the request was processed');
  const retry = await s.post('/api/guest/orders', { lines: [teaLine(2)] }, t3.token, key);
  assert.equal(retry.status, 201);
  assert.equal(retry.body.id, first.body.id);
  assert.equal((await s.get('/api/guest/view', t3.token)).body.orders.length, 2);
});

test('F1 a new request id with the same lines within 2 minutes needs explicit confirmation', async () => {
  const r = await s.post('/api/guest/orders', { lines: [teaLine(2)] }, t3.token);
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'POSSIBLE_DUPLICATE');
  const ok = await s.post('/api/guest/orders', { lines: [teaLine(2)], confirm_duplicate: true }, t3.token);
  assert.equal(ok.status, 201);
});

test('same request id reused for a different body is refused', async () => {
  const key = 'reuse-' + Date.now();
  await s.post('/api/guest/orders', { lines: [teaLine(3)] }, t3.token, key);
  const r = await s.post('/api/guest/orders', { lines: [teaLine(4)] }, t3.token, key);
  assert.equal(r.status, 422);
  assert.equal(r.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
});

// ------------------------------------------------------------------ D: kitchen
let soupOrder;
test('D1 soup routes to the soup station and beef to the meat station', async () => {
  const r = await s.post('/api/guest/orders', { lines: [soupLine(), beefLine('Regular', 1)] }, t12.token);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  soupOrder = r.body;
  const board = (await s.get('/api/kitchen/board', budi)).body;
  assert.equal(board.group, 'DAPUR_PANAS', 'cook sees own station group by default');
  const mine = allItems(board).filter((i) => i.ticket.order_id === soupOrder.id);
  const byName = Object.fromEntries(mine.map((i) => [i.name, i.ticket.station_code]));
  assert.deepEqual(byName, { 'Tom Yum Soup': 'KUAH', 'Beef Slice': 'DAGING' });
  const soupOnly = (await s.get('/api/kitchen/board?station=KUAH', budi)).body;
  assert.ok(allItems(soupOnly).every((i) => i.ticket.station_code === 'KUAH'), 'station filter works');
  const bar = (await s.get('/api/kitchen/board?group=BAR_PELENGKAP', ayu)).body;
  assert.ok(allItems(bar).some((i) => i.name === 'Iced Tea'), 'drinks route to the bar group');
  assert.ok(!allItems(bar).some((i) => i.name === 'Beef Slice'));
});

const itemOf = (order, name) => order.items.find((i) => i.name === name);
async function freshItem(orderId, name) {
  const o = (await s.get('/api/orders/' + orderId, dina)).body;
  return o.items.find((i) => i.name === name);
}

test('D2 Accept → ACKNOWLEDGED', async () => {
  const soup = itemOf(soupOrder, 'Tom Yum Soup');
  const r = await s.post('/api/kitchen/act', { action: 'accept', items: [{ id: soup.id, version: soup.version }] }, budi);
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.results[0].ok, r.body.results[0].state], [true, 'ACKNOWLEDGED']);
});

test('D3 Start Preparing → PREPARING', async () => {
  const soup = await freshItem(soupOrder.id, 'Tom Yum Soup');
  const r = await s.post('/api/kitchen/act', { action: 'start', items: [{ id: soup.id, version: soup.version }] }, budi);
  assert.equal(r.body.results[0].state, 'PREPARING');
});

test('D4 Mark Ready → READY and it appears in the waiter pickup queue', async () => {
  const soup = await freshItem(soupOrder.id, 'Tom Yum Soup');
  const r = await s.post('/api/kitchen/act', { action: 'ready', items: [{ id: soup.id, version: soup.version }] }, budi);
  assert.equal(r.body.results[0].state, 'READY');
  const w = (await s.get('/api/waiter/board', sari)).body;
  const pick = w.pickup.find((g) => g.table_label === '12');
  assert.ok(pick && pick.items.some((i) => i.id === soup.id), 'ready soup is in Sari\'s zone pickup list');
  const other = (await s.get('/api/waiter/board', rudi)).body;
  assert.ok(!other.pickup.some((g) => g.table_label === '12'), 'zone A waiter does not see zone B pickups by default');
  const all = (await s.get('/api/waiter/board?scope=all', rudi)).body;
  assert.ok(all.pickup.some((g) => g.table_label === '12'), 'but can see them with scope=all');
});

test('kitchen steps cannot be skipped and cooks are limited to their stations', async () => {
  const beef = await freshItem(soupOrder.id, 'Beef Slice');
  const skip = await s.post('/api/kitchen/act', { action: 'ready', items: [{ id: beef.id, version: beef.version }] }, budi);
  assert.equal(skip.body.results[0].ok, false);
  assert.equal(skip.body.results[0].error.code, 'ILLEGAL_TRANSITION');
  const wrongCook = await s.post('/api/kitchen/act', { action: 'accept', items: [{ id: beef.id, version: beef.version }] }, ayu);
  assert.equal(wrongCook.body.results[0].error.code, 'FORBIDDEN');
  const waiter = await s.post('/api/kitchen/act', { action: 'accept', items: [{ id: beef.id, version: beef.version }] }, sari);
  assert.equal(waiter.status, 403, 'waiters cannot run kitchen actions');
});

test('kitchen TV is read-only', async () => {
  const tv = s.seeded.kds.find((k) => k.display_group === 'DAPUR_PANAS');
  const board = await s.get('/api/kitchen/board', tv.token);
  assert.equal(board.status, 200);
  assert.equal(board.body.read_only, true);
  const beef = await freshItem(soupOrder.id, 'Beef Slice');
  const act = await s.post('/api/kitchen/act', { action: 'accept', items: [{ id: beef.id, version: beef.version }] }, tv.token);
  assert.equal(act.status, 401);
});

test('F5 two cooks acting on the same item: one wins, the other gets VERSION_CONFLICT', async () => {
  const beef = await freshItem(soupOrder.id, 'Beef Slice');
  const dinaAct = s.post('/api/kitchen/act', { action: 'accept', items: [{ id: beef.id, version: beef.version }] }, dina);
  const budiAct = s.post('/api/kitchen/act', { action: 'accept', items: [{ id: beef.id, version: beef.version }] }, budi);
  const results = (await Promise.all([dinaAct, budiAct])).map((r) => r.body.results[0]);
  assert.equal(results.filter((x) => x.ok).length, 1);
  const loser = results.find((x) => !x.ok);
  assert.ok(['VERSION_CONFLICT', 'ILLEGAL_TRANSITION'].includes(loser.error.code));
  assert.equal(loser.error.current_state, 'ACKNOWLEDGED');
  const after = await freshItem(soupOrder.id, 'Beef Slice');
  assert.equal(after.events.filter((e) => e.to_state === 'ACKNOWLEDGED').length, 1, 'history records one acceptance');
});

test('D5 reporting an item unavailable creates a real incident, updates the guest and menu', async () => {
  const r0 = await s.post('/api/guest/orders', { lines: [{ menu_item_id: M.item('Shrimp Paste').id, option_ids: [], qty: 2, quoted_unit_price: 18000 }] }, t12.token);
  assert.equal(r0.status, 201);
  const paste = r0.body.items[0];
  const r = await s.post('/api/kitchen/unavailable', { item_id: paste.id, version: paste.version, scope: 'MENU', reason_code: 'OUT_OF_STOCK' }, budi);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.incident_no, /^INS-\d{3}$/);
  assert.equal(r.body.menu_disabled, true);
  const ops = (await s.get('/api/manager/ops', dina)).body;
  assert.ok(ops.incidents.some((i) => i.display_no === r.body.incident_no && i.kind === 'ITEM_UNAVAILABLE'), 'manager sees the incident');
  const w = (await s.get('/api/waiter/board', sari)).body;
  assert.ok(w.followups.some((f) => f.id === paste.id), 'waiter gets a follow-up task');
  const guest = (await s.get('/api/guest/view', t12.token)).body;
  const g = guest.orders.flatMap((o) => o.items).find((i) => i.id === paste.id);
  assert.equal(g.state, 'UNAVAILABLE');
  assert.equal(guest.bill.subtotal, 152000 + 38000 + 48000, 'unavailable item is not billed');
  const m = (await s.get('/api/menu', t12.token)).body;
  assert.equal(m.items.find((i) => i.name === 'Shrimp Paste').available, false);
  const order = await s.post('/api/guest/orders', { lines: [{ menu_item_id: M.item('Shrimp Paste').id, option_ids: [], qty: 1, quoted_unit_price: 18000 }] }, t12.token);
  assert.equal(order.body.error.code, 'CART_CHANGED');
  assert.equal(order.body.error.changes[0].type, 'UNAVAILABLE');
  const back = await s.post(`/api/menu/${M.item('Shrimp Paste').id}/availability`, { available: true }, budi);
  assert.equal(back.body.available, true);
});

test('kitchen problem report and manager call create incidents', async () => {
  const p = await s.post('/api/kitchen/problem', { kind: 'EQUIPMENT', station_code: 'KUAH', note: 'Kompor 2 mati' }, budi);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const c1 = await s.post('/api/kitchen/call-manager', { station_code: 'KUAH', note: 'Butuh bantuan' }, budi);
  const c2 = await s.post('/api/kitchen/call-manager', { station_code: 'KUAH' }, budi);
  assert.equal(c1.body.id, c2.body.id, 'repeated calls do not pile up incidents');
  assert.equal(c2.body.already_open, true);
  const short = await s.post('/api/kitchen/problem', { kind: 'EQUIPMENT', note: 'x' }, budi);
  assert.equal(short.body.error.code, 'NOTE_REQUIRED');
});

// ------------------------------------------------------------------ E: waiter
test('E1 pickup → PICKED_UP, leaves the pickup queue; a second waiter is told who has it', async () => {
  const soup = await freshItem(soupOrder.id, 'Tom Yum Soup');
  const r = await s.post('/api/pickups', { items: [{ id: soup.id, version: soup.version }] }, sari);
  assert.equal(r.body.results[0].state, 'PICKED_UP');
  const w = (await s.get('/api/waiter/board', sari)).body;
  assert.ok(!w.pickup.some((g) => g.items.some((i) => i.id === soup.id)), 'left the pickup queue');
  assert.ok(w.deliveries.some((g) => g.items.some((i) => i.id === soup.id)), 'now in Sari\'s deliveries');
  const again = await s.post('/api/pickups', { items: [{ id: soup.id, version: soup.version + 1 }] }, rudi);
  assert.equal(again.body.results[0].error.code, 'ALREADY_PICKED_UP');
  assert.match(again.body.results[0].error.message, /Sari/);
});

test('E3 delivering to the wrong table is blocked and audited', async () => {
  const soup = await freshItem(soupOrder.id, 'Tom Yum Soup');
  const wrongCode = (await s.get('/api/admin/config', dina)).body.tables.find((t) => t.label === '3').verify_code;
  const r = await s.post('/api/deliveries', { item_ids: [soup.id], table_code: wrongCode }, sari);
  assert.equal(r.status, 422);
  assert.equal(r.body.error.code, 'TABLE_MISMATCH');
  assert.equal(r.body.error.scanned_table, '3');
  assert.equal((await freshItem(soupOrder.id, 'Tom Yum Soup')).state, 'PICKED_UP', 'nothing changed');
  const audit = (await s.get('/api/admin/audit?action=delivery.mismatch', dina)).body;
  assert.ok(audit.length >= 1);
  const notMine = await s.post('/api/deliveries', { item_ids: [soup.id], table_code: 'ZZZZ' }, rudi);
  assert.equal(notMine.body.error.code, 'DELIVERY_REJECTED', 'only the waiter carrying it can deliver');
});

test('manual delivery needs a reason and the waiter\'s PIN', async () => {
  const soup = await freshItem(soupOrder.id, 'Tom Yum Soup');
  const noReason = await s.post('/api/deliveries', { item_ids: [soup.id], manual: { pin: pinOf('sari') } }, sari);
  assert.equal(noReason.body.error.code, 'REASON_REQUIRED');
  const wrongPin = await s.post('/api/deliveries', { item_ids: [soup.id], manual: { reason: 'QR_DAMAGED', pin: '0000' } }, sari);
  assert.equal(wrongPin.status, 401);
  assert.equal((await freshItem(soupOrder.id, 'Tom Yum Soup')).state, 'PICKED_UP');
});

test('E2 delivery with the right table code → DELIVERED; guest and manager views update', async () => {
  const soup = await freshItem(soupOrder.id, 'Tom Yum Soup');
  const code = (await s.get('/api/admin/config', dina)).body.tables.find((t) => t.label === '12').verify_code;
  const r = await s.post('/api/deliveries', { item_ids: [soup.id], table_code: code.toLowerCase() }, sari);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.items[0].state, 'DELIVERED');
  const guest = (await s.get('/api/guest/view', t12.token)).body;
  const g = guest.orders.flatMap((o) => o.items).find((i) => i.id === soup.id);
  assert.deepEqual([g.state, g.label], ['DELIVERED', 'Sudah diantar']);
  const order = (await s.get('/api/orders/' + soupOrder.id, dina)).body;
  assert.equal(order.items.find((i) => i.id === soup.id).state, 'DELIVERED');
  assert.deepEqual(order.items.find((i) => i.id === soup.id).events.map((e) => e.to_state), ['SUBMITTED', 'ACKNOWLEDGED', 'PREPARING', 'READY', 'PICKED_UP', 'DELIVERED']);
});

test('guest reports a delivered item missing → incident for manager and waiter', async () => {
  const soup = await freshItem(soupOrder.id, 'Tom Yum Soup');
  const r = await s.post('/api/guest/report-missing', { item_id: soup.id, note: 'Belum sampai' }, t12.token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.state, 'DISPUTED');
  const ops = (await s.get('/api/manager/ops', dina)).body;
  const inc = ops.incidents.find((i) => i.kind === 'ITEM_REPORTED_MISSING');
  assert.ok(inc);
  const ack = await s.post(`/api/incidents/${inc.id}/act`, { action: 'acknowledge', version: inc.version }, dina);
  assert.equal(ack.body.state, 'ACKNOWLEDGED');
  const stale = await s.post(`/api/incidents/${inc.id}/act`, { action: 'acknowledge', version: inc.version }, dina);
  assert.equal(stale.body.error.code, 'VERSION_CONFLICT');
  const assign = await s.post(`/api/incidents/${inc.id}/act`, { action: 'assign', owner_id: s.seeded.staff.sari, version: ack.body.version }, dina);
  assert.equal(assign.body.state, 'ASSIGNED');
  const waiterResolve = await s.post(`/api/incidents/${inc.id}/act`, { action: 'resolve', decision: 'X', note: 'sudah', version: assign.body.version }, sari);
  assert.equal(waiterResolve.status, 403, 'only managers resolve');
  const dispute = await s.post(`/api/items/${soup.id}/resolve-dispute`, { decision: 'DELIVERED', note: 'Ditemukan di meja', pin: pinOf('dina') }, dina);
  assert.equal(dispute.status, 200, JSON.stringify(dispute.body));
  const resolve = await s.post(`/api/incidents/${inc.id}/act`, { action: 'resolve', decision: 'CONFIRMED_DELIVERED', note: 'Item ada di meja tamu', version: assign.body.version }, dina);
  assert.equal(resolve.body.state, 'RESOLVED');
  const detail = (await s.get('/api/incidents/' + inc.id, dina)).body;
  assert.deepEqual(detail.events.map((e) => e.action), ['OPEN', 'ACKNOWLEDGE', 'ASSIGN', 'RESOLVE']);
});

test('assistance requests: guest creates once, waiter acknowledges and completes', async () => {
  const a = await s.post('/api/guest/assistance', { kind: 'CUTLERY' }, t12.token);
  const b = await s.post('/api/guest/assistance', { kind: 'CUTLERY' }, t12.token);
  assert.equal(a.body.id, b.body.id);
  assert.equal(b.body.already_open, true);
  const w = (await s.get('/api/waiter/board', sari)).body;
  assert.ok(w.requests.some((q) => q.id === a.body.id));
  assert.equal((await s.post(`/api/assistance/${a.body.id}/ack`, {}, sari)).body.state, 'ACKNOWLEDGED');
  assert.equal((await s.post(`/api/assistance/${a.body.id}/done`, {}, sari)).body.state, 'DONE');
});

test('guest can cancel only items the kitchen has not accepted', async () => {
  const r = await s.post('/api/guest/orders', { lines: [{ menu_item_id: M.item('Mineral Water').id, option_ids: [], qty: 1, quoted_unit_price: 6000 }] }, t12.token);
  const water = r.body.items[0];
  const c = await s.post(`/api/guest/items/${water.id}/cancel`, { version: water.version }, t12.token);
  assert.equal(c.body.state, 'CANCELLED');
  const beef = await freshItem(soupOrder.id, 'Beef Slice'); // ACKNOWLEDGED
  const c2 = await s.post(`/api/guest/items/${beef.id}/cancel`, { version: beef.version }, t12.token);
  assert.equal(c2.status, 422);
});

// ------------------------------------------------------------------ payments and closing
test('table cannot close with active items or an unpaid bill; manual payment is recorded, never assumed', async () => {
  const blocked = await s.post(`/api/tables/${t12.tableId}/close`, {}, sari);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'CLOSE_BLOCKED');
  const bill0 = (await s.get(`/api/sessions/${t12.sessionId}/bill`, kasir)).body;
  assert.equal(bill0.payment_status, 'UNPAID');
  const noRef = await s.post(`/api/sessions/${t12.sessionId}/payments`, { amount: 1000, method: 'CARD_EDC' }, kasir);
  assert.equal(noRef.body.error.code, 'REFERENCE_REQUIRED');
  const waiterPays = await s.post(`/api/sessions/${t12.sessionId}/payments`, { amount: 1000, method: 'CASH' }, sari);
  assert.equal(waiterPays.status, 403, 'waiters cannot record payments');
  const part = await s.post(`/api/sessions/${t12.sessionId}/payments`, { amount: 50000, method: 'CASH' }, kasir);
  assert.equal(part.body.bill.payment_status, 'PARTIAL');
});

test('F4 refreshing the kitchen board keeps genuine active items (persisted, not in-memory)', async () => {
  const a = (await s.get('/api/kitchen/board', budi)).body;
  const b = (await s.get('/api/kitchen/board', budi)).body;
  assert.deepEqual(allItems(a).map((i) => i.id).sort(), allItems(b).map((i) => i.id).sort());
  assert.ok(allItems(b).some((i) => i.name === 'Beef Slice' && i.ticket.order_id === orderA.id));
});

// ------------------------------------------------------------------ permissions and accounts
test('role checks: waiter cannot see manager data; cashier cannot change menu; owner-only accounts', async () => {
  assert.equal((await s.get('/api/manager/ops', sari)).status, 403);
  assert.equal((await s.post('/api/admin/settings', { service_bp: 500 }, kasir)).status, 403);
  const mk = await s.post('/api/admin/staff', { username: 'mgr2', display_name: 'M2', role: 'MANAGER', pin: '9999' }, dina);
  assert.equal(mk.status, 403, 'manager cannot create manager accounts');
  assert.equal((await s.get('/api/manager/ops')).status, 401);
});

test('five wrong PINs lock the account and alert the manager', async () => {
  for (let i = 0; i < 5; i++) await s.post('/api/auth/login', { username: 'kasir', pin: '0000' });
  const locked = await s.post('/api/auth/login', { username: 'kasir', pin: pinOf('kasir') });
  assert.equal(locked.status, 423);
  const ops = (await s.get('/api/manager/ops', dina)).body;
  assert.ok(ops.incidents.some((i) => i.kind === 'ACCOUNT_LOCKED'));
});

test('requests without an idempotency key are refused', async () => {
  const res = await fetch(s.base + '/api/guest/orders', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t12.token }, body: JSON.stringify({ lines: [teaLine(1)] }) });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'IDEMPOTENCY_KEY_REQUIRED');
});

test('manager configures charges; new orders snapshot the rates, earlier orders keep theirs', async () => {
  const before = (await s.get(`/api/sessions/${t3.sessionId}/bill`, dina)).body;
  const set = await s.post('/api/admin/settings', { service_bp: 500, tax_bp: 1000, tax_on_service: true }, dina);
  assert.equal(set.status, 200, JSON.stringify(set.body));
  const mid = (await s.get(`/api/sessions/${t3.sessionId}/bill`, dina)).body;
  assert.equal(mid.total, before.total, 'existing orders are not re-priced');
  const r = await s.post('/api/guest/orders', { lines: [{ menu_item_id: M.item('Vegetable Platter').id, option_ids: [], qty: 1, quoted_unit_price: 28000 }] }, t3.token);
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.bill.subtotal, r.body.bill.service, r.body.bill.tax, r.body.bill.total], [28000, 1400, 2940, 32340]);
  await s.post('/api/admin/settings', { service_bp: 0, tax_bp: 0 }, dina);
});

test('price changes apply to new orders only (confirmed orders keep their snapshot)', async () => {
  const tea = M.item('Iced Tea');
  const cfg = (await s.get('/api/admin/config', dina)).body;
  const full = cfg.menu.items.find((i) => i.id === tea.id);
  const upd = await s.post('/api/admin/menu-items', { ...full, base_price: 9000 }, dina);
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  const old = (await s.get('/api/orders/' + orderA.id, dina)).body;
  assert.equal(old.items.find((i) => i.name === 'Iced Tea').unit_price, 8000);
  const stale = await s.post('/api/guest/orders', { lines: [teaLine(1)] }, t3.token);
  assert.equal(stale.body.error.code, 'CART_CHANGED');
  assert.deepEqual([stale.body.error.changes[0].from, stale.body.error.changes[0].to], [8000, 9000]);
  await s.post('/api/admin/menu-items', { ...full, base_price: 8000 }, dina);
});
