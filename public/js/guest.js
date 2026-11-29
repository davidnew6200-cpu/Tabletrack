// Guest ordering (/pesan). The table comes only from the signed QR link. The cart starts empty for every
// table session and holds only what the guest adds with "Tambah ke keranjang". The server prices every order.
import { Cart, defaultOptionIds } from '/shared/cart.js';
import { priceLine, selectionErrors, adjustmentText, pct } from '/shared/pricing.js';
import { ORDER_STATUS_LABEL, REQUEST_KIND_LABEL } from '/shared/model.js';
import { html, raw, icon, rp, clock, createApi, connectLive, debounce, toast, busy, sheet, confirmSheet, store, newKey, ERROR_TEXT, ApiError } from '/js/lib.js';

const app = document.getElementById('app');
const q = new URLSearchParams(location.search);
const link = { table_id: q.get('t'), v: q.get('v'), sig: q.get('k') };
const tokenKey = 'tt.guest.' + (link.table_id || 'none');

const S = {
  token: null, sessionId: null, view: null, menu: null, cart: null,
  category: 'all', search: '', live: 'connecting', sending: false,
  pending: null, // a submission whose result is unknown (network failure)
  changes: null, // server-reported price/availability changes awaiting approval
};
const api = createApi({ getToken: () => S.token, onAuthLost: () => start(true) });

// ---------------------------------------------------------------- start-up
async function start(forceJoin = false) {
  if (!link.table_id || !link.sig) return renderState('qr', 'Kode QR tidak lengkap', 'Pindai ulang kode QR di meja Anda, atau minta bantuan pelayan.');
  const saved = forceJoin ? null : safeJson(store.get(tokenKey));
  if (saved?.token) {
    S.token = saved.token;
    try {
      const v = await api.get('/api/guest/view');
      if (['ACTIVE', 'BILL_REQUESTED'].includes(v.session.state)) return enter(v);
    } catch { /* stale token: join again */ }
  }
  try {
    const j = await createApi({}).post('/api/guest/join', link);
    S.token = j.token;
    store.set(tokenKey, JSON.stringify({ token: j.token, session_id: j.session_id }));
    enter(await api.get('/api/guest/view'));
  } catch (e) {
    if (e.code === 'SESSION_NOT_OPEN') {
      // The table was closed. Show the last session's summary if this phone was part of it.
      if (saved?.token) {
        try { S.token = saved.token; const v = await api.get('/api/guest/view'); if (v.session.state === 'CLOSED' || v.session.state === 'EXPIRED') { S.view = v; return renderClosed(); } } catch { /* fall through */ }
      }
      return renderState('table', `Meja ${e.extra.table_label || ''} belum dibuka`, 'Pelayan perlu membuka meja ini sebelum Anda bisa memesan. Panggil pelayan, lalu ketuk “Coba lagi”.', true);
    }
    if (e.code === 'SESSION_EXPIRED') {
      // Waiting for a waiter to extend the session: check again quietly so the phone comes back by itself.
      clearTimeout(S.retryTimer);
      S.retryTimer = setTimeout(() => start(true), 20_000);
      return renderState('table', `Waktu sesi Meja ${e.extra.table_label || ''} habis`, 'Minta pelayan memperpanjang sesi. Pesanan dan tagihan Anda tetap tersimpan, dan halaman ini terbuka lagi sendiri setelah diperpanjang.', true);
    }
    if (e.code === 'QR_INVALID') return renderState('qr', 'Kode QR tidak dikenali', e.message);
    return renderState('alert', 'Tidak tersambung', ERROR_TEXT(e), true);
  }
}
const safeJson = (s) => { try { return JSON.parse(s); } catch { return null; } };

async function enter(view) {
  clearTimeout(S.retryTimer);
  S.liveConn?.stop(); // a previous connection (before the session ended) must not keep running
  S.view = view;
  S.sessionId = view.session.id;
  S.cart = new Cart(localStorage, S.sessionId);
  S.cart.onChange(() => render());
  S.pending = safeJson(store.get('tt.pending.' + S.sessionId));
  S.menu = await api.get('/api/menu');
  if (S.pending) await resolvePending();
  S.liveConn = connectLive({
    getToken: () => S.token,
    onStatus: (st) => { S.live = st; if (st === 'auth') start(true); else paintLive(); },
    onChange: debounce(async (e) => {
      try {
        if (e.topic === '*' || e.topic === 'menu' || e.topic === 'settings') S.menu = await api.get('/api/menu');
        S.view = await api.get('/api/guest/view');
        if (!['ACTIVE', 'BILL_REQUESTED'].includes(S.view.session.state)) return renderClosed();
        render();
      } catch (err) { if (err instanceof ApiError && err.status === 401) start(true); }
    }, 120),
  });
  if (!S.hashBound) { window.addEventListener('hashchange', render); S.hashBound = true; }
  render();
}

