# TableTrack 3.0

Restaurant operations on one shared database: guest QR ordering, kitchen tablet and read-only kitchen TV,
waiter pickup and verified delivery, manager operations, incidents, configuration and audit.

- **Server:** Node.js (≥ 22.13, tested on 24.19), no npm dependencies. SQLite through the built-in `node:sqlite`.
- **Clients:** plain browser pages served by the same server. Live updates via Server-Sent Events.
- **Language:** Indonesian UI, integer rupiah, Asia/Jakarta business dates.

## Screens

| Path | Who | Device |
|---|---|---|
| `/pesan?t=…&v=…&k=…` | Guests (from the table QR) | Phone |
| `/pelayan` | Waiters (managers too) | Phone or tablet |
| `/dapur` | Cooks (managers too) | Kitchen tablet |
| `/tv` | Nobody signs in — read-only | Kitchen TV, set up once with `/tv#setup=<token>` |
| `/manajer` | Managers, owner; cashier sees only orders & payments | Desktop / tablet |
| `/kasir` | Cashier (orders, bills, payment records); separate sign-in from `/manajer` | Cashier desk |

## Quick start (local test)

```bash
npm run setup
```
```bash
npm start
```
Open `http://127.0.0.1:8080`. `data/setup-links.txt` lists every table's QR link and delivery code and the
kitchen-TV setup links. Test staff accounts and PINs are in `config/restaurant.dev.json` (test values only).

Forgot PINs on a local install? `node scripts/reset-pins.js --config config/restaurant.dev.json` sets every
account back to the PINs in that file (add `--user <name>` for one account); the reset is recorded in the audit log.

A separate, clearly labelled demo restaurant: `npm run demo` then `npm run start:demo` (database `data/demo.db`).

```bash
npm test
```
runs 103 automated tests (pricing, cart, state machine, offline queue, API integration, full end-to-end
lifecycle with a server restart, hosting setup, shift risks, service recap, order guardian, kitchen flow, staff
tasks, operational insights, an end-to-end smart-operations scenario with a restart, and a peak-load run). `npm run audit:controls` checks that every
button in the UI is wired.

## During a shift

- **Unpaid bills from before midnight:** **Kasir / Manajer → Pesanan & bayar → Tagihan belum lunas** lists every
  table that still owes money, whatever day it was opened. The orders list below it has a date filter.
- **Long meals:** a table's session ends after **Batas lama sesi meja** (Manajer → Pengaturan). The waiter taps
  the table → **Perpanjang sesi** (1–4 hours): same session, same bill, guests keep ordering from the same phones.
- **Weak Wi-Fi:** offline banners show the time of the last server data. Anything not yet confirmed by the
  server is marked (“Menunggu kirim”, “Pesanan manual belum terkonfirmasi”, “Belum diterima server”) and is
  resent with the same request id, so it is never created twice.
- **No internet:** TableTrack runs on the local server; screens open in the system font without waiting.
- **Reviewing a shift or a field test:** **Manajer → Rekap layanan** (`GET /api/reports/service?date=&from=&to=`,
  managers only). For the orders sent in a day or shift window (a window may run past midnight): median / P90 /
  longest time and share within target for each step (sent → accepted → ready → picked up → delivered, and
  ready → delivered), the same per station, deliveries by code or manual, blocked wrong-table attempts, returns to
  the pass, sold-out follow-ups, incidents, table requests, and payments recorded per method. **Unduh CSV per item**
  gives one row per dish (semicolon-separated, UTF-8 with BOM for Excel); **Cetak** prints it without the menus.

## Smart Order Guardian (TableTrack 3.0, Milestone 1)

The server watches every dish after it is sent and raises a **task** the moment food risks being forgotten
(`server/services/guardian.js`, run by the 5-second ticker and inside every item change):

