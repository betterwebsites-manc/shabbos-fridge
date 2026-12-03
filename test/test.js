// Run: node test/test.js
import { buildPeriods, validate } from '../src/calendar.js';
import { Scheduler, DEFAULTS } from '../src/scheduler.js';
import { ApiError } from '../src/homeconnect.js';

let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };

// ---- period merging
const c = (d) => ({ category: 'candles', date: d });
const hv = (d) => ({ category: 'havdalah', date: d });
const hol = (d, t) => ({ category: 'holiday', date: d, title: t, yomtov: true });
const items = [
  hv('2026-11-28T17:02:00+00:00'),
  c('2026-12-04T15:37:00+00:00'), hv('2026-12-05T16:58:00+00:00'),
  c('2027-06-09T21:15:00+01:00'), hol('2027-06-10', 'Shavuot I'), c('2027-06-10T22:50:00+01:00'), hol('2027-06-11', 'Shavuot II'), c('2027-06-11T21:16:00+01:00'), hv('2027-06-12T22:52:00+01:00'),
  c('2027-09-24T18:50:00+01:00'), c('2027-09-25T19:55:00+01:00'), hol('2027-09-26', 'Sukkot I'), c('2027-09-26T19:52:00+01:00'), hol('2027-09-27', 'Sukkot II'), hv('2027-09-27T19:50:00+01:00'),
  c('2027-12-24T15:40:00+00:00'),
];
const p = buildPeriods(items);
ok(p.length === 4, '4 periods (orphan havdalah ignored)');
ok(p[0].start === Date.parse('2026-12-04T15:37:00Z') && p[0].end === Date.parse('2026-12-05T16:58:00Z'), 'plain Shabbos');
ok(p[1].end === Date.parse('2027-06-12T21:52:00Z'), 'Yom Tov + Shabbos merged');
ok(p[1].label.includes('Shavuot I') && p[1].label.includes('Shabbos'), 'label ' + p[1].label);
ok(p[2].start === Date.parse('2027-09-24T17:50:00Z') && p[2].end === Date.parse('2027-09-27T18:50:00Z'), 'Shabbos + Yom Tov merged');
ok(p[3].complete === false && p[3].end === null, 'open period has no end');
ok(validate([], 410) !== null, 'validate rejects empty');

// ---- scheduler with fakes
class MemStore {
  constructor() { this.m = new Map(); this.logs = []; }
  async get(k, d = null) { return this.m.has(k) ? structuredClone(this.m.get(k)) : d; }
  async put(k, v) { this.m.set(k, structuredClone(v)); }
  async update(k, fn, d = {}) { const v = fn(await this.get(k, d)); await this.put(k, v); return v; }
  async log(level, msg) { this.logs.push(`[${level}] ${msg}`); }
  async pruneLog() {}
}
class FakeHC {
  constructor() { this.on = false; this.offline = false; this.calls = []; }
  async getSabbath() { this.calls.push('get'); if (this.offline) throw new ApiError('offline', 409, 'SDK.Error.HomeApplianceOffline'); return this.on; }
  async setAndVerify(_, on) { this.calls.push('set:' + (on ? 1 : 0)); if (this.offline) throw new ApiError('offline', 409, 'SDK.Error.HomeApplianceOffline'); this.on = on; return true; }
  async appliance() { return { connected: !this.offline }; }
  async findFridge() { return { haId: 'X' }; }
  async accessToken() { return 't'; }
}
// Stub out network for alerts and calendar
const sent = [];
globalThis.fetch = async (url, opts) => { sent.push(opts?.headers?.Title ?? url); return new Response('{}', { status: 200 }); };

function mk(periods, extra = {}) {
  const store = new MemStore();
  const hc = new FakeHC();
  const settings = { ...DEFAULTS, client_id: 'x', ntfy_topic: 't', geonameid: 1, ...extra };
  store.m.set('calendar', { periods, tzid: 'Europe/London', range_end: Date.parse('2099-01-01'), fetched_at: Date.parse('2099-01-01'), params: JSON.stringify([1, 18, 'tzeit', false]) });
  store.m.set('state', { haId: 'X', last_daily: '2099-01-01' });
  sent.length = 0;
  return { s: new Scheduler(store, hc, settings), hc, store };
}
const T = (s) => Date.parse(s);
const per = [{ id: '2026-12-04T15:37', start: T('2026-12-04T15:37:00Z'), end: T('2026-12-05T16:58:00Z'), label: 'Shabbos', complete: true }];

