// Guest cart. Holds only what the guest explicitly added, for one table session.
// Lines store ids and quantities; prices are always recomputed from the current menu (the server
// re-prices again on submit, so the browser never decides what an order costs).
import { priceLine, selectionErrors } from './pricing.js';

const MAX_QTY = 20;
const MAX_LINES = 30;

const sameSelection = (a, b) => a.menu_item_id === b.menu_item_id && (a.note || '') === (b.note || '') &&
  a.option_ids.length === b.option_ids.length && [...a.option_ids].sort().join() === [...b.option_ids].sort().join();

export class Cart {
  /** `storage` is any object with getItem/setItem/removeItem (localStorage in the browser). */
  constructor(storage, sessionId) {
    this.storage = storage;
    this.key = 'tt.cart.' + sessionId;
    this.lines = [];
    this.listeners = new Set();
    try {
      const saved = JSON.parse(storage?.getItem(this.key) || 'null');
      if (saved && Array.isArray(saved.lines)) this.lines = saved.lines.filter(Cart.validLine);
    } catch { this.lines = []; }
  }

  static validLine(l) {
    return l && typeof l.key === 'string' && typeof l.menu_item_id === 'string' && Array.isArray(l.option_ids) &&
      Number.isInteger(l.qty) && l.qty >= 1 && l.qty <= MAX_QTY;
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  save() {
    try {
      if (this.lines.length) this.storage?.setItem(this.key, JSON.stringify({ lines: this.lines }));
      else this.storage?.removeItem(this.key);
    } catch { /* storage full or blocked: cart still works for this page view */ }
    for (const fn of this.listeners) fn(this);
  }

  get count() { return this.lines.reduce((n, l) => n + l.qty, 0); }
  get isEmpty() { return this.lines.length === 0; }
  line(key) { return this.lines.find((l) => l.key === key) || null; }

  /** Add a configured item. An identical line (same item, options and note) is merged. Returns the line key. */
  add(menuItemId, optionIds = [], qty = 1, note = '') {
    if (!Number.isInteger(qty) || qty < 1) throw new Error('Jumlah tidak valid');
    const entry = { menu_item_id: menuItemId, option_ids: [...optionIds], note: (note || '').trim().slice(0, 100) };
    const same = this.lines.find((l) => sameSelection(l, entry));
    if (same) { same.qty = Math.min(MAX_QTY, same.qty + qty); this.save(); return same.key; }
    if (this.lines.length >= MAX_LINES) throw new Error(`Maksimal ${MAX_LINES} baris per pesanan`);
    const key = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    this.lines.push({ key, ...entry, qty: Math.min(MAX_QTY, qty) });
    this.save();
    return key;
  }

  setQty(key, qty) {
    const l = this.line(key);
    if (!l) return;
    if (qty <= 0) return this.remove(key);
    l.qty = Math.min(MAX_QTY, Math.floor(qty));
    this.save();
  }
  inc(key) { const l = this.line(key); if (l) this.setQty(key, l.qty + 1); }
  dec(key) { const l = this.line(key); if (l) this.setQty(key, l.qty - 1); }
  remove(key) { this.lines = this.lines.filter((l) => l.key !== key); this.save(); }
  clear() { this.lines = []; this.save(); }

  /** Change options, note or quantity of an existing line (merging into an identical line if one exists). */
  update(key, { option_ids, note, qty }) {
    const l = this.line(key);
    if (!l) return null;
    const next = { ...l, option_ids: option_ids ? [...option_ids] : l.option_ids, note: note !== undefined ? (note || '').trim().slice(0, 100) : l.note,
      qty: qty !== undefined ? Math.min(MAX_QTY, qty) : l.qty };
    const twin = this.lines.find((o) => o.key !== key && sameSelection(o, next));
    if (twin) {
      twin.qty = Math.min(MAX_QTY, twin.qty + next.qty);
      this.lines = this.lines.filter((o) => o.key !== key);
      this.save();
      return twin.key;
    }
    Object.assign(l, next);
    this.save();
    return key;
  }

  /**
   * Price every line against the menu the guest currently sees. Lines whose item vanished, sold out
   * or whose options no longer validate are flagged and excluded from the subtotal.
   */
  priced(menu, roundingUnit = 1) {
    const byId = new Map((menu?.items || []).map((m) => [m.id, m]));
    let subtotal = 0;
    let count = 0;
    const lines = this.lines.map((l) => {
      const item = byId.get(l.menu_item_id);
      if (!item) return { ...l, problem: 'REMOVED', name: 'Item tidak ada lagi di menu' };
      if (!item.available) return { ...l, item, name: item.name, problem: 'UNAVAILABLE' };
      const errs = selectionErrors(item, l.option_ids);
      if (errs.length) return { ...l, item, name: item.name, problem: 'OPTIONS', errors: errs };
      const p = priceLine(item, l.option_ids, l.qty, roundingUnit);
      subtotal += p.line_total;
      count += l.qty;
      return { ...l, item, name: item.name, ...p, problem: null };
    });
    return { lines, subtotal, count, problems: lines.filter((l) => l.problem).length };
  }

  /** Request body lines for POST /api/guest/orders, including the price the guest saw. */
  orderLines(menu, roundingUnit = 1) {
    const p = this.priced(menu, roundingUnit);
    if (p.problems) throw new Error('Keranjang berisi item yang perlu diperbaiki');
    return p.lines.map((l) => ({ menu_item_id: l.menu_item_id, option_ids: l.option_ids, qty: l.qty, note: l.note || undefined, quoted_unit_price: l.unit_price }));
  }
}

/** Default option ids for an item: each group's default, or nothing for optional groups. */
export function defaultOptionIds(item) {
  const ids = [];
  for (const g of item.groups || []) {
    const active = g.options.filter((o) => o.active !== false);
    const defs = active.filter((o) => o.is_default).slice(0, g.max_select);
    if (defs.length) ids.push(...defs.map((o) => o.id));
    else if (g.min_select >= 1 && g.max_select === 1 && active.length === 1) ids.push(active[0].id);
  }
  return ids;
}
