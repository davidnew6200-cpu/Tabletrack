// Browser helpers shared by every TableTrack screen: escaping, API client, live updates, dialogs, login.

// The web font loads in the background. Without internet (or with a slow one) pages show at once in
// the system font instead of waiting for Google: TableTrack itself runs on the local server.
(() => {
  try {
    if (document.querySelector('link[data-webfont]')) return;
    const l = document.createElement('link');
    l.rel = 'stylesheet';
    l.dataset.webfont = '1';
    l.href = 'https://fonts.googleapis.com/css2?family=Atkinson+Hyperlegible+Next:wght@400;600;700;800&family=Atkinson+Hyperlegible+Mono:wght@400;700&display=swap';
    document.head.append(l);
  } catch { /* fonts are optional */ }
})();

// ---------------------------------------------------------------- html
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
export const raw = (s) => new Raw(String(s));
const part = (v) => (v instanceof Raw ? v.s : Array.isArray(v) ? v.map(part).join('') : v === false || v == null ? '' : esc(v));
/** Tagged template: interpolations are escaped unless wrapped in raw() or produced by html``. */
export const html = (strings, ...vals) => raw(strings.reduce((out, s, i) => out + s + (i < vals.length ? part(vals[i]) : ''), ''));
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const ICONS = {
  back: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
  next: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  minus: '<path d="M5 12h14"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  table: '<path d="M4 11h16M6 11v8M18 11v8"/>',
  brand: '<path d="M4 11h16M6 11v8M18 11v8"/><path d="m9 5.5 2 2 4-4"/>',
  bag: '<path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z"/><path d="M3 6h18"/><path d="M16 10a4 4 0 0 1-8 0"/>',
  receipt: '<path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><path d="M8 8h8"/><path d="M8 12h8"/><path d="M8 16h5"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  alert: '<path d="M12 9v4"/><path d="M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/>',
  send: '<path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"/><path d="m21.854 2.147-10.94 10.939"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  book: '<path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/>',
  siren: '<path d="M7 18v-6a5 5 0 1 1 10 0v6"/><path d="M5 21a1 1 0 0 1-1-1v-1a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v1a1 1 0 0 1-1 1z"/><path d="M12 12v6"/>',
  dots: '<circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/>',
  qr: '<rect width="5" height="5" x="3" y="3" rx="1"/><rect width="5" height="5" x="16" y="3" rx="1"/><rect width="5" height="5" x="3" y="16" rx="1"/><path d="M21 16h-3a2 2 0 0 0-2 2v3"/><path d="M21 21v.01"/><path d="M12 7v3a2 2 0 0 1-2 2H7"/><path d="M3 12h.01"/><path d="M12 3h.01"/><path d="M12 16v.01"/><path d="M16 12h1"/><path d="M21 12v.01"/><path d="M12 21v-1"/>',
  hand: '<path d="M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2"/><path d="M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2"/><path d="M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
  cloud: '<path d="m17 15-5.5 5.5L9 18"/><path d="M5 17.743A7 7 0 1 1 15.71 10h1.79a4.5 4.5 0 0 1 1.5 8.742"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
};
export const icon = (name, cls = '') => raw(`<svg class="icon ${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ''}</svg>`);

// ---------------------------------------------------------------- formatting
export const rp = (n) => 'Rp ' + Math.round(n || 0).toLocaleString('id-ID');
export const clock = (ms) => (ms ? new Date(ms).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }) : '–');
export const clockS = (ms) => (ms ? new Date(ms).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '–');
export const initials = (name) => String(name || '?').split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();

/** Server clock. Timers are computed from server timestamps and the measured offset, never the device clock alone. */
export const serverClock = {
  offset: 0,
  sync(serverNow) { if (Number.isFinite(serverNow)) this.offset = serverNow - Date.now(); },
  now() { return Date.now() + this.offset; },
};

// ---------------------------------------------------------------- API client
export class ApiError extends Error {
  constructor(status, body, network = false) {
    const e = body?.error || {};
    super(e.message || (network ? 'Tidak ada koneksi ke server.' : `Permintaan gagal (${status}).`));
    this.status = status; this.code = e.code || (network ? 'NETWORK' : 'HTTP_' + status); this.extra = e; this.network = network;
  }
}
export const newKey = () => 'rq_' + (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : Math.random().toString(36).slice(2) + Date.now().toString(36));

