-- TableTrack 2.1 schema (SQLite via node:sqlite). Times are epoch milliseconds from the server clock.
-- Money is integer rupiah. Rates are integer basis points (500 = 5%).

CREATE TABLE restaurants (
  id                   TEXT PRIMARY KEY,
  name                 TEXT NOT NULL,
  timezone             TEXT NOT NULL DEFAULT 'Asia/Jakarta',
  mode                 TEXT NOT NULL DEFAULT 'LIVE' CHECK (mode IN ('LIVE', 'DEMO')),
  service_bp           INTEGER NOT NULL DEFAULT 0 CHECK (service_bp BETWEEN 0 AND 5000),
  tax_bp               INTEGER NOT NULL DEFAULT 0 CHECK (tax_bp BETWEEN 0 AND 5000),
  tax_on_service       INTEGER NOT NULL DEFAULT 1 CHECK (tax_on_service IN (0, 1)),
  charges_configured   INTEGER NOT NULL DEFAULT 0 CHECK (charges_configured IN (0, 1)),
  rounding_unit        INTEGER NOT NULL DEFAULT 1 CHECK (rounding_unit IN (1, 100, 500, 1000)),
  ack_target_sec       INTEGER NOT NULL DEFAULT 120 CHECK (ack_target_sec > 0),
  pickup_target_sec    INTEGER NOT NULL DEFAULT 180 CHECK (pickup_target_sec > 0),
  delivery_target_sec  INTEGER NOT NULL DEFAULT 180 CHECK (delivery_target_sec > 0),
  delay_incident_sec   INTEGER NOT NULL DEFAULT 180 CHECK (delay_incident_sec > 0),
  cleaning_enabled     INTEGER NOT NULL DEFAULT 1 CHECK (cleaning_enabled IN (0, 1)),
  session_max_hours    INTEGER NOT NULL DEFAULT 6 CHECK (session_max_hours BETWEEN 1 AND 24),
  qr_secret            TEXT NOT NULL,
  created_at           INTEGER NOT NULL
);

CREATE TABLE floors (
  id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), name TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE zones (
  id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), floor_id TEXT NOT NULL REFERENCES floors(id), name TEXT NOT NULL
);

CREATE TABLE dining_tables (
  id                   TEXT PRIMARY KEY,
  restaurant_id        TEXT NOT NULL REFERENCES restaurants(id),
  floor_id             TEXT NOT NULL REFERENCES floors(id),
  zone_id              TEXT REFERENCES zones(id),
  label                TEXT NOT NULL,
  seats                INTEGER NOT NULL DEFAULT 4 CHECK (seats > 0),
  occupancy            TEXT NOT NULL DEFAULT 'VACANT' CHECK (occupancy IN ('VACANT', 'OCCUPIED', 'CLEANING', 'RESERVED', 'OUT_OF_SERVICE')),
  occupancy_changed_at INTEGER NOT NULL,
  occupancy_changed_by TEXT,
  qr_version           INTEGER NOT NULL DEFAULT 1,
  verify_code          TEXT NOT NULL,
  active               INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  sort                 INTEGER NOT NULL DEFAULT 0,
  version              INTEGER NOT NULL DEFAULT 0,
  UNIQUE (restaurant_id, label)
);

CREATE TABLE stations (
  id               TEXT PRIMARY KEY,
  restaurant_id    TEXT NOT NULL REFERENCES restaurants(id),
  code             TEXT NOT NULL,
  name             TEXT NOT NULL,
  display_group    TEXT NOT NULL,
  ready_target_sec INTEGER NOT NULL CHECK (ready_target_sec > 0),
  sort             INTEGER NOT NULL DEFAULT 0,
  active           INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  UNIQUE (restaurant_id, code)
);

CREATE TABLE menu_categories (
  id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), name TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE menu_items (
  id                TEXT PRIMARY KEY,
  restaurant_id     TEXT NOT NULL REFERENCES restaurants(id),
  category_id       TEXT NOT NULL REFERENCES menu_categories(id),
  station_id        TEXT NOT NULL REFERENCES stations(id),
  name              TEXT NOT NULL,
  description       TEXT NOT NULL DEFAULT '',
  base_price        INTEGER NOT NULL CHECK (base_price >= 0),
  image_url         TEXT,
  tag               TEXT,
  available         INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0, 1)),
  unavailable_since INTEGER,
  unavailable_by    TEXT,
  active            INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  sort              INTEGER NOT NULL DEFAULT 0,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE option_groups (
  id           TEXT PRIMARY KEY,
  menu_item_id TEXT NOT NULL REFERENCES menu_items(id),
  name         TEXT NOT NULL,
  min_select   INTEGER NOT NULL DEFAULT 0 CHECK (min_select >= 0),
  max_select   INTEGER NOT NULL DEFAULT 1 CHECK (max_select >= 1),
  sort         INTEGER NOT NULL DEFAULT 0,
  CHECK (min_select <= max_select)
);

