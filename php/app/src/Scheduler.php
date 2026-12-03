<?php
declare(strict_types=1);

/**
 * Decides, once a minute, whether anything needs doing.
 *
 * Safety rules:
 *  - Activation is only attempted between (candle lighting - offset) and candle lighting.
 *    After candle lighting nothing is switched on automatically; you get an urgent email instead.
 *  - Deactivation is only attempted after (final Havdalah + offset) of a period from a
 *    validated calendar. Bad or missing calendar data can never cause an early switch-off.
 *  - Every command is preceded by a status read (idempotent) and followed by a read-back.
 */
final class Scheduler
{
    public const DEFAULT_SETTINGS = [
        'enabled'              => true,
        'activate_before_min'  => 30,
        'deactivate_after_min' => 15,
        'notify_success'       => false,
        'max_sabbath_hours'    => 90,
    ];
    private const ACTIVATE_RETRY_SEC   = 120;
    private const DEACTIVATE_RETRY_SEC = 300;
    private const DEACTIVATE_GIVE_UP_H = 12;
    private const PREFLIGHT_LEAD_MIN   = 180;
    private const MONITOR_EVERY_SEC    = 3600;

    private DateTimeZone $tz;

    public function __construct(
        private Storage $store,
        private OAuth $oauth,
        private HomeConnect $hc,
        private JewishCalendar $cal,
        private Notifications $mail,
        private array $cfg
    ) {
        $this->tz = new DateTimeZone(TZ);
    }

    public function settings(): array
    {
        return array_merge(self::DEFAULT_SETTINGS, $this->cfg['defaults'] ?? [], $this->store->read('settings.json'));
    }

    public function saveSettings(array $new): void
    {
        $clean = [
            'enabled'              => (bool) ($new['enabled'] ?? false),
            'activate_before_min'  => max(5, min(240, (int) ($new['activate_before_min'] ?? 30))),
            'deactivate_after_min' => max(0, min(240, (int) ($new['deactivate_after_min'] ?? 15))),
            'notify_success'       => (bool) ($new['notify_success'] ?? false),
            'max_sabbath_hours'    => max(24, min(200, (int) ($new['max_sabbath_hours'] ?? 90))),
        ];
        $this->store->write('settings.json', $clean);
        $this->store->log('info', 'Settings changed: ' . json_encode($clean));
    }

    /** Periods with computed action times, as DateTimeImmutable. */
    public function schedule(): array
    {
        $s = $this->settings();
        $out = [];
        foreach ($this->cal->periods() as $p) {
            $start = new DateTimeImmutable($p['start']);
            $end = $p['end'] ? new DateTimeImmutable($p['end']) : null;
            $out[] = $p + [
                'startDt'  => $start->setTimezone($this->tz),
                'endDt'    => $end?->setTimezone($this->tz),
                'activate' => $start->modify('-' . $s['activate_before_min'] . ' minutes')->setTimezone($this->tz),
                'deactivate' => $end?->modify('+' . $s['deactivate_after_min'] . ' minutes')->setTimezone($this->tz),
            ];
        }
        return $out;
    }

    public function upcoming(DateTimeImmutable $now, int $n = 10): array
    {
        return array_slice(array_values(array_filter($this->schedule(), fn($p) => $p['deactivate'] === null || $p['deactivate'] > $now)), 0, $n);
    }

    /** True if $now is inside any period's Sabbath-mode window. */
    public function inAnyWindow(DateTimeImmutable $now): ?array
    {
        foreach ($this->schedule() as $p) {
            if ($now >= $p['activate'] && ($p['deactivate'] === null || $now < $p['deactivate'])) {
                return $p;
            }
        }
        return null;
    }