export function createApi({ getToken, onAuthLost }) {
  async function request(method, path, body, key) {
    const headers = { Accept: 'application/json' };
    const token = getToken?.();
    if (token) headers.Authorization = 'Bearer ' + token;
    if (method === 'POST') { headers['Content-Type'] = 'application/json'; headers['Idempotency-Key'] = key || newKey(); }
    let res;
    // One automatic retry on a network failure. POST keeps its Idempotency-Key, so the server applies it at most once.
    for (let attempt = 0; ; attempt++) {
      try { res = await fetch(path, { method, headers, body: method === 'POST' ? JSON.stringify(body || {}) : undefined, cache: 'no-store' }); break; }
      catch { if (attempt === 0) { await new Promise((r) => setTimeout(r, 400)); continue; } throw new ApiError(0, null, true); }
    }
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    if (res.status === 401 && token && onAuthLost && !['PIN_INVALID', 'AUTH_INVALID'].includes(json?.error?.code)) onAuthLost(json?.error);
    if (!res.ok) throw new ApiError(res.status, json);
    if (json && json.server_now) serverClock.sync(json.server_now);
    return json;
  }
  return {
    get: (path) => request('GET', path),
    post: (path, body, key) => request('POST', path, body, key),
    raw: request,
  };
}

// ---------------------------------------------------------------- live updates (Server-Sent Events over fetch, so the token stays in a header)
/**
 * Calls onChange(event) for every server change the user may see, and onStatus('online'|'reconnecting')
 * when the connection changes. After a reconnect onChange({ topic: '*' }) asks the page to refetch
 * everything, so missed events cannot leave the screen wrong.
 */
export function connectLive({ getToken, onChange, onStatus }) {
  let stopped = false; let ctrl = null; let delay = 1000; let lastData = Date.now(); let watchdog = null;
  async function run() {
    while (!stopped) {
      ctrl = new AbortController();
      try {
        const res = await fetch('/api/stream', { headers: { Authorization: 'Bearer ' + getToken(), Accept: 'text/event-stream' }, signal: ctrl.signal, cache: 'no-store' });
        if (res.status === 401) { onStatus?.('auth'); return; }
        if (!res.ok || !res.body) throw new Error('stream ' + res.status);
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          lastData = Date.now();
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i); buf = buf.slice(i + 2);
            const ev = /^event: (.+)$/m.exec(block)?.[1];
            const data = /^data: (.+)$/m.exec(block)?.[1];
            if (!ev || !data) continue;
            const d = JSON.parse(data);
            if (ev === 'hello') {
              serverClock.sync(d.server_now);
              delay = 1000;
              onStatus?.('online');
              onChange({ topic: '*' }); // (re)connected: refetch everything once
            } else if (ev === 'change') onChange(d);
          }
        }
      } catch { /* fall through to reconnect */ }
      if (stopped) return;
      onStatus?.('reconnecting');
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 15000);
    }
  }
  // The server pings every 15 s; 40 s of silence means the connection is dead even if the socket looks open.
  watchdog = setInterval(() => { if (Date.now() - lastData > 40000) { lastData = Date.now(); ctrl?.abort(); } }, 5000);
  run();
  window.addEventListener('online', () => ctrl?.abort());
  return { stop() { stopped = true; clearInterval(watchdog); ctrl?.abort(); } };
}

