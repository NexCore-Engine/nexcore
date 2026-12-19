# NexCore & SillyTavern — Creator's User Guide

Welcome to your MariaDB-powered SillyTavern studio. This guide walks through your everyday creative workflows—without code dumps or technical jargon. *(For database schemas, API routes, and system internals, see [LODGE_LORE_ARCHITECTURE.md](./LODGE_LORE_ARCHITECTURE.md).)*

---

## Chapter 1: Getting Started — Your Two Windows (`:8011` Active RP vs. `:8012` Director's Booth)

You run two side-by-side SillyTavern windows powered by the same MariaDB brain (`sillytavern_lore`), each with a distinct job:

| Window | Bookmark URL | Mode Banner (in **NexCore (MariaDB)**) | Purpose |
| :--- | :--- | :--- | :--- |
| **Active RP** | `http://localhost:8011/` | `Mode: Active RP (Director_Booth Firewalled)` | Live in-world roleplay. `Director_Booth` OOC notes are strictly blocked from leaking into scenes. |
| **Director's Booth** | `http://127.0.0.1:8012/` | `Mode: Director's Booth (All Realms + Meta Recall)` | Out-of-character planning with **OOC Co-Director**. Sees all story realms **plus** past directorial decisions. |

> **Important Bookmark Tip:** Always open `:8011` using **`localhost:8011`** and `:8012` using **`127.0.0.1:8012`**. Browsers share login cookies across ports on the same hostname—using `127.0.0.1` for both can log you out with a `Forbidden` error.

![Screenshot: Two browser tabs side-by-side showing localhost:8011 Active RP and 127.0.0.1:8012 Director's Booth with the NexCore mode banner](./images/ch1-two-windows-mode-banner.png)

### Logging into Realm-Specific Accounts
- On `:8011`, each login account (`player_one`, `default-user`, `just-dave`, etc.) sees **only its own assigned character and group chats** in MariaDB.
- On `:8012`, OOC Co-Director's chats and **Distill** runs automatically tag new OOC beats under **`Director_Booth`**, keeping your technical/creative brainstorming separated from in-world story canon.

---

## Chapter 2: Managing Chats, Groups & Moving History Between Logins

All approved character and group chats are saved directly to MariaDB—never overwriting your old disk `.jsonl` archives.

### Using Native **Manage Chat Files**
1. Open any character or group chat.
2. Click the bottom-left **Options (`☰`) -> Manage Chat Files**.
3. You'll see your instant MariaDB chat list with message counts and timestamps. Clicking any entry loads it immediately; sending new messages updates MariaDB in place.

![Screenshot: SillyTavern Manage Chat Files modal showing MariaDB-backed chat history with message counts and timestamps](./images/ch2-manage-chat-files.png)

### Moving Chats Between Logins (**Command Console -> Transfer Chats**)
When retiring an old login (like `just-dave` or `local-admin`) and consolidating Default World or Realm B chats under a dedicated login (like `player_one`):

1. Open **Extensions (stacked blocks icon) -> NexCore (MariaDB) -> Command Console -> `Transfer Chats`**.
2. **Pick Source & Filters:**
   - **Source User:** Choose the account currently holding the chats (e.g., `just-dave`).
   - **Type:** Filter by `All Chats`, `Group Chats Only`, or `Character Chats Only`.
   - **Realm:** Filter by `All Realms`, `Non-[Current Realm]`, or a specific realm (e.g., `Default World`).
3. **Select Chats:** Check the boxes next to the group or character chats you want to move (or check the header box to select all visible).
4. **Choose Destination:**
   - **Target ST User:** Pick the destination login (e.g., `player_one`).
   - **Reassign Realm:** Leave as `Keep Existing` or pick a target realm.
   - Keep **`Also copy missing Character PNGs to Target User`** checked so character cards automatically appear in the target login's roster.
5. Click **`Transfer Selected (N)`**. A confirmation banner updates immediately and logs the move in **Recent Transfer Audit Log**.

![Screenshot: Transfer Chats modal showing Source User, Type filter, Realm filter, mixed Char/Group rows, and Target ST User controls](./images/ch2-transfer-chats-modal.png)

### Recovering Unimported Chats (**Scan & Import Missing Disk Chats**)
**Concrete Example (`Bella`):** If a character chat under a new login shows `0` messages (an empty stub) while the real 200+ KB conversation is still sitting on disk under an older login (`local-admin` or `default-user`):
1. In **Transfer Chats**, set **Source User** to `local-admin`.
2. Click **`Scan & Import Missing Disk Chats`** in the top-right toolbar.
3. Once imported, set **Type** to `Character Chats Only`, search `Bella`, check the full conversation, and transfer it to `player_one` with **`Also copy missing Character PNGs to Target User`** checked.

### Shared-Name Characters Across Realms (e.g., `Chantelle`)
If two different realms share a character with the same first name—such as **Default World `Chantelle`** vs. **Realm D `Chantelle`**—MariaDB tracks each character by a composite realm identity (`realm_id` + `character_key`). Switching between `player_one` and another realm login will never mix their chat histories, outfits, or distilled lore.

---

## Chapter 3: How Memory, Lore & Auto-Distill Work During a Scene

Whenever you send a message, NexCore assembles a lean, 3-tier prompt automatically behind the scenes:

1. **Tier 1 — Live Scene State & Agency (Always Active):**
   - Injects the current **Realm**, **Location**, **Equipped Outfits**, **Toolkit Directives**, and **Proactive Agency** so characters act naturally and never forget what they're wearing or where they're standing.
2. **Tier 2 — Scoped Canon (`Related Information`):**
   - Automatically pulls relevant lore **only from the active Realm** and **only for characters in the scene or mentioned in the last 5 messages**.
   - *Concrete Example:* In a solo chat with **OOC Co-Director** in `Director_Booth`, mentioning **`Annie`**, **`Kira`**, or **`Dakota`** pulls their canon facts on demand—while off-screen characters from `Realm B` or `Realm D` stay completely silent unless you switch realms or bring them into the scene.
3. **Tier 3 — Earlier Scene Recall (`Episodic Memory`):**
   - If your chat has scrolled past the last 5 messages and you bring up an earlier topic, NexCore searches older turns **inside the same realm** and pulls up to ~600 tokens of matching context.

### Background Auto-Distill & Manual **Distill**
- Open **NexCore (MariaDB) -> Distillation & Scan Settings** and ensure **`Auto-Distill Scene Facts Every N Turns`** is checked (default interval: `20` turns).
- As your story progresses in either 1-on-1 or Group Chats, NexCore periodically extracts new plot beats and character growth into MariaDB without interrupting your flow.
- To distill a scene manually right away, click **Command Console -> `Distill`** to preview the extracted JSON (and verify the Target Realm badge) before committing.

### Live MariaDB Lookups & Autonomous `[[DB_QUERY]]` (Director's Booth `:8012`)
You (and OOC Co-Director on `:8012`) can pull verified live facts straight from MariaDB mid-conversation:
- **Direct Pre-Turn Lookups (Turn 1):** Ask naturally—e.g. `"Show me the roster for Default World"`, `"What is Dakota wearing?"`, `"Where is Annie?"`, `"Lodge state for Default World"`, or `"Check lore on the boathouse"`. NexCore intercepts the intent before generation and feeds the live MariaDB rows directly into OOC Co-Director's context.
- **OOC Co-Director's Autonomous `[[DB_QUERY]]` Loop (`:8012`):** OOC Co-Director can also emit a tag like `[[DB_QUERY: roster | realm="Default World"]]` or `[[DB_QUERY: character | name="Dakota"]]` mid-reply; NexCore replaces the tag with a clean gold **`🗄️ MariaDB`** pill, fetches the live rows, and seamlessly continues her response with verified canon.

![Screenshot: Distill Scene modal showing Target Realm badge and extracted JSON facts preview before committing](./images/ch3-distill-preview.png)

---

## Chapter 4: Controlling Outfits, Locations & Character Agendas

All scene-control settings live under **Extensions -> NexCore (MariaDB)**:

### 1. Active Realm & Visual Theme
Under **Active Realm & Injection**:
- **Active Realm / Realm:** Leave on `Auto-Detect` for normal play, or lock to a specific realm (`Default World`, `The Realm B`, `The Realm C`, `The Realm D Realm / Realm D`, `Director_Booth`).
- **UI Theme Skin:** Set to `Auto (Match Active Realm)` to shift colors automatically per realm, or pick a specific skin (`Cedar & Gold`, `Obsidian & Crimson`, `Terracotta & Gold`, `Slate & Emerald`).

### 2. Updating Locations & Equipped Outfits
- **Locations & Status:** Click **Command Console -> `RP Roster`** to view or update where each character is currently located and their active status/assignment.
- **Outfits:** Click **Command Console -> `Wardrobe`** to browse or assign outfits from your MariaDB wardrobe (`wardrobe_outfits`) or search the catalog (`boutique_catalog`).
  - **Starter Wardrobes (Minimum 3 Outfits):** Click **`Generate Starter Wardrobes`** inside the **Wardrobe** modal toolbar to automatically top up any human character with fewer than 3 outfits (`0`, `1`, or `2`) to at least **3 distinct, complementary outfits** (`day`, `evening`, `intimate`) without overwriting existing outfits (and equipping one only if they aren't wearing anything yet).
  - *Before:* Character defaults to generic card clothing or forgets they changed for dinner.
  - *After:* Equipping `Lakeside Bikini` or `Nordic Cream Sweater Dress` in **Wardrobe** immediately updates Tier 1 (`[Current Attire & Wardrobe]`) on the very next turn (and automatically activates any Sprite Set linked to that outfit).

![Screenshot: Wardrobe modal showing character outfit selection and active attire assignment](./images/ch4-wardrobe-modal.png)

### 3. Proactive Agency & Private Character Agenda
Under **Active Realm & Injection**:
- **Proactive Agency Mode:** Choose `Off`, `Balanced (Recommended)`, or `Bold / High Initiative` to prevent passive "wait-and-ask" replies and keep physical/emotional momentum moving.
- **Private Character Agenda:** Type a hidden 1-line goal for the current chat (e.g., *"Wants to draw him toward the boathouse before anyone else arrives"*). It is saved per chat, never appears in the transcript, and subtly drives the character's initiative.
- **Somatic Tracking:** Checked by default under **Active Realm & Injection** (`Somatic Tracking (Autonomic Markers in Tier 1)`), instructing characters to append `<somatic>...</somatic>` telemetry (Nervous System Mode, Somatic Tell & Posture, Contact & Sensory Reaction, Lingering Inertia) without clinical terms in narrative prose. NexCore logs every reading into MariaDB, updates the **Docked Stage Biometrics HUD** and **Character Dossier** in real time, and attaches a sleek **`💓 Somatic`** pill below each reply without triggering Click-to-Edit. Expand **Customize Somatic Tracking Prompt** to edit and **Save** your custom wording.

### 4. Modular Author's Notes (MariaDB)
Expand **Author's Notes (MariaDB)** in the NexCore panel to manage toggleable story-direction notes without editing SillyTavern's native Author's Note box:
- Click **`+ Add Author's Note`** to add a **Title**, **Realm Scope** (`All Realms (Global)` or a specific realm), **Depth** (default `1`), and **Content**.
- Toggle any note on/off with its checkbox, or click `✎` / `✕` to edit or delete it. Only enabled notes matching the active realm (or Global) inject on each turn.

