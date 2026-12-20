# NexCore V2.0 — Creator's User Guide

> **Companion Docs:** [Architecture & API Reference](./NEXCORE_ARCHITECTURE.md) • [Roadmap & Future Specs](./NEXCORE_ROADMAP.md)

**NexCore** is a persistent world-state, 3-tier memory, wardrobe, sprite, spatial mapping, and scene-control engine for **SillyTavern**. It runs on a **single SillyTavern instance** out of the box using zero-config local **SQLite** (`plugins/nexcore/data/nexcore.sqlite`), with optional **MariaDB** support for shared or multi-instance setups.

---

## Chapter 1: Getting Started (Single-Instance Default)

1. **Install & Boot:** Run `NexCore_Installer.bat` (Windows) or `NexCore_Installer.sh` (Linux/macOS), ensure `enableServerPlugins: true` is set in SillyTavern's `config.yaml`, and start SillyTavern (Node.js `v22.16+` required for built-in SQLite).
2. **Verify Connection:** Open **Extensions (stacked-blocks icon) → NexCore**. The header badge should show **`CONNECTED`** and **`SQLITE LIVE`** (or **`MARIADB LIVE`** if configured).
3. **Explore Tools:**
   - **General Tools:** `RP Roster`, `Character Dossier`, `Wardrobe / Boutique`, `Sprites`, `World Ledger`, `Chat Ledger`, `Growth`, `Distill`, `Scene Prompt`, `Scene Control Bar`, `Concierge (Holly)`, and `2D Spatial Map`.
   - **Admin Tools:** `General Config`, `Test Query`, `DB Health`, `Server Logs`, `Rewind DB`, `Sync ST Chars`, `Toolkit`, `Transfer Chats`, `View Last 10 LLM Calls`, `Token Audit`, `Export Lorebook`, and `Restart ST`.
4. **In-App Help (`Concierge (Holly)`):** Click **Concierge (Holly) → Install / Refresh Card** to add the built-in AI assistant card, which answers how-to questions from the isolated `NexCore Guide` system realm and runs live read-only diagnostics.

> **Optional Multi-Instance Setup:** If multiple SillyTavern servers share one MariaDB database, set a unique `NEXCORE_INSTANCE_ID` (e.g., `NEXCORE_INSTANCE_ID=main` / `NEXCORE_INSTANCE_ID=director`) in each server's `plugins/nexcore/.env`. Chat Ledger uses `source_instance` to mark another server's sessions as `Remote (<instance>)` instead of `Orphaned (Not on disk)`.

---

## Chapter 2: Realms, RP Roster & World State

Open **Extensions → NexCore → General Tools → RP Roster** to manage your active world:

- **Worlds & Realms:** A **World** is the top-level container and **Realms** are the settings inside it (1-to-1 for a standalone story, or 1-to-Many for regions/arcs sharing a universe). On a clean install, `All Realms (1)` contains only Holly's `NexCore Guide` system realm; create your first story realm with **`+ New Realm`** (and rename or delete via **`Rename Realm`** / **`Delete Realm`**).
- **Characters & Cast Tab:** Track each character's **Location / Zone**, **Assignment**, **Status**, **Equipped Outfit**, **Private Agenda**, and **Active** state. Click any character name to open their **Character Dossier**.
- **Locations, Realms & World State Tab:** Create and organize hierarchical locations (`region` → `building` → `wing` → `room`), manage **Room Props (`world_objects`)**, and set **Realm Environment** (date/time, weather, ambiance).
- **Relationships & Knowledge Tab:** Configure per-pair **Relationship Gauges** (Affinity, Trust, Tension, Intimacy, Dynamics) and **Fog-of-War Knowledge** (`public`, `witnessed`, `secret`) controlling which characters know specific World Ledger entries.
- **Mobile Layout:** On narrow viewports (`<= 768px`), RP Roster switches to full-modal vertical scrolling with a **`Realms / Filters`** toggle so tabs and roster cards remain immediately accessible.

---

## Chapter 3: 3-Tier Memory, Auto-Distill & World Ledger (WL)

NexCore injects context into every prompt using three coordinated tiers:

