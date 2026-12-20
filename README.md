# NexCore v2.0 — Persistent World Engine for SillyTavern

**NexCore** transforms SillyTavern into a persistent, multi-realm RPG simulation backed by **MariaDB 10.11** (for large multi-user/multi-instance campaigns) or **Zero-Config SQLite** (built into Node.js 22+ for instant single-PC setups).

![NexCore v2.0 Workspace Stage](./docs/images/v2-hero-banner.png)

## Key Features

- **3-Tier Scoped Memory & Realm Isolation:** Keeps separate worlds and out-of-character planning realms cleanly firewalled while pulling live scene state, scoped World Ledger entries, and indexed episodic recall in under 100ms.
- **Boutique v2 & 8-Slot Wardrobe Physics:** Tracks outerwear, dress/full set, top, bottom, footwear, accessories, and intimates with mutual exclusion, closure concealment (`closed` vs. `unzipped` / `removed`), sensory quick-tags, and automatic post-turn attire updates.
- **Docked Biometrics HUD & Character Dossier:** Live P-QRS-T ECG waveform, group-chat speaker auto-follow, bidirectional `.png` card sync, and unified per-character state editing (`Estate`, `Location`, `Equipped Outfit`, `Assignment`, `Status`, `Sprites`, and `Agendas`).
- **Sprites & Multi-Endpoint Image Generation:** Supports GCP Vertex AI, Google AI Studio, PixelLab, and Custom REST endpoints with likeness-lock visual references, Core 8 / 28-emotion sets, and background removal.
- **Chronometry, 2D Spatial Map & Fog of War:** Tracks in-world clock and weather, multi-floor room hierarchies with sight-lines and acoustic bleed, and witness-aware memory filtering.
- **Sentience Agendas, Room Props & Zone Triggers:** Persistent room props, automated location triggers, and staggered off-stage character simulation ticks.
- **Model-Agnostic Worker Adapter & Safeguards:** Supports Google Gemini, OpenAI-compatible/local endpoints, and Vertex AI; per-field padlock locks, optional Delta Review Gate, Timeline Rewind (`Rewind DB`), Token Audit, and 1-click SillyTavern World Info Lorebook export.

---

## Quick Installation (One-Click Installer)

**Requirements:** SillyTavern `1.19.1+` and **Node.js `v22.16+`** (check with `node -v`, required for built-in `node:sqlite`).

1. **Download or clone** this release folder.
2. **Run the one-click installer** for your OS:
    - **Windows:** Double-click `NexCore_Installer.bat`
    - **Linux / macOS:** Run `bash NexCore_Installer.sh`
    *(The installer copies `plugins/nexcore/` and `public/scripts/extensions/third-party/nexcore/`, runs `npm install`, enables `enableServerPlugins: true` in `config.yaml`, and leaves SQLite zero-config by default. Note: the optional **NexCore Workspace** companion extension is not copied automatically—see below if you want to add it.)*
3. **Restart SillyTavern** and open **Extensions -> NexCore**. Confirm the status badge reads **`SQLITE LIVE`**.
    - On first boot, NexCore automatically creates `plugins/nexcore/data/nexcore.sqlite` and initializes the full schema—no manual database setup required.
    - **Next Step:** Open **Admin Tools -> General Config** to configure your worker LLM and default world/realm name, then see `docs/NEXCORE_USER_GUIDE.md` for full feature usage.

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
    - **MariaDB (Optional):** Copy `plugins/nexcore/.env.example` to `plugins/nexcore/.env`, set `NEXCORE_DB_DRIVER=mariadb` with your database credentials, and import `plugins/nexcore/schema.sql`.

</details>

---

## Updating

SillyTavern's built-in **Extension Manager** updater only pulls the client extension (`public/scripts/extensions/third-party/nexcore/`) and does **not** automatically update the server plugin. Whenever a release updates `plugins/nexcore/` (or if NexCore displays a server plugin version-mismatch banner), pull or copy the latest `plugins/nexcore/` files (including `plugins/nexcore/index.js`) into `<SillyTavern>/plugins/nexcore/` and **restart SillyTavern**.

---

## NexCore Workspace (Optional Companion Extension)

**NexCore Workspace** provides a focused roleplay shell with a pinnable left tool rail, integrated top biometrics/location bar, floating Group Queue, and `/` slash-command palette. Because the one-click installers only install NexCore core, add **NexCore Workspace** with a manual folder copy:

1. Copy `public/scripts/extensions/third-party/nexcore-v1-stage/` into `<SillyTavern>/public/scripts/extensions/third-party/nexcore-v1-stage/` *(folder name kept as `nexcore-v1-stage` for backward compatibility)*.
2. **Restart SillyTavern** and open **Extensions -> NexCore Workspace** (enable it if disabled).
3. Click **Toggle NexCore Workspace** (and optionally check **Auto-launch on startup**).
4. **Tips & Upgrades:**
    - Use the top-left thumbtack icon to pin or auto-hide the Workspace rail, or click **Exit Workspace** at the bottom of the rail to return to the standard SillyTavern layout.
    - *Upgrading from an earlier build or seeing overlapping widgets?* Click **Reset Position** (`↺`) on **Scene Control** to auto-fit **Biometrics HUD**, **Scene Control**, and **2D Spatial Map Pop Out** cleanly inside the left gutter.

---

## Screenshots / Showcase

<details open>
<summary><strong>Click to expand / collapse the NexCore v2.0 gallery (12 screenshots)</strong></summary>

| | |
|---|---|
| **World Ledger (WL) & Trigger Key Chips**<br>![World Ledger](./docs/images/v2-world-ledger.png) | **Chat Ledger (Instance-Aware Sessions)**<br>![Chat Ledger](./docs/images/v2-chat-ledger.png) |
| **Character Dossier & Somatic Telemetry**<br>![Character Dossier](./docs/images/v2-character-dossier.png) | **Concierge (Holly) & Live Diagnostics**<br>![Concierge Modal](./docs/images/v2-concierge-modal.png) |
| **Sprite Studio v2 (Core 8 / 28 Emotions)**<br>![Sprite Studio v2](./docs/images/v2-sprite-studio.png) | **Sprite Endpoint Profiles**<br>![Sprite Endpoint Profiles](./docs/images/v2-sprite-endpoints.png) |
| **Wardrobe / Saved Outfits**<br>![Wardrobe Outfits](./docs/images/v2-wardrobe-outfits.png) | **Boutique Outfit Builder**<br>![Boutique Outfit Builder](./docs/images/v2-boutique-builder.png) |
| **2D Spatial Map & Floorplan Canvas**<br>![2D Spatial Map](./docs/images/v2-spatial-map.png) | **2D Spatial Map Pop Out Widget**<br>![2D Spatial Map Pop Out](./docs/images/v2-spatial-popout.png) |
| **NexCore `/` Slash Command Palette**<br>![Slash Command Palette](./docs/images/v2-slash-palette.png) | **NexCore Workspace Stage (Hero)**<br>![Workspace Stage](./docs/images/v2-workspace-stage.png) |

</details>

---

## License

Licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)**. See `LICENSE` and `COMMERCIAL_SCOPE.md`.