![Screenshot: NexCore Active Realm & Injection panel showing Proactive Agency Mode and Private Character Agenda](./images/ch4-agency-and-agenda.png)

---

## Chapter 5: Sprite Studio v2 & Multi-Set Packs

NexCore includes **Sprite Studio v2** (`Command Console -> Sprites`), powered by the **Public Gemini Developer API** (`gemini-2.5-flash-image` default, `gemini-3.1-flash-image-preview`, `imagen-3.0-generate-002` with automatic `429` backoff and fallback) and saved into multi-set packs under `characters/<CharacterName>/_sets/<set_slug>/`.

1. **Multi-Set Packs (`Sprite Set` Bar):** Use the inline bar (**`New Set +`**, **`Rename`**, **`Duplicate`**, **`Delete`**, **`Activate Set`**) to maintain multiple outfit/framing packs per character (e.g., *Black Mini & Boots*, *Nordic Sweater*). Clicking **`Activate Set`** copies that pack into SillyTavern's active character sprite folder across `:8011` and `:8012`. Use **`📋 Copy STscript`** to copy `/set-costume` + `/sprite neutral` or **`📦 Export Set (.zip)`** to download the full pack.
2. **Framing Presets & Conflict Prevention:** Choose from 5 built-in presets (*Full-Body Seated*, *Full-Body Standing*, *Three-Quarter / Thigh-Up*, *Waist-Up Portrait*, *Close-Up Head & Shoulders*) or save your own custom presets (**`💾 Save As Preset`**). Use **`⤢ Expand`** on **Framing Prompt Override** to read or edit the full framing directive; NexCore automatically strips conflicting posture/furniture words from your profile/attire.
3. **Live Wardrobe & Custom Anchor:** Pick any saved outfit from **Active Attire & Styling** (`[Equipped]` marked) or edit the attire text in place and click **`💾 Update Wardrobe Preset`**. Keep **`Use Character Card Avatar as Visual Reference`** checked or click **`📁 Upload Custom Anchor`** to import a custom reference image.
4. **28 ST Emotions, Per-Card Prompts & Batch Controls:** Click **`Load Default 28 ST Emotions`** (or **`+ Add Missing Standard Emotions`** / **`+ Add Emotion`**), edit any card's expression cue directly in its bottom input, lock the **Seed** (**`🎲 Randomize` / `🔒 Locked`**), pick **Aspect** (`3:4`, `2:3`, `9:16`), **Batch Delay** (`1.5s–5s`), and **Edge Cleanup** (`0–3px`), and preview cutouts with **`🏁 Checkerboard Preview`** or **`👁️ ST Stage Preview`**.
5. **Consistency Badges & Re-Roll:** Click **`Generate Anchor Only (Neutral)`** first, then **`▶ Resume / Generate Missing`**. Each card displays **`Anchor`**, **`✓ Consistent`**, or **`⚠️ Drift`**—click **`↻`** to re-roll any single expression, **`⚠️ Regenerate Failed Only`** after a partial batch, or **`🗑️`** to clear a single `.png`.