    public function haId(): string
    {
        $st = $this->store->read('state.json');
        if (!empty($st['haId'])) {
            return $st['haId'];
        }
        $f = $this->hc->findFridge($this->cfg['fridge_enumber'] ?? '');
        if (!$f) {
            throw new RuntimeException('Refrigerator not found on the Home Connect account.');
        }
        $this->store->update('state.json', function ($s) use ($f) {
            $s['haId'] = $f['haId'];
            $s['fridge'] = ['name' => $f['name'] ?? '', 'enumber' => $f['enumber'] ?? '', 'brand' => $f['brand'] ?? ''];
            return $s;
        });
        return $f['haId'];
    }

    // ---------------------------------------------------------------- main loop

    public function tick(?DateTimeImmutable $now = null): void
    {
        $now ??= new DateTimeImmutable('now', $this->tz);
        $this->store->rotateLog();
        $this->store->update('state.json', function ($s) {
            $s['last_cron'] = time();
            return $s;
        });

        $calResult = $this->cal->refreshIfNeeded();
        $this->checkCalendarHealth($now, $calResult);

        $settings = $this->settings();
        $this->dailyMaintenance($now, $settings['enabled']);
        $this->weeklySummary($now, $settings);
        if (!$settings['enabled']) {
            return;
        }

        foreach ($this->schedule() as $p) {
            // Only look at periods near now.
            if ($now < $p['activate']->modify('-4 days')) {
                break;
            }
            if ($p['deactivate'] !== null && $now > $p['deactivate']->modify('+' . self::DEACTIVATE_GIVE_UP_H . ' hours')) {
                continue;
            }
            $this->handlePeriod($p, $now, $settings);
        }
    }

    private function handlePeriod(array $p, DateTimeImmutable $now, array $settings): void
    {
        $id = $p['id'];
        $ps = $this->store->read('state.json')['periods'][$id] ?? [];
        $label = $p['label'] . ' (' . $p['startDt']->format('D j M') . ')';

        // 1. Long-period warning, up to 4 days ahead.
        if ($now < $p['activate'] && $p['deactivate'] !== null) {
            $hours = ($p['deactivate']->getTimestamp() - $p['activate']->getTimestamp()) / 3600;
            if ($hours > $settings['max_sabbath_hours']) {
                $this->mail->sendOnce("long:$id", 'Fridge: Sabbath mode period is longer than the fridge limit',
                    sprintf("%s needs Sabbath mode for %.1f hours (%s to %s), but the fridge limit is set to %d hours.\n\nIncrease the Sabbath mode duration on the fridge, or the fridge may leave Sabbath mode on its own during Yom Tov.",
                        $label, $hours, $p['activate']->format('D j M H:i'), $p['deactivate']->format('D j M H:i'), $settings['max_sabbath_hours']));
            }
        }

        // 2. Pre-flight check a few hours before activation.
        if ($now >= $p['activate']->modify('-' . self::PREFLIGHT_LEAD_MIN . ' minutes') && $now < $p['activate'] && empty($ps['preflight'])) {
            $this->preflight($p, $label);
            $this->setPeriod($id, ['preflight' => time()]);
        }

        // 3. Activation window: [activate, candle lighting).
        if ($now >= $p['activate'] && $now < $p['startDt']) {
            if (empty($ps['activated']) && empty($ps['manual_override']) && time() - ($ps['last_attempt'] ?? 0) >= self::ACTIVATE_RETRY_SEC) {
                $this->tryActivate($p, $ps, $label, $settings);
            }
            return;
        }

        // 4. During the period: never send commands. Alert if activation never succeeded; monitor read-only.
        $inPeriod = $now >= $p['startDt'] && ($p['deactivate'] === null || $now < $p['deactivate']);
        if ($inPeriod) {
            if (empty($ps['activated']) && empty($ps['manual_override'])) {
                $this->mail->sendOnce("failed:$id", 'URGENT – Fridge Shabbos mode activation failed',
                    "The automation was unable to confirm that Sabbath mode has been activated on the Siemens refrigerator for $label.\n\n" .
                    ($ps['last_error'] ?? 'No activation attempt could be made (server or connection may have been down).') .
                    "\n\nPlease activate Sabbath mode manually through the Home Connect app before Shabbos.\n\nThe automation will not switch anything on by itself after candle lighting.", true);
                if (empty($ps['missed_logged'])) {
                    $this->store->log('error', "Activation not confirmed for $label by candle lighting. No automatic action during the period.");
                    $this->setPeriod($id, ['missed_logged' => time()]);
                }
            } elseif (!empty($ps['activated']) && time() - ($ps['last_monitor'] ?? 0) >= self::MONITOR_EVERY_SEC) {
                $this->monitor($p, $label);
            }
            return;
        }

        // 5. Deactivation after final Havdalah + offset.
        if ($p['deactivate'] !== null && $now >= $p['deactivate'] && empty($ps['deactivated'])) {
            if ($this->inAnyWindow($now)) {
                return; // another period has already started (shouldn't happen once merged) – stay on
            }
            if (time() - ($ps['last_deact_attempt'] ?? 0) >= self::DEACTIVATE_RETRY_SEC) {
                $this->tryDeactivate($p, $ps, $label);
            }
        }
    }

