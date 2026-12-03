// Alerts: ntfy push notifications (free, no account) and/or email via Brevo's API.

export async function notify(store, s, title, body, urgent = false, now = Date.now()) {
  const results = [];
  if (s.ntfy_topic) {
    try {
      const server = (s.ntfy_server || 'https://ntfy.sh').replace(/\/$/, '');
      const r = await fetch(`${server}/${encodeURIComponent(s.ntfy_topic)}`, {
        method: 'POST',
        headers: {
          Title: asciiHeader(title),
          Priority: urgent ? '5' : '3',
          Tags: urgent ? 'warning' : 'candle',
        },
        body,
      });
      results.push(r.ok);
      if (!r.ok) await store.log('error', `ntfy failed: HTTP ${r.status}`, now);
    } catch (e) {
      results.push(false);
      await store.log('error', 'ntfy failed: ' + e.message, now);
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
      if (!r.ok) await store.log('error', `Email failed: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`, now);
    } catch (e) {
      results.push(false);
      await store.log('error', 'Email failed: ' + e.message, now);
    }
  }
  const ok = results.length > 0 && results.some(Boolean);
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
