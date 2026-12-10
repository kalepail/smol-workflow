-- Track when each song was liked so GET /liked (and /v1/ios/liked) can sort
-- newest-liked first instead of by Smols.Created_At. Existing rows default to
-- '' so they sort after newly timestamped likes while preserving their exact
-- historical like order via SQLite's implicit rowid.
ALTER TABLE Likes ADD COLUMN Liked_At TEXT NOT NULL DEFAULT '';

-- SQLite secondary indexes implicitly append rowid ASC, so scanning backwards
-- serves ORDER BY Liked_At DESC, rowid DESC and keyset cursor
-- (Liked_At, rowid) < (?, ?) with no temp B-tree sort.
CREATE INDEX IF NOT EXISTS idx_likes_address_liked_at
ON Likes("Address", Liked_At);
