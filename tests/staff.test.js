// TableTrack 3.0 Milestone 3 — Intelligent Staff Task Engine: one task model mirrored onto existing work,
// recommendations, acknowledgement, escalation, workload, permissions and safe retries.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, menuIndex } from './helpers.js';
import { scanGuardian } from '../server/services/guardian.js';

let s; let sari; let rudi; let budi; let dina; let kasir; let M; let links;
before(async () => {
  s = await startServer();
  [sari, rudi, budi, dina, kasir] = await Promise.all(['sari', 'rudi', 'budi', 'dina', 'kasir'].map((u) => s.login(u)));
  links = Object.fromEntries((await s.get('/api/admin/config', dina)).body.tables.map((t) => [t.label, t]));
});
after(async () => { await s.close(); });

const R = () => s.app.db.get('SELECT * FROM restaurants');
const id = (u) => s.app.db.get('SELECT id FROM staff WHERE username = ?', u).id;
const task = (where, ...p) => s.app.db.get(`SELECT * FROM tasks WHERE ${where} ORDER BY created_at DESC`, ...p);
const water = () => ({ menu_item_id: M.item('Mineral Water').id, option_ids: [], qty: 1, quoted_unit_price: 6000 });
const soup = () => ({ menu_item_id: M.item('Tom Yum Soup').id, option_ids: [M.opt('Tom Yum Soup', 'Sedang')], qty: 1, quoted_unit_price: 38000 });
async function seat(label) { const g = await s.seatGuests(label, Number(label) <= 6 ? rudi : sari, 2); if (!M) M = menuIndex((await s.get('/api/menu', g.token)).body); return g; }
function scanIn(sec) { const db = s.app.db; db.tx(() => scanGuardian(db, R(), Date.now() + sec * 1000)); }

test('guest requests become tasks; the request buttons and the task stay in step both ways', async () => {
  const g = await seat('8');
  const q1 = (await s.post('/api/guest/assistance', { kind: 'CUTLERY' }, g.token)).body;
  let t = task(`kind = 'ASSIST_REQUEST' AND source_id = ?`, q1.id);
  assert.deepEqual([t.state, t.eligible_role, t.title], ['OPEN', 'WAITER', 'Alat makan / mangkuk · Meja 8']);
  await s.post(`/api/assistance/${q1.id}/ack`, {}, sari); // existing "Saya ke sana"
  t = task('id = ?', t.id);
  assert.deepEqual([t.state, t.assigned_to, !!t.acknowledged_at], ['CLAIMED', id('sari'), true]);
  await s.post(`/api/assistance/${q1.id}/done`, {}, sari);
  t = task('id = ?', t.id);
  assert.deepEqual([t.state, t.outcome, t.outcome_note], ['DONE', 'RESOLVED_BY_EVENT', 'Permintaan selesai oleh Sari']);
  // The other way: claim and finish the task, the request follows.
  const q2 = (await s.post('/api/guest/assistance', { kind: 'BILL' }, g.token)).body;
  const t2 = task(`kind = 'ASSIST_REQUEST' AND source_id = ?`, q2.id);
  const c = (await s.post(`/api/tasks/${t2.id}/claim`, { version: t2.version }, sari)).body;
  assert.equal(s.app.db.get('SELECT state FROM assistance_requests WHERE id = ?', q2.id).state, 'ACKNOWLEDGED');
  const d = (await s.post(`/api/tasks/${t2.id}/done`, { version: c.version }, sari)).body;
  assert.equal(d.state, 'DONE', 'no note needed for a request');
  assert.equal(s.app.db.get('SELECT state FROM assistance_requests WHERE id = ?', q2.id).state, 'DONE');
});

