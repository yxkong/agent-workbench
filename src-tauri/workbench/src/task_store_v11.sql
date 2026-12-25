-- Explicit local preferences only. Keeping tombstone intent keys prevents
-- a delayed/replayed frontend request from restoring a deleted value.
CREATE TABLE memory_preferences (
    id TEXT PRIMARY KEY NOT NULL,
    subject TEXT NOT NULL,
    source TEXT NOT NULL,
    project TEXT NOT NULL,
    skill TEXT NOT NULL,
    purpose TEXT NOT NULL,
    version TEXT NOT NULL,
    pref_key TEXT NOT NULL,
    intent TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    bool_value INTEGER CHECK (bool_value IN (0,1)),
    expires_ms INTEGER NOT NULL CHECK (expires_ms BETWEEN 0 AND 8640000000000000),
    deleted INTEGER NOT NULL CHECK (deleted IN (0,1)),
    CHECK ((deleted=1 AND bool_value IS NULL) OR (deleted=0 AND bool_value IS NOT NULL)),
    UNIQUE(subject,source,project,skill,purpose,version,intent)
) STRICT;

CREATE UNIQUE INDEX one_active_preference ON memory_preferences(
    subject,source,project,skill,purpose,version,pref_key
) WHERE deleted=0;