// ---------------------------------------------------------------- routing
const route = () => {
  const h = location.hash.replace(/^#/, '');
  const [name, arg] = h.split('/');
  return { name: name || 'menu', arg };
};
const go = (hash) => { if (location.hash !== '#' + hash) location.hash = hash; else render(); };

function render() {
  if (!S.view) return;
  if (!['ACTIVE', 'BILL_REQUESTED'].includes(S.view.session.state)) return renderClosed();
  const r = route();
  if (r.name === 'item') return renderDetail(r.arg, null);
  if (r.name === 'edit') return renderDetail(null, r.arg);
  if (r.name === 'cart') return renderCart();
  if (r.name === 'orders') return renderOrders();
  if (r.name === 'help') return renderHelp();
  return renderMenu();
}

const demoBanner = () => (S.view?.mode === 'DEMO' ? html`<div class="banner demo">MODE DEMO · pesanan ini tidak diproses dapur sungguhan</div>` : '');
const liveBanner = () => html`<div data-live>${liveText()}</div>`;
const liveText = () => (S.live === 'reconnecting' ? html`<div class="banner stale">${icon('refresh', 'sm')} Menyambung ulang… status pesanan mungkin belum terbaru.</div>` : '');
function paintLive() { const el = app.querySelector('[data-live]'); if (el) el.innerHTML = String(liveText()); }
const tableChip = () => html`<span class="pill table">${icon('table', 'sm')} Meja ${S.view.session.table_label}</span>`;
const orderCount = () => S.view.orders.length;
const tabs = (active) => html`<nav class="g-tabs" aria-label="Navigasi">
  <a href="#menu" ${active === 'menu' ? raw('aria-current="page"') : ''}>${icon('book')}Menu</a>
  <a href="#orders" ${active === 'orders' ? raw('aria-current="page"') : ''}>${icon('receipt')}Pesanan saya${orderCount() ? ` (${orderCount()})` : ''}</a>
  <a href="#help" ${active === 'help' ? raw('aria-current="page"') : ''}>${icon('hand')}Bantuan</a></nav>`;

function chargesNote() {
  const c = S.view.charges;
  const parts = [];
  if (c.service_bp) parts.push(`layanan ${pct(c.service_bp)}`);
  if (c.tax_bp) parts.push(`pajak ${pct(c.tax_bp)}`);
  return parts.length ? `Harga belum termasuk ${parts.join(' dan ')}.` : '';
}

// ---------------------------------------------------------------- C2 menu
function renderMenu() {
  const items = S.menu.items.filter((m) => (S.category === 'all' || m.category_id === S.category) &&
    (!S.search || (m.name + ' ' + m.description).toLowerCase().includes(S.search.toLowerCase())));
  const inCart = new Map();
  for (const l of S.cart.lines) inCart.set(l.menu_item_id, (inCart.get(l.menu_item_id) || 0) + l.qty);
  const p = S.cart.priced(S.menu, S.menu.rounding_unit);
  app.innerHTML = String(html`${demoBanner()}${liveBanner()}
  <header class="g-head">
    <div class="col" style="gap:4px">${tableChip()}<h1>Menu</h1></div>
    <a class="g-iconbtn" href="#orders" aria-label="Pesanan saya, ${orderCount()} pesanan">${icon('receipt')}${orderCount() ? html`<span class="badge">${orderCount()}</span>` : ''}</a>
  </header>
  <main class="g-main">
    ${pendingNotice()}
    <label class="g-search">${icon('search')}<span class="sr">Cari menu</span><input type="search" placeholder="Cari menu" value="${S.search}" data-search></label>
    <nav class="g-cats" aria-label="Kategori menu">
      <button type="button" data-cat="all" aria-pressed="${S.category === 'all'}">Semua</button>
      ${S.menu.categories.map((c) => html`<button type="button" data-cat="${c.id}" aria-pressed="${S.category === c.id}">${c.name}</button>`)}
    </nav>
    ${chargesNote() ? html`<p class="small muted row" style="margin:0">${icon('info', 'sm')} ${chargesNote()}</p>` : ''}
    <ul class="col" style="list-style:none;margin:0;padding:0;gap:10px" aria-label="Daftar menu">
      ${items.length ? items.map((m) => html`<li class="g-item ${m.available ? '' : 'off'}">
        ${m.image_url ? html`<img src="${m.image_url}" alt="${m.name}" loading="lazy">` : html`<span class="noimg"></span>`}
        <div class="body">
          <div class="row wrap" style="gap:6px"><span class="name">${m.name}</span>${m.tag ? html`<span class="chip">${m.tag}</span>` : ''}</div>
          <span class="desc">${m.available ? m.description : `Sedang habis${m.unavailable_since ? ' · diperbarui dapur ' + clock(m.unavailable_since) : ''}.`}</span>
          <div class="foot">
            <span class="price">${rp(m.base_price)}${m.groups.some((g) => g.options.some((o) => o.adjustment_type !== 'NONE')) ? html`<span class="tiny muted" style="font-weight:600"> · mulai</span>` : ''}</span>
            ${m.available
              ? html`<span class="row">${inCart.get(m.id) ? html`<span class="g-incart">${inCart.get(m.id)} di keranjang</span>` : ''}<a class="btn outline" href="#item/${m.id}">Pilih</a></span>`
              : html`<span class="chip" style="font-size:14px;padding:8px 12px;color:var(--unavail-fg);background:var(--unavail-bg)">Tidak tersedia</span>`}
          </div>
        </div></li>`) : html`<li class="empty">Tidak ada menu yang cocok.</li>`}
    </ul>
  </main>
  <div class="g-foot"><div class="bottombar">${cartBar(p)}</div>${tabs('menu')}</div>`);
  app.querySelector('[data-search]').addEventListener('input', (e) => { S.search = e.target.value; const pos = e.target.selectionStart; renderMenu(); const i = app.querySelector('[data-search]'); i.focus(); i.setSelectionRange(pos, pos); });
  app.querySelectorAll('[data-cat]').forEach((b) => b.addEventListener('click', () => { S.category = b.dataset.cat; renderMenu(); }));
}

function cartBar(p) {
  if (S.cart.isEmpty) {
    return html`<div class="g-cartbar empty" role="status"><span class="col" style="gap:2px"><span class="t">Keranjang kosong · Rp 0</span><span class="s">Pilih menu lalu ketuk “Tambah ke keranjang”.</span></span></div>`;
  }
  return html`<a class="g-cartbar" href="#cart"><span class="col" style="gap:2px"><span class="t">${p.count} item · ${rp(p.subtotal)}</span>
    <span class="s">${chargesNote() ? 'Belum termasuk layanan & pajak' : 'Subtotal keranjang'}</span></span>
    <span class="row" style="font-size:16px;font-weight:700">Lihat keranjang ${icon('next', 'sm')}</span></a>`;
}

function pendingNotice() {
  if (!S.pending) return '';
  return html`<div class="note warn" role="alert">${icon('alert')}<div class="col" style="gap:6px"><strong>Pesanan belum terkonfirmasi terkirim</strong>
    <span class="small">Koneksi terputus saat mengirim. Pesanan tidak akan terkirim dua kali.</span>
    <button class="btn" type="button" data-act="retry-pending">Kirim ulang / cek status</button></div></div>`;
}

// ---------------------------------------------------------------- C3 detail (also used to edit a cart line)
function renderDetail(itemId, lineKey) {
  const line = lineKey ? S.cart.line(lineKey) : null;
  const m = S.menu.items.find((x) => x.id === (line ? line.menu_item_id : itemId));
  if (!m) { toast('Menu ini tidak tersedia lagi.', 'bad'); return go(line ? 'cart' : 'menu'); }
  const draft = { options: line ? [...line.option_ids] : defaultOptionIds(m), qty: line ? line.qty : 1, note: line ? line.note || '' : '' };
  const cat = S.menu.categories.find((c) => c.id === m.category_id);
  const paint = () => {
    const errs = selectionErrors(m, draft.options);
    const valid = m.available && errs.length === 0;
    const price = valid ? priceLine(m, draft.options, draft.qty, S.menu.rounding_unit) : null;
    const unit = valid ? price.unit_price : null;
    const add = app.querySelector('[data-add]');
    add.textContent = !m.available ? 'Sedang habis' : !valid ? 'Lengkapi pilihan dulu'
      : `${line ? 'Simpan perubahan' : 'Tambah ke keranjang'} · ${rp(price.line_total)}`;
    add.disabled = !valid;
    app.querySelector('[data-unit]').textContent = unit !== null ? rp(unit) : rp(m.base_price);
    app.querySelector('[data-qty]').textContent = draft.qty;
    app.querySelector('[data-dec]').disabled = draft.qty <= 1;
    app.querySelector('[data-inc]').disabled = draft.qty >= 20;
    app.querySelector('[data-count]').textContent = `${draft.note.length}/100`;
    app.querySelectorAll('[data-gerr]').forEach((el) => { el.hidden = !errs.some((e) => e.group_id === el.dataset.gerr); });
  };
  app.innerHTML = String(html`${demoBanner()}
  <div class="g-hero">${m.image_url ? html`<img src="${m.image_url}" alt="${m.name}">` : ''}
    <button type="button" class="back" data-back aria-label="${line ? 'Kembali ke keranjang' : 'Kembali ke menu'}">${icon('back')}</button>
    <span class="cartpill">${icon('bag', 'sm')} Keranjang · ${S.cart.count}</span></div>
  <main class="g-detail">
    <div class="row wrap">${m.tag ? html`<span class="chip">${m.tag}</span>` : ''}${cat ? html`<span class="chip">${cat.name}</span>` : ''}</div>
    <div class="row between" style="align-items:baseline"><h1>${m.name}</h1><span style="font-size:20px;font-weight:800" data-unit>${rp(m.base_price)}</span></div>
    ${m.description ? html`<p style="margin:0;font-size:15px;line-height:1.45;color:var(--ink-2)">${m.description}</p>` : ''}
    ${!m.available ? html`<div class="note bad">${icon('alert')}<span>Menu ini sedang habis dan tidak bisa dipesan.</span></div>` : ''}
    <hr class="divider">
    ${m.groups.map((g) => html`<fieldset>
      <legend><span class="row between"><span style="font-size:17px;font-weight:700">${g.name}</span>
        <span class="chip">${g.min_select >= 1 ? `Wajib · pilih ${g.max_select === 1 ? 1 : `${g.min_select}–${g.max_select}`}` : `Opsional${g.max_select > 1 ? ` · maks ${g.max_select}` : ''}`}</span></span></legend>
      ${g.options.map((o) => html`<label class="opt">
        <input type="${g.max_select === 1 ? 'radio' : 'checkbox'}" name="g-${g.id}" value="${o.id}" data-group="${g.id}" ${draft.options.includes(o.id) ? raw('checked') : ''}>
        <span class="grow">${o.name}${o.adjustment_type === 'PERCENT' ? ` (+${pct(o.adjustment_value)})` : ''}</span>
        <span style="font-size:14px;font-weight:700;color:var(--ink-2)">${adjustmentText(m.base_price, o, S.menu.rounding_unit)}</span></label>`)}
      <p class="err" data-gerr="${g.id}" hidden>Pilih ${g.name.toLowerCase()} dulu.</p>
    </fieldset>`)}
    <div class="row between"><span style="font-size:17px;font-weight:700">Jumlah</span>
      <div class="stepper"><button type="button" data-dec aria-label="Kurangi jumlah">${icon('minus', 'sm')}</button><output data-qty aria-live="polite">1</output><button type="button" class="plus" data-inc aria-label="Tambah jumlah">${icon('plus', 'sm')}</button></div></div>
    <div class="field"><label for="catatan">Catatan untuk dapur <span style="font-weight:400;color:var(--ink-3)">(opsional)</span></label>
      <textarea id="catatan" class="input" rows="2" maxlength="100" data-note>${draft.note}</textarea>
      <div class="row between small muted"><span>Ada alergi? Tulis di sini dan beri tahu pelayan.</span><span class="mono" data-count>0/100</span></div></div>
  </main>
  <div class="bottombar">
    <button type="button" class="btn primary lg block" data-add>Tambah ke keranjang</button>
    <span class="tiny muted" style="text-align:center">Harga akhir diperiksa ulang oleh server saat pesanan dikirim.</span>
  </div>`);
  app.querySelector('[data-back]').addEventListener('click', () => go(line ? 'cart' : 'menu'));
  app.querySelectorAll('[data-group]').forEach((inp) => inp.addEventListener('change', () => {
    const g = m.groups.find((x) => x.id === inp.dataset.group);
    const ids = g.options.map((o) => o.id);
    const checked = [...app.querySelectorAll(`[data-group="${g.id}"]:checked`)].map((x) => x.value);
    if (g.max_select > 1 && checked.length > g.max_select) { inp.checked = false; toast(`Maksimal ${g.max_select} pilihan untuk ${g.name}.`, 'warn'); return; }
    draft.options = [...draft.options.filter((id) => !ids.includes(id)), ...checked];
    paint();
  }));
  app.querySelector('[data-dec]').addEventListener('click', () => { draft.qty = Math.max(1, draft.qty - 1); paint(); });
  app.querySelector('[data-inc]').addEventListener('click', () => { draft.qty = Math.min(20, draft.qty + 1); paint(); });
  app.querySelector('[data-note]').addEventListener('input', (e) => { draft.note = e.target.value.slice(0, 100); paint(); });
  app.querySelector('[data-add]').addEventListener('click', () => {
    if (selectionErrors(m, draft.options).length || !m.available) return;
    if (line) { S.cart.update(line.key, { option_ids: draft.options, qty: draft.qty, note: draft.note }); toast('Keranjang diperbarui.', 'good'); go('cart'); }
    else { S.cart.add(m.id, draft.options, draft.qty, draft.note); toast(`${m.name} ×${draft.qty} masuk keranjang.`, 'good'); go('menu'); }
  });
  paint();
  window.scrollTo(0, 0);
}

// ---------------------------------------------------------------- C4 review and submit
function renderCart() {
  const p = S.cart.priced(S.menu, S.menu.rounding_unit);
  const c = S.view.charges;
  const service = c.service_bp ? Math.floor((p.subtotal * c.service_bp + 5000) / 10000) : 0;
  const tax = c.tax_bp ? Math.floor(((p.subtotal + (c.tax_on_service ? service : 0)) * c.tax_bp + 5000) / 10000) : 0;
  const total = p.subtotal + service + tax;
  const PROBLEM = { REMOVED: 'Tidak ada lagi di menu — hapus dari keranjang.', UNAVAILABLE: 'Sedang habis — hapus dari keranjang.', OPTIONS: 'Pilihan sudah berubah — ketuk Ubah.' };
  app.innerHTML = String(html`${demoBanner()}${liveBanner()}
  <header class="g-head bar"><a class="g-iconbtn" style="border:0" href="#menu" aria-label="Kembali ke menu">${icon('back')}</a><h1>Tinjau pesanan</h1>${tableChip()}</header>
  <main class="g-main">
    ${pendingNotice()}
    ${S.changes ? changesNotice() : ''}
    ${orderCount() && !S.cart.isEmpty ? html`<div class="note info">${icon('info')}<div class="col" style="gap:2px"><strong>Pesanan tambahan untuk Meja ${S.view.session.table_label}</strong>
      <span class="small">Sesi ini sudah punya ${orderCount()} pesanan. Pesanan ini dikirim sebagai pesanan baru yang terpisah.</span></div></div>` : ''}
    ${S.cart.isEmpty ? html`<div class="card g-state" style="flex:none"><div class="big">${icon('bag')}</div><h1 style="font-size:20px">Keranjang kosong</h1>
        <p class="sub" style="margin:0">Total Rp 0. Belum ada item yang Anda tambahkan.</p><a class="btn primary lg" href="#menu">Lihat menu</a></div>`
    : html`<section class="card" aria-label="Item di keranjang" style="overflow:hidden"><ul class="list">
      ${p.lines.map((l) => html`<li class="g-line ${l.problem ? 'problem' : ''}" style="padding:12px 14px">
        <div class="row between" style="align-items:flex-start"><span style="font-size:16px;font-weight:700">${l.name}</span><span style="font-size:16px;font-weight:800">${l.problem ? '–' : rp(l.line_total)}</span></div>
        <span class="meta">${[l.options?.map((o) => o.name).join(' · '), l.problem ? null : `${rp(l.unit_price)} / porsi`, l.note ? `Catatan: ${l.note}` : null].filter(Boolean).join(' · ')}</span>
        ${l.problem ? html`<span class="err">${PROBLEM[l.problem]}</span>` : ''}
        <div class="row between">
          <span class="row"><a class="btn ghost" style="padding:0 6px" href="#edit/${l.key}" ${l.problem === 'REMOVED' || l.problem === 'UNAVAILABLE' ? raw('hidden') : ''}>${icon('edit', 'sm')} Ubah</a>
            <button type="button" class="btn ghost" style="padding:0 6px;color:var(--late-soft-fg)" data-remove="${l.key}">${icon('trash', 'sm')} Hapus</button></span>
          <div class="stepper soft"><button type="button" data-dec="${l.key}" aria-label="Kurangi ${l.name}">${icon(l.qty === 1 ? 'trash' : 'minus', 'sm')}</button>
            <output aria-label="Jumlah ${l.name}">${l.qty}</output>
            <button type="button" class="plus" data-inc="${l.key}" aria-label="Tambah ${l.name}" ${l.qty >= 20 || l.problem ? raw('disabled') : ''}>${icon('plus', 'sm')}</button></div>
        </div></li>`)}
      </ul>
      <div class="row between" style="padding:0 6px">
        <a class="btn ghost" href="#menu">${icon('plus', 'sm')} Tambah item lain</a>
        <button type="button" class="btn ghost" style="color:var(--late-soft-fg)" data-clear>Kosongkan</button></div>
    </section>
    <section class="card g-sum" aria-label="Rincian biaya">
      <div><span class="sub">Subtotal (${p.count} item)</span><span style="font-weight:600">${rp(p.subtotal)}</span></div>
      ${c.service_bp ? html`<div><span class="sub">Biaya layanan ${pct(c.service_bp)}</span><span style="font-weight:600">${rp(service)}</span></div>` : ''}
      ${c.tax_bp ? html`<div><span class="sub">Pajak ${pct(c.tax_bp)}${c.service_bp && c.tax_on_service ? ' (dari subtotal + layanan)' : ''}</span><span style="font-weight:600">${rp(tax)}</span></div>` : ''}
      <hr class="divider"><div class="total"><span>Total pesanan ini</span><span>${rp(total)}</span></div>
    </section>
    <p class="small muted" style="margin:0;line-height:1.45">Saat dikirim, server memeriksa ulang harga dan stok. Jika ada perubahan, Anda diminta menyetujuinya dulu. Pembayaran di kasir.</p>`}
  </main>
  ${S.cart.isEmpty ? '' : html`<div class="bottombar">
    <button type="button" class="btn primary lg block" data-submit ${p.problems ? raw('disabled') : ''}>${icon('send')} Kirim ke dapur · ${rp(total)}</button>
    <span class="tiny muted" style="text-align:center">${p.problems ? 'Perbaiki item yang ditandai merah dulu.' : 'Pesanan tercatat setelah server mengonfirmasi.'}</span></div>`}`);
  app.querySelectorAll('[data-inc]').forEach((b) => b.addEventListener('click', () => S.cart.inc(b.dataset.inc)));
  app.querySelectorAll('[data-dec]').forEach((b) => b.addEventListener('click', () => S.cart.dec(b.dataset.dec)));
  app.querySelectorAll('[data-remove]').forEach((b) => b.addEventListener('click', () => S.cart.remove(b.dataset.remove)));
  app.querySelector('[data-clear]')?.addEventListener('click', async () => {
    if (await confirmSheet('Kosongkan keranjang?', `Semua ${S.cart.count} item akan dihapus dari keranjang. Pesanan yang sudah dikirim tidak terpengaruh.`, 'Kosongkan', 'danger-fill')) S.cart.clear();
  });
  app.querySelector('[data-submit]')?.addEventListener('click', (e) => submit(e.currentTarget));
}

function changesNotice() {
  return html`<div class="note bad" role="alert">${icon('alert')}<div class="col" style="gap:6px"><strong>Ada perubahan sejak Anda memilih</strong>
    <ul style="margin:0;padding-left:18px" class="small">${S.changes.map((c) => html`<li>${c.type === 'PRICE' ? `${c.name}: ${rp(c.from)} → ${rp(c.to)} per porsi` : c.message}</li>`)}</ul>
    <span class="small">Keranjang sudah menampilkan harga dan stok terbaru. Periksa lalu kirim lagi.</span></div></div>`;
}

async function submit(btn) {
  if (S.sending) return;
  let lines;
  try { lines = S.cart.orderLines(S.menu, S.menu.rounding_unit); } catch (e) { toast(e.message, 'bad'); return; }
  const key = newKey();
  S.pending = { key, lines, at: Date.now() };
  store.set('tt.pending.' + S.sessionId, JSON.stringify(S.pending));
  S.sending = true;
  await busy(btn, () => send(S.pending));
  S.sending = false;
}

/** Send (or re-send) the pending submission with its original request id. */
async function send(p, confirmDuplicate = false) {
  try {
    const order = await api.post('/api/guest/orders', { lines: p.lines, ...(confirmDuplicate ? { confirm_duplicate: true } : {}) }, p.key);
    clearPending();
    S.cart.clear();
    S.changes = null;
    S.view = await api.get('/api/guest/view').catch(() => S.view);
    toast(`Pesanan ${order.display_no} terkirim ke dapur.`, 'good', 6000);
    go('orders');
  } catch (e) {
    if (e.network) { toast('Belum terkirim: koneksi terputus. Pesanan disimpan dan bisa dikirim ulang tanpa dobel.', 'bad', 7000); render(); return; }
    clearPending();
    if (e.code === 'CART_CHANGED') {
      S.changes = e.extra.changes;
      S.menu = await api.get('/api/menu').catch(() => S.menu);
      render();
      return;
    }
    if (e.code === 'POSSIBLE_DUPLICATE') {
      const again = await confirmSheet('Kirim pesanan yang sama lagi?', e.message, 'Ya, kirim lagi');
      if (again) { const fresh = { key: newKey(), lines: p.lines, at: Date.now() }; S.pending = fresh; store.set('tt.pending.' + S.sessionId, JSON.stringify(fresh)); return send(fresh, true); }
      return;
    }
    if (e.code === 'SESSION_CLOSED' || e.code === 'TABLE_NOT_OCCUPIED') { S.view = await api.get('/api/guest/view').catch(() => S.view); return renderClosed(); }
    toast(ERROR_TEXT(e), 'bad', 6000);
  }
}
function clearPending() { S.pending = null; store.set('tt.pending.' + S.sessionId, null); }

/** After a reload or reconnect: ask the server whether the pending submission was already accepted. */
async function resolvePending() {
  try {
    const r = await api.get('/api/guest/requests/' + encodeURIComponent(S.pending.key));
    if (r.found) { clearPending(); S.cart.clear(); toast(`Pesanan ${r.order.display_no} sudah diterima server.`, 'good'); }
  } catch { /* still offline: keep it */ }
}
app.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-act="retry-pending"]');
  if (!b || !S.pending) return;
  await busy(b, async () => {
    await resolvePending();
    if (S.pending) await send(S.pending);
    else { S.view = await api.get('/api/guest/view').catch(() => S.view); go('orders'); }
  });
});

