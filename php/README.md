# Shabbos Fridge – PHP version

Automatically switches **Sabbath mode** on your Home Connect fridge (Siemens, Bosch, Neff, Gaggenau…) on before candle lighting and off after Havdalah, every Shabbos and Yom Tov. It uses the official Home Connect API and Hebcal times.

It was built for fridges that IFTTT's Home Connect service doesn't list, such as models reported as "Refrigerator" rather than "FridgeFreezer". It works with any Home Connect fridge that exposes `Refrigeration.Common.Setting.SabbathMode`.

## What it does

- Turns Sabbath mode **on** a set time before candle lighting (default 30 min) and **off** a set time after Havdalah (default 15 min).
- Treats Yom Tov running into Shabbos, or the reverse, as **one continuous period**, so it never switches off in between.
- Reads the fridge **before and after** every command to confirm the change.
- Never switches anything on automatically after candle lighting. If activation failed, you get an urgent email instead.
- Never switches off early because of bad or missing calendar data.
- Checks the fridge is online 3 hours before each Shabbos, and refreshes its Home Connect access daily.
- Emails a warning if a period is longer than your fridge's Sabbath-mode time limit.
- Sends a weekly email with that week's times.
- Has a small password-protected dashboard: status, upcoming periods, manual on/off, settings.

## Requirements

- PHP 8.2+ with cURL, HTTPS hosting and cron (any normal web host or VPS).
- A free Home Connect developer account.
- An SMTP account for alerts. Brevo's free plan works well.

## Setup

1. **Check your fridge works first.** Sign up at [developer.home-connect.com](https://developer.home-connect.com/) with the same email as your Home Connect app. Open *Applications → API Web Client → API client – Physical home appliances*. Authorise with the scopes `IdentifyAppliance Monitor Settings`, then call `GET /homeappliances/{haId}/settings`. You need to see `Refrigeration.Common.Setting.SabbathMode`.
2. **Register an application** (*Applications → Register Application*):
   - OAuth flow: **Authorization Code Grant Flow**
   - Home Connect user account for testing: your Home Connect / SingleKey ID email
   - Redirect URI: `https://your-domain/callback.php`
3. **Upload the files.** Point your web root at `public_html/` and keep `app/` *outside* the web root, next to it.
4. **Configure.** Copy `app/config.example.php` to `app/config.php` and fill in your Client ID and secret, location (Geonames ID), email/SMTP and a dashboard password hash.
5. **Set up cron**, every minute:
   ```
   * * * * * /usr/bin/php /path/to/app/cron.php
   ```
6. **Connect.** Open the dashboard, log in, click **Reauthorise Home Connect** and approve.
7. **Test.** Click *Test connection*, *Send test notification* and *Activate / Deactivate* while watching the fridge. Run it on weekdays for a while before relying on it for Shabbos.

## Settings to check

- **Candle lighting / Havdalah:** `candle_minutes` and `havdalah` in `config.php`. Compare the dashboard's upcoming times with your local calendar.
- **Fridge time limit:** many fridges leave Sabbath mode on their own after a fixed time, often 72 hours. A 2-day Yom Tov next to Shabbos can run past 74 hours with the offsets. Raise the limit on the fridge if you can, and set `max_sabbath_hours` to match.

## Tests

```
php tests/test.php
```

## Disclaimer

This is a community tool, provided as-is. Check that it works on your appliance and keep an eye on it. Ask your rav about any halachic questions, such as automatic recovery after a power cut. The tool deliberately does not do that.

Not affiliated with BSH or Home Connect. Siemens, Bosch, Neff and Home Connect are trademarks of their owners.
