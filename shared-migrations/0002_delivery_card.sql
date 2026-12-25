-- The structured layout of a delivery, for providers that can draw one.
ALTER TABLE notification_hub_deliveries ADD COLUMN card TEXT CHECK (card IS NULL OR json_valid(card));
