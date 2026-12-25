-- Earlier records did not negotiate local stop control; do not upgrade their privileges.
ALTER TABLE tasks ADD COLUMN local_stop INTEGER NOT NULL DEFAULT 0 CHECK (local_stop IN (0,1));

CREATE TABLE task_controls (
    task TEXT NOT NULL REFERENCES tasks(id),
    req_key TEXT NOT NULL,
    fingerprint BLOB NOT NULL CHECK (length(fingerprint)=32),
    attempt TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('applied','rejected')),
    reason TEXT CHECK (reason IN ('attempt_changed','dispatch_claimed','not_stoppable')),
    applied_revision INTEGER CHECK (applied_revision > 0),
    applied_seq INTEGER CHECK (applied_seq > 0),
    PRIMARY KEY(task,req_key),
    FOREIGN KEY(task,applied_seq) REFERENCES task_events(task,seq),
    CHECK ((status='applied' AND reason IS NULL AND applied_revision IS NOT NULL AND applied_seq IS NOT NULL)
        OR (status='rejected' AND reason IS NOT NULL AND applied_revision IS NULL AND applied_seq IS NULL))
) STRICT;
