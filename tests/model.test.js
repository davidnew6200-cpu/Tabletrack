// State model and offline queue logic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transitionRule, deriveOrderStatus, lateness, fmtDuration, connectionOf } from '../shared/model.js';
import { ActionQueue } from '../shared/queue.js';

test('kitchen path is legal for cooks only; waiters own pickup and delivery', () => {
  assert.ok(transitionRule('SUBMITTED', 'ACKNOWLEDGED', 'COOK'));
  assert.ok(transitionRule('ACKNOWLEDGED', 'PREPARING', 'COOK'));
  assert.ok(transitionRule('PREPARING', 'READY', 'COOK'));
  assert.equal(transitionRule('PREPARING', 'READY', 'WAITER'), null);
  assert.equal(transitionRule('READY', 'PICKED_UP', 'COOK'), null);
  assert.ok(transitionRule('READY', 'PICKED_UP', 'WAITER'));
  assert.ok(transitionRule('PICKED_UP', 'DELIVERED', 'WAITER'));
  assert.equal(transitionRule('SUBMITTED', 'DELIVERED', 'MANAGER'), null);
  assert.equal(transitionRule('READY', 'DELIVERED', 'WAITER'), null, 'cannot skip pickup');
});
test('managers inherit staff transitions but not guest-only ones; guests only cancel/dispute', () => {
  assert.ok(transitionRule('PREPARING', 'READY', 'MANAGER'));
  assert.ok(transitionRule('PREPARING', 'VOIDED', 'MANAGER'));
  assert.equal(transitionRule('PREPARING', 'VOIDED', 'COOK'), null);
  assert.ok(transitionRule('SUBMITTED', 'CANCELLED', 'GUEST'));
  assert.equal(transitionRule('ACKNOWLEDGED', 'CANCELLED', 'GUEST'), null);
  assert.equal(transitionRule('SUBMITTED', 'ACKNOWLEDGED', 'GUEST'), null);
  assert.equal(transitionRule('SUBMITTED', 'ACKNOWLEDGED', 'DEVICE'), null, 'kitchen TV is read-only');
});
test('order status is derived from item states', () => {
  assert.equal(deriveOrderStatus(['SUBMITTED', 'SUBMITTED']), 'MENUNGGU_DAPUR');
  assert.equal(deriveOrderStatus(['SUBMITTED', 'PREPARING']), 'DIPROSES');
  assert.equal(deriveOrderStatus(['DELIVERED', 'READY']), 'SEBAGIAN_DIANTAR');
  assert.equal(deriveOrderStatus(['DELIVERED', 'DELIVERED']), 'SELESAI_DIANTAR');
  assert.equal(deriveOrderStatus(['DELIVERED', 'UNAVAILABLE']), 'SELESAI_DIANTAR');
  assert.equal(deriveOrderStatus(['CANCELLED']), 'DIBATALKAN');
  assert.equal(deriveOrderStatus(['DELIVERED', 'DISPUTED']), 'BERMASALAH');
});
test('lateness uses server timestamps and per-stage targets', () => {
  const t = { ack_target_sec: 120, pickup_target_sec: 180, delivery_target_sec: 180 };
  assert.deepEqual(lateness({ state: 'SUBMITTED', submitted_at: 0 }, 150_000, t), { stage: 'ack', overSec: 30 });
  assert.deepEqual(lateness({ state: 'PREPARING', submitted_at: 0, ready_target_sec: 480 }, 400_000, t), { stage: 'ready', overSec: -80 });
  assert.deepEqual(lateness({ state: 'READY', ready_at: 1000 }, 200_000, t), { stage: 'pickup', overSec: 19 });
  assert.equal(lateness({ state: 'DELIVERED' }, 0, t), null);
});
test('durations never look like clock times; connection thresholds', () => {
  assert.equal(fmtDuration(75), '1:15');
  assert.equal(fmtDuration(725), '12 mnt');
  assert.equal(fmtDuration(30, 'tv'), '<1 mnt');
  assert.equal(connectionOf(Date.now() - 5000, Date.now()), 'CONNECTED');
  assert.equal(connectionOf(Date.now() - 30_000, Date.now()), 'UNSTABLE');
  assert.equal(connectionOf(null, Date.now()), 'DISCONNECTED');
});

class MemStorage {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.get(k) ?? null; }
  setItem(k, v) { this.m.set(k, v); }
  removeItem(k) { this.m.delete(k); }
}

test('F3 (logic) offline actions keep their request id across retries and reloads, and are sent once in order', async () => {
  const storage = new MemStorage();
  const seen = [];
  let online = false;
  const send = async (a) => { if (!online) throw new Error('offline'); seen.push(a.id); return { ok: true, body: { done: a.label } }; };
  const q = new ActionQueue(storage, 'q', send);
  const r1 = await q.submit({ path: '/api/pickups', body: { items: [1] }, label: 'one' });
  const r2 = await q.submit({ path: '/api/pickups', body: { items: [2] }, label: 'two' });
  assert.deepEqual([r1, r2], [{ queued: true }, { queued: true }]);
  const ids = q.pending.map((a) => a.id);
  assert.equal(ids.length, 2);
  // the page reloads while offline: a new queue instance reads the same storage
  const q2 = new ActionQueue(storage, 'q', send);
  assert.deepEqual(q2.pending.map((a) => a.id), ids);
  online = true;
  await q2.flush();
  assert.deepEqual(seen, ids, 'same ids, original order');
  assert.equal(q2.pending.length, 0);
  await q2.flush();
  assert.equal(seen.length, 2, 'nothing is sent twice');
});
test('F3 (logic) a refused action is reported, not retried, and does not block later ones', async () => {
  const q = new ActionQueue(new MemStorage(), 'q', async (a) => (a.label === 'bad' ? { ok: false, status: 409, body: { error: { code: 'ALREADY_PICKED_UP' } } } : { ok: true, body: {} }));
  const bad = await q.submit({ path: '/x', body: {}, label: 'bad' });
  const good = await q.submit({ path: '/x', body: {}, label: 'good' });
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 409);
  assert.equal(good.ok, true);
  assert.equal(q.failed.length, 1);
  q.dismiss(q.failed[0].id);
  assert.equal(q.items.length, 0);
});