1. **Tier 1 — Live World State & Directives:** Active Realm environment, characters' current locations/attire/agendas, room props, active **Author's Notes**, **Toolkit Directives**, and **Somatic Biometrics** (when enabled).
2. **Tier 2 — World Ledger (WL) (`lore_fragments`):** Structured lore, locations, character facts, wardrobe entries, and canon beats matched by active cast, realm, and **Trigger Keys**.
3. **Tier 3 — Episodic Memory & Chat Ledger:** Recent scene dialogue and distilled turn beats (`Auto-Distill` or manual **Distill**).

### Managing World Ledger (WL)
Open **General Tools → World Ledger** (also labeled **Lore & Memory Index (LMI)**):
- **Quick Pills:** Filter by `All Index`, `Lore`, `Memories`, `Directives`, or `Orphaned` (entries unassigned to a realm or referencing missing parents/chats).
- **Visibility Scopes:**
  - **`Participants Only`** (`participants_only`): Injects only when a linked character/entity is in the active scene cast.
  - **`Staff Only`** (`staff_only`): Injects when a staff/GM-flagged character is active and matches cast or trigger keys.
  - **`Public`** (`public`, backward-compatible with legacy `public_lodge` rows): Injects whenever any linked entity or trigger keyword matches the scene.
- **ST-Style Trigger Key Chips:** Both inline table rows and the full entry editor render **Trigger Keys** as wrapping pill chips—click `×` to remove a key, type and press `Enter` or `,` to add, or use **Auto-Generate Keys** to extract keywords from the title and prose.
- **Bulk Tools & Hygiene:** Select rows to **Move to Realm...**, **Generate Keys**, **Archive Selected**, **Delete Selected**, **Compare / Dedupe**, or run **DB Hygiene Audit** to clean cross-realm tag bleed.
- **Mobile Layout:** On mobile (`<= 768px`), the search/action bar collapses behind **`Filters`**, and the table scrolls horizontally inside a full-modal vertical scroll container.

---

## Chapter 4: Chat Ledger & Timeline Rollback

Open **General Tools → Chat Ledger** to inspect archived sessions and dialogue turns (kept separate from World Ledger):

- **Views:** Switch between **`By Chat Session`**, **`By Message`** (with highlighted search snippets and surrounding context), and **`Orphaned`**.
- **Instance Isolation:** Sessions missing from the local `chats/` folder are flagged **`Orphaned (Not on disk)`** only when owned by the current instance (or `NULL` on single-instance setups). Sessions belonging to another `NEXCORE_INSTANCE_ID` show **`Remote (<instance>)`** and are excluded from `Orphaned` counts and `Select All` bulk purges.
- **Scrubbing & Rewind:**
  - Deleting a chat in SillyTavern's Chat History offers an opt-in **Scrub from NexCore DB?** prompt (showing exact record counts before deleting chat-scoped sessions, messages, somatic logs, turn snapshots, and chat-stamped fragments).
  - Use **Admin Tools → Rewind DB** to roll back DB state after a specific message index when editing/branching chats.
- **Mobile Layout:** Collapses search/type/character filters behind **`Filters`** and scrolls the full modal vertically.

---

## Chapter 5: Character Dossier, Wardrobe & Growth

- **Character Dossier (`General Tools → Character Dossier`):**
  - Browse characters in the left roster (stacked above the detail pane on mobile `<= 768px`) and switch across **Profile & Card**, **Wardrobe**, **Memory & Lore**, and **Biometrics / Agendas**.
  - **Bidirectional `.png` Sync:** Characters linked to a SillyTavern `.png` card show a **`PNG Linked`** badge and **`Open ST Card`** action; saving card/profile updates syncs cleanly with the embedded `.png` metadata.
- **Wardrobe / Boutique (`General Tools → Wardrobe / Boutique`):**
  - Organize outfits across **8 attire slots** (including `Intimates`), click **`Generate Starter Wardrobes`** to create 3 starter outfits per character, or expand **`Add New Outfit`** / import CSV/JSON catalogs.
  - Equipping an outfit updates Tier 1 prompt injection immediately.
- **Growth (`General Tools → Growth`):** Review and save character psychological/emotional evolution beats (`character_growth`).

---

## Chapter 6: Sprite Studio v2 & Endpoint Profiles

Open **General Tools → Sprites** to manage character expression packs:

