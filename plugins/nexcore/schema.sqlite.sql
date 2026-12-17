-- NexCore Sterile SQLite Schema (Blank DDL Only)
CREATE TABLE IF NOT EXISTS realms (
    realm_id INTEGER PRIMARY KEY AUTOINCREMENT,
    realm_name TEXT NOT NULL,
    realm_slug TEXT NOT NULL UNIQUE,
    description TEXT,
    is_system INTEGER NOT NULL DEFAULT 0,
    is_archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS lore_settings (
    setting_key TEXT PRIMARY KEY,
    setting_value TEXT,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS entities (
    entity_id INTEGER PRIMARY KEY AUTOINCREMENT,
    entity_type TEXT NOT NULL DEFAULT 'character',
    character_key TEXT UNIQUE,
    display_name TEXT NOT NULL,
    slug TEXT,
    home_realm_id INTEGER,
    summary TEXT,
    is_archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS entity_realms (
    entity_id INTEGER NOT NULL,
    realm_id INTEGER NOT NULL,
    realm_role TEXT,
    PRIMARY KEY (entity_id, realm_id)
);

CREATE TABLE IF NOT EXISTS entity_relationships (
    rel_id INTEGER PRIMARY KEY AUTOINCREMENT,
    entity_a_id INTEGER NOT NULL,
    entity_b_id INTEGER NOT NULL,
    relation_type TEXT,
    notes TEXT
);

CREATE TABLE IF NOT EXISTS lore_fragments (
    fragment_id INTEGER PRIMARY KEY AUTOINCREMENT,
    realm_id INTEGER,
    fragment_type TEXT NOT NULL DEFAULT 'world_lore',
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    trigger_keys TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    is_constant INTEGER NOT NULL DEFAULT 0,
    is_archived INTEGER NOT NULL DEFAULT 0,
    parent_fragment_id INTEGER,
    pos_x REAL,
    pos_y REAL,
    pos_z REAL DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS realm_environment (
    realm_id INTEGER PRIMARY KEY,
    current_time_of_day TEXT,
    current_weather TEXT,
    temperature_c REAL,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
