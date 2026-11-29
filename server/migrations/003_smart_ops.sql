-- TableTrack 3.0 Milestones 2–4: kitchen flow, staff task engine, operational intelligence. Additive only.

-- Kitchen flow: station capacity (items it can work on at once; NULL = not set, load shown as a queue only),
-- per-dish preparation estimate and serving course, and cook pins that the priority score never overrides.
ALTER TABLE stations ADD COLUMN capacity INTEGER CHECK (capacity IS NULL OR capacity BETWEEN 1 AND 100);
ALTER TABLE menu_items ADD COLUMN prep_estimate_sec INTEGER CHECK (prep_estimate_sec IS NULL OR prep_estimate_sec BETWEEN 30 AND 7200);
ALTER TABLE menu_items ADD COLUMN course INTEGER CHECK (course IS NULL OR course BETWEEN 1 AND 3);  -- NULL = independent (e.g. drinks)
ALTER TABLE menu_items ADD COLUMN hold_until_ready INTEGER NOT NULL DEFAULT 0 CHECK (hold_until_ready IN (0, 1)); -- spoils fast: suggest waiting for earlier courses
ALTER TABLE order_items ADD COLUMN kitchen_pinned_at INTEGER;
ALTER TABLE order_items ADD COLUMN kitchen_pinned_by TEXT;
ALTER TABLE restaurants ADD COLUMN priority_weights TEXT NOT NULL DEFAULT '{"age":1,"risk":1.5,"queue":0.5,"dep":1}';

-- Staff task engine: workload limit used by recommendations.
ALTER TABLE restaurants ADD COLUMN task_limit_per_staff INTEGER NOT NULL DEFAULT 3 CHECK (task_limit_per_staff BETWEEN 1 AND 20);

-- Operational intelligence: evidence-based recommendations, kept with their status history, and the changes
-- managers make, so before/after can be compared.
CREATE TABLE ops_recommendations (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  code          TEXT NOT NULL,                 -- rule, e.g. PICKUP_DELAY, STATION_SLOW
  scope_key     TEXT NOT NULL DEFAULT '',      -- station code, menu item id, hour range… ('' = whole restaurant)
  window_key    TEXT NOT NULL,                 -- the analysed window, e.g. 2026-11-15..2026-11-21 10:00-16:00
  window_start  INTEGER NOT NULL,
  window_end    INTEGER NOT NULL,
  observed      TEXT NOT NULL,                 -- the measured fact
  evidence_json TEXT NOT NULL,                 -- numbers behind it
  suggestion    TEXT NOT NULL,
  confidence    TEXT NOT NULL CHECK (confidence IN ('ENOUGH', 'LIMITED')),
  link          TEXT,
  state         TEXT NOT NULL DEFAULT 'NEW' CHECK (state IN ('NEW', 'ACKNOWLEDGED', 'DISMISSED', 'ACTED')),
  intervention_id TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  version       INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX one_recommendation_per_window ON ops_recommendations (restaurant_id, code, scope_key, window_key);
CREATE INDEX recommendations_by_state ON ops_recommendations (restaurant_id, state, created_at);

CREATE TABLE ops_recommendation_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, recommendation_id TEXT NOT NULL REFERENCES ops_recommendations(id),
  at INTEGER NOT NULL, actor_id TEXT, action TEXT NOT NULL, note TEXT
);
CREATE TRIGGER rec_events_no_update BEFORE UPDATE ON ops_recommendation_events BEGIN SELECT RAISE(ABORT, 'ops_recommendation_events is append-only'); END;
CREATE TRIGGER rec_events_no_delete BEFORE DELETE ON ops_recommendation_events BEGIN SELECT RAISE(ABORT, 'ops_recommendation_events is append-only'); END;

CREATE TABLE interventions (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  title         TEXT NOT NULL,
  category      TEXT NOT NULL CHECK (category IN ('STAFFING', 'KITCHEN', 'TARGETS', 'PROCEDURE', 'EQUIPMENT', 'OTHER')),
  description   TEXT,
  metric        TEXT NOT NULL,                 -- what to compare before/after, e.g. ready_to_delivered, station_cook:KUAH
  window_days   INTEGER NOT NULL DEFAULT 7 CHECK (window_days BETWEEN 1 AND 60),
  started_at    INTEGER NOT NULL,
  ended_at      INTEGER,
  recommendation_id TEXT REFERENCES ops_recommendations(id),
  created_by    TEXT NOT NULL REFERENCES staff(id),
  created_at    INTEGER NOT NULL
);
CREATE INDEX interventions_by_start ON interventions (restaurant_id, started_at);

-- Faster analytics over item history.
CREATE INDEX IF NOT EXISTS order_items_ready ON order_items (restaurant_id, ready_at);
CREATE INDEX IF NOT EXISTS orders_submitted ON orders (restaurant_id, submitted_at);
