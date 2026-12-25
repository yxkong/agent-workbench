CREATE TABLE tasks (
    id TEXT PRIMARY KEY NOT NULL,
    subject TEXT NOT NULL,
    source TEXT NOT NULL,
    thread TEXT NOT NULL,
    req_key TEXT NOT NULL,
    origin TEXT NOT NULL CHECK (origin IN ('desktop','cli')),
    fingerprint BLOB NOT NULL CHECK (length(fingerprint)=32),
    request BLOB NOT NULL CHECK (length(request) BETWEEN 2 AND 131072),
    engine_binding TEXT NOT NULL,
    attempt TEXT NOT NULL,
    goal_rev INTEGER NOT NULL DEFAULT 1 CHECK (goal_rev>0),
    auth_gen INTEGER NOT NULL CHECK (auth_gen>0),
    last_seq INTEGER NOT NULL CHECK (last_seq>0),
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms>=0),
    state TEXT NOT NULL CHECK (state IN ('queued','running','waiting_tool','waiting_input',
        'waiting_approval','stopping','stopped','interrupted','outcome_unknown','completed','failed')),
    UNIQUE(subject,source,req_key)
) STRICT;

CREATE INDEX task_scope_updated ON tasks(subject,source,created_at_ms DESC,id DESC);

CREATE UNIQUE INDEX one_active_task_per_thread
    ON tasks(subject,source,thread) WHERE state NOT IN ('completed','failed','stopped');

CREATE TABLE task_events (
    task TEXT NOT NULL REFERENCES tasks(id),
    seq INTEGER NOT NULL CHECK (seq>0),
    attempt TEXT NOT NULL,
    at_ms INTEGER NOT NULL CHECK (at_ms>=0),
    kind TEXT NOT NULL CHECK (kind='state'),
    state TEXT NOT NULL,
    PRIMARY KEY(task,seq)
) STRICT;

-- Initial host-owned, local-only dispatch latch. No provider receipt or budget is implied.
CREATE TABLE local_dispatch (
    task TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id),
    operation TEXT NOT NULL UNIQUE,
    attempt TEXT NOT NULL,
    goal_rev INTEGER NOT NULL CHECK (goal_rev>0),
    auth_gen INTEGER NOT NULL CHECK (auth_gen>0),
    phase TEXT NOT NULL CHECK (phase IN ('prepared','claimed','withdrawn')),
    prepared_seq INTEGER NOT NULL CHECK (prepared_seq>0),
    claimed_seq INTEGER,
    FOREIGN KEY(task,prepared_seq) REFERENCES task_events(task,seq),
    FOREIGN KEY(task,claimed_seq) REFERENCES task_events(task,seq),
    CHECK ((phase IN ('prepared','withdrawn') AND claimed_seq IS NULL) OR
           (phase='claimed' AND claimed_seq IS NOT NULL AND claimed_seq>prepared_seq))
) STRICT;

-- Immutable receipt for first readback. Binding one candidate does not complete a task.
CREATE TABLE local_excel_candidate (
    task TEXT PRIMARY KEY NOT NULL REFERENCES local_dispatch(task),
    operation TEXT NOT NULL REFERENCES local_dispatch(operation),
    artifact_id TEXT NOT NULL UNIQUE,
    sha256 BLOB NOT NULL CHECK (length(sha256)=32),
    size INTEGER NOT NULL CHECK (size>0),
    bound_seq INTEGER NOT NULL,
    FOREIGN KEY(task,bound_seq) REFERENCES task_events(task,seq)
) STRICT;