CREATE TABLE options (
  id               TEXT PRIMARY KEY,
  group_id         TEXT NOT NULL REFERENCES option_groups(id),
  name             TEXT NOT NULL,
  adjustment_type  TEXT NOT NULL DEFAULT 'NONE' CHECK (adjustment_type IN ('NONE', 'FIXED', 'PERCENT')),
  adjustment_value INTEGER NOT NULL DEFAULT 0 CHECK (adjustment_value >= 0),
  is_default       INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  active           INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  sort             INTEGER NOT NULL DEFAULT 0,
  CHECK (adjustment_type <> 'NONE' OR adjustment_value = 0),
  CHECK (adjustment_type <> 'PERCENT' OR adjustment_value <= 20000)
);

CREATE TABLE staff (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  username      TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('WAITER', 'COOK', 'CASHIER', 'MANAGER', 'OWNER')),
  pin_hash      TEXT NOT NULL,
  failed_pins   INTEGER NOT NULL DEFAULT 0,
  locked_until  INTEGER,
  zone_id       TEXT REFERENCES zones(id),
  stations      TEXT,                       -- comma-separated station codes a cook may control; NULL = all
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at    INTEGER NOT NULL,
  UNIQUE (restaurant_id, username)
);

CREATE TABLE devices (
  id             TEXT PRIMARY KEY,
  restaurant_id  TEXT NOT NULL REFERENCES restaurants(id),
  device_key     TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('KDS_TV', 'KITCHEN_TABLET', 'WAITER_DEVICE', 'MANAGER_CONSOLE')),
  display_group  TEXT,
  token_hash     TEXT UNIQUE,               -- read-only KDS devices only
  monitored      INTEGER NOT NULL DEFAULT 0 CHECK (monitored IN (0, 1)),
  last_seen_at   INTEGER,
  signed_in_staff TEXT REFERENCES staff(id),
  active         INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at     INTEGER NOT NULL,
  CHECK (kind <> 'KDS_TV' OR display_group IS NOT NULL)
);

CREATE TABLE auth_sessions (
  token_hash TEXT PRIMARY KEY,
  staff_id   TEXT NOT NULL REFERENCES staff(id),
  device_id  TEXT REFERENCES devices(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE table_sessions (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  table_id      TEXT NOT NULL REFERENCES dining_tables(id),
  state         TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'BILL_REQUESTED', 'CLOSED', 'EXPIRED')),
  guests        INTEGER NOT NULL CHECK (guests BETWEEN 1 AND 50),
  opened_at     INTEGER NOT NULL,
  opened_by     TEXT NOT NULL REFERENCES staff(id),
  closed_at     INTEGER,
  closed_by     TEXT REFERENCES staff(id),
  expires_at    INTEGER NOT NULL,
  version       INTEGER NOT NULL DEFAULT 0,
  CHECK ((state IN ('CLOSED', 'EXPIRED')) = (closed_at IS NOT NULL))
);
CREATE UNIQUE INDEX one_open_session_per_table ON table_sessions (table_id) WHERE state IN ('ACTIVE', 'BILL_REQUESTED');

