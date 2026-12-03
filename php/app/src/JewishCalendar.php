<?php
declare(strict_types=1);

/**
 * Fetches candle-lighting / Havdalah times from Hebcal and merges them into
 * continuous "Sabbath mode" periods (Shabbos, Yom Tov, and any back-to-back mix).
 */
class JewishCalendar
{
    public function __construct(private array $cfg, private Storage $store) {}

    public function url(DateTimeImmutable $start, DateTimeImmutable $end): string
    {
        $p = [
            'v' => 1, 'cfg' => 'json', 'maj' => 'on', 'c' => 'on',
            'geo' => 'geoname', 'geonameid' => $this->cfg['geonameid'],
            'b' => $this->cfg['candle_minutes'],
            'i' => $this->cfg['israel'] ? 'on' : 'off',
            'start' => $start->format('Y-m-d'), 'end' => $end->format('Y-m-d'),
        ];
        // Havdalah: 'M' = nightfall (tzeit, sun 8.5° below horizon), or fixed minutes after sunset.
        if ($this->cfg['havdalah'] === 'tzeit') {
            $p['M'] = 'on';
        } else {
            $p['m'] = (int) $this->cfg['havdalah'];
        }
        return 'https://www.hebcal.com/hebcal?' . http_build_query($p);
    }

    /** Pure function: Hebcal items -> merged periods. */
    public static function buildPeriods(array $items, DateTimeZone $tz): array
    {
        $events = [];
        $holidays = [];
        foreach ($items as $it) {
            $cat = $it['category'] ?? '';
            if ($cat === 'candles' || $cat === 'havdalah') {
                try {
                    $t = new DateTimeImmutable($it['date']);
                } catch (Throwable) {
                    continue;
                }
                if (strlen($it['date']) <= 10) {
                    continue; // date without time: unusable
                }
                $events[] = ['type' => $cat, 'time' => $t->setTimezone($tz), 'memo' => $it['memo'] ?? ''];
            } elseif ($cat === 'holiday' && !empty($it['yomtov'])) {
                $holidays[substr($it['date'], 0, 10)][] = $it['title'];
            }
        }
        usort($events, fn($a, $b) => $a['time'] <=> $b['time']);

        $periods = [];
        $open = null;
        foreach ($events as $e) {
            if ($e['type'] === 'candles') {
                // Candles while a period is open = 2nd day Yom Tov or Shabbos after Yom Tov: keep going.
                if ($open === null) {
                    $open = ['start' => $e['time'], 'candles' => [$e['time']]];
                } else {
                    $open['candles'][] = $e['time'];
                }
            } elseif ($open !== null) { // havdalah closes the period
                $open['end'] = $e['time'];
                $periods[] = $open;
                $open = null;
            }
            // Havdalah with nothing open (start of the data range) is ignored.
        }
        if ($open !== null) {
            $open['end'] = null; // no closing time known yet
            $periods[] = $open;
        }

        $out = [];
        foreach ($periods as $p) {
            $labels = [];
            $d = $p['start']->setTime(0, 0);
            $last = ($p['end'] ?? $p['start'])->setTime(0, 0);
            for (; $d <= $last; $d = $d->modify('+1 day')) {
                foreach ($holidays[$d->format('Y-m-d')] ?? [] as $h) {
                    $labels[$h] = true;
                }
                if ($d->format('N') === '6') {
                    $labels['Shabbos'] = true;
                }
            }
            $out[] = [
                'id'       => $p['start']->format('Y-m-d\TH:i'),
                'start'    => $p['start']->format(DATE_ATOM),
                'end'      => $p['end']?->format(DATE_ATOM),
                'label'    => implode(' + ', array_keys($labels)) ?: 'Shabbos/Yom Tov',
                'complete' => $p['end'] !== null,
            ];
        }
        return $out;
    }

    /** Sanity checks so bad data can never shorten a period. */
    public static function validate(array $periods, int $days): ?string
    {
        $complete = array_filter($periods, fn($p) => $p['complete']);
        $min = (int) floor($days / 7 * 0.9);
        if (count($complete) < $min) {
            return 'Too few periods (' . count($complete) . ", expected at least $min)";
        }
        foreach ($complete as $p) {
            $h = (strtotime($p['end']) - strtotime($p['start'])) / 3600;
            if ($h < 20 || $h > 100) {
                return "Implausible period length {$h}h starting {$p['start']}";
            }
        }
        return null;
    }

    /** Refresh cache when stale. Never replaces a good cache with bad data. */
    public function refreshIfNeeded(bool $force = false): array
    {
        $cache = $this->store->read('calendar.json');
        $tz = new DateTimeZone(TZ);
        $now = new DateTimeImmutable('now', $tz);
        $stale = empty($cache['periods'])
            || ($cache['fetched_at'] ?? 0) < time() - 7 * 86400
            || strtotime($cache['range_end'] ?? '1970-01-01') < time() + 90 * 86400
            || ($cache['params_hash'] ?? '') !== $this->paramsHash();
        if (!$force && !$stale) {
            return ['ok' => true, 'refreshed' => false];
        }
        // Throttle failed attempts to once an hour.
        if (!$force && ($cache['last_attempt'] ?? 0) > time() - 3600 && !empty($cache['periods'])) {
            return ['ok' => true, 'refreshed' => false];
        }
        $start = $now->modify('-10 days');
        $end = $now->modify('+400 days');
        $url = $this->url($start, $end);
        $r = Http::request('GET', $url, ['Accept: application/json'], null, 30);
        $j = $r->json();
        $err = null;
        if (!$r->ok() || !isset($j['items']) || !is_array($j['items'])) {
            $err = 'Hebcal request failed (HTTP ' . $r->status . ($r->error ? ', ' . $r->error : '') . ')';
        } else {
            $periods = self::buildPeriods($j['items'], $tz);
            $err = self::validate($periods, 410);
        }
        if ($err) {
            $cache['last_attempt'] = time();
            $cache['last_error'] = $err;
            $this->store->write('calendar.json', $cache);
            $this->store->log('warn', "Calendar refresh failed: $err. Keeping previous schedule.");
            return ['ok' => false, 'error' => $err];
        }
        $this->store->write('calendar.json', [
            'fetched_at'   => time(),
            'last_attempt' => time(),
            'range_start'  => $start->format('Y-m-d'),
            'range_end'    => $end->format('Y-m-d'),
            'params_hash'  => $this->paramsHash(),
            'source'       => $url,
            'location'     => $j['location']['title'] ?? null,
            'periods'      => $periods,
        ]);
        $this->store->log('info', 'Calendar refreshed: ' . count($periods) . ' periods to ' . $end->format('Y-m-d') . '.');
        return ['ok' => true, 'refreshed' => true];
    }

    private function paramsHash(): string
    {
        return md5(json_encode([$this->cfg['geonameid'], $this->cfg['candle_minutes'], $this->cfg['havdalah'], $this->cfg['israel']]));
    }

    public function periods(): array
    {
        return $this->store->read('calendar.json')['periods'] ?? [];
    }
}
