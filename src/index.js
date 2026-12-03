// Shabbos Fridge – Cloudflare Worker.
// Switches Sabbath mode on a Home Connect fridge before candle lighting and off after Havdalah.

import { Store } from './store.js';
import { HomeConnect, describe } from './homeconnect.js';
import { Scheduler, DEFAULTS, fmt } from './scheduler.js';
import { refreshCalendar } from './calendar.js';
import { notify } from './notify.js';

const CITIES = [
  ['London, UK', 2643743], ['Manchester, UK', 2643123], ['Gateshead, UK', 2648773], ['Leeds, UK', 2644688],
  ['New York, USA', 5128581], ['Lakewood NJ, USA', 5100280], ['Los Angeles, USA', 5368361], ['Chicago, USA', 4887398], ['Miami, USA', 4164138],
  ['Toronto, Canada', 6167865], ['Montreal, Canada', 6077243], ['Jerusalem, Israel', 281184], ['Antwerp, Belgium', 2803138],
  ['Paris, France', 2988507], ['Melbourne, Australia', 2158177], ['Johannesburg, South Africa', 993800],
];

async function load(env, origin) {
  const store = new Store(env.DB);
  const settings = { ...DEFAULTS, ...(await store.get('settings', {})) };
  const hc = new HomeConnect(store, settings, origin + '/callback');
  return { store, settings, hc, sched: new Scheduler(store, hc, settings) };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      const { store, sched } = await load(env, '');
      const now = Date.now();
      if (!(await store.lock('cron', now, 4 * 60000))) return;
      try {
        await sched.tick(now);
      } catch (e) {
        await store.log('error', 'Scheduler error: ' + (e?.stack ?? e));
      } finally {
        await store.unlock('cron');
      }
    })());
  },

  async fetch(req, env) {
    try {
      return await handle(req, env);
    } catch (e) {
      return page('Error', `<p class="flash error">Something went wrong: ${h(describe(e))}</p><p><a href="/">Back</a></p>`);
    }
  },
};

// ---------------------------------------------------------------- auth helpers

