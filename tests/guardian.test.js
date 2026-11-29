// TableTrack 3.0 Milestone 1 — Smart Order Guardian: forgotten food, left-behind dishes, repeated reports,
// task claiming and manager override, QR delivery check, table completion and the honest guest delay note.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, menuIndex, config } from './helpers.js';
import { scanGuardian } from '../server/services/guardian.js';
import { openDb } from '../server/db.js';
import { seed } from '../scripts/seed.js';

let s; let sari; let rudi; let budi; let ayu; let dina; let M; let links;
before(async () => {
  s = await startServer();
  [sari, rudi, budi, ayu, dina] = await Promise.all(['sari', 'rudi', 'budi', 'ayu', 'dina'].map((u) => s.login(u)));
  links = Object.fromEntries((await s.get('/api/admin/config', dina)).body.tables.map((t) => [t.label, t]));
});
after(async () => { await s.close(); });

const soup = () => ({ menu_item_id: M.item('Tom Yum Soup').id, option_ids: [M.opt('Tom Yum Soup', 'Sedang')], qty: 1, quoted_unit_price: 38000 });
const tea = (qty = 1) => ({ menu_item_id: M.item('Iced Tea').id, option_ids: [M.opt('Iced Tea', 'Normal')], qty, quoted_unit_price: 8000 });
const water = () => ({ menu_item_id: M.item('Mineral Water').id, option_ids: [], qty: 1, quoted_unit_price: 6000 });
const COOK = { KUAH: () => budi, DAGING: () => budi, GORENGAN: () => budi, PELENGKAP: () => ayu, MINUMAN: () => ayu };

async function seatAndOrder(label, lines) {
  const g = await s.seatGuests(label, Number(label) <= 6 ? rudi : sari, 2); // zone A = tables 1–6 (Rudi), zone B = 7–12 (Sari)
  if (!M) M = menuIndex((await s.get('/api/menu', g.token)).body);
  const o = await s.post('/api/guest/orders', { lines: typeof lines === 'function' ? lines() : lines }, g.token);
  assert.equal(o.status, 201, JSON.stringify(o.body));
  return { g, o: o.body };
}
const items = async (orderId) => (await s.get('/api/orders/' + orderId, dina)).body.items;
const item = async (orderId, name) => (await items(orderId)).find((i) => i.name === name);
async function cookToReady(orderId, name) {
  for (const action of ['accept', 'start', 'ready']) {
    const i = await item(orderId, name);
    const r = await s.post('/api/kitchen/act', { action, items: [{ id: i.id, version: i.version }] }, COOK[i.station_code]());
    assert.equal(r.body.results[0].ok, true, JSON.stringify(r.body));
  }
}
/** Run one guardian pass as if `sec` seconds had passed. */
function scanIn(sec) {
  const db = s.app.db;
  const r = db.get('SELECT * FROM restaurants');
  db.tx(() => scanGuardian(db, r, Date.now() + sec * 1000));
}
const tasksOf = (kind, tableLabel) => s.app.db.all(`SELECT t.* FROM tasks t JOIN dining_tables d ON d.id = t.table_id WHERE t.kind = ? AND d.label = ? ORDER BY t.created_at`, kind, tableLabel);
const R = () => s.app.db.get('SELECT * FROM restaurants');

