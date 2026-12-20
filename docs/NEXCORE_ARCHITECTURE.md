# NexCore V2.0 — Technical Architecture & API Reference

> **Companion Docs:** [Creator's User Guide](./NEXCORE_USER_GUIDE.md) • [Roadmap & Future Specs](./NEXCORE_ROADMAP.md)

NexCore V2.0 is composed of a **Node.js SillyTavern Server Plugin** (`plugins/nexcore/`) and two **Frontend Extensions** (`public/scripts/extensions/third-party/nexcore/` and `public/scripts/extensions/third-party/nexcore-v1-stage/`).

---

## 1. Component Topology

| Layer | Location | Responsibility |
|---|---|---|
| **Server Plugin** | `plugins/nexcore/index.js` | Express router (`/api/plugins/nexcore/*`), 3-tier prompt assembly, Auto-Distill, Sprite Endpoint adapters, Spatial/Wardrobe/Dossier/Concierge APIs, idempotent schema migrations |
| **DB Adapter** | `plugins/nexcore/db-adapter.js` | Unified `mysql2/promise`-compatible pool over either **SQLite** (`node:sqlite`, default) or **MariaDB** (`mysql2/promise`) |
| **Chat Interceptors** | `plugins/nexcore/dbChatInterceptors.js` | Optional Express interceptors (`LORE_DB_CHATS=true`), `getNexcoreInstanceId()`, `chat_sessions` / `chat_messages` / `chat_groups` persistence, `Transfer Chats` routes |
| **Legacy Ingest** | `plugins/nexcore/ingest-legacy-chats.js` | Idempotent SHA-256 `.jsonl` chat importer (`POST /archive/ingest-legacy`) |
| **Core UI Extension** | `public/scripts/extensions/third-party/nexcore/` | Extensions drawer, World Ledger (WL), Chat Ledger, RP Roster, Character Dossier, Wardrobe / Boutique, Sprite Studio v2, 2D Spatial Map, Scene Control Bar, Concierge (Holly) |
| **Workspace Extension** | `public/scripts/extensions/third-party/nexcore-v1-stage/` | Docked **NexCore Workspace** shell (`modules/top-hud.js`, `tool-rail.js`, `stage-overlay.js`, `slash-palette.js`, `nc-commands.js`, `group-queue.js`, `card-lore-import.js`, `api-client.js`) |

---

## 2. Database Layer & Dual-Driver Parity

### Driver Selection (`plugins/nexcore/.env`)
- **`NEXCORE_DB_DRIVER=sqlite` (default):** Uses Node.js `v22.16+` built-in `node:sqlite` backed by `NEXCORE_SQLITE_PATH` (defaults to `./data/nexcore.sqlite` relative to `plugins/nexcore/`).
- **`NEXCORE_DB_DRIVER=mariadb`:** Connects via `mysql2/promise` using `LORE_DB_HOST`, `LORE_DB_PORT`, `LORE_DB_USER`, `LORE_DB_PASSWORD`, and `LORE_DB_NAME`.
- **`db-adapter.js` Translation:** Translates MariaDB `ENUM`/`SET`, `ON DUPLICATE KEY UPDATE`, `AUTO_INCREMENT`, and `INSERT IGNORE` idioms when running on SQLite, while `ensureLoreSettingsTable(db)` runs idempotent `ALTER TABLE` migrations on startup.

### Core Tables (`plugins/nexcore/schema.sql`)
- **World & Cast:** `realms`, `realm_environment`, `entities`, `entity_realms`, `entity_relationships`, `character_agendas`, `character_attire_state`, `character_relationship_gauges`, `character_somatic_history`
- **Lore, Memory & Directives:** `lore_fragments`, `fragment_entity_map`, `lodge_authors_notes`, `lore_settings`
- **Spatial & Props:** `location_edges`, `world_objects`, `world_triggers`, `spatial_backdrops`
- **Wardrobe & Sprites:** `boutique_catalog`, `wardrobe_outfits`, `character_sprite_sets`, `character_custom_emotions`, `sprite_framing_presets`
- **Chats & Continuity:** `chat_sessions`, `chat_messages`, `chat_groups`, `chat_archive`, `chat_transfer_audit`, `scene_loadouts`, `turn_mutation_snapshots`

---

## 3. Multi-Instance `source_instance` Ownership

When multiple SillyTavern servers share one MariaDB database, each instance resolves its ID via `getNexcoreInstanceId()` (`dbChatInterceptors.js`):
1. `process.env.NEXCORE_INSTANCE_ID` (recommended when sharing a host, e.g. `lodge`, `director`)
2. `os.hostname()`
3. `'default'`

- Both `chat_sessions.source_instance` and `chat_archive.source_instance` (`VARCHAR(64) DEFAULT NULL`) are stamped on write (`INSERT INTO chat_sessions`, `POST /archive/append`).
- `GET /archive/sessions` compares DB sessions against local `.jsonl` files (`collectDiskChatIds()`):
  - Missing from local disk **and** `source_instance` belongs to another instance → `is_remote: true`, `remote_instance: <instance>`, `is_orphaned: false` (rendered as `Remote (<instance>)`, checkbox disabled).
  - Missing from local disk **and** (`source_instance` matches current instance **or** `source_instance IS NULL`) → `is_orphaned: true` (preserves zero-config behavior for single-instance SQLite users).

---

## 4. 3-Tier Prompt Assembly & Visibility Enforcement

`POST /query` (`handleQuery` in `plugins/nexcore/index.js`) assembles prompt context in three tiers:

1. **Tier 1 (Live State):** Active realm environment, active cast locations/outfits/agendas, room props, Author's Notes, Toolkit directives, somatic telemetry, and `[Active Scene Cast]` / `[DIRECTOR DATABASE RESULT]` blocks (labeled dynamically with `SQLite` or `MariaDB`).
2. **Tier 2 (`lore_fragments`):** Filtered by realm, `is_active`, `is_enabled`, `is_archived_arc`, `is_keyword_only`, `visibility`, `visibility_scope` (`public`, `witnessed`, `secret`), and `trigger_keys`.
   - **Visibility enforcement (`handleQuery`):**
     - `participants_only`: requires `entityMatch` (linked entity present in active scene cast).
     - `staff_only`: requires `staffActive` **and** (`entityMatch || keyMatch`).
     - `public` (and legacy `public_lodge` for backward compatibility): requires `entityMatch || keyMatch`.
3. **Tier 3 (Episodic Memory):** Distilled turn history and `chat_archive` / `chat_sessions` context.

---

## 5. Dynamic Path Resolution (Zero Machine-Specific Paths)

All server-side paths resolve relative to `process.cwd()` or `__dirname` with optional environment overrides:
- **Character & Chat Data:** `path.join(process.cwd(), 'data')` (plus optional `NEXCORE_TRANSFER_DATA_ROOTS` for multi-root `Transfer Chats` and `NEXCORE_SIBLING_ROOT` for optional sibling mirroring).
- **Spatial Backdrops:** `process.env.NEXCORE_SPATIAL_IMG_DIR` → `path.join(process.cwd(), 'public', 'img', 'spatial')`.
- **Wire Logs:** `process.env.NEXCORE_VERTEX_WIRE_LOG_DIR` → `path.join(process.cwd(), 'logs', 'vertex-wire')`.
- **Sprites Output:** `public/scripts/extensions/third-party/nexcore/sprites/<character>/` (with `_sets/<slug>/` per-set storage under user character directories).
- **Holly Concierge Card:** Resolved from `public/scripts/extensions/third-party/nexcore/Holly (NexCore Concierge).png`.

---

## 6. Sprite Studio v2 Endpoint Adapters

Configured in `plugins/nexcore/sprite-endpoints.json` (`GET /sprite-endpoints`, `POST /sprite-endpoints`, `POST /sprite-endpoints/test`):
- **Fresh-Install Defaults:**
  1. `aistudio-gemini-default` (`aistudio_gemini`, `gemini-2.5-flash-image`, reads `api_key_makersuite` / `GEMINI_API_KEY`)
  2. `openrouter-image-default` (`custom_rest`, `https://openrouter.ai/api/v1/chat/completions`, `google/gemini-2.5-flash-image`, reads `api_key_openrouter` / `OPENROUTER_API_KEY`, attaches Neutral/avatar anchor as `image_url` content block and validates key + live model availability via `/api/v1/auth/key` and `/api/v1/models`)
- **Additional Supported Adapters:** `pixellab` (PixelLab v2 async job polling), `custom_rest` (generic OpenAI-compatible / custom JSON payload template + JSONPath extractor), `vertex_gemini`, and `vertex_imagen`.

---

## 7. Key API Endpoints (`/api/plugins/nexcore/*`)

| Group | Endpoints |
|---|---|
| **Health & Config** | `GET /health`, `GET /logs`, `POST /logs/clear`, `POST /server/restart`, `GET/POST /somatic-settings`, `GET/POST /prompt-log-settings`, `GET/POST /authors-notes` |
| **Memory & Query** | `POST /query` (`/inject`), `POST /upsert` (`/fragments`), `POST /distill`, `POST /director-query` |
| **World Ledger** | `GET/POST /fragments`, `GET/PUT/PATCH/DELETE /fragments/:id`, `PATCH /fragments/:id/toggle`, `POST /fragments/bulk`, `POST /fragments/bulk-delete`, `POST /fragments/bulk-move-realm`, `POST /fragments/merge`, `POST /fragments/polish`, `POST /fragments/generate-keywords`, `POST /fragments/:id/knowledge-access` |
| **Chat Ledger & Continuity** | `GET /archive/sessions`, `GET /archive/search`, `GET /archive/context/:chat_id/:message_index`, `POST /archive/append`, `POST /archive/bulk-delete`, `POST /archive/ingest-legacy`, `POST /chat/scrub-preview`, `POST /chat/scrub`, `POST /timeline/rewind` |
| **Scene Control & Phase 9** | `GET/POST /scene-loadouts`, `POST /scene-loadouts/:id/apply`, `DELETE /scene-loadouts/:id`, `GET /turn-undo/latest`, `POST /turn-undo/revert`, `POST /continuity/check`, `POST /continuity/sync`, `GET/POST/DELETE /relationships/gauges`, `GET /knowledge/matrix`, `GET/POST /pacing/status` |
| **Spatial & World State** | `GET /state`, `GET/POST /environment/:realmId`, `GET /spatial/tree`, `GET /spatial/gallery`, `POST /spatial/nodes/:id/position`, `POST /spatial/auto-arrange`, `POST /spatial/backdrop`, `POST /spatial/auto-link-visuals` |
| **Concierge & Growth** | `GET /concierge/tutorials`, `POST /concierge/install-card`, `GET /growth/characters`, `GET /growth/dossier/:entityId`, `POST /growth/save` |
| **Sprites & Wardrobe** | `GET/POST /sprite-endpoints`, `POST /sprite-endpoints/test`, `GET /sprites/inventory`, `GET /sprites/context/:entityId`, `GET /sprites/avatar/:entityId`, plus Wardrobe & Sprite generation routes |
