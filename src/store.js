// Tiny key/value store on D1 (strongly consistent, generous free tier).

export class Store {
  constructor(db) {
    this.db = db;
    this.ready = null;
  }

  async init() {
    this.ready ??= this.db.batch([
      this.db.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)'),
      this.db.prepare('CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER NOT NULL, level TEXT NOT NULL, msg TEXT NOT NULL)'),
    ]);
    return this.ready;
  }

  async get(k, def = null) {
    await this.init();
    const row = await this.db.prepare('SELECT v FROM kv WHERE k = ?').bind(k).first();
    if (!row) return def;
    try { return JSON.parse(row.v); } catch { return def; }
  }

  async put(k, v) {
    await this.init();
    await this.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, JSON.stringify(v)).run();
  }

  async update(k, fn, def = {}) {
    const v = fn(await this.get(k, def));
    await this.put(k, v);
    return v;
  }

  /** Atomic lock with expiry. Returns true if acquired. */
  async lock(name, now, ttlMs) {
    await this.init();
    const r = await this.db.prepare(
      `INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v WHERE CAST(kv.v AS INTEGER) < ?`
    ).bind('lock:' + name, String(now + ttlMs), now).run();
    return (r.meta?.changes ?? 0) > 0;
  }

  async unlock(name) {
    await this.db.prepare('DELETE FROM kv WHERE k = ?').bind('lock:' + name).run();
  }

  async log(level, msg, now = Date.now()) {
    await this.init();
    await this.db.prepare('INSERT INTO log (t, level, msg) VALUES (?, ?, ?)').bind(now, level, String(msg).slice(0, 1000)).run();
    console.log(`[${level}] ${msg}`);
  }

  async recentLog(n = 15, problemsOnly = false) {
    await this.init();
    const q = problemsOnly
      ? "SELECT t, level, msg FROM log WHERE level IN ('error','warn') ORDER BY id DESC LIMIT ?"
      : 'SELECT t, level, msg FROM log ORDER BY id DESC LIMIT ?';
    return (await this.db.prepare(q).bind(n).all()).results ?? [];
  }

  async pruneLog(now) {
    await this.db.prepare('DELETE FROM log WHERE t < ?').bind(now - 60 * 86400000).run();
  }
}