test('Scenario 3 — forgotten food: one task per table at the pickup target, not duplicated, closed and recorded when picked up', async () => {
  const { o } = await seatAndOrder('8', () => [soup(), tea(2)]);
  await cookToReady(o.id, 'Tom Yum Soup');
  await cookToReady(o.id, 'Iced Tea');
  scanIn(R().pickup_target_sec - 30);
  assert.equal(tasksOf('PICKUP_OVERDUE', '8').length, 0, 'nothing before the target');
  scanIn(R().pickup_target_sec + 5);
  scanIn(R().pickup_target_sec + 10);
  const [t] = tasksOf('PICKUP_OVERDUE', '8');
  assert.ok(t, 'task raised at the target');
  assert.equal(tasksOf('PICKUP_OVERDUE', '8').length, 1, 'one task for the table, not one per dish, and not duplicated');
  assert.deepEqual([t.state, t.eligible_role, t.title], ['OPEN', 'WAITER', 'Ambil 2 item untuk Meja 8']);
  assert.match(t.detail, /Tom Yum Soup ×1, Iced Tea ×2/);
  const mine = (await s.get('/api/waiter/board', sari)).body.tasks;
  assert.ok(mine.some((x) => x.id === t.id && x.can_claim), 'zone B waiter sees it on her board and can claim it');
  assert.ok(!(await s.get('/api/waiter/board', rudi)).body.tasks.some((x) => x.id === t.id), 'zone A waiter does not by default');
  assert.ok((await s.get('/api/waiter/board?scope=all', rudi)).body.tasks.some((x) => x.id === t.id), 'but sees it with scope=all');
  assert.equal((await s.post(`/api/tasks/${t.id}/done`, { note: 'sudah' }, sari)).body.error.code, 'DONE_BY_ITEM', 'cannot be ticked off while food waits');

  const [a, b] = [await item(o.id, 'Tom Yum Soup'), await item(o.id, 'Iced Tea')];
  await s.post('/api/pickups', { items: [{ id: a.id, version: a.version }] }, sari);
  assert.equal(s.app.db.get('SELECT state FROM tasks WHERE id = ?', t.id).state, 'OPEN', 'still open while one dish waits');
  await s.post('/api/pickups', { items: [{ id: b.id, version: b.version }] }, sari);
  const done = s.app.db.get('SELECT * FROM tasks WHERE id = ?', t.id);
  assert.deepEqual([done.state, done.outcome, done.outcome_note], ['DONE', 'RESOLVED_BY_EVENT', 'Diambil oleh Sari']);
  assert.equal(done.done_by, s.app.db.get(`SELECT id FROM staff WHERE username = 'sari'`).id);
  const ev = s.app.db.all('SELECT action FROM task_events WHERE task_id = ? ORDER BY id', t.id).map((x) => x.action);
  assert.deepEqual(ev, ['CREATE', 'AUTO_CLOSE']);
  scanIn(R().pickup_target_sec * 3);
  assert.equal(tasksOf('PICKUP_OVERDUE', '8').length, 1, 'no new task once the food moved');
  const dev = s.app.db.get(`SELECT device_id FROM item_events WHERE item_id = ? AND to_state = 'PICKED_UP'`, a.id);
  assert.ok(dev.device_id, 'item history now records the device');

  // Delivery overdue: assigned to the carrier, closed by the delivery.
  scanIn(R().delivery_target_sec + 5);
  const [d] = tasksOf('DELIVERY_OVERDUE', '8');
  assert.deepEqual([d.state, d.assigned_to, d.title], ['CLAIMED', done.done_by, 'Antar 2 item ke Meja 8']);
  await s.post('/api/deliveries', { item_ids: [a.id, b.id], table_code: links['8'].verify_code }, sari);
  assert.equal(s.app.db.get('SELECT outcome_note FROM tasks WHERE id = ?', d.id).outcome_note, 'Diantar oleh Sari');
});

test('item left behind, escalation at twice the threshold, manager priority sticks', async () => {
  const { o } = await seatAndOrder('9', () => [soup(), water()]);
  await cookToReady(o.id, 'Mineral Water');
  const w = await item(o.id, 'Mineral Water');
  await s.post('/api/pickups', { items: [{ id: w.id, version: w.version }] }, sari);
  await s.post('/api/deliveries', { item_ids: [w.id], table_code: links['9'].verify_code }, sari);
  scanIn(R().straggler_sec - 30);
  assert.equal(tasksOf('ITEM_LEFT_BEHIND', '9').length, 0);
  scanIn(R().straggler_sec + 5);
  const [t] = tasksOf('ITEM_LEFT_BEHIND', '9');
  assert.ok(t, 'soup still in the kitchen 5 min after the water was delivered');
  assert.equal(t.title, 'Cek Tom Yum Soup ×1 untuk Meja 9 ke dapur');
  assert.equal(t.priority, 'NORMAL');
  scanIn(R().straggler_sec * 2 + 10);
  assert.equal(s.app.db.get('SELECT priority FROM tasks WHERE id = ?', t.id).priority, 'HIGH', 'escalated at twice the threshold');
  const v = s.app.db.get('SELECT version FROM tasks WHERE id = ?', t.id).version;
  assert.equal((await s.post(`/api/tasks/${t.id}/priority`, { version: v, priority: 'NORMAL' }, sari)).status, 403, 'waiters cannot change priority');
  assert.equal((await s.post(`/api/tasks/${t.id}/priority`, { version: v, priority: 'NORMAL' }, dina)).body.priority, 'NORMAL');
  scanIn(R().straggler_sec * 4);
  assert.equal(s.app.db.get('SELECT priority FROM tasks WHERE id = ?', t.id).priority, 'NORMAL', 'the guardian leaves a manager decision alone');
  await cookToReady(o.id, 'Tom Yum Soup');
  const closed = s.app.db.get('SELECT * FROM tasks WHERE id = ?', t.id);
  assert.deepEqual([closed.state, closed.outcome_note], ['DONE', 'Siap di pass oleh Budi'], 'closes when the soup is ready');
});

