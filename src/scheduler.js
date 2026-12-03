// Decides each minute whether anything needs doing.
//
// Safety rules:
//  - Activation only between (candle lighting - offset) and candle lighting. After candle lighting
//    nothing is switched on automatically; an urgent alert is sent instead.
//  - Deactivation only after (final Havdalah + offset) of a period from a validated calendar.
//    A period with no known Havdalah is never switched off automatically.
//  - Every command is preceded by a status read and followed by a read-back.

import { refreshCalendar } from './calendar.js';
import { notify, notifyOnce } from './notify.js';
import { describe, AuthError, ApiError } from './homeconnect.js';

const MIN = 60000, HOUR = 3600000, DAY = 86400000;
const ACTIVATE_RETRY = 2 * MIN;
const DEACTIVATE_RETRY = 5 * MIN;
const DEACTIVATE_GIVE_UP = 12 * HOUR;
const PREFLIGHT_LEAD = 3 * HOUR;
const MONITOR_EVERY = HOUR;
const RESTORE_CHECK_EVERY = 5 * MIN;
const MAX_RESTORES_PER_PERIOD = 12;

export const DEFAULTS = {
  enabled: true,
  geonameid: 2643743, // London
  candle_minutes: 18,
  havdalah: 'tzeit',
  israel: false,
  activate_before_min: 30,
  deactivate_after_min: 15,
  max_sabbath_hours: 90,
  notify_success: false,
  auto_restore: false, // rabbinic-approval feature: re-enable Sabbath mode if it drops out mid-period
  ntfy_server: 'https://ntfy.sh',
  ntfy_topic: '',
  ntfy_token: '',
  brevo_api_key: '',
  email_to: '',
  email_from: '',
  client_id: '',
  client_secret: '',
};

export function localParts(ms, tz) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: parseInt(p.hour, 10), weekday: p.weekday };
}

export function fmt(ms, tz, withDate = true) {
  if (ms == null) return '—';
  const o = withDate ? { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, ...o }).format(new Date(ms));
}

export class Scheduler {
  constructor(store, hc, settings) {
    this.store = store;
    this.hc = hc;
    this.s = settings;
  }

  async schedule() {
    const cal = await this.store.get('calendar', {});
    this.tz = cal.tzid ?? 'UTC';
    const a = this.s.activate_before_min * MIN, d = this.s.deactivate_after_min * MIN;
    return (cal.periods ?? []).map((p) => ({ ...p, activate: p.start - a, deactivate: p.end == null ? null : p.end + d }));
  }

  async upcoming(now, n = 8) {
    return (await this.schedule()).filter((p) => p.deactivate == null || p.deactivate > now).slice(0, n);
  }

  async inAnyWindow(now) {
    return (await this.schedule()).find((p) => now >= p.activate && (p.deactivate == null || now < p.deactivate)) ?? null;
  }

  async haId() {
    const st = await this.store.get('state', {});
    if (st.haId) return st.haId;
    const f = await this.hc.findFridge();
    if (!f) throw new Error('No fridge found on this Home Connect account.');
    await this.store.update('state', (s) => ({ ...s, haId: f.haId, fridge: { brand: f.brand, enumber: f.enumber, name: f.name } }));
    return f.haId;
  }

  async setPeriod(id, data, now) {
    await this.store.update('state', (s) => {
      const periods = { ...(s.periods ?? {}) };
      periods[id] = { ...(periods[id] ?? {}), ...data };
      for (const k of Object.keys(periods)) if (Date.parse(k + 'Z') < now - 30 * DAY) delete periods[k];
      return { ...s, periods };
    });
  }

  async tick(now = Date.now()) {
    const st = await this.store.get('state', {});
    // Heartbeat, written at most every 5 minutes to keep database writes low.
    if ((st.last_cron ?? 0) < now - 5 * MIN) await this.store.update('state', (s) => ({ ...s, last_cron: now }));

    if (!this.s.client_id) return; // not set up yet
    const cal = await refreshCalendar(this.store, this.s, now);
    await this.checkCalendarHealth(now, cal);
    if (!this.s.enabled) return;
    await this.daily(now);
    await this.weekly(now);

    for (const p of await this.schedule()) {
      if (now < p.activate - 4 * DAY) break;
      if (p.deactivate != null && now > p.deactivate + DEACTIVATE_GIVE_UP) continue;
      await this.handlePeriod(p, now);
    }
  }

