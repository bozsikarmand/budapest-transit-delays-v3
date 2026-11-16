-- ============================================================================
-- Fázis 3: statikus feloldás nyomon követése
-- res_n = a statikus artifactből feloldott járatok száma az adott órában/napban
-- ============================================================================

ALTER TABLE line_hour ADD COLUMN res_n INTEGER NOT NULL DEFAULT 0;
ALTER TABLE line_day ADD COLUMN res_n INTEGER NOT NULL DEFAULT 0;
