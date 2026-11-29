// SQLite access (node:sqlite, no external dependencies), migrations and transactions.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  if (path !== ':memory:') raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  return new Db(raw);
}

export class Db {
  constructor(raw) {
    this.raw = raw;
    this.cache = new Map();
    this.depth = 0;
    this.afterCommit = [];
  }

  stmt(sql) {
    let s = this.cache.get(sql);
    if (!s) { s = this.raw.prepare(sql); this.cache.set(sql, s); }
    return s;
  }
  /** node:sqlite accepts only null, numbers, strings and buffers: normalise booleans and undefined. */
  static p(params) { return params.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v)); }
  get(sql, ...params) { return this.stmt(sql).get(...Db.p(params)); }
  all(sql, ...params) { return this.stmt(sql).all(...Db.p(params)); }
  run(sql, ...params) { return this.stmt(sql).run(...Db.p(params)); }
  exec(sql) { this.raw.exec(sql); }

  /** Run fn in a transaction. Nested calls use savepoints. Callbacks queued with onCommit run after the outer COMMIT. */
  tx(fn) {
    if (this.depth > 0) {
      const sp = 'sp' + this.depth;
      this.raw.exec('SAVEPOINT ' + sp);
      this.depth++;
      try { const r = fn(); this.depth--; this.raw.exec('RELEASE ' + sp); return r; }
      catch (e) { this.depth--; this.raw.exec('ROLLBACK TO ' + sp + '; RELEASE ' + sp); throw e; }
    }
    this.raw.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    try {
      const r = fn();
      this.raw.exec('COMMIT');
      this.depth = 0;
      const cbs = this.afterCommit; this.afterCommit = [];
      for (const cb of cbs) { try { cb(); } catch (err) { console.error('after-commit callback failed', err); } }
      return r;
    } catch (e) {
      this.depth = 0;
      this.afterCommit = [];
      try { this.raw.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    }
  }
  onCommit(cb) { if (this.depth === 0) cb(); else this.afterCommit.push(cb); }

  migrate() {
    this.raw.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
    const done = new Set(this.all('SELECT version FROM schema_migrations').map((r) => r.version));
    const dir = join(here, 'migrations');
    const applied = [];
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
      if (done.has(f)) continue;
      const sql = readFileSync(join(dir, f), 'utf8');
      this.tx(() => {
        this.raw.exec(sql);
        this.run('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)', f, Date.now());
      });
      applied.push(f);
    }
    return applied;
  }

  close() { this.raw.close(); }
}