// ---------------------------------------------------------------- C5 track orders
/** An order whose sending was interrupted: shown apart from orders the server has confirmed. */
function pendingOrderCard() {
  if (!S.pending) return '';
  const name = (id) => S.menu.items.find((m) => m.id === id)?.name || 'Item';
  return html`<article class="g-order" style="border:2px dashed var(--line-strong)">
    <div class="oh"><span class="col" style="gap:0"><strong style="font-size:16px">Belum diterima server</strong><span class="small muted">Dibuat ${clock(S.pending.at)} · belum masuk dapur</span></span>
      <span class="st st-pending">Menunggu kirim</span></div>
    ${S.pending.lines.map((l) => html`<div class="g-oi"><span style="font-weight:700">${name(l.menu_item_id)} ×${l.qty}</span><span class="small">${rp(l.quoted_unit_price * l.qty)}</span></div>`)}
  </article>`;
}

function renderOrders() {
  const v = S.view;
  const b = v.bill;
  app.innerHTML = String(html`${demoBanner()}${liveBanner()}
  <header class="g-head"><div class="col" style="gap:4px">${tableChip()}<h1>Pesanan saya</h1></div>
    <span class="small muted">${S.live === 'online' ? html`<span class="row"><span class="dot ok"></span>Langsung</span>` : 'Menyambung…'}</span></header>
  <main class="g-main">
    ${pendingNotice()}
    ${pendingOrderCard()}
    ${v.completion && v.completion.owed ? html`<div class="card pad row between" role="status">
      <strong>${v.completion.delivered} dari ${v.completion.owed} item sudah diantar</strong>
      <span class="small muted">${v.completion.outstanding ? `${v.completion.outstanding} masih diproses` : 'Semua sudah sampai'}</span></div>` : ''}
    ${v.orders.length ? v.orders.map((o) => html`<article class="g-order">
      <div class="oh"><span class="col" style="gap:0"><strong style="font-size:16px">Pesanan ${o.number_in_session} · <span class="mono">${o.display_no}</span></strong>
        <span class="small muted">Dikirim ${clock(o.submitted_at)}${o.source === 'STAFF' ? ' · dicatat pelayan' : ''}</span></span>
        <span class="chip">${ORDER_STATUS_LABEL[o.status] || o.status}</span></div>
      ${o.items.map((i) => html`<div class="g-oi"><span class="col" style="gap:2px"><span style="font-weight:700">${i.name} ×${i.qty}</span>
          <span class="small muted">${[i.options_text, i.note ? 'Catatan: ' + i.note : null, i.closed_reason && ['UNAVAILABLE', 'CANCELLED', 'VOIDED'].includes(i.state) ? i.closed_reason : null].filter(Boolean).join(' · ')}</span>
          ${i.delayed ? html`<span class="small" style="color:var(--late-soft-fg);font-weight:700">${i.staff_alerted ? 'Butuh waktu lebih lama. Staf sudah diberi tahu.' : 'Butuh waktu lebih lama dari biasanya.'}</span>` : ''}
          ${i.can_cancel ? html`<button type="button" class="btn ghost" style="align-self:flex-start;padding:0;min-height:36px;color:var(--late-soft-fg)" data-cancel="${i.id}" data-v="${i.version}">Batalkan item ini</button>` : ''}
          ${i.can_report ? html`<button type="button" class="btn ghost" style="align-self:flex-start;padding:0;min-height:36px" data-report="${i.id}" data-name="${i.name}" data-qty="${i.qty}">Belum diterima?</button>` : ''}</span>
        <span class="col" style="gap:4px;align-items:flex-end"><span class="st st-${i.state}">${i.label}</span><span class="small">${['UNAVAILABLE', 'CANCELLED', 'VOIDED'].includes(i.state) ? 'Tidak ditagih' : rp(i.line_total)}</span></span></div>`)}
    </article>`) : html`<div class="card empty">Belum ada pesanan untuk meja ini.<br><a class="btn primary" style="margin-top:12px" href="#menu">Lihat menu</a></div>`}
    ${v.orders.length ? html`<section class="card g-sum" aria-label="Tagihan meja">
      <div><span class="sub">Subtotal semua pesanan</span><span style="font-weight:600">${rp(b.subtotal)}</span></div>
      ${b.service ? html`<div><span class="sub">Biaya layanan</span><span style="font-weight:600">${rp(b.service)}</span></div>` : ''}
      ${b.tax ? html`<div><span class="sub">Pajak</span><span style="font-weight:600">${rp(b.tax)}</span></div>` : ''}
      <hr class="divider"><div class="total"><span>Total meja</span><span>${rp(b.total)}</span></div>
      ${b.paid ? html`<div><span class="sub">Sudah dibayar (dicatat kasir)</span><span style="font-weight:600">${rp(b.paid)}</span></div>` : ''}
      <div><span class="sub">Status pembayaran</span><strong>${{ NONE: '–', UNPAID: 'Belum dibayar', PARTIAL: `Sebagian · sisa ${rp(b.due)}`, PAID: 'Lunas' }[b.payment_status]}</strong></div>
      <p class="small muted" style="margin:0">Pembayaran dilakukan di kasir. Aplikasi ini tidak memproses pembayaran.</p>
    </section>` : ''}
  </main>
  ${tabs('orders')}`);
  app.querySelectorAll('[data-cancel]').forEach((btn) => btn.addEventListener('click', async () => {
    if (!(await confirmSheet('Batalkan item?', 'Item ini belum diterima dapur sehingga masih bisa dibatalkan.', 'Batalkan item', 'danger-fill'))) return;
    await busy(btn, async () => {
      try { await api.post(`/api/guest/items/${btn.dataset.cancel}/cancel`, { version: Number(btn.dataset.v) }); toast('Item dibatalkan.', 'good'); S.view = await api.get('/api/guest/view'); render(); }
      catch (e) { toast(e.code === 'ILLEGAL_TRANSITION' || e.code === 'VERSION_CONFLICT' ? 'Dapur sudah menerima item ini. Minta bantuan pelayan untuk membatalkan.' : ERROR_TEXT(e), 'bad'); S.view = await api.get('/api/guest/view').catch(() => S.view); render(); }
    });
  }));
  app.querySelectorAll('[data-report]').forEach((btn) => btn.addEventListener('click', () => reportMissing(btn.dataset.report, btn.dataset.name, Number(btn.dataset.qty))));
}

