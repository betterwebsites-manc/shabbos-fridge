// Hebcal -> merged Sabbath-mode periods.

export function hebcalUrl(s, start, end) {
  const p = new URLSearchParams({
    v: '1', cfg: 'json', maj: 'on', c: 'on', geo: 'geoname', geonameid: String(s.geonameid),
    b: String(s.candle_minutes), i: s.israel ? 'on' : 'off',
    start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10),
  });
  if (s.havdalah === 'tzeit') p.set('M', 'on');
  else p.set('m', String(parseInt(s.havdalah, 10)));
  return 'https://www.hebcal.com/hebcal?' + p;
}

/** Pure: Hebcal items -> periods. Candles while a period is open (2nd day Yom Tov, Shabbos after Yom Tov) extend it; Havdalah closes it. */
export function buildPeriods(items) {
  const events = [];
  const holidays = {};
  for (const it of items) {
    if ((it.category === 'candles' || it.category === 'havdalah') && typeof it.date === 'string' && it.date.length > 10) {
      const t = Date.parse(it.date);
      if (!Number.isNaN(t)) events.push({ type: it.category, t, local: it.date });
    } else if (it.category === 'holiday' && it.yomtov) {
      (holidays[it.date.slice(0, 10)] ??= []).push(it.title);
    }
  }
  events.sort((a, b) => a.t - b.t);

  const periods = [];
  let open = null;
  for (const e of events) {
    if (e.type === 'candles') {
      if (!open) open = { start: e.t, startLocal: e.local };
    } else if (open) {
      open.end = e.t;
      open.endLocal = e.local;
      periods.push(open);
      open = null;
    }
  }
  if (open) periods.push({ ...open, end: null, endLocal: null });

  return periods.map((p) => {
    const labels = new Set();
    // Walk local calendar dates from start to end (dates from Hebcal are local).
    const d0 = new Date(p.startLocal.slice(0, 10) + 'T12:00:00Z');
    const d1 = new Date((p.endLocal ?? p.startLocal).slice(0, 10) + 'T12:00:00Z');
    for (let d = d0; d <= d1; d = new Date(d.getTime() + 86400000)) {
      for (const h of holidays[d.toISOString().slice(0, 10)] ?? []) labels.add(h);
      if (d.getUTCDay() === 6) labels.add('Shabbos');
    }
    return {
      id: p.startLocal.slice(0, 16),
      start: p.start,
      end: p.end,
      label: [...labels].join(' + ') || 'Shabbos/Yom Tov',
      complete: p.end !== null,
    };
  });
}

export function validate(periods, days) {
  const complete = periods.filter((p) => p.complete);
  const min = Math.floor((days / 7) * 0.9);
  if (complete.length < min) return `Too few periods (${complete.length}, expected at least ${min})`;
  for (const p of complete) {
    const h = (p.end - p.start) / 3600000;
    if (h < 20 || h > 100) return `Implausible period length ${h.toFixed(1)}h`;
  }
  return null;
}

const paramsKey = (s) => JSON.stringify([s.geonameid, s.candle_minutes, s.havdalah, !!s.israel]);

/** Refresh the cached calendar when stale. Never replaces a good cache with bad data. */
export async function refreshCalendar(store, settings, now, force = false) {
  const cache = await store.get('calendar', {});
  const stale = !cache.periods?.length
    || (cache.fetched_at ?? 0) < now - 7 * 86400000
    || (cache.range_end ?? 0) < now + 90 * 86400000
    || cache.params !== paramsKey(settings);
  if (!force && !stale) return { ok: true, refreshed: false };
  if (!force && (cache.last_attempt ?? 0) > now - 3600000 && cache.periods?.length && cache.params === paramsKey(settings)) return { ok: true, refreshed: false };

  const start = new Date(now - 10 * 86400000);
  const end = new Date(now + 400 * 86400000);
  let err = null;
  let j = null;
  try {
    const r = await fetch(hebcalUrl(settings, start, end), { headers: { Accept: 'application/json' } });
    j = await r.json();
    if (!r.ok || !Array.isArray(j.items)) err = `Hebcal request failed (HTTP ${r.status})`;
  } catch (e) {
    err = 'Hebcal request failed: ' + e.message;
  }
  let periods;
  if (!err) {
    periods = buildPeriods(j.items);
    err = validate(periods, 410);
  }
  if (err) {
    await store.put('calendar', { ...cache, last_attempt: now, last_error: err });
    await store.log('warn', `Calendar refresh failed: ${err}. Keeping previous schedule.`, now);
    return { ok: false, error: err };
  }
  await store.put('calendar', {
    fetched_at: now,
    last_attempt: now,
    range_end: end.getTime(),
    params: paramsKey(settings),
    location: j.location?.title ?? null,
    tzid: j.location?.tzid ?? 'UTC',
    periods,
  });
  await store.log('info', `Calendar refreshed: ${periods.length} periods for ${j.location?.title ?? 'location'}.`, now);
  return { ok: true, refreshed: true };
}
