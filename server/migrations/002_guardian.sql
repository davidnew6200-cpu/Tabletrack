-- TableTrack 3.0 Milestone 1: Smart Order Guardian. Additive only: no existing column, row or rule changes.

-- Which device made each item change (staff phone, kitchen tablet). Older rows stay NULL.
ALTER TABLE item_events ADD COLUMN device_id TEXT;

-- How a code-verified delivery was confirmed: typed code or scanned table QR. Older rows stay NULL (typed).
ALTER TABLE deliveries ADD COLUMN code_source TEXT CHECK (code_source IS NULL OR code_source IN ('TYPED', 'QR'));

-- Guardian thresholds, adjustable in Pengaturan.
ALTER TABLE restaurants ADD COLUMN straggler_sec INTEGER NOT NULL DEFAULT 300 CHECK (straggler_sec BETWEEN 60 AND 3600);
ALTER TABLE restaurants ADD COLUMN missing_repeat_threshold INTEGER NOT NULL DEFAULT 2 CHECK (missing_repeat_threshold BETWEEN 1 AND 10);

-- Operational tasks (TableTrack 3.0). One task per problem episode (subject_key), ever: a task that was
-- finished or cancelled is not raised again for the same episode.
--   Guardian:       PICKUP_OVERDUE, DELIVERY_OVERDUE, ITEM_LEFT_BEHIND, REPEATED_MISSING
--   Kitchen flow:   DELAY_RISK, STATION_OVERLOAD
--   Mirrored work:  ASSIST_REQUEST, SOLDOUT_FOLLOWUP, TABLE_CLEANING, MISSING_INVESTIGATION
-- (This file was widened before it was first applied to a restaurant database.)
CREATE TABLE tasks (
  id              TEXT PRIMARY KEY,
  restaurant_id   TEXT NOT NULL REFERENCES restaurants(id),
  display_no      TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('PICKUP_OVERDUE', 'DELIVERY_OVERDUE', 'ITEM_LEFT_BEHIND', 'REPEATED_MISSING', 'DELAY_RISK',
                    'STATION_OVERLOAD', 'ASSIST_REQUEST', 'SOLDOUT_FOLLOWUP', 'TABLE_CLEANING', 'MISSING_INVESTIGATION')),
  priority        TEXT NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('NORMAL', 'HIGH')),
  priority_manual INTEGER NOT NULL DEFAULT 0,           -- 1 once a manager set it; the guardian then leaves it alone
  state           TEXT NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN', 'CLAIMED', 'DONE', 'CANCELLED')),
  subject_key     TEXT NOT NULL,
  eligible_role   TEXT NOT NULL CHECK (eligible_role IN ('WAITER', 'MANAGER')),
  zone_id         TEXT,
  assigned_to     TEXT REFERENCES staff(id),
  assigned_by     TEXT,                                  -- staff id, or NULL when the guardian assigned it
  table_id        TEXT, session_id TEXT, order_id TEXT, item_id TEXT, station_id TEXT, source_id TEXT,
  title           TEXT NOT NULL,
  detail          TEXT,
  threshold_sec   INTEGER,                               -- the limit that was crossed, for escalation and display
  due_at          INTEGER NOT NULL,                      -- when the threshold was crossed
  created_at      INTEGER NOT NULL,
  claimed_at      INTEGER,
  acknowledged_at INTEGER,                               -- the assignee saw it (own claim, or "Oke" on an assigned task)
  escalated_at    INTEGER,                               -- handed to managers
  done_at         INTEGER,
  done_by         TEXT,
  outcome         TEXT CHECK (outcome IS NULL OR outcome IN ('RESOLVED_BY_EVENT', 'HANDLED', 'CANCELLED')),
  outcome_note    TEXT,
  version         INTEGER NOT NULL DEFAULT 0,
  CHECK (state <> 'CLAIMED' OR assigned_to IS NOT NULL),
  CHECK (state NOT IN ('DONE', 'CANCELLED') OR (done_at IS NOT NULL AND outcome IS NOT NULL))
);
CREATE UNIQUE INDEX one_task_per_subject ON tasks (restaurant_id, subject_key);
CREATE INDEX tasks_by_state ON tasks (restaurant_id, state);
CREATE INDEX tasks_by_item ON tasks (item_id);

CREATE TABLE task_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id    TEXT NOT NULL REFERENCES tasks(id),
  at         INTEGER NOT NULL,
  actor_id   TEXT,
  actor_role TEXT NOT NULL,
  action     TEXT NOT NULL,
  from_state TEXT,
  to_state   TEXT,
  note       TEXT
);
CREATE INDEX task_events_by_task ON task_events (task_id, id);
CREATE TRIGGER task_events_no_update BEFORE UPDATE ON task_events BEGIN SELECT RAISE(ABORT, 'task_events is append-only'); END;
CREATE TRIGGER task_events_no_delete BEFORE DELETE ON task_events BEGIN SELECT RAISE(ABORT, 'task_events is append-only'); END;