test('sold-out follow-up, table cleaning and missing-item checks are tasks too, finished through the existing actions', async () => {
  const g = await seat('9');
  const o = (await s.post('/api/guest/orders', { lines: [soup(), water()] }, g.token)).body;
  const sp = o.items.find((i) => i.name === 'Tom Yum Soup');
  await s.post('/api/kitchen/unavailable', { item_id: sp.id, version: sp.version, scope: 'ITEM', reason_code: 'OUT_OF_STOCK' }, budi);
  const so = task(`kind = 'SOLDOUT_FOLLOWUP' AND item_id = ?`, sp.id);
  assert.match(so.title, /^Kabari tamu: Tom Yum Soup ×1 tidak tersedia · Meja 9/);
  await s.post(`/api/tasks/${so.id}/done`, { version: so.version }, sari);
  assert.ok(s.app.db.get('SELECT followup_done_at FROM order_items WHERE id = ?', sp.id).followup_done_at, 'the follow-up is recorded on the dish');
  // Missing-item report → investigation task; claiming acknowledges the incident; finishing needs a finding.
  const w = (await s.get('/api/orders/' + o.id, dina)).body.items.find((i) => i.name === 'Mineral Water');
  for (const action of ['accept', 'start', 'ready']) { const x = (await s.get('/api/orders/' + o.id, dina)).body.items.find((i) => i.id === w.id); await s.post('/api/kitchen/act', { action, items: [{ id: x.id, version: x.version }] }, await s.login('ayu')); }
  const ww = (await s.get('/api/orders/' + o.id, dina)).body.items.find((i) => i.id === w.id);
  await s.post('/api/pickups', { items: [{ id: ww.id, version: ww.version }] }, sari);
  await s.post('/api/deliveries', { item_ids: [ww.id], table_code: links['9'].verify_code }, sari);
  await s.post('/api/guest/report-missing', { item_id: ww.id, note: 'Belum sampai' }, g.token);
  const mi = task(`kind = 'MISSING_INVESTIGATION' AND item_id = ?`, ww.id);
  assert.ok(mi);
  const cl = (await s.post(`/api/tasks/${mi.id}/claim`, { version: mi.version }, rudi)).body;
  const inc = s.app.db.get(`SELECT * FROM incidents WHERE kind = 'ITEM_REPORTED_MISSING' AND item_id = ?`, ww.id);
  assert.equal(inc.state, 'ACKNOWLEDGED');
  assert.equal((await s.post(`/api/tasks/${mi.id}/done`, { version: cl.version }, rudi)).body.error.code, 'NOTE_REQUIRED');
  await s.post(`/api/tasks/${mi.id}/done`, { version: cl.version, note: 'Tamu menemukan airnya di meja sebelah' }, rudi);
  assert.ok(s.app.db.get(`SELECT 1 FROM incident_events WHERE incident_id = ? AND action = 'NOTE' AND note LIKE '%meja sebelah%'`, inc.id), 'finding added to the incident for the manager');
  // Close and clean the table through the task.
  await s.post(`/api/tables/${links['9'].id}/close`, { override_reason: 'uji tutup paksa', pin: '' }, sari).catch(() => {});
  s.app.db.run(`UPDATE dining_tables SET occupancy = 'CLEANING', occupancy_changed_at = ? WHERE id = ?`, Date.now(), links['9'].id);
  s.app.db.tx(() => scanGuardian(s.app.db, R()));
  const cleanT = task(`kind = 'TABLE_CLEANING' AND table_id = ?`, links['9'].id);
  assert.equal(cleanT.title, 'Bersihkan Meja 9');
  await s.post(`/api/tasks/${cleanT.id}/done`, { version: cleanT.version }, sari);
  assert.equal(s.app.db.get('SELECT occupancy FROM dining_tables WHERE id = ?', links['9'].id).occupancy, 'VACANT');
});

test('recommendations use zone, open tasks, online status and the workload limit — never a location', async () => {
  const g = await seat('10');
  const q = (await s.post('/api/guest/assistance', { kind: 'CALL_WAITER' }, g.token)).body;
  const t = task(`kind = 'ASSIST_REQUEST' AND source_id = ?`, q.id);
  let rec = (await s.get('/api/tasks/' + t.id, dina)).body.recommended;
  assert.equal(rec.best.name, 'Sari', 'zone B waiter for a zone B table');
  assert.ok(rec.best.reasons.includes('Zona B') && rec.best.reasons.includes('sedang online'), JSON.stringify(rec.best.reasons));
  // Sari reaches the limit (3 open tasks): Rudi from the other zone is suggested instead.
  for (const l of ['11', '12']) { const gg = await seat(l); const qq = (await s.post('/api/guest/assistance', { kind: 'CUTLERY' }, gg.token)).body; await s.post(`/api/assistance/${qq.id}/ack`, {}, sari); }
  const g3 = await s.seatGuests('7', sari, 2); const q3 = (await s.post('/api/guest/assistance', { kind: 'CUTLERY' }, g3.token)).body; await s.post(`/api/assistance/${q3.id}/ack`, {}, sari);
  rec = (await s.get('/api/tasks/' + t.id, dina)).body.recommended;
  assert.equal(rec.best.name, 'Rudi');
  assert.ok(rec.alternatives.find((a) => a.name === 'Sari').reasons.some((x) => x.startsWith('batas 3 tugas')));
  await s.post('/api/admin/settings', { task_limit_per_staff: 6 }, dina);
  const sariAlt = (await s.get('/api/tasks/' + t.id, dina)).body.recommended.alternatives.find((a) => a.name === 'Sari');
  assert.deepEqual([sariAlt.full, sariAlt.reasons.some((x) => x.startsWith('batas'))], [false, false], 'limit is configurable: Sari is no longer full at 3 of 6');
  // Rudi goes offline: no longer "sedang online".
  s.app.db.run(`UPDATE devices SET last_seen_at = ? WHERE signed_in_staff = ?`, Date.now() - 600_000, id('rudi'));
  const alt = (await s.get('/api/tasks/' + t.id, dina)).body.recommended.alternatives.find((a) => a.name === 'Rudi');
  assert.ok(alt.reasons.includes('tidak terlihat online'));
  const mine = (await s.get('/api/waiter/board', sari)).body.tasks.find((x) => x.id === t.id);
  assert.equal(mine.recommended_for_me, true, 'the recommended waiter sees it marked for them');
});

