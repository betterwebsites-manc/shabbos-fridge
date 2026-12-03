<?php
declare(strict_types=1);

require __DIR__ . '/../app/web.php';

$tz = new DateTimeZone(TZ);
$now = new DateTimeImmutable('now', $tz);

// ---------------------------------------------------------------- login / logout
if (isset($_POST['login'])) {
    if (login_throttled($store)) {
        $loginError = 'Too many attempts. Try again in 15 minutes.';
    } elseif (password_verify((string) ($_POST['password'] ?? ''), $CONFIG['dashboard_password_hash'])) {
        session_regenerate_id(true);
        $_SESSION['auth'] = true;
        $_SESSION['auth_at'] = time();
        header('Location: /');
        exit;
    } else {
        login_failed($store);
        $store->log('warn', 'Failed dashboard login from ' . ($_SERVER['REMOTE_ADDR'] ?? '?'));
        $loginError = 'Wrong password.';
    }
}

if (!logged_in()) { ?>
<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shabbos Fridge</title><style>body{font-family:system-ui,sans-serif;max-width:360px;margin:15vh auto;padding:0 16px}input,button{font-size:16px;padding:10px;width:100%;box-sizing:border-box;margin-top:8px}.err{color:#b00020}</style></head>
<body><h1>Shabbos Fridge</h1>
<?php if (!empty($loginError)) echo '<p class="err">' . h($loginError) . '</p>'; ?>
<form method="post"><input type="password" name="password" placeholder="Password" autofocus required><button name="login" value="1">Log in</button></form>
</body></html>
<?php exit; }

// ---------------------------------------------------------------- actions
if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    check_csrf();
    $action = $_POST['action'] ?? '';
    try {
        switch ($action) {
            case 'logout':
                session_destroy();
                header('Location: /');
                exit;
            case 'activate':
            case 'deactivate':
                $r = $scheduler->manual($action === 'activate');
                $_SESSION['flash'] = $r['ok'] ? ['ok', 'Sabbath mode ' . ($action === 'activate' ? 'ON' : 'OFF') . ' – verified.'] : ['error', 'Command sent but not verified. Check the fridge.'];
                break;
            case 'test':
                $haId = $scheduler->haId();
                $a = $hc->appliance($haId);
                $on = $hc->getSabbath($haId);
                $_SESSION['flash'] = ['ok', sprintf('Connection OK. %s %s is %s; Sabbath mode is %s.', $a['brand'] ?? '', $a['enumber'] ?? '', !empty($a['connected']) ? 'online' : 'OFFLINE', $on ? 'ON' : 'OFF')];
                $store->log('info', 'Connection test OK.');
                break;
            case 'test_email':
                $ok = $mail->send('Fridge automation: test email', 'This is a test notification from the Shabbos fridge automation. If you can read this, alerts will reach you.');
                $_SESSION['flash'] = $ok ? ['ok', 'Test email sent to ' . $CONFIG['mail']['to'] . '. Check spam if it does not arrive.'] : ['error', 'Email could not be sent. See recent errors.'];
                break;
            case 'settings':
                $scheduler->saveSettings($_POST);
                $_SESSION['flash'] = ['ok', 'Settings saved.'];
                break;
            case 'refresh_calendar':
                $r = $cal->refreshIfNeeded(true);
                $_SESSION['flash'] = $r['ok'] ? ['ok', 'Calendar refreshed.'] : ['error', 'Calendar refresh failed: ' . $r['error']];
                break;
        }
    } catch (Throwable $e) {
        $store->log('error', "Dashboard action '$action' failed: " . $scheduler->describe($e));
        $_SESSION['flash'] = ['error', 'Failed: ' . $scheduler->describe($e)];
    }
    header('Location: /');
    exit;
}

// ---------------------------------------------------------------- data
$flash = $_SESSION['flash'] ?? null;
unset($_SESSION['flash']);
$settings = $scheduler->settings();
$state = $store->read('state.json');
$tok = $oauth->tokenInfo();
$calCache = $store->read('calendar.json');

