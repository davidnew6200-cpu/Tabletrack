// Outgoing action queue for staff devices on unreliable Wi-Fi.
// Every action gets its request id (Idempotency-Key) when it is created, and keeps it across retries
// and page reloads, so the server applies it at most once. Nothing is shown as done until the server
// confirms it: queued actions are displayed as "menunggu kirim".

export class ActionQueue {
  /**
   * @param storage  localStorage-like object
   * @param key      storage key (per staff member and device)
   * @param send     async (action) => { ok:true, body } | { ok:false, status, body }   (throws on network failure)
   */
  constructor(storage, key, send) {
    this.storage = storage;
    this.key = key;
    this.send = send;
    this.items = [];
    this.running = false;
    this.waiters = new Map();
    this.listeners = new Set();
    try {
      this.items = JSON.parse(storage?.getItem(key) || '[]').filter((a) => a && a.id && a.path);
      for (const a of this.items) if (a.status === 'SENDING') a.status = 'PENDING'; // interrupted by reload: resend with the same id
    } catch { this.items = []; }
  }

  static newId() {
    const r = globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID().replace(/-/g, '') : Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    return 'rq_' + r.slice(0, 32);
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  persist() {
    try { this.storage?.setItem(this.key, JSON.stringify(this.items)); } catch { /* keep in memory */ }
    for (const fn of this.listeners) fn(this.items);
  }

  get pending() { return this.items.filter((a) => a.status === 'PENDING' || a.status === 'SENDING'); }
  get failed() { return this.items.filter((a) => a.status === 'FAILED'); }

  /**
   * Queue an action and try to send it now. Resolves with { ok:true, body }, { ok:false, status, body }
   * (server refused it), or { queued:true } when the network is down (it stays queued and is retried).
   */
  submit({ path, body, label }) {
    const action = { id: ActionQueue.newId(), path, body, label, status: 'PENDING', created_at: Date.now(), attempts: 0 };
    this.items.push(action);
    this.persist();
    const p = new Promise((resolve) => this.waiters.set(action.id, resolve));
    this.flush();
    return p;
  }

  settle(id, result) {
    const w = this.waiters.get(id);
    if (w) { this.waiters.delete(id); w(result); }
  }

  /** Send queued actions oldest first. Stops at the first network failure so order is kept. */
  async flush() {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const a = this.items.find((x) => x.status === 'PENDING');
        if (!a) break;
        a.status = 'SENDING';
        a.attempts++;
        this.persist();
        let res;
        try { res = await this.send(a); } catch {
          a.status = 'PENDING';
          this.persist();
          for (const q of this.pending) this.settle(q.id, { queued: true });
          break;
        }
        if (res.ok) {
          this.items = this.items.filter((x) => x.id !== a.id);
          this.settle(a.id, { ok: true, body: res.body });
        } else {
          a.status = 'FAILED';
          a.error = { status: res.status, body: res.body };
          this.settle(a.id, { ok: false, status: res.status, body: res.body });
        }
        this.persist();
      }
    } finally { this.running = false; }
  }

  dismiss(id) { this.items = this.items.filter((a) => a.id !== id); this.persist(); }
}
