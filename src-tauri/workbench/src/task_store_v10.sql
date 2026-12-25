-- A model-approved skill call is claimed once in the same journal as its task.
-- A crash after claim is unknown; result digest is evidence, never a new action.
CREATE TABLE skill_dispatch (
    task TEXT NOT NULL REFERENCES tasks(id),
    call_id TEXT NOT NULL CHECK (length(call_id) BETWEEN 1 AND 180),
    operation TEXT NOT NULL UNIQUE,
    attempt TEXT NOT NULL,
    goal_rev INTEGER NOT NULL CHECK (goal_rev>0),
    auth_gen INTEGER NOT NULL CHECK (auth_gen>0),
    claimed_seq INTEGER NOT NULL,
    result_digest BLOB CHECK (result_digest IS NULL OR length(result_digest)=32),
    late_result_digest BLOB CHECK (late_result_digest IS NULL OR length(late_result_digest)=32),
    CHECK (result_digest IS NULL OR late_result_digest IS NULL),
    PRIMARY KEY(task,call_id),
    FOREIGN KEY(task,claimed_seq) REFERENCES task_events(task,seq)
) STRICT;
CREATE UNIQUE INDEX one_pending_skill_operation ON skill_dispatch(task) WHERE result_digest IS NULL;
