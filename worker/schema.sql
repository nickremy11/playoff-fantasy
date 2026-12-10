-- Playoff Pools (playoff.ffhistorian.com). The pools themselves live in Durable
-- Objects; this is the index for My Pools and the Site Lead list.
-- owner_user_id NULL = created signed out.
CREATE TABLE IF NOT EXISTS playoff_pools (
  room_id       TEXT PRIMARY KEY,
  owner_user_id TEXT,
  name          TEXT,
  season        TEXT,
  num_teams     INTEGER,
  created_at    INTEGER NOT NULL,
  deleted_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_playoff_pools_owner ON playoff_pools(owner_user_id);

-- Signed-in users who claimed a team (one team per user per pool)
CREATE TABLE IF NOT EXISTS playoff_pool_members (
  room_id    TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  slot_index INTEGER,
  joined_at  INTEGER,
  PRIMARY KEY (room_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_playoff_members_user ON playoff_pool_members(user_id);
