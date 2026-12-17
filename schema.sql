-- Heart Quest Online Co-op — Production PostgreSQL Schema (v1)
-- Compatible with PostgreSQL 14+

CREATE TABLE IF NOT EXISTS shared_worlds (
  id                UUID PRIMARY KEY,
  invite_code       VARCHAR(16) UNIQUE NOT NULL,       -- e.g. HQ-7K9P2 (generated via CSPRNG)
  name              VARCHAR(80) NOT NULL DEFAULT 'Our Little World',
  schema_version    INTEGER NOT NULL DEFAULT 1,
  state_version     BIGINT NOT NULL DEFAULT 0,
  current_stage     INTEGER NOT NULL DEFAULT 1,
  current_region    VARCHAR(48),
  in_home           BOOLEAN NOT NULL DEFAULT FALSE,
  home_area         VARCHAR(48) NOT NULL DEFAULT 'cottage_interior',
  day_time          DOUBLE PRECISION NOT NULL DEFAULT 0.35,
  weather           VARCHAR(24) NOT NULL DEFAULT 'clear',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS world_members (
  id                UUID PRIMARY KEY,
  world_id          UUID NOT NULL REFERENCES shared_worlds(id) ON DELETE CASCADE,
  character_role    VARCHAR(16) NOT NULL CHECK (character_role IN ('soufiane', 'marwa')),
  display_name      VARCHAR(48) NOT NULL,
  session_token_hash CHAR(64) NOT NULL,                -- SHA-256 of secret reconnect token
  pos_x             DOUBLE PRECISION NOT NULL,
  pos_y             DOUBLE PRECISION NOT NULL,
  dir               VARCHAR(4) NOT NULL DEFAULT 's',
  anim_state        VARCHAR(24) NOT NULL DEFAULT 'idle',
  last_seen_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (world_id, character_role)
);

CREATE TABLE IF NOT EXISTS region_progress (
  world_id          UUID NOT NULL REFERENCES shared_worlds(id) ON DELETE CASCADE,
  region_id         VARCHAR(48) NOT NULL,
  discovered        BOOLEAN NOT NULL DEFAULT FALSE,
  fast_travel       BOOLEAN NOT NULL DEFAULT FALSE,
  mystery_solved    BOOLEAN NOT NULL DEFAULT FALSE,
  flags_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (world_id, region_id)
);

CREATE TABLE IF NOT EXISTS quest_progress (
  world_id          UUID NOT NULL REFERENCES shared_worlds(id) ON DELETE CASCADE,
  quest_id          VARCHAR(64) NOT NULL,
  progress          INTEGER NOT NULL DEFAULT 0,
  completed         BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (world_id, quest_id)
);

CREATE TABLE IF NOT EXISTS collectibles (
  world_id          UUID NOT NULL REFERENCES shared_worlds(id) ON DELETE CASCADE,
  item_key          VARCHAR(96) NOT NULL,
  kind              VARCHAR(32) NOT NULL,
  collected_by      VARCHAR(16) NOT NULL CHECK (collected_by IN ('soufiane', 'marwa')),
  collected_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (world_id, item_key)
);

CREATE TABLE IF NOT EXISTS shared_inventory (
  world_id          UUID NOT NULL REFERENCES shared_worlds(id) ON DELETE CASCADE,
  item_id           VARCHAR(64) NOT NULL,
  quantity          INTEGER NOT NULL CHECK (quantity >= 0),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (world_id, item_id)
);

CREATE TABLE IF NOT EXISTS furniture_placements (
  world_id          UUID NOT NULL REFERENCES shared_worlds(id) ON DELETE CASCADE,
  furniture_id      VARCHAR(64) NOT NULL,
  pos_x             DOUBLE PRECISION NOT NULL,
  pos_y             DOUBLE PRECISION NOT NULL,
  rotation          INTEGER NOT NULL DEFAULT 0,
  variant           VARCHAR(32) NOT NULL DEFAULT 'default',
  updated_by        VARCHAR(16) NOT NULL,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (world_id, furniture_id)
);

CREATE TABLE IF NOT EXISTS garden_state (
  world_id          UUID NOT NULL REFERENCES shared_worlds(id) ON DELETE CASCADE,
  slot              INTEGER NOT NULL CHECK (slot >= 0 AND slot < 24),
  seed_id           VARCHAR(64),
  watered           BOOLEAN NOT NULL DEFAULT FALSE,
  stage             INTEGER NOT NULL DEFAULT 0,
  progress          DOUBLE PRECISION NOT NULL DEFAULT 0,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (world_id, slot)
);

CREATE TABLE IF NOT EXISTS world_events (
  id                BIGSERIAL PRIMARY KEY,
  world_id          UUID NOT NULL REFERENCES shared_worlds(id) ON DELETE CASCADE,
  event_id          VARCHAR(64) NOT NULL,              -- idempotency key to prevent duplicate rewards
  actor_role        VARCHAR(16) NOT NULL,
  event_type        VARCHAR(48) NOT NULL,
  payload_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (world_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_world_members_world ON world_members(world_id);
CREATE INDEX IF NOT EXISTS idx_world_events_world_time ON world_events(world_id, created_at DESC);
