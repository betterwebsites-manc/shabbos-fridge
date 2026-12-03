<?php
declare(strict_types=1);

require __DIR__ . '/../app/web.php';
require_login();

$state = (string) ($_GET['state'] ?? '');
$expected = (string) ($_SESSION['oauth_state'] ?? '');
unset($_SESSION['oauth_state']);

if ($expected === '' || !hash_equals($expected, $state)) {
    $_SESSION['flash'] = ['error', 'Authorisation failed: invalid state. Please try again.'];
} elseif (!empty($_GET['error'])) {
    $_SESSION['flash'] = ['error', 'Home Connect returned: ' . ($_GET['error_description'] ?? $_GET['error'])];
} elseif (empty($_GET['code'])) {
    $_SESSION['flash'] = ['error', 'No authorisation code received.'];
} else {
    try {
        $oauth->exchangeCode((string) $_GET['code']);
        // Forget any cached appliance id so it's re-discovered with the new authorisation.
        $store->update('state.json', function ($s) {
            unset($s['haId']);
            return $s;
        });
        $f = $hc->findFridge($CONFIG['fridge_enumber'] ?? '');
        $_SESSION['flash'] = $f
            ? ['ok', 'Connected to Home Connect. Found: ' . ($f['brand'] ?? '') . ' ' . ($f['enumber'] ?? '')]
            : ['error', 'Connected, but no refrigerator was found on this account.'];
    } catch (Throwable $e) {
        $store->log('error', 'OAuth callback failed: ' . $e->getMessage());
        $_SESSION['flash'] = ['error', 'Authorisation failed: ' . $e->getMessage()];
    }
}
header('Location: /');