let { s, hc } = mk(per);
await s.tick(T('2026-12-04T14:00:00Z')); ok(!hc.on, 'nothing before window');
await s.tick(T('2026-12-04T15:07:00Z')); ok(hc.on, 'activated at 15:07');
let n = hc.calls.length; await s.tick(T('2026-12-04T15:08:00Z')); ok(!hc.calls.slice(n).includes('set:1'), 'idempotent');
await s.tick(T('2026-12-05T17:00:00Z')); ok(hc.on, 'still on before Havdalah+15');
await s.tick(T('2026-12-05T17:13:00Z')); ok(!hc.on, 'deactivated at 17:13');
ok(sent.length === 0, 'no alerts on success path');

({ s, hc } = mk(per)); hc.offline = true;
await s.tick(T('2026-12-04T15:07:00Z')); ok(sent.filter((x) => String(x).includes('URGENT')).length === 1, 'urgent alert when offline');
hc.offline = false; hc.calls = [];
await s.tick(T('2026-12-04T16:00:00Z')); ok(!hc.calls.includes('set:1') && !hc.on, 'no activation after candle lighting');

({ s, hc } = mk(per)); await s.tick(T('2026-12-04T15:07:00Z')); hc.calls = [];
await s.tick(T('2026-12-05T10:00:00Z')); ok(!hc.calls.some((x) => x.startsWith('set')), 'restart mid-Shabbos sends no commands');

({ s, hc } = mk(per)); hc.on = true; await s.tick(T('2026-12-04T15:10:00Z')); ok(!hc.calls.includes('set:1'), 'already on -> no command');

const open = [{ id: '2027-12-24T15:40', start: T('2027-12-24T15:40:00Z'), end: null, label: 'Shabbos', complete: false }];
({ s, hc } = mk(open)); await s.tick(T('2027-12-24T15:15:00Z')); ok(hc.on, 'open period activates');
await s.tick(T('2027-12-26T12:00:00Z')); ok(hc.on, 'open period never auto-deactivates');

const long = [{ id: '2027-06-09T21:15', start: T('2027-06-09T20:15:00Z'), end: T('2027-06-12T21:52:00Z'), label: 'Shavuot', complete: true }];
({ s } = mk(long, { max_sabbath_hours: 72 })); await s.tick(T('2027-06-07T12:00:00Z')); ok(sent.some((x) => String(x).includes('longer')), 'warns over fridge limit');
({ s } = mk(long)); await s.tick(T('2027-06-07T12:00:00Z')); ok(sent.length === 0, 'no warning at 90h');

({ s, hc } = mk(per, { enabled: false })); await s.tick(T('2026-12-04T15:10:00Z')); ok(!hc.on, 'disabled does nothing');

// weekly summary on Thursday 19:00 London
({ s } = mk(per)); await s.tick(T('2026-12-03T19:05:00Z')); ok(sent.some((x) => String(x).includes('this week')), 'weekly summary Thursday evening');

// fail-safe: off by default -> no command mid-period; on -> restores
({ s, hc } = mk(per)); await s.tick(T('2026-12-04T15:07:00Z')); hc.on = false; hc.calls = [];
await s.tick(T('2026-12-04T20:00:00Z')); ok(!hc.calls.includes('set:1') && !hc.on, 'fail-safe off: no restore mid-Shabbos');
({ s, hc } = mk(per, { auto_restore: true })); await s.tick(T('2026-12-04T15:07:00Z')); hc.on = false; hc.calls = [];
await s.tick(T('2026-12-04T20:00:00Z')); ok(hc.on && hc.calls.includes('set:1'), 'fail-safe on: restores Sabbath mode');
hc.calls = []; await s.tick(T('2026-12-04T20:02:00Z')); ok(!hc.calls.length, 'fail-safe waits 5 min between checks');
({ s, hc } = mk(per, { auto_restore: true })); hc.offline = true; await s.tick(T('2026-12-04T15:07:00Z')); hc.offline = false; hc.calls = [];
await s.tick(T('2026-12-04T20:00:00Z')); ok(!hc.calls.includes('set:1'), 'fail-safe never does a first activation after candle lighting');
({ s, hc } = mk(per, { auto_restore: true })); await s.tick(T('2026-12-04T15:07:00Z'));
await s.tick(T('2026-12-05T17:13:00Z')); ok(!hc.on, 'still deactivates normally after Havdalah');

console.log(fail ? `\n${fail} FAILED` : '\nALL PASSED');
process.exit(fail ? 1 : 0);
