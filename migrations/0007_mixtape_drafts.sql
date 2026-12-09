-- Migration 0007: Server-backed per-user mixtape draft ("shopping cart").
-- Purely additive: one row per signed-in owner so drafts sync across tabs and devices.
CREATE TABLE IF NOT EXISTS MixtapeDrafts (
    "Address" TEXT PRIMARY KEY,
    Title TEXT NOT NULL DEFAULT '',
    Desc TEXT NOT NULL DEFAULT '',
    Smols TEXT NOT NULL DEFAULT '',
    Updated_At DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
