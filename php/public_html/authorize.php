<?php
declare(strict_types=1);

require __DIR__ . '/../app/web.php';
require_login();
check_csrf();

$_SESSION['oauth_state'] = bin2hex(random_bytes(24));
header('Location: ' . $oauth->authorizeUrl($_SESSION['oauth_state']));
