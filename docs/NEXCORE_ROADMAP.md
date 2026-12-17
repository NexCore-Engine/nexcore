# NexCore Roadmap & Pre-Production Checklists

> Planned features, future specifications, and gated pre-production checklists. For shipped, user-facing workflows, see [NEXCORE_USER_GUIDE.md](./NEXCORE_USER_GUIDE.md).

---

## Upcoming Roleplay Features — Roadmap (Phases 8–10)

1. **Phase 8 — Scene Loadouts & Fast Turn Rollback:**
   - **Quick Scene Loadouts:** Switch location, time/weather, and multiple characters' outfits in one click.
   - **Last-Turn Undo:** Revert the previous turn's attire/location/world-state updates in one click.
   - **Continuity Nudges:** Gentle warnings when a scene detail conflicts with current attire or location state.
2. **Phase 9 — Social Dynamics, Knowledge & Scene Pacing:**
   - **Relationship Gauges:** Track trust, tension, and rivalry/intimacy per character pair.
   - **Fog-of-War Knowledge Cues:** Help characters keep track of who knows what secret or event.
   - **Scene-Pacing Nudges:** Optional beat reminders to keep scenes moving naturally.
3. **Phase 10 — Starter World Packs & Release Readiness:**
   - **Starter World Packs:** Shareable bundles with a ready-to-play realm, locations, sample outfits, and World Ledger entries.
   - **Reasoning Overhead Heads-Up:** Visibility into preset thinking-token latency and prompt overhead.
   - **Unified SQLite / MariaDB Status Badges:** Clean connection status indicators for both local SQLite and MariaDB setups.

---

## Pre-Production Cleanup Checklist (Gated — Requires Explicit Sign-Off)
> **Strict Gate:** Do **not** delete, move, or modify any files, backups, or debug traces without Dave's explicit sign-off.

1. **Dry-Run Inventory First:** Generate a complete read-only inventory of candidate files before any deletion.
2. **Stale Backups & One-Off Scripts:** Identify and remove stale backup files/folders (e.g., `.bak`, `backups_pre_sqlite` copies inside code directories) and one-off build/patch `.py` / `.sh` scripts (e.g., `wire_nc_commands.py`, `add_dossier_png_st_card.py`) from production code directories across `clded1` (`:8011`–`:8013`) and `E:\` (`SillyTavern`, `SillyTavern2`).
3. **Explicit Sign-Off:** Present the dry-run inventory to Dave and wait for explicit approval before executing any cleanup.

---

## NexCore V3 Roadmap: Admin Console & Story Beat Analyzer (Spec Only — Not Yet Built)
- **Activity & Resume Top 5:** Recently active, Most messages exchanged, Longest continuous threads, Top dormant characters.
- **Story & World Impact Top 5:** Most lore references, Most connected relationships, Most scene appearances.
- **Customization & Asset Signals Top 5:** Most wardrobe changes / outfits, Most expression / sprite coverage, Pinned favourites.
- **Diagnostic & Story Beat Signals:**
  - **Most Swipes / Regens:** Surfaces characters with the highest regeneration ratios so you can spot cards, prompts, or moods that need tuning.
  - **Unfinished Business:** Ranks characters tied to the most open plot threads or unanswered questions detected by Story Beat Analyzer, linking directly to NexCore's **Canon Beats** tab.
  - **Unconfigured Roster Gaps:** Flags active characters who still have unassigned Zone/Location, default Wardrobe, or missing Sprites in NexCore so setup work targets characters you actually play.
- **UI Defaults:** Scope toggle (Active World vs. Full Library), Time-window filter (`7d` / `30d` / `All-Time`), and one-click jump actions to latest chat, character sheet, or linked lore entries.
