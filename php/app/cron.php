<?php
declare(strict_types=1);

// Run every minute:  * * * * * /usr/bin/php /path/to/app/cron.php
if (PHP_SAPI !== 'cli') {
    http_response_code(403);
    exit;
}
require __DIR__ . '/bootstrap.php';

// Prevent overlapping runs.
$lock = fopen($store->path('cron.lock'), 'c');
if (!flock($lock, LOCK_EX | LOCK_NB)) {
    exit(0);
}
try {
    $scheduler->tick();
} catch (Throwable $e) {
    $store->log('error', 'Cron crashed: ' . $e->getMessage() . ' @ ' . basename($e->getFile()) . ':' . $e->getLine());
    $mail->sendOnce('crash:' . date('Y-m-d-H'), 'Fridge automation error', 'The scheduler hit an unexpected error: ' . $e->getMessage() . "\nCheck the dashboard.", true);
} finally {
    flock($lock, LOCK_UN);
    fclose($lock);
}