/** Coalesce bursts of change events into one refetch. */
export function debounce(fn, ms = 150) {
  let t = null;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

// ---------------------------------------------------------------- feedback
export function toast(message, kind = '', ms = 4000) {
  let box = $('.toasts');
  if (!box) { box = document.createElement('div'); box.className = 'toasts'; box.setAttribute('role', 'status'); box.setAttribute('aria-live', 'polite'); document.body.append(box); }
  const t = document.createElement('div');
  t.className = 'toast ' + kind;
  t.textContent = message;
  box.append(t);
  setTimeout(() => t.remove(), ms);
}

/** Run an async action with the button disabled and showing progress. Prevents double taps. */
export async function busy(btn, fn) {
  if (btn && (btn.disabled || btn.classList.contains('busy'))) return undefined;
  if (btn) { btn.disabled = true; btn.classList.add('busy'); btn.setAttribute('aria-busy', 'true'); }
  try { return await fn(); } finally { if (btn && btn.isConnected) { btn.disabled = false; btn.classList.remove('busy'); btn.removeAttribute('aria-busy'); } }
}

/**
 * Modal sheet. `body` is html``; `actions` = [{ label, kind, value, submit }]. Resolves with the action value
 * (and form data when a <form> is inside), or null when dismissed. `onSubmit` may throw to keep it open.
 */
export function sheet({ title, body, actions = [{ label: 'Tutup', value: null }], wide = false, onSubmit, onOpen }) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'sheet' + (wide ? ' wide' : '');
    d.innerHTML = String(html`<form method="dialog" novalidate>
      <div class="sheet-head"><h2>${title}</h2><button type="button" class="btn ghost icon-only" data-close aria-label="Tutup">${icon('x')}</button></div>
      <div class="sheet-body">${body}<p class="err" data-err role="alert" hidden></p></div>
      <div class="sheet-foot">${actions.map((a, i) => html`<button type="${a.submit ? 'submit' : 'button'}" class="btn ${a.kind || ''}" data-i="${i}">${a.label}</button>`)}</div>
    </form>`);
    document.body.append(d);
    const form = d.querySelector('form');
    const errEl = d.querySelector('[data-err]');
    let done = false;
    const finish = (v) => { if (done) return; done = true; d.close(); d.remove(); resolve(v); };
    d.addEventListener('cancel', (e) => { e.preventDefault(); finish(null); });
    d.querySelector('[data-close]').addEventListener('click', () => finish(null));
    const run = async (a, btn) => {
      if (!a.submit) return finish(a.value ?? null);
      const data = Object.fromEntries(new FormData(form).entries());
      errEl.hidden = true;
      if (onSubmit) {
        try { const r = await busy(btn, () => onSubmit(a.value, data, d)); finish(r === undefined ? { value: a.value, data } : r); }
        catch (e) { errEl.textContent = e.message || String(e); errEl.hidden = false; }
      } else finish({ value: a.value, data });
    };
    d.querySelectorAll('.sheet-foot button').forEach((b) => b.addEventListener('click', (e) => {
      const a = actions[Number(b.dataset.i)];
      if (a.submit) { e.preventDefault(); if (!form.reportValidity()) return; }
      run(a, b);
    }));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const i = actions.findIndex((a) => a.submit);
      if (i >= 0 && form.reportValidity()) run(actions[i], d.querySelector(`.sheet-foot [data-i="${i}"]`));
    });
    d.showModal();
    onOpen?.(d);
  });
}
export const confirmSheet = (title, text, okLabel = 'Ya', kind = 'primary') =>
  sheet({ title, body: html`<p style="margin:0;font-size:16px">${text}</p>`, actions: [{ label: 'Batal', value: null }, { label: okLabel, kind, value: true, submit: true }] })
    .then((r) => !!r);

// ---------------------------------------------------------------- devices and staff login
export function deviceKey() {
  try {
    let k = localStorage.getItem('tt.device');
    if (!k) { k = 'dev_' + newKey().slice(3); localStorage.setItem('tt.device', k); }
    return k;
  } catch { return undefined; }
}
export const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private mode */ } },
};

