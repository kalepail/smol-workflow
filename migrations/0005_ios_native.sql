ALTER TABLE Users ADD COLUMN Key_Id TEXT;
ALTER TABLE Users ADD COLUMN Passkey_Public_Key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_key_id ON Users(Key_Id) WHERE Key_Id IS NOT NULL;

CREATE TABLE IF NOT EXISTS AuthChallenges (
    id TEXT PRIMARY KEY,
    challenge TEXT NOT NULL UNIQUE,
    purpose TEXT NOT NULL,
    channel TEXT NOT NULL,
    rp_id TEXT NOT NULL,
    subject TEXT,
    operation TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    consumed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_auth_challenges_expires ON AuthChallenges(expires_at);

CREATE TABLE IF NOT EXISTS NativeSessions (
    sid TEXT PRIMARY KEY,
    address TEXT NOT NULL,
    key_id TEXT NOT NULL,
    username TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_native_sessions_address ON NativeSessions(address);
CREATE INDEX IF NOT EXISTS idx_native_sessions_expires ON NativeSessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_native_sessions_revoked ON NativeSessions(revoked_at) WHERE revoked_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS AccountStatus (
    address TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'active',
    reason TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS PendingSmols (
    id TEXT PRIMARY KEY,
    address TEXT NOT NULL,
    title TEXT,
    has_image INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'queued',
    provider TEXT NOT NULL DEFAULT 'aisonggenerator',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    superseded_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_pending_smols_address_created ON PendingSmols(address, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS GenerationReceipts (
    owner TEXT NOT NULL,
    request_key TEXT NOT NULL,
    smol_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    PRIMARY KEY (owner, request_key)
);

CREATE TABLE IF NOT EXISTS UserReports (
    id TEXT PRIMARY KEY,
    reporter_address TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    details TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS BlockedUsers (
    blocker_address TEXT NOT NULL,
    blocked_address TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (blocker_address, blocked_address)
);
-- The composite primary key also indexes blocker_address.

CREATE TABLE IF NOT EXISTS ContentModeration (
    target_id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    reason TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS DevicePushTokens (
    id TEXT PRIMARY KEY,
    address TEXT NOT NULL,
    device_token TEXT,
    live_activity_token TEXT,
    smol_id TEXT,
    environment TEXT NOT NULL DEFAULT 'production',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    session_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_device_push_tokens_address ON DevicePushTokens(address);
CREATE INDEX IF NOT EXISTS idx_device_push_tokens_smol_id ON DevicePushTokens(smol_id);
CREATE INDEX IF NOT EXISTS idx_device_push_tokens_session_id ON DevicePushTokens(session_id);