| Task | Raised when | Goes to | Ends |
|---|---|---|---|
| Terlambat diambil | Food ready at the pass longer than the pickup target (one task per table) | Waiters of the table's zone | By itself when the food is picked up |
| Terlambat diantar | Food carried longer than the delivery target | The waiter carrying it | By itself when delivery is confirmed |
| Item tertinggal | A dish still in the kitchen *n* minutes after the rest of its order was delivered (default 5) | Zone waiters | "Selesai…" with an outcome note, or by itself when ready |
| Laporan berulang | A table session reaches *n* missing-item reports (default 2) | Managers only | "Selesai" with an outcome note |

Tasks can be claimed (exclusive), released, reassigned / reprioritised / cancelled by a manager, and turn
urgent at twice the threshold unless a manager set the priority. One task per problem episode; every action is
idempotent, version-checked, audited and kept in `task_events` (append-only). API: `GET /api/tasks`,
`GET /api/tasks/:id`, `POST /api/tasks/:id/{claim,release,done,assign,priority,cancel}`.

Also new: "x of y items delivered" on the waiter's table sheet and the guest's order page, an honest guest delay
note (no invented times), delivery confirmation by scanning the table's signed QR (`table_qr`, needs HTTPS and
Chrome on Android; the typed code stays), a suggested action and last confirmed step on incidents, and the device
on every item step. Migration `002_guardian.sql` is additive and runs automatically on start.

## TableTrack 3.0 Smart Operations (Milestones 2–4)

All rule-based and explainable; every figure comes from recorded timestamps and events.

**Kitchen flow** (`server/services/kitchenflow.js`). Each dish not yet ready gets a priority score shown with its
reasons on the kitchen tablet and TV:
`score = w.age·t/T + w.risk·max(0,(t+d−T)/T) + w.queue·min(2, open/capacity) + w.dep·D`
(t = seconds since sent, T = station ready target, d = remaining preparation estimate, D = a later course of the same
table waits for it). Estimates: median start→ready of the last 14 days once 20 dishes exist, else the estimate set on
the menu item, else none (the risk term is then 0 and the screen says so). Weights are set in Pengaturan.
Station capacity (Meja & stasiun) gives load status (aman / hampir penuh / penuh); without it only the queue is shown.
Menu items can have a serving course (1 first, e.g. soup base; 2 after; none = independent) and "cepat dingin" to
suggest waiting for earlier courses — a suggestion only, never a block. A cook's pin (☆) keeps a ticket on top and
is never reordered by the score. `POST /api/kitchen/pin`. Kitchen alerts are computed and deduplicated; a full
station raises a manager task, a dish predicted to miss its target raises a delay-risk task for zone waiters.

**Staff task engine** (`server/services/guardian.js`). One task model for exceptions (overdue pickup/delivery,
dish left behind, delay risk, full station, repeated missing reports) and mirrored work (guest requests, sold-out
follow-ups, tables to clean, missing-item checks — finishing the task performs the existing action and vice versa).
Recommended person by role, zone, open tasks, online status (a device seen in the last 2 minutes) and the per-staff
limit; never by location. Actions: claim, release, ack ("Oke"), done, escalate to managers, and for managers assign,
priority, cancel — all version-checked, idempotent, audited, in `task_events`. `GET /api/staff/workload`.

**Operational intelligence** (`server/services/insights.js`, Manajer → Wawasan). For a date range and optional
shift hours (may cross midnight): median, average, P90 and target compliance per step (sent→accepted→started→ready→
picked up→delivered), where time past target accumulates, trends by hour, day, station and menu item, supporting
facts, and rule-based recommendations (fact · possible factors · suggestion · data sufficiency) stored per window
with a status history (`ops_recommendations`). Interventions record a change and compare the chosen metric on equal
windows before and after, refusing below 20 samples a side and never claiming causation. APIs: `GET /api/insights`,
`POST /api/insights/recommendations/:id/{ack,dismiss,act}`, `GET|POST /api/interventions`, `POST /api/interventions/:id/end`.

Migration `003_smart_ops.sql` is additive and runs automatically on start.

**One computer, many screens:** a browser keeps at most 6 connections per host name and every TableTrack screen
keeps one open for live updates. Keep at most 5 TableTrack tabs per browser and host name (the launcher opens the
guest menu on `127.0.0.1` for this reason), or put HTTPS/HTTP-2 in front.

