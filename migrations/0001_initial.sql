CREATE TABLE operators (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('owner','admin','operator','viewer')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1))
);
CREATE TABLE accounts (
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  operator_id TEXT NOT NULL REFERENCES operators(id),
  PRIMARY KEY (provider, external_id)
);
CREATE INDEX accounts_operator ON accounts(operator_id);
CREATE TABLE sessions (
  scope TEXT PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL
);
CREATE INDEX sessions_expiry ON sessions(expires_at);
CREATE TABLE interaction_receipts (
  provider TEXT NOT NULL,
  update_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, update_id)
);
CREATE INDEX receipts_created ON interaction_receipts(created_at);
CREATE TABLE settings (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  value TEXT NOT NULL CHECK (json_valid(value)),
  version INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (kind, id)
);
CREATE TABLE service_keys (
  service TEXT PRIMARY KEY,
  digest TEXT NOT NULL
);
CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  service TEXT NOT NULL,
  event_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  requires_action INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  acknowledged_at INTEGER,
  resolved_at INTEGER,
  UNIQUE(service, event_id)
);
CREATE INDEX notifications_created ON notifications(created_at DESC, id);
CREATE INDEX notifications_pending ON notifications(created_at DESC, id)
  WHERE acknowledged_at IS NULL OR (requires_action = 1 AND resolved_at IS NULL);
CREATE TABLE deliveries (
  id TEXT PRIMARY KEY,
  notification_id TEXT NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  destination TEXT NOT NULL,
  destination_identity TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','sending','sent','failed','uncertain','canceled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at INTEGER NOT NULL,
  lease TEXT,
  lease_until INTEGER,
  error TEXT,
  retry_of TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX deliveries_due ON deliveries(status, available_at);
CREATE INDEX deliveries_lease ON deliveries(status, lease_until);
CREATE INDEX deliveries_notification ON deliveries(notification_id);
CREATE INDEX deliveries_created ON deliveries(created_at DESC, id);
CREATE UNIQUE INDEX deliveries_retry ON deliveries(retry_of) WHERE retry_of IS NOT NULL;
CREATE TABLE action_jobs (
  id TEXT PRIMARY KEY,
  action_id TEXT NOT NULL,
  action_version INTEGER NOT NULL,
  operator_id TEXT NOT NULL REFERENCES operators(id),
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  reference TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending','sending','sent','failed','uncertain','canceled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at INTEGER NOT NULL,
  lease TEXT,
  lease_until INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX action_jobs_due ON action_jobs(status, available_at);
CREATE INDEX action_jobs_lease ON action_jobs(status, lease_until);
CREATE INDEX action_jobs_created ON action_jobs(created_at DESC, id);
CREATE TABLE audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  operation TEXT NOT NULL,
  target TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX audit_created ON audit(created_at);