test('Scenario 5 — two waiters claim the same task: one wins, the other is told who has it', async () => {
  const { o } = await seatAndOrder('10', () => [soup(), water()]);
  await cookToReady(o.id, 'Mineral Water');
  const w = await item(o.id, 'Mineral Water');
  await s.post('/api/pickups', { items: [{ id: w.id, version: w.version }] }, sari);
  await s.post('/api/deliveries', { item_ids: [w.id], table_code: links['10'].verify_code }, sari);
  scanIn(R().straggler_sec + 5);
  const [t] = tasksOf('ITEM_LEFT_BEHIND', '10');
  const [x, y] = await Promise.all([s.post(`/api/tasks/${t.id}/claim`, { version: t.version }, sari), s.post(`/api/tasks/${t.id}/claim`, { version: t.version }, rudi)]);
  const ok = [x, y].filter((r) => r.status === 200);
  const lost = [x, y].find((r) => r.status !== 200);
  assert.equal(ok.length, 1, 'exactly one claim succeeds');
  assert.equal(lost.status, 409);
  assert.ok(['TASK_TAKEN', 'VERSION_CONFLICT'].includes(lost.body.error.code));
  assert.ok(lost.body.error.assigned_to_name, 'the loser is told who has it');
  const winner = ok[0].body.assigned_name;
  const board = (await s.get('/api/waiter/board?scope=all', winner === 'Sari' ? rudi : sari)).body.tasks.find((z) => z.id === t.id);
  assert.deepEqual([board.state, board.assigned_name, board.can_claim], ['CLAIMED', winner, false], 'both screens get the same state');
  assert.equal(s.app.db.all(`SELECT 1 FROM task_events WHERE task_id = ? AND action = 'CLAIM'`, t.id).length, 1);
});

test('Scenario 7 — a manager reassigns an overdue task; the old assignee can no longer complete it; everything is logged', async () => {
  const { o } = await seatAndOrder('11', () => [soup(), water()]);
  await cookToReady(o.id, 'Mineral Water');
  const w = await item(o.id, 'Mineral Water');
  await s.post('/api/pickups', { items: [{ id: w.id, version: w.version }] }, sari);
  await s.post('/api/deliveries', { item_ids: [w.id], table_code: links['11'].verify_code }, sari);
  scanIn(R().straggler_sec + 5);
  const [t] = tasksOf('ITEM_LEFT_BEHIND', '11');
  const claimed = (await s.post(`/api/tasks/${t.id}/claim`, { version: t.version }, sari)).body;
  const rudiId = s.app.db.get(`SELECT id FROM staff WHERE username = 'rudi'`).id;
  assert.equal((await s.post(`/api/tasks/${t.id}/assign`, { version: claimed.version, staff_id: rudiId }, sari)).status, 403, 'waiters cannot reassign');
  const moved = (await s.post(`/api/tasks/${t.id}/assign`, { version: claimed.version, staff_id: rudiId }, dina)).body;
  assert.deepEqual([moved.state, moved.assigned_name, moved.assigned_by_name], ['CLAIMED', 'Rudi', 'Dina']);
  const stale = await s.post(`/api/tasks/${t.id}/done`, { version: claimed.version, note: 'sudah dicek' }, sari);
  assert.equal(stale.body.error.code, 'VERSION_CONFLICT', 'a stale screen cannot overwrite the newer assignment');
  const fresh = await s.post(`/api/tasks/${t.id}/done`, { version: moved.version, note: 'sudah dicek' }, sari);
  assert.equal(fresh.status, 403, 'the old assignee cannot complete it');
  assert.match(fresh.body.error.message, /dialihkan ke Rudi/);
  assert.equal((await s.post(`/api/tasks/${t.id}/done`, { version: moved.version }, rudi)).body.error.code, 'NOTE_REQUIRED', 'an outcome is required');
  const done = (await s.post(`/api/tasks/${t.id}/done`, { version: moved.version, note: 'Dapur: 3 menit lagi, tamu sudah dikabari' }, rudi)).body;
  assert.deepEqual([done.state, done.outcome, done.done_by_name], ['DONE', 'HANDLED', 'Rudi']);
  const ev = s.app.db.all('SELECT action, note FROM task_events WHERE task_id = ? ORDER BY id', t.id);
  assert.deepEqual(ev.map((e) => e.action), ['CREATE', 'CLAIM', 'ASSIGN', 'DONE']);
  assert.equal(ev[2].note, 'Sari → Rudi');
  assert.ok(s.app.db.get(`SELECT 1 FROM audit_log WHERE action = 'task.assign' AND entity_id = ?`, t.id), 'the decision is in the audit log');
  scanIn(R().straggler_sec * 3);
  assert.equal(tasksOf('ITEM_LEFT_BEHIND', '11').length, 1, 'a task closed by hand is not raised again for the same dish');
  assert.equal((await s.post(`/api/tasks/${t.id}/claim`, {}, sari)).body.error.code, 'TASK_CLOSED');
});

