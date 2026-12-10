-- Migration 0009: index cleanup from the SQL audit.
-- Purely index/trigger/statistics changes: no table or row data changes, so the previously
-- deployed Worker keeps working before and after this migration.

-- Duplicates or unused by every query. idx_users_address_unique stays: ON CONFLICT ("Address") needs it.
DROP INDEX IF EXISTS idx_users_address;
DROP INDEX IF EXISTS idx_mixtapes_visibility_created;
DROP INDEX IF EXISTS idx_likes_address_id;
-- Replaced by idx_smols_minted_prefix: no query filters on Mint_Token IS NOT NULL alone.
DROP INDEX IF EXISTS idx_smols_minted_created;

-- Mint collision check: every minted smol whose 12-hex asset-code prefix matches a requested id.
-- The partial predicate is exactly the query's, so only minted rows are indexed.
CREATE INDEX IF NOT EXISTS idx_smols_minted_prefix
ON Smols(substr(Id, 1, 12)) WHERE Mint_Token IS NOT NULL OR Mint_Amm IS NOT NULL;

-- Lexical title search: exact and prefix matches as one range on LOWER(Title) over public rows.
CREATE INDEX IF NOT EXISTS idx_smols_public_title_lower
ON Smols(LOWER(Title)) WHERE Public = 1;

-- Look up membership through the MixtapeMember reverse index instead of scanning every
-- mixtape's CSV, matching trg_mixtape_epoch_smol_mint.
DROP TRIGGER IF EXISTS trg_mixtape_epoch_smol_insert;
CREATE TRIGGER IF NOT EXISTS trg_mixtape_epoch_smol_insert
AFTER INSERT ON Smols
WHEN NEW.Public = 1 AND EXISTS (SELECT 1 FROM MixtapeMember WHERE smol_id = NEW.Id)
BEGIN
    UPDATE MixtapeState SET Epoch = Epoch + 1 WHERE Id = 1;
END;

ANALYZE;
