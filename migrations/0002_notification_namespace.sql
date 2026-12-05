-- Preserve rows from the original standalone schema.

ALTER TABLE operators RENAME TO notification_hub_operators;
ALTER TABLE accounts RENAME TO notification_hub_accounts;
ALTER TABLE sessions RENAME TO notification_hub_sessions;
ALTER TABLE interaction_receipts RENAME TO notification_hub_interaction_receipts;
ALTER TABLE settings RENAME TO notification_hub_settings;
ALTER TABLE service_keys RENAME TO notification_hub_service_keys;
ALTER TABLE notifications RENAME TO notification_hub_notifications;
ALTER TABLE deliveries RENAME TO notification_hub_deliveries;
ALTER TABLE action_jobs RENAME TO notification_hub_action_jobs;
ALTER TABLE audit RENAME TO notification_hub_audit;

DROP INDEX accounts_operator;
DROP INDEX sessions_expiry;
DROP INDEX receipts_created;
DROP INDEX notifications_created;
DROP INDEX notifications_pending;
DROP INDEX deliveries_due;
DROP INDEX deliveries_lease;
DROP INDEX deliveries_notification;
DROP INDEX deliveries_created;
DROP INDEX deliveries_retry;
DROP INDEX action_jobs_due;
DROP INDEX action_jobs_lease;
DROP INDEX action_jobs_created;
DROP INDEX audit_created;

CREATE INDEX notification_hub_accounts_operator ON notification_hub_accounts(operator_id);
CREATE INDEX notification_hub_sessions_expiry ON notification_hub_sessions(expires_at);
CREATE INDEX notification_hub_receipts_created ON notification_hub_interaction_receipts(created_at);
CREATE INDEX notification_hub_notifications_created ON notification_hub_notifications(created_at DESC, id);
CREATE INDEX notification_hub_notifications_pending ON notification_hub_notifications(created_at DESC, id)
  WHERE acknowledged_at IS NULL OR (requires_action = 1 AND resolved_at IS NULL);
CREATE INDEX notification_hub_deliveries_due ON notification_hub_deliveries(status, available_at);
CREATE INDEX notification_hub_deliveries_lease ON notification_hub_deliveries(status, lease_until);
CREATE INDEX notification_hub_deliveries_notification ON notification_hub_deliveries(notification_id);
CREATE INDEX notification_hub_deliveries_created ON notification_hub_deliveries(created_at DESC, id);
CREATE UNIQUE INDEX notification_hub_deliveries_retry ON notification_hub_deliveries(retry_of) WHERE retry_of IS NOT NULL;
CREATE INDEX notification_hub_action_jobs_due ON notification_hub_action_jobs(status, available_at);
CREATE INDEX notification_hub_action_jobs_lease ON notification_hub_action_jobs(status, lease_until);
CREATE INDEX notification_hub_action_jobs_created ON notification_hub_action_jobs(created_at DESC, id);
CREATE INDEX notification_hub_audit_created ON notification_hub_audit(created_at);
