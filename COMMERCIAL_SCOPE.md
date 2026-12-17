# **NexCore — Commercial Content Scope & Brand Assets Policy (`COMMERCIAL_SCOPE.md`)**

*(This document accompanies the verbatim GNU AGPL-3.0 `LICENSE` file in the repository root. Keeping commercial carve-outs in a separate file ensures automated license scanners recognize the software license cleanly as AGPL-3.0.)*

# **1\. Scope of the AGPL-3.0 Software License**

The **NexCore extension source code**—including client extension scripts, CSS, server plugin code, database schema migrations, built-in UI copy, the default blank `schema.sql`, and Holly's built-in system guide (`NEXCORE_GUIDE_FRAGMENTS` and `NEXCORE_TUTORIAL_LESSONS` inside plugins/nexcore/index.js)—is licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)**. See the repository root `LICENSE` file for the full verbatim license text and Sections 15–16 "AS IS" warranty and liability disclaimers.

**AI Concierge (Holly) Disclaimer:** Holly is an in-app assistant persona powered by the external or local LLM you configure. Her responses—including troubleshooting steps, SQL queries, and diagnostic interpretations—are AI-generated and may be inaccurate or incomplete. Always verify suggested changes and maintain backups before running destructive database or file operations (such as `DELETE`, `DROP`, or `Rewind DB`). Holly is strictly a NexCore helper persona and does not provide professional IT, legal, medical, or financial advice. NexCore and its authors are not liable for actions taken based on AI-generated outputs. *(Note: Holly's built-in card text, `NEXCORE_GUIDE_FRAGMENTS`, and `NEXCORE_TUTORIAL_LESSONS` are distributed under AGPL-3.0 as part of the codebase.)*

# **2\. Proprietary Content & Data Packs (Excluded from AGPL-3.0)**

Independent Separate Works: Proprietary content and data packs are **independent creative and data works distributed separately** from the public GitHub repository and are merely read or loaded by the NexCore engine at runtime—they are **not** linked into, compiled with, or derived from the AGPL-3.0 source code. Accordingly, AGPL-3.0 does not apply to any separate content, creative works, or data packs created, distributed, or sold by NexCore's authors or partners.

The following assets remain **All Rights Reserved** and are governed by their own separate End-User License Agreement (EULA) or storefront purchase terms:

* **Starter World Packs** — Realms, pre-built spatial maps, room layouts, coordinates, and aerial/floorplan imagery.  
* **Curated Lorebooks & World Ledger Packs** — Written worldbuilding entries, story arcs, canon beats, and character backstories.  
* **Character Cards & Persona Packs** — `.png` / `.json` character cards, portraits, and dialogue sets.  
* **Boutique / Wardrobe Catalogs** — Curated outfit definitions, slot mappings, and styling packs.  
* **Sprite & Expression Asset Packs** — Generated or illustrated `.png` / `.webp` emotion sprite sets and visual anchors.

## **Personal Use License Terms**

Purchasing or downloading a proprietary content or data pack grants a **personal, non-exclusive, non-transferable license** to use those assets inside your own SillyTavern / NexCore instance. Unauthorized redistribution, resale, sublicensing, or public re-hosting of paid content packs is prohibited without written permission.

## **AI-Generated Content Caveat**

Because the copyrightability of raw AI-generated outputs (such as Sprite & Expression Asset Packs or portraits generated via Gemini, PixelLab, or Imagen) varies across jurisdictions, commercial packs rely primarily on enforceable **contractual EULA terms**—prohibiting unauthorized redistribution, resale, or sublicensing—alongside copyright protection asserted over human-authored, curated, and post-processed elements.

# **3\. NexCore Brand Assets & Logos**

All rights are reserved for NexCore's branding and visual identity assets, including:

* The **NexCore** name and wordmarks  
* Official branding imagery (`nexcore-emblem-64.png`, `nexcore-emblem-128.png`, `nexcore-hero-banner.png`, `nexcore-director-banner.png`)

While the AGPL-3.0 software source code may be forked and modified under AGPL-3.0, **third-party forks may not be distributed under the official NexCore name or branding and must replace or remove official branding assets when redistributing modified forks** without prior written permission.

# **4\. Distribution & Repository Separation**

Proprietary content packs are distributed separately from this repository, and the included `schema.sql` contains blank DDL definitions only.  
