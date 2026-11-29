// TableTrack 3.0 Milestone 4 — Operational Intelligence: stage analytics, bottleneck, shift windows, evidence,
// stored recommendations with status history, interventions with an honest before/after.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startServer, menuIndex } from './helpers.js';
import { windowsOf, evaluateIntervention } from '../server/services/insights.js';

let s; let sari; let budi; let ayu; let dina; let kasir; let M; let links; let orders = [];
before(async () => {
  s = await startServer();
  [sari, budi, ayu, dina, kasir] = await Promise.all(['sari', 'budi', 'ayu', 'dina', 'kasir'].map((u) => s.login(u)));
  links = Object.fromEntries((await s.get('/api/admin/config', dina)).body.tables.map((t) => [t.label, t]));
});
after(async () => { await s.close(); });

const R = () => s.app.db.get('SELECT * FROM restaurants');
const COOK = { KUAH: () => budi, DAGING: () => budi, GORENGAN: () => budi, PELENGKAP: () => ayu, MINUMAN: () => ayu };
async function serveTable(label, lineFns) {
  const g = await s.seatGuests(label, sari, 2);
  if (!M) M = menuIndex((await s.get('/api/menu', g.token)).body);
  const o = (await s.post('/api/guest/orders', { lines: lineFns.map((f) => f()) }, g.token)).body;
  for (const action of ['accept', 'start', 'ready']) {
    for (const it of (await s.get('/api/orders/' + o.id, dina)).body.items) {
      const r = await s.post('/api/kitchen/act', { action, items: [{ id: it.id, version: it.version }] }, COOK[it.station_code]());
      assert.equal(r.body.results[0].ok, true, JSON.stringify(r.body));
    }
  }
  const list = (await s.get('/api/orders/' + o.id, dina)).body.items;
  await s.post('/api/pickups', { items: list.map((i) => ({ id: i.id, version: i.version })) }, sari);
  await s.post('/api/deliveries', { item_ids: list.map((i) => i.id), table_code: links[label].verify_code }, sari);
  orders.push(o.id);
  return o;
}
const L = {
  water: () => ({ menu_item_id: M.item('Mineral Water').id, option_ids: [], qty: 1, quoted_unit_price: 6000 }),
  tea: () => ({ menu_item_id: M.item('Iced Tea').id, option_ids: [M.opt('Iced Tea', 'Normal')], qty: 1, quoted_unit_price: 8000 }),
  veg: () => ({ menu_item_id: M.item('Vegetable Platter').id, option_ids: [], qty: 1, quoted_unit_price: 28000 }),
  paste: () => ({ menu_item_id: M.item('Shrimp Paste').id, option_ids: [], qty: 1, quoted_unit_price: 18000 }),
  beefR: () => ({ menu_item_id: M.item('Beef Slice').id, option_ids: [M.opt('Beef Slice', 'Regular')], qty: 1, quoted_unit_price: 48000 }),
  soup: () => ({ menu_item_id: M.item('Tom Yum Soup').id, option_ids: [M.opt('Tom Yum Soup', 'Sedang')], qty: 1, quoted_unit_price: 38000 }),
};
/** Give every item of these orders exact step durations (seconds after the order was sent). */
function setSteps(orderIds, { accept, queue, prep, pass, carry }) {
  for (const oid of orderIds) {
    const T = s.app.db.get('SELECT submitted_at FROM orders WHERE id = ?', oid).submitted_at;
    const a = T + accept * 1000; const st = a + queue * 1000; const rd = st + prep * 1000; const pk = rd + pass * 1000; const dv = pk + carry * 1000;
    s.app.db.run('UPDATE order_items SET acknowledged_at = ?, started_at = ?, ready_at = ?, picked_up_at = ?, delivered_at = ? WHERE order_id = ?', a, st, rd, pk, dv, oid);
  }
}

