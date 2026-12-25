-- Native references belong to the existing scoped task. No credentials or user inputs here.
CREATE TABLE codex_native_binding (
    task TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id),
    attempt TEXT NOT NULL,
    goal_rev INTEGER NOT NULL,
    auth_gen INTEGER NOT NULL,
    claimed_seq INTEGER NOT NULL,
    native_thread TEXT UNIQUE,
    native_turn TEXT UNIQUE,
    proof BLOB,
    CHECK (native_turn IS NULL OR native_thread IS NOT NULL),
    CHECK (proof IS NULL OR (native_turn IS NOT NULL AND length(proof)=32))
) STRICT;