test('acknowledgement of assigned work, escalation to managers, and the workload view', async () => {
  const g = await seat('5');
  const o = (await s.post('/api/guest/orders', { lines: [water()] }, g.token)).body;
  const ayu = await s.login('ayu');
  for (const action of ['accept', 'start', 'ready']) { const x = (await s.get('/api/orders/' + o.id, dina)).body.items[0]; await s.post('/api/kitchen/act', { action, items: [{ id: x.id, version: x.version }] }, ayu); }
  const it = (await s.get('/api/orders/' + o.id, dina)).body.items[0];
  await s.post('/api/pickups', { items: [{ id: it.id, version: it.version }] }, rudi);
  scanIn(R().delivery_target_sec + 5);
  const d = task(`kind = 'DELIVERY_OVERDUE' AND table_id = ?`, links['5'].id);
  let view = (await s.get('/api/waiter/board', rudi)).body.tasks.find((x) => x.id === d.id);
  assert.deepEqual([view.awaiting_ack, view.can_ack, view.assigned_by_system], [true, true, true]);
  assert.equal((await s.post(`/api/tasks/${d.id}/ack`, { version: d.version }, sari)).status, 403, 'only the assignee acknowledges');
  const acked = (await s.post(`/api/tasks/${d.id}/ack`, { version: d.version }, rudi)).body;
  assert.equal(acked.awaiting_ack, false);
  // Escalate a waiter task to the managers.
  const q = (await s.post('/api/guest/assistance', { kind: 'OTHER', note: 'Tamu minta bicara dengan manajer' }, g.token)).body;
  const t = task(`kind = 'ASSIST_REQUEST' AND source_id = ?`, q.id);
  const esc = (await s.post(`/api/tasks/${t.id}/escalate`, { version: t.version, note: 'Komplain rasa' }, rudi)).body;
  assert.deepEqual([esc.eligible_role, esc.priority, esc.state], ['MANAGER', 'HIGH', 'OPEN']);
  assert.equal((await s.post(`/api/tasks/${t.id}/claim`, {}, sari)).status, 403, 'waiters can no longer take it');
  assert.equal((await s.post(`/api/tasks/${t.id}/claim`, {}, dina)).body.assigned_name, 'Dina');
  assert.ok(s.app.db.get(`SELECT 1 FROM task_events WHERE task_id = ? AND action = 'ESCALATE_MANAGER' AND note = 'Komplain rasa'`, t.id));
  // Workload: per person and per zone; a zone with open work and no online waiter is flagged.
  s.app.db.run(`UPDATE devices SET last_seen_at = ? WHERE signed_in_staff = ?`, Date.now() - 600_000, id('rudi'));
  const g2 = await s.seatGuests('4', rudi, 2);
  await s.post('/api/guest/assistance', { kind: 'CUTLERY' }, g2.token);
  const wl = (await s.get('/api/staff/workload', dina)).body;
  const zA = wl.zones.find((z) => z.unclaimed > 0 && z.waiters_online === 0);
  assert.ok(zA && zA.needs_help && /tidak ada pelayan zona ini yang online/.test(zA.note), JSON.stringify(wl.zones));
  const sariRow = wl.people.find((p) => p.name === 'Sari');
  assert.ok(sariRow.active >= 1 && 'overdue' in sariRow && 'awaiting_ack' in sariRow);
  assert.ok(!('rank' in sariRow) && !('score' in sariRow), 'no ranking of people');
  assert.equal((await s.get('/api/staff/workload', sari)).status, 403);
});

test('unauthorized task actions are refused; a retried claim after a lost connection applies once', async () => {
  const g = await seat('6');
  const q = (await s.post('/api/guest/assistance', { kind: 'CUTLERY' }, g.token)).body;
  const t = task(`kind = 'ASSIST_REQUEST' AND source_id = ?`, q.id);
  assert.equal((await s.post(`/api/tasks/${t.id}/claim`, {}, budi)).status, 403, 'cooks cannot take service tasks');
  assert.equal((await s.post(`/api/tasks/${t.id}/claim`, {}, kasir)).status, 403, 'cashiers cannot either');
  assert.equal((await s.post(`/api/tasks/${t.id}/claim`, {}, g.token)).status, 401, 'guests cannot');
  assert.equal((await s.get('/api/tasks', g.token)).status, 401);
  const key = 'claim-retry-' + Date.now();
  const first = await s.post(`/api/tasks/${t.id}/claim`, { version: t.version }, rudi, key);
  const retry = await s.post(`/api/tasks/${t.id}/claim`, { version: t.version }, rudi, key);
  assert.equal(first.status, 200);
  assert.equal(retry.body.replayed, true, 'the retry returns the stored answer');
  assert.equal(s.app.db.all(`SELECT 1 FROM task_events WHERE task_id = ? AND action = 'CLAIM'`, t.id).length, 1, 'claimed once');
  const stale = await s.post(`/api/tasks/${t.id}/release`, { version: t.version }, rudi);
  assert.equal(stale.body.error.code, 'VERSION_CONFLICT', 'a screen with the old version cannot change it');
});