test('stage analytics: median, P90, average and target compliance from recorded timestamps; the bottleneck is located', async () => {
  for (const label of ['7', '8']) await serveTable(label, [L.water, L.tea, L.veg, L.paste, L.beefR, L.soup]);
  // 12 items. Accept 60 s (target 120), queue 30, prep 90, pass 400 (target 180), carry 60 (target 180).
  setSteps(orders, { accept: 60, queue: 30, prep: 90, pass: 400, carry: 60 });
  const x = (await s.get('/api/insights?days=1', dina)).body;
  assert.equal(x.items, 12);
  const st = Object.fromEntries(x.stages.map((v) => [v.key, v]));
  assert.deepEqual([st.accept.median, st.accept.p90, st.accept.avg, st.accept.compliance], [60, 60, 60, 100]);
  assert.deepEqual([st.queue.median, st.prep.median], [30, 90]);
  assert.deepEqual([st.pass.median, st.pass.over, st.pass.compliance], [400, 12, 0]);
  assert.deepEqual([st.carry.compliance, x.ready_to_delivered.median], [100, 460]);
  assert.equal(x.delayed_items, 12);
  assert.equal(x.bottleneck.top, 'pass');
  assert.equal(x.bottleneck.segments.find((v) => v.key === 'pass').share, 100);
  assert.match(x.bottleneck.statement, /100% .* menunggu diambil di pass/);
  assert.ok(x.trends.by_station.length >= 3 && x.trends.by_hour.length >= 1 && x.trends.by_day.length === 1);
});

test('evidence-based recommendations are stored once per window, carry their numbers, and keep a status history', async () => {
  const first = (await s.get('/api/insights?days=1', dina)).body;
  const rec = first.recommendations.find((r) => r.code === 'PICKUP_DELAY');
  assert.ok(rec, JSON.stringify(first.recommendations.map((r) => r.code)));
  assert.match(rec.observed, /lebih lama dari target pada 100% item \(12 dari 12\)/);
  assert.deepEqual([rec.evidence.n, rec.evidence.compliance_pct, rec.evidence.pass_median_sec, rec.confidence], [12, 0, 400, 'LIMITED']);
  assert.ok(rec.evidence.possible.length, 'possible contributing factors are listed separately');
  assert.match(rec.suggestion, /^Tinjau jumlah pelayan\/runner antara \d{2}\.00–\d{2}\.00/);
  const again = (await s.get('/api/insights?days=1', dina)).body;
  assert.equal(again.recommendations.find((r) => r.code === 'PICKUP_DELAY').id, rec.id, 'not duplicated for the same window');
  assert.equal(s.app.db.get(`SELECT count(*) AS n FROM ops_recommendations WHERE code = 'PICKUP_DELAY'`).n, 1);
  // Status history: acknowledge, then act (which records an intervention linked to it).
  assert.equal((await s.post(`/api/insights/recommendations/${rec.id}/dismiss`, { reason: 'x' }, dina)).body.error.code, 'REASON_REQUIRED');
  await s.post(`/api/insights/recommendations/${rec.id}/ack`, {}, dina);
  const acted = (await s.post(`/api/insights/recommendations/${rec.id}/act`, { title: 'Tambah satu runner jam 18–20', category: 'STAFFING', metric: 'pass', window_days: 7 }, dina)).body;
  assert.equal(acted.state, 'ACTED');
  assert.deepEqual(acted.events.map((e) => e.action), ['CREATE', 'ACK', 'ACT']);
  const iv = s.app.db.get('SELECT * FROM interventions WHERE id = ?', acted.intervention_id);
  assert.deepEqual([iv.recommendation_id, iv.metric, iv.category], [rec.id, 'pass', 'STAFFING']);
  assert.ok(s.app.db.get(`SELECT 1 FROM audit_log WHERE action = 'recommendation.act' AND entity_id = ?`, rec.id));
  // A stage that meets its target produces no recommendation (no invented problems).
  assert.ok(!first.recommendations.some((r) => r.code === 'ACCEPT_DELAY'));
});

