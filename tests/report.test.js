// Service recap for field tests and shift reviews: step times, delivery accuracy, problems, requests, payments.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, menuIndex } from './helpers.js';
import { stats, zonedMs } from '../server/services/reports.js';

let s; let sari; let budi; let ayu; let dina; let kasir; let M;
before(async () => {
  s = await startServer();
  [sari, budi, ayu, dina, kasir] = await Promise.all(['sari', 'budi', 'ayu', 'dina', 'kasir'].map((u) => s.login(u)));
});
after(async () => { await s.close(); });

test('helpers: median / P90 / max, and wall-clock times in the restaurant timezone', () => {
  assert.deepEqual(stats([4, 1, 3, 2]), { n: 4, median: 3, p90: 4, max: 4 });
  assert.deepEqual(stats([7]), { n: 1, median: 7, p90: 7, max: 7 });
  assert.deepEqual(stats([null, -1]), { n: 0, median: null, p90: null, max: null });
  assert.equal(zonedMs('2026-11-20', '00:00', 'Asia/Jakarta'), Date.UTC(2026, 10, 19, 17, 0), 'Jakarta is UTC+7');
  assert.equal(zonedMs('2026-11-20', '14:42', 'Asia/Jakarta'), Date.UTC(2026, 10, 20, 7, 42));
});

test('the recap measures each step, wrong-table attempts, unavailable items, requests and payments', async () => {
  const g = await s.seatGuests('8', sari, 3);
  M = menuIndex((await s.get('/api/menu', g.token)).body);
  const o = await s.post('/api/guest/orders', { lines: [
    { menu_item_id: M.item('Tom Yum Soup').id, option_ids: [M.opt('Tom Yum Soup', 'Sedang')], qty: 1, quoted_unit_price: 38000 },
    { menu_item_id: M.item('Iced Tea').id, option_ids: [M.opt('Iced Tea', 'Normal')], qty: 2, quoted_unit_price: 8000 },
    { menu_item_id: M.item('Shrimp Paste').id, option_ids: [], qty: 1, quoted_unit_price: 18000 },
  ] }, g.token);
  assert.equal(o.status, 201, JSON.stringify(o.body));
  const item = (name) => o.body.items.find((i) => i.name === name);
  const fresh = async (name) => (await s.get('/api/orders/' + o.body.id, dina)).body.items.find((i) => i.name === name);
  const step = async (cook, name, action) => { const i = await fresh(name); const r = await s.post('/api/kitchen/act', { action, items: [{ id: i.id, version: i.version }] }, cook); assert.equal(r.body.results[0].ok, true, JSON.stringify(r.body)); };
  for (const a of ['accept', 'start', 'ready']) { await step(budi, 'Tom Yum Soup', a); await step(ayu, 'Iced Tea', a); }
  const paste = item('Shrimp Paste');
  assert.equal((await s.post('/api/kitchen/unavailable', { item_id: paste.id, version: paste.version, scope: 'ITEM', reason_code: 'OUT_OF_STOCK' }, budi)).status, 200);

  const soup = await fresh('Tom Yum Soup'); const tea = await fresh('Iced Tea');
  assert.equal((await s.post('/api/pickups', { items: [{ id: soup.id, version: soup.version }, { id: tea.id, version: tea.version }] }, sari)).status, 200);
  const codes = (await s.get('/api/admin/config', dina)).body.tables;
  const wrong = await s.post('/api/deliveries', { item_ids: [soup.id, tea.id], table_code: codes.find((t) => t.label === '3').verify_code }, sari);
  assert.equal(wrong.body.error.code, 'TABLE_MISMATCH');
  const ok = await s.post('/api/deliveries', { item_ids: [soup.id, tea.id], table_code: codes.find((t) => t.label === '8').verify_code }, sari);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal((await s.post(`/api/items/${paste.id}/followup-done`, {}, sari)).status, 200);
  const req = await s.post('/api/guest/assistance', { kind: 'CUTLERY' }, g.token);
  await s.post(`/api/assistance/${req.body.id}/ack`, {}, sari);
  await s.post(`/api/assistance/${req.body.id}/done`, {}, sari);
  const due = (await s.get(`/api/sessions/${g.sessionId}/bill`, kasir)).body.due;
  await s.post(`/api/sessions/${g.sessionId}/payments`, { amount: 20000, method: 'CASH' }, kasir);
  await s.post(`/api/sessions/${g.sessionId}/payments`, { amount: due - 20000, method: 'QRIS_EXTERNAL', reference: 'QR-001' }, kasir);

  // Fix the step times so the arithmetic is exact (seconds after the order was sent).
  const T = s.app.db.get('SELECT submitted_at FROM orders WHERE id = ?', o.body.id).submitted_at;
  const setTimes = (id, ack, ready, picked, delivered) => s.app.db.run(
    'UPDATE order_items SET acknowledged_at = ?, started_at = ?, ready_at = ?, picked_up_at = ?, delivered_at = ? WHERE id = ?',
    T + ack * 1000, T + ack * 1000, T + ready * 1000, T + picked * 1000, T + delivered * 1000, id);
  setTimes(soup.id, 60, 600, 660, 780);  // accept 60, cook 540 (Kuah target 600), pass 60, carry 120, ready→delivered 180
  setTimes(tea.id, 30, 150, 660, 780);   // accept 30, cook 120 (Minuman target 240), pass 510, carry 120, ready→delivered 630

  const rec = (await s.get('/api/reports/service', dina)).body;
  assert.deepEqual([rec.summary.orders, rec.summary.guest_orders, rec.summary.tables_served, rec.summary.items, rec.summary.portions, rec.summary.delivered, rec.summary.unavailable, rec.summary.still_open],
    [1, 1, 1, 3, 4, 2, 1, 0]);
  const st = rec.stages;
  assert.deepEqual([st.accept.median, st.accept.max, st.accept.ok, st.accept.n], [45, 60, 2, 2], 'ack target 120 s');
  assert.deepEqual([st.cook.median, st.cook.ok, st.cook.n], [330, 2, 2], 'both within their station targets');
  assert.deepEqual([st.pass.median, st.pass.max, st.pass.ok], [285, 510, 1], 'pickup target 180 s');
  assert.deepEqual([st.carry.median, st.carry.ok], [120, 2]);
  assert.deepEqual([st.ready_to_delivered.median, st.ready_to_delivered.p90, st.ready_to_delivered.max, st.ready_to_delivered.target_sec, st.ready_to_delivered.ok, st.ready_to_delivered.n],
    [405, 630, 630, 360, 1, 2], 'the field-test number: ready → delivered against pickup + delivery targets');
  assert.equal(st.total.median, 780);
  const kuah = rec.stations.find((x) => x.code === 'KUAH');
  assert.deepEqual([kuah.items, kuah.cook.median, kuah.cook_ok, kuah.ready_target_sec], [1, 540, 1, 600]);
  assert.equal(rec.stations.find((x) => x.code === 'DAGING').unavailable, 1);

  assert.deepEqual([rec.accuracy.deliveries_code, rec.accuracy.deliveries_manual, rec.accuracy.wrong_table_attempts], [1, 0, 1]);
  assert.deepEqual([rec.accuracy.mismatches[0].table, rec.accuracy.mismatches[0].code_of, rec.accuracy.mismatches[0].staff_name], ['8', '3', 'Sari']);
  assert.deepEqual([rec.problems.unavailable_items, rec.problems.followed_up, rec.problems.followup.n], [1, 1, 1]);
  assert.ok(rec.problems.incidents.some((i) => i.kind === 'ITEM_UNAVAILABLE' && i.n === 1));
  assert.deepEqual(rec.requests.map((q) => [q.kind, q.n, q.done]), [['CUTLERY', 1, 1]]);

  const pay = Object.fromEntries(rec.money.payments.map((p) => [p.method, p.total]));
  assert.deepEqual(pay, { CASH: 20000, QRIS_EXTERNAL: due - 20000 });
  assert.deepEqual([rec.money.payments_total, rec.money.billed_total, rec.money.billed_due, rec.money.billed_subtotal], [due, due, 0, 38000 + 16000], 'unavailable item not billed');
  assert.equal(rec.items.length, 3);
  assert.equal(rec.items.find((i) => i.name === 'Iced Tea').pass_sec, 510);
});

