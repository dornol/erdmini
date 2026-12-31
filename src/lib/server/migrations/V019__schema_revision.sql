-- Counts the changes made outside the editor (MCP, restored backups), so an editor
-- that has not seen the latest one cannot overwrite it.
ALTER TABLE schemas ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
