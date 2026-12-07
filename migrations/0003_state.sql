-- Small runtime state, such as the Discord application and its last sync.
CREATE TABLE notification_hub_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL CHECK (json_valid(value)),
  updated_at INTEGER NOT NULL
);
