ALTER TABLE AuthChallenges ADD COLUMN consumption_id TEXT;

ALTER TABLE UserReports ADD COLUMN request_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_reports_request ON UserReports(reporter_address, request_key);

CREATE TABLE IF NOT EXISTS AccountDeletionReceipts (
    id TEXT PRIMARY KEY,
    deleted_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS AccountDeletionCleanup (
    receipt_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    data TEXT NOT NULL,
    next_attempt_at TEXT NOT NULL,
    PRIMARY KEY (receipt_id, kind, target_id)
);
CREATE INDEX IF NOT EXISTS idx_account_cleanup_due ON AccountDeletionCleanup(next_attempt_at);

CREATE TABLE IF NOT EXISTS PlayReceipts (
    id TEXT PRIMARY KEY,
    smol_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_play_receipts_expires ON PlayReceipts(expires_at);
CREATE TRIGGER IF NOT EXISTS count_accepted_play AFTER INSERT ON PlayReceipts BEGIN
    UPDATE Smols SET Plays = Plays + 1 WHERE Id = NEW.smol_id;
END;

CREATE TABLE IF NOT EXISTS ViewReceipts (
    id TEXT PRIMARY KEY,
    smol_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_view_receipts_expires ON ViewReceipts(expires_at);
CREATE TRIGGER IF NOT EXISTS count_accepted_view AFTER INSERT ON ViewReceipts BEGIN
    UPDATE Smols SET Views = Views + 1 WHERE Id = NEW.smol_id;
END;
