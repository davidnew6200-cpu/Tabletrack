// Group B (pricing) at the module level, plus rounding and bill rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { percentOf, roundToUnit, optionAdjustment, priceLine, selectionErrors, billFor, rp } from '../shared/pricing.js';

const beef = {
  id: 'beef', name: 'Beef Slice', base_price: 48000,
  groups: [{ id: 'g-size', name: 'Ukuran', min_select: 1, max_select: 1, options: [
    { id: 'reg', name: 'Regular', adjustment_type: 'NONE', adjustment_value: 0, active: true, is_default: true },
    { id: 'lg', name: 'Large', adjustment_type: 'PERCENT', adjustment_value: 5000, active: true },
  ] }, { id: 'g-extra', name: 'Tambahan', min_select: 0, max_select: 2, options: [
    { id: 'egg', name: 'Telur', adjustment_type: 'FIXED', adjustment_value: 5000, active: true },
    { id: 'sauce', name: 'Saus', adjustment_type: 'FIXED', adjustment_value: 3000, active: true },
    { id: 'old', name: 'Lama', adjustment_type: 'FIXED', adjustment_value: 1000, active: false },
  ] }],
};

test('B1 Beef Slice Regular = Rp 48.000', () => {
  assert.equal(priceLine(beef, ['reg'], 1).unit_price, 48000);
});
test('B2 Large with a 50% adjustment = Rp 72.000', () => {
  assert.equal(priceLine(beef, ['lg'], 1).unit_price, 72000);
});
test('B3 Large × 2 = Rp 144.000', () => {
  assert.equal(priceLine(beef, ['lg'], 2).line_total, 144000);
});
test('B4 back to Regular × 2 = Rp 96.000', () => {
  assert.equal(priceLine(beef, ['reg'], 2).line_total, 96000);
});
test('B5 fixed modifiers add to the unit price and are listed in the snapshot', () => {
  const p = priceLine(beef, ['lg', 'egg', 'sauce'], 2);
  assert.equal(p.unit_price, 48000 + 24000 + 5000 + 3000);
  assert.equal(p.line_total, 2 * 80000);
  assert.deepEqual(p.options.map((o) => [o.name, o.amount]), [['Large', 24000], ['Telur', 5000], ['Saus', 3000]]);
});
test('percentage is applied to the base price only, never compounded with other options', () => {
  assert.equal(optionAdjustment(48000, beef.groups[0].options[1]), 24000);
  assert.equal(priceLine(beef, ['lg', 'egg'], 1).unit_price, 77000);
});
test('rounding: half up to the rupiah, then to the configured unit', () => {
  assert.equal(percentOf(33333, 5000), 16667); // 16666.5 → 16667
  assert.equal(percentOf(10001, 1000), 1000);  // 1000.1 → 1000
  assert.equal(roundToUnit(16667, 100), 16700);
  assert.equal(roundToUnit(16649, 100), 16600);
  assert.equal(roundToUnit(16750, 500), 17000);
  assert.equal(optionAdjustment(33333, { adjustment_type: 'PERCENT', adjustment_value: 5000 }, 1000), 17000);
});
test('money stays integer for every quantity', () => {
  for (let q = 1; q <= 20; q++) assert.ok(Number.isInteger(priceLine(beef, ['lg', 'egg'], q).line_total));
});
test('option validation: required group, too many, unknown, inactive, duplicate', () => {
  assert.deepEqual(selectionErrors(beef, []).map((e) => e.code), ['OPTION_REQUIRED']);
  assert.ok(selectionErrors(beef, ['reg', 'lg']).some((e) => e.code === 'OPTION_TOO_MANY'));
  assert.ok(selectionErrors(beef, ['reg', 'nope']).some((e) => e.code === 'OPTION_UNKNOWN'));
  assert.ok(selectionErrors(beef, ['reg', 'old']).some((e) => e.code === 'OPTION_UNAVAILABLE'));
  assert.ok(selectionErrors(beef, ['reg', 'reg']).some((e) => e.code === 'OPTION_DUPLICATE'));
  assert.deepEqual(selectionErrors(beef, ['reg', 'egg']), []);
});
test('bill: no charges when the restaurant has not configured any', () => {
  assert.deepEqual(billFor(96000, { service_bp: 0, tax_bp: 0 }), { subtotal: 96000, service: 0, tax: 0, total: 96000, service_bp: 0, tax_bp: 0 });
});
test('bill: configured service and tax, tax on service', () => {
  const b = billFor(100000, { service_bp: 500, tax_bp: 1000, tax_on_service: true });
  assert.deepEqual([b.service, b.tax, b.total], [5000, 10500, 115500]);
  const c = billFor(100000, { service_bp: 500, tax_bp: 1000, tax_on_service: false });
  assert.deepEqual([c.service, c.tax, c.total], [5000, 10000, 115000]);
});
test('rupiah formatting uses Indonesian thousands separators', () => {
  assert.equal(rp(144000), 'Rp 144.000');
  assert.equal(rp(0), 'Rp 0');
});
