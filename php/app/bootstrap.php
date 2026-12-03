<?php
declare(strict_types=1);

$CONFIG = require __DIR__ . '/config.php';
define('TZ', $CONFIG['timezone']);
date_default_timezone_set(TZ);

foreach (['Http', 'Storage', 'OAuth', 'HomeConnect', 'JewishCalendar', 'Notifications', 'Scheduler'] as $c) {
    require_once __DIR__ . "/src/$c.php";
}

$storageDir = __DIR__ . '/storage';
if (!is_dir($storageDir)) {
    mkdir($storageDir, 0700, true);
}

$store = new Storage($storageDir);
$oauth = new OAuth($CONFIG['homeconnect'], $store);
$hc = new HomeConnect($oauth, $store);
$cal = new JewishCalendar($CONFIG['calendar'], $store);
$mail = new Notifications($CONFIG['mail'], $store);
$scheduler = new Scheduler($store, $oauth, $hc, $cal, $mail, $CONFIG);
