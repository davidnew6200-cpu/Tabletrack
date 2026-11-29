# TableTrack 2.1 — Functional repair report

Date: 2026-10-16. Everything below refers to code in this folder (`app/`). Test results are only those
actually executed in this session.

## 1. Bug audit — original problems and root causes

The only TableTrack code on this machine was the approved design canvas (`canvas/project/*.dc.html`,
30 artboards). Inspection showed it was a set of static mockups, not an application:

| Reported bug | What the source showed | Root cause |
|---|---|---|
| Cart already has items on first open | `C2-Menu` hard-codes rows with `qty: 1` and `qty: 3` and a footer “4 item · Rp 52.000” | Sample values written into the screen's `renderVals()`; no cart state existed |
| Upsize does not change price | `C3-Detail` radio buttons have no handler; button text is the fixed string “Tambah ke keranjang · Rp 48.000” | No pricing logic and no event handling |
| Payment shows template items | `C4-Tinjau` lists fixed lines (Beef Slice, Vegetable Platter, Iced Tea ×3) and fixed “Biaya layanan 5%” / “PB1 10%” | Hard-coded sample order and invented tax/service rates |
| Buttons do nothing | 86 buttons across the artboards, 0 event handlers; `<a>` tags only jumped between mockups | Design prototype, never connected to logic |
| Kitchen actions do not work | `K2-Tablet-Kontrol` buttons without handlers; timers are fixed text (“9:33”) | No backend, no item states |
| Screens disagree / nothing persists | Every artboard has its own literal data and a “DATA SIMULASI” badge | No shared data source, no database, no API |

Conclusion: the reported bugs could not be patched in place because there was no application logic to
repair. The minimum backend and real client logic were built behind the approved visual design (colours,
typography, layouts and wording from the canvas and `dev/tokens.json`).

## 2. Code changes

| Area | Files |
|---|---|
| Shared logic (server and browser) | `shared/pricing.js` (integer rupiah, FIXED/PERCENT options, half-up rounding, bills), `shared/model.js` (item state machine, labels, lateness), `shared/cart.js` (cart), `shared/queue.js` (offline action queue) |
| Server | `server/app.js` (routes, auth, idempotency, rate limits, CSP, static files), `server/index.js`, `server/db.js`, `server/http.js`, `server/events.js` (outbox + SSE), `server/auth.js`, `server/core.js`, `server/ticker.js` |
| Services | `server/services/orders.js`, `items.js`, `tables.js`, `incidents.js`, `views.js`, `admin.js`, `access.js` |
| Database | `server/migrations/001_init.sql` |
| Screens | `public/guest.html` + `js/guest.js`, `public/kitchen.html` + `js/kitchen.js`, `public/kds.html` + `js/kds.js`, `public/waiter.html` + `js/waiter.js`, `public/manager.html` + `js/manager.js`, `public/index.html`, `public/js/lib.js`, `public/css/*.css` |
| Setup & tooling | `scripts/seed.js`, `config/restaurant.dev.json`, `scripts/audit-controls.js`, `package.json` |
| Tests | `tests/pricing.test.js`, `tests/cart.test.js`, `tests/model.test.js`, `tests/api.test.js`, `tests/e2e.test.js`, `tests/helpers.js` |

Fixes made during browser testing: detail-sheet price/button updater targeted a missing element (price did
not refresh); guest order lines showed Rp 0 (view omitted line totals); cart bar hidden under the tab bar;
kitchen remembered the previous cook's station group after “Ganti pengguna”; cooks were offered buttons for
other stations (now view-only); first request after a server restart failed on a stale keep-alive socket
(server now closes idle connections on shutdown; clients retry once with the same request id).

## 3. Functional changes

- **Cart** starts empty for every table session (stored per session id), changes only through “Tambah ke
  keranjang”, + / −, Ubah (options, note, quantity), Hapus and Kosongkan (with confirmation). Identical lines
  merge. Sold-out or changed items are flagged and block submission.
- **Pricing**: base price + option adjustments (`NONE`, `FIXED` rupiah, `PERCENT` in basis points of the
  base price, half-up, optional rounding unit). Example verified: Beef Slice 48.000; Large +50% → 72.000;
  ×2 → 144.000; back to Regular ×2 → 96.000. The server re-prices every order; if the price the guest saw
  differs, the order is refused with the new quote (`CART_CHANGED`). Confirmed orders keep a price and
  tax-rate snapshot. Service charge and tax are 0 until a manager sets them.