async function hmac(env, store, data) {
  let salt = await store.get('salt');
  if (!salt) {
    salt = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
    await store.put('salt', salt);
  }
  const auth = env.ADMIN_PASSWORD ? null : await store.get('auth');
  const material = env.ADMIN_PASSWORD ?? auth?.hash ?? '';
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(material + ':' + salt), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/[+/=]/g, (c) => ({ '+': '-', '/': '_', '=': '' })[c]);
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function pbkdf2(password, saltHex) {
  const salt = new Uint8Array(saltHex.match(/../g).map((x) => parseInt(x, 16)));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, key, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const randHex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');

async function checkPassword(env, store, password) {
  if (env.ADMIN_PASSWORD) return safeEqual(password, env.ADMIN_PASSWORD);
  const auth = await store.get('auth');
  return !!auth && safeEqual(await pbkdf2(password, auth.salt), auth.hash);
}

function cookies(req) {
  return Object.fromEntries((req.headers.get('Cookie') ?? '').split(';').map((c) => c.trim().split('=')).filter((x) => x[0]).map(([k, ...v]) => [k, v.join('=')]));
}

async function session(req, env, store) {
  const c = cookies(req).sf_session;
  if (!c) return null;
  const [exp, sig] = c.split('.');
  if (!exp || Number(exp) < Date.now()) return null;
  return safeEqual(sig, await hmac(env, store, 'session:' + exp)) ? exp : null;
}

const csrfFor = (env, store, exp) => hmac(env, store, 'csrf:' + exp);

function redirect(to, extraHeaders = {}) {
  return new Response(null, { status: 303, headers: { Location: to, ...extraHeaders } });
}

function flashCookie(type, msg) {
  return `sf_flash=${encodeURIComponent(JSON.stringify([type, msg]))}; Path=/; Max-Age=60; Secure; HttpOnly; SameSite=Lax`;
}

// ---------------------------------------------------------------- routing

async function handle(req, env) {
  const url = new URL(req.url);
  const origin = url.origin;
  if (!env.DB) return page('Setup needed', '<p>The D1 database binding <code>DB</code> is missing. Redeploy using the Deploy to Cloudflare button.</p>');
  const ctx = await load(env, origin);
  const { store } = ctx;

  // First run: no password yet -> create one (like a WordPress install).
  if (!env.ADMIN_PASSWORD && !(await store.get('auth'))) {
    if (url.pathname === '/setup' && req.method === 'POST') {
      const f = await req.formData();
      const pw = String(f.get('password') ?? '');
      if (pw.length < 8) return setupPage('Use at least 8 characters.');
      if (pw !== String(f.get('confirm') ?? '')) return setupPage("The two passwords don't match.");
      if (await store.get('auth')) return redirect('/');
      const salt = randHex(16);
      await store.put('auth', { salt, hash: await pbkdf2(pw, salt), created: Date.now() });
      await store.log('info', 'Dashboard password created.');
      return redirect('/', { 'Set-Cookie': flashCookie('ok', 'Password created – now log in.') });
    }
    return setupPage();
  }

  if (url.pathname === '/login' && req.method === 'POST') {
    const f = await req.formData();
    const st = await store.get('state', {});
    const fails = (st.login_fails ?? []).filter((t) => t > Date.now() - 15 * 60000);
    if (fails.length >= 5) return loginPage('Too many attempts. Try again in 15 minutes.');
    if (await checkPassword(env, store, String(f.get('password') ?? ''))) {
      const exp = String(Date.now() + 12 * 3600000);
      const sig = await hmac(env, store, 'session:' + exp);
      return redirect('/', { 'Set-Cookie': `sf_session=${exp}.${sig}; Path=/; Max-Age=43200; Secure; HttpOnly; SameSite=Lax` });
    }
    await store.update('state', (s) => ({ ...s, login_fails: [...fails, Date.now()] }));
    return loginPage('Wrong password.');
  }

  const exp = await session(req, env, store);
  if (!exp) return url.pathname === '/callback' ? redirect('/') : loginPage();
  const csrf = await csrfFor(env, store, exp);

  if (req.method === 'POST') {
    const f = await req.formData();
    if (!safeEqual(String(f.get('csrf') ?? ''), csrf)) return new Response('Invalid request', { status: 400 });
    return post(url.pathname, f, ctx, origin);
  }

  if (url.pathname === '/callback') return callback(url, req, ctx);
  if (url.pathname === '/') return dashboard(req, ctx, csrf, origin);
  return new Response('Not found', { status: 404 });
}

async function post(path, f, { store, settings, hc, sched }, origin) {
  const now = Date.now();
  try {
    switch (path) {
      case '/logout':
        return redirect('/', { 'Set-Cookie': 'sf_session=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax' });
      case '/settings': {
        const n = (k, def, lo, hi) => Math.max(lo, Math.min(hi, parseInt(f.get(k) ?? def, 10) || def));
        const geo = f.get('city') === 'other' ? n('geonameid_custom', settings.geonameid, 1, 99999999) : n('city', settings.geonameid, 1, 99999999);
        const hav = f.get('havdalah') === 'tzeit' ? 'tzeit' : String(n('havdalah_min', 50, 20, 120));
        const next = {
          ...settings,
          enabled: f.get('enabled') === '1',
          geonameid: geo,
          candle_minutes: n('candle_minutes', 18, 0, 90),
          havdalah: hav,
          israel: f.get('israel') === '1',
          activate_before_min: n('activate_before_min', 30, 5, 240),
          deactivate_after_min: n('deactivate_after_min', 15, 0, 240),
          max_sabbath_hours: n('max_sabbath_hours', 90, 24, 200),
          notify_success: f.get('notify_success') === '1',
          auto_restore: f.get('auto_restore') === '1',
          ntfy_topic: String(f.get('ntfy_topic') ?? '').trim().replace(/[^A-Za-z0-9_-]/g, ''),
          email_to: String(f.get('email_to') ?? '').trim(),
          email_from: String(f.get('email_from') ?? '').trim(),
        };
        const tok = String(f.get('ntfy_token') ?? '').trim();
        if (tok && /^tk_[A-Za-z0-9]+$/.test(tok)) next.ntfy_token = tok;
        if (f.get('ntfy_token_clear') === '1') next.ntfy_token = '';
        const key = String(f.get('brevo_api_key') ?? '').trim();
        if (key && !key.startsWith('••')) next.brevo_api_key = key;
        if (f.get('brevo_clear') === '1') next.brevo_api_key = '';
        await store.put('settings', next);
        if (next.ntfy_topic !== settings.ntfy_topic || next.email_to !== settings.email_to || next.ntfy_token !== settings.ntfy_token) await store.update('state', (st) => ({ ...st, alert_confirmed: null }));
        await store.log('info', 'Settings saved.', now);
        await refreshCalendar(store, next, now);
        return redirect('/', { 'Set-Cookie': flashCookie('ok', 'Settings saved.') });
      }
      case '/credentials': {
        const id = String(f.get('client_id') ?? '').trim();
        const secret = String(f.get('client_secret') ?? '').trim();
        if (!/^[A-F0-9]{64}$/i.test(id) || !/^[A-F0-9]{64}$/i.test(secret)) return redirect('/', { 'Set-Cookie': flashCookie('error', 'Client ID and Client Secret should each be 64 letters/numbers – copy them again from the Home Connect developer site.') });
        await store.put('settings', { ...settings, client_id: id.toUpperCase(), client_secret: secret.toUpperCase() });
        await store.update('state', (s) => ({ ...s, haId: null }));
        return redirect('/', { 'Set-Cookie': flashCookie('ok', 'Saved. Now click "Connect Home Connect".') });
      }
      case '/connect': {
        if (!settings.client_id) return redirect('/', { 'Set-Cookie': flashCookie('error', 'Enter your Client ID and Secret first.') });
        const state = crypto.randomUUID();
        return redirect(hc.authorizeUrl(state), { 'Set-Cookie': `sf_oauth=${state}; Path=/callback; Max-Age=900; Secure; HttpOnly; SameSite=Lax` });
      }
      case '/action': {
        const a = f.get('action');
        let msg;
        if (a === 'activate' || a === 'deactivate') {
          const ok = await sched.manual(a === 'activate', now);
          msg = ok ? ['ok', `Sabbath mode ${a === 'activate' ? 'ON' : 'OFF'} – confirmed by the fridge.`] : ['error', 'Command sent but the fridge did not confirm. Check it.'];
        } else if (a === 'test') {
          const id = await sched.haId();
          const ap = await hc.appliance(id);
          const on = ap.connected ? await hc.getSabbath(id) : null;
          msg = ['ok', `Connection OK: ${ap.brand ?? ''} ${ap.enumber ?? ''} is ${ap.connected ? 'online' : 'OFFLINE'}${on === null ? '' : `, Sabbath mode ${on ? 'ON' : 'OFF'}`}.`];
        } else if (a === 'test_alert') {
          const ok = await notify(store, settings, 'Shabbos Fridge test alert', 'If you can read this, alerts will reach you.', false, now);
          const err = (await store.get('state', {})).alert_last?.error;
          msg = ok ? ['ok', 'Test alert sent. Check your phone / inbox.'] : ['error', 'The test alert could NOT be sent: ' + (err ?? 'set up phone alerts first.')];
        } else if (a === 'start_alerts') {
          if (!settings.ntfy_topic) await store.put('settings', { ...settings, ntfy_topic: 'shabbos-fridge-' + randHex(5) });
          msg = ['ok', 'Your alert channel is ready – follow the steps in the Phone alerts box.'];
        } else if (a === 'confirm_alert') {
          const last = (await store.get('state', {})).alert_last;
          if (!last?.ok) return redirect('/', { 'Set-Cookie': flashCookie('error', 'The last test alert failed to send, so it can’t have reached you. See the message in the Phone alerts box.') });
          await store.update('state', (st) => ({ ...st, alert_confirmed: now }));
          await store.log('info', 'Alerts confirmed as received.', now);
          msg = ['ok', 'Great – alerts are confirmed working.'];
        } else if (a === 'refresh') {
          const r = await refreshCalendar(store, settings, now, true);
          msg = r.ok ? ['ok', 'Calendar refreshed.'] : ['error', 'Calendar refresh failed: ' + r.error];
        }
        return redirect('/', { 'Set-Cookie': flashCookie(...(msg ?? ['error', 'Unknown action'])) });
      }
    }
  } catch (e) {
    await store.log('error', `Dashboard action failed: ${describe(e)}`, now);
    return redirect('/', { 'Set-Cookie': flashCookie('error', 'Failed: ' + describe(e)) });
  }
  return new Response('Not found', { status: 404 });
}

async function callback(url, req, { store, hc }) {
  const expected = cookies(req).sf_oauth;
  const clear = 'sf_oauth=; Path=/callback; Max-Age=0; Secure; HttpOnly; SameSite=Lax';
  let flash;
  if (!expected || !safeEqual(expected, url.searchParams.get('state') ?? '')) flash = ['error', 'Connection failed (security check). Please try again.'];
  else if (url.searchParams.get('error')) flash = ['error', 'Home Connect said: ' + (url.searchParams.get('error_description') ?? url.searchParams.get('error'))];
  else {
    try {
      await hc.exchangeCode(url.searchParams.get('code'));
      await store.update('state', (s) => ({ ...s, haId: null }));
      const f = await hc.findFridge();
      await store.log('info', 'Connected to Home Connect.');
      flash = f ? ['ok', `Connected! Found your ${f.brand ?? ''} fridge (${f.enumber ?? f.type}).`] : ['error', 'Connected, but no fridge was found on this Home Connect account.'];
    } catch (e) {
      flash = ['error', 'Connection failed: ' + describe(e)];
    }
  }
  const headers = new Headers({ Location: '/' });
  headers.append('Set-Cookie', clear);
  headers.append('Set-Cookie', flashCookie(...flash));
  return new Response(null, { status: 303, headers });
}

// ---------------------------------------------------------------- pages

const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const CSS = `body{font-family:system-ui,sans-serif;max-width:860px;margin:20px auto;padding:0 16px;color:#222;line-height:1.45}
h1{font-size:22px}h2{font-size:17px;margin-top:28px;border-bottom:1px solid #ddd;padding-bottom:4px}
table{border-collapse:collapse;width:100%}td,th{padding:6px 8px;border-bottom:1px solid #eee;text-align:left;vertical-align:top;font-size:14px}
th{font-weight:600;color:#555}.k th{width:42%}.b{padding:2px 8px;border-radius:10px;background:#eee;font-size:13px;white-space:nowrap}.ok{background:#d6f5dd;color:#0a6b25}.bad{background:#fde0e0;color:#a10e0e}
.flash{padding:10px 12px;border-radius:6px;margin:12px 0}.flash.ok{background:#d6f5dd}.flash.error{background:#fde0e0}
form.inline{display:inline}button{font-size:14px;padding:8px 12px;margin:4px 4px 4px 0;cursor:pointer}
input[type=text],input[type=password],input[type=email],select{padding:6px;font-size:14px;max-width:100%}input[type=number]{width:80px;padding:4px}
.log{font-family:ui-monospace,monospace;font-size:12px;white-space:pre-wrap;background:#f7f7f7;padding:8px;border-radius:6px;max-height:260px;overflow:auto}
.muted{color:#777;font-size:13px}.box{background:#f4f8ff;border:1px solid #cfe0ff;border-radius:8px;padding:12px 16px;margin:16px 0}.box ol{padding-left:20px}code{background:#eee;padding:1px 4px;border-radius:4px;word-break:break-all}.now{background:#fff6d6}`;

function page(title, body, extraHeaders = {}) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${h(title)}</title><style>${CSS}</style></head><body>${body}</body></html>`, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", ...extraHeaders },
  });
}

function setupPage(err = '') {
  return page('Shabbos Fridge – welcome', `<h1>Welcome to Shabbos Fridge</h1>
<p>First, create a password for this dashboard. Write it down – you'll need it to log in.</p>${err ? `<p class="flash error">${h(err)}</p>` : ''}
<form method="post" action="/setup" style="max-width:320px"><input type="password" name="password" placeholder="New password (8+ characters)" autofocus required minlength="8" style="width:100%;box-sizing:border-box"><input type="password" name="confirm" placeholder="Same password again" required style="width:100%;box-sizing:border-box;margin-top:8px"><button style="width:100%;margin-top:8px">Create password</button></form>`);
}

function loginPage(err = '') {
  return page('Shabbos Fridge', `<h1>Shabbos Fridge</h1>${err ? `<p class="flash error">${h(err)}</p>` : ''}
<form method="post" action="/login" style="max-width:320px"><input type="password" name="password" placeholder="Password" autofocus required style="width:100%;box-sizing:border-box"><button style="width:100%;margin-top:8px">Log in</button></form>
<p class="muted">Use the password you created when you first opened this page.</p>`);
}

async function dashboard(req, { store, settings, hc, sched }, csrf, origin) {
  const now = Date.now();
  let flash = null;
  try { flash = JSON.parse(decodeURIComponent(cookies(req).sf_flash ?? '')); } catch {}
  const st = await store.get('state', {});
  const cal = await store.get('calendar', {});
  const tz = cal.tzid ?? 'UTC';
  const tok = await hc.tokenInfo();
  const ready = !!settings.client_id && tok.authorised && !tok.revoked;

  let live = {};
  if (ready) {
    try {
      const id = await sched.haId();
      const a = await hc.appliance(id);
      live = { online: !!a.connected, name: `${a.brand ?? ''} ${a.enumber ?? ''}`.trim(), sabbath: a.connected ? await hc.getSabbath(id) : null };
    } catch (e) {
      live = { error: describe(e) };
    }
  }
  const upcoming = await sched.upcoming(now, 8);
  const current = await sched.inAnyWindow(now);
  const nextAct = upcoming.find((p) => p.activate > now);
  const nextDeact = upcoming.find((p) => p.deactivate && p.deactivate > now);
  const errors = await store.recentLog(8, true);
  const recent = await store.recentLog(15);
  const badge = (v, y = 'Yes', n = 'No') => (v == null ? '<span class="b">Unknown</span>' : v ? `<span class="b ok">${y}</span>` : `<span class="b bad">${n}</span>`);
  const field = (name) => `<input type="hidden" name="csrf" value="${h(csrf)}">` + (name ? `<input type="hidden" name="action" value="${name}">` : '');
  const cronAgo = st.last_cron ? Math.round((now - st.last_cron) / 60000) : null;
  const logLine = (l) => `${fmt(l.t, tz)} [${l.level.toUpperCase()}] ${l.msg}`;
  const redirectUri = origin + '/callback';
  const alertsSet = !!settings.ntfy_topic || !!(settings.brevo_api_key && settings.email_to);
  const lastAlertFailed = st.alert_last && !st.alert_last.ok;
  const alertsOk = alertsSet && !!st.alert_confirmed && !lastAlertFailed;
  const topic = settings.ntfy_topic;
  const alertBox = alertsOk ? '' : `<div class="box"><h2 style="margin-top:0;border:0">📱 Phone alerts – set up now</h2>
<p>If anything goes wrong before Shabbos (for example the fridge is offline), you get an alert on your phone in time to switch Sabbath mode on yourself. <b>You only get alerts if you install the free ntfy app and subscribe</b> – there's no account or phone number.</p>
${lastAlertFailed ? `<p class="flash error">Last alert failed: ${h(st.alert_last.error)}</p>` : ''}${topic ? `<ol>
<li><b>Install the ntfy app</b>: <a href="https://apps.apple.com/app/ntfy/id1625396347" target="_blank" rel="noopener">iPhone</a> · <a href="https://play.google.com/store/apps/details?id=io.heckel.ntfy" target="_blank" rel="noopener">Android</a></li>
<li><b>Open it, tap +</b> and type this topic name exactly (leave the server as ntfy.sh), then tap <b>Subscribe</b>:<br><code style="font-size:16px">${h(topic)}</code><br><span class="muted">On your phone you can instead tap <a href="ntfy://ntfy.sh/${h(topic)}">this link</a> after installing the app.</span></li>
<li><b>Allow notifications</b> when your phone asks.</li>
<li><b>Create a free ntfy account and access token</b> – needed because ntfy limits messages from Cloudflare's shared servers. Sign up at <a href="https://ntfy.sh/signup" target="_blank" rel="noopener">ntfy.sh/signup</a>, then open <a href="https://ntfy.sh/account" target="_blank" rel="noopener">Account</a> → <b>Access tokens</b> → <b>Create access token</b>. Copy the token (it starts with <code>tk_</code>), paste it into <b>ntfy access token</b> in Settings below and save. ${settings.ntfy_token ? '✅' : ''}</li>
<li><b>Test it:</b> <form class="inline" method="post" action="/action">${field('test_alert')}<button>Send test alert</button></form></li>
<li><b>Did it arrive?</b> <form class="inline" method="post" action="/action">${field('confirm_alert')}<button>Yes, I got the alert</button></form></li>
</ol><p class="muted"><b>No alert?</b> Open the topic in the ntfy app. If it's empty, the name doesn't match – remove it and add it again, copying the name above (all lowercase). If messages are listed but your phone didn't buzz, allow notifications for ntfy in your phone's settings (Android: also set Battery to Unrestricted).</p><p class="muted">Want alerts on another phone too (e.g. your spouse's)? Subscribe to the same topic there. Keep the topic private – anyone who knows it can read your alerts.</p>`
    : `<form method="post" action="/action">${field('start_alerts')}<button>Set up phone alerts</button></form>`}</div>`;

  // ---- setup guide
  let setup = '';
  if (!ready) {
    setup = `<div class="box"><h2 style="margin-top:0;border:0">Setup</h2><ol>
<li><b>Location</b> – choose your city in Settings below and save. ${settings.geonameid !== DEFAULTS.geonameid || cal.fetched_at ? '✅' : ''}</li>
<li><b>Phone alerts</b> – follow the Phone alerts box. ${alertsOk ? '✅' : ''}</li>
<li><b>Register a Home Connect app</b> – log in at <a href="https://developer.home-connect.com/application/add" target="_blank" rel="noopener">developer.home-connect.com</a> (sign up free with the <i>same email as your Home Connect app</i>), click <b>Register Application</b> and enter:
<ul><li>Application ID: <code>shabbos-fridge</code></li><li>OAuth Flow: <b>Authorization Code Grant Flow</b></li><li>Home Connect User Account for Testing: your Home Connect email</li><li>Redirect URI: <code>${h(redirectUri)}</code></li></ul>
Save, then click <b>Details</b> to see the Client ID and Client Secret. (New apps can take up to 15 minutes to start working.)</li>
<li><b>Paste them here:</b>
<form method="post" action="/credentials">${field()}<p><input type="text" name="client_id" placeholder="Client ID" value="${h(settings.client_id)}" style="width:100%"></p><p><input type="password" name="client_secret" placeholder="Client Secret" style="width:100%"></p><button>Save</button></form> ${settings.client_id ? '✅' : ''}</li>
<li><b>Connect</b> – <form class="inline" method="post" action="/connect">${field()}<button ${settings.client_id ? '' : 'disabled'}>Connect Home Connect</button></form> and approve access.</li>
<li><b>Test</b> – use Test connection, Activate and Deactivate while watching your fridge.</li></ol></div>`;
  }

  const cityOptions = CITIES.map(([n, id]) => `<option value="${id}" ${settings.geonameid === id ? 'selected' : ''}>${h(n)}</option>`).join('');
  const isOther = !CITIES.some(([, id]) => id === settings.geonameid);

  const body = `<h1>Shabbos Fridge <span class="muted">· ${h(fmt(now, tz))}${cal.location ? ' · ' + h(cal.location) : ''}</span></h1>
${flash ? `<div class="flash ${flash[0] === 'ok' ? 'ok' : 'error'}">${h(flash[1])}</div>` : ''}
${setup}
${alertBox}
<h2>Status</h2>
<table class="k">
<tr><th>Home Connect</th><td>${ready ? badge(true, 'Connected') : badge(false, '', tok.revoked ? 'Access expired – reconnect' : 'Not connected')}${live.error ? `<br><span class="b bad">${h(live.error)}</span>` : ''}</td></tr>
<tr><th>Fridge</th><td>${h(live.name ?? st.fridge?.enumber ?? '—')} ${live.online != null ? badge(live.online, 'Online', 'Offline') : ''}</td></tr>
<tr><th>Sabbath mode now</th><td>${'sabbath' in live ? badge(live.sabbath, 'ON', 'OFF') : '—'}${current ? ` <span class="muted">· inside ${h(current.label)} window</span>` : ''}</td></tr>
<tr><th>Next on</th><td>${nextAct ? `${h(fmt(nextAct.activate, tz))} <span class="muted">(${h(nextAct.label)}, candles ${h(fmt(nextAct.start, tz, false))})</span>` : '—'}</td></tr>
<tr><th>Next off</th><td>${nextDeact ? `${h(fmt(nextDeact.deactivate, tz))} <span class="muted">(Havdalah ${h(fmt(nextDeact.end, tz, false))})</span>` : '—'}</td></tr>
<tr><th>Last automation</th><td>${st.last_success ? h(fmt(st.last_success.t, tz) + ' – ' + st.last_success.what) : '—'}</td></tr>
<tr><th>Automatic scheduling</th><td>${badge(settings.enabled, 'On', 'Off')}</td></tr>
<tr><th>Scheduler</th><td>${cronAgo == null ? badge(false, '', 'Not run yet (runs every minute)') : cronAgo <= 7 ? badge(true, 'Running') : badge(false, '', `Stalled – last ran ${cronAgo} min ago`)}</td></tr>
<tr><th>Alerts</th><td>${lastAlertFailed ? `<span class="b bad">Last alert FAILED</span> <span class="muted">${h(st.alert_last.error)}</span>` : alertsOk ? badge(true, [settings.ntfy_topic && 'Phone (ntfy)', settings.brevo_api_key && 'Email'].filter(Boolean).join(' + ') + ' – working') : alertsSet ? badge(false, '', 'Not confirmed yet – see Phone alerts box') : badge(false, '', 'Not set up')}</td></tr>
<tr><th>Calendar</th><td>${cal.fetched_at ? `Updated ${h(fmt(cal.fetched_at, tz))}` : badge(false, '', 'Not loaded yet')}${cal.last_error && (cal.last_attempt ?? 0) > (cal.fetched_at ?? 0) ? `<br><span class="b bad">${h(cal.last_error)}</span>` : ''}</td></tr>
</table>

<h2>Actions</h2>
${[['activate', 'Activate Sabbath mode'], ['deactivate', 'Deactivate Sabbath mode'], ['test', 'Test connection'], ['test_alert', 'Send test alert'], ['refresh', 'Refresh calendar']].map(([a, l]) => `<form class="inline" method="post" action="/action">${field(a)}<button>${l}</button></form>`).join('')}
<form class="inline" method="post" action="/connect">${field()}<button>${ready ? 'Reconnect' : 'Connect'} Home Connect</button></form>
<form class="inline" method="post" action="/logout">${field()}<button>Log out</button></form>

<h2>Upcoming</h2>
<table><tr><th>Period</th><th>On</th><th>Candles</th><th>Havdalah</th><th>Off</th><th>Hours</th></tr>
${upcoming.map((p) => {
    const hrs = p.deactivate ? (p.deactivate - p.activate) / 3600000 : null;
    return `<tr${current?.id === p.id ? ' class="now"' : ''}><td>${h(p.label)}</td><td>${h(fmt(p.activate, tz))}</td><td>${h(fmt(p.start, tz, false))}</td><td>${p.end ? h(fmt(p.end, tz)) : '<span class="b bad">unknown</span>'}</td><td>${p.deactivate ? h(fmt(p.deactivate, tz)) : '—'}</td><td>${hrs == null ? '—' : hrs > settings.max_sabbath_hours ? `<span class="b bad">${hrs.toFixed(1)}</span>` : hrs.toFixed(1)}</td></tr>`;
  }).join('') || '<tr><td colspan="6" class="muted">Save your location in Settings to load the calendar.</td></tr>'}
</table>
<p class="muted">Check these times against your local Shabbos calendar.</p>

<h2>Settings</h2>
<form method="post" action="/settings">${field()}
<table class="k">
<tr><th>Automatic scheduling</th><td><label><input type="checkbox" name="enabled" value="1" ${settings.enabled ? 'checked' : ''}> On</label></td></tr>
<tr><th>Location</th><td><select name="city">${cityOptions}<option value="other" ${isOther ? 'selected' : ''}>Other (Geonames ID)…</option></select>
<br><input type="number" name="geonameid_custom" style="width:120px" value="${isOther ? settings.geonameid : ''}" placeholder="Geonames ID"> <span class="muted">Other city: find its ID at <a href="https://www.geonames.org" target="_blank" rel="noopener">geonames.org</a> (the number in the city's link).</span></td></tr>
<tr><th>Candle lighting</th><td><input type="number" name="candle_minutes" value="${settings.candle_minutes}"> minutes before sunset</td></tr>
<tr><th>Havdalah</th><td><label><input type="radio" name="havdalah" value="tzeit" ${settings.havdalah === 'tzeit' ? 'checked' : ''}> Nightfall (tzeit, 8.5°)</label><br><label><input type="radio" name="havdalah" value="min" ${settings.havdalah !== 'tzeit' ? 'checked' : ''}> <input type="number" name="havdalah_min" value="${settings.havdalah === 'tzeit' ? 50 : settings.havdalah}"> minutes after sunset</label></td></tr>
<tr><th>Israel (one-day Yom Tov)</th><td><label><input type="checkbox" name="israel" value="1" ${settings.israel ? 'checked' : ''}> Yes</label></td></tr>
<tr><th>Switch on before candle lighting</th><td><input type="number" name="activate_before_min" value="${settings.activate_before_min}"> minutes</td></tr>
<tr><th>Switch off after Havdalah</th><td><input type="number" name="deactivate_after_min" value="${settings.deactivate_after_min}"> minutes</td></tr>
<tr><th>Fridge's Sabbath mode time limit</th><td><input type="number" name="max_sabbath_hours" value="${settings.max_sabbath_hours}"> hours <span class="muted">(you'll be warned if a period is longer)</span></td></tr>
<tr><th>Phone alerts (ntfy)</th><td><input type="text" name="ntfy_topic" value="${h(settings.ntfy_topic)}" placeholder="e.g. shabbos-fridge-${crypto.randomUUID().slice(0, 8)}"><br><span class="muted">The topic your phone subscribes to in the ntfy app. Changing it means re-subscribing on your phone.</span>
<br><input type="password" name="ntfy_token" placeholder="${settings.ntfy_token ? '•••••• (saved)' : 'ntfy access token (tk_…)'}"> ${settings.ntfy_token ? '<label><input type="checkbox" name="ntfy_token_clear" value="1"> remove</label>' : ''}<br><span class="muted">ntfy access token – from your free ntfy.sh account (Account → Access tokens).</span></td></tr>
<tr><th>Email alerts (optional, Brevo)</th><td><input type="password" name="brevo_api_key" placeholder="${settings.brevo_api_key ? '•••••• (saved)' : 'Brevo API key'}"> ${settings.brevo_api_key ? '<label><input type="checkbox" name="brevo_clear" value="1"> remove</label>' : ''}<br><input type="email" name="email_to" value="${h(settings.email_to)}" placeholder="Send alerts to"><br><input type="email" name="email_from" value="${h(settings.email_from)}" placeholder="From (verified in Brevo)"></td></tr>
<tr><th>Fail-safe: restore Sabbath mode</th><td><label><input type="checkbox" name="auto_restore" value="1" ${settings.auto_restore ? 'checked' : ''}> On</label><br><span class="muted">If Sabbath mode drops out during Shabbos/Yom Tov (e.g. after a power cut), switch it back on automatically. Checks every 5 minutes, only ever switches <b>on</b>, and alerts you each time. <b>Ask your rav before turning this on.</b></span></td></tr>
<tr><th>Alert on every success</th><td><label><input type="checkbox" name="notify_success" value="1" ${settings.notify_success ? 'checked' : ''}> Yes</label></td></tr>
</table><button>Save settings</button></form>

<h2>Recent problems</h2><div class="log">${errors.length ? h(errors.map(logLine).join('\n')) : 'None'}</div>
<h2>Recent activity</h2><div class="log">${h(recent.map(logLine).join('\n')) || '—'}</div>
<p class="muted">Shabbos Fridge · times from Hebcal · not affiliated with Home Connect/BSH. Halachic questions: ask your rav.</p>`;

  return page('Shabbos Fridge', body, flash ? { 'Set-Cookie': 'sf_flash=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax' } : {});
}
