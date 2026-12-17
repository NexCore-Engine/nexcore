# **Third-Party Notices (`THIRD_PARTY_NOTICES.md`)**

NexCore incorporates or interoperates with the following third-party open-source projects, icons, and services. Each component remains subject to its respective license terms.

# **1\. Platform Interoperability & Affiliation Disclaimer**

* **SillyTavern** (GNU AGPL-3.0)  
  * Repository: https\://github.com/SillyTavern/SillyTavern  
  * **Affiliation Disclaimer:** NexCore is an independent extension and server plugin designed to interoperate with SillyTavern. NexCore is **not** affiliated with, sponsored by, or endorsed by the SillyTavern maintainers.

# **2\. Bundled Icons & UI Assets**

* **Lucide Icons (Inline SVGs)** — **ISC License**  
  * Website: https\://lucide.dev/  
  * Repository: https\://github.com/lucide-icons/lucide  
  * Inline SVG icon glyphs used throughout the NexCore UI are derived from Lucide under the ISC License.

```
ISC License

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT).
All other copyright (c) for Lucide are held by Lucide Contributors 2022.

Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee
is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE
INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE
FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

# **3\. Server Plugin Dependencies (`plugins/nexcore/package.json`)**

* **`@imgly/background-removal-node@1.4.5`** — *AGPL-3.0 or Commercial*  
  * Optional background removal for Sprite Studio v2; verify exact license terms (AGPL-3.0 vs. commercial depending on version) and any bundled ONNX Runtime / WASM model weights.
* **`dotenv@16.6.1`** — **BSD-2-Clause License**
  * Loads optional environment configuration from plugins/nexcore/.env.
* **`sharp@0.35.6`** — **Apache-2.0 License**
  * Image processing and sprite manipulation for Sprite Studio v2.
* **`mysql2@3.26.1` (or `mariadb`)** — **MIT License / LGPL-2.1**  
  * Driver used for optional MariaDB backend connections.  
* **`Node.js Built-In `node:sqlite` (Node.js v22+)`** — **MIT License** (runtime dependency, not bundled)

*Attribution Note: Full copyright and license texts for npm-installed server plugin dependencies are preserved inside `node_modules/` upon installation. 

# **4\. User-Configured External AI & Image Providers**

NexCore does not bundle or resell access to external AI providers. Users supply their own API keys or endpoints and are responsible for complying with the applicable provider terms of service:

* **Google Gemini API / Vertex AI**  
* **OpenAI-Compatible Endpoints** (local or hosted)  
* **PixelLab** (optional image/sprite generation)

