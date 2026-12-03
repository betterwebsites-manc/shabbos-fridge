<?php
// Copy this file to config.php and fill in your details. Keep config.php OUT of public_html and out of git.
return [
    'timezone' => 'Europe/London',

    // From your app at https://developer.home-connect.com/applications (Authorization Code Grant Flow)
    'homeconnect' => [
        'client_id'     => 'YOUR_CLIENT_ID',
        'client_secret' => 'YOUR_CLIENT_SECRET',
        'redirect_uri'  => 'https://your-domain.example/callback.php',
    ],

    // Your fridge's E-Nr (on the rating plate / in the Home Connect app). Optional: falls back to the first fridge found.
    'fridge_enumber' => '',

    // Hebcal settings – check the times against your local Shabbos calendar.
    // geonameid: find yours at https://www.geonames.org (e.g. London 2643743, Manchester 2643123, New York 5128581)
    'calendar' => [
        'geonameid'      => 2643123,
        'candle_minutes' => 18,       // candle lighting = sunset minus this
        'havdalah'       => 'tzeit',  // 'tzeit' = nightfall (8.5°), or minutes after sunset, e.g. 50 or 72
        'israel'         => false,    // false = diaspora (two-day Yom Tov)
    ],

    // Defaults; can be changed on the dashboard.
    'defaults' => [
        'enabled'              => true,
        'activate_before_min'  => 30,
        'deactivate_after_min' => 15,
        'notify_success'       => false,
        'max_sabbath_hours'    => 90,   // set to your fridge's Sabbath-mode time limit
    ],

    'mail' => [
        'to'            => 'you@example.com',
        'from'          => 'Shabbos Fridge <noreply@your-domain.example>',
        'dashboard_url' => 'https://your-domain.example/',
        // Strongly recommended: SMTP (e.g. Brevo free plan). Leave host empty to use PHP mail().
        'smtp' => [
            'host'   => '',
            'port'   => 587,
            'secure' => 'tls',
            'user'   => '',
            'pass'   => '',
        ],
    ],

    // Generate with: php -r "echo password_hash('YOUR-PASSWORD', PASSWORD_DEFAULT);"
    'dashboard_password_hash' => '',
];