    private function tryActivate(array $p, array $ps, string $label, array $settings): void
    {
        $id = $p['id'];
        $attempt = ($ps['attempts'] ?? 0) + 1;
        $this->setPeriod($id, ['last_attempt' => time(), 'attempts' => $attempt]);
        try {
            $haId = $this->haId();
            if ($this->hc->getSabbath($haId)) {
                $ok = true;
                $how = 'already on';
            } else {
                $ok = $this->hc->setAndVerify($haId, true);
                $how = 'switched on';
            }
            if (!$ok) {
                throw new RuntimeException('Command accepted but the fridge did not report Sabbath mode as on.');
            }
            $this->setPeriod($id, ['activated' => time(), 'last_error' => null]);
            $this->store->update('state.json', function ($s) use ($label) {
                $s['last_success'] = ['time' => time(), 'what' => "Activated for $label"];
                return $s;
            });
            $this->store->log('info', "Sabbath mode verified ON for $label ($how, attempt $attempt).");
            $hadAlert = isset(($this->store->read('state.json')['emails_sent'] ?? [])["retrying:$id"]);
            if ($hadAlert) {
                $this->mail->send('Fridge Sabbath mode now confirmed ON', "After earlier failures, Sabbath mode is now confirmed on for $label. No action needed.");
            } elseif ($settings['notify_success']) {
                $this->mail->send('Fridge Sabbath mode on', "Sabbath mode is confirmed on for $label.\nCandle lighting: " . $p['startDt']->format('H:i'));
            }
        } catch (Throwable $e) {
            $msg = $this->describe($e);
            $this->setPeriod($id, ['last_error' => $msg]);
            $this->store->log('error', "Activation attempt $attempt for $label failed: $msg");
            // Alert promptly: straight away if offline/auth, otherwise after a second failure.
            $serious = $e instanceof AuthException || ($e instanceof ApiException && ($e->isOffline() || $e->key === 'network'));
            if ($attempt >= 2 || $serious) {
                $this->mail->sendOnce("retrying:$id", 'URGENT – Fridge Shabbos mode activation failed',
                    "The automation was unable to confirm that Sabbath mode has been activated on the Siemens refrigerator.\n\n" .
                    "Period: $label\nCandle lighting: " . $p['startDt']->format('D j M H:i') . "\nProblem: $msg\n\n" .
                    "It will keep retrying every 2 minutes until candle lighting.\n\nPlease activate Sabbath mode manually through the Home Connect app before Shabbos.", true);
            }
        }
    }