- **Submission**: one request id per submit (Idempotency-Key), stored before sending; retries reuse it; the
  page can ask the server whether a lost request was accepted; same lines within 2 minutes need explicit
  confirmation. Orders get a real number (`TT-0001`, per business day).
- **Kitchen tablet**: Terima, Terima & mulai, Mulai masak, Tandai siap, Koreksi (with reason), item not
  available (this order or whole menu, partial quantity, reasons), problem report, call manager, menu
  availability switch; station tabs and group selector filter real data; live timers from server timestamps;
  cooks act only on their stations.
- **Kitchen TV**: read-only (no controls), device token, disconnection banner, late highlighting.
- **Waiter**: pickup at the pass (second waiter is told who took it), delivery verification by the table's
  code (wrong table blocked and audited), manual verification with reason + PIN, return to pass, guest
  requests (acknowledge / done), unavailable-item follow-ups, open/close/clean tables, assisted orders,
  zone/all scope, offline queue for code-verified deliveries and requests, sync status.
- **Manager**: KPIs with written definitions from live data; station, table and device status; incidents
  (acknowledge, assign, escalate, resolve with decision and note, reopen, notes, item history, void/dispute
  decisions with PIN); orders and per-table bills; manual payment records (reference required for
  non-cash, void with reason + PIN); menu, prices, option groups/options, availability, station routing;
  tables (QR link, delivery code, rotate code); stations; staff (owner-only for manager accounts) and
  devices (kitchen-TV links, revoke); settings (charges, rounding, targets, cleaning, session limit); audit log.
- **Cashier role**: sees only orders, bills and payment recording.
- **Demo mode**: separate database, restaurant name suffixed “(DEMO)”, purple “MODE DEMO” banner on every
  screen; no sample transactions are inserted anywhere.

## 4. Database changes

New SQLite schema (`001_init.sql`): restaurants (settings, charges flag, targets, QR secret), floors, zones,
dining_tables (occupancy, QR version, delivery code), stations, menu_categories, menu_items, option_groups,
options, staff (PIN hash, lockout), devices, auth_sessions, table_sessions (one open per table),
guest_tokens, orders (request id unique per session, rate snapshot), order_items (price/option snapshot,
state, version, timestamps, CHECK constraints for step order), item_events, deliveries,
assistance_requests, incidents (one open per subject), incident_events, payments, idempotency_keys,
audit_log, outbox. History tables are append-only (triggers). Money is integer rupiah; rates are basis points.

## 5. Test results (executed in this session)

**Automated — `npm test`: 103 passed, 0 failed** (Node 24.19.0, Windows 11; re-run 21 Nov 2026 after
TableTrack 3.0 milestones 2–4 in section 5d. Since the first count of 67: `hosting.test.js` (3), `shift.test.js` (4),
`report.test.js` (3), `guardian.test.js` (9), `kitchenflow.test.js` (6), `staff.test.js` (5), `insights.test.js` (4),
`smartops.test.js` (2)).

| Group | Covered by | Result |
|---|---|---|
| A1–A3 | `cart.test.js`, `api.test.js` | Pass |
| B1–B6 | `pricing.test.js`, `cart.test.js` | Pass |
| C1–C4 (incl. tampered price, invalid carts, session isolation, forged QR) | `cart.test.js`, `api.test.js` | Pass |
| D1–D5 (routing, accept, start, ready, unavailable → incident, station scope, TV read-only, problem report) | `api.test.js` | Pass |
| E1–E3 (pickup conflict, delivery, wrong table, manual PIN) | `api.test.js` | Pass |
| F1, F2, F5 (5 concurrent submits = 1 order, lost response retry, conflicting cooks) | `api.test.js` | Pass |
| F3 (queue keeps ids across reload, sends once, in order) | `model.test.js` | Pass |
| F4 | `api.test.js` | Pass |
| G (4 independent sessions, live events, full server restart, payment, close table) | `e2e.test.js` | Pass |
| Delay incidents, device disconnect/recovery, assisted order, roles, PIN lockout, charges snapshot, price change | `api.test.js`, `e2e.test.js` | Pass |

**Browser — built-in Chromium pane, server on localhost, real clicks/typing:**