![Screenshot: Sprite Studio v2 modal showing Multi-Set selector, Framing Presets, Live Wardrobe, and consistency badges](./images/ch5-sprite-engine.png)

### Stage Controls & Docked Biometrics HUD
- **Snug Stage Container, Move & Resize:** The sprite stage container shrinks cleanly to match the rendered image's actual height so there is zero dead vertical space above your character's head. Drag the on-stage sprite anywhere on the left stage and drag its bottom-right corner diagonally to scale proportionally (or click the **`↺`** reset handle on hover to restore default position and size).
- **Emotion Switching:** Leave SillyTavern's built-in **Character Expressions** extension enabled (for emotion classification); NexCore automatically hides SillyTavern's duplicate built-in sprite holder and displays only the movable `#lodge-sprite-stage` sprite with a small `<Name> · <emotion>` badge at the bottom.
- **Docked Stage Biometrics HUD:** Directly above the sprite sits the dark-glass **Stage Biometrics HUD**, showing a live P-QRS-T heartbeat waveform, numeric `BPM` + arousal score, a one-line `Somatic Tell` ticker, and clickable character pills for everyone in your active chat or group. Leave **`🎯 Auto`** enabled to follow whichever character just spoke, click any character pill to lock onto their vitals, click **`🧬`** to jump straight into their full Character Dossier, or click **`▾ / ▸`** to collapse the HUD into a compact strip.

---

## Chapter 6: Character Dossier, Bidirectional `.png` Sync & Live Somatic Biometrics

Open **Command Console -> `🧬 Character Dossier`** (or click **`🧬`** on the Docked Stage Biometrics HUD) to inspect and edit any character across all realms in one unified window. The Dossier always layers cleanly in front of on-stage sprites and remembers your preferred window size across sessions:

- **Left Roster Directory:** Filter by **Realm**, **Category** (`Humans`, `Animals & Mounts`, `All`), or search by name. Each row shows a live pulse dot colored by the character's latest `Nervous System Mode`.
- **Tab 1 — `💓 Somatic Telemetry`:** Watch the live animated P-QRS-T **ECG Oscilloscope** driven by the character's latest `BPM` and `Nervous System Mode` (`Baseline`, `Guarded Tension`, `Heightened Arousal`, `Adrenaline Spike`), inspect their latest **Somatic Tell**, **Contact Reaction**, and **Lingering Inertia**, and explore the **Emotional & Arousal Trajectory Graph** (hover/click any turn or overlay a second character via **Compare Character**).
- **Tab 2 — `🪪 Profile & Card Editor`:** View and edit the character's full, unclipped **Description**, **Personality**, **Scenario**, **First Message**, **Tags**, **Category**, and multi-realm **entity_realms** roles. Clicking **`💾 Save & Sync to MariaDB + .png`** updates MariaDB and rewrites/mirrors the `.png` card across `:8011` and `:8012` (and editing in SillyTavern's native editor syncs back automatically).
- **Tab 3 — `👗 Wardrobe & Location` & Tab 4 — `🧠 Canon Beats`:** Check current location, one-click equip or top up outfits, and review relationships and linked lore fragments.

---

## Chapter 7: Diagnostics, Logs & Safe Restarts

### 1. Checking Token Counts (**View Last 10 Vertex Calls**)
- Click **Command Console -> `View Last 10 Vertex Calls`** to inspect the exact prompts sent to Vertex AI, response status (`OK` / `BLOCKED`), and `promptTokenCount` / `candidatesTokenCount`.
- Click any row to inspect the full JSON payload saved in `E:\sillytavern\logs\vertex-wire\`.

![Screenshot: View Last 10 Vertex Calls modal showing prompt token counts, caller source, and OK/BLOCKED badges](./images/ch6-vertex-wire-viewer.png)

### 2. Watching Live Turn Retrieval (**📟 Server Logs**)
- Click **Command Console -> `📟 Server Logs`** to open the **Live Server Console**.
- Filter by **`All Output`**, **`NexCore Only`**, or **`Errors / Warnings`**.
- Keep **`Verbose Turn Logs`** checked to see a clean 2-line summary on every turn:
  - `[INFO] [nexcore] Query -> realm=... cast=[...] | T1=~...t | T2=... frags/~...t | T3=... hits/~...t`
  - `[INFO] [nexcore] Vertex st-main-chat (...) -> HTTP 200 | prompt=...t cand=...t | ...ms`
- Need to inspect the exact assembled prompt blocks? Check **`Log prompts to console (Browser + Live Server Console)`** under **Distillation & Scan Settings** to print `[nexcore] === FULL PROMPT PAYLOAD ===` (Tier 1, Depth 1, Author's Notes, Tier 2, Tier 3) into both the browser DevTools console and the **Live Server Console**.

![Screenshot: Live Server Console filtered to NexCore Only showing real-time Query and Vertex turn lines](./images/ch6-live-server-console.png)

### 3. Safe Server Restarts (**🔄 Restart ST**)
- Never kill `node.exe` globally in Task Manager (that can interrupt other tools).
- Instead, click **Command Console -> `🔄 Restart ST`** and choose **`Restart This Instance`** or **`Restart Both (:8011 & :8012)`**. The page will poll `/health` and reload automatically once the server is back online.

### 4. One-Command Database Backup
Before major bulk edits or migrations, back up your entire MariaDB database (`sillytavern_lore`) from PowerShell:

```powershell
mysqldump -h 127.0.0.1 -u sillytavern -p --single-transaction --routines sillytavern_lore > E:\sillytavern\backups\sillytavern_lore_backup.sql

---

## Phase 7–9 Features & Workflows (NexCore v2.0)

