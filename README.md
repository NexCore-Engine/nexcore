# NexCore v2.0 — Persistent World Engine for SillyTavern

**NexCore** transforms SillyTavern into a persistent, multi-realm RPG simulation backed by **MariaDB 10.11** (for large multi-user/multi-instance campaigns) or **Zero-Config SQLite** (built into Node.js 22+ for instant single-PC setups).

## Key Features

- **3-Tier Scoped RAG & Realm Isolation:** Hard realm firewalling keeps separate worlds and OOC meta-realms (`Director_Booth`) cleanly isolated while pulling Tier 1 live state, Tier 2 scoped lore, and Tier 3 `FULLTEXT` episodic recall in under 100ms.
- **Boutique v2 & 7-Slot Wardrobe Physics:** Tracks `outerwear`, `top`, `bottom`, `dress`, `footwear`, `accessories`, and `intimates` with mutual exclusion masks, deterministic concealment (`closed` vs. `unzipped` / `removed`), sensory quick-tags, and post-turn attire delta extraction.
- **Docked Stage Biometrics HUD & Character Dossier:** Live P-QRS-T ECG waveform, group-chat speaker auto-follow, bidirectional `.png` card sync, and unified per-character state editing (`Estate`, `Location`, `Equipped Outfit`, `Assignment`, `Status`, `Sprites`, and `Agendas`).
- **Sprite Studio v2:** Multi-Endpoint Adapter System (`GCP Vertex AI`, `Google AI Studio`, `PixelLab`, `Custom REST`), likeness-lock visual reference priority, 28-emotion sets, and neural background removal.
- **Chronometry, Spatial Adjacency & Fog of War:** In-world clock & weather (`realm_environment`), room-to-room sight-lines & acoustic bleed (`location_edges`), and `witnessed_by_json` memory filtering.
- **Sentience Agendas, Room Props & Zone Triggers:** Persistent `world_objects`, automated `world_triggers`, and staggered off-stage `character_agendas` simulation ticks.
- **Model-Agnostic Worker Adapter & Safeguards:** Unified `callWorkerLLM` supporting Google Gemini, OpenAI-compatible/local endpoints, and Vertex AI; per-field padlock locks (`locked_fields_json`), optional Delta Review Gate, Timeline Rewind (`POST /timeline/rewind`), Prompt Token Budget Inspector, and 1-click SillyTavern World Info Lorebook export.

---

## Quick Installation (One-Click Installer)

**Requirements:** SillyTavern `1.19.1+` and **Node.js `v22.16+`** (for built-in `node:sqlite`).

1. **Download or clone** this release folder.
2. **Run the one-click installer** for your OS:
   - **Windows:** Double-click `NexCore_Installer.bat`
   - **Linux / macOS:** Run `bash NexCore_Installer.sh`
   *(The installer copies `plugins/nexcore/` and `public/scripts/extensions/third-party/nexcore/`, runs `npm install`, enables `enableServerPlugins: true` in `config.yaml`, and leaves SQLite zero-config by default.)*
3. **Restart SillyTavern** and open **Extensions -> NexCore**. Confirm the status badge reads **`SQLITE LIVE`**.
   - On first boot, NexCore automatically creates `plugins/nexcore/data/nexcore.sqlite` and initializes the full schema—no manual database setup required.
   - See `docs/NEXCORE_USER_GUIDE.md` for full feature usage.

<details>
<summary><strong>Manual Installation (Advanced)</strong></summary>

1. Copy `plugins/nexcore/` into `<SillyTavern>/plugins/nexcore/`.
2. Run `npm install` inside `<SillyTavern>/plugins/nexcore/`.
3. Enable server plugins in `<SillyTavern>/config.yaml`:
   ```yaml
   enableServerPlugins: true
   ```
4. Copy `public/scripts/extensions/third-party/nexcore/` into `<SillyTavern>/public/scripts/extensions/third-party/nexcore/`.
5. **Database Mode:**
   - **SQLite (Default):** No `.env` needed; `plugins/nexcore/data/nexcore.sqlite` auto-creates on startup.
   - **MariaDB (Optional):** Copy `plugins/nexcore/.env.example` to `plugins/nexcore/.env`, set `NEXCORE_DB_DRIVER=mariadb` with your `LORE_DB_*` credentials, and import `plugins/nexcore/schema.sql`.

</details>

---

## NexCore Workspace (Optional Companion Extension)

**NexCore Workspace** provides a focused roleplay shell with a pinnable left tool rail, integrated top biometrics/location bar, floating Group Queue, and `/` slash-command palette.

1. Copy `public/scripts/extensions/third-party/nexcore-v1-stage/` into `<SillyTavern>/public/scripts/extensions/third-party/nexcore-v1-stage/`.
2. **Restart SillyTavern** and open **Extensions -> NexCore Workspace** (enable it if disabled).
3. Click **Toggle NexCore Workspace** (and optionally check **Auto-launch on startup**).
4. **Tips & Upgrades:**
   - Use the top-left thumbtack icon to pin or auto-hide the Workspace rail, or click **Exit Workspace** at the bottom of the rail to return to the standard SillyTavern layout.
   - If upgrading from an earlier build and floating widgets overlap, click **Reset Position** (`↺`) on **Scene Control** to auto-fit **Biometrics HUD**, **Scene Control**, and **2D Spatial Map Pop Out** cleanly inside the left gutter.

---

## License

Licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)**. See `LICENSE` and `COMMERCIAL_SCOPE.md`.