async function reportMissing(itemId, name, qty) {
  await sheet({
    title: 'Item belum diterima?',
    body: html`<p style="margin:0">${name} tercatat sudah diantar ke meja Anda. Jika belum diterima, laporkan agar pelayan dan manajer mengecek.</p>
      ${qty > 1 ? html`<div class="field"><label for="rq">Jumlah yang belum diterima</label><input class="input" id="rq" name="qty" type="number" min="1" max="${qty}" value="${qty}" required></div>` : ''}
      <div class="field"><label for="rn">Keterangan (opsional)</label><input class="input" id="rn" name="note" maxlength="100"></div>`,
    actions: [{ label: 'Batal', value: null }, { label: 'Laporkan', kind: 'primary', value: 'go', submit: true }],
    onSubmit: async (_v, data) => {
      await api.post('/api/guest/report-missing', { item_id: itemId, qty: data.qty ? Number(data.qty) : undefined, note: data.note || undefined });
      toast('Laporan terkirim. Pelayan akan datang ke meja Anda.', 'good');
      S.view = await api.get('/api/guest/view'); render();
    },
  });
}

// ---------------------------------------------------------------- C6 help
function renderHelp() {
  const open = new Map(S.view.requests.map((r) => [r.kind, r]));
  const btn = (kind, ic) => {
    const r = open.get(kind);
    return html`<button type="button" data-req="${kind}" ${r ? raw('aria-disabled="true"') : ''}>${icon(ic)}${REQUEST_KIND_LABEL[kind]}
      ${r ? html`<span class="st ${r.state === 'ACKNOWLEDGED' ? 'st-READY' : 'st-SUBMITTED'}" style="font-size:12px">${r.state === 'ACKNOWLEDGED' ? 'Pelayan menuju meja' : `Terkirim ${clock(r.created_at)}`}</span>` : ''}</button>`;
  };
  app.innerHTML = String(html`${demoBanner()}${liveBanner()}
  <header class="g-head"><div class="col" style="gap:4px">${tableChip()}<h1>Bantuan</h1></div></header>
  <main class="g-main">
    <p class="sub" style="margin:0">Permintaan langsung masuk ke perangkat pelayan zona Anda.</p>
    <div class="g-help">${btn('CALL_WAITER', 'hand')}${btn('CUTLERY', 'plus')}${btn('BILL', 'receipt')}${btn('OTHER', 'info')}</div>
    <p class="small muted" style="margin:0">Pembayaran tetap di kasir. “Minta tagihan” memberi tahu pelayan agar membawakan tagihan.</p>
  </main>
  ${tabs('help')}`);
  app.querySelectorAll('[data-req]').forEach((b) => b.addEventListener('click', async () => {
    const kind = b.dataset.req;
    if (open.has(kind)) { toast('Permintaan ini sudah terkirim. Pelayan akan datang.', ''); return; }
    let note;
    if (kind === 'OTHER') {
      const r = await sheet({ title: 'Permintaan lain', body: html`<div class="field"><label for="on">Tulis permintaan Anda</label><input class="input" id="on" name="note" maxlength="100" required></div>`,
        actions: [{ label: 'Batal', value: null }, { label: 'Kirim', kind: 'primary', value: 'go', submit: true }] });
      if (!r) return;
      note = r.data.note;
    }
    await busy(b, async () => {
      try { await api.post('/api/guest/assistance', { kind, note }); toast('Permintaan terkirim ke pelayan.', 'good'); S.view = await api.get('/api/guest/view'); render(); }
      catch (e) { toast(ERROR_TEXT(e), 'bad'); }
    });
  }));
}