    private function tryDeactivate(array $p, array $ps, string $label): void
    {
        $id = $p['id'];
        $attempt = ($ps['deact_attempts'] ?? 0) + 1;
        $this->setPeriod($id, ['last_deact_attempt' => time(), 'deact_attempts' => $attempt]);
        try {
            $haId = $this->haId();
            if (!$this->hc->getSabbath($haId)) {
                $how = 'already off';
                $ok = true;
            } else {
                $ok = $this->hc->setAndVerify($haId, false);
                $how = 'switched off';
            }
            if (!$ok) {
                throw new RuntimeException('Command accepted but the fridge still reports Sabbath mode on.');
            }
            $this->setPeriod($id, ['deactivated' => time()]);
            $this->store->update('state.json', function ($s) use ($label) {
                $s['last_success'] = ['time' => time(), 'what' => "Deactivated after $label"];
                return $s;
            });
            $this->store->log('info', "Sabbath mode verified OFF after $label ($how).");
        } catch (Throwable $e) {
            $msg = $this->describe($e);
            $this->store->log('error', "Deactivation attempt $attempt after $label failed: $msg");
            if ($attempt === 6) { // ~30 minutes of failures
                $this->mail->sendOnce("deact:$id", 'Fridge: could not switch off Sabbath mode',
                    "Sabbath mode could not be switched off after $label.\nProblem: $msg\n\nIt will keep retrying for a few hours. You can also switch it off in the Home Connect app.");
            }
        }
    }

    private function preflight(array $p, string $label): void
    {
        try {
            $haId = $this->haId();
            $a = $this->hc->appliance($haId);
            if (empty($a['connected'])) {
                throw new ApiException('The fridge is offline (not connected to Home Connect).', 409, 'SDK.Error.HomeApplianceOffline');
            }
            $this->store->log('info', "Pre-flight OK for $label: fridge online, authorisation valid.");
        } catch (Throwable $e) {
            $msg = $this->describe($e);
            $this->store->log('warn', "Pre-flight problem for $label: $msg");
            $this->mail->sendOnce('preflight:' . $p['id'], 'Fridge Shabbos mode: problem detected before Shabbos',
                "Pre-flight check for $label found a problem:\n$msg\n\nActivation is due at " . $p['activate']->format('D j M H:i') .
                ". Please fix the connection, or be ready to switch Sabbath mode on manually in the Home Connect app.", true);
        }
    }

    private function monitor(array $p, string $label): void
    {
        $this->setPeriod($p['id'], ['last_monitor' => time()]);
        try {
            if (!$this->hc->getSabbath($this->haId())) {
                $this->store->log('warn', "Monitor: Sabbath mode reported OFF during $label (fridge time limit or manual change?). No automatic action.");
                $this->mail->sendOnce('monitor:' . $p['id'], 'Fridge: Sabbath mode found off during Shabbos/Yom Tov',
                    "During $label the fridge reported Sabbath mode as OFF. The automation does not switch anything on during the period.\n\nIf this happened on its own, check the fridge's Sabbath mode duration limit.");
            }
        } catch (Throwable $e) {
            $this->store->log('warn', "Monitor read failed during $label: " . $this->describe($e));
        }
    }

    private function dailyMaintenance(DateTimeImmutable $now, bool $enabled): void
    {
        $st = $this->store->read('state.json');
        if (($st['last_daily'] ?? '') === $now->format('Y-m-d')) {
            return;
        }
        $this->store->update('state.json', function ($s) use ($now) {
            $s['last_daily'] = $now->format('Y-m-d');
            return $s;
        });
        // Refresh the token daily so the refresh token stays alive and problems surface early.
        try {
            $this->oauth->accessToken(true);
            $this->store->log('info', 'Daily check: token refreshed OK.');
        } catch (Throwable $e) {
            $msg = $this->describe($e);
            $this->store->log('error', "Daily check: $msg");
            if ($enabled) {
                $this->mail->sendOnce('auth:' . $now->format('Y-m-d'), 'Fridge automation: Home Connect authorisation problem',
                    "The daily check could not refresh the Home Connect authorisation:\n$msg\n\nOpen the dashboard and click \"Reauthorise Home Connect\" before the next Shabbos.", true);
            }
        }
    }