| Test | Result |
|---|---|
| A1 new session: “Keranjang kosong · Rp 0”, no cart storage | Pass |
| A2 open Beef Slice, change size/qty, go back → still empty | Pass |
| B1–B4 in detail sheet: 48.000 → 72.000 → 144.000 → 96.000 | Pass |
| B6 edit line in cart (Large ×2 → Regular) → 96.000 | Pass |
| C1 only Beef Slice in cart; C2 remove → empty, Rp 0 | Pass |
| C3 submit Beef Slice Large ×2 + Iced Tea → TT-0001, Rp 152.000, no tax lines | Pass |
| D1 beef → DAGING (Dapur Panas), tea → MINUMAN (Bar), soup → KUAH | Pass |
| D2–D4 Terima / Mulai masak / Tandai siap (two cooks, two station groups) | Pass |
| Cook on wrong station refused with message (now shown as view-only) | Pass |
| D5 item not available → INS-004, guest sees “Tidak tersedia · Tidak ditagih” live, waiter follow-up | Pass |
| E1 pickup → leaves “Ambil”, appears in “Antar” | Pass |
| E3 table 3's code at table 12 → “SALAH MEJA … milik Meja 3” | Pass |
| E2 correct code → delivered; guest phone shows “Sudah diantar” | Pass |
| G17 manager KPIs from real data; G18–19 server restarted, all four screens reload with the same state | Pass |
| Kitchen TV setup link, 0 buttons, live order with note | Pass |
| Manual payment: EDC without reference refused; cash recorded → “Lunas” | Pass |
| Close table → guest phone switches to closed summary; clean → reopen → new guests start empty | Pass |
| Incident acknowledge → resolve with decision/note | Pass |
| Manager sets 5% service / 10% tax → guest cart shows Rp 28.000 + 1.400 + 2.940 = 32.340 | Pass |
| F3 server stopped during delivery → “Menunggu kirim”; server restarted → sent once (1 DELIVERED event, 1 audit row) | Pass |
| Dead-control audit: all 8 manager sections, 4 waiter panes rendered with 0 unwired buttons and no JS errors; static audit of all screens clean | Pass |

**Not tested:** real phones and tablets, iOS Safari and Firefox, several physical devices over restaurant
Wi-Fi, HTTPS/reverse-proxy deployment, load beyond one process, the ticker over hours of service, printing,
backup/restore, screen readers. B5 with a priced modifier was tested in unit tests only (the dev menu has
no priced modifier); F1/F2/F5 were tested at API level, not by clicking in two browsers.

## 5a. Shift-risk update (20 Nov 2026)

Three risks that could stop a real shift, fixed and tested:

| Risk | Change | Tests |
|---|---|---|
| A table seated before midnight disappears from the cashier's list (orders are listed per business date) | `GET /api/bills/open` (cashier, manager, owner) lists every session with money still due, any date; shown as **Tagihan belum lunas** above the orders list; the orders list gained a date filter | `shift.test.js` 1; browser |
| The session limit (`session_max_hours`) ends long meals; reopening would start a second bill | `POST /api/tables/:id/extend` `{hours: 1–6}` (waiter, manager) extends the *same* session, reactivates it if expired, extends guest tokens, resolves the SESSION_EXPIRED incident (`SESI_DIPERPANJANG`). Guests rescanning an expired table get `SESSION_EXPIRED` and their phone retries every 20 s keeping the cart. Waiter board flags < 30 min left and expired sessions | `shift.test.js` 2; browser |
| Staff cannot tell what the server received when the connection drops | Waiter manual orders keep a stable request id in localStorage until the server answers; an unanswered one shows as “Pesanan manual belum terkonfirmasi” with *Kirim ulang / cek* (same id, so never a second order). Queued requests/follow-ups show “Menunggu kirim — belum diterima server”. Offline banners on waiter and kitchen screens show the time of the last server data. Guest phone shows an unconfirmed order as “Belum diterima server” | `shift.test.js` 4; browser |

Found while testing:
- **Order numbers could repeat** (`UNIQUE constraint failed … display_no`, HTTP 500) when an order's business
  date differed from the count. Numbers now follow the highest number already issued that day (`core.js`);
  incident numbers likewise. `shift.test.js` 3.
- **Screens waited for Google Fonts.** Without internet the render-blocking font stylesheet held pages at
  “Memuat…” until DNS failed. The font is now injected from `lib.js` without blocking; screens open at once
  in the system font.