test('repeated missing reports at one table raise one manager task; waiters cannot take it', async () => {
  const { g, o } = await seatAndOrder('12', () => [tea(1), water()]);
  for (const n of ['Iced Tea', 'Mineral Water']) await cookToReady(o.id, n);
  const list = await items(o.id);
  await s.post('/api/pickups', { items: list.map((i) => ({ id: i.id, version: i.version })) }, sari);
  await s.post('/api/deliveries', { item_ids: list.map((i) => i.id), table_code: links['12'].verify_code }, sari);
  await s.post('/api/guest/report-missing', { item_id: list[0].id, note: 'Belum sampai' }, g.token);
  scanIn(1);
  assert.equal(tasksOf('REPEATED_MISSING', '12').length, 0, 'one report is an incident, not a pattern');
  await s.post('/api/guest/report-missing', { item_id: list[1].id, note: 'Belum sampai juga' }, g.token);
  scanIn(1); scanIn(2);
  const all = tasksOf('REPEATED_MISSING', '12');
  assert.equal(all.length, 1);
  assert.deepEqual([all[0].eligible_role, all[0].priority, all[0].title], ['MANAGER', 'HIGH', 'Meja 12: 2 laporan item belum diterima']);
  assert.equal((await s.post(`/api/tasks/${all[0].id}/claim`, {}, sari)).status, 403);
  assert.ok(!(await s.get('/api/waiter/board?scope=all', sari)).body.tasks.some((x) => x.id === all[0].id), 'not on waiter boards');
  assert.ok((await s.get('/api/manager/ops', dina)).body.tasks.some((x) => x.id === all[0].id), 'on the manager overview');
  assert.equal((await s.post(`/api/tasks/${all[0].id}/claim`, {}, dina)).body.state, 'CLAIMED');
});

test('Scenario 4 — QR delivery check: another table\'s QR or a forged QR is rejected and recorded; the right QR delivers', async () => {
  const { o } = await seatAndOrder('7', () => [water()]);
  await cookToReady(o.id, 'Mineral Water');
  const w = await item(o.id, 'Mineral Water');
  await s.post('/api/pickups', { items: [{ id: w.id, version: w.version }] }, sari);
  const host = 'https://tabletrack.example';
  const wrong = await s.post('/api/deliveries', { item_ids: [w.id], table_qr: host + links['3'].guest_link }, sari);
  assert.deepEqual([wrong.status, wrong.body.error.code, wrong.body.error.scanned_table, wrong.body.error.via], [422, 'TABLE_MISMATCH', '3', 'QR']);
  const forged = await s.post('/api/deliveries', { item_ids: [w.id], table_qr: host + links['7'].guest_link.replace(/k=[^&]+/, 'k=AAAAAAAAAAAAAAAA') }, sari);
  assert.equal(forged.body.error.code, 'QR_INVALID');
  assert.equal(s.app.db.get('SELECT count(*) AS n FROM audit_log WHERE action = ? ', 'delivery.qr_invalid').n, 1, 'forged QR recorded');
  assert.ok(s.app.db.get(`SELECT 1 FROM audit_log WHERE action = 'delivery.mismatch' AND after_json LIKE '%"via":"QR"%'`), 'wrong-table QR recorded');
  assert.equal((await item(o.id, 'Mineral Water')).state, 'PICKED_UP', 'item status unchanged');
  const ok = await s.post('/api/deliveries', { item_ids: [w.id], table_qr: host + links['7'].guest_link }, sari);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.code_source, 'QR');
  assert.equal(s.app.db.get('SELECT code_source FROM deliveries WHERE id = ?', ok.body.delivery_id).code_source, 'QR');
  assert.ok(s.app.db.get(`SELECT 1 FROM audit_log WHERE action = 'delivery.qr' AND entity_id = ?`, ok.body.delivery_id));
});