test('interventions compare equal windows before and after, refuse thin data, and never claim causation', async () => {
  const list = (await s.get('/api/interventions', dina)).body;
  const iv = list.interventions[0];
  assert.equal(iv.evaluation.verdict, 'INSUFFICIENT', 'only 12 dishes after, none before');
  assert.match(iv.evaluation.text, /Data belum cukup/);
  assert.equal((await s.post('/api/interventions', { title: 'x', category: 'STAFFING', metric: 'pass' }, dina)).body.error.code, 'TITLE_REQUIRED');
  assert.equal((await s.post('/api/interventions', { title: 'Uji ukuran', category: 'STAFFING', metric: 'bogus' }, dina)).body.error.code, 'METRIC_REQUIRED');
  // Enough data: 20 dishes a day before the change at 300 s ready → delivered, 20 after at 200 s.
  const start = Date.now() - 2 * 86_400_000;
  const [oa, ob] = orders;
  s.app.db.run('UPDATE orders SET submitted_at = ? WHERE id = ?', start - 86_400_000, oa);
  s.app.db.run('UPDATE orders SET submitted_at = ? WHERE id = ?', start + 3600_000, ob);
  const clone = (oid, rtd, k) => {
    const src = s.app.db.get('SELECT id FROM order_items WHERE order_id = ? LIMIT 1', oid).id;
    for (let n = 0; n < k; n++) s.app.db.run(`INSERT INTO order_items (id, order_id, restaurant_id, menu_item_id, station_id, name_snapshot, base_price, unit_price, options_json, qty, state, acknowledged_at, started_at, ready_at, picked_up_at)
      SELECT ?, order_id, restaurant_id, menu_item_id, station_id, name_snapshot, base_price, unit_price, options_json, 1, 'CANCELLED', 1, 1, 1000, 1000 + ? FROM order_items WHERE id = ?`, randomUUID(), rtd * 1000, src);
  };
  clone(oa, 300, 20); clone(ob, 200, 20);
  const made = (await s.post('/api/interventions', { title: 'Pass dipindah dekat zona B', category: 'PROCEDURE', metric: 'pass', window_days: 1, started_at: start }, dina)).body;
  const ev = made.evaluation;
  assert.ok(ev.before.n >= 20 && ev.after.n >= 20, JSON.stringify(ev));
  assert.equal(ev.verdict, 'IMPROVED');
  assert.ok(ev.change_pct <= -10);
  assert.match(ev.text, /tidak membuktikan perubahan itu penyebabnya/);
  const ended = (await s.post(`/api/interventions/${made.id}/end`, {}, dina)).body;
  assert.ok(ended.ended_at);
  assert.equal(typeof evaluateIntervention, 'function');
});

test('shift windows cross midnight; incident counts in the evidence match the records; permissions', async () => {
  const w = windowsOf(R(), { date: '2026-11-20', days: 3, from: '17:00', to: '02:00' });
  assert.equal(w.windows.length, 3);
  assert.ok(w.windows.every((x) => x.end - x.start === 9 * 3600_000));
  assert.equal(w.windows[0].start, Date.UTC(2026, 10, 18, 10, 0), '18 Nov 17:00 Jakarta');
  assert.equal(w.key, '2026-11-18..2026-11-20 17:00-02:00');
  // Two sold-out reports and one kitchen problem today.
  const g = await s.seatGuests('9', sari, 2);
  const o = (await s.post('/api/guest/orders', { lines: [L.soup(), L.paste()] }, g.token)).body;
  for (const it of o.items) await s.post('/api/kitchen/unavailable', { item_id: it.id, version: it.version, scope: 'ITEM', reason_code: 'OUT_OF_STOCK' }, budi);
  await s.post('/api/kitchen/problem', { kind: 'EQUIPMENT', station_code: 'KUAH', note: 'Kompor 2 mati' }, budi);
  const x = (await s.get('/api/insights?days=1', dina)).body;
  assert.equal(x.evidence.sold_out, 2);
  assert.equal(x.evidence.kitchen_problems, 1);
  assert.deepEqual(x.evidence.kitchen_problems_by_station, [['Kuah', 1]]);
  for (const tok of [kasir, sari, budi]) assert.equal((await s.get('/api/insights', tok)).status, 403);
  assert.equal((await s.post('/api/interventions', { title: 'abc', category: 'OTHER', metric: 'pass' }, sari)).status, 403);
  assert.equal((await s.get('/api/insights?date=21-11-2026', dina)).body.error.code, 'RANGE_INVALID');
});
