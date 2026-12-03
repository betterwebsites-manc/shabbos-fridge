// Home Connect OAuth + API client for the fridge's Sabbath mode setting.

const API = 'https://api.home-connect.com/api';
const AUTH_URL = 'https://api.home-connect.com/security/oauth/authorize';
const TOKEN_URL = 'https://api.home-connect.com/security/oauth/token';
export const SCOPES = 'IdentifyAppliance Monitor Settings';
export const SABBATH = 'Refrigeration.Common.Setting.SabbathMode';

export class AuthError extends Error {}
export class ApiError extends Error {
  constructor(msg, status = 0, key = '') {
    super(msg);
    this.status = status;
    this.key = key;
  }
  get offline() {
    return this.key === 'SDK.Error.HomeApplianceOffline';
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function describe(e) {
  if (e instanceof ApiError && e.offline) return 'The fridge is offline (not connected to Home Connect).';
  if (e instanceof ApiError && e.key === 'network') return 'Could not reach Home Connect (internet or service outage): ' + e.message;
  return e?.message ?? String(e);
}

export class HomeConnect {
  constructor(store, settings, redirectUri) {
    this.store = store;
    this.s = settings;
    this.redirectUri = redirectUri;
  }

  authorizeUrl(state) {
    const p = new URLSearchParams({ client_id: this.s.client_id, redirect_uri: this.redirectUri, response_type: 'code', scope: SCOPES, state });
    return `${AUTH_URL}?${p}`;
  }

  async exchangeCode(code) {
    await this.tokenRequest({ grant_type: 'authorization_code', code, client_id: this.s.client_id, client_secret: this.s.client_secret, redirect_uri: this.redirectUri });
  }

  async tokenInfo() {
    const t = await this.store.get('tokens', {});
    return { authorised: !!t.refresh_token, revoked: !!t.invalid, expires_at: t.expires_at ?? null };
  }

  async accessToken(force = false) {
    const t = await this.store.get('tokens', {});
    if (!t.refresh_token) throw new AuthError('Not connected to Home Connect yet. Click "Connect Home Connect" on the dashboard.');
    if (t.invalid) throw new AuthError('Home Connect access was revoked or expired. Click "Connect Home Connect" on the dashboard.');
    if (force || !t.access_token || (t.expires_at ?? 0) < Date.now() + 600000) {
      return (await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: this.s.client_id, client_secret: this.s.client_secret }, t)).access_token;
    }
    return t.access_token;
  }

  async tokenRequest(params, old = {}) {
    let r;
    try {
      r = await fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(params) });
    } catch (e) {
      throw new ApiError('Network error contacting Home Connect: ' + e.message, 0, 'network');
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) {
      const err = (j.error ?? `http_${r.status}`) + (j.error_description ? ': ' + j.error_description : '');
      if (params.grant_type === 'refresh_token' && ['invalid_grant', 'unauthorized_client', 'invalid_client'].includes(j.error)) {
        await this.store.put('tokens', { ...old, invalid: true });
        throw new AuthError(`Home Connect refused the saved access (${err}). Click "Connect Home Connect" on the dashboard.`);
      }
      throw new Error('Home Connect token request failed: ' + err);
    }
    const t = {
      access_token: j.access_token,
      refresh_token: j.refresh_token ?? old.refresh_token,
      expires_at: Date.now() + (j.expires_in ?? 3600) * 1000,
      refreshed_at: Date.now(),
    };
    await this.store.put('tokens', t);
    return t;
  }

  async call(method, path, body = null, retried = false) {
    const st = await this.store.get('state', {});
    if ((st.rate_limited_until ?? 0) > Date.now()) throw new ApiError('Rate limited by Home Connect, try again shortly.', 429, 'rate_limit');
    const headers = { Authorization: 'Bearer ' + (await this.accessToken()), Accept: 'application/vnd.bsh.sdk.v1+json', 'Accept-Language': 'en-GB' };
    if (body) headers['Content-Type'] = 'application/vnd.bsh.sdk.v1+json';
    let r;
    try {
      r = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    } catch (e) {
      throw new ApiError(e.message, 0, 'network');
    }
    if (r.status === 401 && !retried) {
      await this.accessToken(true);
      return this.call(method, path, body, true);
    }
    if (r.status === 429) {
      const wait = Math.max(60, parseInt(r.headers.get('retry-after') ?? '60', 10));
      await this.store.update('state', (s) => ({ ...s, rate_limited_until: Date.now() + wait * 1000 }));
      throw new ApiError(`Rate limited by Home Connect for ${wait}s`, 429, 'rate_limit');
    }
    const text = await r.text();
    if (!r.ok) {
      let j = {};
      try { j = JSON.parse(text); } catch {}
      const key = j.error?.key ?? '';
      throw new ApiError(`Home Connect HTTP ${r.status}: ${key ? key + ' – ' : ''}${(j.error?.description ?? text).slice(0, 300)}`, r.status, key);
    }
    return text ? JSON.parse(text) : null;
  }

  async appliances() {
    return (await this.call('GET', '/homeappliances'))?.data?.homeappliances ?? [];
  }

  async appliance(haId) {
    return (await this.call('GET', '/homeappliances/' + encodeURIComponent(haId)))?.data ?? {};
  }

  async getSabbath(haId) {
    const d = await this.call('GET', `/homeappliances/${encodeURIComponent(haId)}/settings/${SABBATH}`);
    if (typeof d?.data?.value !== 'boolean') throw new ApiError('Unexpected response reading Sabbath mode');
    return d.data.value;
  }

  async setSabbath(haId, on) {
    await this.call('PUT', `/homeappliances/${encodeURIComponent(haId)}/settings/${SABBATH}`, { data: { key: SABBATH, value: on } });
  }

  async setAndVerify(haId, on, tries = 4, delayMs = 3000) {
    await this.setSabbath(haId, on);
    for (let i = 0; i < tries; i++) {
      await sleep(delayMs);
      if ((await this.getSabbath(haId)) === on) return true;
    }
    return false;
  }

  /** First fridge on the account (Refrigerator or FridgeFreezer that has Sabbath mode). */
  async findFridge() {
    const list = await this.appliances();
    return list.find((a) => ['Refrigerator', 'FridgeFreezer'].includes(a.type)) ?? null;
  }
}