### 1. General Tools vs. Admin Tools & General Config
* **General Tools** keeps everyday RP controls front and center: **RP Roster**, **Character Dossier**, **Wardrobe / Boutique**, **Sprites**, **Knowledge Base**, **Archive**, **Growth**, **Distill**, and **Scene Prompt**.
* **Admin Tools** groups system configuration and diagnostics: **General Config**, **Test Query**, **DB Health**, **Server Logs**, **Rewind DB**, **Sync ST Chars**, **Transfer Chats**, **View Last 10 LLM Calls**, **Toolkit**, **Token Audit**, **Export Lorebook**, and **Restart ST**.
* Open **General Config** to configure your Worker LLM provider (Google Gemini, OpenAI-Compatible, or SillyTavern Active Profile), model assignments, simulation tick cadence, review gate mode (Auto-Commit vs. Stage for Approval), and **World & Setting Identity** (Default World / Realm Name, Default Sprite Visual Style, Off-Site / Fallback Zone Name, World Atmosphere / Genre Tag).

### 2. Managing Realms in RP Roster
* Use **+ New Realm**, **Rename Realm**, and **Delete Realm** directly in the RP Roster header bar.
* Renaming the primary realm or updating Default World / Realm Name in **General Config** immediately updates the top NexCore drawer banner (NEXCORE // <REALM>) and persists across server restarts.
* Use the lock icon beside Location, Attire, Assignment, or Status in RP Roster or Character Dossier to prevent automated background workers from overwriting manually curated character state.

### 3. Knowledge Base, Dynamic Story Arcs & Polish with AI
* Open **Knowledge Base** to filter by Realm, Entry Type (Lore Block, Memory Record, Canon Beat, Directive), or Story Arc.
* Inside any entry editor, select **+ New Story Arc...** from the Story Arc dropdown to create a new arc scoped to the selected realm.
* Enter rough notes in **Full Content** and click **Polish with AI** to expand them into lore-ready prose matching your world identity; click **Undo Polish** if you want to revert before saving.

### 4. Boutique Outfit Builder: + Add Item & Import CSV / JSON
* In **Wardrobe / Boutique → Boutique Outfit Builder**, click **+ Add Item** to add a single garment to any of the 7 canonical slots (Outerwear, Dress / Full Set, Top, Bottom, Footwear, Accessories, Intimates).
* Click **Import CSV / JSON** to download a **Sample CSV** or **Sample JSON** template (item_name, slot, brand, color, style_tag, description), click **Browse CSV / JSON File...**, verify the live parsed item count badge, and click **Import Items**.
* Use **Polish Model** and **Polish with AI** to refine assembled outfit descriptions into crisp sensory attire prompts.

### 5. Sprite Studio: 28 Standard Emotions & Import from ST Folder
* New sprite sets initialize with all **28 standard SillyTavern expression slots**.
* If you already have .png or .webp expression sprites in SillyTavern's data/default-user/characters/<Character>/ folder, click **Import from ST Folder** in the Sprite Studio toolbar to import and mark them Completed immediately.

### 6. Diagnostics & Portability (Token Audit, Export Lorebook, Rewind DB)
* **Token Audit:** Displays the exact per-section token breakdown (Environment, Room Props, Triggers, Somatic HUD, Attire, Location & Roster, Agendas, Knowledge Base) from your latest prompt injection.
* **Export Lorebook:** Exports your active realm's characters, room props, and Knowledge Base entries as a standard SillyTavern World Info .json file.
* **Rewind DB:** Opens a dark modal showing recent chat turns so you can cleanly roll back MariaDB messages, somatic history, and turn-stamped Knowledge Base entries to any prior message index.

### 7. Retail Auto-Mapper & Dedicated 8th `Intimates` Slot (Sprints 9.9e–9.9g)
* **Retail JSON/CSV Auto-Mapping:** Importing external retail catalogs automatically maps `name`/`family`/`genericLabel`/`price` fields and classifies garments (e.g., thongs, garters, lingerie, heels, coats) into the correct Boutique slots.
* **Dedicated `Intimates` Row:** The Boutique Outfit Builder now includes a dedicated 8th **Intimates** slot alongside two **Accessory** slots, outputting `Intimates: <item>` cleanly in the ensemble preview, saved `slots_json`, and RP context injection—even when saving an intimates-only ensemble.

### 8. Knowledge Base Bulk Selection & Mass Delete (Sprint 9.9h)
* **Row Checkboxes & `Select All`:** Use the leading checkbox column (or the header `Select All` checkbox) in **Knowledge Base** to select multiple entries without opening the inspector.
* **Bulk Delete Warning:** Click **`Delete Selected (N)`** in the Knowledge Base toolbar to review the selected entry titles in a confirmation modal and permanently delete them in one batch.

### 9. Persistent Extensions Drawer & Scroll Position (Sprint 9.9i)
* Closing any NexCore modal (via `Close`, `×`, backdrop click, or `Escape`) now keeps SillyTavern's Extensions drawer open and restores your exact scroll position and focus right back to the NexCore panel.

### 10. Universal Drawer Guard & Token Audit Preservation (Sprint 9.9j)
* **Token Audit** and all other NexCore modals now preserve the Extensions drawer (`#rm_extensions_block`) and scroll position across `Close`, `×`, backdrop click, and `Escape`, even during drawer transition animations.

### 11. Knowledge Base Distinct Entries & Live Arc Filter (Sprint 9.9k)
* **Distinct `+ New Entry` Saves:** Every new Knowledge Base entry created via `+ New Entry` now saves as its own distinct record without overwriting prior entries.
* **Live `All Arcs` Dropdown:** Creating a new Story Arc inside an entry immediately updates the main **Knowledge Base** `All Arcs` filter dropdown on save or refresh.

### 12. Dual-Tab RP Roster, Keyword Generator, Archive Delete & Dossier Sync Notes (Sprint 9.9l)
* **Automatic Character Card Hydration & `F5` Sidebar Refresh:** Selecting a SillyTavern character card automatically syncs its fields into NexCore's MariaDB roster. When you edit and save changes back to the `.png` inside **Character Dossier** (`Save & Sync to MariaDB + .png`), press **`F5`** to refresh SillyTavern's sidebar portrait/card cache.
* **Dual-Tab RP Roster:** Switch between **Characters & Cast** (roster table, locations, attire, assignments, field locks) and **Locations, Realms & World State** (Environment Date/Time & Weather, Manage Locations, **Spatial Connections / Edges — Sight-Lines & Acoustic Bleed**, **Room Props & Persistent Objects**, and **Zone Tripwires & Automated Triggers**).
* **Knowledge Base Keyword Generator:** Click **`Generate Keywords`** next to Trigger Keys in any Knowledge Base entry to auto-populate 6–10 high-signal trigger terms.
* **Chat Archive Delete & Promote:** Each Chat Archive card now includes a **`Delete`** button (with confirmation) alongside polished **`Promote to Knowledge Base`** and **`Save Entry`** controls.

### 13. SillyTavern Theme Adherence (`--nc-*` Tokens) (Sprint 9.9m)
* NexCore modals, tables, inputs, and action buttons now adapt automatically to your active SillyTavern theme (`SmartTheme` colors) with high-contrast opaque `color-mix()` surfaces.

### 14. Neutral Theme Base & Main Drawer Adherence (Sprint 9.9n)
* Removed all remaining cool blue-slate gradients and backgrounds from the main NexCore Extensions drawer, hero banner, badges, and tool tiles so warm, sepia, dark, or custom SillyTavern themes render with zero blue tinting.

### 15. Dynamic Mode Status Line (Sprint 9.9o)
* The NexCore drawer status line now dynamically displays **`Mode: Active RP`** during normal roleplay or **`Mode: Director Booth`** when Director Booth mode is active.


---

## Sprint 9.9p Update — Origin-Scoped Realms & Bulk Move to Realm in Knowledge Base

- **Independent Active Realm per SillyTavern Port:**
  - Your active realm choice in `:8011` (Production RP), `:8012` (Director's Booth, defaulting to `Director_Booth`), and `:8013` (Isolated Dev) is now stored separately per origin and port so switching realms in one tab never changes the others.
- **Reassigning Knowledge Base Entries Across Realms:**
  - **Single entry:** Open the entry in the Knowledge Base **Entry Inspector** and use the **Realm / World** dropdown, then click **Save Changes**.
  - **Multiple entries:** Check the row boxes in the **Knowledge Base** table, choose a destination from **Move to Realm...** next to **Delete Selected (N)**, and click **Move**.


---

## Sprint 9.9q Update — Knowledge Base Bulk Move Verification

- Hardened `POST /api/plugins/nexcore/fragments/bulk-move-realm` so bulk realm reassignment reports the exact `moved` count from MariaDB and surfaces a clear error if no matching `fragment_id` rows were updated.


---

## Sprint 9.9r Update — Knowledge Base Row Realm Badges

- Every entry in the **Knowledge Base** table now displays a compact **Realm badge** (e.g., `The Thorne Estate`, `Baker Lake Lodge`, `Director_Booth`, or `Global / Unassigned`) in its subtitle line so you can see its assigned Realm even when viewing `All Realms` or `Untriggered (No Keys)`.


---

## Sprint 9.9s Update — Timeline Rewind & Clean Extension Startup

- Fixed **Rewind DB** (`POST /api/plugins/nexcore/timeline/rewind`) for string-based `chat_sessions.session_id` values and removed leftover manifest-less `lodge-lore` extension folders from `public/scripts/extensions/third-party/` across all instances.


---

## Sprint 9.9t Update — Auto-Generate Trigger Keys in Knowledge Base

- **Bulk Trigger Key Generation:** Select one or more entries in **Knowledge Base** and click **Generate Keys** (or click **Generate Keys** directly while viewing **Untriggered (No Keys)**) to automatically extract high-signal trigger keys from each entry's title and content.
- **Single-Entry Preview:** In the **Entry Inspector**, click **Auto-Generate Keys** next to the **Trigger Keys** field to populate suggested keys before clicking **Save Changes**.


---

## Sprint 10.1 Update — Hierarchical Locations & Spatial Inspector

- **Collapsible Location Tree:** Knowledge Base entries assigned a **Parent Location** now nest cleanly beneath their parent with `▾` / `▸` expand/collapse carets and a `↳ Parent` breadcrumb pill.
- **Spatial & Hierarchy Inspector:** Open any Knowledge Base entry (or click **+ New Entry**) to set **Parent Location**, **Map Scale** (`realm`, `region`, `building`, `wing`, `room`), **Unit Scale (m)**, **(X, Y, Z)** coordinates, and **Plot on 2D Map**.


---

## Sprint 10.1b Update — Sprite Studio Realm Filter, Add Prop & Smart 80/20 Dedupe

- **Sprite Studio Realm Filter:** Use the new **Realm:** dropdown in Sprite Studio (`All Realms` or any specific realm) to browse and generate sprites for characters in any world.
- **Smart 80/20 Dedupe & Classify:** Open **Knowledge Base -> DB Hygiene Audit -> Smart 80/20 Dedupe & Classify** to run a **Dry Run Preview** for $\ge 80\%$ near-duplicates and mis-typed scene memories before soft-archiving duplicates and reclassifying entries.


---

## Sprint 10.1c Update — Merge Drawer Polish & Typo-Aware Dedupe

- **Custom Merge Drawer:** **Merge & Archive Others** and **Merge & Delete Others** now render cleanly on a single line without wrapping.
- **Typo-Aware Winner Selection:** **Smart 80/20 Dedupe & Classify** automatically penalizes consecutive doubled-word typos (e.g., `"The the"`) so clean edited entries win over raw drafts.


---

## Sprint 10.1d Update — Baker Lake Lodge Realm Pill & Inline Room Creator

- **Realm Pill Labels:** The RP Roster realm pill bar always displays the live MariaDB realm name (e.g., `Baker Lake Lodge (38)`).
- **Room Props & Spatial Connections:** Room dropdowns (`#nexcore_obj_loc`, `#nexcore_edge_from`, `#nexcore_edge_to`) stay synced with the active realm's locations and include **`+ New Room / Location...`** at the bottom to create and select a new room inline.


---

## Sprint 10.1e Update — Scrollable World Tab & Exact Realm Character Counts

- **World Tab Scrolling:** The **Locations, Realms & World State** tab in **RP Roster** now scrolls smoothly down to **Spatial Connections**, **Room Props**, and **Zone Tripwires** even in large realms.
- **Exact Realm Counts:** RP Roster realm pills and character lists now match each character's primary `home_realm_id` cleanly so all realm pills sum to the exact `All Realms` total.


---

## Sprint 10.1f Update — Clean `Parent Location` Selector

- **Filtered Parent Locations:** In the Knowledge Base **Entry Inspector**, the **Parent Location** dropdown now lists only active **Lore Block (`world_lore`)** entries from the selected realm, sorted from broad containers (`realm`, `region`, `building`) down to `wing` and `room`.


---

## Sprint 10.1g Update — 1-Click `Lore / Spatial` Portal on Location Cards

- **Manage Locations Portal:** Click the map-pin (**Lore / Spatial**) button on any location card in **RP Roster -> Locations, Realms & World State -> Manage Locations** to jump straight to its dedicated Lore Block, edit its parent umbrella Lore Block, or spin up a child room node with `(X, Y, Z)` coordinates.
- **Two-Way Rename Sync:** Renaming a room in **Manage Locations** automatically updates the title of its exact dedicated `world_lore` entry in the Knowledge Base.


---

## Sprint 10.1h Update — Dedicated Location, Character & Wardrobe Entry Types

- **Cleaner Knowledge Base Categories:** Entries are now cleanly separated into **Location / Architecture** (`LOC`), **World Lore** (`WORLD`), **Character Lore** (`CHAR`), and **Wardrobe / Outfits** (`WARDROBE`).
- **2D Map & Parent Locking:** Only **Location / Architecture** entries appear in **Parent Location** and on the **2D Spatial Tree**.
- **Domain Classifier:** Open **DB Hygiene Audit -> Smart 80/20 Dedupe & Classify** and click **Classify Lore Domains (Dry Run)** to preview how legacy `world_lore` entries sort into `location`, `wardrobe`, and `character_lore`.


---

## Sprint 10.1i Update — Repeated Lorebook Import Deduplication

- **Contact Profile Protection:** `Contact Profile -%` entries are now excluded from fuzzy 80% clustering so distinct character contacts sharing a template header are never false-flagged as duplicates.
- **Repeated Import Cleanup:** Removed remaining duplicate `location` and `character_lore` lorebook imports in `sillytavern_lore` while preserving all `265` `Contact Profile -%` entries.


---

## Sprint 10.2 Update — Interactive 2D Architectural Spatial Map

- **Launch Spatial Map:** Click **2D Spatial Map** directly in **Extensions -> NexCore -> General Tools** (opens the Spatial Canvas directly without opening World Ledger behind it), or click **Spatial Map** in either the **World Ledger** toolbar or **RP Roster -> Locations, Realms & World State** to view your realm's 2D architectural blueprint.
- **Floorplans & Direct Manipulation:**
  - Drag rooms to reposition `(X, Y)` coordinates (auto-saved to MariaDB), double-click buildings/wings to drill down into interior rooms, switch **Floor Z** levels (`+ New Floor`), toggle **Sight-Lines / Edges** and **Character Pins**, or click empty grid to **+ Plot Location Here**.


---

## Sprint 10.2c Update — Auto-Arrange Grid & Map Backdrop Overlay

- **Auto-Arrange:** Click **Auto-Arrange** in the **Spatial Map** header to arrange all visible rooms on the current floor into a clean non-overlapping grid.
- **Map Backdrop Overlay:** Paste any aerial photo or floorplan image URL into **Map Backdrop URL** (with opacity slider and toggle) to display a custom visual backdrop behind the 2D blueprint grid.


---

## Sprint 10.2c1 Update — Per-Floor Map Backdrops & Room Visual Previews

- **Persistent Floor Backdrops:** Click **Save Backdrop** (or press Enter in **Map Backdrop URL**) to save a dedicated aerial or floorplan image and opacity for each Realm Root, building, or floor `Z` level in MariaDB.
- **Room Visual Previews:** Attach a **Room / Location Image URL** in the Spatial Inspector and click **Save Pos** to display a thumbnail preview (click to enlarge) and a `📷` badge on the room card.


---

## Sprint 10.2d Update — Spatial Visual Gallery Picker

- **Browse Gallery:** Click **Gallery** next to **Map Backdrop URL** (top toolbar) or **Room / Location Image URL** (Spatial Inspector) inside **Spatial Map** to pick any aerial, floorplan, or interior render from `shared_spatial_img` with instant save and preview.


---

## Sprint 10.2e Update — `The Thorne Estate` Coastal Drone Floorplan

- **Clean Estate Root Map:** **The Thorne Estate** now opens on **Spatial Map** with **15** primary coastal drone landmarks over the aerial drone overview (`thorne_drone_overview.jpg`).
- **Interior Drill-Down:** Double-click **The Great House** (`36` rooms/wings), **THE BOWER** (`15` rooms), **The Underground / Crucible** (`9` subterranean rooms at `Z = -1`), or **The Reserve** (`3` trail areas) to explore their arranged interior floorplans.


---

## Sprint 10.2d-polish Update — Spatial Gallery Thumbnails & Captions

- **Gallery Picker Polish:** Thumbnails in the **Spatial Visual Gallery** now render at a consistent `16:10` aspect ratio in a `180px+` responsive grid with clean readable captions and full-filename hover tooltips.


---

## Sprint 10.2d-backdrop-gallery Update

- Confirmed **Gallery** (`#nc_sp_bg_gallery`) beside **Map Backdrop URL** immediately sets, saves, and previews the selected image as the current floor's backdrop.


---

## Sprint 10.2f Update — Floating Map-Only Widget (`Pop Out`)

- **Pop Out to Chat:** Click **Pop Out** in the top-right header of the **Spatial Map** modal to switch to a compact, non-blocking floating map window over your chat/character view.
- **Move & Resize Anywhere:** Drag the floating widget by its header bar and resize it from the bottom-right corner (`min 280×200`); its position and size are remembered automatically across reloads (`nc_spatial_mini_rect`).
- **Focused Navigation:** Switch realms, click **Up Level** or **Realm Root**, switch floors (`Z`), pan/zoom, and double-click container nodes to drill down without blocking the chat. For editing coordinates, plotting rooms, or changing backdrops, open the full **Spatial Map** from **RP Roster**.


---

## Sprint 10.2f-resize-fix Update — Smooth Floating Map Resizing

- **Automatic Canvas Refit:** Resizing the popped-out floating map widget now smoothly scales and re-centers both the backdrop and room nodes together, while keeping the header buttons (`Up Level`, `Realm Root`, `×`) cleanly visible even at narrow widths (`280px`).


---

## Sprint 10.2h Update — Auto-Follow Active Scene Location

- **Live Scene Tracking:** Enable **Auto-Follow** in the popped-out floating map widget header to automatically jump to your active character's current realm, building/wing container, and floor (`Z`) whenever a chat message or conversation switch updates the scene location.
- **Active Room Highlight:** The current scene's room node is highlighted with a pulsing cyan border and a **`LIVE`** badge (`#nc_sp_active_scene_node`), while manual **Up Level** / **Realm Root** navigation remains uninterrupted until the scene location actually changes.


---

## Sprint 10.2i Update — Automatic Room Description Carry-Over

- **Create Dedicated Child Room Node:** When creating a dedicated child room node from an umbrella lore block (e.g. creating `Angler Suite` from `Private Luxury Accommodations`), NexCore now automatically extracts the matching room's section, list item, or paragraph from the umbrella entry (or a clean summary excerpt if no sub-section matches) and prefills the new room's **Full Content** field.


---

## Sprint 10.2b Update — Category-Based Room Prop Seeder

- **One-Click Prop Seeding:** In **RP Roster** -> **Locations, Realms & World State**, click **Seed Props** next to **+ Add Prop** to preview and populate category-grounded room furniture, containers, and fixtures (`living_lounge`, `dining_kitchen`, `bedroom_suite`, `study_sanctuary`, `bath_spa`, `entry_billet`, `outdoor_grounds`) based on your realm's lore and spatial renders, without duplicating or overwriting existing props.


---

## Sprint 10.5 Update — NexCore AI Concierge (Holly) & Live DB Diagnostics

- **Concierge Quick-Launch:** Click **Concierge (Holly)** in **General Tools** to:
  1. **Install / Refresh Holly Card** (`Holly (NexCore Concierge).png`) directly into your SillyTavern character list so you can chat with Holly for guided help and live troubleshooting.
  2. Run 1-click live MariaDB diagnostics (**Diagnose Wardrobe**, **Diagnose Spatial**, **Diagnose Realms**) to immediately spot missing outfits, unlinked sprite sets, unpositioned map nodes, or realm mismatches.
- **Isolated System Knowledge:** How-to guides live inside the isolated **`NexCore Guide`** system realm (`is_system = 1`), keeping your story realms and RP prompts completely clean.


---

## Sprint 10.5 (Part 2) Update — Full Guide KB & System Telemetry

- **Ask NexCore Guide:** Click **Concierge (Holly)** -> **Ask NexCore Guide** to install/open `Holly (NexCore Concierge)` in one click. When chatting with Holly, she automatically receives live MariaDB system telemetry and answers from the expanded **15-entry `NexCore Guide`** system Knowledge Base.
- **In-Modal Checks:** Use **System Telemetry** or **Search Guide KB** right inside the Concierge modal for instant counts and how-to lookups without leaving your current chat.


---

## Lorebook `(X, Y, Z)` & Hierarchy Import/Export Update

- **Lossless Spatial Round-Trip:** Exporting a realm via **General Config** -> **Export Active Realm to ST Lorebook JSON** now embeds each room's `(X, Y, Z)` coordinates, floorplan scale, and parent/child hierarchy inside `extensions.world_info`.
- **Import ST Lorebook JSON:** Click **Import ST Lorebook JSON** right beside the export button in **General Config** to import World Info JSON files—restoring `(X, Y, Z)` coordinates, auto-linking prefix-separated room names (e.g. `Main Hall - East Lounge`) under their parent building, and automatically hiding non-spatial entries (`Weather`, `Routine`, `Census`, `Style Guide`, `Security Matrix`) from the 2D map.


---

## Phase 11 Update — Holly-Bound Interactive Tutorials

- **Step-by-Step Walkthroughs:** Open **Concierge (Holly)** -> pick a topic in **Guided Walkthrough** (`Setup`, `Architecture`, `Wardrobe`, `Spatial Map`, `Props & Triggers`, `Sprite Studio v2`, or `Live Diagnostics`) and click **Start Walkthrough** to read Holly's bound step-by-step guide alongside live diagnostics.
- **In-Chat Guided Help:** When chatting with **Holly (NexCore Concierge)**, ask *"Walk me through wardrobe"* or *"Tutorial on spatial"* to pull her step-by-step lesson directly into context alongside live MariaDB telemetry.


---

## Cross-Realm Lore Access Update (Holly)

- **Full KB Recall for Holly:** When chatting with **Holly** or **Holly (NexCore Concierge)**, NexCore now searches across all realms (`Baker Lake Lodge`, `The Thorne Estate`, `NexCore Guide`, etc.) so questions like *"Tell me about Bella's Thorne Estate history"* pull matching fragments from every realm, while normal story characters remain strictly isolated to their active realm.


---

## Knowledge Base Search & Holly Fragment Lookup Update

- **Boolean & Comma KB Search:** The **Knowledge Base** search bar now supports comma-separated terms (`Bella, Ashley`), `AND` / `OR` operators, `"quoted phrases"`, and `-term` / `NOT term` exclusions, automatically ranking the strongest matches first.
- **Exact Fragment Lookup with Holly:** Ask **Holly** to grab a specific ID (e.g., *"grab fragment ID #11310"*) to pull the exact MariaDB record across realms with strict DB grounding.


---

## Live Holly Chat Trace Fix

- **Reload Recommended (`Ctrl+Shift+R`):** After reloading SillyTavern so `handleDirectorDbQueryTag` picks up cross-realm defaults, Holly immediately retrieves exact fragment IDs (e.g. `#11310`) and conversational history questions (e.g. *"tell me about Bella and her Thorne days"*) across all realms (`Baker Lake Lodge`, `The Thorne Estate`, etc.).


---

## Expanded Guided Walkthroughs Update

- **Beginner-Friendly Step-by-Step Guides:** Every walkthrough in **Concierge (Holly)** (`Setup`, `How NexCore Thinks`, `Wardrobe`, `2D Spatial Map`, `Room Props & Triggers`, `Sprite Studio v2`, and `Live Diagnostics`) now spells out exact button/menu paths, plain-English explanations, what "good" looks like, and a quick troubleshooting tip—and updates immediately whenever you switch topics in the dropdown.


---

## Walkthrough Text Encoding Fix

- Cleaned up bullet, divider, and dash formatting in **Concierge (Holly)** -> **Guided Walkthrough** so all 7 walkthroughs render crisply with zero garbled characters.


---

## Privacy & Outbound Network Audit

- **Local-First Architecture:** NexCore communicates exclusively with your local SillyTavern server and MariaDB database, plus only the AI/image provider endpoints you explicitly configure (Vertex AI, Gemini API, custom OpenAI-compatible endpoint, or PixelLab for Sprite Studio). No background telemetry or third-party tracking calls are made.


---

## Local SQLite Mode (`E:\sillytavern\`)

- **Zero-Database-Server Local Mode:** Both `E:\sillytavern\SillyTavern` and `E:\sillytavern\SillyTavern2` now run NexCore against local `plugins/nexcore/data/nexcore.sqlite` files (`NEXCORE_DB_DRIVER=sqlite` in `plugins/nexcore/.env`) pre-loaded with your full `sillytavern_lore` dataset (`8,410` lore fragments, `316` entities, `73` outfits, `68` props, `51,046` archived chat messages). Your MariaDB credentials remain preserved in `.env` if you ever switch back (`NEXCORE_DB_DRIVER=mariadb`).


---

## Local SQLite Status Badge Fix

- Removed the leftover legacy `Lodge Lore (MariaDB)` extension drawer on `E:\sillytavern\SillyTavern` and `E:\sillytavern\SillyTavern2`, and updated NexCore's top status bar to show **`CONNECTED (nexcore.sqlite)`** and **`SQLITE LIVE`** when running in local SQLite mode.


---

## World Ledger (WL) & Lore & Memory Index (LMI)

- **World Ledger (WL)** *(formerly Knowledge Base / KB)* is your central repository in the NexCore drawer for world lore, character lore, memories, and directives.
- Inside World Ledger, the **Lore & Memory Index (LMI)** header provides one-click index filters (**All Index**, **Lore**, **Memories**, **Directives / Guidance**) alongside full search, realm filtering, bulk move/delete, and the 2D Spatial Map.



---

## Phase 8 — Scene Control Bar, Turn Undo & Continuity Nudges

- **Scene Control Bar:** Open/hide from **NexCore General Tools -> Scene Control Bar** (`#nc_p8_toggle_bar_btn`). You can drag the header to move it, resize it from the corner, collapse it, or reset its position.
    - *Upgrading from an earlier build or seeing overlapping widgets?* Click **Reset Position** (`↺`) on **Scene Control** to auto-fit **Biometrics HUD**, **Scene Control**, and **2D Spatial Map Pop Out** cleanly inside the left gutter.
- **Scene Loadouts:** Click **Save Current** to snapshot the active realm's time/weather, locations, and character outfits into a named preset, then select any preset and click **Apply** to switch scenes in one click.
- **Undo Last Turn State:** Click **Undo Last Turn State** to revert the most recent Auto-Distill or Scene Loadout mutation (location, attire, environment, and newly distilled fragments).
- **Soft Continuity Nudges:** After an AI reply, if a character's narrated outfit or location differs from their current DB state, a non-blocking banner appears with **Sync State to Narrative** (updates DB to match the story) or **Dismiss**.


---

## NexCore Workspace

- **Optional Companion Install:** Because the one-click installers only install NexCore core, add **NexCore Workspace** by copying `public/scripts/extensions/third-party/nexcore-v1-stage/` into `<SillyTavern>/public/scripts/extensions/third-party/nexcore-v1-stage/` *(folder name kept as `nexcore-v1-stage` for backward compatibility)*, then restarting SillyTavern.
- **Toggle On/Off:** Open SillyTavern's **Extensions -> NexCore Workspace** drawer and click **Toggle NexCore Workspace** (or enable **Auto-launch on startup**).
- **Left Fade-In Tool Rail & ST TopBar Pill:** SillyTavern's native top bar is hidden by default to keep the workspace uncluttered. Hover the left edge (or click the **Pin** icon) to reveal quick-launch icons (`Wardrobe`, `2D Spatial Map`, `World Ledger`, `Chat Ledger`, `Character Dossier`, `Sprites`, `Scene Loadouts`, `Concierge (Holly)`), the **ST TopBar** pill, and **Exit Workspace** at the bottom.
- **Top Pill:** Drag the compact top pill (`NEXCORE — <Location> | Realm: <Realm> · <BPM>`) or toggle Stage / Group Queue from its quick buttons (the full ECG Biometrics HUD remains on the right).
- **Floating & Dockable Group Queue:** Drag to move, resize from the corner, dock right, or collapse to a single pill; manage reply strategy, `Swap cards`, `Auto-Queue`, **Allow Self**, **Auto Mode** (turn delay), **Hide Muted Sprites**, force-next / mute / up / down, searchable A–Z `+ Add Member`, and drag-to-reorder. Double-click any member card to open their **Character Dossier** directly. `SPEAKING` clears on turn completion and `NEXT` advances dynamically.
- **Stage Overlay & Transcript Pills:** Compact `♥ Somatic` pills appear below character messages alongside a sleek anchored, resizable stage sprite overlay.
- **Import Card Lore -> NexCore DB (`:8013` Preview):** Selecting **More... -> Import Card Lore** on a character card scans `character_book` against `lore_fragments`, shows how many entries are new vs. duplicates, and imports only new entries directly into NexCore without creating or linking a flat `worlds/*.json` file.


---

## Phase 9 — Relationship Gauges, Fog-of-War Knowledge & Scene-Pacing (`:8013` & `E:\`)

- **Relationship Gauges:** Open **RP Roster -> Relationships & Knowledge** to set per-pair **Trust** (`-100..100`), **Tension** (`0..100`), **Affinity** (`-100..100`), and a short dynamic note. Active-cast dynamics are injected concisely into Tier 1.
- **Who Knows What (Fog of War):** In any **World Ledger (WL)** entry editor, set **Knowledge Visibility** to `Public`, `Witnessed Only`, or `Secret`, and check which characters know that fact. View the full matrix in **RP Roster -> Relationships & Knowledge**.
- **Scene-Pacing Beat Nudges:** Enable in **General Config -> Automation & Defaults** (set Turn Threshold and Style: `Balanced`, `Escalate`, or `Breather`), and use **Nudge Beat** / **Reset Beat** in the **Scene Control** bar.

### Top Workspace HUD — `BIO: ON` / `BIO: OFF` Toggle
- In the top **NEXCORE** pill (`#nc_v1_top_pill`), click **`BIO: ON`** / **`BIO: OFF`** to show or hide the **BIO Readings** biometric waveform HUD (`#lodge-stage-biometrics-hud`). Your preference is saved in `localStorage` (`nc_v1_bio_hud_visible`).
- When `BIO: ON` is active in a brand-new or 1-on-1 chat before `<somatic>` telemetry arrives, `#lodge-stage-biometrics-hud` displays a baseline reading (`72 BPM · Baseline · Waiting for <somatic> telemetry...`) and updates live as soon as telemetry is received.

### NexCore Workspace — `/` Slash Command Palette
- Type `/` at the start of `#send_textarea` (or after a `|` pipe) to open the **NexCore Slash Command Palette** (`#nc_v1_slash_palette`).
- Use the **Basic** (curated everyday commands) / **Advanced** (full `SlashCommandParser.commands` registry) header pills to switch views (persisted in `nc_v1_slash_mode`).
- Search by command name, alias, description, or plain-English task keywords (e.g., `outfit`, `branch`, `narrate`). Navigate with `↑`/`↓`, insert with `Enter`/`Tab` (or click), and dismiss with `Esc`.
- In **Advanced** mode, all registered commands (A–Z) are scrollable in the list with single-line summaries, while the full multi-line help text and arguments appear in the detail footer for the highlighted command.
- Hovering over any command row (or navigating with `↑`/`↓`) immediately updates the scrollable detail pane with the command's full signature, return type, aliases, full help text, and per-parameter types, defaults, and allowed enum/variable options.
- The palette uses a side-by-side split inspector (scrollable command list on the left, scrollable full signature/parameters/help inspector on the right, and a pinned keyboard hint footer).
- The somatic telemetry description inside `#lodge-stage-biometrics-hud` scrolls vertically when long and expands automatically as you drag the bottom-right resize handle.
- **Inline Argument & Enum Autocomplete:** After inserting `/command `, the palette switches to **Args** mode for unused named parameters (`arg=`) and **Values** mode for `enumList` options (`arg=val`).
- **Starter `/nc-*` Shortcuts:** `/nc-bio [on|off|toggle]`, `/nc-stage`, `/nc-queue`, and `/nc-slash [basic|advanced|toggle]`.

### Profile & Card Editor — `PNG Linked` & `ST Card` Actions
- Click **`PNG Linked`** under the character name in the Dossier / Profile & Card Editor to open the character's raw `.png` card in a new tab.
- Click **`ST Card`** (next to **Save State** and **Sprites**) to jump straight to that character's native SillyTavern character card editor.
- **Live `Stats` Tab (Dossier):** Open the **Stats** tab next to **Canon Beats** to view live First Interaction, Active/Total Chat Time, User vs. Character Messages/Words/Tokens, Swipes, a 40-turn SVG word chart, and a full comparison table computed directly from the active chat.

---
For planned features, future specs, and pre-production checklists, see [NEXCORE_ROADMAP.md](./NEXCORE_ROADMAP.md).