  label(p) {
    return `${p.label} (${fmt(p.start, this.tz).split(',')[0]})`;
  }

  async handlePeriod(p, now) {
    const ps = (await this.store.get('state', {})).periods?.[p.id] ?? {};
    const label = this.label(p);

    // 1. Warn if longer than the fridge's Sabbath-mode limit.
    if (now < p.activate && p.deactivate != null) {
      const hours = (p.deactivate - p.activate) / HOUR;
      if (hours > this.s.max_sabbath_hours) {
        await notifyOnce(this.store, this.s, `long:${p.id}`, 'Fridge: Sabbath mode period longer than the fridge limit',
          `${label} needs Sabbath mode for ${hours.toFixed(1)} hours (${fmt(p.activate, this.tz)} to ${fmt(p.deactivate, this.tz)}), but your fridge limit is set to ${this.s.max_sabbath_hours} hours. Increase the Sabbath mode duration on the fridge, or it may leave Sabbath mode on its own.`, false, now);
      }
    }

    // 2. Pre-flight check a few hours before.
    if (now >= p.activate - PREFLIGHT_LEAD && now < p.activate && !ps.preflight) {
      await this.preflight(p, label, now);
      await this.setPeriod(p.id, { preflight: now }, now);
    }

    // 3. Activation window.
    if (now >= p.activate && now < p.start) {
      if (!ps.activated && !ps.manual_override && now - (ps.last_attempt ?? 0) >= ACTIVATE_RETRY) await this.tryActivate(p, ps, label, now);
      return;
    }

    // 4. During the period: no commands.
    const inPeriod = now >= p.start && (p.deactivate == null || now < p.deactivate);
    if (inPeriod) {
      if (!ps.activated && !ps.manual_override) {
        await notifyOnce(this.store, this.s, `failed:${p.id}`, 'URGENT - Fridge Shabbos mode activation failed',
          `Sabbath mode could not be confirmed on your fridge for ${label}.\n${ps.last_error ?? 'No activation attempt could be made.'}\n\nPlease switch Sabbath mode on in the Home Connect app before Shabbos. Nothing will be switched on automatically after candle lighting.`, true, now);
        if (!ps.missed_logged) {
          await this.store.log('error', `Activation not confirmed for ${label} by candle lighting. No automatic action during the period.`, now);
          await this.setPeriod(p.id, { missed_logged: now }, now);
        }
      } else if (ps.activated && now - (ps.last_monitor ?? 0) >= (this.s.auto_restore ? RESTORE_CHECK_EVERY : MONITOR_EVERY)) {
        await this.monitor(p, label, now);
      }
      return;
    }

    // 5. Deactivation.
    if (p.deactivate != null && now >= p.deactivate && !ps.deactivated) {
      if (await this.inAnyWindow(now)) return;
      if (now - (ps.last_deact_attempt ?? 0) >= DEACTIVATE_RETRY) await this.tryDeactivate(p, ps, label, now);
    }
  }

