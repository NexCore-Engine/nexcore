// NexCore v1 — Floating, Dockable & Resizable Group Queue
// Live SPEAKING/NEXT tracking, Strategy, Auto-Queue, Swap/Join cards,
// Allow Self Responses, Auto Mode [5], Hide Muted Sprites, + Add Member, and drag-to-reorder.

import { fetchBiometricsRoster, fetchGroupMembersContext, fetchAllCharacters, fetchSomaticBatch, saveGroupUpdate, getStContext } from './api-client.js';

const POS_KEY = 'nc_v1_group_queue_state';

export function createGroupQueue(container) {
    let state = { dockedRight: false, collapsed: false, left: null, top: 68, width: 336, height: null, autoQueue: true, soloKey: null, skippedKeys: [] };
    try {
        const saved = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
        if (saved && typeof saved === 'object') state = { ...state, ...saved };
    } catch { /* ignore */ }

    const saveState = () => {
        try { localStorage.setItem(POS_KEY, JSON.stringify(state)); } catch { /* ignore */ }
    };

    const panel = document.createElement('section');
    panel.id = 'nc_v1_group_queue';
    panel.className = 'nc-v1-group-queue';
    if (state.dockedRight) panel.classList.add('is-docked-right');
    if (state.collapsed) panel.classList.add('is-collapsed');
    if (!state.dockedRight && state.left !== null) {
        panel.style.left = `${state.left}px`;
        panel.style.top = `${state.top}px`;
        panel.style.right = 'auto';
    }
    if (state.width && !state.collapsed) panel.style.width = `${state.width}px`;
    if (state.height && !state.collapsed && !state.dockedRight) panel.style.height = `${state.height}px`;

    panel.innerHTML = `
        <div class="nc-v1-gq-header" id="nc_v1_gq_drag">
            <span class="nc-v1-gq-title"><i class="fa-solid fa-users-line"></i> Group Queue</span>
            <div class="nc-v1-gq-actions">
                <button type="button" class="nc-v1-gq-icon-btn" id="nc_v1_gq_dock" title="Dock Right / Undock"><i class="fa-solid fa-table-columns"></i></button>
                <button type="button" class="nc-v1-gq-icon-btn" id="nc_v1_gq_collapse" title="Collapse to Single Pill"><i class="fa-solid fa-minus"></i></button>
                <button type="button" class="nc-v1-gq-icon-btn" id="nc_v1_gq_close" title="Hide Group Queue"><i class="fa-solid fa-xmark"></i></button>
            </div>
        </div>
        <div class="nc-v1-gq-body">
            <div class="nc-v1-gq-controls">
                <label class="nc-v1-gq-field">
                    <span>Strategy</span>
                    <select id="nc_v1_gq_strategy">
                        <option value="0">Natural Order</option>
                        <option value="1">List Order</option>
                        <option value="2">Pooled</option>
                        <option value="3">Manual</option>
                    </select>
                </label>
                <label class="nc-v1-gq-toggle">
                    <input type="checkbox" id="nc_v1_gq_auto" ${state.autoQueue ? 'checked' : ''} />
                    <span>Auto-Queue</span>
                </label>
                <button type="button" id="nc_v1_gq_gen_btn" class="nc-v1-gq-swap-btn" title="Toggle Swap / Join Cards">
                    <i class="fa-solid fa-right-left"></i> <span id="nc_v1_gq_gen_lbl">Swap cards</span>
                </button>
            </div>
            <div class="nc-v1-gq-options-bar" id="nc_v1_gq_options_bar">
                <label class="nc-v1-gq-opt-pill" title="Allow the same character to reply twice in a row">
                    <input type="checkbox" id="nc_v1_gq_self_resp" />
                    <span>Allow Self</span>
                </label>
                <label class="nc-v1-gq-opt-pill" title="Automatically advance group turns">
                    <input type="checkbox" id="nc_v1_gq_automode" />
                    <span>Auto Mode</span>
                    <input type="number" id="nc_v1_gq_automode_delay" class="nc-v1-gq-delay-inp" min="1" max="99" value="5" title="Auto Mode turn delay / limit" />
                </label>
                <label class="nc-v1-gq-opt-pill" title="Hide sprites for muted group members">
                    <input type="checkbox" id="nc_v1_gq_hide_muted" />
                    <span>Hide Muted Sprites</span>
                </label>
            </div>
            <div class="nc-v1-gq-list" id="nc_v1_gq_list"></div>
            <div class="nc-v1-gq-footer">
                <div class="nc-v1-gq-footer-row">
                    <button type="button" class="nc-v1-gq-add-btn" id="nc_v1_gq_add_btn"><i class="fa-solid fa-plus"></i> Add Member</button>
                    <div class="nc-v1-gq-quick-avatars" id="nc_v1_gq_quick_avatars"></div>
                </div>
                <div id="nc_v1_gq_add_panel" class="nc-v1-gq-add-panel" style="display:none;">
                    <input type="text" id="nc_v1_gq_add_search" class="nc-v1-gq-add-search" placeholder="Filter characters..." autocomplete="off" />
                    <div id="nc_v1_gq_add_list" class="nc-v1-gq-add-list"></div>
                </div>
            </div>
        </div>
    `;
    container.appendChild(panel);

    const header = panel.querySelector('#nc_v1_gq_drag');
    const listEl = panel.querySelector('#nc_v1_gq_list');
    const strategyEl = panel.querySelector('#nc_v1_gq_strategy');
    const genBtn = panel.querySelector('#nc_v1_gq_gen_btn');
    const genLbl = panel.querySelector('#nc_v1_gq_gen_lbl');
    const autoEl = panel.querySelector('#nc_v1_gq_auto');
    const selfRespEl = panel.querySelector('#nc_v1_gq_self_resp');
    const autoModeEl = panel.querySelector('#nc_v1_gq_automode');
    const autoDelayEl = panel.querySelector('#nc_v1_gq_automode_delay');
    const hideMutedEl = panel.querySelector('#nc_v1_gq_hide_muted');
    const addBtn = panel.querySelector('#nc_v1_gq_add_btn');
    const addPanel = panel.querySelector('#nc_v1_gq_add_panel');
    const addSearch = panel.querySelector('#nc_v1_gq_add_search');
    const addList = panel.querySelector('#nc_v1_gq_add_list');
    let addCandidates = [];
    const quickAvatars = panel.querySelector('#nc_v1_gq_quick_avatars');

    let isGeneratingNow = false;
    let activeSpeakingAvatar = null;

    function resolveActiveTypingName(stCtx) {
        const typingEl = document.querySelector('#typing_indicator_text, .typing_indicator');
        if (typingEl && getComputedStyle(typingEl).display !== 'none') {
            const raw = String(typingEl.textContent || '').trim();
            const m = raw.match(/^(.+?)\s+is\s+typing/i);
            if (m && m[1]) return m[1].trim();
        }
        const chIdx = Number(stCtx?.characterId);
        if (Number.isInteger(chIdx) && chIdx >= 0 && Array.isArray(stCtx?.characters) && stCtx.characters[chIdx]?.name) {
            return String(stCtx.characters[chIdx].name).trim();
        }
        return stCtx?.name2 ? String(stCtx.name2).trim() : null;
    }

    function readDomHudSomaticMap() {
        const map = new Map();
        document.querySelectorAll('#lodge_stage_hud_cast .lodge-stage-hud-pill').forEach((pill) => {
            const name = String(pill.getAttribute('data-char') || '').trim().toLowerCase();
            const title = String(pill.getAttribute('title') || '');
            const bpmTxt = pill.querySelector('small')?.textContent?.trim();
            const bpm = Number(bpmTxt);
            const modeMatch = title.match(/:\s*([^(]+)\(/);
            const mode = modeMatch ? modeMatch[1].trim() : null;
            if (name && (Number.isFinite(bpm) || mode)) {
                map.set(name, { estimated_bpm: Number.isFinite(bpm) ? bpm : null, nervous_system_mode: mode });
            }
        });
        return map;
    }

    // Observe #typing_indicator_text changes for instant SPEAKING/NEXT update
    let typingObs = null;
    const typingTarget = document.querySelector('#typing_indicator_text') || document.querySelector('#typing_indicator');
    if (typingTarget && typeof MutationObserver !== 'undefined') {
        typingObs = new MutationObserver(() => {
            refresh();
        });
        typingObs.observe(typingTarget, { childList: true, characterData: true, subtree: true, attributes: true });
    }

    if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(() => {
            if (state.collapsed || state.dockedRight || panel.classList.contains('is-hidden')) return;
            const r = panel.getBoundingClientRect();
            if (r.width >= 260 && r.height >= 200) {
                state.width = Math.round(r.width);
                state.height = Math.round(r.height);
                saveState();
            }
        });
        ro.observe(panel);
    }

    panel.querySelector('#nc_v1_gq_dock').addEventListener('click', () => {
        state.dockedRight = !state.dockedRight;
        panel.classList.toggle('is-docked-right', state.dockedRight);
        if (state.dockedRight) {
            panel.style.left = '';
            panel.style.top = '';
            panel.style.right = '';
            panel.style.height = '';
        }
        saveState();
    });

    panel.querySelector('#nc_v1_gq_collapse').addEventListener('click', () => {
        state.collapsed = !state.collapsed;
        panel.classList.toggle('is-collapsed', state.collapsed);
        saveState();
    });

    panel.querySelector('#nc_v1_gq_close').addEventListener('click', () => {
        panel.classList.add('is-hidden');
    });

    panel.addEventListener('click', (e) => {
        if (state.collapsed && !e.target.closest('button')) {
            state.collapsed = false;
            panel.classList.remove('is-collapsed');
            saveState();
        }
    });

    autoEl.addEventListener('change', () => {
        state.autoQueue = autoEl.checked;
        saveState();
    });

    // Bidirectional sync with ST native group controls
    const syncNativeCheckbox = (nativeSel, val) => {
        const el = document.querySelector(nativeSel);
        if (el) {
            el.checked = Boolean(val);
            el.dispatchEvent(new Event('input', { bubbles: true }));
        }
    };

    selfRespEl.addEventListener('change', async () => {
        syncNativeCheckbox('#rm_group_allow_self_responses', selfRespEl.checked);
        if (currentGroup) {
            currentGroup.allow_self_responses = selfRespEl.checked;
            await saveGroupUpdate(currentGroup);
        }
        refresh();
    });

    autoModeEl.addEventListener('change', () => {
        syncNativeCheckbox('#rm_group_automode', autoModeEl.checked);
    });

    autoDelayEl.addEventListener('change', async () => {
        const val = Math.max(1, Math.min(99, Number(autoDelayEl.value) || 5));
        autoDelayEl.value = String(val);
        const nat = document.querySelector('#rm_group_automode_delay');
        if (nat) {
            nat.value = String(val);
            nat.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (currentGroup) {
            currentGroup.auto_mode_delay = val;
            await saveGroupUpdate(currentGroup);
        }
    });

    hideMutedEl.addEventListener('change', async () => {
        syncNativeCheckbox('#rm_group_hidemutedsprites', hideMutedEl.checked);
        if (currentGroup) {
            currentGroup.hideMutedSprites = hideMutedEl.checked;
            await saveGroupUpdate(currentGroup);
        }
        document.dispatchEvent(new CustomEvent('nc:group-hide-muted-changed', { detail: { hideMutedSprites: hideMutedEl.checked } }));
    });

    // Listen to native ST group controls so changes there reflect immediately here
    ['#rm_group_allow_self_responses', '#rm_group_automode', '#rm_group_automode_delay', '#rm_group_hidemutedsprites'].forEach((sel) => {
        document.addEventListener('input', (e) => {
            if (e.target && e.target.matches && e.target.matches(sel)) {
                syncOptionsFromContext();
            }
        }, true);
    });

    let dragging = false, sx = 0, sy = 0, il = 0, it = 0;
    header.addEventListener('pointerdown', (e) => {
        if (state.dockedRight || e.target.closest('button')) return;
        dragging = true;
        header.setPointerCapture(e.pointerId);
        const r = panel.getBoundingClientRect();
        sx = e.clientX; sy = e.clientY; il = r.left; it = r.top;
    });
    header.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const nx = Math.max(8, Math.min(window.innerWidth - 260, il + (e.clientX - sx)));
        const ny = Math.max(54, Math.min(window.innerHeight - 80, it + (e.clientY - sy)));
        panel.style.left = `${nx}px`;
        panel.style.top = `${ny}px`;
        panel.style.right = 'auto';
        state.left = nx; state.top = ny;
    });
    header.addEventListener('pointerup', () => {
        if (!dragging) return;
        dragging = false;
        saveState();
    });

    let currentGroup = null;
    let dragSrcIndex = null;

    strategyEl.addEventListener('change', async () => {
        if (!currentGroup) return;
        currentGroup.activation_strategy = Number(strategyEl.value);
        await saveGroupUpdate(currentGroup);
        refresh();
    });

    genBtn.addEventListener('click', async () => {
        if (!currentGroup) return;
        currentGroup.generation_mode = Number(currentGroup.generation_mode) === 1 ? 0 : 1;
        genLbl.textContent = Number(currentGroup.generation_mode) === 1 ? 'Join cards' : 'Swap cards';
        await saveGroupUpdate(currentGroup);
    });

    function renderAddList(filterText = '') {
        const q = String(filterText || '').trim().toLowerCase();
        const filtered = q
            ? addCandidates.filter(c => String(c.name || '').toLowerCase().includes(q))
            : addCandidates;
        addList.innerHTML = '';
        if (!filtered.length) {
            addList.innerHTML = '<div class="nc-v1-gq-add-empty">No matching characters</div>';
            return;
        }
        for (const c of filtered) {
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'nc-v1-gq-add-item';
            item.innerHTML = `<img src="/characters/${encodeURIComponent(c.avatar)}" alt="" /><span>${c.name}</span>`;
            item.addEventListener('click', async () => {
                if (!currentGroup) return;
                currentGroup.members = Array.isArray(currentGroup.members) ? [...currentGroup.members, c.avatar] : [c.avatar];
                addPanel.style.display = 'none';
                addSearch.value = '';
                await saveGroupUpdate(currentGroup);
                refresh();
            });
            addList.appendChild(item);
        }
    }

    addBtn.addEventListener('click', async () => {
        if (addPanel.style.display !== 'none') {
            addPanel.style.display = 'none';
            return;
        }
        const allChars = await fetchAllCharacters();
        const existing = new Set(currentGroup?.members || []);
        addCandidates = (allChars || [])
            .filter(c => c && c.avatar && !existing.has(c.avatar))
            .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' }));
        if (!addCandidates.length) {
            if (typeof toastr !== 'undefined') toastr.info('All characters are already in this group.');
            return;
        }
        addSearch.placeholder = `Filter ${addCandidates.length} chars (A-Z)...`;
        addSearch.value = '';
        renderAddList('');
        addPanel.style.display = 'flex';
        addSearch.focus();
    });

    addSearch.addEventListener('input', () => {
        renderAddList(addSearch.value);
    });

    function syncOptionsFromContext() {
        const natSelf = document.querySelector('#rm_group_allow_self_responses');
        const natAuto = document.querySelector('#rm_group_automode');
        const natDelay = document.querySelector('#rm_group_automode_delay');
        const natHide = document.querySelector('#rm_group_hidemutedsprites');

        selfRespEl.checked = Boolean(natSelf ? natSelf.checked : currentGroup?.allow_self_responses);
        autoModeEl.checked = Boolean(natAuto ? natAuto.checked : false);
        const delayVal = Number(natDelay ? natDelay.value : (currentGroup?.auto_mode_delay ?? 5)) || 5;
        autoDelayEl.value = String(delayVal);
        hideMutedEl.checked = Boolean(natHide ? natHide.checked : currentGroup?.hideMutedSprites);
    }

    async function refresh() {
        const gctx = await fetchGroupMembersContext();
        currentGroup = gctx.group;
        const memberNames = (currentGroup?.members || []).map(av => {
            const cObj = gctx.characters.find(c => c.avatar === av);
            return cObj?.name || av.replace(/\.png$/i, '');
        }).filter(Boolean);
        const [bio, somMap] = await Promise.all([
            fetchBiometricsRoster(),
            fetchSomaticBatch(memberNames),
        ]);
        const bioMap = new Map();
        for (const ch of (bio.characters || [])) {
            const key = String(ch.display_name || ch.name || '').toLowerCase();
            if (key) bioMap.set(key, ch);
        }

        syncOptionsFromContext();
        listEl.innerHTML = '';
        quickAvatars.innerHTML = '';
        if (!currentGroup || !Array.isArray(currentGroup.members) || !currentGroup.members.length) {
            listEl.innerHTML = '<div class="nc-v1-gq-empty">Open a Group Chat to manage turn queue, BPM badges, and member order.</div>';
            return;
        }

        const strategy = Number(currentGroup.activation_strategy ?? 0);
        strategyEl.value = String(strategy);
        genLbl.textContent = Number(currentGroup.generation_mode) === 1 ? 'Join cards' : 'Swap cards';

        const existingSet = new Set(currentGroup.members);
        const candidates = gctx.characters.filter(c => !existingSet.has(c.avatar)).slice(0, 3);
        for (const cand of candidates) {
            const qBtn = document.createElement('button');
            qBtn.type = 'button';
            qBtn.className = 'nc-v1-gq-quick-btn';
            qBtn.title = `Add ${cand.name}`;
            qBtn.innerHTML = `<img src="/characters/${encodeURIComponent(cand.avatar)}" alt="${cand.name}" />`;
            qBtn.addEventListener('click', async () => {
                currentGroup.members = [...currentGroup.members, cand.avatar];
                await saveGroupUpdate(currentGroup);
                refresh();
            });
            quickAvatars.appendChild(qBtn);
        }

        const disabled = new Set(currentGroup.disabled_members || []);
        const members = currentGroup.members;
        const activeMembers = members.filter(m => !disabled.has(m) && !state.skippedKeys.includes(m) && (!state.soloKey || state.soloKey === m));

        // Find last non-user speaker in chat
        let lastAiMsg = null;
        for (let i = gctx.chat.length - 1; i >= 0; i--) {
            const m = gctx.chat[i];
            if (m && !m.is_user && !m.is_system) {
                lastAiMsg = m;
                break;
            }
        }

        const stCtx = getStContext();
        const typingName = resolveActiveTypingName(stCtx);
        const typingVisible = Boolean(document.querySelector('#typing_indicator_text, .typing_indicator')?.textContent?.match(/is\s+typing/i));
        const generatingNow = Boolean(isGeneratingNow || stCtx?.is_send_press || stCtx?.is_group_generating || typingVisible);
        if (!generatingNow) activeSpeakingAvatar = null;

        let resolvedSpeakingAvatar = activeSpeakingAvatar;
        if (generatingNow && !resolvedSpeakingAvatar && typingName) {
            const matchAv = activeMembers.find(av => {
                const cObj = gctx.characters.find(c => c.avatar === av);
                const cName = String(cObj?.name || av.replace(/\.png$/i, '')).toLowerCase();
                return cName === typingName.toLowerCase();
            });
            if (matchAv) resolvedSpeakingAvatar = matchAv;
        }

        const domSomMap = readDomHudSomaticMap();

        // Determine NEXT speaker dynamically from strategy + currently speaking (or last completed) speaker
        let nextAvatar = null;
        if (activeMembers.length > 0 && strategy !== 3) {
            let refIdx = -1;
            if (generatingNow && resolvedSpeakingAvatar) {
                refIdx = activeMembers.indexOf(resolvedSpeakingAvatar);
            } else if (lastAiMsg) {
                refIdx = activeMembers.findIndex(av => {
                    const cObj = gctx.characters.find(c => c.avatar === av);
                    const cName = String(cObj?.name || av.replace(/\.png$/i, '')).toLowerCase();
                    return (lastAiMsg.original_avatar && lastAiMsg.original_avatar === av) ||
                        String(lastAiMsg.name || '').trim().toLowerCase() === cName;
                });
            }
            if (refIdx >= 0 && activeMembers.length > 1) {
                nextAvatar = activeMembers[(refIdx + 1) % activeMembers.length];
            } else {
                nextAvatar = activeMembers[0];
            }
        }

        members.forEach((avatar, idx) => {
            const charObj = gctx.characters.find(c => c.avatar === avatar);
            const displayName = charObj?.name || avatar.replace(/\.png$/i, '');
            const domSom = domSomMap.get(displayName.toLowerCase()) || null;
            const som = somMap.get(displayName.toLowerCase()) || null;
            const b = bioMap.get(displayName.toLowerCase()) || {};
            const bpm = Number(domSom?.estimated_bpm || som?.estimated_bpm || b.bpm || b.heart_rate || 72);
            const mode = domSom?.nervous_system_mode || som?.nervous_system_mode || b.mode || b.arousal_label || 'Baseline';
            const isMuted = disabled.has(avatar);
            const isSpeaking = Boolean(generatingNow && resolvedSpeakingAvatar && resolvedSpeakingAvatar === avatar);
            const isNext = Boolean(nextAvatar && avatar === nextAvatar && !isSpeaking);

            const row = document.createElement('div');
            row.className = `nc-v1-gq-member${isNext ? ' is-next' : ''}${isMuted ? ' is-muted' : ''}`;
            row.draggable = true;
            row.title = 'Double-click to open Character Dossier';
            row.addEventListener('dblclick', (e) => {
                if (e.target.closest('button, input, select')) return;
                const eid = som?.entity_id || b?.entity_id || null;
                document.dispatchEvent(new CustomEvent('nc:open-dossier', { detail: { entityId: eid, name: displayName, avatar } }));
                if (!window.__nexcoreDossierBridgeReady) {
                    const btn = document.querySelector('#lodge_lore_dossier_btn');
                    if (btn) btn.click();
                }
            });
            row.innerHTML = `
                <img class="nc-v1-gq-avatar" src="/characters/${encodeURIComponent(avatar)}" alt="${displayName}" />
                <div class="nc-v1-gq-info">
                    <div class="nc-v1-gq-name">${displayName}</div>
                    <div class="nc-v1-gq-sub">
                        <span>${bpm} BPM · ${mode}</span>
                        ${isNext ? '<span class="nc-v1-gq-next">NEXT</span>' : ''}
                        ${isSpeaking ? '<span class="nc-v1-gq-speaking">SPEAKING</span>' : ''}
                    </div>
                </div>
                <div class="nc-v1-gq-toggles">
                    <button type="button" data-act="force" title="Force Next (Move to Top)"><i class="fa-solid fa-forward-step"></i></button>
                    <button type="button" data-act="mute" class="${isMuted ? 'is-on' : ''}" title="Mute / Unmute"><i class="fa-solid ${isMuted ? 'fa-volume-xmark' : 'fa-volume-high'}"></i></button>
                    <button type="button" data-act="up" title="Move Up"><i class="fa-solid fa-arrow-up"></i></button>
                    <button type="button" data-act="down" title="Move Down"><i class="fa-solid fa-arrow-down"></i></button>
                </div>
            `;

            row.addEventListener('dragstart', () => { dragSrcIndex = idx; row.classList.add('is-dragging'); });
            row.addEventListener('dragend', () => { row.classList.remove('is-dragging'); dragSrcIndex = null; });
            row.addEventListener('dragover', (e) => e.preventDefault());
            row.addEventListener('drop', async (e) => {
                e.preventDefault();
                if (dragSrcIndex === null || dragSrcIndex === idx) return;
                const next = [...currentGroup.members];
                const [moved] = next.splice(dragSrcIndex, 1);
                next.splice(idx, 0, moved);
                currentGroup.members = next;
                await saveGroupUpdate(currentGroup);
                refresh();
            });

            row.querySelector('[data-act="force"]').addEventListener('click', async () => {
                const next = currentGroup.members.filter((_, i) => i !== idx);
                next.unshift(avatar);
                currentGroup.members = next;
                currentGroup.disabled_members = (currentGroup.disabled_members || []).filter(x => x !== avatar);
                await saveGroupUpdate(currentGroup);
                refresh();
            });

            row.querySelector('[data-act="mute"]').addEventListener('click', async () => {
                const set = new Set(currentGroup.disabled_members || []);
                if (set.has(avatar)) set.delete(avatar);
                else set.add(avatar);
                currentGroup.disabled_members = Array.from(set);
                await saveGroupUpdate(currentGroup);
                document.dispatchEvent(new CustomEvent('nc:group-hide-muted-changed', { detail: { hideMutedSprites: hideMutedEl.checked } }));
                refresh();
            });

            row.querySelector('[data-act="up"]').addEventListener('click', async () => {
                if (idx <= 0) return;
                const next = [...currentGroup.members];
                [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
                currentGroup.members = next;
                await saveGroupUpdate(currentGroup);
                refresh();
            });

            row.querySelector('[data-act="down"]').addEventListener('click', async () => {
                if (idx >= currentGroup.members.length - 1) return;
                const next = [...currentGroup.members];
                [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
                currentGroup.members = next;
                await saveGroupUpdate(currentGroup);
                refresh();
            });

            listEl.appendChild(row);
        });
    }

    refresh();

    return {
        element: panel,
        refresh,
        setGenerating(val, speakerAvatar = null) {
            isGeneratingNow = Boolean(val);
            activeSpeakingAvatar = val ? speakerAvatar : null;
            refresh();
        },
        toggleVisible() {
            panel.classList.toggle('is-hidden');
        },
        destroy() {
            if (typingObs) typingObs.disconnect();
            panel.remove();
        },
    };
}