// ---------------------------------------------------------------- CS1 / CS2 / errors
function renderState(ic, title, text, retry = false) {
  app.innerHTML = String(html`<main class="g-state"><div class="big">${icon(ic === 'table' ? 'table' : ic === 'qr' ? 'qr' : 'alert')}</div><h1>${title}</h1>
    <p class="sub" style="margin:0;max-width:340px">${text}</p>${retry ? html`<button type="button" class="btn primary lg" data-retry>${icon('refresh')} Coba lagi</button>` : ''}</main>`);
  app.querySelector('[data-retry]')?.addEventListener('click', (e) => busy(e.currentTarget, () => start(true)));
}

function renderClosed() {
  const v = S.view;
  const expired = v.session.state === 'EXPIRED';
  // An expired session can still be extended by a waiter: keep the cart and check back quietly.
  if (!expired && S.cart && !S.cart.isEmpty) S.cart.clear();
  if (expired) { clearTimeout(S.retryTimer); S.retryTimer = setTimeout(() => start(true), 20_000); }
  app.innerHTML = String(html`${demoBanner()}<main class="g-state" style="justify-content:flex-start;padding-top:48px">
    <div class="big">${icon(expired ? 'alert' : 'check')}</div><h1>${expired ? `Waktu sesi Meja ${v.session.table_label} habis` : `Sesi Meja ${v.session.table_label} sudah ditutup`}</h1>
    <p class="sub" style="margin:0">${expired ? 'Minta pelayan memperpanjang sesi. Pesanan, keranjang dan tagihan Anda tetap tersimpan; halaman ini terbuka lagi sendiri.' : 'Terima kasih. Pemesanan dari ponsel ini sudah tidak aktif.'}</p>
    <section class="card g-sum" style="width:100%;text-align:left">
      <div><span class="sub">Jumlah pesanan</span><strong>${v.orders.length}</strong></div>
      <div><span class="sub">Total meja</span><strong>${rp(v.bill.total)}</strong></div>
      <div><span class="sub">Status pembayaran</span><strong>${{ NONE: '–', UNPAID: 'Belum dibayar', PARTIAL: `Sisa ${rp(v.bill.due)}`, PAID: 'Lunas' }[v.bill.payment_status]}</strong></div>
    </section>
    ${expired ? '' : html`<p class="small muted" style="margin:0">Ingin memesan lagi? Minta pelayan membuka meja, lalu pindai QR di meja.</p>`}
    <button type="button" class="btn outline lg" data-retry>${icon(expired ? 'refresh' : 'qr')} ${expired ? 'Coba lagi' : 'Saya sudah dibukakan meja baru'}</button></main>`);
  app.querySelector('[data-retry]').addEventListener('click', (e) => busy(e.currentTarget, () => start(true)));
}

start();
