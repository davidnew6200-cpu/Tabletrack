// Group G: the complete order lifecycle with independent customer, kitchen, waiter and manager sessions,
// live updates over the event stream, and a full server restart to prove everything is persisted.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, menuIndex, pinOf } from './helpers.js';
import { Cart, defaultOptionIds } from '../shared/cart.js';

let s;
before(async () => { s = await startServer(); });
after(async () => { await s.close(); });

class MemStorage {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.get(k) ?? null; }
  setItem(k, v) { this.m.set(k, v); }
  removeItem(k) { this.m.delete(k); }
}

test('G complete end-to-end operation', async () => {
  const waiter = await s.login('sari');
  const cook = await s.login('budi');
  const bar = await s.login('ayu');
  const manager = await s.login('dina');
  const guest = await s.seatGuests('12', waiter, 2);

  const kitchenLive = s.stream(cook);
  const waiterLive = s.stream(waiter);
  const guestLive = s.stream(guest.token);
  const managerLive = s.stream(manager);
  await Promise.all([kitchenLive.ready, waiterLive.ready, guestLive.ready, managerLive.ready]);

  // 1. empty cart
  const menu = (await s.get('/api/menu', guest.token)).body;
  const M = menuIndex(menu);
  const storage = new MemStorage();
  const cart = new Cart(storage, guest.sessionId);
  assert.equal(cart.count, 0);
  assert.equal(cart.priced(menu).subtotal, 0);

  // 2–5. Beef Slice, upsize, price, quantity
  const beef = M.item('Beef Slice');
  let draft = defaultOptionIds(beef);
  assert.equal(cart.count, 0, 'opening the detail sheet adds nothing');
  draft = [M.opt('Beef Slice', 'Large')];
  const key = cart.add(beef.id, draft, 1);
  assert.equal(cart.priced(menu).lines[0].unit_price, 72000);
  cart.inc(key);
  assert.equal(cart.priced(menu).subtotal, 144000);

  // 6–7. Iced Tea; cart has exactly those products
  cart.add(M.item('Iced Tea').id, defaultOptionIds(M.item('Iced Tea')), 1);
  const priced = cart.priced(menu);
  assert.deepEqual(priced.lines.map((l) => [l.name, l.qty, l.line_total]), [['Beef Slice', 2, 144000], ['Iced Tea', 1, 8000]]);
  assert.equal(priced.subtotal, 152000);

  // 8. submit
  const sub = await s.post('/api/guest/orders', { lines: cart.orderLines(menu) }, guest.token);
  assert.equal(sub.status, 201, JSON.stringify(sub.body));
  cart.clear();
  const order = sub.body;
  assert.equal(order.bill.subtotal, 152000);

  // 9. kitchen receives the right items, live
  await kitchenLive.next((e) => e.topic === 'order' && e.entity_id === order.id);
  const hot = (await s.get('/api/kitchen/board', cook)).body;
  const hotItems = hot.columns.waiting.filter((t) => t.order_id === order.id).flatMap((t) => t.items);
  assert.deepEqual(hotItems.map((i) => [i.name, i.qty, i.options_text]), [['Beef Slice', 2, 'Large']]);
  const cold = (await s.get('/api/kitchen/board?group=BAR_PELENGKAP', bar)).body;
  const coldItems = cold.columns.waiting.filter((t) => t.order_id === order.id).flatMap((t) => t.items);
  assert.deepEqual(coldItems.map((i) => [i.name, i.qty]), [['Iced Tea', 1]]);

  // 10–12. accept, start, ready (both stations)
  const act = async (token, action, items) => {
    const r = await s.post('/api/kitchen/act', { action, items: items.map((i) => ({ id: i.id, version: i.version })) }, token);
    assert.equal(r.status, 200);
    assert.ok(r.body.results.every((x) => x.ok), JSON.stringify(r.body));
    return items.map((i) => ({ ...i, version: r.body.results.find((x) => x.id === i.id).version }));
  };
  let b = await act(cook, 'accept', hotItems);
  let c = await act(bar, 'accept', coldItems);
  b = await act(cook, 'start', b);
  c = await act(bar, 'start', c);
  await guestLive.next((e) => e.topic === 'item');
  const mid = (await s.get('/api/guest/view', guest.token)).body;
  assert.ok(mid.orders[0].items.every((i) => i.label === 'Sedang disiapkan'));
  b = await act(cook, 'ready', b);
  c = await act(bar, 'ready', c);

  // 13. waiter gets pickup tasks, live
  await waiterLive.next((e) => e.topic === 'item' && e.table_id === guest.tableId);
  const wb = (await s.get('/api/waiter/board', waiter)).body;
  const tasks = wb.pickup.find((g) => g.table_label === '12');
  assert.deepEqual(tasks.items.map((i) => i.name).sort(), ['Beef Slice', 'Iced Tea']);

  // 14. pickup
  const pick = await s.post('/api/pickups', { items: tasks.items.map((i) => ({ id: i.id, version: i.version })) }, waiter);
  assert.ok(pick.body.results.every((x) => x.ok && x.state === 'PICKED_UP'));

  // 15. delivery verification by the table's code
  const code = (await s.get('/api/admin/config', manager)).body.tables.find((t) => t.label === '12').verify_code;
  const del = await s.post('/api/deliveries', { item_ids: tasks.items.map((i) => i.id), table_code: code }, waiter);
  assert.equal(del.status, 200, JSON.stringify(del.body));

  // 16. customer sees Delivered
  await guestLive.next((e) => e.topic === 'item' && e.at >= Date.now() - 5000);
  const gv = (await s.get('/api/guest/view', guest.token)).body;
  assert.ok(gv.orders[0].items.every((i) => i.state === 'DELIVERED' && i.label === 'Sudah diantar'));
  assert.equal(gv.orders[0].status, 'SELESAI_DIANTAR');

  // 17. manager sees the operational state
  await managerLive.next((e) => e.topic === 'item');
  const ops = (await s.get('/api/manager/ops', manager)).body;
  assert.equal(ops.kpis.active_items, 0);
  assert.equal(ops.kpis.orders_today, 1);
  assert.equal(ops.kpis.orders_fulfilled_today, 1);
  assert.equal(ops.kpis.occupied_tables, 1);
  assert.ok(ops.recent.some((a) => a.action.startsWith('delivery.')));

  // the guest's stream never received another table's events
  assert.ok(guestLive.events.filter((e) => e.event === 'change').every((e) => e.session_id === guest.sessionId || ['menu', 'settings'].includes(e.topic)));
  for (const l of [kitchenLive, waiterLive, guestLive, managerLive]) l.close();

  // 18–19. restart the whole server (all memory gone) and re-read every interface
  await s.restart();
  const gv2 = (await s.get('/api/guest/view', guest.token)).body;
  assert.deepEqual(gv2.orders.map((o) => [o.display_no, o.status]), [[order.display_no, 'SELESAI_DIANTAR']]);
  assert.equal(gv2.bill.subtotal, 152000);
  assert.equal(gv2.bill.payment_status, 'UNPAID', 'payment is never assumed');
  const detail = (await s.get('/api/orders/' + order.id, manager)).body;
  assert.deepEqual(detail.items.map((i) => [i.name, i.unit_price, i.state]), [['Beef Slice', 72000, 'DELIVERED'], ['Iced Tea', 8000, 'DELIVERED']]);
  assert.deepEqual(detail.items[0].events.map((e) => e.to_state), ['SUBMITTED', 'ACKNOWLEDGED', 'PREPARING', 'READY', 'PICKED_UP', 'DELIVERED']);
  const hot2 = (await s.get('/api/kitchen/board', cook)).body;
  assert.ok(!JSON.stringify(hot2.columns).includes(order.id), 'delivered items are no longer on the kitchen board');
  assert.ok(hot2.history.some((h) => h.display_no === order.display_no), 'but appear in pickup history');
  const wb2 = (await s.get('/api/waiter/board', waiter)).body;
  assert.equal(wb2.tables.find((t) => t.label === '12').counts.delivered, 2);

  // close out: record the payment the restaurant actually received, then close the table
  const cashier = await s.login('kasir');
  const pay = await s.post(`/api/sessions/${guest.sessionId}/payments`, { amount: 152000, method: 'CASH' }, cashier);
  assert.equal(pay.body.bill.payment_status, 'PAID');
  const close = await s.post(`/api/tables/${guest.tableId}/close`, {}, waiter);
  assert.equal(close.status, 200, JSON.stringify(close.body));
  assert.equal(close.body.occupancy, 'CLEANING');
  const after = await s.post('/api/guest/orders', { lines: [{ menu_item_id: M.item('Iced Tea').id, option_ids: [M.opt('Iced Tea', 'Normal')], qty: 1, quoted_unit_price: 8000 }] }, guest.token);
  assert.equal(after.body.error.code, 'SESSION_CLOSED', 'a closed table cannot order');
  const summary = await s.get('/api/guest/view', guest.token);
  assert.equal(summary.status, 200, 'guest can still read the summary for a while');
  assert.equal(summary.body.session.state, 'CLOSED');
  assert.equal((await s.post(`/api/tables/${guest.tableId}/cleaned`, {}, waiter)).body.occupancy, 'VACANT');
});

