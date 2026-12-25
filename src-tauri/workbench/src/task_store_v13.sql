-- Approval/rollback keep the original candidate, immutable snapshots and task evidence.
CREATE TABLE skill_candidate (
    subject TEXT NOT NULL, source TEXT NOT NULL, scope_key TEXT NOT NULL, skill TEXT NOT NULL,
    candidate TEXT NOT NULL, baseline BLOB NOT NULL CHECK(length(baseline)=32),
    content BLOB NOT NULL CHECK(length(content)=32), epoch INTEGER NOT NULL CHECK(epoch>0),
    state TEXT NOT NULL CHECK(state IN ('draft','testing','failed','tested','approved','active','retired')),
    facts BLOB CHECK(facts IS NULL OR length(facts)=32),
    PRIMARY KEY(subject,source,scope_key,skill,candidate)
) STRICT;
CREATE UNIQUE INDEX skill_active_in_scope
 ON skill_candidate(subject,source,scope_key,skill) WHERE state='active';
