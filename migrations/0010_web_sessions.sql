-- Migration 0010: server-tracked web sessions for sliding renewal and revocation.
-- Purely additive: apply before deploying the Worker that writes and verifies WebSessions.

CREATE TABLE IF NOT EXISTS WebSessions (
    sid TEXT PRIMARY KEY,
    address TEXT NOT NULL,
    key_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_web_sessions_address ON WebSessions(address);
CREATE INDEX IF NOT EXISTS idx_web_sessions_expires ON WebSessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_web_sessions_revoked ON WebSessions(revoked_at) WHERE revoked_at IS NOT NULL;
