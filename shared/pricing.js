// TableTrack pricing. One module for the server (authoritative) and the browser (display).
// Money is always an integer number of rupiah. Percentages are integer basis points (5000 = 50%).
// Rounding rule: half up to the whole rupiah; percentage option adjustments are then rounded
// half up to the restaurant's rounding unit (1, 100, 500 or 1000).

/** amount × bp / 10000, rounded half up. Inputs are non-negative integers. */
export function percentOf(amount, bp) {
  if (!Number.isInteger(amount) || !Number.isInteger(bp) || amount < 0 || bp < 0) throw new Error('percentOf expects non-negative integers');
  return Math.floor((amount * bp + 5000) / 10000);
}

export function roundToUnit(n, unit = 1) {
  if (!unit || unit <= 1) return n;
  return Math.floor((n + unit / 2) / unit) * unit;
}

/** Price change caused by one option, for an item with the given base price. */
export function optionAdjustment(basePrice, option, roundingUnit = 1) {
  switch (option.adjustment_type) {
    case 'NONE': return 0;
    case 'FIXED': return option.adjustment_value;
    case 'PERCENT': return roundToUnit(percentOf(basePrice, option.adjustment_value), roundingUnit);
    default: throw new Error('Unknown adjustment type: ' + option.adjustment_type);
  }
}

/** Short human text for an option's price effect, e.g. "+ Rp 24.000" or "Termasuk". */
export function adjustmentText(basePrice, option, roundingUnit = 1) {
  const a = optionAdjustment(basePrice, option, roundingUnit);
  return a === 0 ? 'Termasuk' : '+ ' + rp(a);
}

/** Validation errors for a set of chosen option ids against an item's option groups. Empty = valid. */
export function selectionErrors(item, optionIds) {
  const errors = [];
  const ids = Array.isArray(optionIds) ? optionIds : [];
  const chosen = new Set(ids);
  if (chosen.size !== ids.length) errors.push({ code: 'OPTION_DUPLICATE' });
  const known = new Map();
  for (const g of item.groups || []) for (const o of g.options) known.set(o.id, { o, g });
  for (const id of chosen) {
    const hit = known.get(id);
    if (!hit) errors.push({ code: 'OPTION_UNKNOWN', option_id: id });
    else if (!hit.o.active) errors.push({ code: 'OPTION_UNAVAILABLE', option_id: id, name: hit.o.name });
  }
  for (const g of item.groups || []) {
    const n = g.options.filter((o) => chosen.has(o.id)).length;
    if (n < g.min_select) errors.push({ code: 'OPTION_REQUIRED', group_id: g.id, group: g.name });
    if (n > g.max_select) errors.push({ code: 'OPTION_TOO_MANY', group_id: g.id, group: g.name });
  }
  return errors;
}

/** Unit price, line total and the option snapshot for one cart line. */
export function priceLine(item, optionIds, qty, roundingUnit = 1) {
  if (!Number.isInteger(qty) || qty < 1) throw new Error('Quantity must be a positive integer');
  const chosen = new Set(optionIds || []);
  const options = [];
  for (const g of item.groups || []) {
    for (const o of g.options) {
      if (!chosen.has(o.id)) continue;
      options.push({ id: o.id, group: g.name, name: o.name, adjustment_type: o.adjustment_type,
        adjustment_value: o.adjustment_value, amount: optionAdjustment(item.base_price, o, roundingUnit) });
    }
  }
  const unit_price = item.base_price + options.reduce((s, o) => s + o.amount, 0);
  return { unit_price, line_total: unit_price * qty, options };
}

/** Bill for a subtotal under the restaurant's configured rates. Rates of 0 mean "not charged". */
export function billFor(subtotal, settings) {
  const service_bp = settings.service_bp || 0;
  const tax_bp = settings.tax_bp || 0;
  const service = percentOf(subtotal, service_bp);
  const tax = percentOf(subtotal + (settings.tax_on_service ? service : 0), tax_bp);
  return { subtotal, service, tax, total: subtotal + service + tax, service_bp, tax_bp };
}

export const rp = (n) => 'Rp ' + Math.round(n).toLocaleString('id-ID');
export const pct = (bp) => (bp / 100).toLocaleString('id-ID', { maximumFractionDigits: 2 }) + '%';