    /** Thursday 19:00+: one email with this week's times and a health check. Proves email works. */
    private function weeklySummary(DateTimeImmutable $now, array $settings): void
    {
        if (!$settings['enabled'] || $now->format('N') !== '4' || (int) $now->format('G') < 19) {
            return;
        }
        $key = 'weekly:' . $now->format('o-W');
        if (isset(($this->store->read('state.json')['emails_sent'] ?? [])[$key])) {
            return;
        }
        $lines = [];
        foreach ($this->upcoming($now, 3) as $p) {
            if ($p['activate'] > $now->modify('+8 days')) {
                break;
            }
            $lines[] = sprintf("%s\n  Sabbath mode ON:  %s (candles %s)\n  Sabbath mode OFF: %s (Havdalah %s)",
                $p['label'], $p['activate']->format('D j M H:i'), $p['startDt']->format('H:i'),
                $p['deactivate']?->format('D j M H:i') ?? 'unknown', $p['endDt']?->format('H:i') ?? '?');
        }
        try {
            $haId = $this->haId();
            $online = !empty($this->hc->appliance($haId)['connected']);
            $health = $online ? 'Fridge online, Home Connect connected.' : 'WARNING: the fridge is OFFLINE right now.';
        } catch (Throwable $e) {
            $health = 'WARNING: ' . $this->describe($e);
        }
        $this->mail->sendOnce($key, 'Fridge Shabbos mode – this week',
            ($lines ? implode("\n\n", $lines) : 'No Sabbath mode periods in the next week.') . "\n\nStatus: $health");
    }

    private function checkCalendarHealth(DateTimeImmutable $now, array $result): void
    {
        $cache = $this->store->read('calendar.json');
        $end = strtotime($cache['range_end'] ?? '1970-01-01');
        if (empty($cache['periods']) || $end < time() + 14 * 86400) {
            $this->mail->sendOnce('calendar:' . $now->format('Y-m-d'), 'Fridge automation: calendar data problem',
                "The Shabbos/Yom Tov calendar could not be updated and the cached schedule " .
                (empty($cache['periods']) ? 'is empty' : 'ends on ' . date('j M Y', $end)) . ".\nLast error: " . ($result['error'] ?? $cache['last_error'] ?? 'unknown') .
                "\n\nNothing will be switched off early, but upcoming activations may be missed. Check the dashboard.", true);
        }
    }

    public function describe(Throwable $e): string
    {
        if ($e instanceof ApiException && $e->isOffline()) {
            return 'The fridge is offline (not connected to Home Connect).';
        }
        if ($e instanceof ApiException && $e->key === 'network') {
            return 'Could not reach Home Connect (internet or service outage): ' . $e->getMessage();
        }
        return $e->getMessage();
    }

    private function setPeriod(string $id, array $data): void
    {
        $this->store->update('state.json', function ($s) use ($id, $data) {
            $s['periods'][$id] = array_merge($s['periods'][$id] ?? [], $data);
            // prune periods older than 30 days
            foreach (array_keys($s['periods']) as $k) {
                if (strtotime($k) < time() - 30 * 86400) {
                    unset($s['periods'][$k]);
                }
            }
            return $s;
        });
    }

    // ------------------------------------------------------------ manual actions

    public function manual(bool $on): array
    {
        $haId = $this->haId();
        $ok = $this->hc->setAndVerify($haId, $on);
        $now = new DateTimeImmutable('now', $this->tz);
        // If switched off by hand inside an activation window, don't let the scheduler turn it back on.
        if (!$on && ($p = $this->inAnyWindow($now))) {
            $this->setPeriod($p['id'], ['manual_override' => time()]);
        }
        if ($on && ($p = $this->inAnyWindow($now))) {
            $this->setPeriod($p['id'], ['manual_override' => null]);
        }
        $this->store->log($ok ? 'info' : 'error', 'Manual ' . ($on ? 'activation' : 'deactivation') . ($ok ? ' verified.' : ' NOT verified.'));
        return ['ok' => $ok];
    }
}
