// Alerts: ntfy push notifications (free, no account) and/or email via Brevo's API.

export async function notify(store, s, title, body, urgent = false, now = Date.now()) {
  const results = [];
  let lastError = null;
  if (s.ntfy_topic) {
    // Cloudflare's shared addresses are sometimes refused by ntfy.sh (HTTP 429). Each retry
    // usually leaves from a different address, so retry a few times before giving up.
    const server = (s.ntfy_server || 'https://ntfy.sh').replace(/\/$/, '');
    let ok = false, status = 0, errMsg = '';
    for (let attempt = 1; attempt <= 5 && !ok; attempt++) {
      try {
        const r = await fetch(`${server}/${encodeURIComponent(s.ntfy_topic)}`, {
          method: 'POST',
          headers: {
            ...(s.ntfy_token ? { Authorization: 'Bearer ' + s.ntfy_token } : {}),
            Title: asciiHeader(title),
            Priority: urgent ? '5' : '3',
            Tags: urgent ? 'warning' : 'candle',
          },
          body,
        });
        ok = r.ok;
        status = r.status;
        if (r.status === 401 || r.status === 403) break; // bad token: retrying won't help
      } catch (e) {
        errMsg = e.message;
      }
      if (!ok && attempt < 5) await new Promise((res) => setTimeout(res, 1500 * attempt));
    }
    results.push(ok);
    if (!ok) {
      const hint = status === 429 && !s.ntfy_token ? ' (add a free ntfy access token in Settings)'
        : status === 401 || status === 403 ? ' (ntfy access token rejected – check it in Settings)' : '';
      const m = status ? `HTTP ${status}${hint}` : errMsg;
      await store.log('error', `ntfy failed after retries: ${m}`, now);
      lastError = `Phone alert failed: ${m}`;
    }
  }
  if (s.brevo_api_key && s.email_to && s.email_from) {
    try {
      const r = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': s.brevo_api_key, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          sender: { email: s.email_from, name: 'Shabbos Fridge' },
          to: [{ email: s.email_to }],
          subject: title,
          textContent: body,
          headers: urgent ? { 'X-Priority': '1' } : undefined,
        }),
      });
      results.push(r.ok);
      if (!r.ok) {
        await store.log('error', `Email failed: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`, now);
        lastError ??= `Email alert failed (HTTP ${r.status})`;
      }
    } catch (e) {
      results.push(false);
      await store.log('error', 'Email failed: ' + e.message, now);
    }
  }
  const ok = results.length > 0 && results.every(Boolean);
  // Remember the outcome so the dashboard can show a red warning if alerts stop working.
  await store.update('state', (x) => ({ ...x, alert_last: { t: now, ok, error: ok ? null : (lastError ?? 'No alert channel set up') } }));
  if (results.length === 0) await store.log('warn', `No alert channel set up – could not send: ${title}`, now);
  else if (ok) await store.log('info', `Alert sent: ${title}`, now);
  return ok;
}

/** Send at most once per key. */
export async function notifyOnce(store, s, key, title, body, urgent = false, now = Date.now()) {
  const st = await store.get('state', {});
  if (st.sent?.[key]) return;
  if (await notify(store, s, title, body, urgent, now)) {
    await store.update('state', (x) => {
      const sent = Object.fromEntries(Object.entries(x.sent ?? {}).filter(([, t]) => t > now - 60 * 86400000));
      sent[key] = now;
      return { ...x, sent };
    });
  }
}

const asciiHeader = (s) => s.replace(/[–—]/g, '-').replace(/[^\x20-\x7e]/g, '');