test('late items raise a delay incident once; disconnected kitchen tablet raises one and recovers', async () => {
  const waiter = await s.login('rudi');
  const cook = await s.login('budi');
  const manager = await s.login('dina');
  const guest = await s.seatGuests('2', waiter, 1);
  const M = menuIndex((await s.get('/api/menu', guest.token)).body);
  const r = await s.post('/api/guest/orders', { lines: [{ menu_item_id: M.item('Chicken Soup').id, option_ids: [], qty: 1, quoted_unit_price: 32000 }] }, guest.token);
  assert.equal(r.status, 201);
  // move the order's submit time back 10 minutes instead of waiting
  s.app.db.run('UPDATE orders SET submitted_at = submitted_at - 600000 WHERE id = ?', r.body.id);
  s.app.tick();
  s.app.tick();
  let ops = (await s.get('/api/manager/ops', manager)).body;
  const delayed = ops.incidents.filter((i) => i.kind === 'ITEM_DELAYED');
  assert.equal(delayed.length, 1, 'one incident, not one per tick');
  assert.equal(ops.kpis.late_by_stage.ack, 1);
  const board = (await s.get('/api/kitchen/board', cook)).body;
  assert.equal(board.columns.waiting[0].late, true, 'late tickets sort first and are flagged');

  // the cook's tablet is monitored; silence for > 60 s opens an incident, a heartbeat closes it
  await s.post('/api/devices/heartbeat', {}, cook);
  s.app.db.run(`UPDATE devices SET last_seen_at = last_seen_at - 120000 WHERE kind = 'KITCHEN_TABLET'`);
  s.app.tick();
  ops = (await s.get('/api/manager/ops', manager)).body;
  assert.ok(ops.incidents.some((i) => i.kind === 'DEVICE_DISCONNECTED'));
  assert.ok(ops.kpis.devices_disconnected >= 1);
  await s.post('/api/devices/heartbeat', {}, cook);
  ops = (await s.get('/api/manager/ops', manager)).body;
  assert.ok(!ops.incidents.some((i) => i.kind === 'DEVICE_DISCONNECTED' && i.title.includes('Budi')));
});

