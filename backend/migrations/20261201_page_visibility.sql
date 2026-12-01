-- One atomic, idempotent statement; safe during application startup as well as manual rollout.
CREATE TABLE IF NOT EXISTS plant_page_visibility (
  plant_id uuid NOT NULL REFERENCES plants(id) ON DELETE CASCADE,
  page_key text NOT NULL,
  visible boolean NOT NULL DEFAULT true,
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (plant_id, page_key)
);
