# Station tablet setup (Xiaomi Pad 6 + Smart Pen 2)

The tablet hosts nothing — it runs the MOIL portal full-screen in a locked
kiosk browser, like a fast-food ordering screen. The app and data stay on
Railway; the tablet needs Wi-Fi/internet and mains power.

## 1. Install and unlock the browser

1. Install **Fully Kiosk Browser** from the Play Store.
2. Xiaomi kills background apps aggressively. For Fully Kiosk (and Chrome):
   **Settings → Apps → Manage apps → Fully Kiosk** → **Autostart: ON**,
   **Battery saver: No restrictions**, and lock it in Recents.
3. Import the kiosk settings: in Fully Kiosk open
   **Settings → Advanced → Remote Config URL** (or *Import Settings*) and
   enter:

   ```
   https://raw.githubusercontent.com/anni027/moil-fuel-ordering-platform/main/docs/fully-kiosk-config.json
   ```

   You can also scan `fully-kiosk-config-qr.png` from the Fully Kiosk QR
   scanner instead of typing. The config sets: start URL (the portal),
   kiosk mode on, other browsing off, landscape locked, screen kept on,
   auto-reload, motion wake.
4. Set an **admin PIN** in Fully Kiosk — that PIN is the only way out of
   kiosk mode.

Verify on the device that the settings applied (some keys vary by app
version); adjust anything that did not stick in the app's own settings UI.

## 2. Sign in as the station

1. The portal opens in full-screen landscape.
2. Sign in with the **Station Manager** account (email/phone + password +
   authenticator code).
3. If the manager is assigned to one station, it is selected automatically
   and the queue is shown immediately. With several stations, pick from the
   **Station** dropdown at the top.

## 3. Daily use

- Walk up and work: queue → enter the driver's OTP code (or select the
  ticket with **Use ticket** and enter its code) → booking details appear →
  the station manager verifies the company, vehicle, driver, fuel and volume →
  meter photo (the rear camera opens automatically) → driver photo → the
  driver signs with the Smart Pen 2 → **Review collection**. Check the
  booking details, both photos and the driver's signature, then tap
  **Confirm collection** to record the collection and queue the notification.
- The pen pairs over Bluetooth and charges magnetically on the tablet's
  side — dock it there between collections.
- Keep the tablet **plugged in** at the counter. If it reboots, Fully Kiosk
  relaunches the portal.
- If Wi-Fi drops, the portal shows a connection error and any collection in
  progress simply waits; submission is idempotent, so retrying after the
  network returns cannot double-post. Nothing can be recorded offline —
  that is deliberate.

## 4. Stronger lockdown (optional, dedicated tablet only)

For a device that should *only* ever run the portal, Fully Kiosk can be
provisioned as **Device Owner** (the kiosk becomes the home screen and there
is no escape at all). That requires a factory reset and following Fully
Kiosk's provisioning flow from https://www.fully-kiosk.com — do it only on a
tablet dedicated to the station.