Browser check of the update (temporary copy of the app, headless Chrome, no internet): 16/16 passed —
yesterday's unpaid table on the cashier list, guest phone “sesi habis” then recovering by itself after the
waiter extends with the same bill, unsent manual order shown as unconfirmed, resent twice → exactly one order,
kitchen “Terputus dari server” banner with the last-data time.

**Not yet tested in the field:** a full service with the restaurant team (time from ready to delivered,
wrong-table attempts, how often staff check status by hand, whether typing table codes is acceptable), the
restaurant's internet down, one device losing Wi-Fi, and the TableTrack computer switched off mid-service.

## 5b. Service recap for field tests (21 Nov 2026)

`server/services/reports.js`, `GET /api/reports/service?date=YYYY-MM-DD&from=HH:MM&to=HH:MM` (manager, owner),
shown as **Manajer → Rekap layanan**. Read-only; computed from `order_items` timestamps, `deliveries`,
`item_events`, `audit_log` (`delivery.mismatch`), `incidents`, `assistance_requests` and `payments`.

- Window: business date in the restaurant timezone, optional HH:MM–HH:MM; an end at or before the start runs
  past midnight. Items are those of orders *sent* in the window; deliveries, wrong-table attempts, returns,
  incidents, requests and payments count by when they happened.
- Per step (sent → accepted, accepted → ready, ready → picked up, picked up → delivered, ready → delivered,
  sent → delivered): n, median, P90 (nearest rank), max, and share within target (ack / station ready /
  pickup / delivery; ready → delivered against pickup + delivery). The same per station.