  async tryActivate(p, ps, label, now) {
    const attempt = (ps.attempts ?? 0) + 1;
    await this.setPeriod(p.id, { last_attempt: now, attempts: attempt }, now);
    try {
      const haId = await this.haId();
      let how = 'already on', ok = true;
      if (!(await this.hc.getSabbath(haId))) {
        ok = await this.hc.setAndVerify(haId, true);
        how = 'switched on';
      }
      if (!ok) throw new Error('Command accepted but the fridge did not report Sabbath mode as on.');
      await this.setPeriod(p.id, { activated: now, last_error: null }, now);
      await this.store.update('state', (s) => ({ ...s, last_success: { t: now, what: `Activated for ${label}` } }));
      await this.store.log('info', `Sabbath mode verified ON for ${label} (${how}, attempt ${attempt}).`, now);
      const st = await this.store.get('state', {});
      if (st.sent?.[`retrying:${p.id}`]) await notify(this.store, this.s, 'Fridge Sabbath mode now confirmed ON', `After earlier failures, Sabbath mode is now confirmed on for ${label}.`, false, now);
      else if (this.s.notify_success) await notify(this.store, this.s, 'Fridge Sabbath mode on', `Sabbath mode is on for ${label}. Candle lighting ${fmt(p.start, this.tz, false)}.`, false, now);
    } catch (e) {
      const msg = describe(e);
      await this.setPeriod(p.id, { last_error: msg }, now);
      await this.store.log('error', `Activation attempt ${attempt} for ${label} failed: ${msg}`, now);
      const serious = e instanceof AuthError || (e instanceof ApiError && (e.offline || e.key === 'network'));
      if (attempt >= 2 || serious) {
        await notifyOnce(this.store, this.s, `retrying:${p.id}`, 'URGENT - Fridge Shabbos mode activation failed',
          `Sabbath mode could not be confirmed on your fridge.\n\nPeriod: ${label}\nCandle lighting: ${fmt(p.start, this.tz)}\nProblem: ${msg}\n\nIt will keep retrying every 2 minutes until candle lighting. Please switch Sabbath mode on in the Home Connect app before Shabbos.`, true, now);
      }
    }
  }

  async tryDeactivate(p, ps, label, now) {
    const attempt = (ps.deact_attempts ?? 0) + 1;
    await this.setPeriod(p.id, { last_deact_attempt: now, deact_attempts: attempt }, now);
    try {
      const haId = await this.haId();
      let how = 'already off', ok = true;
      if (await this.hc.getSabbath(haId)) {
        ok = await this.hc.setAndVerify(haId, false);
        how = 'switched off';
      }
      if (!ok) throw new Error('Command accepted but the fridge still reports Sabbath mode on.');
      await this.setPeriod(p.id, { deactivated: now }, now);
      await this.store.update('state', (s) => ({ ...s, last_success: { t: now, what: `Deactivated after ${label}` } }));
      await this.store.log('info', `Sabbath mode verified OFF after ${label} (${how}).`, now);
    } catch (e) {
      const msg = describe(e);
      await this.store.log('error', `Deactivation attempt ${attempt} after ${label} failed: ${msg}`, now);
      if (attempt === 6) await notifyOnce(this.store, this.s, `deact:${p.id}`, 'Fridge: could not switch off Sabbath mode', `Sabbath mode could not be switched off after ${label}.\nProblem: ${msg}\nIt will keep retrying for a few hours, or switch it off in the Home Connect app.`, false, now);
    }
  }

  async preflight(p, label, now) {
    try {
      const a = await this.hc.appliance(await this.haId());
      if (!a.connected) throw new ApiError('offline', 409, 'SDK.Error.HomeApplianceOffline');
      await this.store.log('info', `Pre-flight OK for ${label}: fridge online.`, now);
    } catch (e) {
      const msg = describe(e);
      await this.store.log('warn', `Pre-flight problem for ${label}: ${msg}`, now);
      await notifyOnce(this.store, this.s, `preflight:${p.id}`, 'Fridge Shabbos mode: problem before Shabbos',
        `Pre-flight check for ${label} found a problem:\n${msg}\n\nActivation is due at ${fmt(p.activate, this.tz)}. Fix the connection, or be ready to switch Sabbath mode on manually.`, true, now);
    }
  }

