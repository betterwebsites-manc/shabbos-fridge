<?php
declare(strict_types=1);

final class ApiException extends RuntimeException
{
    public function __construct(string $msg, public readonly int $httpStatus = 0, public readonly string $key = '', public readonly int $retryAfter = 0)
    {
        parent::__construct($msg);
    }

    public function isOffline(): bool
    {
        return $this->key === 'SDK.Error.HomeApplianceOffline' || $this->httpStatus === 409 && str_contains(strtolower($this->getMessage()), 'offline');
    }
}

/** Thin Home Connect API client for the fridge's Sabbath mode setting. */
class HomeConnect
{
    private const BASE = 'https://api.home-connect.com/api';
    public const SABBATH = 'Refrigeration.Common.Setting.SabbathMode';

    public function __construct(private OAuth $oauth, private Storage $store) {}

    private function call(string $method, string $path, ?array $body = null, bool $retried = false): ?array
    {
        $rl = $this->store->read('state.json')['rate_limited_until'] ?? 0;
        if ($rl > time()) {
            throw new ApiException('Rate limited by Home Connect until ' . date('H:i:s', $rl), 429, 'rate_limit', $rl - time());
        }
        $headers = [
            'Authorization: Bearer ' . $this->oauth->accessToken(),
            'Accept: application/vnd.bsh.sdk.v1+json',
            'Accept-Language: en-GB',
        ];
        $payload = null;
        if ($body !== null) {
            $headers[] = 'Content-Type: application/vnd.bsh.sdk.v1+json';
            $payload = json_encode($body);
        }
        $r = Http::request($method, self::BASE . $path, $headers, $payload);

        if ($r->status === 0) {
            throw new ApiException('Network error: ' . $r->error, 0, 'network');
        }
        if ($r->status === 401 && !$retried) {
            $this->oauth->accessToken(true);
            return $this->call($method, $path, $body, true);
        }
        if ($r->status === 429) {
            $wait = max(60, (int) ($r->header('retry-after') ?? 60));
            $this->store->update('state.json', function ($s) use ($wait) {
                $s['rate_limited_until'] = time() + $wait;
                return $s;
            });
            throw new ApiException("Rate limited by Home Connect for {$wait}s", 429, 'rate_limit', $wait);
        }
        if (!$r->ok()) {
            $j = $r->json() ?? [];
            $key = $j['error']['key'] ?? '';
            $desc = $j['error']['description'] ?? $r->body;
            throw new ApiException("Home Connect HTTP {$r->status}: " . ($key ? "$key – " : '') . substr((string) $desc, 0, 300), $r->status, $key);
        }
        return $r->body === '' ? null : $r->json();
    }

    public function appliances(): array
    {
        return $this->call('GET', '/homeappliances')['data']['homeappliances'] ?? [];
    }

    public function appliance(string $haId): array
    {
        return $this->call('GET', '/homeappliances/' . rawurlencode($haId))['data'] ?? [];
    }

    public function getSabbath(string $haId): bool
    {
        $d = $this->call('GET', '/homeappliances/' . rawurlencode($haId) . '/settings/' . self::SABBATH);
        if (!isset($d['data']['value'])) {
            throw new ApiException('Unexpected response reading Sabbath mode');
        }
        return (bool) $d['data']['value'];
    }

    public function setSabbath(string $haId, bool $on): void
    {
        $this->call('PUT', '/homeappliances/' . rawurlencode($haId) . '/settings/' . self::SABBATH, [
            'data' => ['key' => self::SABBATH, 'value' => $on],
        ]);
    }

    /** Set, then read back until confirmed (or give up). Returns true when verified. */
    public function setAndVerify(string $haId, bool $on, int $tries = 4, int $delay = 3): bool
    {
        $this->setSabbath($haId, $on);
        for ($i = 0; $i < $tries; $i++) {
            sleep($delay);
            if ($this->getSabbath($haId) === $on) {
                return true;
            }
        }
        return false;
    }

    /** Find the refrigerator haId (by configured E-Nr, else first Refrigerator/FridgeFreezer). */
    public function findFridge(string $enumber = ''): ?array
    {
        $list = $this->appliances();
        foreach ($list as $a) {
            if ($enumber !== '' && strcasecmp($a['enumber'] ?? '', $enumber) === 0) {
                return $a;
            }
        }
        foreach ($list as $a) {
            if (in_array($a['type'] ?? '', ['Refrigerator', 'FridgeFreezer'], true)) {
                return $a;
            }
        }
        return null;
    }
}