1. **Configure an Image Endpoint (`⚙️ Manage`):**
   - Fresh installs ship with **Google AI Studio (Gemini 2.5 Flash Image)** (`Needs API Key`) and **OpenRouter (Image)** (`google/gemini-2.5-flash-image`, reading `api_key_openrouter` / `OPENROUTER_API_KEY`). You can also add custom **PixelLab v2**, **Custom REST / OpenAI-Compatible**, or **Vertex AI** profiles.
   - Text-only chat LLMs (e.g., DeepSeek) cannot generate images—configure an image endpoint or click **`📁 Upload Custom Anchor`**.
   - Click **Test** to verify your API key and live model availability.
2. **Core 8 Starter Workflow:**
   - Click **`Default Slots`** (Core 8: `neutral` anchor, `joy`, `amusement`, `desire`, `caring`, `surprise`, `anger`, `sadness`) and **`Load Starter Emotion Slots`** (prunes ungenerated pending extras while keeping completed sprites).
   - Generate **`Generate Anchor Only (Neutral)`** first, verify the framing/look, then click **`Resume / Generate Missing`**.
   - Use **`+ Add Missing Standard Emotions`** anytime to expand from 8 → 28 slots, or **`Import from ST Folder`** to adopt existing sprites.

---

## Chapter 7: 2D Spatial Map & Scene Visuals

- **2D Spatial Map (`General Tools → 2D Spatial Map` or World Ledger → `Spatial Map`):**
  - Interactive floorplan canvas supporting hierarchical drill-down (`realm` → `region` → `building` → `wing` → `room`), drag-and-drop `(X, Y, Z)` node positioning, sight-line edges, character pins, and per-floor backdrop images (**`Gallery`** / **`Auto-Arrange`**).
  - Click **`Pop Out`** for a floating map widget that tracks the active scene location (`Auto-Follow`) and scales overlays uniformly inside the workspace gutter.
- **Scene Prompt (`General Tools → Scene Prompt`):** Builds a rich image-generation prompt from the active room, props, character appearances, and equipped outfits.

---

## Chapter 8: NexCore Workspace, Scene Control Bar & Slash Palette

Enable **NexCore Workspace** (`nexcore-v1-stage` in **Extensions → NexCore Workspace → Toggle Workspace / Auto launch on startup**) for the docked Stage UI:

- **Left Tool Rail:** One-click access to `Wardrobe`, `2D Spatial Map`, `World Ledger`, `Chat Ledger`, `Character Dossier`, `Sprites`, `Scene Loadouts`, `Concierge (Holly)`, and `Exit Workspace`.
- **Top HUD & `BIO: ON` / `BIO: OFF`:** Shows the active location and realm, plus an explicit **`BIO: ON` / `BIO: OFF`** pill toggle to show or hide the docked **Biometrics HUD** (`#lodge-stage-biometrics-hud`, featuring live BPM, arousal bar, ECG waveform, and scrollable somatic telemetry).
- **Scene Control Bar (`General Tools → Scene Control Bar`, hidden by default on fresh installs):**
  - Draggable floating widget with **`-- Scene Loadout --`** (`Save Current` / `Apply`), **`Undo Last Turn State`**, and **`Beat: Turn X`** (`Nudge Beat` / `Reset Beat`).
  - Use **`Reset Position` (`↺`)** if a floating widget ever overlaps after an upgrade or resize.
- **NexCore `/` Slash Command Palette:**
  - Typing `/` at line start or after a `|` pipe opens a side-by-side command palette with **Basic** and **Advanced** modes, full native SillyTavern parameter signatures, inline argument/enum autocomplete, and `/nc-*` shortcuts (`/nc-realm`, `/nc-location`, `/nc-outfit`, `/nc-loadout`, `/nc-undo`, `/nc-beat`, `/nc-bio`, `/nc-map`, `/nc-wl`, `/nc-cl`, `/nc-dossier`, `/nc-holly`).

---

## Chapter 9: Diagnostics, Portability & Configuration

- **General Config (`Admin Tools → General Config`):** Switch between local **SQLite** and **MariaDB**, toggle debug logging, and manage prompt/somatic settings.
- **Diagnostics:**
  - **`Server Logs`:** View live `[nexcore]` server logs and turn retrieval diagnostics.
  - **`Token Audit` & `View Last 10 LLM Calls`:** Inspect exact prompt token budgets per tier.
  - **`DB Health` & `Test Query`:** Verify live table counts and test Tier 1–3 query assembly.
  - **`Export Lorebook`:** Export any realm (including `(X, Y, Z)` spatial coordinates and hierarchy) as a standard SillyTavern Lorebook JSON.
