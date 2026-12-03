# Shabbos Fridge

**Automatically puts your Home Connect fridge (Siemens, Bosch, Neff, Gaggenau…) into Sabbath mode before candle lighting and takes it out after Havdalah, every Shabbos and Yom Tov.**

It's free, runs on Cloudflare's free plan, and needs no server or domain. Setup takes 20–30 minutes.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/betterwebsites-manc/shabbos-fridge)

---

## What it does

- Turns Sabbath mode **on** before candle lighting (30 minutes before by default) and **off** after Havdalah (15 minutes after by default). Both times are adjustable.
- Treats **Yom Tov running into Shabbos** (or the reverse) as one continuous period, so it never switches off in between.
- **Checks with the fridge** that each change actually happened.
- Sends a **phone alert** if anything goes wrong in time for you to fix it, for example if the fridge is offline three hours before Shabbos.
- Never switches anything on after candle lighting and never switches off early. If something fails, it alerts you instead.
- Sends a short **weekly message** every Thursday evening with that week's times.
- Has a simple dashboard with status, upcoming times, manual on/off and settings.

Times come from [Hebcal](https://www.hebcal.com) for your city, with your choice of candle-lighting minutes and Havdalah method.

## Before you start

You need:

1. A **Home Connect fridge with Sabbath mode**, already working in the Home Connect app.
2. A smartphone, for alerts.
3. About 30 minutes.

You'll create four free accounts along the way: GitHub, Cloudflare, the Home Connect developer site and ntfy (for phone alerts). None of them needs a card.

## Setup, step by step

### 1. Create the free accounts
- **GitHub:** sign up at [github.com/signup](https://github.com/signup).
- **Cloudflare:** sign up at [dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up).
- **Home Connect developer:** sign up at [developer.home-connect.com](https://developer.home-connect.com/). **Use the same email address as your Home Connect app.**
- **ntfy:** sign up at [ntfy.sh/signup](https://ntfy.sh/signup). It's needed for phone alerts; step 4 explains.

### 2. Deploy
Click the **Deploy to Cloudflare** button above.
- Connect your GitHub account when asked. This copies the project into your GitHub.
- Leave the other settings as they are and click **Deploy**. Wait a minute or two.

When it's finished, Cloudflare shows your web address, something like `https://shabbos-fridge.yourname.workers.dev`. Open it straight away. The first visit asks you to **create a dashboard password**, so write it down. Then log in.

### 3. Choose your location
On the dashboard, in **Settings**:
- Choose your city, or enter its Geonames ID.
- Check that the candle-lighting minutes and Havdalah method match your community's calendar.
- Click **Save settings**. The **Upcoming** table fills in with your times.

### 4. Set up phone alerts (important)
Alerts are how you find out in time if something goes wrong, for example the fridge being offline on Friday afternoon. **You only get them if you install the free ntfy app.** There's no account and no phone number.

1. On the dashboard, click **Set up phone alerts**. It creates a private topic name for you, something like `shabbos-fridge-3f9a1c2b7d`.
2. Install **ntfy** on your phone: [iPhone](https://apps.apple.com/app/ntfy/id1625396347) / [Android](https://play.google.com/store/apps/details?id=io.heckel.ntfy).
3. Open ntfy, tap **+**, type your topic name exactly as the dashboard shows it, and tap **Subscribe**. Leave the server as ntfy.sh.
4. Allow notifications when your phone asks.
5. **Create a free ntfy account and access token.** This is needed because ntfy limits messages coming from Cloudflare's shared servers.
   - Sign up at [ntfy.sh/signup](https://ntfy.sh/signup).
   - Go to [Account](https://ntfy.sh/account) → **Access tokens** → **Create access token**.
   - Copy the token (it starts with `tk_`), paste it into **ntfy access token** in the dashboard's Settings, and save.
6. Click **Send test alert** on the dashboard. Your phone should buzz.
7. Click **Yes, I got the alert**. Until you do, the dashboard shows alerts as *not confirmed*. If an alert ever fails to send, the dashboard shows it in red.

**No alert arrived?** Open the topic in the ntfy app.
- **Empty list:** the topic name doesn't match exactly. Delete the subscription and add it again, copying the name from the dashboard. It's all lowercase.
- **Messages listed but no buzz:** notifications are blocked. On iPhone go to Settings → Notifications → ntfy → Allow Notifications. On Android go to Settings → Apps → ntfy → allow notifications, and set Battery to *Unrestricted*.

To get alerts on another phone too, for example your spouse's, subscribe to the same topic there. Keep the topic name private, because anyone who knows it can read your alerts.

### 5. Register a Home Connect app
The dashboard shows these instructions with your exact details filled in.
1. Go to [developer.home-connect.com → Register Application](https://developer.home-connect.com/application/add).
2. Fill in:
   - **Application ID:** `shabbos-fridge`
   - **OAuth Flow:** Authorization Code Grant Flow
   - **Home Connect User Account for Testing:** your Home Connect email
   - **Redirect URI:** copy it from your dashboard. It's your web address followed by `/callback`.
3. Click **Save**, then **Details**. Copy the **Client ID** and **Client Secret** into the dashboard and click Save.
4. Click **Connect Home Connect**, log in with your normal Home Connect account and approve.

A new app can take up to 15 minutes to start working. If connecting fails, wait a bit and try again.

### 6. Test it
- Click **Test connection**. It should show your fridge as online.
- Click **Activate Sabbath mode** and check the fridge's display. Then click **Deactivate**.
- Check **Upcoming** against your local Shabbos calendar.
- **Run it for a couple of weeks before relying on it.** Look at the fridge each Friday after the "on" time.

### Want Claude to do it for you?
If you use [Claude](https://claude.ai) with the Claude in Chrome extension, you can paste this:

> Please set up Shabbos Fridge for me by following the README at https://github.com/betterwebsites-manc/shabbos-fridge. My fridge is on my Home Connect account. Stop and ask me whenever I need to type a password, enter a code or approve access.

Claude can do the clicking. You still type your own passwords and approve the Home Connect access.

## Important: the fridge's own time limit
Many fridges leave Sabbath mode on their own after a fixed time, often 72 hours. A two-day Yom Tov next to Shabbos can run past 74 hours. If your fridge lets you, raise its Sabbath mode limit (for example to 90 hours) and enter the same number in the dashboard. You'll then get a warning before any period that's longer.

## What can go wrong
| Problem | What happens |
|---|---|
| Fridge offline or home internet down | Alert 3 hours before, and again if activation fails. Switch it on manually. |
| Home Connect access expires | A daily check alerts you. Click Reconnect. |
| Hebcal unavailable | The last 13 months of times are kept. It never switches off early. |
| Fridge drops out of Sabbath mode during Shabbos (e.g. power cut) | By default you get an alert and nothing is switched on. There's an optional **fail-safe** setting that switches it back on automatically, checking every 5 minutes. It's off by default, so **ask your rav before turning it on**. |

## Costs
None. Cloudflare's free plan easily covers this, and ntfy (app and account) and Home Connect developer access are free.

## Questions, feedback and tested fridges
- **Does it work with your fridge?** Add your model to the [tested fridges list](https://github.com/betterwebsites-manc/shabbos-fridge/discussions/1). It helps others know what works.
- **Problem or question?** Ask in [Discussions → Q&A](https://github.com/betterwebsites-manc/shabbos-fridge/discussions/categories/q-a).
- **Using it?** Please ⭐ **star** this page (top right). It shows how many people it's helping.

## Already have web hosting?
There's a PHP version in the [`php`](php/) folder for normal web hosting with cron.

## Developers
```
npm install
npm test              # unit tests
npx wrangler dev      # local dev (optional: ADMIN_PASSWORD in .dev.vars overrides the dashboard password)
```
Code: `src/calendar.js` (Hebcal → merged periods), `src/scheduler.js` (decisions and safety rules), `src/homeconnect.js` (API), `src/index.js` (dashboard and cron entry point).

## Disclaimer
Community tool, provided as-is under the MIT licence. Check it works with your appliance and keep an eye on it. For halachic questions, ask your rav. Not affiliated with BSH or Home Connect. Siemens, Bosch, Neff and Home Connect are trademarks of their owners.
