# **NexCore — Security Policy (`SECURITY.md`)**

# **Supported Versions**

| Version | Supported |
| :---- | :---- |
| `v3.x` / `main` | ✅ Yes |
| Older releases (`< v3.x`) | ❌ No |

# **Reporting a Vulnerability**

If you discover a security issue, authentication bypass, SQL injection risk, or unintended data exposure in NexCore:

1. **Do NOT open a public GitHub issue** containing exploit steps or sensitive data.  
2. Report it privately using **GitHub Security Advisories** (or the maintainer contact listed on the repository) with:  
   * Affected NexCore version and SillyTavern version  
   * Database mode (`sqlite` or `mariadb`)  
   * Steps to reproduce or a minimal proof-of-concept  
3. Maintainers aim to acknowledge receipt within \~3–7 days and coordinate a fix before public disclosure.

# **Threat Model & Scope**

* **In Scope:** SQL injection, path traversal (particularly in sprite, image, gallery, and import endpoints), XSS in rendered lore/chat pills, and auth/multi-user isolation bypass (`st_user` / `realm_id` scoping).  
* **Out of Scope:** Vulnerabilities in SillyTavern core itself, compromised user-configured LLM/image endpoints, or running an unauthenticated SillyTavern instance directly on the open internet.

# **Safe Deployment Reminders**

* **Never commit `.env`:** Keep database credentials and API keys out of version control (verified via `.gitignore`).  
* **Isolate Local Artifacts:** Do not publish personal `nexcore.sqlite` files, raw chat logs, `vertex-wire/` debug traces, or private character cards when sharing forks or screenshots.  
* **Network Exposure:** If hosting SillyTavern/NexCore remotely, place it behind HTTPS and proper authentication rather than exposing database or debug ports publicly.  
* **CSRF & Authentication Caveat:** If SillyTavern is run with `disableCsrfProtection: true` or `enableUserAccounts: false` on anything beyond `localhost`, NexCore's `/api/plugins/nexcore/*` routes inherit that exposure.

