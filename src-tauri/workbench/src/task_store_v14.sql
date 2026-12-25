-- Preserve original task bytes and existing controls. Admit applied goal controls in the same journal.
ALTER TABLE task_controls RENAME TO task_controls_v13;

CREATE TABLE task_controls (
    task TEXT NOT NULL REFERENCES tasks(id),
    req_key TEXT NOT NULL,
    fingerprint BLOB NOT NULL CHECK (length(fingerprint)=32),
    attempt TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('accepted','applied','rejected')),
    reason TEXT CHECK (reason IN ('attempt_changed','dispatch_claimed','not_stoppable','scope_rejected','revision_conflict')),
    applied_revision INTEGER CHECK (applied_revision > 0),
    applied_seq INTEGER CHECK (applied_seq > 0),
    expected_revision INTEGER CHECK (expected_revision > 0),
    intent BLOB CHECK (length(intent) BETWEEN 2 AND 65536),
    holds_dispatch INTEGER NOT NULL DEFAULT 0 CHECK (holds_dispatch IN (0,1)),
    PRIMARY KEY(task,req_key),
    FOREIGN KEY(task,applied_seq) REFERENCES task_events(task,seq),
    CHECK (
        (status='accepted' AND reason IS NULL AND applied_revision IS NULL AND applied_seq IS NULL
            AND expected_revision IS NOT NULL AND intent IS NOT NULL AND holds_dispatch=1)
        OR (status='applied' AND reason IS NULL AND applied_revision IS NOT NULL AND applied_seq IS NOT NULL
            AND holds_dispatch=0 AND (
                (expected_revision IS NULL AND intent IS NULL) OR
                (expected_revision IS NOT NULL AND intent IS NOT NULL AND (
                    (applied_revision=expected_revision+1 AND json_extract(CAST(intent AS TEXT),'$.op')='steer') OR
                    (applied_revision=expected_revision AND json_extract(CAST(intent AS TEXT),'$.op')='resume')))))
        OR (status='rejected' AND reason IS NOT NULL AND applied_revision IS NULL AND applied_seq IS NULL
            AND ((reason='scope_rejected' AND expected_revision IS NOT NULL AND intent IS NOT NULL) OR
                (reason='revision_conflict' AND expected_revision IS NOT NULL AND intent IS NULL AND holds_dispatch=0) OR
                (reason NOT IN ('scope_rejected','revision_conflict')
                    AND expected_revision IS NULL AND intent IS NULL AND holds_dispatch=0)))
    )
) STRICT;

INSERT INTO task_controls(task,req_key,fingerprint,attempt,status,reason,applied_revision,applied_seq,
    expected_revision,intent,holds_dispatch)
    SELECT task,req_key,fingerprint,attempt,status,reason,applied_revision,applied_seq,
        expected_revision,intent,holds_dispatch FROM task_controls_v13;
DROP TABLE task_controls_v13;

CREATE UNIQUE INDEX one_applied_revision_per_task ON task_controls(task,applied_revision)
    WHERE status='applied' AND expected_revision IS NOT NULL AND applied_revision=expected_revision+1;
CREATE UNIQUE INDEX one_held_control_per_task ON task_controls(task) WHERE holds_dispatch=1;

-- Admission may only fence the exact task attempt and revision observed by the
-- authorized caller. The future host endpoint must still validate permissions
-- and the meaning of the narrowed goal before it inserts any receipt.
CREATE TRIGGER accept_only_current_task_revision
BEFORE INSERT ON task_controls
WHEN NEW.status='accepted' AND NOT EXISTS (
    SELECT 1 FROM tasks t
    WHERE t.id=NEW.task AND t.attempt=NEW.attempt AND t.goal_rev=NEW.expected_revision
      AND t.state NOT IN ('completed','failed','stopped')
)
BEGIN
    SELECT RAISE(ABORT, 'stale control revision');
END;