test('waiter enters an order for guests without phones; manager voids with reason and PIN', async () => {
  const waiter = await s.login('rudi');
  const manager = await s.login('dina');
  const t = s.seeded.tables['4'];
  const open = await s.post(`/api/tables/${t}/open`, { guests: 3 }, waiter);
  const M = menuIndex((await s.get('/api/menu', waiter)).body);
  const r = await s.post('/api/staff-orders', { session_id: open.body.session_id, lines: [{ menu_item_id: M.item('Vegetable Platter').id, option_ids: [], qty: 2 }] }, waiter);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.source, 'STAFF');
  assert.equal(r.body.items[0].line_total, 56000);
  const item = r.body.items[0];
  const noPin = await s.post(`/api/items/${item.id}/void`, { version: item.version, reason: 'Salah input' }, manager);
  assert.equal(noPin.body.error.code, 'PIN_REQUIRED');
  const waiterVoid = await s.post(`/api/items/${item.id}/void`, { version: item.version, reason: 'Salah input', pin: pinOf('rudi') }, waiter);
  assert.equal(waiterVoid.status, 403);
  // a submitted item is cancelled (not voided) by staff with a reason
  const cancel = await s.post(`/api/items/${item.id}/cancel`, { version: item.version, reason: 'Tamu berubah pikiran' }, waiter);
  assert.equal(cancel.body.state, 'CANCELLED');
  const bill = (await s.get(`/api/sessions/${open.body.session_id}/bill`, manager)).body;
  assert.equal(bill.total, 0);
  const close = await s.post(`/api/tables/${t}/close`, {}, waiter);
  assert.equal(close.status, 200, 'nothing owed, nothing active: closes without override');
});
