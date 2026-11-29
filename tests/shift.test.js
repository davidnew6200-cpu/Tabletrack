// Shift-level risks: open bills across midnight, extending a table session without splitting the bill,
// and safe retries of a waiter's manual order after a lost connection.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, menuIndex } from './helpers.js';

let s; let sari; let kasir; let budi; let M;
before(async () => {
  s = await startServer();
  [sari, kasir, budi] = await Promise.all(['sari', 'kasir', 'budi'].map((u) => s.login(u)));
});
after(async () => { await s.close(); });

const tea = (qty = 1) => ({ menu_item_id: M.item('Iced Tea').id, option_ids: [M.opt('Iced Tea', 'Normal')], qty, quoted_unit_price: 8000 });

test('an unpaid bill from a previous day is still listed as open; paid bills drop off', async () => {
  const g = await s.seatGuests('8', sari, 2);
  M = menuIndex((await s.get('/api/menu', g.token)).body);
  const o = await s.post('/api/guest/orders', { lines: [tea(2)] }, g.token);
  assert.equal(o.status, 201);
  s.app.db.run(`UPDATE orders SET business_date = '2000-01-01' WHERE id = ?`, o.body.id); // the order was placed "yesterday"
  const today = (await s.get('/api/orders', kasir)).body;
  assert.ok(!today.orders.some((x) => x.id === o.body.id), 'not in today\'s list');
  const open = (await s.get('/api/bills/open', kasir)).body.bills;
  const bill = open.find((b) => b.session_id === g.sessionId);
  assert.ok(bill, 'still found among open bills');
  assert.deepEqual([bill.table_label, bill.due, bill.payment_status, bill.business_date], ['8', 16000, 'UNPAID', '2000-01-01']);
  const old = (await s.get('/api/orders?date=2000-01-01', kasir)).body;
  assert.ok(old.orders.some((x) => x.id === o.body.id), 'a past date can be searched');
  await s.post(`/api/sessions/${g.sessionId}/payments`, { amount: 10000, method: 'CASH' }, kasir);
  assert.equal((await s.get('/api/bills/open', kasir)).body.bills.find((b) => b.session_id === g.sessionId).payment_status, 'PARTIAL');
  await s.post(`/api/sessions/${g.sessionId}/payments`, { amount: 6000, method: 'CASH' }, kasir);
  assert.ok(!(await s.get('/api/bills/open', kasir)).body.bills.some((b) => b.session_id === g.sessionId), 'paid bills drop off');
  assert.equal((await s.get('/api/bills/open', sari)).status, 403, 'waiters do not see the cashier list');
});

test('an expired session is extended in place: same session, one bill, guest phones keep working', async () => {
  const g = await s.seatGuests('9', sari, 3);
  await s.post('/api/guest/orders', { lines: [tea(1)] }, g.token);
  s.app.db.run('UPDATE table_sessions SET expires_at = ? WHERE id = ?', Date.now() - 1000, g.sessionId);
  s.app.db.run('UPDATE guest_tokens SET expires_at = ? WHERE session_id = ?', Date.now() - 1000, g.sessionId);
  s.app.tick();
  const blocked = await s.post('/api/guest/orders', { lines: [tea(2)] }, g.token);
  assert.equal(blocked.status, 401, 'the expired session stops ordering');
  const q = new URL('http://x' + s.seeded.links['9'].guest_link).searchParams;
  const rescan = await s.post('/api/guest/join', { table_id: q.get('t'), v: q.get('v'), sig: q.get('k') });
  assert.equal(rescan.body.error.code, 'SESSION_EXPIRED', 'rescanning says the session expired, not that the table is closed');
  const inc = (await s.get('/api/manager/ops', await s.login('dina'))).body.incidents.find((i) => i.kind === 'SESSION_EXPIRED' && i.table_label === '9');
  assert.ok(inc, 'manager was alerted');

  assert.equal((await s.post(`/api/tables/${g.tableId}/extend`, { hours: 9 }, sari)).body.error.code, 'HOURS_INVALID');
  assert.equal((await s.post(`/api/tables/${g.tableId}/extend`, { hours: 2 }, budi)).status, 403, 'cooks cannot extend sessions');
  const ext = await s.post(`/api/tables/${g.tableId}/extend`, { hours: 2 }, sari);
  assert.equal(ext.status, 200, JSON.stringify(ext.body));
  assert.equal(ext.body.session_id, g.sessionId, 'same session');
  assert.equal(ext.body.reactivated, true);
  assert.ok(ext.body.expires_at > Date.now() + 1.9 * 3600_000);

  const again = await s.post('/api/guest/orders', { lines: [tea(2)] }, g.token);
  assert.equal(again.status, 201, 'the same phone orders again without rescanning');
  const view = (await s.get('/api/guest/view', g.token)).body;
  assert.equal(view.session.state, 'ACTIVE');
  assert.equal(view.orders.length, 2);
  assert.equal(view.bill.subtotal, 24000, 'both orders on one bill');
  const detail = (await s.get('/api/incidents/' + inc.id, await s.login('dina'))).body;
  assert.deepEqual([detail.state, detail.decision], ['RESOLVED', 'SESI_DIPERPANJANG']);

  const active = await s.post(`/api/tables/${g.tableId}/extend`, { hours: 1 }, sari);
  assert.equal(active.body.reactivated, false, 'an active session can be extended before it expires');
  assert.ok(active.body.expires_at - ext.body.expires_at >= 3600_000 - 1000);
  const vacant = s.seeded.tables['10'];
  assert.equal((await s.post(`/api/tables/${vacant}/extend`, { hours: 1 }, sari)).body.error.code, 'NO_SESSION');
});

test('order numbers never repeat, even when an earlier order has a different business date', async () => {
  const g = await s.seatGuests('11', sari, 2);
  const a = await s.post('/api/guest/orders', { lines: [tea(1)] }, g.token);
  const b = await s.post('/api/guest/orders', { lines: [tea(3)] }, g.token);
  s.app.db.run(`UPDATE orders SET business_date = '2000-01-02' WHERE id = ?`, a.body.id); // today's count drops by one
  const c = await s.post('/api/guest/orders', { lines: [tea(4)] }, g.token);
  assert.equal(c.status, 201, JSON.stringify(c.body));
  assert.notEqual(c.body.display_no, b.body.display_no);
});

test('a waiter retrying a manual order with the same request id gets the same order, not a second one', async () => {
  const open = await s.post(`/api/tables/${s.seeded.tables['7']}/open`, { guests: 2 }, sari);
  const body = { session_id: open.body.session_id, lines: [{ menu_item_id: M.item('Mineral Water').id, option_ids: [], qty: 1 }] };
  const key = 'manual-retry-' + Date.now();
  const first = await s.post('/api/staff-orders', body, sari, key);
  const retry = await s.post('/api/staff-orders', body, sari, key);
  assert.equal(first.status, 201);
  assert.equal(retry.body.id, first.body.id);
  assert.equal(retry.body.replayed, true);
  const sheet = (await s.get(`/api/tables/${s.seeded.tables['7']}/sheet`, sari)).body;
  assert.equal(sheet.orders.length, 1);
});
