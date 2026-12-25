-- Native Codex conversation references stay in the host journal. Renderer state
-- never becomes the authority for a resumable thread or completed turn.
CREATE TABLE codex_chat_binding (
    subject TEXT NOT NULL,
    chat_thread TEXT NOT NULL,
    model_digest BLOB NOT NULL CHECK (length(model_digest)=32),
    state TEXT NOT NULL CHECK (state IN ('running','confirmed','failed')),
    native_thread TEXT,
    native_turn TEXT,
    proof BLOB,
    PRIMARY KEY(subject,chat_thread),
    CHECK ((native_thread IS NULL AND native_turn IS NULL AND proof IS NULL)
        OR (native_thread IS NOT NULL AND native_turn IS NOT NULL AND proof IS NOT NULL AND length(proof)=32))
) STRICT;

CREATE TABLE codex_chat_turn (
    subject TEXT NOT NULL,
    chat_thread TEXT NOT NULL,
    client_request TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('running','confirmed','failed')),
    native_thread TEXT,
    native_turn TEXT,
    proof BLOB,
    PRIMARY KEY(subject,chat_thread,client_request),
    FOREIGN KEY(subject,chat_thread) REFERENCES codex_chat_binding(subject,chat_thread),
    CHECK ((state='running' AND native_thread IS NULL AND native_turn IS NULL AND proof IS NULL)
        OR (state='confirmed' AND native_thread IS NOT NULL AND native_turn IS NOT NULL AND proof IS NOT NULL AND length(proof)=32)
        OR (state='failed' AND native_thread IS NULL AND native_turn IS NULL AND proof IS NULL))
) STRICT;
