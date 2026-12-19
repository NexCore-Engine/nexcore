// NexCore v1 — Intercept Native "Import Card Lore" & Full Character Card Imports
// Routes embedded character_book entries into lore_fragments with deduplication, never creating worlds/*.json.

import { getHeaders, getStContext } from './api-client.js';

let installed = false;
let pendingCardImport = false;
let pendingCardTimer = null;

function downloadJsonFile(filename, dataObj) {
    const blob = new Blob([JSON.stringify(dataObj, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function showCardLoreModal({ char, book, preview }) {
    document.getElementById('nc_v1_card_lore_modal')?.remove();

    const modal = document.createElement('div');
    modal.id = 'nc_v1_card_lore_modal';
    modal.className = 'nc-v1-cl-overlay';
    const dupPreview = (preview.duplicate_titles || []).slice(0, 6).join(', ');
    const newPreview = (preview.new_titles || []).slice(0, 6).join(', ');
    const dbBadge = preview.db_name ? `DB: <b>${preview.db_name}</b>` : 'DB: active';

    modal.innerHTML = `
        <div class="nc-v1-cl-modal" role="dialog" aria-modal="true">
            <div class="nc-v1-cl-hdr">
                <span><i class="fa-solid fa-book-atlas"></i> Import Card Lore &rarr; NexCore DB</span>
                <button type="button" class="nc-v1-cl-close" id="nc_v1_cl_close">&times;</button>
            </div>
            <div class="nc-v1-cl-body">
                <div class="nc-v1-cl-meta">
                    <strong>${char.name}</strong> &middot; Target Realm #${preview.realm_id} &middot; <span class="nc-v1-cl-db-tag">${dbBadge}</span>
                </div>
                <div class="nc-v1-cl-stats">
                    <span class="nc-v1-cl-pill">Found: <b>${preview.total_entries}</b></span>
                    <span class="nc-v1-cl-pill is-new">New: <b>${preview.new_count}</b></span>
                    <span class="nc-v1-cl-pill is-dup">Duplicates (skip): <b>${preview.duplicate_count}</b></span>
                </div>
                ${newPreview ? `<div class="nc-v1-cl-list"><b>New:</b> ${newPreview}${preview.new_count > 6 ? '…' : ''}</div>` : ''}
                ${dupPreview ? `<div class="nc-v1-cl-list"><b>Already in lore_fragments:</b> ${dupPreview}${preview.duplicate_count > 6 ? '…' : ''}</div>` : ''}
                <p class="nc-v1-cl-note">
                    Entries are deduplicated and imported directly into <code>lore_fragments</code> without creating or linking a flat <code>worlds/*.json</code> file.
                </p>
            </div>
            <div class="nc-v1-cl-footer">
                <button type="button" class="nc-v1-cl-btn is-muted" id="nc_v1_cl_export">Export Flat JSON Only</button>
                <div style="display:flex;gap:8px;">
                    <button type="button" class="nc-v1-cl-btn" id="nc_v1_cl_cancel">Cancel</button>
                    <button type="button" class="nc-v1-cl-btn is-primary" id="nc_v1_cl_confirm"${preview.new_count === 0 ? ' disabled' : ''}>
                        Import ${preview.new_count} New Fragment(s)
                    </button>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(modal);

    const close = () => modal.remove();
    modal.querySelector('#nc_v1_cl_close').addEventListener('click', close);
    modal.querySelector('#nc_v1_cl_cancel').addEventListener('click', close);
    modal.addEventListener('click', (e) => { if (e.target === modal) close(); });

    modal.querySelector('#nc_v1_cl_export').addEventListener('click', () => {
        const safeName = String(char.name || 'character').replace(/[^a-z0-9_-]+/gi, '_');
        downloadJsonFile(`${safeName}_card_lore.json`, book);
        if (typeof toastr !== 'undefined') toastr.info('Exported flat JSON locally (not linked to worlds/).');
        close();
    });

    modal.querySelector('#nc_v1_cl_confirm').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = 'Importing...';
        try {
            const res = await fetch('/api/plugins/nexcore/fragments/import-card-book', {
                method: 'POST',
                headers: { ...getHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    character_name: char.name,
                    character_avatar: char.avatar,
                    entries: book.entries,
                    dry_run: false,
                }),
            });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            if (typeof toastr !== 'undefined') {
                toastr.success(`Imported ${d.imported} new fragment(s), skipped ${d.skipped} duplicate(s) (${d.db_name || 'DB'})`);
            }
            close();
        } catch (err) {
            if (typeof toastr !== 'undefined') toastr.error(`Import failed: ${err.message}`);
            btn.disabled = false;
            btn.textContent = `Import ${preview.new_count} New Fragment(s)`;
        }
    });
}

async function scanAndPromptActiveCharacter({ silentIfEmpty = false } = {}) {
    const ctx = getStContext();
    const char = Array.isArray(ctx.characters) ? ctx.characters[Number(ctx.characterId)] : null;
    const book = char?.data?.character_book;
    if (!char || !book || !Array.isArray(book.entries) || book.entries.length === 0) {
        if (!silentIfEmpty && typeof toastr !== 'undefined') {
            toastr.info('No embedded character_book entries found on this card.');
        }
        return;
    }

    // Mark AlertWI key so ST does not show its native flat-JSON world_import_dialog
    try {
        if (char.avatar) localStorage.setItem(`AlertWI_${char.avatar}`, 'true');
    } catch { /* ignore */ }

    try {
        const res = await fetch('/api/plugins/nexcore/fragments/import-card-book', {
            method: 'POST',
            headers: { ...getHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({
                character_name: char.name,
                character_avatar: char.avatar,
                entries: book.entries,
                dry_run: true,
            }),
        });
        const preview = await res.json();
        if (!res.ok || !preview?.ok) throw new Error(preview?.error || `HTTP ${res.status}`);
        showCardLoreModal({ char, book, preview });
    } catch (err) {
        if (typeof toastr !== 'undefined') toastr.error(`Card lore scan failed: ${err.message}`);
    }
}

export function installCardLoreIntercept() {
    if (installed) return;
    installed = true;

    // 1. Intercept More... -> Import Card Lore
    document.addEventListener('change', async (e) => {
        const sel = e.target;
        if (!sel) return;

        // Track full character card file upload (#character_import_file)
        if (sel.id === 'character_import_file') {
            pendingCardImport = true;
            clearTimeout(pendingCardTimer);
            pendingCardTimer = setTimeout(() => { pendingCardImport = false; }, 15000);
            return;
        }

        if (sel.id !== 'char-management-dropdown') return;
        const opt = sel.selectedOptions && sel.selectedOptions[0];
        if (!opt || opt.id !== 'import_character_info') return;

        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        sel.value = 'default';

        await scanAndPromptActiveCharacter({ silentIfEmpty: false });
    }, true);

    // 2. Intercept native ST "embedded World/Lorebook" confirm popup on card import
    if (typeof MutationObserver !== 'undefined') {
        const obs = new MutationObserver((mutations) => {
            for (const m of mutations) {
                for (const node of m.addedNodes) {
                    if (!(node instanceof HTMLElement)) continue;
                    const txt = node.textContent || '';
                    if (/embedded World\/Lorebook/i.test(txt) && /import it now/i.test(txt)) {
                        const cancelBtn = node.querySelector('.popup-button-cancel, .popup-controls button:last-child');
                        if (cancelBtn) cancelBtn.click();
                        else node.remove();
                        scanAndPromptActiveCharacter({ silentIfEmpty: true });
                        return;
                    }
                }
            }
        });
        obs.observe(document.body, { childList: true, subtree: true });
    }

    // 3. Also hook CHARACTER_SELECTED when pendingCardImport is active (covers cases where world_import_dialog is disabled)
    const ctx = getStContext();
    const es = ctx.eventSource;
    const et = ctx.eventTypes || ctx.event_types;
    if (es && et?.CHARACTER_SELECTED) {
        es.on(et.CHARACTER_SELECTED, () => {
            if (!pendingCardImport) return;
            pendingCardImport = false;
            clearTimeout(pendingCardTimer);
            setTimeout(() => scanAndPromptActiveCharacter({ silentIfEmpty: true }), 350);
        });
    }
}