test('table completion for waiter and guest; honest delay note only when late; incident shows last step and a suggestion', async () => {
  const { g, o } = await seatAndOrder('5', () => [soup(), tea(1), water()]);
  for (const n of ['Iced Tea', 'Mineral Water']) await cookToReady(o.id, n);
  const tw = (await items(o.id)).filter((i) => i.name !== 'Tom Yum Soup');
  await s.post('/api/pickups', { items: [{ id: tw[0].id, version: tw[0].version }] }, rudi);
  await s.post('/api/deliveries', { item_ids: [tw[0].id], table_code: links['5'].verify_code }, rudi);
  const sheet = (await s.get(`/api/tables/${links['5'].id}/sheet`, rudi)).body;
  assert.deepEqual([sheet.completion.total, sheet.completion.delivered, sheet.completion.ready, sheet.completion.kitchen, sheet.completion.outstanding], [3, 1, 1, 1, 2]);
  assert.deepEqual(sheet.outstanding.map((i) => i.state), ['READY', 'SUBMITTED'], 'outstanding items first, nearest to the guest first');
  let view = (await s.get('/api/guest/view', g.token)).body;
  assert.deepEqual([view.completion.delivered, view.completion.owed], [1, 3]);
  assert.ok(view.orders[0].items.every((i) => !i.delayed), 'nothing is late yet');
  // The water has waited at the pass far longer than the pickup target.
  s.app.db.run('UPDATE order_items SET ready_at = ? WHERE id = ?', Date.now() - (R().pickup_target_sec + 120) * 1000, tw[1].id);
  view = (await s.get('/api/guest/view', g.token)).body;
  let wv = view.orders[0].items.find((i) => i.id === tw[1].id);
  assert.deepEqual([wv.delayed, wv.staff_alerted], [true, false], 'late, staff not yet alerted');
  scanIn(R().pickup_target_sec + 5);
  view = (await s.get('/api/guest/view', g.token)).body;
  wv = view.orders[0].items.find((i) => i.id === tw[1].id);
  assert.deepEqual([wv.delayed, wv.staff_alerted], [true, true], 'late and a task exists');
  assert.ok(!('eta' in wv) && !JSON.stringify(wv).match(/menit lagi/), 'no invented time');
  // An incident about it shows the last confirmed step and a suggested action.
  s.app.db.tx(() => s.app.db.run(`INSERT INTO incidents (id, restaurant_id, display_no, kind, severity, state, subject_key, title, table_id, order_id, item_id, opened_at)
    VALUES ('inc-test', (SELECT id FROM restaurants), 'INS-900', 'ITEM_DELAYED', 'MEDIUM', 'NEW', 'test', 'Air belum diambil', ?, ?, ?, ?)`, links['5'].id, o.id, tw[1].id, Date.now()));
  const inc = (await s.get('/api/incidents/inc-test', dina)).body;
  assert.equal(inc.last_confirmed.to_state, 'READY');
  assert.match(inc.suggested_action, /ambil item ini di pass/i);
  assert.ok(inc.related_tasks.some((x) => x.title.startsWith('Ambil')));
});

test('settings: guardian thresholds are validated and saved; session-expired text points to Perpanjang sesi', async () => {
  const bad = await s.post('/api/admin/settings', { straggler_sec: 10 }, dina);
  assert.equal(bad.status, 400);
  const ok = await s.post('/api/admin/settings', { straggler_sec: 420, missing_repeat_threshold: 3 }, dina);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual([R().straggler_sec, R().missing_repeat_threshold], [420, 3]);
  assert.match(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'ticker.js'), 'utf8'), /Perpanjang sesi/);
});

test('migration: a TableTrack 2.1 database upgrades in place without losing data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tt-migrate-'));
  try {
    const db = openDb(join(dir, 'old.db'));
    db.exec('CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
    db.exec(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'migrations', '001_init.sql'), 'utf8'));
    db.run('INSERT INTO schema_migrations VALUES (?, ?)', '001_init.sql', Date.now());
    seed(db, config);
    const before = ['staff', 'dining_tables', 'menu_items', 'audit_log'].map((t) => db.get(`SELECT count(*) AS n FROM ${t}`).n);
    assert.deepEqual(db.migrate(), ['002_guardian.sql', '003_smart_ops.sql']);
    const after = ['staff', 'dining_tables', 'menu_items', 'audit_log'].map((t) => db.get(`SELECT count(*) AS n FROM ${t}`).n);
    assert.deepEqual(after, before, 'existing rows kept');
    const r = db.get('SELECT straggler_sec, missing_repeat_threshold FROM restaurants');
    assert.deepEqual([r.straggler_sec, r.missing_repeat_threshold], [300, 2], 'defaults filled in');
    assert.deepEqual(db.migrate(), [], 'running it again changes nothing');
    const triggers = db.all(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'task_events' ORDER BY name`).map((x) => x.name);
    assert.deepEqual(triggers, ['task_events_no_delete', 'task_events_no_update'], 'task history is append-only');
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