$live = ['error' => null];
if ($tok['authorised'] && !$tok['revoked']) {
    try {
        $haId = $scheduler->haId();
        $a = $hc->appliance($haId);
        $live['online'] = !empty($a['connected']);
        $live['name'] = trim(($a['brand'] ?? '') . ' ' . ($a['enumber'] ?? ''));
        $live['sabbath'] = $live['online'] ? $hc->getSabbath($haId) : null;
    } catch (Throwable $e) {
        $live['error'] = $scheduler->describe($e);
    }
}
$upcoming = $scheduler->upcoming($now, 8);
$current = $scheduler->inAnyWindow($now);
$nextAct = null;
$nextDeact = null;
foreach ($upcoming as $p) {
    if (!$nextAct && $p['activate'] > $now) $nextAct = $p;
    if (!$nextDeact && $p['deactivate'] && $p['deactivate'] > $now) $nextDeact = $p;
}
$errors = array_reverse($store->tail(10, true));
$recent = array_reverse($store->tail(15));
$fmt = fn(?DateTimeImmutable $d) => $d ? $d->format('D j M Y, H:i') : '—';
$badge = fn(?bool $v, string $yes = 'Yes', string $no = 'No') => $v === null ? '<span class="b">Unknown</span>' : ($v ? '<span class="b ok">' . $yes . '</span>' : '<span class="b bad">' . $no . '</span>');
$lastCronAgo = isset($state['last_cron']) ? time() - $state['last_cron'] : null;
?>
<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shabbos Fridge</title>
<style>
body{font-family:system-ui,sans-serif;max-width:900px;margin:20px auto;padding:0 16px;color:#222}
h1{font-size:22px}h2{font-size:17px;margin-top:28px;border-bottom:1px solid #ddd;padding-bottom:4px}
table{border-collapse:collapse;width:100%}td,th{padding:6px 8px;border-bottom:1px solid #eee;text-align:left;vertical-align:top;font-size:14px}
th{width:40%;font-weight:600;color:#555}.b{padding:2px 8px;border-radius:10px;background:#eee;font-size:13px}.ok{background:#d6f5dd;color:#0a6b25}.bad{background:#fde0e0;color:#a10e0e}
.flash{padding:10px 12px;border-radius:6px;margin:12px 0}.flash.ok{background:#d6f5dd}.flash.error{background:#fde0e0}
form.inline{display:inline}button{font-size:14px;padding:8px 12px;margin:4px 4px 4px 0;cursor:pointer}
.log{font-family:ui-monospace,monospace;font-size:12px;white-space:pre-wrap;background:#f7f7f7;padding:8px;border-radius:6px;max-height:260px;overflow:auto}
input[type=number]{width:80px;padding:4px}.muted{color:#777;font-size:13px}.now{background:#fff6d6}
</style></head><body>
<h1>Shabbos Fridge <span class="muted">· <?= h($now->format('D j M Y, H:i')) ?></span></h1>
<?php if ($flash): ?><div class="flash <?= h($flash[0]) ?>"><?= h($flash[1]) ?></div><?php endif; ?>

<h2>Status</h2>
<table>
<tr><th>Home Connect connection</th><td><?= $tok['authorised'] && !$tok['revoked'] ? $badge(true, 'Authorised') : $badge(false, '', $tok['revoked'] ? 'Rejected – reauthorise' : 'Not authorised') ?>
 <?php if ($live['error']): ?><br><span class="bad b"><?= h($live['error']) ?></span><?php endif; ?></td></tr>
<tr><th>Refrigerator</th><td><?= h($live['name'] ?? ($state['fridge']['enumber'] ?? '—')) ?> <?= isset($live['online']) ? $badge($live['online'], 'Online', 'Offline') : '' ?></td></tr>
<tr><th>Sabbath mode now</th><td><?= array_key_exists('sabbath', $live) ? $badge($live['sabbath'], 'ON', 'OFF') : '—' ?>
 <?= $current ? '<span class="muted"> · inside ' . h($current['label']) . ' window</span>' : '' ?></td></tr>
<tr><th>Next activation</th><td><?= $nextAct ? h($fmt($nextAct['activate'])) . ' <span class="muted">(' . h($nextAct['label']) . ', candles ' . h($nextAct['startDt']->format('H:i')) . ')</span>' : '—' ?></td></tr>
<tr><th>Next deactivation</th><td><?= $nextDeact ? h($fmt($nextDeact['deactivate'])) . ' <span class="muted">(Havdalah ' . h($nextDeact['endDt']->format('H:i')) . ')</span>' : '—' ?></td></tr>
<tr><th>Last successful automation</th><td><?= isset($state['last_success']) ? h(date('D j M Y, H:i', $state['last_success']['time']) . ' – ' . $state['last_success']['what']) : '—' ?></td></tr>
<tr><th>Automatic scheduling</th><td><?= $badge($settings['enabled'], 'Enabled', 'Disabled') ?></td></tr>
<tr><th>Cron</th><td><?= $lastCronAgo === null ? $badge(false, '', 'Never run') : ($lastCronAgo < 180 ? $badge(true, 'Running') . ' <span class="muted">last ' . $lastCronAgo . 's ago</span>' : $badge(false, '', 'Stalled – last ' . round($lastCronAgo / 60) . ' min ago')) ?></td></tr>
<tr><th>Calendar</th><td><?= isset($calCache['fetched_at']) ? 'Updated ' . h(date('j M Y H:i', $calCache['fetched_at'])) . ', covers to ' . h($calCache['range_end']) . ' <span class="muted">(' . h($calCache['location'] ?? '') . ')</span>' : $badge(false, '', 'Not loaded') ?>
 <?= !empty($calCache['last_error']) && ($calCache['last_attempt'] ?? 0) > ($calCache['fetched_at'] ?? 0) ? '<br><span class="b bad">' . h($calCache['last_error']) . '</span>' : '' ?></td></tr>
</table>

<h2>Actions</h2>
<?php foreach (['activate' => 'Activate Sabbath mode', 'deactivate' => 'Deactivate Sabbath mode', 'test' => 'Test connection', 'test_email' => 'Send test notification', 'refresh_calendar' => 'Refresh calendar'] as $a => $label): ?>
<form class="inline" method="post"><?= csrf_field() ?><input type="hidden" name="action" value="<?= $a ?>"><button><?= h($label) ?></button></form>
<?php endforeach; ?>
<form class="inline" method="post" action="/authorize.php"><?= csrf_field() ?><button>Reauthorise Home Connect</button></form>
<form class="inline" method="post"><?= csrf_field() ?><input type="hidden" name="action" value="logout"><button>Log out</button></form>

<h2>Settings</h2>
<form method="post"><?= csrf_field() ?><input type="hidden" name="action" value="settings">
<table>
<tr><th>Automatic scheduling</th><td><label><input type="checkbox" name="enabled" value="1" <?= $settings['enabled'] ? 'checked' : '' ?>> Enabled</label></td></tr>
<tr><th>Activate before candle lighting</th><td><input type="number" name="activate_before_min" min="5" max="240" value="<?= (int) $settings['activate_before_min'] ?>"> minutes</td></tr>
<tr><th>Deactivate after Havdalah</th><td><input type="number" name="deactivate_after_min" min="0" max="240" value="<?= (int) $settings['deactivate_after_min'] ?>"> minutes</td></tr>
<tr><th>Fridge Sabbath mode time limit</th><td><input type="number" name="max_sabbath_hours" min="24" max="200" value="<?= (int) $settings['max_sabbath_hours'] ?>"> hours <span class="muted">(warns you if a period is longer)</span></td></tr>
<tr><th>Email on every success</th><td><label><input type="checkbox" name="notify_success" value="1" <?= $settings['notify_success'] ? 'checked' : '' ?>> Yes</label></td></tr>
</table>
<button>Save settings</button>
<p class="muted">Calendar: candle lighting <?= (int) $CONFIG['calendar']['candle_minutes'] ?> min before sunset; Havdalah <?= $CONFIG['calendar']['havdalah'] === 'tzeit' ? 'at nightfall (tzeit 8.5°)' : (int) $CONFIG['calendar']['havdalah'] . ' min after sunset' ?>; <?= $CONFIG['calendar']['israel'] ? 'Israel' : 'diaspora' ?> Yom Tov. Change in config.php.</p>
</form>

<h2>Upcoming periods</h2>
<table>
<tr><th style="width:auto">Period</th><th style="width:auto">Sabbath mode on</th><th style="width:auto">Candles</th><th style="width:auto">Havdalah</th><th style="width:auto">Sabbath mode off</th><th style="width:auto">Hours</th></tr>
<?php foreach ($upcoming as $p):
    $hrs = $p['deactivate'] ? ($p['deactivate']->getTimestamp() - $p['activate']->getTimestamp()) / 3600 : null; ?>
<tr<?= $current && $current['id'] === $p['id'] ? ' class="now"' : '' ?>>
<td><?= h($p['label']) ?></td><td><?= h($p['activate']->format('D j M H:i')) ?></td><td><?= h($p['startDt']->format('H:i')) ?></td>
<td><?= $p['endDt'] ? h($p['endDt']->format('D j M H:i')) : '<span class="b bad">unknown</span>' ?></td>
<td><?= $p['deactivate'] ? h($p['deactivate']->format('D j M H:i')) : '—' ?></td>
<td><?= $hrs === null ? '—' : ($hrs > $settings['max_sabbath_hours'] ? '<span class="b bad">' . round($hrs, 1) . '</span>' : round($hrs, 1)) ?></td></tr>
<?php endforeach; ?>
</table>

<h2>Recent errors</h2>
<div class="log"><?= $errors ? h(implode("\n", $errors)) : 'None' ?></div>
<h2>Recent activity</h2>
<div class="log"><?= h(implode("\n", $recent)) ?></div>
</body></html>