test('shift windows: other days are empty, a window can run past midnight, bad input and other roles are refused', async () => {
  const old = (await s.get('/api/reports/service?date=2000-01-01&from=17:00&to=23:00', dina)).body;
  assert.deepEqual([old.summary.orders, old.stages.ready_to_delivered.n, old.stages.ready_to_delivered.median], [0, 0, null]);
  assert.equal(old.end - old.start, 6 * 3600_000);
  const late = (await s.get('/api/reports/service?date=2026-11-20&from=17:00&to=02:00', dina)).body;
  assert.equal(late.start, Date.UTC(2026, 10, 20, 10, 0), '17:00 Jakarta');
  assert.equal(late.end - late.start, 9 * 3600_000, 'ends 02:00 the next morning');
  const whole = (await s.get('/api/reports/service?date=2026-11-20', dina)).body;
  assert.equal(whole.end - whole.start, 24 * 3600_000);
  assert.equal((await s.get('/api/reports/service?from=25:00', dina)).body.error.code, 'RANGE_INVALID');
  assert.equal((await s.get('/api/reports/service?date=20-11-2026', dina)).body.error.code, 'RANGE_INVALID');
  assert.equal((await s.get('/api/reports/service', kasir)).status, 403, 'cashiers do not see service times');
  assert.equal((await s.get('/api/reports/service', sari)).status, 403);
});