  async monitor(p, label, now) {
    await this.setPeriod(p.id, { last_monitor: now }, now);
    try {
      const haId = await this.haId();
      if (await this.hc.getSabbath(haId)) return;
      const ps = (await this.store.get('state', {})).periods?.[p.id] ?? {};
      // Fail-safe (opt-in): it was confirmed on earlier in this period, so switch it back on.
      if (this.s.auto_restore && !ps.manual_override && (ps.restores ?? 0) < MAX_RESTORES_PER_PERIOD) {
        await this.setPeriod(p.id, { restores: (ps.restores ?? 0) + 1 }, now);
        const ok = await this.hc.setAndVerify(haId, true);
        await this.store.log(ok ? 'warn' : 'error', `Fail-safe: Sabbath mode was found OFF during ${label} and ${ok ? 'has been switched back ON (verified)' : 'could NOT be switched back on'}.`, now);
        await notify(this.store, this.s, ok ? 'Fridge: Sabbath mode restored' : 'URGENT - Fridge: Sabbath mode is off and could not be restored',
          ok ? `During ${label} the fridge was found out of Sabbath mode (power cut or time limit?). The fail-safe switched it back on and the fridge confirmed it.`
            : `During ${label} the fridge was found out of Sabbath mode and the fail-safe could not switch it back on. It will keep trying every 5 minutes.`, !ok, now);
        return;
      }
      await this.store.log('warn', `Monitor: Sabbath mode reported OFF during ${label}. No automatic action.`, now);
      await notifyOnce(this.store, this.s, `monitor:${p.id}`, 'Fridge: Sabbath mode found off during Shabbos/Yom Tov',
        `During ${label} the fridge reported Sabbath mode as OFF. Nothing is switched on automatically during the period (the fail-safe setting is off). If it happened on its own, check the fridge's Sabbath mode time limit.`, false, now);
    } catch (e) {
      await this.store.log('warn', `Monitor read failed during ${label}: ${describe(e)}`, now);
    }
  }

  async daily(now) {
    const st = await this.store.get('state', {});
    const today = localParts(now, this.tz ?? (await this.store.get('calendar', {})).tzid ?? 'UTC').date;
    if (st.last_daily === today) return;
    await this.store.update('state', (s) => ({ ...s, last_daily: today }));
    await this.store.pruneLog(now);
    try {
      await this.hc.accessToken(true);
      await this.store.log('info', 'Daily check: Home Connect access refreshed OK.', now);
    } catch (e) {
      const msg = describe(e);
      await this.store.log('error', 'Daily check: ' + msg, now);
      await notifyOnce(this.store, this.s, 'auth:' + today, 'Fridge automation: Home Connect access problem', `${msg}\n\nOpen your dashboard and click "Connect Home Connect" before the next Shabbos.`, true, now);
    }
  }

  async weekly(now) {
    await this.schedule(); // sets tz
    const lp = localParts(now, this.tz);
    if (lp.weekday !== 'Thu' || lp.hour < 19) return;
    const key = 'weekly:' + lp.date;
    if ((await this.store.get('state', {})).sent?.[key]) return;
    const lines = [];
    for (const p of await this.upcoming(now, 3)) {
      if (p.activate > now + 8 * DAY) break;
      lines.push(`${p.label}\nON:  ${fmt(p.activate, this.tz)} (candles ${fmt(p.start, this.tz, false)})\nOFF: ${fmt(p.deactivate, this.tz)}`);
    }
    let health;
    try {
      health = (await this.hc.appliance(await this.haId())).connected ? 'Fridge online, Home Connect connected.' : 'WARNING: the fridge is OFFLINE right now.';
    } catch (e) {
      health = 'WARNING: ' + describe(e);
    }
    await notifyOnce(this.store, this.s, key, 'Fridge Shabbos mode - this week', `${lines.join('\n\n') || 'No periods in the next week.'}\n\n${health}`, false, now);
  }

  async checkCalendarHealth(now, result) {
    const cache = await this.store.get('calendar', {});
    if (!cache.periods?.length || (cache.range_end ?? 0) < now + 14 * DAY) {
      const today = new Date(now).toISOString().slice(0, 10);
      await notifyOnce(this.store, this.s, 'calendar:' + today, 'Fridge automation: calendar problem',
        `The Shabbos/Yom Tov calendar could not be loaded.\nLast error: ${result?.error ?? cache.last_error ?? 'unknown'}\nNothing will be switched off early, but upcoming activations may be missed.`, true, now);
    }
  }

  async manual(on, now = Date.now()) {
    const ok = await this.hc.setAndVerify(await this.haId(), on);
    const p = await this.inAnyWindow(now);
    if (p) await this.setPeriod(p.id, { manual_override: on ? null : now }, now);
    await this.store.log(ok ? 'info' : 'error', `Manual ${on ? 'activation' : 'deactivation'} ${ok ? 'verified' : 'NOT verified'}.`, now);
    return ok;
  }
}