- After a return to the pass, `picked_up_at` is the later pickup; `ready_at` keeps the first ready time.
- Payments per method exclude voided records. "Bills of tables served" sums whole session bills of sessions with
  an order in the window (a session's earlier orders included).
- Client: CSV per item (semicolon, UTF-8 BOM), print stylesheet, filter not refreshed by live events.

Tests: `report.test.js` — exact step arithmetic with fixed timestamps (medians 45 / 330 / 285 / 120 / 405 s,
P90, targets), wrong-table attempt with waiter and tables, sold-out follow-up, request, payments per method,
past-midnight window, invalid input, cashier and waiter refused. Browser (temporary copy, headless Chrome):
17/17 — simulated service on four tables, KPI values, mismatch row, payments per method, CSV rows and BOM,
print view hides navigation, a 17:00–02:00 window on another day, no script errors.

A field-test sheet (scenario, connection tests, observer tallies, staff questions, decision criteria) was
prepared separately as a shared document; it maps each observer measure to the matching recap figure.

## 5c. TableTrack 3.0 Milestone 1 — Smart Order Guardian (21 Nov 2026)

New: `server/services/guardian.js`, migration `002_guardian.sql` (tables `tasks`, `task_events`; columns
`item_events.device_id`, `deliveries.code_source`, `restaurants.straggler_sec`, `missing_repeat_threshold`),
task routes in `app.js`, tasks in the waiter board and manager overview, completion in the table sheet and
guest view, `table_qr` delivery verification, suggested action / last confirmed step / related tasks on
incidents, guardian settings. The session-expired incident text now points to Perpanjang sesi.

Design rules: tasks only for exceptions (no extra step on the normal path); pickup and delivery tasks are per
table (and carrier) and close only when the food moves — they cannot be ticked off by hand; one task per
problem episode (unique `subject_key`), so scans and retries never duplicate; claims are exclusive and
version-checked; a manager's priority is never overridden by the escalation rule.

Tests: `guardian.test.js` (9) — forgotten food (scenario 3), left-behind dish with escalation and manager
priority, competing claims (5), manager reassignment (7), repeated missing reports, wrong-table and forged QR (4),
completion and guest delay note, settings validation, migration of a 2.1 database. Browser (temporary copy,
headless Chrome, short targets): 21/21. A copy of the live database was upgraded with identical row counts,
payment total and `integrity_check = ok`.

Not built: Milestones 2–5 (kitchen priority, staff recommendations, root-cause trends, integrated dashboard).
Camera scanning needs HTTPS on the LAN. Plan, gap analysis and full verification report: the shared
"TableTrack 3.0 Smart Operations Plan" document.

## 5d. TableTrack 3.0 Milestones 2–4 — Kitchen Flow, Staff Task Engine, Operational Intelligence (21 Nov 2026)

New: `kitchenflow.js` (estimates, station load, priority score with reasons, courses, pins, alerts),
`guardian.js` extended into the task engine (delay-risk and full-station tasks, mirrored request / sold-out /
cleaning / missing-item tasks, ack, escalate, recommendations, workload), `insights.js` (stage analytics,
bottleneck, trends, evidence, stored recommendations, interventions). Migration `003_smart_ops.sql` (station
capacity; menu prep estimate, course, hold flag; ticket pins; priority weights; task limit; `ops_recommendations`,
`ops_recommendation_events` append-only, `interventions`; indexes). `002_guardian.sql` was widened (task kinds,
station/source ids, acknowledged/escalated timestamps) before it was applied to any restaurant database.
UI: kitchen tablet (load strip, alerts, priority line, pin), kitchen TV (load, PRIORITAS / TUNGGU / ★), waiter
(Oke, escalate, recommended badge), manager (Perlu perhatian, station load, one-tap assign, Tugas & staf, Wawasan,
editor fields, weights and limit in Pengaturan).

Tests: `kitchenflow.test.js` (formula to the decimal, estimates history/configured/none, courses, pins, congestion
with overload and delay-risk tasks, simultaneous orders), `staff.test.js` (mirroring both ways, recommendations and
limit, ack, escalation, workload, unauthorized actions, idempotent retry and stale version), `insights.test.js`
(stage stats, bottleneck, stored recommendations with history, interventions incl. thin-data and improved cases,
midnight shifts, incident counts, permissions), `smartops.test.js` (end-to-end scenario across all modules with a
server restart; peak load: 9 tables × 3 rounds with screens refreshing, p95 under 50 ms, guardian scan about 6 ms on
this laptop). Browser (temporary copy, headless Chrome): 25/25, plus the earlier guardian 21/21 and recap 17/17
re-run. A copy of the live database was upgraded through 002 and 003 with identical row counts, payment total and
`integrity_check = ok`.

Found and documented: a browser allows 6 connections per host; six TableTrack screens in one browser would leave
none for requests. The launcher now opens the guest menu on 127.0.0.1.

Not done: real devices, iOS Safari/Firefox, several devices on restaurant Wi-Fi, HTTPS, a live field test, a
database-restore drill, network-failure tests of the task screens in a real browser.

## 6. Remaining limitations

- Not production-ready until deployed behind HTTPS, tested on the restaurant's real devices and network,
  staff PINs replaced, real tax/service rates configured, and backups scheduled.
- No payment processing, inventory, analytics (the design's M3 screen is not built and not shown),
  receipt/kitchen printers, QR image generation or camera scanning (delivery codes are typed).
- Single server process with SQLite: fine for one restaurant; not built for multi-branch or high availability.
- Tokens are stored in the browser's localStorage; a shared browser profile shares sign-ins per screen.
  A device's recorded type follows the last role that signed in on it.
- Live updates require the server; when offline, staff screens show an offline banner with the last-data
  time, pickups, table opening and session extension are blocked, code-verified deliveries and request
  updates are queued, and an unanswered manual order is held for a safe resend.
- Not connected to the restaurant's POS (e.g. Quinos): sales entered in both systems are entered twice.
  No end-of-shift cash closing per cashier yet; the service recap lists payments recorded per method for a
  chosen window, for comparison with the POS by hand.
- Times on screens use the device's time zone; business dates use the restaurant time zone.
- Fonts load from Google Fonts in the background; without internet the system font is used and nothing waits.

## 7. Deployment instructions

See `README.md` → “Deploying in a restaurant” (configure, create database, run as a service on
`--host 0.0.0.0`, HTTPS reverse proxy with buffering off for `/api/stream`, print QR + delivery codes,
set up kitchen TVs, daily backups).

## 8. Final functional audit

| Screen | Component | Expected action | Actual implementation | Test result | Status |
|---|---|---|---|---|---|
| Guest | Cart on first open | Empty, Rp 0 | Per-session cart, no sample data | Browser + unit | Working |
| Guest | Category chips / search | Filter menu | Client filter over server menu | Browser (render) | Working |
| Guest | Detail: size/options | Price updates | Shared pricing module, live total | Browser B1–B4 | Working |
| Guest | Qty stepper, note | Change draft | Draft state, 1–20, 100 chars | Browser | Working |
| Guest | Tambah ke keranjang | Add exact selection | `Cart.add` (merges identical) | Browser C1 | Working |
| Guest | Cart +/−/Ubah/Hapus/Kosongkan | Edit cart | `Cart` methods, confirm on clear | Browser B6, C2 | Working |
| Guest | Kirim ke dapur | Create real order | POST with request id, server pricing | Browser C3, API F1/F2 | Working |
| Guest | Price/stock changed | Ask approval | `CART_CHANGED` notice, re-priced cart | API | Working |
| Guest | Pesanan saya | Live status | SSE + refetch | Browser G16 | Working |
| Guest | Batalkan item / Belum diterima? | Cancel / dispute | Server-checked transitions | API | Working |
| Guest | Bantuan buttons | Notify waiter | Assistance requests, de-duplicated | API | Working |
| Guest | Payment | — | Bill shown; payment at cashier only | Browser | Working (no gateway by design) |
| Kitchen tablet | Terima / Terima & mulai / Mulai masak / Tandai siap | Change item state | `/api/kitchen/act`, versioned | Browser D2–D4, API F5 | Working |
| Kitchen tablet | Koreksi | Ready → Preparing | Reason required | API (transition) | Working |
| Kitchen tablet | ⋯ → Item tidak tersedia | Incident + guest/waiter update | `/api/kitchen/unavailable` | Browser D5 | Working |
| Kitchen tablet | Laporkan masalah / Panggil manajer | Incident | Real incidents, de-duplicated call | API | Working |
| Kitchen tablet | Ketersediaan menu | Toggle availability | Own stations only | API | Working |
| Kitchen tablet | Station tabs / group | Filter | Server-side filter | Browser | Working |
| Kitchen TV | Board | Read-only display | Device token, no controls | Browser | Working |
| Waiter | Konfirmasi ambil | Picked up | Online only, conflict names holder | Browser E1, API | Working |
| Waiter | Verifikasi antar | Delivered if code matches | Code or manual (reason + PIN) | Browser E2/E3 | Working |
| Waiter | Kembalikan ke pass | Picked up → Ready | Reason required | API | Working |
| Waiter | Requests / follow-ups / reports | Acknowledge, complete | Queued when offline | Browser | Working |
| Waiter | Tables: buka / tutup / dibersihkan | Session lifecycle | Close blocked if unpaid/active; manager override + PIN | Browser | Working |
| Waiter | Pesanan manual | Staff order | `/api/staff-orders` | API | Working |
| Waiter | Offline sync | No loss, no duplicates | Persistent queue with request ids | Browser F3 | Working |
| Manager | KPIs | Real numbers with definitions | Computed from item/order rows | Browser G17 | Working |
| Manager | Incidents | Acknowledge/assign/escalate/resolve | Versioned, audited | Browser + API | Working |
| Manager | Orders & bills, payments | Record manual payments | Reference rules, void with PIN | Browser | Working |
| Manager | Rekap layanan | Step times, accuracy, problems, payments for a day/shift; CSV; print | Read-only report from recorded timestamps | `report.test.js` + browser 17/17 | Working |
| Manager / Waiter | Guardian tasks | Raise, claim, release, finish, reassign, prioritise, cancel | `guardian.js`, versioned, audited, `task_events` | `guardian.test.js` + browser 21/21 | Working, not field-tested |
| Kitchen / TV | Priority, load, courses, pins, alerts | Explainable order of tickets; cook pin wins | `kitchenflow.js`, score shown with reasons | `kitchenflow.test.js` + browser | Working, not field-tested |
| Manager / Waiter | Staff task engine | Mirrored work, recommendations, ack, escalate, workload | `guardian.js`, `GET /api/staff/workload` | `staff.test.js` + browser | Working, not field-tested |
| Manager | Wawasan | Stage analytics, bottleneck, trends, recommendations, interventions | `insights.js`, stored recommendations | `insights.test.js` + browser | Working; needs real history to be useful |
| Waiter | QR delivery check | Scan the table's signed QR | `table_qr` verified against the current link | API test; camera path not testable here (no HTTPS / BarcodeDetector) | Working server-side; camera needs HTTPS |
| Manager | Menu, prices, options, routing | Configure | Validated, audited, new orders only | API (price change) | Working |
| Manager | Tables, stations, staff, devices | Configure | Validated, audited | Rendered, API (roles) | Working, lightly tested |
| Manager | Settings | Charges, targets | Snapshot per order | Browser + API | Working |
| Manager | Audit log | History | Append-only log, prefix filter | Browser (render) | Working |
| Manager | Analytics (design M3) | Reports | Not built | — | Not implemented (hidden) |
