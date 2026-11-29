// Live updates. Every state change writes an outbox row inside its transaction; after COMMIT the hub
// pushes new rows to connected clients over Server-Sent Events. Events are small "something changed"
// notices with a sequence number: clients re-read the authoritative view from the API, so a missed
// event can never leave a screen permanently wrong.

export function emit(db, restaurantId, topic, { entityId = null, sessionId = null, tableId = null } = {}) {
  db.run('INSERT INTO outbox (restaurant_id, at, topic, entity_id, session_id, table_id) VALUES (?, ?, ?, ?, ?, ?)',
    restaurantId, Date.now(), topic, entityId, sessionId, tableId);
  db.onCommit(() => db.hub?.flush(db));
}

export class Hub {
  constructor() { this.clients = new Set(); this.lastSent = null; this.timer = null; }

  attach(db, req, res, actor) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const seq = db.get('SELECT coalesce(max(seq), 0) AS s FROM outbox').s;
    if (this.lastSent === null) this.lastSent = seq;
    const client = { res, actor };
    this.clients.add(client);
    res.write(`event: hello\ndata: ${JSON.stringify({ seq, server_now: Date.now() })}\n\n`);
    req.on('close', () => this.clients.delete(client));
    if (!this.timer) {
      this.timer = setInterval(() => {
        for (const c of this.clients) c.res.write(`: ping ${Date.now()}\n\n`);
      }, 15000);
      this.timer.unref?.();
    }
  }

  visible(actor, row) {
    if (actor.restaurant_id !== row.restaurant_id) return false;
    if (actor.type === 'guest') return row.session_id === actor.session_id || row.topic === 'menu' || row.topic === 'settings';
    return true;
  }

  flush(db) {
    if (this.lastSent === null) { this.lastSent = db.get('SELECT coalesce(max(seq), 0) AS s FROM outbox').s; return; }
    const rows = db.all('SELECT * FROM outbox WHERE seq > ? ORDER BY seq', this.lastSent);
    for (const row of rows) {
      const data = JSON.stringify({ seq: row.seq, topic: row.topic, entity_id: row.entity_id, session_id: row.session_id, table_id: row.table_id, at: row.at });
      for (const c of this.clients) if (this.visible(c.actor, row)) c.res.write(`id: ${row.seq}\nevent: change\ndata: ${data}\n\n`);
      this.lastSent = row.seq;
    }
  }

  closeAll() { for (const c of this.clients) c.res.end(); this.clients.clear(); clearInterval(this.timer); this.timer = null; this.lastSent = null; }
}
