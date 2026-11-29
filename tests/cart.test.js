// Groups A, B and C at the cart level: the cart only ever holds what the guest explicitly added.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Cart, defaultOptionIds } from '../shared/cart.js';

class MemStorage {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}

const menu = { items: [
  { id: 'beef', name: 'Beef Slice', base_price: 48000, available: true, groups: [{ id: 'g', name: 'Ukuran', min_select: 1, max_select: 1, options: [
    { id: 'reg', name: 'Regular', adjustment_type: 'NONE', adjustment_value: 0, is_default: true, active: true },
    { id: 'lg', name: 'Large', adjustment_type: 'PERCENT', adjustment_value: 5000, active: true }] }] },
  { id: 'tea', name: 'Iced Tea', base_price: 8000, available: true, groups: [] },
  { id: 'paste', name: 'Shrimp Paste', base_price: 18000, available: false, groups: [] },
] };

test('A1 a new session starts with an empty cart, count 0, total Rp 0', () => {
  const c = new Cart(new MemStorage(), 'session-1');
  assert.equal(c.isEmpty, true);
  assert.equal(c.count, 0);
  const p = c.priced(menu);
  assert.equal(p.subtotal, 0);
  assert.deepEqual(p.lines, []);
});

test('A2 choosing options for an item without adding it leaves the cart empty', () => {
  const c = new Cart(new MemStorage(), 'session-1');
  const draft = defaultOptionIds(menu.items[0]); // what the detail sheet starts with
  assert.deepEqual(draft, ['reg']);
  assert.equal(c.count, 0);
});

test('A3 a reload restores only this session\'s own lines; another session sees nothing', () => {
  const s = new MemStorage();
  const c1 = new Cart(s, 'session-1');
  c1.add('beef', ['reg'], 1);
  assert.equal(new Cart(s, 'session-1').count, 1);
  assert.equal(new Cart(s, 'session-2').count, 0);
});

test('B1–B4 price follows the chosen size and quantity', () => {
  const c = new Cart(new MemStorage(), 's');
  const k = c.add('beef', ['reg'], 1);
  assert.equal(c.priced(menu).subtotal, 48000);
  c.update(k, { option_ids: ['lg'] });
  assert.equal(c.priced(menu).lines[0].unit_price, 72000);
  c.inc(k);
  assert.equal(c.priced(menu).subtotal, 144000);
  c.update(k, { option_ids: ['reg'] });
  assert.equal(c.priced(menu).subtotal, 96000);
});

test('B6 changing a line to match another line merges them and keeps the total right', () => {
  const c = new Cart(new MemStorage(), 's');
  const a = c.add('beef', ['reg'], 1);
  c.add('beef', ['lg'], 2);
  assert.equal(c.lines.length, 2);
  assert.equal(c.priced(menu).subtotal, 48000 + 144000);
  c.update(a, { option_ids: ['lg'] });
  assert.equal(c.lines.length, 1);
  assert.equal(c.lines[0].qty, 3);
  assert.equal(c.priced(menu).subtotal, 216000);
});

test('C1 adding Beef Slice only gives exactly one line and no other product', () => {
  const c = new Cart(new MemStorage(), 's');
  c.add('beef', ['lg'], 2);
  const p = c.priced(menu);
  assert.deepEqual(p.lines.map((l) => l.name), ['Beef Slice']);
  assert.deepEqual(c.orderLines(menu), [{ menu_item_id: 'beef', option_ids: ['lg'], qty: 2, note: undefined, quoted_unit_price: 72000 }]);
});

test('C2 removing the only line empties the cart and returns the total to Rp 0', () => {
  const s = new MemStorage();
  const c = new Cart(s, 's');
  const k = c.add('beef', ['reg'], 1);
  c.remove(k);
  assert.equal(c.isEmpty, true);
  assert.equal(c.priced(menu).subtotal, 0);
  assert.equal(s.getItem('tt.cart.s'), null);
});

test('decrementing to zero removes the line; clear empties everything', () => {
  const c = new Cart(new MemStorage(), 's');
  const k = c.add('tea', [], 1);
  c.add('beef', ['reg'], 1);
  c.dec(k);
  assert.deepEqual(c.lines.map((l) => l.menu_item_id), ['beef']);
  c.clear();
  assert.equal(c.count, 0);
});

test('identical additions merge; different notes stay separate lines', () => {
  const c = new Cart(new MemStorage(), 's');
  c.add('tea', [], 1);
  c.add('tea', [], 2);
  c.add('tea', [], 1, 'tanpa es');
  assert.deepEqual(c.lines.map((l) => [l.qty, l.note]), [[3, ''], [1, 'tanpa es']]);
});

test('sold-out items are flagged, excluded from the total, and block submission', () => {
  const c = new Cart(new MemStorage(), 's');
  c.add('paste', [], 1);
  c.add('tea', [], 1);
  const p = c.priced(menu);
  assert.equal(p.problems, 1);
  assert.equal(p.subtotal, 8000);
  assert.throws(() => c.orderLines(menu));
});

test('corrupt saved data is ignored instead of showing phantom items', () => {
  const s = new MemStorage();
  s.setItem('tt.cart.s', '{"lines":[{"key":"x","menu_item_id":"beef","option_ids":["reg"],"qty":-4},"junk"]}');
  assert.equal(new Cart(s, 's').count, 0);
  s.setItem('tt.cart.s', 'not json');
  assert.equal(new Cart(s, 's').count, 0);
});