CREATE TABLE guest_tokens (
  token_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES table_sessions(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE orders (
  id                 TEXT PRIMARY KEY,
  restaurant_id      TEXT NOT NULL REFERENCES restaurants(id),
  session_id         TEXT NOT NULL REFERENCES table_sessions(id),
  table_id           TEXT NOT NULL REFERENCES dining_tables(id),
  business_date      TEXT NOT NULL,
  display_no         TEXT NOT NULL,
  request_id         TEXT NOT NULL,
  source             TEXT NOT NULL CHECK (source IN ('GUEST', 'STAFF')),
  submitted_at       INTEGER NOT NULL,
  submitted_by_staff TEXT REFERENCES staff(id),
  line_signature     TEXT NOT NULL,
  service_bp         INTEGER NOT NULL,          -- rates in force when the order was accepted
  tax_bp             INTEGER NOT NULL,
  tax_on_service     INTEGER NOT NULL,
  status             TEXT NOT NULL DEFAULT 'MENUNGGU_DAPUR',
  closed_at          INTEGER,
  UNIQUE (session_id, request_id),
  UNIQUE (restaurant_id, business_date, display_no)
);

CREATE TABLE deliveries (
  id             TEXT PRIMARY KEY,
  restaurant_id  TEXT NOT NULL REFERENCES restaurants(id),
  session_id     TEXT NOT NULL REFERENCES table_sessions(id),
  table_id       TEXT NOT NULL REFERENCES dining_tables(id),
  staff_id       TEXT NOT NULL REFERENCES staff(id),
  device_id      TEXT REFERENCES devices(id),
  method         TEXT NOT NULL CHECK (method IN ('CODE', 'MANUAL')),
  manual_reason  TEXT CHECK (manual_reason IN ('QR_DAMAGED', 'CAMERA_FAILED', 'OTHER')),
  manual_note    TEXT,
  created_at     INTEGER NOT NULL,
  request_id     TEXT NOT NULL,
  CHECK (method <> 'MANUAL' OR manual_reason IS NOT NULL),
  CHECK (manual_reason IS NOT 'OTHER' OR length(coalesce(manual_note, '')) >= 5)
);

CREATE TABLE order_items (
  id                 TEXT PRIMARY KEY,
  order_id           TEXT NOT NULL REFERENCES orders(id),
  restaurant_id      TEXT NOT NULL REFERENCES restaurants(id),
  menu_item_id       TEXT NOT NULL REFERENCES menu_items(id),
  station_id         TEXT NOT NULL REFERENCES stations(id),
  name_snapshot      TEXT NOT NULL,
  base_price         INTEGER NOT NULL CHECK (base_price >= 0),
  unit_price         INTEGER NOT NULL CHECK (unit_price >= 0),
  options_json       TEXT NOT NULL DEFAULT '[]',
  qty                INTEGER NOT NULL CHECK (qty > 0),
  note               TEXT CHECK (note IS NULL OR length(note) <= 100),
  state              TEXT NOT NULL DEFAULT 'SUBMITTED' CHECK (state IN ('SUBMITTED', 'ACKNOWLEDGED', 'PREPARING', 'READY',
                       'PICKED_UP', 'DELIVERED', 'DISPUTED', 'UNAVAILABLE', 'CANCELLED', 'VOIDED')),
  version            INTEGER NOT NULL DEFAULT 0,
  acknowledged_at    INTEGER, acknowledged_by TEXT,
  started_at         INTEGER, started_by TEXT,
  ready_at           INTEGER, ready_by TEXT,
  picked_up_at       INTEGER, picked_up_by TEXT,
  delivered_at       INTEGER, delivery_id TEXT REFERENCES deliveries(id),
  disputed_at        INTEGER,
  closed_reason      TEXT,
  followup_done_at   INTEGER, followup_done_by TEXT,   -- waiter confirmed an unavailable item with the guest
  split_from_item_id TEXT REFERENCES order_items(id),
  CHECK (started_at IS NULL OR acknowledged_at IS NOT NULL),
  CHECK (ready_at IS NULL OR started_at IS NOT NULL),
  CHECK (picked_up_at IS NULL OR ready_at IS NOT NULL),
  CHECK (delivered_at IS NULL OR (picked_up_at IS NOT NULL AND delivery_id IS NOT NULL)),
  CHECK (state <> 'PICKED_UP' OR picked_up_by IS NOT NULL),
  CHECK (state <> 'DELIVERED' OR delivered_at IS NOT NULL),
  CHECK (state <> 'DISPUTED' OR (delivered_at IS NOT NULL AND disputed_at IS NOT NULL))
);
CREATE INDEX order_items_active ON order_items (restaurant_id, state);
CREATE INDEX order_items_order ON order_items (order_id);

-- Item status history: one row per transition, never changed.
CREATE TABLE item_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    TEXT NOT NULL REFERENCES order_items(id),
  at         INTEGER NOT NULL,
  from_state TEXT,
  to_state   TEXT NOT NULL,
  actor_id   TEXT,
  actor_role TEXT NOT NULL,
  reason     TEXT
);

CREATE TABLE assistance_requests (
  id              TEXT PRIMARY KEY,
  restaurant_id   TEXT NOT NULL REFERENCES restaurants(id),
  session_id      TEXT NOT NULL REFERENCES table_sessions(id),
  table_id        TEXT NOT NULL REFERENCES dining_tables(id),
  kind            TEXT NOT NULL CHECK (kind IN ('CALL_WAITER', 'CUTLERY', 'BILL', 'OTHER')),
  note            TEXT CHECK (note IS NULL OR length(note) <= 100),
  state           TEXT NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN', 'ACKNOWLEDGED', 'DONE', 'CANCELLED')),
  created_at      INTEGER NOT NULL,
  acknowledged_at INTEGER, acknowledged_by TEXT,
  done_at         INTEGER, done_by TEXT
);

CREATE TABLE incidents (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  display_no    TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('DEVICE_DISCONNECTED', 'ITEM_DELAYED', 'ITEM_REPORTED_MISSING', 'ITEM_UNAVAILABLE',
                  'KITCHEN_PROBLEM', 'MANAGER_ASSIST', 'ORDER_PROBLEM', 'PICKUP_DISCREPANCY', 'SESSION_EXPIRED', 'ACCOUNT_LOCKED')),
  severity      TEXT NOT NULL CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH')),
  state         TEXT NOT NULL DEFAULT 'NEW' CHECK (state IN ('NEW', 'ACKNOWLEDGED', 'ASSIGNED', 'ESCALATED', 'RESOLVED')),
  subject_key   TEXT NOT NULL,
  title         TEXT NOT NULL,
  detail        TEXT,
  owner_id      TEXT REFERENCES staff(id),
  table_id      TEXT, order_id TEXT, item_id TEXT, device_id TEXT, station_id TEXT,
  opened_at     INTEGER NOT NULL,
  opened_by     TEXT,
  resolved_at   INTEGER,
  decision      TEXT,
  resolution_note TEXT,
  version       INTEGER NOT NULL DEFAULT 0,
  CHECK (state <> 'RESOLVED' OR (decision IS NOT NULL AND length(coalesce(resolution_note, '')) >= 5)),
  CHECK (state NOT IN ('ASSIGNED', 'ESCALATED') OR owner_id IS NOT NULL)
);
CREATE UNIQUE INDEX one_open_incident_per_subject ON incidents (kind, subject_key) WHERE state <> 'RESOLVED';

