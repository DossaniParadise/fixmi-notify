# DTiQ 360iQ camera alerts → FixMi tickets

DTiQ's 360iQ system emails `dtiq-alerts@reply.dossaniparadise.com` whenever a store's camera loses or regains connection. Postmark receives that mail and posts it to `/api/inbound`. `/api/inbound` passes it to `lib/dtiq-alerts.js`, which keeps one **IT → Camera** ticket per store up to date.

| 360iQ says | What happens |
|---|---|
| Camera **lost** connection | A **new ticket for each camera** (one alert listing 3 cameras = 3 tickets, because each may be fixed differently): IT → Camera, Unassigned, numbered like any FixMi ticket (e.g. `26183-IT-0013`). Tickets people typed in are never touched. A camera that is already on an open alert ticket doesn't get a second one. |
| Camera **regained** connection | A short comment on that camera's open alert ticket, and the ticket is marked **Finished**. (Older tickets that list several cameras are marked Finished only when every camera on them is back.) No open alert ticket: nothing (logged only). |
| Older ticket listing several cameras | **Split** on the next alert: the ticket keeps one camera, each other camera gets its own new ticket (with a copy of the comments and screenshots about it), already-recovered cameras are marked Finished, and the old ticket gets a comment saying where each camera went. No ticket emails are sent for a split. |
| Location matches no store | Nothing written. IT gets an email: **"[360iQ alert not filed] …"** |

Tickets opened this way show **"360iQ Alerts (automatic)"** as the opener and carry `source: "360iq-alert"`. Emails about them go out through `/api/notify`, the same as every other ticket. Nothing is ever closed automatically.

## Who gets the emails

FixMi → Settings → Email → **Who gets what** → **DTiQ camera tickets**. With separate rules off, camera tickets follow the main table. With them on, they follow their own table, plus an "Also send camera emails to" list. **One person** sets a single person's camera emails. Emergency = whole store down, Normal = a single camera. This covers only tickets the alerts open, not camera tickets people type in.

## Filing an alert that only reached an inbox

Forward it from ITSupport@dossaniparadise.com to `dtiq-alerts@reply.dossaniparadise.com`. It is handled exactly like an alert from DTiQ. Forward older alerts first, so "back online" lands after "offline". Forwarding the same alert twice files it once. Only addresses in `DTIQ_ALERTS_FORWARDERS` (default: ITSupport) can do this.

## Files

| File | What it is |
|---|---|
| `lib/dtiq-alerts.js` | All the alert logic |
| `lib/dtiq-alerts-locations.js` | 360iQ location names that need to be mapped to a FixMi store by hand |
| `api/inbound.js` | One small block that hands 360iQ mail to the file above |
| `test/dtiq-alerts.test.js` | Tests. Run with `npm test`. |
| `test/fixtures/360iq-alert-back-online-denton.json` | A real alert as Postmark delivered it (Dec 18 2026) |

## Settings (Vercel → fixmi-notify → Settings → Environment Variables)

| Variable | Value |
|---|---|
| `DTIQ_ALERTS_ENABLED` | `1` = write tickets. Leave unset for **preview**: alerts are read and matched, and Vercel's logs show what *would* happen, but nothing is written and nobody is emailed. |
| `DTIQ_ALERTS_FALLBACK_TO` | Optional. Who gets the "not filed" email. Default `itsupport@dossaniparadise.com`. |
| `DTIQ_ALERTS_ON_RECOVERY` | Optional. `finished` (default) or `comment` to never change status. |
| `DTIQ_ALERTS_ADDRESS` / `DTIQ_ALERTS_SENDERS` / `DTIQ_ALERTS_FORWARDERS` | Optional. Defaults: `dtiq-alerts@reply.dossaniparadise.com` / `360iqsystem@dtiq.com` / `itsupport@dossaniparadise.com`. |

## Checking it

Vercel → fixmi-notify → Logs, search for `[dtiq-alerts]`. Each alert logs one line, for example:

```
[dtiq-alerts] PREVIEW offline → NEW ticket: 26183-IT-0013 Burger King #26183 Denton IT → Camera Back Office
```

To replay a real alert, use Postmark → FixMi → Default Inbound Stream → Activity → open the alert → **Retry**.