## Deploying in a restaurant

1. **Configure.** Copy `config/restaurant.dev.json` to e.g. `config/restaurant.json`. Set the restaurant name,
   floors/zones/tables, kitchen stations, menu, base prices and option price adjustments, and staff accounts
   with *new* PINs. Leave service charge and tax at 0 in the file; set the real rates in
   **Manajer → Pengaturan** (TableTrack never guesses tax rates).
2. **Create the database** (refuses to overwrite an existing one):
   ```bash
   node scripts/seed.js --config config/restaurant.json --db data/tabletrack.db
   ```
3. **Run the server on the restaurant network**:
   ```bash
   node server/index.js --db data/tabletrack.db --host 0.0.0.0 --port 8080
   ```
   Run it as a service (systemd on Linux, NSSM / Task Scheduler on Windows) so it restarts after power loss.
4. **Put HTTPS in front** (Caddy or nginx as a reverse proxy with a certificate). Staff and guest tokens travel
   in request headers; without TLS anyone on the Wi-Fi can read them. Disable proxy buffering for
   `/api/stream` (nginx: `proxy_buffering off;`) so live updates are not delayed.
5. **Print table QR codes.** For every line in `data/setup-links.txt`, make a QR code of
   `https://<your-host>` + the `/pesan?...` link, and print the 4-character *kode antar* on the table card.
   (TableTrack does not generate QR images.) Rotating a table's code in **Manajer → Meja & stasiun** invalidates
   the old QR and code.
6. **Kitchen TVs.** Open each `/tv#setup=…` link once on its TV. New TV links: **Manajer → Staf & perangkat**.
7. **Back up** `data/tabletrack.db` daily (stop the server and copy the file, or use `sqlite3 data/tabletrack.db ".backup backup.db"`).
   The database runs in WAL mode; copy `-wal`/`-shm` files too if copying while running.

## Hosting on the internet (and linking from a Wix site)

Wix sites cannot run TableTrack's server, so the server runs on a host that supports Node.js or Docker,
and the Wix site links to it. Files for this are included: `Dockerfile`, `.dockerignore`, `render.yaml`.

1. **Get the code to the host.** Put the contents of this folder (without `data/`) in a GitHub repository,
   or use your host's own upload/CLI.
2. **Create the service** from the `Dockerfile` (Render: *New → Blueprint* picks up `render.yaml`).
   Give it a **persistent disk/volume mounted at `/data`**: without one, every restart or redeploy starts
   with an empty restaurant. Persistent storage is usually a paid feature; check your host's pricing.
3. **Set `OWNER_PIN`** (6 digits) in the host's environment settings. On the first start the server creates
   the restaurant from `config/restaurant.dev.json`; only the `owner` account can sign in (with `OWNER_PIN`).
   All other accounts get random PINs; set real ones in **Manajer → Staf & perangkat**. The test PINs in the
   config file never work on a hosted server.
4. **Configure** menu, prices, tables, tax and service in **Manajer**, print the table QR codes from
   **Manajer → Meja & stasiun** (links start with your host's `https://` address), and create kitchen-TV links
   in **Manajer → Staf & perangkat**.
5. **Link from Wix.** In the Wix Editor add a button such as “Staf TableTrack” linking to
   `https://<your-host>/`. Customers do not order from the website: they scan the QR code on their table,
   which only works after a waiter opens that table.

The image sets `HOST=0.0.0.0`, `TRUST_PROXY=1` (client addresses from the host's proxy, for rate limits),
`TABLETRACK_DB=/data/tabletrack.db` and `TABLETRACK_AUTO_SETUP=1`.

On Windows PowerShell, if `npm start` says running scripts is disabled, use `npm.cmd start` or
`node server/index.js` instead.

## What TableTrack does not do

It does not process payments: cashiers record payments received through cash, EDC, external QRIS or transfer,
and voiding a payment record needs a manager PIN. There is no inventory, analytics module, receipt printer,
or camera QR scanning (waiters type the table's delivery code). See `docs/REPORT.md` for the full list of
limitations and test results.