CREATE TABLE incident_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, incident_id TEXT NOT NULL REFERENCES incidents(id),
  at INTEGER NOT NULL, actor_id TEXT, action TEXT NOT NULL, note TEXT
);

-- Manual payment records. No electronic payment is processed by TableTrack.
CREATE TABLE payments (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  session_id    TEXT NOT NULL REFERENCES table_sessions(id),
  amount        INTEGER NOT NULL CHECK (amount > 0),
  method        TEXT NOT NULL CHECK (method IN ('CASH', 'CARD_EDC', 'QRIS_EXTERNAL', 'TRANSFER', 'OTHER')),
  reference     TEXT,
  recorded_by   TEXT NOT NULL REFERENCES staff(id),
  recorded_at   INTEGER NOT NULL,
  voided_at     INTEGER, voided_by TEXT, void_reason TEXT,
  CHECK (voided_at IS NULL OR length(coalesce(void_reason, '')) >= 5)
);

CREATE TABLE idempotency_keys (
  scope         TEXT NOT NULL,
  key           TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  status_code   INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (scope, key)
);

CREATE TABLE audit_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  restaurant_id TEXT NOT NULL,
  at            INTEGER NOT NULL,
  actor_id      TEXT,
  actor_role    TEXT NOT NULL,
  device_id     TEXT,
  session_id    TEXT,
  action        TEXT NOT NULL,
  entity        TEXT NOT NULL,
  entity_id     TEXT,
  before_json   TEXT,
  after_json    TEXT,
  reason        TEXT,
  request_id    TEXT
);
CREATE INDEX audit_log_at ON audit_log (restaurant_id, at);

CREATE TABLE outbox (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  restaurant_id TEXT NOT NULL,
  at            INTEGER NOT NULL,
  topic         TEXT NOT NULL,
  entity_id     TEXT,
  session_id    TEXT,
  table_id      TEXT
);

-- History cannot be rewritten by the application.
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER item_events_no_update BEFORE UPDATE ON item_events BEGIN SELECT RAISE(ABORT, 'item_events is append-only'); END;
CREATE TRIGGER item_events_no_delete BEFORE DELETE ON item_events BEGIN SELECT RAISE(ABORT, 'item_events is append-only'); END;
CREATE TRIGGER incident_events_no_update BEFORE UPDATE ON incident_events BEGIN SELECT RAISE(ABORT, 'incident_events is append-only'); END;
