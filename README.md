# **NexCore**

# **Narrative Management & Analytics Portal for SillyTavern**

**NexCore** is a local-first database, world-state engine, and narrative intelligence portal built on top of SillyTavern. It replaces flat-file limitations with structured multi-realm memory, live somatic telemetry, spatial 2D floorplans, wardrobe/sprite management, and (in V3) dashboard-style story intelligence.

# **Core Features**

* **Dual Database Backend (`sqlite` or `mariadb`)**  
  * Run zero-server **local SQLite** (`nexcore.sqlite`) out of the box, or connect to **MariaDB** for multi-window / multi-user production setups.  
* **3-Tier Scoped Memory & Auto-Distill**  
  * Automatically injects live scene state (Realm, Location, Equipped Outfits, Active Agency), scoped canon lore (`World Ledger`), and episodic recall from older turns—with optional background Auto-Distill.  
* **Character Dossier & Bidirectional `.png` Sync**  
  * Unified Dossier modal with live **Somatic Telemetry** (animated P-QRS-T ECG oscilloscope \+ arousal trajectory), full **Profile & Card Editor**, **Wardrobe & Location**, **Canon Beats**, and live **Stats** (plus one-click `PNG Linked` and `ST Card` deep links).  
* **2D / Z-Floor Spatial Map & Room Props**  
  * Interactive floorplans with drag-and-drop `(X, Y)` room positioning, floor `Z` levels, sight-line/acoustic edges, persistent room props, zone tripwires, aerial backdrops, and a pop-out floating map widget with Auto-Follow.  
* **Boutique Wardrobe & Sprite Studio v2**  
  * 8-slot outfit builder (including dedicated `Intimates` and `Accessories` slots), CSV/JSON retail auto-mapping, starter wardrobes, and multi-set 28-emotion sprite generation packs.  
* **Stage Workspace & Slash Command Palette**  
  * Clean full-stage layout with docked Biometrics HUD, drag-and-drop Group Queue, and a split-inspector `/` Slash Command Palette with inline argument/enum autocomplete.  
* **In-App AI Concierge (`Holly`)**  
  * Guided walkthroughs, live DB diagnostics, and cross-realm World Ledger (WL) lookups directly inside SillyTavern.

# **Quick Installation**

* **Prerequisites**  
  * **Node.js v22+** (required for built-in `node:sqlite`)  
  * **SillyTavern server plugins enabled**: set `enableServerPlugins: true` in SillyTavern's `config.yaml`  
* **Step 1: Install the NexCore plugin & extension into your SillyTavern instance**  
  * Server plugin: `plugins/nexcore/`  
  * Client extension: `public/scripts/extensions/third-party/nexcore/`  
  * Run `npm install` inside `plugins/nexcore/` if dependencies are not already bundled.  
* **Step 2: Database Configuration (Optional)**  
* NexCore defaults to local SQLite (`nexcore.sqlite`) out of the box with zero configuration required.  
  * Only if using **MariaDB**, copy/create `plugins/nexcore/.env` (referencing `plugins/nexcore/.env.example`) and set `NEXCORE_DB_DRIVER=mariadb` along with your DB credentials.  
* **Step 3: Restart SillyTavern and verify installation**  
  * Restart the application and open **Extensions \-\> NexCore** to verify your status badge (`SQLITE LIVE` or `MARIADB LIVE`).  
* **Step 4: Launch Concierge (Optional)**  
  * Open **Concierge (Holly)** to install the guided assistant card and run initial diagnostics.

# **Documentation Directory**

| Document | Path | Scope & Purpose |
| :---- | :---- | :---- |
| **User Guide** | `docs/NEXCORE_USER_GUIDE.md` | Everyday creative workflows and feature operational guides. |
| **Roadmap & V3 Spec** | `docs/NEXCORE_ROADMAP.md` | Planned V3 feature tracks, Admin Console / Story Beat Analyzer spec, and pre-production checklists. |
| **Source License** | `LICENSE` | Verbatim official GNU AGPL-3.0 text for extension source code (Licensee scanner compatible). |
| **Commercial Content Scope** | `COMMERCIAL_SCOPE.md` | Licensing boundaries for commercial content packs, lorebooks, boutique catalogs, and brand assets. |
| **Third-Party Notices** | `THIRD_PARTY_NOTICES.md` | Lucide inline SVGs ISC license and audited package.json dependency notices. |
| **Privacy & Security** | `PRIVACY.md` / `SECURITY.md` | Local-first architecture guarantees, data-flow boundaries, and vulnerability disclosure policies. |

# **License Summary**

The **NexCore extension source code** is licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)** to match SillyTavern. Proprietary content and data packs (including Starter World Packs, curated lorebooks, boutique catalogs, and sprite/asset packs sold separately) are not covered by AGPL-3.0 and remain under separate commercial/personal-use terms. See `LICENSE` for the extension source license and `COMMERCIAL_SCOPE.md` for content pack terms.

### **AI Concierge (Holly) Disclaimer**

Holly is an in-app assistant persona powered by the external or local LLM you configure. Her responses—including troubleshooting steps, SQL queries, and diagnostic interpretations—are AI-generated and may be inaccurate or incomplete. Always verify suggested changes and maintain backups before running destructive database or file operations (such as `DELETE`, `DROP`, or `Rewind DB`). Holly is strictly a NexCore helper persona and does not provide professional IT, legal, medical, or financial advice. NexCore and its authors are not liable for actions taken based on AI-generated outputs.

NexCore is an independent extension and is not affiliated with or endorsed by SillyTavern.