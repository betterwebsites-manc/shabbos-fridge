<?php
declare(strict_types=1);

final class AuthException extends RuntimeException {}

/** Home Connect OAuth 2.0 authorization-code flow with automatic refresh. */
class OAuth
{
    private const AUTH_URL  = 'https://api.home-connect.com/security/oauth/authorize';
    private const TOKEN_URL = 'https://api.home-connect.com/security/oauth/token';
    public const SCOPES     = 'IdentifyAppliance Monitor Settings';

    public function __construct(private array $cfg, private Storage $store) {}

    public function authorizeUrl(string $state): string
    {
        return self::AUTH_URL . '?' . http_build_query([
            'client_id'     => $this->cfg['client_id'],
            'redirect_uri'  => $this->cfg['redirect_uri'],
            'response_type' => 'code',
            'scope'         => self::SCOPES,
            'state'         => $state,
        ]);
    }

    public function exchangeCode(string $code): void
    {
        $this->tokenRequest([
            'grant_type'    => 'authorization_code',
            'code'          => $code,
            'client_id'     => $this->cfg['client_id'],
            'client_secret' => $this->cfg['client_secret'],
            'redirect_uri'  => $this->cfg['redirect_uri'],
        ]);
        $this->store->log('info', 'Home Connect authorised; tokens stored.');
    }

    public function hasTokens(): bool
    {
        $t = $this->store->read('tokens.json');
        return !empty($t['refresh_token']);
    }

    public function tokenInfo(): array
    {
        $t = $this->store->read('tokens.json');
        return [
            'authorised'   => !empty($t['refresh_token']),
            'expires_at'   => $t['expires_at'] ?? null,
            'refreshed_at' => $t['refreshed_at'] ?? null,
            'revoked'      => !empty($t['invalid']),
        ];
    }

    /** Returns a valid access token, refreshing if it expires within 10 minutes. */
    public function accessToken(bool $forceRefresh = false): string
    {
        $t = $this->store->read('tokens.json');
        if (empty($t['refresh_token'])) {
            throw new AuthException('Not authorised with Home Connect. Use "Reauthorise Home Connect" on the dashboard.');
        }
        if (!empty($t['invalid'])) {
            throw new AuthException('Home Connect authorisation was rejected (revoked or expired). Reauthorise on the dashboard.');
        }
        if ($forceRefresh || empty($t['access_token']) || ($t['expires_at'] ?? 0) < time() + 600) {
            $t = $this->refresh();
        }
        return $t['access_token'];
    }

    public function refresh(): array
    {
        // Lock so two processes never use the same refresh token at once.
        $lock = fopen($this->store->path('tokens.refresh.lock'), 'c');
        flock($lock, LOCK_EX);
        try {
            $t = $this->store->read('tokens.json');
            // Another process may have just refreshed.
            if (!empty($t['access_token']) && ($t['expires_at'] ?? 0) > time() + 600 && ($t['refreshed_at'] ?? 0) > time() - 60) {
                return $t;
            }
            return $this->tokenRequest([
                'grant_type'    => 'refresh_token',
                'refresh_token' => $t['refresh_token'] ?? '',
                'client_id'     => $this->cfg['client_id'],
                'client_secret' => $this->cfg['client_secret'],
            ], $t);
        } finally {
            flock($lock, LOCK_UN);
            fclose($lock);
        }
    }

    private function tokenRequest(array $params, array $old = []): array
    {
        $r = Http::request('POST', self::TOKEN_URL, ['Content-Type: application/x-www-form-urlencoded', 'Accept: application/json'], http_build_query($params));
        $j = $r->json() ?? [];
        if ($r->status === 0) {
            throw new RuntimeException('Network error contacting Home Connect token endpoint: ' . $r->error);
        }
        if (!$r->ok() || empty($j['access_token'])) {
            $err = ($j['error'] ?? 'http_' . $r->status) . (isset($j['error_description']) ? ': ' . $j['error_description'] : '');
            // invalid_grant / unauthorized_client mean the refresh token is dead: needs a human.
            if (in_array($j['error'] ?? '', ['invalid_grant', 'unauthorized_client', 'invalid_client'], true) && $params['grant_type'] === 'refresh_token') {
                $old['invalid'] = true;
                $this->store->write('tokens.json', $old);
                throw new AuthException('Home Connect refresh token rejected (' . $err . '). Reauthorise on the dashboard.');
            }
            throw new RuntimeException('Token request failed: ' . $err);
        }
        $t = [
            'access_token'  => $j['access_token'],
            'refresh_token' => $j['refresh_token'] ?? ($old['refresh_token'] ?? null),
            'expires_at'    => time() + (int) ($j['expires_in'] ?? 3600),
            'scope'         => $j['scope'] ?? null,
            'refreshed_at'  => time(),
        ];
        $this->store->write('tokens.json', $t); // atomic replace
        return $t;
    }
}