/** Username + PIN sign-in for staff screens. Resolves with the login response. */
export function staffLogin(root, { title, subtitle, allowed }) {
  return new Promise((resolve) => {
    let pin = '';
    root.innerHTML = String(html`<main class="login panel">
      <div class="brand" style="margin-bottom:16px"><span class="brand-mark">${icon('brand')}</span><span class="brand-name">TableTrack</span></div>
      <h1>${title}</h1><p class="sub" style="margin:0 0 16px">${subtitle}</p>
      <form class="col" style="gap:12px" data-login>
        <div class="field"><label for="u">Nama pengguna</label><input class="input" id="u" name="username" autocomplete="username" autocapitalize="none" required></div>
        <div class="field"><span class="label" id="pinlabel">PIN</span>
          <div class="pin-dots" aria-live="polite" aria-labelledby="pinlabel" data-dots></div>
          <input class="input mono" type="password" inputmode="numeric" maxlength="6" name="pin" aria-labelledby="pinlabel" autocomplete="current-password" data-pin style="text-align:center;letter-spacing:.3em">
        </div>
        <div class="pinpad">${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => html`<button type="button" data-n="${n}">${n}</button>`)}
          <button type="button" data-n="del" aria-label="Hapus">⌫</button><button type="button" data-n="0">0</button><button type="submit" aria-label="Masuk">${icon('check')}</button></div>
        <p class="err" role="alert" data-err hidden></p>
        <button class="btn primary lg block" type="submit">Masuk</button>
      </form></main>`);
    const form = root.querySelector('[data-login]');
    const pinInput = root.querySelector('[data-pin]');
    const dots = root.querySelector('[data-dots]');
    const err = root.querySelector('[data-err]');
    const paint = () => { dots.innerHTML = Array.from({ length: Math.max(4, pin.length) }, (_, i) => `<span class="${i < pin.length ? 'on' : ''}"></span>`).join(''); pinInput.value = pin; };
    pinInput.addEventListener('input', () => { pin = pinInput.value.replace(/\D/g, '').slice(0, 6); paint(); });
    root.querySelectorAll('.pinpad [data-n]').forEach((b) => b.addEventListener('click', () => {
      const n = b.dataset.n;
      pin = n === 'del' ? pin.slice(0, -1) : (pin + n).slice(0, 6);
      paint();
    }));
    paint();
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.hidden = true;
      const btn = form.querySelector('button.btn.primary');
      await busy(btn, async () => {
        try {
          const api = createApi({});
          const r = await api.post('/api/auth/login', { username: form.username.value.trim(), pin, device_key: deviceKey(), device_name: undefined });
          if (allowed && !allowed.includes(r.staff.role)) {
            await createApi({ getToken: () => r.token }).post('/api/auth/logout', {}).catch(() => {});
            throw new Error('Akun ini tidak punya akses ke layar ini.');
          }
          resolve(r);
        } catch (ex) {
          pin = ''; paint();
          err.textContent = ex.message; err.hidden = false;
        }
      });
    });
    root.querySelector('#u').focus();
  });
}

/**
 * Signed-in staff session for a screen. Shows the login form when needed and returns
 * { api, me, logout }. An expired or revoked session sends the user back to the login form.
 */
export async function startStaff(root, { key, title, subtitle, allowed }) {
  const tokenKey = 'tt.staff.' + key;
  let token = store.get(tokenKey);
  const api = createApi({ getToken: () => token, onAuthLost: () => { store.set(tokenKey, null); location.reload(); } });
  for (;;) {
    if (!token) {
      const r = await staffLogin(root, { title, subtitle, allowed });
      token = r.token;
      store.set(tokenKey, token);
    }
    try {
      const me = await api.get('/api/auth/me');
      if (me.type !== 'staff' || (allowed && !allowed.includes(me.role))) { store.set(tokenKey, null); token = null; continue; }
      const logout = async () => { await api.post('/api/auth/logout', {}).catch(() => {}); store.set(tokenKey, null); location.reload(); };
      return { api, me, logout };
    } catch (e) {
      if (e.network) {
        root.innerHTML = String(html`<main class="login panel"><h1>Tidak tersambung</h1><p class="sub">${ERROR_TEXT(e)}</p><button type="button" class="btn primary" data-reload>Coba lagi</button></main>`);
        root.querySelector('[data-reload]').addEventListener('click', () => location.reload());
        await new Promise(() => {});
      }
      store.set(tokenKey, null); token = null;
    }
  }
}

/** Heartbeat so managers can see which staff devices are connected. */
export function startHeartbeat(api, ms = 10000) {
  const beat = () => api.post('/api/devices/heartbeat', {}).catch(() => {});
  beat();
  return setInterval(beat, ms);
}

export const ERROR_TEXT = (e) => (e?.network ? 'Tidak tersambung ke server. Periksa Wi-Fi lalu coba lagi.' : e?.message || 'Terjadi kesalahan.');
