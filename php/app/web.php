<?php
declare(strict_types=1);

require __DIR__ . '/bootstrap.php';

header('X-Frame-Options: DENY');
header('X-Content-Type-Options: nosniff');
header('Referrer-Policy: no-referrer');
header("Content-Security-Policy: default-src 'self'; style-src 'self' 'unsafe-inline'");

session_name('shabbos_sess');
session_set_cookie_params(['lifetime' => 0, 'path' => '/', 'secure' => true, 'httponly' => true, 'samesite' => 'Lax']);
session_start();

function h(?string $s): string
{
    return htmlspecialchars((string) $s, ENT_QUOTES, 'UTF-8');
}

function csrf_token(): string
{
    return $_SESSION['csrf'] ??= bin2hex(random_bytes(32));
}

function csrf_field(): string
{
    return '<input type="hidden" name="csrf" value="' . h(csrf_token()) . '">';
}

function check_csrf(): void
{
    if ($_SERVER['REQUEST_METHOD'] !== 'POST' || !hash_equals(csrf_token(), (string) ($_POST['csrf'] ?? ''))) {
        http_response_code(400);
        exit('Invalid request (CSRF).');
    }
}

function logged_in(): bool
{
    return !empty($_SESSION['auth']) && ($_SESSION['auth_at'] ?? 0) > time() - 12 * 3600;
}

function require_login(): void
{
    if (!logged_in()) {
        header('Location: /');
        exit;
    }
}

/** Simple brute-force throttle: max 5 failed logins per 15 minutes. */
function login_throttled(Storage $store): bool
{
    $f = $store->read('login_failures.json');
    $recent = array_filter($f, fn($t) => $t > time() - 900);
    return count($recent) >= 5;
}

function login_failed(Storage $store): void
{
    $store->update('login_failures.json', function ($f) {
        $f = array_values(array_filter($f, fn($t) => $t > time() - 900));
        $f[] = time();
        return $f;
    });
}
