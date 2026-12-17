# **NexCore — Privacy Policy (`PRIVACY.md`)**

**Local-First by Design:** NexCore runs inside your own SillyTavern installation and does **not** include background analytics, hidden telemetry, advertising trackers, or "phone-home" servers.

# **Where Your Data Lives**

* **Local SQLite Mode (`NEXCORE_DB_DRIVER=sqlite`):** All realms, World Ledger entries, outfits, somatic telemetry, and analytics rollups stay strictly inside your local `plugins/nexcore/data/nexcore.sqlite` file.  
* **MariaDB Mode (`NEXCORE_DB_DRIVER=mariadb`):** Data is stored strictly inside the MariaDB database instance you configure in `plugins/nexcore/.env`.  
* **Browser Storage:** UI preferences (such as panel positions, `BIO: ON/OFF` toggle, slash command mode, and custom V3 card layouts) are saved locally in your browser's `localStorage`.  
* **Character Cards & Sprite Packs:** Bidirectional card edits rewrite `.png` files under SillyTavern's `data/*/characters/` directories, and Sprite Studio v2 saves generated expression images under `_sets/` subfolders.  
* **Local Logs & Wire Traces:** If wire logging or `log_prompts_to_console` is enabled, full prompts, lore fragments, and LLM responses are written in plaintext to disk under `logs/` and `vertex-wire/`. Disable these logging toggles when not debugging and delete the files manually when finished.

# **How API Keys Are Handled**

NexCore reads credentials from `plugins/nexcore/.env`, SillyTavern's `secrets.json` (e.g., `api_key_makersuite`), or the user's General Config (`lore_settings`). Keys are never hardcoded, logged to wire traces, or sent to NexCore's authors.

# **Outbound Network Connections**

NexCore only sends data outside your local machine when you explicitly configure and trigger a feature backed by an external provider:

* **LLM / Distillation / Concierge Calls:** Sent only to the provider you configure (e.g., Google Gemini API, Vertex AI, or a custom OpenAI-compatible endpoint).  
* **Sprite Studio v2 Generation:** Sent only to the image provider you configure (e.g., Gemini image models or PixelLab).  
* **No Unsolicited Sharing:** NexCore never sends your chats, character cards, lorebooks, or API keys to NexCore's authors.  
* **Third-Party Provider Privacy:** Once prompts, lore, or images leave your machine for Google Gemini, Vertex AI, PixelLab, or a custom OpenAI-compatible endpoint, those providers' own privacy and data-retention policies govern that data.

# **Data Deletion**

To wipe all NexCore data locally: delete `plugins/nexcore/data/nexcore.sqlite` (or drop your MariaDB database schema), clear your browser's localStorage for the SillyTavern origin, and remove any local logs/, vertex-wire/, or \_sets/ sprite pack folders.