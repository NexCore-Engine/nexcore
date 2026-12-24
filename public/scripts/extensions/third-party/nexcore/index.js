const EXTENSION_NAME = 'nexcore';
const PROMPT_KEY = 'lodge-lore';
const AGENCY_PROMPT_KEY = 'lodge_lore_agency';
const RELATED_INFO_PROMPT_KEY = 'lodge_lore_related_info';
const EPISODIC_PROMPT_KEY = 'lodge_lore_episodic';
const DIRECTOR_QUERY_PROMPT_KEY = 'lodge_lore_director_query';
const AUTHORS_NOTES_PROMPT_KEY = 'lodge_lore_authors_notes';
const API_BASE = '/api/plugins/nexcore';

let activeAuthorsNoteDepthKeys = [];

let pendingDirectorQueryResult = '';
let directorQueryHopCount = 0;
let directorQueryLastUserIdx = -1;
const REALM_ORIGIN_SCOPE = (typeof window !== 'undefined' && window.location)
    ? (window.location.origin || window.location.port || 'default')
    : 'default';
const REALM_STORAGE_KEY = `nexcore_active_realm_${REALM_ORIGIN_SCOPE}`;
const LEGACY_REALM_STORAGE_KEY = 'lodge_lore_active_realm';
const UI_THEME_STORAGE_KEY = 'lodge_lore_ui_theme';
const AGENDA_STORAGE_KEY = 'lodge_lore_chat_agendas';

function getSavedUiTheme() {
    try {
        return localStorage.getItem(UI_THEME_STORAGE_KEY) || 'auto';
    } catch {
        return 'auto';
    }
}

function applyLodgeTheme(mode = null) {
    const chosen = String(mode !== null ? mode : (getSavedUiTheme() || 'auto')).trim() || 'auto';
    try {
        localStorage.setItem(UI_THEME_STORAGE_KEY, chosen);
    } catch {
        // ignore storage errors
    }
    $('#lodge_lore_ui_theme').val(chosen);
    if (chosen === 'off') {
        document.body.removeAttribute('data-lodge-theme');
        return;
    }
    const slugToTheme = {
        default_world: 'baker',
    };
    const resolved = chosen === 'auto'
        ? (slugToTheme[getActiveRealm()] || 'baker')
        : chosen;
    document.body.dataset.lodgeTheme = resolved;
}

function getActiveRealm() {
    try {
        const scoped = localStorage.getItem(REALM_STORAGE_KEY);
        if (scoped) return scoped;
        if (typeof window !== 'undefined' && String(window.location?.port || '') === '8012') {
            return 'Director_Booth';
        }
        return localStorage.getItem(LEGACY_REALM_STORAGE_KEY) || 'auto';
    } catch {
        return 'auto';
    }
}

let cachedRealmsData = [];
let nexcoreRuntimeConfig = {
    providerPreset: 'google_gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    distillModel: 'gemini-2.5-flash',
    attireSimModel: 'gemini-2.5-flash-lite',
    spriteModel: 'gemini-2.5-flash-image',
    autoCommitDistill: true,
    attireDeltaEnabled: true,
    simTickCadence: 5,
    reviewGateMode: 'auto_commit',
    defaultWorldName: 'Default World',
    spriteStyleDefault: 'Photorealistic (Candid Cinematic Portrait, natural daylight)',
    offSiteZoneLabel: 'Off-Site / In Transit',
    worldGenreNote: 'Grounded contemporary realism',
};

function resolveRealmDisplayName(slug) {
    const val = String(slug || 'auto').trim() || 'auto';
    if (val === 'all') return 'All Realms';
    const matched = (cachedRealmsData || []).find(r => String(r.realm_slug || '') === val);
    if (matched?.realm_name) return matched.realm_name;
    const primaryRealm = (cachedRealmsData || []).find(r => r.realm_slug === 'default_world')
        || (cachedRealmsData || []).find(r => r.realm_slug !== 'all' && r.realm_slug !== 'director_booth')
        || (cachedRealmsData || [])[0];
    const defaultName = primaryRealm?.realm_name
        || (typeof nexcoreRuntimeConfig !== 'undefined' && nexcoreRuntimeConfig?.defaultWorldName)
        || 'Default World';
    if (val === 'auto' || val === 'default_world' || !val) return defaultName;
    return val;
}

function captureEntryDrawerState() {
    const $drawer = $('#rm_extensions_block');
    const $btn = $('#extensions-settings-button');
    const $icon = $btn.find('.drawer-icon');
    const wasDrawerOpen = Boolean(
        ($drawer.length && ($drawer.hasClass('openDrawer') || ($drawer.is(':visible') && $drawer.css('display') !== 'none')))
        || ($icon.length && $icon.hasClass('openIcon'))
    );
    const $scrollEl = $drawer.find('.drawer-content, .scrollableInner').addBack()
        .filter((_, el) => el && el.scrollHeight > el.clientHeight)
        .first();
    const drawerScrollTop = $scrollEl.length ? $scrollEl.scrollTop() : ($drawer.length ? $drawer.scrollTop() : 0);
    const triggerEl = (document.activeElement && document.activeElement !== document.body) ? document.activeElement : null;
    const snap = {
        wasDrawerOpen,
        drawerScrollTop,
        scrollEl: $scrollEl[0] || $drawer[0] || null,
        triggerEl,
    };
    window.__ncLastDrawerState = snap;
    return snap;
}

function restoreEntryDrawerState(state) {
    const st = state || window.__ncLastDrawerState;
    if (!st?.wasDrawerOpen) return;
    const applyRestore = (allowToggle = true) => {
        const $drawer = $('#rm_extensions_block');
        const $btn = $('#extensions-settings-button');
        const $icon = $btn.find('.drawer-icon');
        const isClosed = !$drawer.length || !$drawer.is(':visible') || $drawer.css('display') === 'none' || !$drawer.hasClass('openDrawer');
        if (allowToggle && isClosed && $btn.length) {
            if ($icon.length) $icon.trigger('click');
            else $btn.trigger('click');
        }
        const $targetScroll = st.scrollEl ? $(st.scrollEl) : $drawer;
        if ($targetScroll.length && typeof st.drawerScrollTop === 'number') {
            $targetScroll.scrollTop(st.drawerScrollTop);
        }
        if (st.triggerEl && typeof st.triggerEl.focus === 'function' && document.contains(st.triggerEl)) {
            try { st.triggerEl.focus({ preventScroll: true }); } catch { /* ignore */ }
        }
    };
    requestAnimationFrame(() => {
        applyRestore(true);
        setTimeout(() => applyRestore(true), 50);
        setTimeout(() => applyRestore(false), 150);
    });
}

(function installUniversalNexcoreDrawerGuard() {
    if (window.__ncDrawerGuardInstalled) return;
    window.__ncDrawerGuardInstalled = true;
    const isInsideNexcoreModal = (el) => {
        if (!el || typeof el.closest !== 'function') return false;
        if (el.closest('#rm_extensions_block')) return false;
        return Boolean(el.closest('[id^="nexcore_"], [id^="lodge_lore_"], [id^="lodge-lore-"], [id^="nc_"], .nexcore-native-modal-overlay, .nexcore-rewind-overlay, .lodge-lore-modal'));
    };
    for (const evtName of ['pointerdown', 'mousedown', 'click']) {
        document.addEventListener(evtName, (e) => {
            const target = e.target;
            if (target && typeof target.closest === 'function' && target.closest('#lodge_lore_settings')) {
                captureEntryDrawerState();
                return;
            }
            if (isInsideNexcoreModal(target)) {
                if (!window.__ncLastDrawerState?.wasDrawerOpen) {
                    const cur = captureEntryDrawerState();
                    if (cur.wasDrawerOpen) window.__ncLastDrawerState = cur;
                }
                if (evtName === 'click') {
                    const isCloseClick = Boolean(
                        target.closest('.nexcore-rewind-close, .nc-imp-close, .nc-bi-close, .nc-rd-close, .nc-kbd-close, .popup-button-ok, #nc_ta_ok, #nc_ta_close, #nc_cfg_cancel, #nc_rw_cancel, #nc_rm_cancel, #nc_rm_close, #lodge_lore_ed_cancel')
                        || target.classList?.contains('nexcore-native-modal-overlay')
                        || target.classList?.contains('nexcore-rewind-overlay')
                    );
                    if (isCloseClick && window.__ncLastDrawerState?.wasDrawerOpen) {
                        setTimeout(() => restoreEntryDrawerState(window.__ncLastDrawerState), 0);
                    }
                }
            }
        }, true);
    }
})();

async function openNexcorePopup(context, content, type, inputValue = '', options = {}) {
    const state = $('dialog[open]').length ? null : captureEntryDrawerState();
    try {
        return await context.callGenericPopup(content, type, inputValue, options);
    } finally {
        if (state) restoreEntryDrawerState(state);
    }
}

function appendTopLayerOverlay($ov) {
    $ov.css('z-index', '2147483647');
    const $openDialog = $('dialog[open]').last();
    const state = $openDialog.length ? null : captureEntryDrawerState();
    const parentEl = ($openDialog.length ? $openDialog : $(document.body))[0];
    $(parentEl).append($ov);
    $ov.on('pointerdown mousedown click', (e) => {
        e.stopPropagation();
    });
    if (state && typeof MutationObserver !== 'undefined' && parentEl) {
        const ovNode = $ov[0];
        const obs = new MutationObserver(() => {
            if (ovNode && !document.contains(ovNode)) {
                obs.disconnect();
                restoreEntryDrawerState(state);
            }
        });
        obs.observe(parentEl, { childList: true });
    }
    return $ov;
}

function setActiveRealm(slug, { persist = false } = {}) {
    const val = String(slug || 'auto').trim() || 'auto';
    try {
        localStorage.setItem(REALM_STORAGE_KEY, val);
    } catch {
        // ignore storage errors
    }
    try {
        const ctx = SillyTavern.getContext();
        if (ctx?.extensionSettings) {
            ctx.extensionSettings.lodge_lore = ctx.extensionSettings.lodge_lore || {};
            ctx.extensionSettings.lodge_lore.activeRealm = val;
            if (persist && typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
        }
        if (persist) {
            fetch(`${API_BASE}/active-realm`, {
                method: 'POST',
                headers: { ...ctx.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ activeRealm: val }),
            }).catch(() => {});
        }
    } catch { /* ignore */ }
    $('#lodge_lore_active_realm').val(val);
    const realmLabel = resolveRealmDisplayName(val);
    $('#nexcore_realm_title').text(`NEXCORE // ${realmLabel.toUpperCase()}`);
    $('#nexcore_hero_realm_label').text(realmLabel);
    const $badge = $('#lodge_lore_estate_badge');
    if (val === 'auto') {
        $badge.text('Auto').show();
    } else {
        $badge.hide();
    }
    applyLodgeTheme();
    if (typeof window.__nexcoreUpdateModeBanner === 'function') window.__nexcoreUpdateModeBanner();
}

function getActiveEstateDisplayName() {
    return (typeof nexcoreRuntimeConfig !== 'undefined' && nexcoreRuntimeConfig?.defaultWorldName) || 'Default World';
}

/**
 * Runs a background SillyTavern generation call with a guaranteed minimum
 * max_tokens / responseLength budget, temporarily overriding and restoring
 * chatCompletionSettings.openai_max_tokens (and amount_gen if present).
 * @param {object} options - Arguments passed to context.generateRaw
 * @param {number} minTokens
 * @returns {Promise<string>}
 */
async function runUnthrottledQuietPrompt(options, minTokens = 2048) {
    const context = SillyTavern.getContext();
    if (typeof context.generateRaw !== 'function') {
        throw new Error('generateRaw is unavailable');
    }

    const chatSettings = context.chatCompletionSettings;
    const hasOaiMax = chatSettings && typeof chatSettings.openai_max_tokens === 'number';
    const prevOaiMax = hasOaiMax ? chatSettings.openai_max_tokens : null;

    const currentMax = Math.max(
        Number(options?.responseLength) || 0,
        hasOaiMax ? Number(prevOaiMax) || 0 : 0,
    );
    const targetTokens = Math.max(currentMax, minTokens);

    if (hasOaiMax) {
        chatSettings.openai_max_tokens = targetTokens;
    }

    try {
        return await context.generateRaw({
            ...options,
            responseLength: targetTokens,
        });
    } finally {
        if (hasOaiMax) {
            chatSettings.openai_max_tokens = prevOaiMax;
        }
    }
}

async function fetchRealms() {
    const context = SillyTavern.getContext();
    const res = await fetch(`${API_BASE}/realms`, { headers: context.getRequestHeaders() });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
}

function populateRealmSelect($select, realmsData, selectedSlug) {
    const total = Number(realmsData?.total_characters || 0);
    const realms = realmsData?.realms || [];
    cachedRealmsData = realms;
    $select.empty()
        .append('<option value="auto">Auto-Detect (Chat Context)</option>')
        .append(`<option value="all">All Realms (${total})</option>`);
    for (const r of realms) {
        $select.append(`<option value="${escapeHtml(r.realm_slug)}">${escapeHtml(r.realm_name)} (${r.character_count || 0})</option>`);
    }
    const ctx = SillyTavern.getContext();
    const extRealm = ctx?.extensionSettings?.lodge_lore?.activeRealm;
    const dbRealm = realmsData?.activeRealm;
    let target = (selectedSlug && selectedSlug !== 'auto') ? selectedSlug
        : (dbRealm && dbRealm !== 'auto') ? dbRealm
        : (extRealm && extRealm !== 'auto') ? extRealm
        : getActiveRealm();
    if ((!target || target === 'auto') && realms.length === 1) {
        target = realms[0].realm_slug;
    }
    $select.val(target);
    if ($select.attr('id') === 'lodge_lore_active_realm') {
        setActiveRealm($select.val() || target, { persist: false });
    }
}

async function assignEntityRealm(entityId, realmSlug, isPrimary = true) {
    const context = SillyTavern.getContext();
    const res = await fetch(`${API_BASE}/entity-realm`, {
        method: 'POST',
        headers: context.getRequestHeaders(),
        body: JSON.stringify({
            entity_id: Number(entityId),
            realm_slug: realmSlug,
            is_primary_realm: isPrimary,
        }),
    });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
}

const DEFAULT_SETTINGS = {
    enabled: true,
    autoArchive: true,
    autoDistill: false,
    distillInterval: 20,
    autoDistillProgress: {},
    proactiveMode: 'balanced',
    chatAgendas: {},
    tokenBudget: 2000,
    scanDepth: 6,
    position: 1, // extension_prompt_types.IN_CHAT
    depth: 4,
    role: 0, // extension_prompt_roles.SYSTEM
};

function resolveAgendaChatKey(context) {
    const id = typeof context?.getCurrentChatId === 'function'
        ? context.getCurrentChatId()
        : (context?.chatId || context?.groupId || '');
    return String(id || 'default').trim();
}

function getChatAgenda(context) {
    const key = resolveAgendaChatKey(context);
    const settings = getSettings();
    if (settings.chatAgendas && typeof settings.chatAgendas[key] === 'string') {
        return settings.chatAgendas[key];
    }
    try {
        const map = JSON.parse(localStorage.getItem(AGENDA_STORAGE_KEY) || '{}');
        return typeof map?.[key] === 'string' ? map[key] : '';
    } catch {
        return '';
    }
}

function setChatAgenda(context, value) {
    const key = resolveAgendaChatKey(context);
    const clean = String(value || '').slice(0, 400);
    const settings = getSettings();
    if (!settings.chatAgendas || typeof settings.chatAgendas !== 'object') {
        settings.chatAgendas = {};
    }
    if (clean.trim()) {
        settings.chatAgendas[key] = clean;
    } else {
        delete settings.chatAgendas[key];
    }
    try {
        const map = JSON.parse(localStorage.getItem(AGENDA_STORAGE_KEY) || '{}');
        if (clean.trim()) map[key] = clean;
        else delete map[key];
        localStorage.setItem(AGENDA_STORAGE_KEY, JSON.stringify(map));
    } catch { /* ignore */ }
    if (typeof context?.saveSettingsDebounced === 'function') {
        context.saveSettingsDebounced();
    }
}

function getSettings() {
    const context = SillyTavern.getContext();
    if (!context.extensionSettings[EXTENSION_NAME]) {
        context.extensionSettings[EXTENSION_NAME] = { ...DEFAULT_SETTINGS };
    }
    const settings = context.extensionSettings[EXTENSION_NAME];
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (settings[k] === undefined) {
            settings[k] = v;
        }
    }
    return settings;
}

function getActiveCharacterNames(context) {
    if (context.groupId) {
        const group = (context.groups || []).find(g => g.id === context.groupId);
        if (!group || !Array.isArray(group.members)) {
            return [];
        }
        return group.members
            .map(avatar => (context.characters || []).find(c => c.avatar === avatar)?.name)
            .filter(Boolean);
    }

    const ch = (context.characters || [])[context.characterId];
    return ch?.name ? [ch.name] : [];
}

function getRecentSceneText(chat, scanDepth) {
    if (!Array.isArray(chat) || chat.length === 0) {
        return '';
    }
    const depth = Math.max(1, Number(scanDepth) || 6);
    return chat
        .slice(-depth)
        .map(m => m?.mes || '')
        .filter(Boolean)
        .join('\n');
}

async function queryLodgeLore(chatOverride = null) {
    const context = SillyTavern.getContext();
    const settings = getSettings();
    const activeChat = Array.isArray(chatOverride) ? chatOverride : context.chat;

    const characters = getActiveCharacterNames(context);
    const sceneText = getRecentSceneText(activeChat, settings.scanDepth);
    const approxMaxChars = Math.max(400, Number(settings.tokenBudget || 2000) * 4);
    const recentMessages = (Array.isArray(activeChat) ? activeChat : [])
        .filter(m => m && !m.is_system && String(m.mes || '').trim())
        .slice(-4)
        .map(m => ({
            name: m.name || 'Unknown',
            is_user: Boolean(m.is_user),
            text: String(m.mes || '').slice(0, 1200),
        }));

    const chatKey = resolveAgendaChatKey(context);
    const msgCount = Array.isArray(activeChat) ? activeChat.length : 0;
    const dedupeKey = `${chatKey}|${msgCount}|${characters.join(',')}|${String(sceneText || '').slice(-120)}`;
    if (!window.__ncInFlightQueries) window.__ncInFlightQueries = new Map();
    if (!window.__ncRecentQueryCache) window.__ncRecentQueryCache = { key: '', ts: 0, data: null };

    if (window.__ncRecentQueryCache.key === dedupeKey && (Date.now() - window.__ncRecentQueryCache.ts) < 1200 && window.__ncRecentQueryCache.data) {
        return window.__ncRecentQueryCache.data;
    }
    if (window.__ncInFlightQueries.has(dedupeKey)) {
        return await window.__ncInFlightQueries.get(dedupeKey);
    }

    const reqPromise = (async () => {
        const response = await fetch(`${API_BASE}/query`, {
            method: 'POST',
            headers: context.getRequestHeaders(),
            body: JSON.stringify({
                characters,
                sceneText,
                maxChars: approxMaxChars,
                active_realm: getActiveRealm(),
                proactiveMode: settings.proactiveMode || 'balanced',
                characterAgenda: getChatAgenda(context),
                recentMessages,
                chatId: chatKey,
                currentMessageCount: msgCount,
                logPromptsToConsole: Boolean(settings.logPromptsToConsole),
            }),
        });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${await response.text()}`);
        }
        const json = await response.json();
        window.__ncRecentQueryCache = { key: dedupeKey, ts: Date.now(), data: json };
        return json;
    })();

    window.__ncInFlightQueries.set(dedupeKey, reqPromise);
    try {
        return await reqPromise;
    } finally {
        window.__ncInFlightQueries.delete(dedupeKey);
    }
}

async function formatWithinTokenBudget(fragments, tokenBudget) {
    const context = SillyTavern.getContext();
    const countTokens = typeof context.getTokenCountAsync === 'function'
        ? (text) => context.getTokenCountAsync(text)
        : async (text) => Math.ceil(text.length / 4);

    const blocks = [];
    let usedTokens = 0;

    for (const frag of fragments) {
        const header = frag.title ? `[${frag.title}]` : '[Lore]';
        const block = `${header}\n${frag.content}`;
        const blockTokens = await countTokens(block);
        if (usedTokens + blockTokens > tokenBudget && blocks.length > 0) {
            break;
        }
        blocks.push(block);
        usedTokens += blockTokens;
    }

    return {
        text: blocks.join('\n\n'),
        usedTokens,
        includedCount: blocks.length,
    };
}

/**
 * Global generation interceptor referenced by manifest.json (`generate_interceptor`).
 * @param {any[]} chat
 * @param {number} _contextSize
 * @param {(immediately: boolean) => void} _abort
 * @param {string} _type
 */
globalThis.lodgeLoreInterceptor = async function (chat, _contextSize, _abort, _type) {
    if (window.__nexcoreDbQueryInFlight && String(_type || '').toLowerCase() !== 'continue') {
        let waited = 0;
        while (window.__nexcoreDbQueryInFlight && waited < 15000) {
            await new Promise(r => setTimeout(r, 200));
            waited += 200;
        }
    }
    const context = SillyTavern.getContext();
    const settings = getSettings();
    const proactiveMode = String(settings.proactiveMode || 'balanced').toLowerCase();

    if (!settings.enabled && proactiveMode === 'off') {
        context.setExtensionPrompt(PROMPT_KEY, '', Number(settings.position), Number(settings.depth), false, Number(settings.role));
        context.setExtensionPrompt(AGENCY_PROMPT_KEY, '', 1, 1, false, 0);
        context.setExtensionPrompt(RELATED_INFO_PROMPT_KEY, '', 1, 1, false, 0);
        context.setExtensionPrompt(EPISODIC_PROMPT_KEY, '', 1, 1, false, 0);
        return;
    }

    try {
        const data = await queryLodgeLore(chat);
        const agencyDirective = proactiveMode === 'off' ? '' : String(data?.agencyDirective || '').trim();
        const directorCapability = String(data?.directorCapability || '').trim();
        const depth1Prompt = [agencyDirective, directorCapability].filter(Boolean).join('\n\n');
        context.setExtensionPrompt(AGENCY_PROMPT_KEY, depth1Prompt, 1, 1, false, 0);

        if (!settings.enabled) {
            context.setExtensionPrompt(PROMPT_KEY, '', Number(settings.position), Number(settings.depth), false, Number(settings.role));
            context.setExtensionPrompt(RELATED_INFO_PROMPT_KEY, '', 1, 1, false, 0);
            context.setExtensionPrompt(EPISODIC_PROMPT_KEY, '', 1, 1, false, 0);
            return;
        }

        const tier1 = String(data?.tier1Prompt || '').trim();
        const tier2 = String(data?.tier2RelatedInfo || '').trim();
        const tier3 = String(data?.tier3EpisodicMemory || '').trim();

        const wrappedTier1 = tier1 ? `<lodge_lore>\n${tier1}\n</lodge_lore>` : '';
        context.setExtensionPrompt(
            PROMPT_KEY,
            wrappedTier1,
            Number(settings.position),
            Number(settings.depth),
            false,
            Number(settings.role),
        );
        context.setExtensionPrompt(RELATED_INFO_PROMPT_KEY, tier2, 1, 1, false, 0);
        context.setExtensionPrompt(EPISODIC_PROMPT_KEY, tier3, 1, 1, false, 0);

        if (pendingDirectorQueryResult) {
            context.setExtensionPrompt(DIRECTOR_QUERY_PROMPT_KEY, pendingDirectorQueryResult, 1, 0, false, 0);
            pendingDirectorQueryResult = '';
        } else {
            context.setExtensionPrompt(DIRECTOR_QUERY_PROMPT_KEY, '', 1, 0, false, 0);
        }

        // Modular Author's Notes (clear previous depth keys, then inject active realm/global notes)
        context.setExtensionPrompt(AUTHORS_NOTES_PROMPT_KEY, '', 1, 1, false, 0);
        for (const k of activeAuthorsNoteDepthKeys) {
            context.setExtensionPrompt(k, '', 1, 1, false, 0);
        }
        activeAuthorsNoteDepthKeys = [];
        const anGroups = Array.isArray(data?.authorsNotesGroups) ? data.authorsNotesGroups : [];
        anGroups.forEach((grp, i) => {
            const txt = String(grp?.text || '').trim();
            if (!txt) return;
            const depth = Math.max(0, Math.min(100, Number(grp?.depth ?? 1)));
            const key = i === 0 ? AUTHORS_NOTES_PROMPT_KEY : `${AUTHORS_NOTES_PROMPT_KEY}_d${depth}`;
            if (i > 0) activeAuthorsNoteDepthKeys.push(key);
            context.setExtensionPrompt(key, txt, 1, depth, false, 0);
        });

        if (settings.logPromptsToConsole) {
            console.groupCollapsed(`[lodge-lore] Full Prompt Payload (realm=${data?.active_realm_name || 'auto'}, msgs=${Array.isArray(chat) ? chat.length : 0})`);
            console.log('Tier 1 (PROMPT_KEY):', wrappedTier1 || '(empty)');
            console.log('Depth 1 (AGENCY + DB_QUERY):', depth1Prompt || '(empty)');
            console.log("Author's Notes (AUTHORS_NOTES_PROMPT_KEY):", anGroups);
            console.log('Tier 2 (RELATED_INFO_PROMPT_KEY):', tier2 || '(empty)');
            console.log('Tier 3 (EPISODIC_PROMPT_KEY):', tier3 || '(empty)');
            console.log('Chat Messages Array:', Array.isArray(chat) ? chat.slice(-6) : []);
            console.groupEnd();
        }
    } catch (err) {
        console.error('[lodge-lore] Interceptor query failed:', err);
        context.setExtensionPrompt(PROMPT_KEY, '', Number(settings.position), Number(settings.depth), false, Number(settings.role));
        context.setExtensionPrompt(AGENCY_PROMPT_KEY, '', 1, 1, false, 0);
        context.setExtensionPrompt(RELATED_INFO_PROMPT_KEY, '', 1, 1, false, 0);
        context.setExtensionPrompt(EPISODIC_PROMPT_KEY, '', 1, 1, false, 0);
    }
};

const LOCK_SVG_13 = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
const UNLOCK_SVG_13 = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>';

async function toggleEntityFieldLock(entityId, field, currentlyLocked) {
    const context = SillyTavern.getContext();
    const res = await fetch(`${API_BASE}/entities/${entityId}/lock-field`, {
        method: 'POST',
        headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ field, locked: !currentlyLocked }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (typeof toastr !== 'undefined') {
        toastr.info(`${!currentlyLocked ? 'Locked' : 'Unlocked'} "${field}" against auto-overwrite.`);
    }
    return data.lockedFields || [];
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

async function fetchFragments(search = '', filter = 'all', fragmentType = 'all', storyArc = 'all', includeArchived = true) {
    const context = SillyTavern.getContext();
    const params = new URLSearchParams({
        search,
        filter,
        fragment_type: fragmentType,
        story_arc: storyArc,
        include_archived: includeArchived ? '1' : '0',
    });
    const res = await fetch(`${API_BASE}/fragments?${params.toString()}`, {
        headers: context.getRequestHeaders(),
    });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    return await res.json();
}

async function patchFragment(fragmentId, payload) {
    const context = SillyTavern.getContext();
    const res = await fetch(`${API_BASE}/fragments/${fragmentId}`, {
        method: 'PATCH',
        headers: context.getRequestHeaders(),
        body: JSON.stringify(payload),
    });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    return await res.json();
}

const KB_TREE_COLLAPSED_KEY = 'nc_kb_tree_collapsed';
function getCollapsedTreeParents() {
    try {
        const raw = JSON.parse(localStorage.getItem(KB_TREE_COLLAPSED_KEY) || '[]');
        return new Set(Array.isArray(raw) ? raw.map(Number).filter(n => Number.isInteger(n) && n > 0) : []);
    } catch {
        return new Set();
    }
}
function saveCollapsedTreeParents(set) {
    try {
        localStorage.setItem(KB_TREE_COLLAPSED_KEY, JSON.stringify([...set]));
    } catch { /* ignore */ }
}

function buildOrderedTreeRows(fragments, collapsedSet) {
    const byId = new Map();
    const childrenByParent = new Map();
    for (const f of fragments) {
        const id = Number(f.fragment_id);
        byId.set(id, f);
    }
    for (const f of fragments) {
        const pid = f.parent_id !== null && f.parent_id !== undefined ? Number(f.parent_id) : null;
        if (pid !== null && byId.has(pid) && pid !== Number(f.fragment_id)) {
            if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
            childrenByParent.get(pid).push(f);
        }
    }
    const ordered = [];
    const visited = new Set();
    const visit = (frag, depth, hiddenByAncestor) => {
        const id = Number(frag.fragment_id);
        if (visited.has(id)) return;
        visited.add(id);
        const kids = childrenByParent.get(id) || [];
        const hasVisibleKids = kids.length > 0;
        const isCollapsed = collapsedSet.has(id);
        if (!hiddenByAncestor) {
            ordered.push({ frag, depth, hasVisibleKids, isCollapsed });
        }
        for (const child of kids) {
            visit(child, depth + 1, hiddenByAncestor || isCollapsed);
        }
    };
    for (const f of fragments) {
        const pid = f.parent_id !== null && f.parent_id !== undefined ? Number(f.parent_id) : null;
        if (pid === null || !byId.has(pid)) {
            visit(f, 0, false);
        }
    }
    for (const f of fragments) {
        if (!visited.has(Number(f.fragment_id))) visit(f, 0, false);
    }
    return ordered;
}

function mountTriggerKeyChips($input, placeholder = '+ Add key...') {
    if (!$input || !$input.length) return;
    if ($input.next('.nc-key-chips-wrap').length) {
        $input.trigger('sync-chips');
        return;
    }
    $input.hide();
    const $wrap = $('<div class="nc-key-chips-wrap"></div>');
    const $entry = $(`<input type="text" class="nc-key-chip-input" placeholder="${escapeHtml(placeholder)}" />`);
    $wrap.append($entry);
    $input.after($wrap);

    const parseKeys = () => {
        const seen = new Set();
        const out = [];
        for (const raw of String($input.val() || '').split(',')) {
            const k = raw.trim();
            if (!k) continue;
            const lc = k.toLowerCase();
            if (seen.has(lc)) continue;
            seen.add(lc);
            out.push(k);
        }
        return out;
    };

    const renderChips = () => {
        $wrap.find('.nc-key-chip').remove();
        const keys = parseKeys();
        for (let i = 0; i < keys.length; i++) {
            const $chip = $(`<span class="nc-key-chip"><span>${escapeHtml(keys[i])}</span><button type="button" class="nc-key-chip-rm" data-idx="${i}" title="Remove keyword">&times;</button></span>`);
            $entry.before($chip);
        }
    };

    const setKeys = (keys) => {
        $input.val(keys.join(', '));
        renderChips();
    };

    const commitEntry = () => {
        const raw = $entry.val();
        if (!raw || !raw.trim()) {
            $entry.val('');
            return;
        }
        const cur = parseKeys();
        const seen = new Set(cur.map(k => k.toLowerCase()));
        for (const part of raw.split(',')) {
            const k = part.trim();
            if (!k) continue;
            const lc = k.toLowerCase();
            if (!seen.has(lc)) {
                seen.add(lc);
                cur.push(k);
            }
        }
        $entry.val('');
        setKeys(cur);
    };

    $wrap.on('click', (e) => {
        if (!$(e.target).closest('.nc-key-chip-rm').length) {
            $entry.trigger('focus');
        }
    });

    $wrap.on('click', '.nc-key-chip-rm', function (e) {
        e.stopPropagation();
        const idx = Number($(this).data('idx'));
        const keys = parseKeys();
        if (idx >= 0 && idx < keys.length) {
            keys.splice(idx, 1);
            setKeys(keys);
        }
    });

    $entry.on('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault();
            commitEntry();
        } else if (e.key === 'Backspace' && !$entry.val()) {
            const keys = parseKeys();
            if (keys.length > 0) {
                keys.pop();
                setKeys(keys);
            }
        }
    });

    $entry.on('blur', commitEntry);
    $input.on('sync-chips', renderChips);
    renderChips();
}

function renderFragmentsRows($tbody, fragments, $status, onRefresh, distinctArcs = [], compareState = null) {
    $tbody.empty();
    const showCmp = Boolean(compareState?.compareMode);
    if (!fragments || fragments.length === 0) {
        $tbody.append(`<tr><td colspan="9">No matching World Ledger entries found.</td></tr>`);
        return;
    }

    const collapsedSet = getCollapsedTreeParents();
    const orderedRows = buildOrderedTreeRows(fragments, collapsedSet);

    for (const { frag, depth, hasVisibleKids, isCollapsed } of orderedRows) {
        const title = escapeHtml(frag.title || '(untitled)');
        const preview = escapeHtml((frag.content || '').slice(0, 140).replace(/\s+/g, ' '));
        const source = escapeHtml(frag.source_chat || '');
        const keysStr = escapeHtml((frag.trigger_keys || []).join(', '));
        const visRaw = frag.visibility || 'participants_only';
        const vis = visRaw === 'public_lodge' ? 'public' : visRaw;
        const ftype = frag.fragment_type || 'world_lore';
        const typeLabelMap = {
            location: 'LOC',
            world_lore: 'WORLD',
            character_lore: 'CHAR',
            wardrobe: 'WARDROBE',
            episodic_memory: 'MEMORY',
            character_growth: 'GROWTH',
            anchor: 'ANCHOR',
            kb: 'KB',
            toolkit: 'TOOLKIT',
        };
        const typeLabel = typeLabelMap[ftype] || 'WORLD';
        const arcSuffix = frag.story_arc ? ` / ${escapeHtml(frag.story_arc)}` : '';
        const realmBadgeName = frag.realm_name
            || (frag.realm_id ? (cachedRealmsData.find(r => Number(r.realm_id) === Number(frag.realm_id))?.realm_name || `Realm #${frag.realm_id}`) : 'Global / Unassigned');
        const realmBadgeHtml = `<span class="nc-kb-realm-badge" style="display:inline-block;padding:1px 6px;margin-right:5px;border-radius:999px;font-size:10px;font-weight:600;background:var(--nc-accent-soft);border:1px solid var(--nc-border);color:var(--nc-text);vertical-align:middle;">${escapeHtml(realmBadgeName)}</span>`;
        const orphanBadgeHtml = frag.orphan_reason
            ? `<span class="nc-kb-orphan-badge" title="Orphan reason: ${escapeHtml(frag.orphan_reason)}" style="display:inline-block;padding:1px 6px;margin-right:5px;border-radius:999px;font-size:10px;font-weight:600;background:rgba(239,68,68,0.16);border:1px solid rgba(239,68,68,0.45);color:#fca5a5;vertical-align:middle;">Orphan: ${escapeHtml(frag.orphan_reason)}</span>`
            : '';
        const parentPillHtml = frag.parent_title
            ? `<span class="nc-kb-parent-pill" title="Parent Location">&#8627; ${escapeHtml(frag.parent_title)}</span>`
            : '';
        const caretHtml = (hasVisibleKids || Number(frag.child_count || 0) > 0)
            ? `<button type="button" class="nc-kb-tree-caret" data-id="${frag.fragment_id}" title="${isCollapsed ? 'Expand children' : 'Collapse children'}">${isCollapsed ? '&#9656;' : '&#9662;'}</button>`
            : '';
        const indentStyle = depth > 0 ? `padding-left:${Math.min(depth, 6) * 18}px;` : '';
        const isChecked = Boolean(compareState?.selectedIds?.has(Number(frag.fragment_id)));

        const $tr = $(`
            <tr data-id="${frag.fragment_id}">
                <td class="lodge-lore-cmp-col" style="width:28px;text-align:center;">
                    <input type="checkbox" class="nc-kb-row-select lodge-lore-mgr-sel-chk" data-id="${frag.fragment_id}" ${isChecked ? 'checked' : ''} />
                </td>
                <td class="lodge-lore-frag-clickable" title="Click to inspect & edit full entry">
                    <div class="lodge-lore-frag-title" style="${indentStyle}">
                        ${caretHtml}<span class="lodge-lore-type-badge" data-type="${escapeHtml(ftype)}">${typeLabel}</span>${title}
                    </div>
                    <div class="lodge-lore-frag-meta" style="${indentStyle}">${realmBadgeHtml}${orphanBadgeHtml}${parentPillHtml}${arcSuffix ? `[${arcSuffix.trim()}] ` : ''}${source ? `[${source}] ` : ''}${preview}...</div>
                </td>
                <td><input type="checkbox" class="lodge-lore-chk-enabled" ${frag.is_enabled ? 'checked' : ''} /></td>
                <td><input type="checkbox" class="lodge-lore-chk-constant" ${frag.is_constant ? 'checked' : ''} /></td>
                <td><input type="checkbox" class="lodge-lore-chk-archived" ${frag.is_archived_arc ? 'checked' : ''} title="Mute unless explicitly triggered" /></td>
                <td>
                    <select class="text_pole lodge-lore-vis-select">
                        <option value="participants_only" ${vis === 'participants_only' ? 'selected' : ''}>Participants Only</option>
                        <option value="staff_only" ${vis === 'staff_only' ? 'selected' : ''}>Staff Only</option>
                        <option value="public" ${vis === 'public' ? 'selected' : ''}>Public</option>
                    </select>
                </td>
                <td><input type="number" class="text_pole lodge-lore-prio-input" value="${Number(frag.priority)}" /></td>
                <td><input type="text" class="text_pole lodge-lore-keys-input" value="${keysStr}" placeholder="comma, separated, keys" /></td>
                <td>
                    <div class="nexcore-action-group lodge-lore-row-actions">
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary lodge-lore-row-edit" title="Open full entry editor"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg> Edit</button>
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--primary lodge-lore-row-save"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg> Save</button>
                        <span class="lodge-lore-row-saved" style="display:none;">Saved</span>
                    </div>
                </td>
            </tr>
        `);

        const saveRow = async (overridePayload = null, showToast = false) => {
            const payload = overridePayload || {
                is_enabled: $tr.find('.lodge-lore-chk-enabled').is(':checked'),
                is_constant: $tr.find('.lodge-lore-chk-constant').is(':checked'),
                is_archived_arc: $tr.find('.lodge-lore-chk-archived').is(':checked'),
                visibility: $tr.find('.lodge-lore-vis-select').val(),
                priority: Number($tr.find('.lodge-lore-prio-input').val()) || 0,
                trigger_keys: $tr.find('.lodge-lore-keys-input').val(),
            };
            try {
                const res = await patchFragment(frag.fragment_id, payload);
                if (res?.fragment) {
                    Object.assign(frag, res.fragment);
                }
                const $badge = $tr.find('.lodge-lore-row-saved').show();
                setTimeout(() => $badge.fadeOut(300), 1200);
                if (showToast && typeof toastr !== 'undefined') {
                    toastr.success(`World Ledger entry #${frag.fragment_id} saved.`);
                }
            } catch (err) {
                $status.text(`Save failed for #${frag.fragment_id}: ${err.message}`);
                if (typeof toastr !== 'undefined') {
                    toastr.error(`Save failed: ${err.message}`);
                }
            }
        };

        $tr.find('.lodge-lore-chk-enabled').on('change', function () {
            saveRow({ is_enabled: $(this).is(':checked') });
        });
        $tr.find('.lodge-lore-chk-constant').on('change', function () {
            saveRow({ is_constant: $(this).is(':checked') });
        });
        $tr.find('.lodge-lore-chk-archived').on('change', function () {
            saveRow({ is_archived_arc: $(this).is(':checked') });
        });
        mountTriggerKeyChips($tr.find('.lodge-lore-keys-input'), '+ Add key...');
        $tr.find('.lodge-lore-vis-select').on('change', function () {
            saveRow({ visibility: $(this).val() });
        });
        $tr.find('.lodge-lore-row-save').on('click', () => saveRow(null, true));
        $tr.find('.lodge-lore-keys-input, .lodge-lore-prio-input').on('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                saveRow(null, true);
            }
        });
        const openEditor = () => openFragmentEditorModal({
            fragmentId: frag.fragment_id,
            distinctArcs,
            onDone: onRefresh,
        });
        $tr.find('.lodge-lore-cmp-col').on('click', (e) => e.stopPropagation());
        $tr.find('.nc-kb-tree-caret').on('click', (e) => {
            e.stopPropagation();
            const pid = Number(frag.fragment_id);
            const cur = getCollapsedTreeParents();
            if (cur.has(pid)) cur.delete(pid);
            else cur.add(pid);
            saveCollapsedTreeParents(cur);
            renderFragmentsRows($tbody, fragments, $status, onRefresh, distinctArcs, compareState);
        });
        $tr.find('.nc-kb-row-select').on('click', (e) => e.stopPropagation()).on('change', function () {
            if (typeof compareState?.onToggleSelect === 'function') {
                compareState.onToggleSelect(Number(frag.fragment_id), $(this).is(':checked'));
            }
        });
        $tr.find('.lodge-lore-row-edit').on('click', openEditor);
        $tr.find('.lodge-lore-frag-clickable').on('click', openEditor);

        $tbody.append($tr);
    }
}

async function openCompareFragmentsModal(fragmentIds, onDone = null) {
    const context = SillyTavern.getContext();
    const ids = (fragmentIds || []).slice(0, 8);
    const $modal = $(`
        <div id="lodge-lore-compare-modal" class="lodge-lore-modal">
            <div class="lodge-lore-modal-toolbar">
                <label style="display:inline-flex;align-items:center;gap:6px;font-size:0.88em;cursor:pointer;">
                    <input id="lodge_lore_cmp_diff_chk" type="checkbox" checked /> Highlight Differences (vs Column 1)
                </label>
                <span id="lodge_lore_cmp_status" class="lodge-lore-modal-status" style="margin-left:auto;">Loading ${ids.length} entries...</span>
            </div>
            <div id="lodge_lore_cmp_grid" class="lodge-lore-cmp-grid"></div>
            <details class="lodge-lore-cmp-drawer">
                <summary style="cursor:pointer;font-weight:600;font-size:0.9em;">Custom Merge Drawer (Hand-Combine &amp; Dedupe)</summary>
                <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">
                    <div class="lodge-lore-wardrobe-row">
                        <select id="lodge_lore_cmp_winner" class="text_pole" style="max-width:220px;"></select>
                        <input id="lodge_lore_cmp_mtitle" class="text_pole" type="text" placeholder="Merged title..." />
                        <input id="lodge_lore_cmp_mkeys" class="text_pole" type="text" placeholder="Unioned trigger keys..." />
                    </div>
                    <textarea id="lodge_lore_cmp_mcontent" class="text_pole" rows="6" placeholder="Combined content..."></textarea>
                    <div class="lodge-lore-cmp-actions" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
                        <button id="lodge_lore_cmp_m_archive" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button" style="white-space:nowrap;flex-shrink:0;">
                            <i class="fa-solid fa-box-archive"></i> Merge &amp; Archive Others
                        </button>
                        <button id="lodge_lore_cmp_m_delete" class="menu_button nexcore-action-btn nexcore-action-btn--danger lodge-lore-btn-danger" type="button" style="white-space:nowrap;flex-shrink:0;">
                            <i class="fa-solid fa-trash"></i> Merge &amp; Delete Others
                        </button>
                    </div>
                </div>
            </details>
        </div>
    `);

    const $grid = $modal.find('#lodge_lore_cmp_grid');
    const $status = $modal.find('#lodge_lore_cmp_status');
    const $diffChk = $modal.find('#lodge_lore_cmp_diff_chk');
    const $winnerSel = $modal.find('#lodge_lore_cmp_winner');
    const $mTitle = $modal.find('#lodge_lore_cmp_mtitle');
    const $mKeys = $modal.find('#lodge_lore_cmp_mkeys');
    const $mContent = $modal.find('#lodge_lore_cmp_mcontent');

    const closePopup = () => $modal.closest('.popup').find('.popup-button-ok').trigger('click');

    let loaded = [];
    let realmNameMap = new Map();

    const executeMerge = async (winnerId, sourceIds, disposition, custom = false) => {
        $status.text(`${disposition === 'delete' ? 'Merging & deleting' : 'Merging & archiving'} ${sourceIds.length} duplicate(s)...`);
        const body = {
            winner_id: winnerId,
            source_ids: sourceIds,
            disposition,
        };
        if (custom) {
            body.merged_title = $mTitle.val().trim();
            body.merged_content = $mContent.val().trim();
            body.merged_trigger_keys = $mKeys.val();
        }
        const res = await fetch(`${API_BASE}/fragments/merge`, {
            method: 'POST',
            headers: context.getRequestHeaders(),
            body: JSON.stringify(body),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
        if (typeof onDone === 'function') await onDone();
        closePopup();
    };

    const renderColumns = () => {
        $grid.empty();
        if (loaded.length === 0) return;

        const baseLines = new Set(
            String(loaded[0].content || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean),
        );
        const keyFreq = new Map();
        for (const f of loaded) {
            for (const k of f.trigger_keys || []) {
                const kl = k.toLowerCase();
                keyFreq.set(kl, (keyFreq.get(kl) || 0) + 1);
            }
        }
        const showDiff = $diffChk.is(':checked');

        for (let idx = 0; idx < loaded.length; idx++) {
            const f = loaded[idx];
            const sourceIds = loaded.filter(x => x.fragment_id !== f.fragment_id).map(x => x.fragment_id);
            const len = String(f.content || '').length;
            const tokens = Math.ceil(len / 4);
            const realmLabel = f.realm_id ? (realmNameMap.get(f.realm_id) || `Realm #${f.realm_id}`) : 'Global';

            const keysHtml = (f.trigger_keys || []).map(k => {
                const isUnique = (keyFreq.get(k.toLowerCase()) || 0) === 1;
                return `<span class="lodge-lore-cmp-key-pill ${isUnique ? 'unique' : ''}">${escapeHtml(k)}</span>`;
            }).join('') || '<span class="lodge-lore-cmp-key-pill">(no keys)</span>';

            let bodyHtml = '';
            if (showDiff && idx > 0) {
                const lines = String(f.content || '').split(/\r?\n/);
                bodyHtml = lines.map(line => {
                    const trimmed = line.trim();
                    if (!trimmed) return '';
                    if (baseLines.has(trimmed)) {
                        return `<span class="lodge-lore-diff-same">${escapeHtml(line)}</span>`;
                    }
                    return `<span class="lodge-lore-diff-changed">${escapeHtml(line)}</span>`;
                }).join('\n');
            } else {
                bodyHtml = escapeHtml(f.content || '');
            }

            const $col = $(`
                <div class="lodge-lore-cmp-col-card">
                    <div class="lodge-lore-cmp-head">
                        <div style="font-weight:600;font-size:0.92em;">${escapeHtml(f.title || '(untitled)')}</div>
                        <div class="lodge-lore-cmp-badges">
                            <span class="lodge-lore-ed-id">#${f.fragment_id}</span>
                            <span class="lodge-lore-type-badge" data-type="${escapeHtml(f.fragment_type)}">${escapeHtml(f.fragment_type)}</span>
                            <span class="lodge-lore-ed-source">${escapeHtml(realmLabel)}${f.story_arc ? ` / ${escapeHtml(f.story_arc)}` : ''}</span>
                            ${f.source_lorebook ? `<span class="lodge-lore-ed-source">${escapeHtml(f.source_lorebook)}</span>` : ''}
                            <span class="lodge-lore-ed-source">Prio ${f.priority} &middot; ~${tokens}t</span>
                        </div>
                        <div class="lodge-lore-cmp-keys">${keysHtml}</div>
                    </div>
                    <div class="lodge-lore-cmp-body">${bodyHtml}</div>
                    <div class="lodge-lore-cmp-actions">
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary lodge-lore-cmp-keep-arch">
                            <i class="fa-solid fa-box-archive"></i> Keep Winner &amp; Archive Others
                        </button>
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--danger lodge-lore-cmp-keep-del">
                            <i class="fa-solid fa-trash"></i> Keep Winner &amp; Delete Others
                        </button>
                    </div>
                </div>
            `);

            $col.find('.lodge-lore-cmp-keep-arch').on('click', async function () {
                $(this).prop('disabled', true);
                try {
                    await executeMerge(f.fragment_id, sourceIds, 'archive', false);
                } catch (err) {
                    $status.text(`Merge failed: ${err.message}`);
                    $(this).prop('disabled', false);
                }
            });

            let delConfirmed = false;
            $col.find('.lodge-lore-cmp-keep-del').on('click', async function () {
                if (!delConfirmed) {
                    delConfirmed = true;
                    $(this).html('<i class="fa-solid fa-triangle-exclamation"></i> Confirm Delete Others');
                    return;
                }
                $(this).prop('disabled', true);
                try {
                    await executeMerge(f.fragment_id, sourceIds, 'delete', false);
                } catch (err) {
                    $status.text(`Merge failed: ${err.message}`);
                    $(this).prop('disabled', false);
                }
            });

            $grid.append($col);
        }
    };

    $diffChk.on('change', renderColumns);

    (async () => {
        try {
            const [realmsData, ...fragResponses] = await Promise.all([
                fetchRealms(),
                ...ids.map(id => fetch(`${API_BASE}/fragments/${id}`, { headers: context.getRequestHeaders() }).then(r => r.json())),
            ]);
            for (const r of realmsData?.realms || []) {
                realmNameMap.set(Number(r.realm_id), r.realm_name);
            }
            loaded = fragResponses.map(r => r.fragment).filter(Boolean);
            $status.text(`Comparing ${loaded.length} fragments side-by-side.`);

            const unionKeys = [...new Set(loaded.flatMap(f => f.trigger_keys || []))];
            const seenLines = new Set();
            const combinedLines = [];
            for (const f of loaded) {
                for (const line of String(f.content || '').split(/\r?\n/)) {
                    const t = line.trim();
                    if (!t || !seenLines.has(t)) {
                        if (t) seenLines.add(t);
                        combinedLines.push(line);
                    }
                }
            }

            $winnerSel.empty();
            for (const f of loaded) {
                $winnerSel.append(`<option value="${f.fragment_id}">Keep #${f.fragment_id} (${escapeHtml((f.title || '').slice(0, 30))})</option>`);
            }
            $mTitle.val(loaded[0]?.title || '');
            $mKeys.val(unionKeys.join(', '));
            $mContent.val(combinedLines.join('\n'));

            renderColumns();
        } catch (err) {
            $status.text(`Compare load error: ${err.message}`);
        }
    })();

    $modal.find('#lodge_lore_cmp_m_archive').on('click', async function () {
        const wId = Number($winnerSel.val());
        const srcIds = loaded.filter(f => f.fragment_id !== wId).map(f => f.fragment_id);
        $(this).prop('disabled', true);
        try {
            await executeMerge(wId, srcIds, 'archive', true);
        } catch (err) {
            $status.text(`Merge failed: ${err.message}`);
            $(this).prop('disabled', false);
        }
    });

    let customDelConfirm = false;
    $modal.find('#lodge_lore_cmp_m_delete').on('click', async function () {
        if (!customDelConfirm) {
            customDelConfirm = true;
            $(this).html('<i class="fa-solid fa-triangle-exclamation"></i> Confirm Merge &amp; Delete');
            return;
        }
        const wId = Number($winnerSel.val());
        const srcIds = loaded.filter(f => f.fragment_id !== wId).map(f => f.fragment_id);
        $(this).prop('disabled', true);
        try {
            await executeMerge(wId, srcIds, 'delete', true);
        } catch (err) {
            $status.text(`Merge failed: ${err.message}`);
            $(this).prop('disabled', false);
        }
    });

    await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        okButton: 'Close',
    });
}

async function openSpatialGalleryPicker(onSelectUrl) {
    const context = SillyTavern.getContext();
    $('#nc_sp_gallery_overlay').remove();
    const $ov = $(`
        <div id="nc_sp_gallery_overlay" class="nexcore-native-modal-overlay" role="dialog" aria-modal="true" style="z-index:999998;">
            <div class="nexcore-native-modal" style="width:min(900px,92vw);max-width:92vw;">
                <div class="nexcore-native-modal-head">
                    <div class="nexcore-native-modal-title">Spatial Visual Gallery (/img/spatial)</div>
                    <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-spg-close">Close</button>
                </div>
                <div class="nexcore-native-modal-body" style="display:flex;flex-direction:column;gap:8px;">
                    <input id="nc_spg_search" class="text_pole" type="text" placeholder="Filter by folder or filename..." />
                    <div id="nc_spg_status" style="font-size:11.5px;color:var(--nc-text-muted);">Loading gallery...</div>
                    <div id="nc_spg_content" style="display:block;max-height:64vh;overflow-y:auto;padding-right:4px;"></div>
                </div>
            </div>
        </div>
    `);
    appendTopLayerOverlay($ov);
    const closeG = () => { $(document).off('keydown.ncSpGallery'); $ov.remove(); };
    $ov.find('.nc-spg-close').on('click', closeG);
    $ov.on('click', (e) => { if (e.target === $ov[0]) closeG(); });
    $(document).on('keydown.ncSpGallery', (e) => { if (e.key === 'Escape') closeG(); });

    let allFiles = [];
    const renderGallery = (q = '') => {
        const qlc = String(q || '').trim().toLowerCase();
        const filtered = qlc
            ? allFiles.filter(f => f.filename.toLowerCase().includes(qlc) || f.folder.toLowerCase().includes(qlc))
            : allFiles;
        const $content = $ov.find('#nc_spg_content').empty();
        if (filtered.length === 0) {
            $content.html('<div style="opacity:0.75;font-size:12px;">No matching images found.</div>');
            return;
        }
        const byFolder = new Map();
        for (const f of filtered) {
            if (!byFolder.has(f.folder)) byFolder.set(f.folder, []);
            byFolder.get(f.folder).push(f);
        }
        for (const [folder, items] of byFolder.entries()) {
            $content.append(`<div style="font-size:11.5px;font-weight:700;color:var(--nc-accent);margin-top:4px;">${escapeHtml(folder)} (${items.length})</div>`);
            const $grid = $('<div class="nc-sp-gallery-grid"></div>');
            for (const item of items) {
                const cleanStem = String(item.stem || item.filename || '').replace(/_\d{10,}$/g, '').replace(/[_-]+/g, ' ').trim() || item.filename;
                const $card = $(`
                    <div class="nc-sp-gallery-card" title="${escapeHtml(item.filename)} (${escapeHtml(item.url)})">
                        <img class="nc-sp-gallery-thumb" src="${escapeHtml(item.url)}" loading="lazy" alt="${escapeHtml(item.filename)}" />
                        <div class="nc-sp-gallery-name" title="${escapeHtml(item.filename)}">${escapeHtml(cleanStem)}</div>
                    </div>
                `);
                $card.on('click', async () => {
                    closeG();
                    if (typeof onSelectUrl === 'function') await onSelectUrl(item.url, item);
                });
                $grid.append($card);
            }
            $content.append($grid);
        }
    };

    $ov.find('#nc_spg_search').on('input', function () { renderGallery($(this).val()); });
    try {
        const res = await fetch(`${API_BASE}/spatial/gallery`, { headers: context.getRequestHeaders() });
        const d = await res.json();
        if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
        allFiles = d.files || [];
        $ov.find('#nc_spg_status').text(`${allFiles.length} image(s) available across shared_spatial_img.`);
        renderGallery('');
    } catch (err) {
        $ov.find('#nc_spg_status').text(`Failed to load gallery: ${err.message}`);
    }
}

if (typeof window !== 'undefined') window.nexcoreOpenSpatialMap = openSpatialMapModal;
async function openSpatialMapModal({ realmId = null, parentId = null } = {}) {
    const context = SillyTavern.getContext();
    $('#nc_spatial_map_overlay').remove();

    const $ov = $(`
        <div id="nc_spatial_map_overlay" class="nexcore-native-modal-overlay" role="dialog" aria-modal="true">
            <div class="nexcore-native-modal nc-spatial-modal">
                <div class="nexcore-native-modal-head">
                    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                        <div class="nexcore-native-modal-title">2D Architectural Floorplan &amp; Spatial Canvas</div>
                        <span id="nc_sp_scale_readout" style="font-size:11px;color:var(--nc-text-muted);">1 grid unit = 1.0m</span>
                        <span id="nc_sp_save_badge" style="font-size:11px;color:var(--nc-accent);"></span>
                    </div>
                    <div style="display:flex;align-items:center;gap:6px;">
                        <button type="button" id="nc_sp_zoom_out" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" title="Zoom Out">-</button>
                        <button type="button" id="nc_sp_auto_arrange" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" title="Arrange visible nodes on this floor into a clean non-overlapping grid">Auto-Arrange</button>
                        <button type="button" id="nc_sp_zoom_reset" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" title="Reset Pan &amp; Zoom">Reset View</button>
                        <button type="button" id="nc_sp_zoom_in" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" title="Zoom In">+</button>
                        <button type="button" id="nc_sp_popout" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" title="Pop out lightweight floating map widget">Pop Out</button>
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-sp-close">Close</button>
                    </div>
                </div>

                <div class="nc-spatial-topbar">
                    <select id="nc_sp_realm_sel" class="text_pole" style="width:auto;min-width:165px;"></select>
                    <button type="button" id="nc_sp_up_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" disabled>Up Level</button>
                    <div id="nc_sp_breadcrumbs" class="nc-spatial-breadcrumbs"></div>
                    <div style="margin-left:auto;display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:11.5px;">
                        <label style="display:inline-flex;align-items:center;gap:4px;"><input type="checkbox" id="nc_sp_show_edges" checked /> Sight-Lines / Edges</label>
                        <label style="display:inline-flex;align-items:center;gap:4px;"><input type="checkbox" id="nc_sp_show_chars" checked /> Character Pins</label>
                        <label style="display:inline-flex;align-items:center;gap:4px;"><input type="checkbox" id="nc_sp_snap_grid" checked /> Snap to Grid</label>
                    </div>
                </div>

                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                    <div class="nc-spatial-floors" id="nc_sp_floors_bar"></div>
                    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;">
                        <label style="display:inline-flex;align-items:center;gap:4px;"><input type="checkbox" id="nc_sp_bg_toggle" checked /> Backdrop</label>
                        <input id="nc_sp_bg_url" class="text_pole" type="text" placeholder="Map Backdrop URL (aerial/floorplan)..." style="width:210px;height:26px;font-size:11px;" />
                        <input id="nc_sp_bg_opacity" type="range" min="0.1" max="1" step="0.05" value="0.45" style="width:65px;" title="Backdrop Opacity" />
                        <input id="nc_sp_bg_scale" type="range" min="0.25" max="2" step="0.05" value="1" style="width:65px;" title="Backdrop Size (25% - 200%)" />
                        <button type="button" id="nc_sp_bg_gallery" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" style="height:24px;min-height:24px;padding:0 8px;font-size:11px;">Gallery</button>
                        <button type="button" id="nc_sp_bg_save" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" style="height:24px;min-height:24px;padding:0 8px;font-size:11px;">Save Backdrop</button>
                    </div>
                </div>

                <div class="nc-spatial-body">
                    <div class="nc-spatial-viewport" id="nc_sp_viewport">
                        <img id="nc_sp_backdrop_img" class="nc-spatial-backdrop" alt="" style="display:none;opacity:0.35;" />
                        <div class="nc-spatial-stage" id="nc_sp_stage">
                            <svg class="nc-spatial-edge-svg" id="nc_sp_edge_svg"></svg>
                        </div>
                    </div>
                    <div class="nc-spatial-inspector" id="nc_sp_inspector">
                        <div style="font-weight:700;">Spatial Inspector</div>
                        <div id="nc_sp_ins_hint" style="color:var(--nc-text-muted);font-size:11.5px;">Click a node to inspect/edit, double-click a container to drill down, drag nodes to reposition, or click empty grid to plot a new location.</div>
                        <div id="nc_sp_ins_form" style="display:none;flex-direction:column;gap:8px;">
                            <div id="nc_sp_ins_thumb_wrap" class="nc-sp-thumb-wrap" style="display:none;">
                                <img id="nc_sp_ins_thumb" class="nc-sp-thumb" alt="Location Visual" title="Click to enlarge" />
                            </div>
                            <div id="nc_sp_ins_title" style="font-weight:700;font-size:13px;"></div>
                            <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;">
                                <label style="font-size:11px;">X <input id="nc_sp_ins_x" class="text_pole" type="number" step="0.5" /></label>
                                <label style="font-size:11px;">Y <input id="nc_sp_ins_y" class="text_pole" type="number" step="0.5" /></label>
                                <label style="font-size:11px;">Z <input id="nc_sp_ins_z" class="text_pole" type="number" step="1" /></label>
                            </div>
                            <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
                                <label style="font-size:11px;">Scale
                                    <select id="nc_sp_ins_scale" class="text_pole">
                                        <option value="realm">realm</option>
                                        <option value="region">region</option>
                                        <option value="building">building</option>
                                        <option value="wing">wing</option>
                                        <option value="room">room</option>
                                    </select>
                                </label>
                                <label style="font-size:11px;">Unit (m) <input id="nc_sp_ins_unit" class="text_pole" type="number" step="0.1" min="0.01" /></label>
                            </div>
                            <div style="display:flex;flex-direction:column;gap:4px;">
                                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                                    <span style="font-size:11px;">Room / Location Image URL</span>
                                    <button type="button" id="nc_sp_ins_img_gallery" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" style="height:22px;min-height:22px;padding:0 7px;font-size:10.5px;">Gallery</button>
                                </div>
                                <input id="nc_sp_ins_img" class="text_pole" type="text" placeholder="https://... or /img/spatial/..." />
                            </div>
                            <div style="display:flex;gap:6px;flex-wrap:wrap;">
                                <button type="button" id="nc_sp_ins_save" class="menu_button nexcore-action-btn nexcore-action-btn--primary">Save Pos</button>
                                <button type="button" id="nc_sp_ins_drill" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" style="display:none;">Drill Down</button>
                                <button type="button" id="nc_sp_ins_kb" class="menu_button nexcore-action-btn nexcore-action-btn--secondary">Open in WL</button>
                            </div>
                        </div>
                        <div id="nc_sp_plot_box" style="display:none;flex-direction:column;gap:6px;border-top:1px solid var(--nc-border);padding-top:8px;">
                            <div style="font-weight:700;font-size:11.5px;">Plot New Location at <span id="nc_sp_plot_coords">(0, 0, 0)</span></div>
                            <input id="nc_sp_plot_title" class="text_pole" type="text" placeholder="Room / Location title..." />
                            <select id="nc_sp_plot_scale" class="text_pole">
                                <option value="room">room</option>
                                <option value="wing">wing</option>
                                <option value="building">building</option>
                                <option value="region">region</option>
                            </select>
                            <button type="button" id="nc_sp_plot_btn" class="menu_button nexcore-action-btn nexcore-action-btn--primary">+ Plot Location Here</button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    `);

    appendTopLayerOverlay($ov);
    const closeSp = () => { $(document).off('keydown.ncSpatialMap'); $ov.remove(); };
    $ov.find('.nc-sp-close').on('click', closeSp);
    $ov.find('#nc_sp_popout').on('click', () => {
        const snap = { realmId: curRealmId, parentId: curParentId, posZ: curZ };
        closeSp();
        openSpatialMiniWidget(snap);
    });
    $ov.on('click', (e) => { if (e.target === $ov[0]) closeSp(); });
    $(document).on('keydown.ncSpatialMap', (e) => { if (e.key === 'Escape') closeSp(); });

    const PX_PER_UNIT = 40;
    let curRealmId = realmId ? Number(realmId) : null;
    let curParentId = parentId ? Number(parentId) : null;
    let curZ = 0;
    let zoom = 1;
    let panX = 360;
    let panY = 240;
    let selectedNodeId = null;
    let plotPoint = null;
    let lastData = null;

    const $viewport = $ov.find('#nc_sp_viewport');
    const $stage = $ov.find('#nc_sp_stage');
    const $edgeSvg = $ov.find('#nc_sp_edge_svg');
    const $realmSel = $ov.find('#nc_sp_realm_sel');
    const $saveBadge = $ov.find('#nc_sp_save_badge');

    const applyTransform = () => {
        $stage.css('transform', `translate(${panX}px, ${panY}px) scale(${zoom})`);
        $viewport.css('background-position', `${panX}px ${panY}px`);
        $viewport.css('background-size', `${PX_PER_UNIT * zoom}px ${PX_PER_UNIT * zoom}px`);
    };
    applyTransform();

    const persistNodePosition = async (nodeId, payload) => {
        try {
            const res = await fetch(`${API_BASE}/spatial/nodes/${nodeId}/position`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            const d = await (async () => {
                const text = await res.text();
                let parsed = null;
                try { parsed = text ? JSON.parse(text) : null; } catch {
                    throw new Error(`Auto-clean returned non-JSON (HTTP ${res.status}): ${String(text || '').replace(/\s+/g, ' ').trim().slice(0, 140) || '<empty>'}`);
                }
                if (!res.ok || !parsed?.ok) throw new Error(parsed?.error || `HTTP ${res.status}`);
                return parsed;
            })();
            $saveBadge.text(`Saved (${d.node.pos_x}, ${d.node.pos_y})`);
            return d.node;
        } catch (err) {
            toastr.error(`Save position failed: ${err.message}`);
            return null;
        }
    };

    const renderScene = () => {
        if (!lastData) return;
        const nodesAll = Array.isArray(lastData.nodes) ? lastData.nodes : [];
        const visibleNodes = nodesAll.filter(n => Number(n.pos_z || 0) === Number(curZ));
        const visibleById = new Map(visibleNodes.map(n => [Number(n.fragment_id), n]));
        const showEdges = $ov.find('#nc_sp_show_edges').is(':checked');
        const showChars = $ov.find('#nc_sp_show_chars').is(':checked');
        const snapGrid = $ov.find('#nc_sp_snap_grid').is(':checked');

        const $bc = $ov.find('#nc_sp_breadcrumbs').empty();
        const $rootBtn = $(`<button type="button" class="nc-spatial-bc-btn">Realm Root</button>`);
        $rootBtn.on('click', () => { curParentId = null; curZ = 0; loadSpatialData(); });
        $bc.append($rootBtn);
        for (const b of (lastData.breadcrumbs || [])) {
            $bc.append('<span>&rsaquo;</span>');
            const $bBtn = $(`<button type="button" class="nc-spatial-bc-btn">${escapeHtml(b.title)}</button>`);
            $bBtn.on('click', () => { curParentId = Number(b.fragment_id); curZ = 0; loadSpatialData(); });
            $bc.append($bBtn);
        }
        $ov.find('#nc_sp_up_btn').prop('disabled', !curParentId);
        const unitM = lastData.parent?.unit_meters || 1.0;
        $ov.find('#nc_sp_scale_readout').text(`1 grid unit = ${Number(unitM).toFixed(1)}m`);

        const $flBar = $ov.find('#nc_sp_floors_bar').empty();
        $flBar.append('<span style="font-size:11px;color:var(--nc-text-muted);font-weight:600;">Floor Z:</span>');
        const floors = Array.isArray(lastData.z_levels) && lastData.z_levels.length > 0 ? lastData.z_levels : [0];
        if (!floors.includes(curZ)) floors.push(curZ);
        floors.sort((a, b) => a - b);
        for (const z of floors) {
            const $fb = $(`<button type="button" class="nc-spatial-floor-btn ${Number(z) === Number(curZ) ? 'active' : ''}">Z = ${z}</button>`);
            $fb.on('click', () => { curZ = Number(z); renderScene(); });
            $flBar.append($fb);
        }
        const $newFl = $('<button type="button" class="nc-spatial-floor-btn">+ New Floor</button>');
        $newFl.on('click', () => {
            curZ = Math.max(...floors) + 1;
            renderScene();
        });
        $flBar.append($newFl);

        $edgeSvg.empty();
        if (showEdges) {
            const ns = 'http://www.w3.org/2000/svg';
            for (const ed of (lastData.edges || [])) {
                const fn = visibleById.get(Number(ed.from_fragment_id));
                const tn = visibleById.get(Number(ed.to_fragment_id));
                if (!fn || !tn) continue;
                const x1 = fn.pos_x * PX_PER_UNIT + 2500;
                const y1 = fn.pos_y * PX_PER_UNIT + 2500;
                const x2 = tn.pos_x * PX_PER_UNIT + 2500;
                const y2 = tn.pos_y * PX_PER_UNIT + 2500;
                const line = document.createElementNS(ns, 'line');
                line.setAttribute('x1', String(x1));
                line.setAttribute('y1', String(y1));
                line.setAttribute('x2', String(x2));
                line.setAttribute('y2', String(y2));
                line.setAttribute('stroke', ed.is_locked ? '#f87171' : '#38bdf8');
                line.setAttribute('stroke-width', '2');
                if (ed.is_locked) line.setAttribute('stroke-dasharray', '6 4');
                $edgeSvg[0].appendChild(line);

                const icons = [ed.has_line_of_sight ? 'ðŸ‘' : '', ed.has_acoustic_bleed ? 'ðŸ”Š' : ''].filter(Boolean).join('');
                if (icons) {
                    const txt = document.createElementNS(ns, 'text');
                    txt.setAttribute('x', String((x1 + x2) / 2));
                    txt.setAttribute('y', String((y1 + y2) / 2 - 4));
                    txt.setAttribute('fill', '#e2e8f0');
                    txt.setAttribute('font-size', '11');
                    txt.setAttribute('text-anchor', 'middle');
                    txt.textContent = icons;
                    $edgeSvg[0].appendChild(txt);
                }
            }
        }

        $stage.find('.nc-spatial-node, .nc-spatial-crosshair').remove();
        if (plotPoint) {
            $stage.append($(`<div class="nc-spatial-crosshair" style="left:${plotPoint.x * PX_PER_UNIT}px;top:${plotPoint.y * PX_PER_UNIT}px;"></div>`));
        }

        for (const n of visibleNodes) {
            const nid = Number(n.fragment_id);
            const occHtml = showChars && Array.isArray(n.occupants) && n.occupants.length > 0
                ? `<div class="nc-spatial-node-occ">${n.occupants.map(o => `<span class="nc-spatial-occ-pill">${escapeHtml(o.display_name)}</span>`).join('')}</div>`
                : '';
            const childBadge = Number(n.child_count || 0) > 0
                ? `<span>+${n.child_count} sub</span>`
                : '';
            const imgBadge = n.map_bg_url ? '<span class="nc-sp-img-badge" title="Location visual attached">ðŸ“·</span>' : '';
            const $node = $(`
                <div class="nc-spatial-node ${selectedNodeId === nid ? 'selected' : ''}" data-id="${nid}" data-scale="${escapeHtml(n.map_scale || 'room')}" style="left:${n.pos_x * PX_PER_UNIT}px;top:${n.pos_y * PX_PER_UNIT}px;">
                    <div class="nc-spatial-node-title">${escapeHtml(n.title)} ${imgBadge}</div>
                    <div class="nc-spatial-node-meta">
                        <span>${escapeHtml(n.map_scale || 'room')}</span>
                        <span>(${n.pos_x}, ${n.pos_y}, Z:${n.pos_z})</span>
                        ${childBadge}
                    </div>
                    ${occHtml}
                </div>
            `);

            $node.on('mousedown', (e) => {
                if (e.button !== 0) return;
                e.stopPropagation();
                selectedNodeId = nid;
                plotPoint = null;
                $ov.find('#nc_sp_plot_box').hide();
                $ov.find('#nc_sp_ins_form').css('display', 'flex');
                $ov.find('#nc_sp_ins_title').text(`#${nid} ${n.title}`);
                $ov.find('#nc_sp_ins_x').val(n.pos_x);
                $ov.find('#nc_sp_ins_y').val(n.pos_y);
                $ov.find('#nc_sp_ins_z').val(n.pos_z);
                $ov.find('#nc_sp_ins_scale').val(n.map_scale || 'room');
                $ov.find('#nc_sp_ins_unit').val(n.unit_meters || 1.0);
                $ov.find('#nc_sp_ins_img').val(n.map_bg_url || '');
                if (n.map_bg_url) {
                    $ov.find('#nc_sp_ins_thumb').attr('src', n.map_bg_url);
                    $ov.find('#nc_sp_ins_thumb_wrap').show();
                } else {
                    $ov.find('#nc_sp_ins_thumb_wrap').hide();
                }
                $ov.find('#nc_sp_ins_drill').toggle(Number(n.child_count || 0) > 0);
                $stage.find('.nc-spatial-node').removeClass('selected');
                $node.addClass('selected');

                const startMouseX = e.clientX;
                const startMouseY = e.clientY;
                const startPosX = Number(n.pos_x || 0);
                const startPosY = Number(n.pos_y || 0);
                let moved = false;

                const onMove = (me) => {
                    const dx = (me.clientX - startMouseX) / (PX_PER_UNIT * zoom);
                    const dy = (me.clientY - startMouseY) / (PX_PER_UNIT * zoom);
                    if (Math.abs(dx) > 0.08 || Math.abs(dy) > 0.08) moved = true;
                    let nx = startPosX + dx;
                    let ny = startPosY + dy;
                    if (snapGrid) {
                        nx = Math.round(nx * 2) / 2;
                        ny = Math.round(ny * 2) / 2;
                    } else {
                        nx = Math.round(nx * 100) / 100;
                        ny = Math.round(ny * 100) / 100;
                    }
                    n.pos_x = nx;
                    n.pos_y = ny;
                    $node.css({ left: `${nx * PX_PER_UNIT}px`, top: `${ny * PX_PER_UNIT}px` });
                    $ov.find('#nc_sp_ins_x').val(nx);
                    $ov.find('#nc_sp_ins_y').val(ny);
                };
                const onUp = async () => {
                    $(document).off('mousemove.ncSpDrag mouseup.ncSpDrag');
                    if (moved) {
                        await persistNodePosition(nid, { pos_x: n.pos_x, pos_y: n.pos_y, pos_z: n.pos_z });
                        renderScene();
                    }
                };
                $(document).on('mousemove.ncSpDrag', onMove).on('mouseup.ncSpDrag', onUp);
            });

            $node.on('dblclick', (e) => {
                e.stopPropagation();
                if (Number(n.child_count || 0) > 0) {
                    curParentId = nid;
                    curZ = 0;
                    selectedNodeId = null;
                    loadSpatialData();
                }
            });

            $stage.append($node);
        }
    };

    const loadSpatialData = async () => {
        try {
            const qs = new URLSearchParams();
            if (curRealmId) qs.set('realm_id', String(curRealmId));
            qs.set('parent_id', curParentId ? String(curParentId) : 'root');
            qs.set('pos_z', String(curZ));
            const res = await fetch(`${API_BASE}/spatial/tree?${qs.toString()}`, { headers: context.getRequestHeaders() });
            const d = await (async () => {
                const text = await res.text();
                let parsed = null;
                try { parsed = text ? JSON.parse(text) : null; } catch {
                    throw new Error(`Domain classifier returned non-JSON (HTTP ${res.status}): ${String(text || '').replace(/\s+/g, ' ').trim().slice(0, 140) || '<empty>'}`);
                }
                if (!res.ok || !parsed?.ok) throw new Error(parsed?.error || `HTTP ${res.status}`);
                return parsed;
            })();
            lastData = d;
            loadSavedBackdrop();
            renderScene();
        } catch (err) {
            toastr.error(`Spatial Map load failed: ${err.message}`);
        }
    };

    $viewport.on('mousedown', (e) => {
        if (e.button !== 0 || $(e.target).closest('.nc-spatial-node').length) return;
        const startX = e.clientX;
        const startY = e.clientY;
        const origPanX = panX;
        const origPanY = panY;
        let dragged = false;
        const onPanMove = (me) => {
            if (Math.abs(me.clientX - startX) > 4 || Math.abs(me.clientY - startY) > 4) dragged = true;
            panX = origPanX + (me.clientX - startX);
            panY = origPanY + (me.clientY - startY);
            applyTransform();
        };
        const onPanUp = (ue) => {
            $(document).off('mousemove.ncSpPan mouseup.ncSpPan');
            if (!dragged) {
                const rect = $viewport[0].getBoundingClientRect();
                let gx = (ue.clientX - rect.left - panX) / (PX_PER_UNIT * zoom);
                let gy = (ue.clientY - rect.top - panY) / (PX_PER_UNIT * zoom);
                if ($ov.find('#nc_sp_snap_grid').is(':checked')) {
                    gx = Math.round(gx * 2) / 2;
                    gy = Math.round(gy * 2) / 2;
                } else {
                    gx = Math.round(gx * 100) / 100;
                    gy = Math.round(gy * 100) / 100;
                }
                plotPoint = { x: gx, y: gy, z: curZ };
                $ov.find('#nc_sp_plot_coords').text(`(${gx}, ${gy}, Z:${curZ})`);
                $ov.find('#nc_sp_plot_box').css('display', 'flex');
                renderScene();
            }
        };
        $(document).on('mousemove.ncSpPan', onPanMove).on('mouseup.ncSpPan', onPanUp);
    });

    $viewport.on('wheel', (e) => {
        e.preventDefault();
        const delta = e.originalEvent.deltaY < 0 ? 1.1 : 0.9;
        zoom = Math.min(2.5, Math.max(0.25, zoom * delta));
        applyTransform();
    });

    $ov.find('#nc_sp_zoom_in').on('click', () => { zoom = Math.min(2.5, zoom * 1.2); applyTransform(); });
    $ov.find('#nc_sp_zoom_out').on('click', () => { zoom = Math.max(0.35, zoom / 1.2); applyTransform(); });
    $ov.find('#nc_sp_zoom_reset').on('click', () => { zoom = 1; panX = 360; panY = 240; applyTransform(); });
    const bgStorageKey = () => `nc_spatial_bg_${curRealmId || 'all'}_${curParentId || 'root'}`;
    const applyBackdrop = () => {
        const enabled = $ov.find('#nc_sp_bg_toggle').is(':checked');
        const url = String($ov.find('#nc_sp_bg_url').val() || '').trim();
        const op = Number($ov.find('#nc_sp_bg_opacity').val() || 0.45);
        const sc = Number($ov.find('#nc_sp_bg_scale').val() || 1);
        const $img = $ov.find('#nc_sp_backdrop_img');
        if (enabled && url) {
            $img.attr('src', url).css({ opacity: op, transform: `translate(-50%, -50%) scale(${sc})` }).show();
        } else {
            $img.hide();
        }
    };
    const loadSavedBackdrop = () => {
        let localSaved = null;
        try { localSaved = JSON.parse(localStorage.getItem(bgStorageKey()) || 'null'); } catch {}
        const srvBd = lastData?.backdrop;
        if (srvBd && srvBd.map_bg_url !== undefined) {
            $ov.find('#nc_sp_bg_url').val(srvBd.map_bg_url || '');
            $ov.find('#nc_sp_bg_opacity').val(srvBd.opacity ?? 0.45);
            $ov.find('#nc_sp_bg_scale').val(localSaved?.scale ?? 1);
            $ov.find('#nc_sp_bg_toggle').prop('checked', true);
        } else {
            $ov.find('#nc_sp_bg_url').val(localSaved?.url || '');
            $ov.find('#nc_sp_bg_opacity').val(localSaved?.opacity ?? 0.45);
            $ov.find('#nc_sp_bg_scale').val(localSaved?.scale ?? 1);
            $ov.find('#nc_sp_bg_toggle').prop('checked', localSaved?.enabled !== false);
        }
        applyBackdrop();
    };
    const saveBackdropToDb = async () => {
        const url = String($ov.find('#nc_sp_bg_url').val() || '').trim();
        const op = Number($ov.find('#nc_sp_bg_opacity').val() || 0.45);
        try {
            const res = await fetch(`${API_BASE}/spatial/backdrop`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ realm_id: curRealmId || 0, parent_id: curParentId || 0, pos_z: curZ, map_bg_url: url, opacity: op }),
            });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            if (lastData) lastData.backdrop = d.backdrop;
            applyBackdrop();
            toastr.success(url ? 'Saved floor backdrop.' : 'Cleared floor backdrop.');
        } catch (err) {
            toastr.error(`Save backdrop failed: ${err.message}`);
        }
    };
    $ov.find('#nc_sp_bg_save').on('click', saveBackdropToDb);
    $ov.find('#nc_sp_bg_gallery').on('click', () => {
        openSpatialGalleryPicker(async (url) => {
            $ov.find('#nc_sp_bg_url').val(url);
            $ov.find('#nc_sp_bg_toggle').prop('checked', true);
            await saveBackdropToDb();
        });
    });
    $ov.find('#nc_sp_ins_img_gallery').on('click', () => {
        if (!selectedNodeId) return;
        openSpatialGalleryPicker(async (url) => {
            $ov.find('#nc_sp_ins_img').val(url);
            $ov.find('#nc_sp_ins_thumb').attr('src', url);
            $ov.find('#nc_sp_ins_thumb_wrap').show();
            const updated = await persistNodePosition(selectedNodeId, {
                pos_x: Number($ov.find('#nc_sp_ins_x').val()) || 0,
                pos_y: Number($ov.find('#nc_sp_ins_y').val()) || 0,
                pos_z: Number($ov.find('#nc_sp_ins_z').val()) || 0,
                map_bg_url: url,
            });
            if (updated) await loadSpatialData();
        });
    });
    $ov.find('#nc_sp_bg_url').on('keydown', (e) => { if (e.key === 'Enter') saveBackdropToDb(); });
    $ov.find('#nc_sp_ins_thumb').on('click', () => {
        const src = $ov.find('#nc_sp_ins_thumb').attr('src');
        if (!src) return;
        const $lb = $(`<div class="nexcore-native-modal-overlay" style="z-index:999999;cursor:zoom-out;"><img src="${escapeHtml(src)}" style="max-width:90vw;max-height:88vh;border-radius:8px;box-shadow:0 12px 40px rgba(0,0,0,0.7);" /></div>`);
        $lb.on('click', () => $lb.remove());
        appendTopLayerOverlay($lb);
    });
    $ov.find('#nc_sp_bg_url, #nc_sp_bg_opacity, #nc_sp_bg_scale, #nc_sp_bg_toggle').on('input change', () => {
        try {
            localStorage.setItem(bgStorageKey(), JSON.stringify({
                url: String($ov.find('#nc_sp_bg_url').val() || '').trim(),
                opacity: Number($ov.find('#nc_sp_bg_opacity').val() || 0.45),
                scale: Number($ov.find('#nc_sp_bg_scale').val() || 1),
                enabled: $ov.find('#nc_sp_bg_toggle').is(':checked'),
            }));
        } catch { /* ignore */ }
        applyBackdrop();
    });
    $ov.find('#nc_sp_auto_arrange').on('click', async () => {
        try {
            const res = await fetch(`${API_BASE}/spatial/auto-arrange`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ realm_id: curRealmId, parent_id: curParentId, pos_z: curZ, spacing_x: 10, spacing_y: 7 }),
            });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            toastr.success(`Auto-arranged ${d.arranged} location(s) on Floor Z = ${curZ}.`);
            await loadSpatialData();
        } catch (err) {
            toastr.error(`Auto-arrange failed: ${err.message}`);
        }
    });
    $ov.find('#nc_sp_up_btn').on('click', () => {
        curParentId = lastData?.parent?.parent_id ? Number(lastData.parent.parent_id) : null;
        curZ = 0;
        selectedNodeId = null;
        loadSpatialData();
    });
    $ov.find('#nc_sp_show_edges, #nc_sp_show_chars').on('change', renderScene);

    $ov.find('#nc_sp_ins_save').on('click', async () => {
        if (!selectedNodeId) return;
        const updated = await persistNodePosition(selectedNodeId, {
            pos_x: Number($ov.find('#nc_sp_ins_x').val()) || 0,
            pos_y: Number($ov.find('#nc_sp_ins_y').val()) || 0,
            pos_z: Number($ov.find('#nc_sp_ins_z').val()) || 0,
            map_scale: $ov.find('#nc_sp_ins_scale').val(),
            unit_meters: Number($ov.find('#nc_sp_ins_unit').val()) || 1.0,
            map_bg_url: String($ov.find('#nc_sp_ins_img').val() || '').trim(),
        });
        if (updated) await loadSpatialData();
    });
    $ov.find('#nc_sp_ins_drill').on('click', () => {
        if (!selectedNodeId) return;
        curParentId = selectedNodeId;
        curZ = 0;
        selectedNodeId = null;
        loadSpatialData();
    });
    $ov.find('#nc_sp_ins_kb').on('click', () => {
        if (!selectedNodeId) return;
        openFragmentEditorModal({ fragmentId: selectedNodeId, onDone: loadSpatialData });
    });

    $ov.find('#nc_sp_plot_btn').on('click', async () => {
        if (!plotPoint) return;
        const title = String($ov.find('#nc_sp_plot_title').val() || '').trim();
        if (!title) return toastr.warning('Enter a location title first.');
        const scale = $ov.find('#nc_sp_plot_scale').val() || 'room';
        const $btn = $ov.find('#nc_sp_plot_btn').prop('disabled', true);
        try {
            const res = await fetch(`${API_BASE}/fragments`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    title,
                    content: `Spatial location node: ${title}`,
                    realm_id: curRealmId,
                    parent_id: curParentId,
                    fragment_type: 'location',
                    map_scale: scale,
                    pos_x: plotPoint.x,
                    pos_y: plotPoint.y,
                    pos_z: plotPoint.z,
                    show_on_map: 1,
                }),
            });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            $ov.find('#nc_sp_plot_title').val('');
            plotPoint = null;
            $ov.find('#nc_sp_plot_box').hide();
            toastr.success(`Plotted "${title}" on 2D map.`);
            await loadSpatialData();
        } catch (err) {
            toastr.error(`Plot failed: ${err.message}`);
        } finally {
            $btn.prop('disabled', false);
        }
    });

    (async () => {
        const rData = await fetchRealms().catch(() => ({ realms: [] }));
        $realmSel.empty();
        for (const r of (rData?.realms || [])) {
            if (r.realm_slug === 'ALL') continue;
            $realmSel.append(`<option value="${r.realm_id}">${escapeHtml(r.realm_name)}</option>`);
        }
        if (!curRealmId) {
            const activeSlug = getActiveRealm();
            const matched = (rData?.realms || []).find(r => r.realm_slug === activeSlug) || (rData?.realms || []).find(r => r.realm_slug !== 'ALL');
            if (matched) curRealmId = Number(matched.realm_id);
        }
        if (curRealmId) $realmSel.val(String(curRealmId));
        $realmSel.on('change', () => {
            curRealmId = Number($realmSel.val()) || null;
            curParentId = null;
            curZ = 0;
            selectedNodeId = null;
            loadSpatialData();
        });
        await loadSpatialData();
    })();
}

async function openConciergeModal() {
    const context = SillyTavern.getContext();
    $('#nc_concierge_overlay').remove();
    const $ov = $(`
        <div id="nc_concierge_overlay" class="nexcore-native-modal-overlay" role="dialog" aria-modal="true">
            <div class="nexcore-native-modal" style="width:min(82vw, 860px);max-width:92vw;max-height:84vh;display:flex;flex-direction:column;">
                <div class="nexcore-native-modal-head">
                    <div class="nexcore-native-modal-title" style="font-size:16px;">NexCore AI Concierge (Holly) &amp; Live Diagnostics</div>
                    <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-con-close" style="font-size:14px;min-height:34px;padding:6px 12px;">Close</button>
                </div>
                <div class="nexcore-native-modal-body" style="display:flex;flex-direction:column;gap:12px;font-size:14px;min-height:0;flex:1 1 auto;">
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:10px 12px;border:1px solid var(--nc-border);border-radius:8px;background:var(--nc-bg-surface);">
                        <div>
                            <div style="font-weight:700;font-size:15px;">Holly (NexCore Concierge)</div>
                            <div style="font-size:13px;color:var(--nc-text-muted);">Isolated <code>NexCore Guide</code> system realm + live database telemetry &amp; diagnostics.</div>
                            <div style="font-size:11.5px;color:var(--nc-text-muted);margin-top:4px;line-height:1.35;"><strong>AI Concierge (Holly) Disclaimer:</strong> Holly is an in-app assistant persona powered by the external or local LLM you configure. Her responses—including troubleshooting steps, SQL queries, and diagnostic interpretations—are AI-generated and may be inaccurate or incomplete. Always verify suggested changes and maintain backups before running destructive database or file operations (such as <code>DELETE</code>, <code>DROP</code>, or <code>Rewind DB</code>). Holly is strictly a NexCore helper persona and does not provide professional IT, legal, medical, or financial advice. NexCore and its authors are not liable for actions taken based on AI-generated outputs.</div>
                        </div>
                        <div style="display:flex;gap:8px;flex-wrap:wrap;">
                            <button type="button" id="nc_con_ask_guide_btn" class="menu_button nexcore-action-btn nexcore-action-btn--primary" style="font-size:14px;min-height:34px;padding:6px 12px;">Ask NexCore Guide</button>
                            <button type="button" id="nc_con_install_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" style="font-size:14px;min-height:34px;padding:6px 12px;">Install / Refresh Card</button>
                        </div>
                    </div>
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                        <input id="nc_con_char_input" class="text_pole" type="text" placeholder="Character name or Guide keyword..." style="flex:1 1 220px;font-size:14px;min-height:34px;padding:6px 10px;" />
                        <button type="button" id="nc_con_diag_system" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" style="font-size:14px;min-height:34px;padding:6px 12px;">System Telemetry</button>
                        <button type="button" id="nc_con_diag_wardrobe" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" style="font-size:14px;min-height:34px;padding:6px 12px;">Diagnose Wardrobe</button>
                        <button type="button" id="nc_con_diag_spatial" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" style="font-size:14px;min-height:34px;padding:6px 12px;">Diagnose Spatial</button>
                        <button type="button" id="nc_con_diag_realm" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" style="font-size:14px;min-height:34px;padding:6px 12px;">Diagnose Realms</button>
                        <button type="button" id="nc_con_guide_search" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" style="font-size:14px;min-height:34px;padding:6px 12px;">Search Guide WL</button>
                    </div>
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;border:1px solid var(--nc-border);border-radius:8px;background:var(--nc-bg-surface);">
                        <span style="font-weight:600;font-size:13.5px;">Guided Walkthrough:</span>
                        <select id="nc_con_tutorial_sel" class="text_pole" style="flex:1 1 240px;font-size:14px;min-height:34px;">
                            <option value="setup">1. Setup, Realms &amp; Getting Started</option>
                            <option value="architecture">2. Core Architecture, 3-Tier Memory &amp; Firewall</option>
                            <option value="wardrobe">3. Wardrobe, 8-Slot Boutique &amp; Attire Diagnostics</option>
                            <option value="spatial">4. Spatial (X, Y, Z) Hierarchy &amp; 2D Floorplan Map</option>
                            <option value="props">5. Persistent Props, Seeder, Edges &amp; Triggers</option>
                            <option value="sprites">6. Sprites, Core 8 &amp; Outfit Linking</option>
                            <option value="diagnostics">7. Live Database Diagnostics &amp; Troubleshooting</option>
                            <option value="scene_hygiene">8. Scene Control, Relationships &amp; World Ledger Hygiene</option>
                        </select>
                        <button type="button" id="nc_con_tutorial_btn" class="menu_button nexcore-action-btn nexcore-action-btn--primary" style="font-size:14px;min-height:34px;padding:6px 12px;">Start Walkthrough</button>
                    </div>
                    <pre id="nc_con_output" class="lodge-lore-output" style="min-height:240px;flex:1 1 auto;max-height:48vh;overflow:auto;margin:0;padding:12px 14px;font-size:13.5px;line-height:1.45;white-space:pre-wrap;border:1px solid var(--nc-border);border-radius:8px;background:rgba(0,0,0,0.35);">Click a diagnostic check above to inspect live database state...</pre>
                </div>
            </div>
        </div>
    `);
    appendTopLayerOverlay($ov);
    const closeCon = () => { $(document).off('keydown.ncConcierge'); $ov.remove(); };
    $ov.find('.nc-con-close').on('click', closeCon);
    $ov.on('click', (e) => { if (e.target === $ov[0]) closeCon(); });
    $(document).on('keydown.ncConcierge', (e) => { if (e.key === 'Escape') closeCon(); });

    const runDiag = async (action) => {
        const $out = $ov.find('#nc_con_output').text('Running live database diagnostic...');
        const activeSlug = getActiveRealm();
        const realmParam = activeSlug === 'auto' || activeSlug === 'all' ? '' : activeSlug;
        try {
            const res = await fetch(`${API_BASE}/director-query`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action,
                    name: $ov.find('#nc_con_char_input').val().trim(),
                    realm: realmParam,
                }),
            });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            $out.text(d.formattedText || 'No diagnostic output.');
        } catch (err) {
            $out.text(`Diagnostic error: ${err.message}`);
        }
    };

    $ov.find('#nc_con_diag_system').on('click', () => runDiag('diagnose_system'));
    $ov.find('#nc_con_diag_wardrobe').on('click', () => runDiag('diagnose_wardrobe'));
    $ov.find('#nc_con_diag_spatial').on('click', () => runDiag('diagnose_spatial'));
    $ov.find('#nc_con_diag_realm').on('click', () => runDiag('diagnose_realm'));
    const loadWalkthrough = async () => {
        const topic = String($ov.find('#nc_con_tutorial_sel').val() || 'setup');
        const $out = $ov.find('#nc_con_output').text('Loading Holly-bound walkthrough...');
        try {
            const res = await fetch(`${API_BASE}/concierge/tutorials?topic=${encodeURIComponent(topic)}`, {
                headers: context.getRequestHeaders(),
            });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            const lessons = Array.isArray(d.lessons) ? d.lessons : [];
            const lesson = lessons.find(l => l.topic === topic) || lessons[0] || null;
            if (!lesson) {
                $out.text(`No tutorial lesson found for topic "${topic}".`);
                return;
            }
            const divider = '-'.repeat(56);
            $out.text(`${lesson.title}\n${divider}\n\n${lesson.steps.join('\n\n' + divider + '\n\n')}`);
        } catch (err) {
            $out.text(`Walkthrough error: ${err.message}`);
        }
    };
    $ov.find('#nc_con_tutorial_btn').on('click', loadWalkthrough);
    $ov.find('#nc_con_tutorial_sel').on('change', loadWalkthrough);
    $ov.find('#nc_con_guide_search').on('click', async () => {
        const $out = $ov.find('#nc_con_output').text('Searching NexCore Guide...');
        const q = $ov.find('#nc_con_char_input').val().trim() || 'NexCore';
        try {
            const res = await fetch(`${API_BASE}/director-query`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'lore', realm: 'nexcore_guide', query: q }),
            });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            $out.text(d.formattedText || 'No matching NexCore Guide entries.');
        } catch (err) {
            $out.text(`Guide search error: ${err.message}`);
        }
    });
    $ov.find('#nc_con_ask_guide_btn').on('click', async () => {
        const $btn = $ov.find('#nc_con_ask_guide_btn').prop('disabled', true);
        try {
            const res = await fetch(`${API_BASE}/concierge/install-card`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
            });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            if (typeof context.getCharacters === 'function') await context.getCharacters();
            const chars = Array.isArray(context.characters) ? context.characters : [];
            const idx = chars.findIndex(c => String(c?.avatar || '') === d.filename || String(c?.name || '').includes('Holly (NexCore Concierge)'));
            if (idx >= 0 && typeof context.selectCharacterById === 'function') {
                closeCon();
                await context.selectCharacterById(idx);
                toastr.success('Opened Holly (NexCore Concierge).');
            } else {
                await runDiag('diagnose_system');
                toastr.info(`Holly (NexCore Concierge) is ready in your character list (${d.filename}).`);
            }
        } catch (err) {
            toastr.error(`Ask NexCore Guide failed: ${err.message}`);
        } finally {
            $btn.prop('disabled', false);
        }
    });
    $ov.find('#nc_con_install_btn').on('click', async () => {
        const $btn = $ov.find('#nc_con_install_btn').prop('disabled', true);
        try {
            const res = await fetch(`${API_BASE}/concierge/install-card`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
            });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            if (typeof context.getCharacters === 'function') {
                await context.getCharacters();
            }
            toastr.success(`Installed "${d.filename}". Select Holly (NexCore Concierge) in your character list to chat!`);
        } catch (err) {
            toastr.error(`Concierge card install failed: ${err.message}`);
        } finally {
            $btn.prop('disabled', false);
        }
    });
}

function getStageRailMinLeft(fallback = 8) {
    const rail = document.getElementById('nc_v1_tool_rail');
    if (!rail) return fallback;
    if (rail.classList.contains('is-pinned')) {
        const listEl = rail.querySelector('.nc-v1-rail-list');
        const r = listEl ? listEl.getBoundingClientRect() : rail.getBoundingClientRect();
        return Math.max(fallback, Math.round((r.right || 76) + 12));
    }
    return Math.max(fallback, 16);
}

function computeLeftGutterRect({ maxWidth = 360, minSaneWidth = 200 } = {}) {
    const left = getStageRailMinLeft(16);
    const sheld = document.getElementById('sheld');
    let width = Math.min(maxWidth, Math.max(minSaneWidth, (window.innerWidth || 1280) - left - 16));
    if (sheld && sheld.offsetParent !== null) {
        const sRect = sheld.getBoundingClientRect();
        if (sRect.left > left + 120) {
            const rightEdge = Math.round(sRect.left - 12);
            width = Math.max(minSaneWidth, Math.min(maxWidth, rightEdge - left));
        }
    }
    return { left, width };
}

async function openSpatialMiniWidget({ realmId = null, parentId = null, posZ = 0 } = {}) {
    const context = SillyTavern.getContext();
    $('#nc_spatial_mini_widget').remove();
    $(document).off('mousemove.ncMiniDrag mouseup.ncMiniDrag mousemove.ncMiniPan mouseup.ncMiniPan');

    const RECT_KEY = 'nc_spatial_mini_rect';
    let savedRect = null;
    try { savedRect = JSON.parse(localStorage.getItem(RECT_KEY) || 'null'); } catch { savedRect = null; }
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const gutter = computeLeftGutterRect({ maxWidth: 360, minSaneWidth: 200 });
    let defaultTop = 54;
    for (const widId of ['lodge-stage-biometrics-hud', 'nc_phase8_scene_bar']) {
        const el = document.getElementById(widId);
        if (el && el.offsetParent !== null && el.style.display !== 'none') {
            const er = el.getBoundingClientRect();
            if (er.bottom > 0 && er.left < gutter.left + gutter.width) {
                defaultTop = Math.max(defaultTop, Math.round(er.bottom + 12));
            }
        }
    }
    const defaultH = Math.min(320, Math.max(190, vh - defaultTop - 16));
    const hasValidSaved = Boolean(savedRect && typeof savedRect.left === 'number' && typeof savedRect.top === 'number');
    let initW = hasValidSaved ? Math.min(vw - 24, Math.max(200, Number(savedRect.width) || gutter.width)) : gutter.width;
    let initH = hasValidSaved ? Math.min(vh - 24, Math.max(180, Number(savedRect.height) || defaultH)) : defaultH;
    let initL = hasValidSaved ? Math.min(Math.max(gutter.left, Number(savedRect.left)), Math.max(8, vw - initW - 8)) : gutter.left;
    let initT = hasValidSaved ? Math.min(Math.max(8, Number(savedRect.top)), Math.max(8, vh - initH - 8)) : defaultTop;
    if (initL < gutter.left + gutter.width) {
        initT = Math.max(defaultTop, initT);
        if (initL + initW > gutter.left + gutter.width) {
            initW = Math.max(200, gutter.left + gutter.width - initL);
        }
        initH = Math.min(initH, Math.max(180, vh - initT - 16));
    }

    const $w = $(`
        <div id="nc_spatial_mini_widget" class="nc-spatial-mini-widget" style="left:${initL}px;top:${initT}px;width:${initW}px;height:${initH}px;">
            <div class="nc-spatial-mini-head" id="nc_spm_drag_head">
                <select id="nc_spm_realm_sel" class="text_pole" title="Select Realm"></select>
                <button type="button" id="nc_spm_up_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" disabled>Up Level</button>
                <button type="button" id="nc_spm_root_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" disabled>Realm Root</button>
                <label class="nc-spatial-autofollow-pill" title="Auto-follow active scene location on chat updates"><input type="checkbox" id="nc_spm_autofollow" /> Auto-Follow</label>
                <button type="button" id="nc_spm_close_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-spatial-mini-close" title="Close Floating Map">&times;</button>
            </div>
            <div class="nc-spatial-mini-subbar">
                <span id="nc_spm_loc_label" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">Realm Root</span>
                <div class="nc-spatial-floors" id="nc_spm_floors_bar" style="flex-shrink:0;"></div>
            </div>
            <div class="nc-spatial-viewport" id="nc_spm_viewport">
                <div class="nc-spatial-stage" id="nc_spm_stage">
                    <img id="nc_spm_backdrop_img" alt="" style="display:none;position:absolute;left:0;top:0;width:820px;height:540px;object-fit:contain;pointer-events:none;z-index:0;opacity:0.45;" />
                    <svg class="nc-spatial-edge-svg" id="nc_spm_edge_svg"></svg>
                </div>
            </div>
        </div>
    `);

    $('body').append($w);

    const saveRect = () => {
        const el = $w[0];
        if (!el) return;
        const r = el.getBoundingClientRect();
        if (r.width < 280 || r.height < 200) return;
        try {
            localStorage.setItem(RECT_KEY, JSON.stringify({
                left: Math.round(r.left),
                top: Math.round(r.top),
                width: Math.round(r.width),
                height: Math.round(r.height),
            }));
        } catch { /* ignore */ }
    };



    let resizeObs = null;
    let resizeSaveTimer = null;
    let sceneSyncTimer = null;
    const closeMini = () => {
        clearTimeout(resizeSaveTimer);
        clearTimeout(sceneSyncTimer);
        if (resizeObs) resizeObs.disconnect();
        $(document).off('mousemove.ncMiniDrag mouseup.ncMiniDrag mousemove.ncMiniPan mouseup.ncMiniPan nc:scene-location-check.ncMini');
        $w.remove();
    };
    $w.find('#nc_spm_close_btn').on('click', closeMini);

    $w.find('#nc_spm_drag_head').on('mousedown', (e) => {
        if ($(e.target).closest('select, button, input').length) return;
        e.preventDefault();
        const startX = e.clientX;
        const startY = e.clientY;
        const rect = $w[0].getBoundingClientRect();
        const origL = rect.left;
        const origT = rect.top;
        const onMove = (me) => {
            const maxL = Math.max(0, (window.innerWidth || 1280) - 80);
            const maxT = Math.max(0, (window.innerHeight || 720) - 40);
            const nl = Math.min(maxL, Math.max(0, origL + (me.clientX - startX)));
            const nt = Math.min(maxT, Math.max(0, origT + (me.clientY - startY)));
            $w.css({ left: `${nl}px`, top: `${nt}px` });
        };
        const onUp = () => {
            $(document).off('mousemove.ncMiniDrag mouseup.ncMiniDrag');
            saveRect();
        };
        $(document).on('mousemove.ncMiniDrag', onMove).on('mouseup.ncMiniDrag', onUp);
    });

    const PX_PER_UNIT = 40;
    let curRealmId = realmId ? Number(realmId) : null;
    let curParentId = parentId ? Number(parentId) : null;
    let curZ = Number(posZ || 0);
    let zoom = 0.75;
    let panX = Math.round(initW / 2);
    let panY = Math.round((initH - 64) / 2);
    let lastData = null;
    const AUTOFOLLOW_KEY = 'nc_spatial_autofollow';
    let autoFollow = localStorage.getItem(AUTOFOLLOW_KEY) === '1';
    let activeSceneNodeId = null;
    let lastAutoFollowedKey = null;
    $w.find('#nc_spm_autofollow').prop('checked', autoFollow);

    const $viewport = $w.find('#nc_spm_viewport');
    const $stage = $w.find('#nc_spm_stage');
    const $edgeSvg = $w.find('#nc_spm_edge_svg');
    const $realmSel = $w.find('#nc_spm_realm_sel');

    const applyTransform = () => {
        $stage.css('transform', `translate(${panX}px, ${panY}px) scale(${zoom})`);
        $viewport.css('background-position', `${panX}px ${panY}px`);
        $viewport.css('background-size', `${PX_PER_UNIT * zoom}px ${PX_PER_UNIT * zoom}px`);
    };
    applyTransform();

    const applyMiniBackdrop = () => {
        let localSaved = null;
        try { localSaved = JSON.parse(localStorage.getItem(`nc_spatial_bg_${curRealmId || 'all'}_${curParentId || 'root'}`) || 'null'); } catch { localSaved = null; }
        const srvBd = lastData?.backdrop;
        const enabled = srvBd && srvBd.map_bg_url !== undefined ? true : (localSaved?.enabled !== false);
        const url = String((srvBd && srvBd.map_bg_url !== undefined ? srvBd.map_bg_url : localSaved?.url) || '').trim();
        const op = Number((srvBd && srvBd.map_bg_url !== undefined ? srvBd.opacity : localSaved?.opacity) ?? 0.45);
        const sc = Number(localSaved?.scale ?? 1);
        const $img = $w.find('#nc_spm_backdrop_img');
        if (enabled && url) {
            $img.attr('src', url).css({ opacity: op, transform: `translate(-50%, -50%) scale(${sc})` }).show();
        } else {
            $img.hide();
        }
    };

    let didInitialFit = false;
    const fitMiniToViewport = () => {
        const vpEl = $w.find('#nc_spm_viewport')[0];
        if (!vpEl) return;
        const r = vpEl.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return;
        const nodesAll = Array.isArray(lastData?.nodes) ? lastData.nodes : [];
        const visibleNodes = nodesAll.filter(n => Number(n.pos_z || 0) === Number(curZ));
        if (visibleNodes.length === 0) {
            zoom = Math.max(0.22, Math.min(0.85, Math.min(r.width / 800, r.height / 550)));
            panX = Math.round(r.width / 2);
            panY = Math.round(r.height / 2);
            applyTransform();
            return;
        }
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const n of visibleNodes) {
            const x = Number(n.pos_x || 0) * PX_PER_UNIT;
            const y = Number(n.pos_y || 0) * PX_PER_UNIT;
            if (x < minX) minX = x;
            if (x + 150 > maxX) maxX = x + 150;
            if (y < minY) minY = y;
            if (y + 70 > maxY) maxY = y + 70;
        }
        const spanW = Math.max(260, maxX - minX + 60);
        const spanH = Math.max(180, maxY - minY + 60);
        zoom = Math.max(0.2, Math.min(1.0, Math.min((r.width - 20) / spanW, (r.height - 20) / spanH)));
        const midX = (minX + maxX) / 2;
        const midY = (minY + maxY) / 2;
        panX = Math.round(r.width / 2 - midX * zoom);
        panY = Math.round(r.height / 2 - midY * zoom);
        applyTransform();
    };

    let prevVpW = 0;
    let prevVpH = 0;
    const refitMiniViewport = () => {
        const vpEl = $w.find('#nc_spm_viewport')[0];
        if (!vpEl) return;
        const r = vpEl.getBoundingClientRect();
        const newW = r.width;
        const newH = r.height;
        if (newW <= 0 || newH <= 0) return;
        if (lastData) {
            fitMiniToViewport();
            didInitialFit = true;
        }
        prevVpW = newW;
        prevVpH = newH;
    };
    if (typeof ResizeObserver !== 'undefined') {
        resizeObs = new ResizeObserver(() => {
            refitMiniViewport();
            clearTimeout(resizeSaveTimer);
            resizeSaveTimer = setTimeout(saveRect, 150);
        });
        resizeObs.observe($w[0]);
    }

    const renderMiniScene = () => {
        if (!lastData) return;
        const nodesAll = Array.isArray(lastData.nodes) ? lastData.nodes : [];
        const visibleNodes = nodesAll.filter(n => Number(n.pos_z || 0) === Number(curZ));
        const visibleById = new Map(visibleNodes.map(n => [Number(n.fragment_id), n]));

        const crumbs = Array.isArray(lastData.breadcrumbs) ? lastData.breadcrumbs : [];
        $w.find('#nc_spm_loc_label').text(crumbs.length > 0 ? crumbs.map(b => b.title).join(' â€º ') : 'Realm Root');
        $w.find('#nc_spm_up_btn').prop('disabled', !curParentId);
        $w.find('#nc_spm_root_btn').prop('disabled', !curParentId);

        const $flBar = $w.find('#nc_spm_floors_bar').empty();
        const floors = Array.isArray(lastData.z_levels) && lastData.z_levels.length > 0 ? [...lastData.z_levels] : [0];
        if (!floors.includes(curZ)) floors.push(curZ);
        floors.sort((a, b) => a - b);
        if (floors.length > 1 || curZ !== 0) {
            for (const z of floors) {
                const $fb = $(`<button type="button" class="nc-spatial-floor-btn ${Number(z) === Number(curZ) ? 'active' : ''}">Z=${z}</button>`);
                $fb.on('click', () => { curZ = Number(z); renderMiniScene(); });
                $flBar.append($fb);
            }
        }

        $edgeSvg.empty();
        const ns = 'http://www.w3.org/2000/svg';
        for (const ed of (lastData.edges || [])) {
            const fn = visibleById.get(Number(ed.from_fragment_id));
            const tn = visibleById.get(Number(ed.to_fragment_id));
            if (!fn || !tn) continue;
            const line = document.createElementNS(ns, 'line');
            line.setAttribute('x1', String(fn.pos_x * PX_PER_UNIT + 2500));
            line.setAttribute('y1', String(fn.pos_y * PX_PER_UNIT + 2500));
            line.setAttribute('x2', String(tn.pos_x * PX_PER_UNIT + 2500));
            line.setAttribute('y2', String(tn.pos_y * PX_PER_UNIT + 2500));
            line.setAttribute('stroke', ed.is_locked ? '#f87171' : '#38bdf8');
            line.setAttribute('stroke-width', '2');
            if (ed.is_locked) line.setAttribute('stroke-dasharray', '6 4');
            $edgeSvg[0].appendChild(line);
        }

        $stage.find('.nc-spatial-node').remove();
        for (const n of visibleNodes) {
            const nid = Number(n.fragment_id);
            const occHtml = Array.isArray(n.occupants) && n.occupants.length > 0
                ? `<div class="nc-spatial-node-occ">${n.occupants.map(o => `<span class="nc-spatial-occ-pill">${escapeHtml(o.display_name)}</span>`).join('')}</div>`
                : '';
            const childBadge = Number(n.child_count || 0) > 0 ? `<span>+${n.child_count} sub</span>` : '';
            const isSceneActive = activeSceneNodeId !== null && Number(activeSceneNodeId) === nid;
            const sceneBadge = isSceneActive ? '<span class="nc-spatial-scene-badge">LIVE</span>' : '';
            const $node = $(`
                <div ${isSceneActive ? 'id="nc_sp_active_scene_node"' : ''} class="nc-spatial-node ${isSceneActive ? 'nc-spatial-node--active-scene' : ''}" data-id="${nid}" data-scale="${escapeHtml(n.map_scale || 'room')}" style="left:${n.pos_x * PX_PER_UNIT}px;top:${n.pos_y * PX_PER_UNIT}px;cursor:pointer;">
                    <div class="nc-spatial-node-title">${escapeHtml(n.title)}${sceneBadge}</div>
                    <div class="nc-spatial-node-meta">
                        <span>${escapeHtml(n.map_scale || 'room')}</span>
                        ${childBadge}
                    </div>
                    ${occHtml}
                </div>
            `);
            $node.on('dblclick', (e) => {
                e.stopPropagation();
                if (Number(n.child_count || 0) > 0) {
                    curParentId = nid;
                    curZ = 0;
                    loadMiniData();
                }
            });
            $stage.append($node);
        }
    };

    const loadMiniData = async () => {
        try {
            const qs = new URLSearchParams();
            if (curRealmId) qs.set('realm_id', String(curRealmId));
            qs.set('parent_id', curParentId ? String(curParentId) : 'root');
            qs.set('pos_z', String(curZ));
            const res = await fetch(`${API_BASE}/spatial/tree?${qs.toString()}`, { headers: context.getRequestHeaders() });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            lastData = d;
            applyMiniBackdrop();
            renderMiniScene();
            if (!didInitialFit) {
                fitMiniToViewport();
                didInitialFit = true;
            }
        } catch (err) {
            toastr.error(`Floating Map load failed: ${err.message}`);
        }
    };

    $viewport.on('mousedown', (e) => {
        if (e.button !== 0 || $(e.target).closest('.nc-spatial-node').length) return;
        const startX = e.clientX;
        const startY = e.clientY;
        const origPanX = panX;
        const origPanY = panY;
        const onPanMove = (me) => {
            panX = origPanX + (me.clientX - startX);
            panY = origPanY + (me.clientY - startY);
            applyTransform();
        };
        const onPanUp = () => {
            $(document).off('mousemove.ncMiniPan mouseup.ncMiniPan');
        };
        $(document).on('mousemove.ncMiniPan', onPanMove).on('mouseup.ncMiniPan', onPanUp);
    });

    $viewport.on('wheel', (e) => {
        e.preventDefault();
        const delta = e.originalEvent.deltaY < 0 ? 1.1 : 0.9;
        zoom = Math.min(2.5, Math.max(0.35, zoom * delta));
        applyTransform();
    });

    $w.find('#nc_spm_up_btn').on('click', () => {
        curParentId = lastData?.parent?.parent_id ? Number(lastData.parent.parent_id) : null;
        curZ = 0;
        loadMiniData();
    });
    $w.find('#nc_spm_root_btn').on('click', () => {
        curParentId = null;
        curZ = 0;
        loadMiniData();
    });

    (async () => {
        const rData = await fetchRealms().catch(() => ({ realms: [] }));
        $realmSel.empty();
        for (const r of (rData?.realms || [])) {
            if (r.realm_slug === 'ALL') continue;
            $realmSel.append(`<option value="${r.realm_id}">${escapeHtml(r.realm_name)}</option>`);
        }
        if (!curRealmId) {
            const activeSlug = getActiveRealm();
            const matched = (rData?.realms || []).find(r => r.realm_slug === activeSlug) || (rData?.realms || []).find(r => r.realm_slug !== 'ALL');
            if (matched) curRealmId = Number(matched.realm_id);
        }
        if (curRealmId) $realmSel.val(String(curRealmId));
        $realmSel.on('change', () => {
            curRealmId = Number($realmSel.val()) || null;
            curParentId = null;
            curZ = 0;
            loadMiniData();
        });

        const resolveActiveSceneNode = (treeData) => {
            const flatNodes = [];
            const walk = (arr) => {
                for (const n of (arr || [])) {
                    flatNodes.push(n);
                    if (Array.isArray(n.children) && n.children.length) walk(n.children);
                }
            };
            walk(treeData?.tree || []);
            if (!flatNodes.length) return null;
            const byId = new Map(flatNodes.map(n => [Number(n.fragment_id), n]));
            const matchByName = (raw) => {
                const lc = String(raw || '').trim().toLowerCase();
                if (!lc) return null;
                return flatNodes.find(n => String(n.title || '').trim().toLowerCase() === lc)
                    || flatNodes.find(n => (n.trigger_keys || []).some(k => String(k).trim().toLowerCase() === lc))
                    || flatNodes.find(n => {
                        const t = String(n.title || '').trim().toLowerCase();
                        return t.length >= 3 && (t.includes(lc) || lc.includes(t));
                    })
                    || null;
            };

            const ctx = SillyTavern.getContext();
            const activeCharNames = new Set();
            if (ctx?.name2) activeCharNames.add(String(ctx.name2).trim().toLowerCase());
            if (ctx?.characterId !== undefined && ctx?.characters?.[ctx.characterId]?.name) {
                activeCharNames.add(String(ctx.characters[ctx.characterId].name).trim().toLowerCase());
            }
            const lastMsg = Array.isArray(ctx?.chat) && ctx.chat.length ? ctx.chat[ctx.chat.length - 1] : null;
            if (lastMsg && !lastMsg.is_user && lastMsg.name) {
                activeCharNames.add(String(lastMsg.name).trim().toLowerCase());
            }

            const chars = Array.isArray(treeData?.characters) ? treeData.characters : [];
            const targetChar = chars.find(ch => activeCharNames.has(String(ch.display_name || '').trim().toLowerCase()) && (ch.matched_fragment_id || ch.sub_location || ch.location_name))
                || chars.find(ch => ch.matched_fragment_id);

            if (targetChar) {
                if (targetChar.sub_location) {
                    const subNode = matchByName(targetChar.sub_location);
                    if (subNode) return subNode;
                }
                if (targetChar.matched_fragment_id && byId.has(Number(targetChar.matched_fragment_id))) {
                    return byId.get(Number(targetChar.matched_fragment_id));
                }
                if (targetChar.location_name) {
                    const locNode = matchByName(targetChar.location_name);
                    if (locNode) return locNode;
                }
            }
            return null;
        };

        const syncMiniToActiveScene = async ({ force = false } = {}) => {
            if (!autoFollow) return;
            try {
                const res = await fetch(`${API_BASE}/spatial/tree`, { headers: context.getRequestHeaders() });
                const d = await res.json();
                if (!res.ok || !d?.ok) return;
                const node = resolveActiveSceneNode(d);
                if (!node) return;
                const targetRealmId = node.realm_id ? Number(node.realm_id) : curRealmId;
                const targetParentId = node.parent_id ? Number(node.parent_id) : null;
                const targetZ = Number(node.pos_z || 0);
                const sceneKey = `${targetRealmId || 0}:${node.fragment_id}:${targetZ}`;
                activeSceneNodeId = Number(node.fragment_id);
                if (!force && sceneKey === lastAutoFollowedKey) {
                    renderMiniScene();
                    return;
                }
                lastAutoFollowedKey = sceneKey;
                const needsReload = curRealmId !== targetRealmId || curParentId !== targetParentId || curZ !== targetZ;
                curRealmId = targetRealmId;
                curParentId = targetParentId;
                curZ = targetZ;
                if (curRealmId) $realmSel.val(String(curRealmId));
                if (needsReload || !lastData) {
                    await loadMiniData();
                } else {
                    renderMiniScene();
                }
            } catch { /* ignore transient auto-follow errors */ }
        };

        $w.find('#nc_spm_autofollow').on('change', function () {
            autoFollow = $(this).is(':checked');
            try { localStorage.setItem(AUTOFOLLOW_KEY, autoFollow ? '1' : '0'); } catch { /* ignore */ }
            if (autoFollow) {
                lastAutoFollowedKey = null;
                syncMiniToActiveScene({ force: true });
            } else {
                renderMiniScene();
            }
        });

        $(document).on('nc:scene-location-check.ncMini', () => {
            if (!autoFollow) return;
            clearTimeout(sceneSyncTimer);
            sceneSyncTimer = setTimeout(() => { syncMiniToActiveScene(); }, 600);
        });

        await loadMiniData();
        if (autoFollow) await syncMiniToActiveScene({ force: true });
    })();
}

async function fetchStoryArcs(realmId = null) {
    const context = SillyTavern.getContext();
    const q = realmId && realmId !== 'all' ? `?realm_id=${encodeURIComponent(String(realmId))}` : '';
    const res = await fetch(`${API_BASE}/story-arcs${q}`, { headers: context.getRequestHeaders() });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
}

function openStoryArcNameModal({ realmId = null, realmLabel = 'Global / Unassigned', onSave = null } = {}) {
    return new Promise((resolve) => {
        $('#nexcore_story_arc_modal').remove();
        let settled = false;
        const finish = (val) => {
            if (settled) return;
            settled = true;
            $(document).off('keydown.nexcoreArcModal');
            $('#nexcore_story_arc_modal').remove();
            resolve(val);
        };
        const $overlay = $(`
            <div id="nexcore_story_arc_modal" class="nexcore-native-modal-overlay" role="dialog" aria-modal="true">
                <div class="nexcore-native-modal" style="max-width:440px;">
                    <div class="nexcore-native-modal-head">
                        <div class="nexcore-native-modal-title">New Story Arc</div>
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nexcore-arc-close">Close</button>
                    </div>
                    <div class="nexcore-native-modal-body" style="display:flex;flex-direction:column;gap:10px;">
                        <div style="font-size:12px;color:var(--nc-text-muted);">Realm: <strong>${escapeHtml(realmLabel)}</strong></div>
                        <label style="display:flex;flex-direction:column;gap:4px;font-size:12px;">
                            <span>Story Arc Name</span>
                            <input id="nexcore_story_arc_input" class="text_pole" type="text" placeholder="e.g., Act I \u2014 The Black Gate" />
                        </label>
                        <div id="nexcore_story_arc_err" style="font-size:12px;color:var(--nc-danger);display:none;"></div>
                    </div>
                    <div class="nexcore-native-modal-foot" style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nexcore-arc-close">Cancel</button>
                        <button type="button" id="nexcore_story_arc_save" class="menu_button nexcore-action-btn nexcore-action-btn--primary">Create Arc</button>
                    </div>
                </div>
            </div>
        `);
        appendTopLayerOverlay($overlay);
        const $input = $overlay.find('#nexcore_story_arc_input');
        const $err = $overlay.find('#nexcore_story_arc_err');
        $input.trigger('focus');
        $overlay.on('click', (e) => { if (e.target === $overlay[0]) finish(null); });
        $overlay.find('.nexcore-arc-close').on('click', () => finish(null));
        $(document).on('keydown.nexcoreArcModal', (e) => { if (e.key === 'Escape') finish(null); });
        const submit = async () => {
            const name = String($input.val() || '').trim();
            if (!name) {
                $err.text('Story arc name is required.').show();
                return;
            }
            const $btn = $overlay.find('#nexcore_story_arc_save').prop('disabled', true);
            try {
                if (typeof onSave === 'function') {
                    const res = await onSave({ name, realm_id: realmId });
                    finish(res || name);
                } else {
                    finish(name);
                }
            } catch (err) {
                $err.text(err.message || 'Failed to create story arc').show();
                $btn.prop('disabled', false);
            }
        };
        $overlay.find('#nexcore_story_arc_save').on('click', submit);
        $input.on('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
    });
}

function populateGroupedArcSelect($select, distinctArcs = [], { includeAll = false, includeBlank = false, arcCounts = null, groups = null, includeCreate = false } = {}) {
    const prev = $select.val();
    $select.empty();
    if (includeAll) $select.append('<option value="all">All Arcs</option>');
    if (includeBlank) $select.append('<option value="">(None / Unassigned)</option>');

    const fmtLabel = (value, baseLabel) => {
        if (!arcCounts || typeof arcCounts[value] !== 'number') return baseLabel;
        return `${baseLabel} (${arcCounts[value].toLocaleString()})`;
    };

    const resolvedGroups = Array.isArray(groups) && groups.length > 0
        ? groups.map(g => ({ label: g.label, items: [...(g.items || [])] }))
        : [
            {
                label: 'General / Logs',
                items: [
                    { value: 'character_memory', label: 'character_memory \u2014 Personal & Pair Memories' },
                    { value: 'ltm_archive', label: 'ltm_archive \u2014 LTM Session Logs' },
                ],
            },
        ];

    const known = new Set(resolvedGroups.flatMap(g => g.items.map(i => i.value)));
    const customItems = [];
    for (const raw of distinctArcs || []) {
        const arc = String(raw || '').trim();
        if (!arc || known.has(arc)) continue;
        known.add(arc);
        customItems.push({ value: arc, label: arc });
    }
    if (customItems.length > 0) {
        const logIdx = resolvedGroups.findIndex(g => g.label === 'General / Logs');
        const customGrp = { label: 'Story Arcs', items: customItems };
        if (logIdx >= 0) resolvedGroups.splice(logIdx, 0, customGrp);
        else resolvedGroups.push(customGrp);
    }

    for (const g of resolvedGroups) {
        if (!g.items || g.items.length === 0) continue;
        const $og = $(`<optgroup label="${escapeHtml(g.label)}"></optgroup>`);
        for (const it of g.items) {
            $og.append(`<option value="${escapeHtml(it.value)}">${escapeHtml(fmtLabel(it.value, it.label))}</option>`);
        }
        $select.append($og);
    }

    if (includeCreate) {
        $select.append('<option value="__new_story_arc__">+ New Story Arc...</option>');
    }

    if (prev !== undefined && prev !== null && prev !== '__new_story_arc__') {
        $select.val(prev);
    }
}

async function openFragmentEditorModal({ fragmentId = null, distinctArcs = [], prefill = null, onDone = null } = {}) {
    const context = SillyTavern.getContext();
    const isNew = !fragmentId;

    const $modal = $(`
        <div id="lodge-lore-fragment-editor" class="lodge-lore-modal">
            <datalist id="ll-ed-arcs-list"></datalist>
            <datalist id="ll-ed-entities-list"></datalist>
            <div class="lodge-lore-ed-header">
                <div class="lodge-lore-ed-meta">
                    <span id="lodge_lore_ed_id_badge" class="lodge-lore-ed-id">${isNew ? '+ New Entry' : `#${fragmentId}`}</span>
                    <span id="lodge_lore_ed_source" class="lodge-lore-ed-source" style="display:none;"></span>
                </div>
                <button id="lodge_lore_ed_delete" class="menu_button nexcore-action-btn nexcore-action-btn--danger" type="button" style="white-space:nowrap;display:${isNew ? 'none' : 'inline-flex'};align-items:center;gap:6px;">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg> Delete Entry
                </button>
            </div>

            <div class="lodge-lore-ed-body">
            <div class="lodge-lore-ed-field">
                <label for="lodge_lore_ed_title">Title</label>
                <input id="lodge_lore_ed_title" class="text_pole" type="text" placeholder="Entry title..." />
            </div>

            <div class="lodge-lore-ed-grid-4">
                <div class="lodge-lore-ed-field">
                    <label for="lodge_lore_ed_realm">Realm / World</label>
                    <select id="lodge_lore_ed_realm" class="text_pole">
                        <option value="">Global / Unassigned</option>
                    </select>
                </div>
                <div class="lodge-lore-ed-field">
                    <label for="lodge_lore_ed_type">Entry Type</label>
                    <select id="lodge_lore_ed_type" class="text_pole">
                        <option value="location">Location / Architecture</option>
                        <option value="world_lore">World Lore</option>
                        <option value="character_lore">Character Lore</option>
                        <option value="wardrobe">Wardrobe / Outfits</option>
                        <option value="episodic_memory">Memory Record</option>
                        <option value="character_growth">Canon Beat (Growth)</option>
                        <option value="anchor">Canon Beat (Anchor)</option>
                        <option value="kb">World Ledger (WL)</option>
                        <option value="toolkit">Directive</option>
                    </select>
                </div>
                <div class="lodge-lore-ed-field">
                    <label for="lodge_lore_ed_arc">Story Arc</label>
                    <select id="lodge_lore_ed_arc" class="text_pole"></select>
                </div>
                <div class="lodge-lore-ed-field">
                    <label for="lodge_lore_ed_vis">Visibility</label>
                    <select id="lodge_lore_ed_vis" class="text_pole">
                        <option value="participants_only">Participants Only</option>
                        <option value="staff_only">Staff Only</option>
                        <option value="public">Public</option>
                    </select>
                </div>
            </div>

            <div class="lodge-lore-ed-grid-keys">
                <div class="lodge-lore-ed-field">
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                        <label for="lodge_lore_ed_keys" style="margin:0;">Trigger Keys (comma-separated)</label>
                        <button id="lodge_lore_ed_gen_keys_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" style="height:24px;min-height:24px;padding:0 9px;font-size:11px;" title="Extract high-signal trigger keywords from Title & Content">
                            <i class="fa-solid fa-wand-magic-sparkles"></i> Auto-Generate Keys
                        </button>
                    </div>
                    <input id="lodge_lore_ed_keys" class="text_pole" type="text" placeholder="e.g. Character Name, Location, Topic" />
                </div>
                <div class="lodge-lore-ed-field">
                    <label for="lodge_lore_ed_prio">Priority</label>
                    <input id="lodge_lore_ed_prio" class="text_pole" type="number" min="1" max="9999" value="100" />
                </div>
            </div>

            <div class="lodge-lore-ed-toggles">
                <label class="lodge-lore-ed-pill-chk"><input id="lodge_lore_ed_active" type="checkbox" checked /> Enabled (is_active)</label>
                <label class="lodge-lore-ed-pill-chk"><input id="lodge_lore_ed_const" type="checkbox" /> Constant (is_constant)</label>
                <label class="lodge-lore-ed-pill-chk"><input id="lodge_lore_ed_kwonly" type="checkbox" /> Keyword-Only (is_keyword_only)</label>
                <label class="lodge-lore-ed-pill-chk"><input id="lodge_lore_ed_archived" type="checkbox" /> Archived (is_archived_arc)</label>
            </div>

            <div class="nc-ed-spatial-box">
                <div class="nc-ed-spatial-head">
                    <span>Spatial &amp; Hierarchy</span>
                    <label class="lodge-lore-ed-pill-chk" style="font-weight:500;"><input id="lodge_lore_ed_show_on_map" type="checkbox" checked /> Plot on 2D Map</label>
                </div>
                <div class="nc-ed-spatial-grid">
                    <div class="lodge-lore-ed-field">
                        <label for="lodge_lore_ed_parent_id">Parent Location</label>
                        <select id="lodge_lore_ed_parent_id" class="text_pole">
                            <option value="">None (Root Level)</option>
                        </select>
                    </div>
                    <div class="lodge-lore-ed-field">
                        <label for="lodge_lore_ed_map_scale">Map Scale</label>
                        <select id="lodge_lore_ed_map_scale" class="text_pole">
                            <option value="realm">realm</option>
                            <option value="region" selected>region</option>
                            <option value="building">building</option>
                            <option value="wing">wing</option>
                            <option value="room">room</option>
                        </select>
                    </div>
                    <div class="lodge-lore-ed-field">
                        <label for="lodge_lore_ed_unit_meters">Unit Scale (m)</label>
                        <input id="lodge_lore_ed_unit_meters" class="text_pole" type="number" step="0.1" min="0.01" value="1.0" />
                    </div>
                    <div class="lodge-lore-ed-field">
                        <label>Coordinates (X, Y, Z)</label>
                        <div class="nc-ed-spatial-xyz">
                            <input id="lodge_lore_ed_pos_x" class="text_pole" type="number" step="0.5" value="0" title="X coordinate" placeholder="X" />
                            <input id="lodge_lore_ed_pos_y" class="text_pole" type="number" step="0.5" value="0" title="Y coordinate" placeholder="Y" />
                            <input id="lodge_lore_ed_pos_z" class="text_pole" type="number" step="1" value="0" title="Z floor/level" placeholder="Z" />
                        </div>
                    </div>
                </div>
            </div>

            <div class="nc-ed-spatial-box" id="nc_ed_fog_box" style="margin-top:6px;">
                <div class="nc-ed-spatial-head">
                    <span>Knowledge Visibility (Fog of War)</span>
                    <select id="nc_ed_vis_scope" class="text_pole" style="width:auto;margin:0;font-size:12px;">
                        <option value="public">Public (Realm Knowledge)</option>
                        <option value="witnessed">Witnessed Only</option>
                        <option value="secret">Secret (Restricted)</option>
                    </select>
                </div>
                <div id="nc_ed_known_hint" style="font-size:11px;opacity:0.75;margin:4px 0;">Select which characters know this fact when Witnessed or Secret:</div>
                <div id="nc_ed_known_by_pills" style="display:flex;flex-wrap:wrap;gap:5px;max-height:92px;overflow-y:auto;"></div>
            </div>

            <div class="lodge-lore-ed-field">
                <div class="lodge-lore-ed-label-row">
                    <label>Linked Characters &amp; Locations</label>
                    <div class="lodge-lore-ed-label-actions">
                        <label class="lodge-lore-ed-scan-scope" title="Include entities from all realms when scanning content">
                            <input id="lodge_lore_ed_scan_all_estates" type="checkbox" />
                            <span>All Realms</span>
                        </label>
                        <button id="lodge_lore_ed_entity_clear" class="lodge-lore-ed-clear-link" type="button" title="Remove all linked entity pills">Clear All</button>
                    </div>
                </div>
                <div class="lodge-lore-ed-entities">
                    <div id="lodge_lore_ed_entity_tags" style="display:flex;flex-wrap:wrap;gap:6px;width:100%;"></div>
                    <div class="lodge-lore-ed-entity-controls">
                        <input id="lodge_lore_ed_entity_add" class="text_pole" type="text" list="ll-ed-entities-list" placeholder="+ Link Entity (comma-separated, press Enter)..." style="flex:1 1 auto;min-width:180px;height:36px;" />
                        <button id="lodge_lore_ed_entity_btn" class="menu_button lodge-lore-ed-entity-action-btn" type="button">Add</button>
                        <button id="lodge_lore_ed_entity_scan" class="menu_button lodge-lore-ed-entity-action-btn" type="button" title="Scan Title &amp; Full Content for known database entities">
                            <i class="fa-solid fa-magnifying-glass"></i> Scan Content
                        </button>
                    </div>
                </div>
            </div>

            <div class="lodge-lore-ed-field">
                <div class="lodge-lore-ed-content-head" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                    <label for="lodge_lore_ed_content">Full Content</label>
                    <div style="display:inline-flex;align-items:center;gap:8px;margin-left:auto;">
                        <button id="lodge_lore_ed_undo_polish_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" style="display:none;height:24px;min-height:24px;padding:0 8px;font-size:11px;">Undo Polish</button>
                        <button id="lodge_lore_ed_polish_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" style="height:24px;min-height:24px;padding:0 9px;font-size:11px;" title="Expand and polish rough notes using configured Worker LLM">
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/></svg> Polish with AI
                        </button>
                        <span id="lodge_lore_ed_counter" class="lodge-lore-ed-counter">0 chars (~0 tokens)</span>
                    </div>
                </div>
                <textarea id="lodge_lore_ed_content" class="text_pole" rows="14" placeholder="Complete untruncated lore / memory / directive prose..."></textarea>
            </div>
            </div>

            <div id="lodge_lore_ed_status" class="lodge-lore-modal-status">${isNew ? 'Create a new World Ledger entry.' : 'Loading World Ledger entry...'}</div>

            <div class="lodge-lore-ed-footer">
                <button id="lodge_lore_ed_save" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button" style="white-space:nowrap;display:inline-flex;align-items:center;gap:6px;">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg> ${isNew ? 'Create Entry' : 'Save Changes'}
                </button>
                <button id="lodge_lore_ed_cancel" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button">Close</button>
            </div>
        </div>
    `);

    const $title = $modal.find('#lodge_lore_ed_title');
    const $realm = $modal.find('#lodge_lore_ed_realm');
    const $type = $modal.find('#lodge_lore_ed_type');
    const $arc = $modal.find('#lodge_lore_ed_arc');
    populateGroupedArcSelect($arc, distinctArcs, { includeBlank: true, includeCreate: true });
    let lastArcVal = '';
    const refreshEditorArcs = async (preserveVal = null) => {
        try {
            const rid = $realm.val() ? Number($realm.val()) : null;
            const arcData = await fetchStoryArcs(rid);
            populateGroupedArcSelect($arc, arcData.distinctArcs || distinctArcs, {
                includeBlank: true,
                groups: arcData.groups || null,
                arcCounts: arcData.arcCounts || null,
                includeCreate: true,
            });
            if (preserveVal !== null && preserveVal !== undefined && preserveVal !== '__new_story_arc__') {
                if (preserveVal && $arc.find(`option[value="${CSS.escape(preserveVal)}"]`).length === 0) {
                    $arc.append(`<option value="${escapeHtml(preserveVal)}">${escapeHtml(preserveVal)}</option>`);
                }
                $arc.val(preserveVal);
            }
            lastArcVal = String($arc.val() || '');
        } catch { /* ignore */ }
    };
    const realmIdBySlug = new Map();
    const $vis = $modal.find('#lodge_lore_ed_vis');
    const $keys = $modal.find('#lodge_lore_ed_keys');
    mountTriggerKeyChips($keys, 'Add keyword (Enter or comma)...');
    $modal.find('#lodge_lore_ed_gen_keys_btn').on('click', async function () {
        const tVal = $title.val().trim();
        const cVal = $content.val().trim();
        if (!tVal && !cVal) {
            toastr.warning('Enter a Title or Content first.');
            return;
        }
        const $btn = $(this).prop('disabled', true);
        $status.text('Generating trigger keywords...');
        try {
            const res = await fetch(`${API_BASE}/fragments/generate-keywords`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ title: tVal, content: cVal }),
            });
            const d = await res.json();
            if (!res.ok || !d.ok) throw new Error(d.error || `HTTP ${res.status}`);
            const kws = Array.isArray(d.keywords) ? d.keywords : [];
            $keys.val(kws.join(', ')).trigger('sync-chips');
            $status.text(`Generated ${kws.length} trigger keyword(s) (${d.source || 'auto'}).`);
            toastr.success(`Generated ${kws.length} keywords.`);
        } catch (err) {
            $status.text(`Keyword generation failed: ${err.message}`);
            toastr.error(`Keyword generation failed: ${err.message}`);
        } finally {
            $btn.prop('disabled', false);
        }
    });
    const $prio = $modal.find('#lodge_lore_ed_prio');
    const $active = $modal.find('#lodge_lore_ed_active');
    const $const = $modal.find('#lodge_lore_ed_const');
    const $kwOnly = $modal.find('#lodge_lore_ed_kwonly');
    const $archived = $modal.find('#lodge_lore_ed_archived');
    const $parentId = $modal.find('#lodge_lore_ed_parent_id');
    const $mapScale = $modal.find('#lodge_lore_ed_map_scale');
    const $unitMeters = $modal.find('#lodge_lore_ed_unit_meters');
    const $posX = $modal.find('#lodge_lore_ed_pos_x');
    const $posY = $modal.find('#lodge_lore_ed_pos_y');
    const $posZ = $modal.find('#lodge_lore_ed_pos_z');
    const $showOnMap = $modal.find('#lodge_lore_ed_show_on_map');

    const refreshParentLocationOptions = async (selectedParentId = null) => {
        try {
            const rid = $realm.val() ? Number($realm.val()) : null;
            const qs = new URLSearchParams({
                entry_type: 'location',
                include_archived: '0',
                limit: '1000',
            });
            if (rid) qs.set('realm_id', String(rid));
            const res = await fetch(`${API_BASE}/fragments?${qs.toString()}`, {
                headers: context.getRequestHeaders(),
            });
            if (!res.ok) return;
            const d = await res.json();
            const rawList = Array.isArray(d?.fragments) ? d.fragments : [];
            const list = rawList.filter(item => item.fragment_type === 'location' && !item.is_archived_arc);
            const excluded = new Set();
            if (!isNew && fragmentId) {
                excluded.add(Number(fragmentId));
                let added = true;
                while (added) {
                    added = false;
                    for (const item of list) {
                        const iid = Number(item.fragment_id);
                        const pid = item.parent_id !== null && item.parent_id !== undefined ? Number(item.parent_id) : null;
                        if (pid !== null && excluded.has(pid) && !excluded.has(iid)) {
                            excluded.add(iid);
                            added = true;
                        }
                    }
                }
            }
            const scaleRank = { realm: 0, region: 1, building: 2, wing: 3, room: 4 };
            const candidates = list
                .filter(item => !excluded.has(Number(item.fragment_id)))
                .sort((a, b) => {
                    const ra = scaleRank[a.map_scale] ?? 9;
                    const rb = scaleRank[b.map_scale] ?? 9;
                    if (ra !== rb) return ra - rb;
                    return String(a.title || '').localeCompare(String(b.title || ''));
                });
            const curVal = selectedParentId !== null && selectedParentId !== undefined ? String(selectedParentId) : String($parentId.val() || '');
            $parentId.html('<option value="">None (Root Level)</option>');
            for (const item of candidates) {
                const iid = Number(item.fragment_id);
                $parentId.append(`<option value="${iid}">#${iid} ${escapeHtml(item.title || '(untitled)')} (${escapeHtml(item.map_scale || 'region')})</option>`);
            }
            if (curVal && $parentId.find(`option[value="${CSS.escape(curVal)}"]`).length > 0) {
                $parentId.val(curVal);
            }
        } catch { /* ignore */ }
    };
    const $content = $modal.find('#lodge_lore_ed_content');
    const $counter = $modal.find('#lodge_lore_ed_counter');
    const $polishBtn = $modal.find('#lodge_lore_ed_polish_btn');
    const $undoPolishBtn = $modal.find('#lodge_lore_ed_undo_polish_btn');
    let prePolishSnapshot = null;

    $undoPolishBtn.on('click', () => {
        if (prePolishSnapshot !== null) {
            $content.val(prePolishSnapshot);
            prePolishSnapshot = null;
            $undoPolishBtn.hide();
            $content.trigger('input');
            $status.text('Reverted to pre-polish text.');
        }
    });

    $polishBtn.on('click', async () => {
        const raw = $content.val().trim();
        if (!raw) {
            toastr.warning('Enter rough notes in Full Content first.');
            return;
        }
        $polishBtn.prop('disabled', true);
        $status.text('Polishing entry content with AI...');
        try {
            const realmName = $realm.val() ? $realm.find('option:selected').text() : '';
            const res = await fetch(`${API_BASE}/fragments/polish`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    title: $title.val().trim(),
                    entryType: $type.val(),
                    realmName,
                    content: raw,
                }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            const savedFragId = Number(fragmentId || data?.fragment_id || data?.fragment?.fragment_id || 0);
            if (savedFragId) {
                const visScope = String($modal.find('#nc_ed_vis_scope').val() || 'public');
                const knownIds = [];
                $modal.find('#nc_ed_known_by_pills input[type="checkbox"]:checked').each(function () {
                    const idv = Number($(this).val());
                    if (idv > 0) knownIds.push(idv);
                });
                await fetch(`${API_BASE}/fragments/${savedFragId}/knowledge-access`, {
                    method: 'POST',
                    headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({ visibility_scope: visScope, known_by_entity_ids: knownIds }),
                }).catch(() => {});
            }
            let polished = data.polishedText || '';
            if (data.fallbackToClient) {
                polished = String(await runUnthrottledQuietPrompt({
                    quietPrompt: data.userPrompt,
                    systemPrompt: data.systemPrompt,
                }, 1200) || '').trim();
            }
            if (!polished) throw new Error('Empty response from LLM.');
            prePolishSnapshot = $content.val();
            $content.val(polished).trigger('input');
            $undoPolishBtn.show();
            $status.text(`Polished content${data.model ? ` (${data.model})` : ''}. Click Save Changes to persist.`);
            toastr.success('Content polished.');
        } catch (err) {
            $status.text(`Polish failed: ${err.message}`);
            toastr.error(`Polish failed: ${err.message}`);
        } finally {
            $polishBtn.prop('disabled', false);
        }
    });
    const $status = $modal.find('#lodge_lore_ed_status');
    const $tags = $modal.find('#lodge_lore_ed_entity_tags');
    const $entInput = $modal.find('#lodge_lore_ed_entity_add');
    const $entList = $modal.find('#ll-ed-entities-list');
    const $saveBtn = $modal.find('#lodge_lore_ed_save');
    const $delBtn = $modal.find('#lodge_lore_ed_delete');

    let linkedEntities = [];
    let allEntities = [];
    let deleteConfirmed = false;

    const updateCounter = () => {
        const len = $content.val().length;
        $counter.text(`${len.toLocaleString()} chars (~${Math.ceil(len / 4).toLocaleString()} tokens)`);
    };
    $content.on('input', updateCounter);

    const renderEntityTags = () => {
        $tags.empty();
        for (const ent of linkedEntities) {
            const $pill = $(`
                <span class="lodge-lore-entity-tag" data-eid="${ent.entity_id}">
                    <span>${escapeHtml(ent.display_name)} <small style="opacity:0.65;">(${escapeHtml(ent.entity_type)})</small></span>
                    <button type="button" title="Unlink">&times;</button>
                </span>
            `);
            $pill.find('button').on('click', () => {
                linkedEntities = linkedEntities.filter(e => Number(e.entity_id) !== Number(ent.entity_id));
                renderEntityTags();
        const $knownWrap = $modal.find('#nc_ed_known_by_pills');
        if ($knownWrap.length && $knownWrap.children().length === 0) {
            const charEnts = (allEntities || []).filter(e => e.entity_type === 'character');
            for (const ce of charEnts.slice(0, 60)) {
                $knownWrap.append(`
                    <label class="lodge-lore-ed-pill-chk" style="font-size:11.5px;">
                        <input type="checkbox" value="${ce.entity_id}" />
                        <span>${escapeHtml(ce.display_name)}</span>
                    </label>
                `);
            }
        }
            });
            $tags.append($pill);
        }
    };

    const addEntityByName = () => {
        const parts = String($entInput.val() || '')
            .split(',')
            .map(s => s.trim())
            .filter(Boolean);
        if (parts.length === 0) return;

        const existingIds = new Set(linkedEntities.map(e => Number(e.entity_id)));
        const existingNames = new Set(linkedEntities.map(e => String(e.display_name || '').trim().toLowerCase()));
        const added = [];
        const notFound = [];

        for (const token of parts) {
            const lc = token.toLowerCase();
            const match = allEntities.find(e => e.display_name.toLowerCase() === lc)
                || allEntities.find(e => e.display_name.toLowerCase().includes(lc));
            if (!match) {
                notFound.push(token);
                continue;
            }
            const mId = Number(match.entity_id);
            const mNameLc = String(match.display_name || '').trim().toLowerCase();
            if (!existingIds.has(mId) && !existingNames.has(mNameLc)) {
                linkedEntities.push(match);
                existingIds.add(mId);
                existingNames.add(mNameLc);
                added.push(match.display_name);
            }
        }

        if (added.length > 0) {
            renderEntityTags();
            $entInput.val('');
        }
        if (notFound.length > 0 && added.length > 0) {
            $status.text(`Linked ${added.join(', ')}. Not found: ${notFound.join(', ')}.`);
        } else if (notFound.length > 0) {
            $status.text(`Entity not found: ${notFound.join(', ')}.`);
        } else if (added.length > 0) {
            $status.text(`Linked ${added.length} entity(ies): ${added.join(', ')}.`);
        } else {
            $entInput.val('');
            $status.text('All entered entities are already linked.');
        }
    };
    $modal.find('#lodge_lore_ed_entity_btn').on('click', addEntityByName);
    $entInput.on('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            addEntityByName();
        }
    });

    $modal.find('#lodge_lore_ed_entity_clear').on('click', () => {
        if (linkedEntities.length === 0) return;
        if (linkedEntities.length > 3 && !window.confirm(`Clear all ${linkedEntities.length} linked entity pills from this fragment?`)) {
            return;
        }
        linkedEntities = [];
        renderEntityTags();
        $status.text('Cleared all linked entity pills (click Save Changes to persist).');
    });

    $modal.find('#lodge_lore_ed_entity_scan').on('click', () => {
        const hay = `${$title.val() || ''}\n${$content.val() || ''}`;
        if (!hay.trim() || allEntities.length === 0) {
            $status.text('Nothing to scan or entity registry still loading.');
            return;
        }

        const scanAllEstates = $modal.find('#lodge_lore_ed_scan_all_estates').is(':checked');
        const selectedRealmId = Number($realm.val()) || 0;
        const scopedEntities = allEntities.filter((ent) => {
            if (scanAllEstates || !selectedRealmId) return true;
            const homeId = Number(ent.home_realm_id) || 0;
            const extraIds = String(ent.realm_ids || '')
                .split(',')
                .map(Number)
                .filter(n => Number.isInteger(n) && n > 0);
            if (!homeId && extraIds.length === 0) return true; // Global / unassigned entity
            return homeId === selectedRealmId || extraIds.includes(selectedRealmId);
        });

        const existingIds = new Set(linkedEntities.map(e => Number(e.entity_id)));
        const existingNames = new Set(linkedEntities.map(e => String(e.display_name || '').trim().toLowerCase()));
        const added = [];
        const matchedTokens = new Set();

        const STOP_TOKENS = new Set(['suite', 'cabin', 'house', 'room', 'hall', 'club', 'grounds', 'master', 'mistress', 'madame']);
        const testExactWord = (term, caseSensitive) => {
            const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const flags = caseSensitive ? '' : 'i';
            const rx = new RegExp(`(?:^|[^A-Za-z0-9_])${escaped}(?:$|[^A-Za-z0-9_])`, flags);
            return rx.test(hay);
        };

        // Pass 1: exact canonical display_name match (case-sensitive for single-word names so lowercase nouns like "granite" don't false-trigger)
        for (const ent of scopedEntities) {
            const name = String(ent?.display_name || '').trim();
            if (name.length < 2) continue;
            const mId = Number(ent.entity_id);
            const mNameLc = name.toLowerCase();
            if (existingIds.has(mId) || existingNames.has(mNameLc)) {
                matchedTokens.add(mNameLc);
                continue;
            }
            const isSingleWord = !/\s/.test(name);
            if (testExactWord(name, isSingleWord)) {
                linkedEntities.push(ent);
                existingIds.add(mId);
                existingNames.add(mNameLc);
                matchedTokens.add(mNameLc);
                added.push(name);
            }
        }

        // Pass 2: primary character short/first-name token (skip AI duplicates and skip if an exact shorter entity like "Holly" already matched)
        const primaryChars = [...scopedEntities].sort((a, b) => {
            const aAi = /^ai\s+/i.test(a.display_name) ? 1 : 0;
            const bAi = /^ai\s+/i.test(b.display_name) ? 1 : 0;
            if (aAi !== bAi) return aAi - bAi;
            return String(a.display_name || '').length - String(b.display_name || '').length;
        });

        for (const ent of primaryChars) {
            if (ent?.entity_type !== 'character') continue;
            const name = String(ent?.display_name || '').trim();
            const mId = Number(ent.entity_id);
            const mNameLc = name.toLowerCase();
            if (existingIds.has(mId) || existingNames.has(mNameLc)) continue;
            if (/^ai\s+/i.test(name)) continue;

            const stripped = name
                .replace(/^(?:madame|mistress|master|dr\.?|mr\.?|mrs\.?|ms\.?)\s+/i, '')
                .replace(/\s*\([^)]*\)/g, '')
                .split(/\s+-\s+/)[0]
                .trim();
            const firstWord = stripped.split(/\s+/)[0] || '';
            const token = (firstWord.length >= 4 && !STOP_TOKENS.has(firstWord.toLowerCase())) ? firstWord : '';
            if (!token) continue;
            const tokenLc = token.toLowerCase();
            if (matchedTokens.has(tokenLc)) continue;

            // Only match capitalized occurrence in prose
            const capToken = token.charAt(0).toUpperCase() + token.slice(1);
            if (testExactWord(capToken, true)) {
                linkedEntities.push(ent);
                existingIds.add(mId);
                existingNames.add(mNameLc);
                matchedTokens.add(tokenLc);
                added.push(name);
            }
        }

        if (added.length > 0) {
            renderEntityTags();
            $status.text(`Scan Content: linked ${added.length} entity(ies): ${added.join(', ')}.`);
        } else {
            $status.text('Scan Content: no new unlinked entities found.');
        }
    });

    const closePopup = () => {
        $modal.closest('.popup').find('.popup-button-ok').trigger('click');
    };
    $modal.find('#lodge_lore_ed_cancel').on('click', closePopup);

    $type.on('change', () => {
        const $spBox = $modal.find('.nc-ed-spatial-box');
        if ($type.val() === 'location') {
            $showOnMap.prop('checked', true);
            $spBox.addClass('nc-spatial-highlight');
            setTimeout(() => $spBox.removeClass('nc-spatial-highlight'), 1800);
        } else {
            $spBox.removeClass('nc-spatial-highlight');
        }
    });

    $realm.on('change', () => {
        refreshEditorArcs($arc.val());
        refreshParentLocationOptions('');
    });

    $arc.on('change', async () => {
        const val = String($arc.val() || '');
        if (val !== '__new_story_arc__') {
            lastArcVal = val;
            return;
        }
        const rid = $realm.val() ? Number($realm.val()) : null;
        const rLabel = $realm.val() ? $realm.find('option:selected').text() : 'Global / Unassigned';
        const created = await openStoryArcNameModal({
            realmId: rid,
            realmLabel: rLabel,
            onSave: async ({ name, realm_id }) => {
                const res = await fetch(`${API_BASE}/story-arcs`, {
                    method: 'POST',
                    headers: context.getRequestHeaders(),
                    body: JSON.stringify({ name, realm_id }),
                });
                const d = await res.json();
                if (!res.ok || !d.ok) throw new Error(d.error || `HTTP ${res.status}`);
                return d.arc?.name || name;
            },
        });
        if (created) {
            await refreshEditorArcs(created);
            toastr.success(`Created story arc "${created}".`);
        } else {
            $arc.val(lastArcVal || '');
        }
    });

    // Load realms + fragment details
    (async () => {
        try {
            const realmsData = await fetchRealms();
            for (const r of realmsData?.realms || []) {
                realmIdBySlug.set(r.realm_slug, r.realm_id);
                $realm.append(`<option value="${r.realm_id}">${escapeHtml(r.realm_name)}</option>`);
            }

            if (isNew) {
                const stRes = await fetch(`${API_BASE}/state`, { headers: context.getRequestHeaders() });
                if (stRes.ok) {
                    const stData = await stRes.json();
                    allEntities = [
                        ...(stData.characters || []).map(c => ({ entity_id: c.entity_id, display_name: c.display_name, entity_type: 'character' })),
                        ...(stData.locations || []).map(l => ({ entity_id: l.entity_id, display_name: l.display_name, entity_type: 'location' })),
                    ];
                await refreshEditorArcs('');
                }
                if (prefill && typeof prefill === 'object') {
                    if (prefill.title) $title.val(prefill.title);
                    if (prefill.realm_id !== undefined && prefill.realm_id !== null) $realm.val(String(prefill.realm_id));
                    if (prefill.fragment_type || prefill.entry_type) $type.val(prefill.fragment_type || prefill.entry_type);
                    if (prefill.map_scale) $mapScale.val(prefill.map_scale);
                    if (prefill.content) { $content.val(prefill.content); updateCounter(); }
                }
                await refreshParentLocationOptions(prefill?.parent_id ? String(prefill.parent_id) : '');
            } else {
                const res = await fetch(`${API_BASE}/fragments/${fragmentId}?include_entities=1`, {
                    headers: context.getRequestHeaders(),
                });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const data = await res.json();
                const f = data.fragment;
                allEntities = data.all_entities || [];

                if (f.source_lorebook) {
                    $modal.find('#lodge_lore_ed_source').text(`Origin: ${f.source_lorebook}`).show();
                }
                $title.val(f.title || '');
                $realm.val(f.realm_id === null ? '' : String(f.realm_id));
                $type.val(f.fragment_type || 'world_lore');
                $arc.val(f.story_arc || '');
                const rawVis = f.visibility || 'participants_only';
                $vis.val(rawVis === 'public_lodge' ? 'public' : rawVis);
                $keys.val((f.trigger_keys || []).join(', ')).trigger('sync-chips');
                $prio.val(Number(f.priority || 100));
                $active.prop('checked', Boolean(f.is_active && f.is_enabled));
                $const.prop('checked', Boolean(f.is_constant));
                $kwOnly.prop('checked', Boolean(f.is_keyword_only));
                $archived.prop('checked', Boolean(f.is_archived_arc));
                $content.val(f.content || '');
                linkedEntities = f.entities || [];
                renderEntityTags();
                updateCounter();
                $mapScale.val(f.map_scale || 'region');
                $unitMeters.val(f.unit_meters !== undefined ? Number(f.unit_meters) : 1.0);
                $posX.val(Number(f.pos_x || 0));
                $posY.val(Number(f.pos_y || 0));
                $posZ.val(Number(f.pos_z || 0));
                $showOnMap.prop('checked', f.show_on_map === undefined ? true : Boolean(f.show_on_map));
                await refreshParentLocationOptions(f.parent_id === null || f.parent_id === undefined ? '' : String(f.parent_id));
                await refreshEditorArcs(f.story_arc || '');
                $status.text(`Editing World Ledger entry #${f.fragment_id}.`);
            }

            $entList.empty();
            for (const e of allEntities) {
                $entList.append(`<option value="${escapeHtml(e.display_name)}">${escapeHtml(e.display_name)} (${escapeHtml(e.entity_type)})</option>`);
            }
        } catch (err) {
            $status.text(`Error loading entry: ${err.message}`);
        }
    })();

    $saveBtn.on('click', async () => {
        const contentVal = $content.val().trim();
        if (!contentVal) {
            $status.text('Content cannot be empty.');
            return;
        }
        $saveBtn.prop('disabled', true);
        $status.text(isNew ? 'Creating World Ledger entry...' : 'Saving changes to database...');
        try {
            const payload = {
                title: $title.val().trim(),
                content: contentVal,
                realm_id: $realm.val() ? Number($realm.val()) : null,
                fragment_type: $type.val(),
                story_arc: $arc.val().trim() || null,
                visibility: $vis.val(),
                trigger_keys: $keys.val(),
                priority: Number($prio.val()) || 100,
                is_active: $active.is(':checked') ? 1 : 0,
                is_constant: $const.is(':checked') ? 1 : 0,
                is_keyword_only: $kwOnly.is(':checked') ? 1 : 0,
                is_archived_arc: $archived.is(':checked') ? 1 : 0,
                parent_id: $parentId.val() ? Number($parentId.val()) : null,
                map_scale: $mapScale.val() || 'region',
                unit_meters: Number($unitMeters.val()) > 0 ? Number($unitMeters.val()) : 1.0,
                pos_x: Number($posX.val()) || 0,
                pos_y: Number($posY.val()) || 0,
                pos_z: Number($posZ.val()) || 0,
                show_on_map: $showOnMap.is(':checked') ? 1 : 0,
                entity_ids: linkedEntities.map(e => Number(e.entity_id)),
            };
            const url = isNew ? `${API_BASE}/fragments` : `${API_BASE}/fragments/${fragmentId}`;
            const method = isNew ? 'POST' : 'PUT';
            const res = await fetch(url, {
                method,
                headers: context.getRequestHeaders(),
                body: JSON.stringify(payload),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            if (typeof onDone === 'function') await onDone();
            closePopup();
        } catch (err) {
            $status.text(`Save failed: ${err.message}`);
            $saveBtn.prop('disabled', false);
        }
    });

    $delBtn.on('click', async () => {
        if (!deleteConfirmed) {
            deleteConfirmed = true;
            $delBtn.html('<i class="fa-solid fa-triangle-exclamation"></i> Confirm Delete');
            $status.text(`Click "Confirm Delete" again to permanently remove fragment #${fragmentId}.`);
            return;
        }
        $delBtn.prop('disabled', true);
        $status.text(`Deleting fragment #${fragmentId}...`);
        try {
            const res = await fetch(`${API_BASE}/fragments/${fragmentId}`, {
                method: 'DELETE',
                headers: context.getRequestHeaders(),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            if (typeof onDone === 'function') await onDone();
            closePopup();
        } catch (err) {
            $status.text(`Delete failed: ${err.message}`);
            $delBtn.prop('disabled', false);
        }
    });

    await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        okButton: 'Close',
    });
}

async function refreshToolkitBadge() {
    const context = SillyTavern.getContext();
    try {
        const res = await fetch(`${API_BASE}/fragments?fragment_type=toolkit&include_archived=0`, {
            headers: context.getRequestHeaders(),
        });
        if (!res.ok) return;
        const data = await res.json();
        const activeCount = (data.fragments || []).filter(f => f.is_active).length;
        $('#lodge_lore_toolkit_count').text(String(activeCount));
    } catch {
        // non-blocking
    }
}

async function openDirectorsToolkitModal() {
    const context = SillyTavern.getContext();
    const CORE_DEFAULT_TITLES = [
        'Dialogue & Thought Parsing',
        'Spatial awareness of locations',
        'Eliminate  dialog repetition',
        'Eliminate dialog repetition',
        'Toolkit Command: Stay on track',
    ];

    const $modal = $(`
        <div id="lodge-lore-toolkit-modal" class="lodge-lore-modal">
            <div class="lodge-lore-modal-toolbar">
                <input id="lodge_lore_tk_search" class="text_pole" type="text" placeholder="Filter directives by title or text..." />
                <button id="lodge_lore_tk_defaults" class="menu_button" type="button">
                    <i class="fa-solid fa-rotate-left"></i> Reset to Defaults
                </button>
                <button id="lodge_lore_tk_disable_all" class="menu_button" type="button">
                    <i class="fa-solid fa-power-off"></i> Disable All Overrides
                </button>
                <button id="lodge_lore_tk_new_btn" class="menu_button" type="button">
                    <i class="fa-solid fa-plus"></i> New Directive
                </button>
                <button id="lodge_lore_tk_copy_active" class="menu_button" type="button" title="Copy all active directives">
                    📋 Copy Active (<span id="lodge_lore_tk_copy_count">0</span>)
                </button>
                <div style="display:inline-flex;align-items:center;gap:4px;">
                    <select id="lodge_lore_tk_export_scope" class="text_pole" style="width:auto;padding:4px 8px;font-size:11.5px;" title="Choose which directives to export">
                        <option value="all">All (0)</option>
                        <option value="active">Active Only (0)</option>
                    </select>
                    <button id="lodge_lore_tk_export_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" title="Export toolkit directives as JSON">
                        <i class="fa-solid fa-file-export"></i> Export JSON
                    </button>
                </div>
                <button id="lodge_lore_tk_import_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" title="Import toolkit directives from JSON">
                    <i class="fa-solid fa-file-import"></i> Import JSON
                </button>
                <input id="lodge_lore_tk_import_file" type="file" accept=".json,application/json" style="display:none;" />
            </div>
            <div id="lodge_lore_tk_import_box" class="lodge-lore-wardrobe-card" style="display:none;">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                    <b id="lodge_lore_tk_import_title">Import Toolkit JSON</b>
                    <select id="lodge_lore_tk_import_mode" class="text_pole" style="width:auto;">
                        <option value="skip">Skip duplicates (safe)</option>
                        <option value="overwrite">Overwrite matching titles</option>
                        <option value="new">Import as new</option>
                    </select>
                </div>
                <div id="lodge_lore_tk_import_preview" style="font-size:12px;color:var(--nc-text-muted);margin:6px 0;">Select a valid nexcore-toolkit JSON file to preview changes.</div>
                <div class="lodge-lore-builder-actions" style="justify-content:flex-start;margin-top:0;gap:8px;">
                    <button id="lodge_lore_tk_import_confirm" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button" disabled>Confirm Import</button>
                    <button id="lodge_lore_tk_import_cancel" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button">Cancel</button>
                </div>
            </div>
            <div id="lodge_lore_tk_new_box" class="lodge-lore-wardrobe-card" style="display:none;">
                <div class="lodge-lore-wardrobe-row">
                    <input id="lodge_lore_tk_new_title" class="text_pole" type="text" placeholder="Directive title (e.g. Toolkit Command: Slow Burn)..." />
                </div>
                <textarea id="lodge_lore_tk_new_content" class="text_pole" rows="3" placeholder="Directive prose instructions..."></textarea>
                <div class="lodge-lore-builder-actions" style="justify-content:flex-start;margin-top:0;">
                    <button id="lodge_lore_tk_new_save" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button"><i class="fa-solid fa-floppy-disk"></i> Save Directive</button>
                </div>
            </div>
            <div id="lodge_lore_tk_status" class="lodge-lore-modal-status">Loading Director's Toolkit directives...</div>
            <div id="lodge_lore_tk_list" class="lodge-lore-tk-list"></div>
        </div>
    `);

    const $search = $modal.find('#lodge_lore_tk_search');
    const $status = $modal.find('#lodge_lore_tk_status');
    const $list = $modal.find('#lodge_lore_tk_list');
    let allToolkits = [];

    const copyTextWithFallback = async (text) => {
        const str = String(text || '');
        try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                await navigator.clipboard.writeText(str);
                return true;
            }
        } catch {
            // fall through to hidden textarea fallback
        }
        const ta = document.createElement('textarea');
        ta.value = str;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        let ok = false;
        try {
            ok = document.execCommand('copy');
        } finally {
            document.body.removeChild(ta);
        }
        return ok;
    };

    const flashCopyButton = ($btn, label) => {
        const origHtml = $btn.data('origHtml') || $btn.html();
        $btn.data('origHtml', origHtml);
        $btn.addClass('lodge-lore-tk-copied').text('✓ Copied!');
        if (typeof toastr !== 'undefined' && typeof toastr.success === 'function') {
            toastr.success(`Copied directive: ${label}`);
        }
        clearTimeout($btn.data('copyTimer'));
        const t = setTimeout(() => {
            $btn.removeClass('lodge-lore-tk-copied').html(origHtml);
        }, 1500);
        $btn.data('copyTimer', t);
    };

    const toggleFragment = async (fragmentId, isActive) => {
        const res = await fetch(`${API_BASE}/fragments/${fragmentId}/toggle`, {
            method: 'PATCH',
            headers: context.getRequestHeaders(),
            body: JSON.stringify({ is_active: isActive ? 1 : 0 }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
    };

    const renderList = () => {
        const q = $search.val().trim().toLowerCase();
        $list.empty();
        const filtered = allToolkits.filter(f => {
            if (!q) return true;
            return `${f.title || ''}\n${f.content || ''}`.toLowerCase().includes(q);
        });

        const activeTotal = allToolkits.filter(f => f.is_active).length;
        $('#lodge_lore_toolkit_count').text(String(activeTotal));
        $modal.find('#lodge_lore_tk_copy_count').text(String(activeTotal));
        $modal.find('#lodge_lore_tk_export_scope option[value="all"]').text(`All Directives (${allToolkits.length})`);
        $modal.find('#lodge_lore_tk_export_scope option[value="active"]').text(`Active Only (${activeTotal})`);
        $status.text(`Showing ${filtered.length} of ${allToolkits.length} toolkit directives (${activeTotal} active in <nexcore>).`);

        if (filtered.length === 0) {
            $list.append('<div class="lodge-lore-modal-status">No matching toolkit directives.</div>');
            return;
        }

        for (const frag of filtered) {
            const title = frag.title || '(untitled directive)';
            const summary = String(frag.content || '').replace(/\s+/g, ' ').trim();
            const preview = summary.length > 140 ? `${summary.slice(0, 140)}...` : summary;

            const $card = $(`
                <div class="lodge-lore-tk-card ${frag.is_active ? 'active' : ''}" data-id="${frag.fragment_id}">
                    <div class="lodge-lore-tk-header">
                        <span class="lodge-lore-tk-title">${escapeHtml(title)}</span>
                        <div class="lodge-lore-tk-actions">
                            <button type="button" class="menu_button lodge-lore-tk-copy" title="Copy full directive text">📋</button>
                            <button type="button" class="menu_button lodge-lore-tk-edit" title="Edit directive">
                                <i class="fa-solid fa-pen"></i>
                            </button>
                            <button type="button" class="menu_button lodge-lore-tk-del" title="Delete directive">
                                <i class="fa-solid fa-trash"></i>
                            </button>
                            <label class="lodge-lore-tk-switch" title="Toggle directive ON/OFF">
                                <input type="checkbox" class="lodge-lore-tk-chk" ${frag.is_active ? 'checked' : ''} />
                                <span class="lodge-lore-tk-slider"></span>
                            </label>
                        </div>
                    </div>
                    <div class="lodge-lore-tk-preview">${escapeHtml(preview)}</div>
                    <details>
                        <summary style="cursor:pointer;font-size:0.8em;color:var(--ll-accent);">View full directive</summary>
                        <div class="lodge-lore-tk-full-wrap">
                            <button type="button" class="menu_button lodge-lore-tk-copy-full" title="Copy full directive text">📋 Copy Directive</button>
                            <div class="lodge-lore-tk-full">${escapeHtml(frag.content || '')}</div>
                        </div>
                    </details>
                    <div class="lodge-lore-tk-edit-box" style="display:none;">
                        <label style="display:block;font-size:0.75em;opacity:0.75;margin-bottom:2px;">Title</label>
                        <input type="text" class="text_pole lodge-lore-tk-edit-title" value="${escapeHtml(frag.title || '')}" placeholder="Directive title (optional)..." style="margin-bottom:6px;width:100%;" />
                        <label style="display:block;font-size:0.75em;opacity:0.75;margin-bottom:2px;">Directive Content</label>
                        <textarea class="text_pole lodge-lore-tk-edit-content" rows="4" style="width:100%;margin-bottom:6px;">${escapeHtml(frag.content || '')}</textarea>
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--primary lodge-lore-tk-edit-save"><i class="fa-solid fa-floppy-disk"></i> Save Changes</button>
                    </div>
                </div>
            `);

            $card.find('.lodge-lore-tk-chk').on('change', async function () {
                const nextActive = $(this).is(':checked');
                $card.toggleClass('active', nextActive);
                try {
                    await toggleFragment(frag.fragment_id, nextActive);
                    frag.is_active = nextActive;
                    const cnt = allToolkits.filter(f => f.is_active).length;
                    $('#lodge_lore_toolkit_count').text(String(cnt));
                    $modal.find('#lodge_lore_tk_copy_count').text(String(cnt));
                    $status.text(`${nextActive ? 'Enabled' : 'Disabled'} "${title}" (${cnt} active).`);
                } catch (err) {
                    $(this).prop('checked', !nextActive);
                    $card.toggleClass('active', !nextActive);
                    $status.text(`Toggle failed: ${err.message}`);
                }
            });

            $card.find('.lodge-lore-tk-copy, .lodge-lore-tk-copy-full').on('click', async function (e) {
                e.stopPropagation();
                const ok = await copyTextWithFallback(frag.content || '');
                if (ok) {
                    flashCopyButton($(this), title);
                } else {
                    $status.text(`Clipboard copy failed for "${title}".`);
                }
            });

            $card.find('.lodge-lore-tk-edit').on('click', () => {
                $card.find('.lodge-lore-tk-edit-box').slideToggle(120);
            });

            $card.find('.lodge-lore-tk-del').on('click', async function () {
                if (!confirm(`Delete directive "${title}"? This cannot be undone.`)) return;
                $(this).prop('disabled', true);
                try {
                    const res = await fetch(`${API_BASE}/fragments/${frag.fragment_id}`, {
                        method: 'DELETE',
                        headers: context.getRequestHeaders(),
                    });
                    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
                    allToolkits = allToolkits.filter(f => f.fragment_id !== frag.fragment_id);
                    const cnt = allToolkits.filter(f => f.is_active).length;
                    $('#lodge_lore_toolkit_count').text(String(cnt));
                    $modal.find('#lodge_lore_tk_copy_count').text(String(cnt));
                    renderList();
                    $status.text(`Deleted "${title}".`);
                } catch (err) {
                    $status.text(`Delete failed: ${err.message}`);
                    $(this).prop('disabled', false);
                }
            });

            $card.find('.lodge-lore-tk-edit-save').on('click', async function () {
                const newTitle = $card.find('.lodge-lore-tk-edit-title').val().trim();
                const newContent = $card.find('.lodge-lore-tk-edit-content').val().trim();
                if (!newContent) return;
                $(this).prop('disabled', true);
                try {
                    await patchFragment(frag.fragment_id, { title: newTitle, content: newContent });
                    frag.title = newTitle || null;
                    frag.content = newContent;
                    renderList();
                    $status.text(`Saved "${newTitle || '(untitled directive)'}".`);
                } catch (err) {
                    $status.text(`Edit failed: ${err.message}`);
                    $(this).prop('disabled', false);
                }
            });

            $list.append($card);
        }
    };

    const reloadToolkits = async () => {
        $status.text('Loading Director\'s Toolkit directives...');
        try {
            const res = await fetch(`${API_BASE}/fragments?fragment_type=toolkit&include_archived=0`, {
                headers: context.getRequestHeaders(),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            allToolkits = (data.fragments || []).sort((a, b) => Number(b.is_active) - Number(a.is_active));
            renderList();
        } catch (err) {
            $status.text(`Failed to load directives: ${err.message}`);
        }
    };

    $search.on('input', renderList);
    $modal.find('#lodge_lore_tk_new_btn').on('click', () => $modal.find('#lodge_lore_tk_new_box').slideToggle(120));

    $modal.find('#lodge_lore_tk_copy_active').on('click', async function () {
        const activeDirectives = allToolkits.filter(f => f.is_active && String(f.content || '').trim());
        if (activeDirectives.length === 0) {
            $status.text('No active directives to copy.');
            return;
        }
        const combined = activeDirectives.map(f => String(f.content || '').trim()).join('\n\n');
        const ok = await copyTextWithFallback(combined);
        if (ok) {
            flashCopyButton($(this), `${activeDirectives.length} active directives`);
        } else {
            $status.text('Clipboard copy failed.');
        }
    });

    $modal.find('#lodge_lore_tk_new_save').on('click', async function () {
        const title = $modal.find('#lodge_lore_tk_new_title').val().trim();
        const content = $modal.find('#lodge_lore_tk_new_content').val().trim();
        if (!content) {
            $status.text('Directive content is required.');
            return;
        }
        $(this).prop('disabled', true);
        try {
            const res = await fetch(`${API_BASE}/upsert`, {
                method: 'POST',
                headers: context.getRequestHeaders(),
                body: JSON.stringify({
                    title: title || 'Custom Directive',
                    content,
                    fragment_type: 'toolkit',
                    is_active: 1,
                    is_constant: true,
                    visibility: 'public_lodge',
                }),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            $modal.find('#lodge_lore_tk_new_title, #lodge_lore_tk_new_content').val('');
            $modal.find('#lodge_lore_tk_new_box').slideUp(120);
            await reloadToolkits();
        } catch (err) {
            $status.text(`Save failed: ${err.message}`);
        } finally {
            $(this).prop('disabled', false);
        }
    });

    $modal.find('#lodge_lore_tk_defaults').on('click', async function () {
        $(this).prop('disabled', true);
        $status.text('Resetting directives to defaults...');
        try {
            for (const f of allToolkits) {
                const shouldBeActive = CORE_DEFAULT_TITLES.some(t => String(f.title || '').toLowerCase().includes(t.toLowerCase()));
                if (Boolean(f.is_active) !== shouldBeActive) {
                    await toggleFragment(f.fragment_id, shouldBeActive);
                    f.is_active = shouldBeActive;
                }
            }
            renderList();
        } catch (err) {
            $status.text(`Reset failed: ${err.message}`);
        } finally {
            $(this).prop('disabled', false);
        }
    });

    $modal.find('#lodge_lore_tk_disable_all').on('click', async function () {
        $(this).prop('disabled', true);
        $status.text('Disabling all toolkit overrides...');
        try {
            for (const f of allToolkits) {
                if (f.is_active) {
                    await toggleFragment(f.fragment_id, false);
                    f.is_active = false;
                }
            }
            renderList();
        } catch (err) {
            $status.text(`Disable all failed: ${err.message}`);
        } finally {
            $(this).prop('disabled', false);
        }
    });

    $modal.find('#lodge_lore_tk_export_btn').on('click', async function () {
        const $btn = $(this).prop('disabled', true);
        const scope = String($modal.find('#lodge_lore_tk_export_scope').val() || 'all');
        try {
            const res = await fetch(`${API_BASE}/toolkit/export?scope=${encodeURIComponent(scope)}`, {
                headers: context.getRequestHeaders(),
            });
            const data = await res.json();
            if (!res.ok || data.format !== 'nexcore-toolkit') {
                throw new Error(data.error || `HTTP ${res.status}`);
            }
            const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'nexcore-toolkit-export.json';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            $status.text(`Exported ${data.directives.length} toolkit directive(s) (${scope === 'active' ? 'Active Only' : 'All'}).`);
        } catch (err) {
            $status.text(`Export failed: ${err.message}`);
            if (typeof toastr !== 'undefined') toastr.error(`Export failed: ${err.message}`);
        } finally {
            $btn.prop('disabled', false);
        }
    });

    let pendingToolkitImport = null;
    const $importBox = $modal.find('#lodge_lore_tk_import_box');
    const $importFile = $modal.find('#lodge_lore_tk_import_file');
    const $importMode = $modal.find('#lodge_lore_tk_import_mode');
    const $importPrev = $modal.find('#lodge_lore_tk_import_preview');
    const $importConfirm = $modal.find('#lodge_lore_tk_import_confirm');

    const runImportPreview = async () => {
        if (!pendingToolkitImport) return;
        $importConfirm.prop('disabled', true);
        $importPrev.text('Checking duplicates against database...');
        try {
            const res = await fetch(`${API_BASE}/toolkit/import`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    directives: pendingToolkitImport.directives,
                    mode: $importMode.val(),
                    dryRun: true,
                }),
            });
            const d = await res.json();
            if (!res.ok || !d.ok) throw new Error(d.error || `HTTP ${res.status}`);
            $importPrev.html(
                `Ready to import <b>${d.total}</b> directive(s): <span style="color:var(--nc-success,#4ade80);"><b>${d.added}</b> added</span> &bull; <span style="color:#fbbf24;"><b>${d.updated}</b> updated</span> &bull; <span><b>${d.skipped}</b> skipped</span>.`
            );
            $importConfirm.prop('disabled', (d.added + d.updated) === 0);
        } catch (err) {
            $importPrev.css('color', 'var(--nc-danger,#f87171)').text(`Preview error: ${err.message}`);
        }
    };

    $modal.find('#lodge_lore_tk_import_btn').on('click', () => {
        $importFile.val('').trigger('click');
    });

    $importFile.on('change', async function () {
        const file = this.files?.[0];
        if (!file) return;
        try {
            const raw = await file.text();
            const parsed = JSON.parse(raw);
            if (!parsed || parsed.format !== 'nexcore-toolkit' || !Array.isArray(parsed.directives) || parsed.directives.length === 0) {
                throw new Error('Invalid file: expected format "nexcore-toolkit" with a non-empty directives array.');
            }
            pendingToolkitImport = parsed;
            $modal.find('#lodge_lore_tk_import_title').text(`Import "${file.name}" (${parsed.directives.length} directives)`);
            $importPrev.css('color', 'var(--nc-text-muted)');
            $importBox.slideDown(120);
            await runImportPreview();
        } catch (err) {
            pendingToolkitImport = null;
            $importBox.slideUp(100);
            $status.text(`Import error: ${err.message}`);
            if (typeof toastr !== 'undefined') toastr.error(`Import error: ${err.message}`);
        }
    });

    $importMode.on('change', runImportPreview);
    $modal.find('#lodge_lore_tk_import_cancel').on('click', () => {
        pendingToolkitImport = null;
        $importBox.slideUp(120);
    });

    $importConfirm.on('click', async function () {
        if (!pendingToolkitImport) return;
        const $btn = $(this).prop('disabled', true);
        try {
            const res = await fetch(`${API_BASE}/toolkit/import`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    directives: pendingToolkitImport.directives,
                    mode: $importMode.val(),
                    dryRun: false,
                }),
            });
            const d = await res.json();
            if (!res.ok || !d.ok) throw new Error(d.error || `HTTP ${res.status}`);
            pendingToolkitImport = null;
            $importBox.slideUp(120);
            await reloadToolkits();
            const msg = `Imported toolkit JSON: ${d.added} added, ${d.updated} updated, ${d.skipped} skipped.`;
            $status.text(msg);
            if (typeof toastr !== 'undefined') toastr.success(msg);
        } catch (err) {
            $importPrev.css('color', 'var(--nc-danger,#f87171)').text(`Import failed: ${err.message}`);
            $btn.prop('disabled', false);
        }
    });

    reloadToolkits();

    await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        okButton: 'Close',
    });
}

async function openVertexWireModal() {
    const context = SillyTavern.getContext();
    const $modal = $(`
        <div id="lodge-lore-vertex-wire-modal" class="lodge-lore-modal">
            <div class="lodge-lore-modal-toolbar" style="justify-content:space-between;">
                <span style="font-weight:600;">Vertex AI Wire Log (Last 10 Calls)</span>
                <button id="ll_vw_refresh" class="menu_button" type="button"><i class="fa-solid fa-rotate"></i> Refresh</button>
            </div>
            <div id="ll_vw_status" class="lodge-lore-modal-status">Loading recent Vertex AI wire calls...</div>
            <div style="display:grid;grid-template-columns:1fr 1.3fr;gap:10px;max-height:62vh;">
                <div id="ll_vw_list" style="display:flex;flex-direction:column;gap:6px;overflow-y:auto;padding-right:4px;"></div>
                <pre id="ll_vw_payload" class="lodge-lore-output" style="margin:0;overflow:auto;max-height:60vh;font-size:0.8em;white-space:pre-wrap;word-break:break-word;">Click any call on the left to inspect its full wire payload and response.</pre>
            </div>
        </div>
    `);

    const $status = $modal.find('#ll_vw_status');
    const $list = $modal.find('#ll_vw_list');
    const $payload = $modal.find('#ll_vw_payload');

    const loadRecent = async () => {
        $status.text('Loading recent Vertex AI wire calls...');
        try {
            const res = await fetch(`${API_BASE}/debug/vertex-wire`, { headers: context.getRequestHeaders() });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            $list.empty();
            const recent = Array.isArray(data.recent) ? data.recent : [];
            if (recent.length === 0) {
                $list.append('<div style="opacity:0.7;padding:8px;">No Vertex AI wire calls logged yet.</div>');
            } else {
                for (const item of recent) {
                    const badgeColor = item.blocked ? '#ef4444' : '#22c55e';
                    const badgeText = item.blocked ? `BLOCKED (${escapeHtml(item.blockReason || 'BLOCKED')})` : 'OK';
                    const $row = $(`
                        <div class="lodge-lore-wardrobe-card" style="cursor:pointer;font-size:0.82em;display:flex;flex-direction:column;gap:3px;">
                            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                                <strong>${escapeHtml(item.callerSource || 'unknown')} (:${escapeHtml(String(item.instancePort || '?'))})</strong>
                                <span style="padding:1px 6px;border-radius:4px;background:${badgeColor};color:#111;font-weight:700;font-size:0.85em;">${badgeText}</span>
                            </div>
                            <div style="opacity:0.85;">${escapeHtml(item.model || '')} · msgs: ${Number(item.messageCount || 0)} · est tokens: ${Number(item.totalEstimatedTokens || 0)}</div>
                            <div style="opacity:0.65;font-size:0.9em;">${escapeHtml(item.timestamp || '')}</div>
                        </div>
                    `);
                    $row.on('click', async () => {
                        $payload.text(`Loading ${item.fileName}...`);
                        try {
                            const r = await fetch(`${API_BASE}/debug/vertex-wire/${encodeURIComponent(item.fileName)}`, {
                                headers: context.getRequestHeaders(),
                            });
                            const d = await r.json();
                            $payload.text(JSON.stringify(d.payload || d, null, 2));
                        } catch (err) {
                            $payload.text(`Error loading payload: ${err.message}`);
                        }
                    });
                    $list.append($row);
                }
            }
            $status.text(`Debug: ${data.enabled ? 'ON' : 'OFF'} · Showing ${recent.length} call(s) from ${data.logDir || 'vertex-wire'}`);
        } catch (err) {
            $status.text(`Error loading wire logs: ${err.message}`);
        }
    };

    $modal.find('#ll_vw_refresh').on('click', loadRecent);
    loadRecent();

    await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        okButton: 'Close',
    });
}

async function openDbHygieneModal(onDone = null) {
    const context = SillyTavern.getContext();
    const $modal = $(`
        <div id="lodge-lore-hygiene-modal" class="lodge-lore-modal">
            <div class="lodge-lore-modal-toolbar" style="justify-content:space-between;">
                <div style="display:flex;gap:8px;flex-wrap:wrap;">
                    <button id="ll_hyg_tab_dups" class="menu_button lodge-lore-btn-primary" type="button">Duplicate Entities</button>
                    <button id="ll_hyg_tab_bleed" class="menu_button" type="button">Cross-Realm Tag Bleed</button>
                    <button id="ll_hyg_tab_kb_clean" class="menu_button" type="button">Smart 80/20 Dedupe &amp; Classify</button>
                </div>
                <button id="ll_hyg_rescan" class="menu_button" type="button"><i class="fa-solid fa-rotate"></i> Re-Scan (Dry Run)</button>
            </div>

            <div id="ll_hyg_status" class="lodge-lore-modal-status">Running dry-run audit...</div>

            <div id="ll_hyg_panel_dups" style="display:flex;flex-direction:column;gap:10px;flex:1 1 auto;min-height:0;overflow:hidden;">
                <div style="flex-shrink:0;display:flex;flex-wrap:wrap;gap:12px;justify-content:space-between;align-items:center;padding:10px 14px;border:1px solid var(--nc-border,#333);border-radius:8px;background:rgba(255,255,255,0.03);">
                    <span id="ll_hyg_dups_summary" style="font-size:13px;color:var(--nc-text,#eee);font-weight:600;"></span>
                    <div style="display:flex;gap:8px;flex-wrap:wrap;flex-shrink:0;align-items:center;">
                        <button id="ll_hyg_dups_view_ignored" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" style="width:auto;min-width:fit-content;padding:6px 14px;font-size:12.5px;white-space:nowrap;flex-shrink:0;">Ignored (0)</button>
                        <button id="ll_hyg_merge_btn" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button" disabled style="width:auto;min-width:fit-content;padding:6px 14px;font-size:12.5px;white-space:nowrap;flex-shrink:0;">Merge Selected Duplicates</button>
                    </div>
                </div>
                <div id="ll_hyg_dups_ignored_drawer" style="display:none;flex-shrink:0;padding:10px 14px;border:1px solid var(--nc-border,#444);border-radius:8px;background:rgba(0,0,0,0.32);max-height:26vh;overflow-y:auto;"></div>
                <div id="ll_hyg_dups_list" style="display:block;flex:1 1 auto;min-height:0;overflow-y:auto;padding-right:4px;"></div>
            </div>

            <div id="ll_hyg_panel_bleed" style="display:none;flex-direction:column;gap:10px;flex:1 1 auto;min-height:0;overflow:hidden;">
                <div style="flex-shrink:0;display:flex;flex-wrap:wrap;gap:12px;justify-content:space-between;align-items:center;padding:10px 14px;border:1px solid var(--nc-border,#333);border-radius:8px;background:rgba(255,255,255,0.03);">
                    <div style="display:flex;flex-direction:column;gap:4px;">
                        <span id="ll_hyg_bleed_summary" style="font-size:13px;color:var(--nc-text,#eee);font-weight:600;"></span>
                        <span style="font-size:12px;color:var(--nc-text-muted,#aaa);">Click any entity row to inspect sample cross-realm links before purging.</span>
                    </div>
                    <div style="display:flex;gap:8px;flex-wrap:wrap;flex-shrink:0;align-items:center;padding-right:2px;">
                        <select id="ll_hyg_bleed_filter" class="text_pole" style="width:auto;min-width:165px;margin:0;font-size:12.5px;" title="Filter entity rows &amp; sample inspector">
                            <option value="all">Filter: All Mismatches</option>
                            <option value="unmentioned">Unmentioned Only</option>
                            <option value="mentioned">Mentioned Crossovers</option>
                        </select>
                        <button id="ll_hyg_archive_unmentioned" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button" disabled style="width:auto;min-width:fit-content;padding:6px 14px;font-size:12.5px;white-space:nowrap;flex-shrink:0;" title="Move unmentioned cross-realm links to archive (preserves original realms, 100% reversible)">Archive Unmentioned (0)</button>
                        <button id="ll_hyg_view_archived" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" style="width:auto;min-width:fit-content;padding:6px 14px;font-size:12.5px;white-space:nowrap;flex-shrink:0;" title="View or restore archived cross-realm links">Archived (0)</button>
                        <button id="ll_hyg_bleed_view_hidden" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" style="width:auto;min-width:fit-content;padding:6px 14px;font-size:12.5px;white-space:nowrap;flex-shrink:0;" title="View or restore hidden cross-realm entities and links">Hidden (0)</button>
                        <button id="ll_hyg_purge_unmentioned" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" disabled style="width:auto;min-width:fit-content;padding:6px 14px;font-size:12.5px;white-space:nowrap;flex-shrink:0;">Purge Unmentioned (0)</button>
                        <button id="ll_hyg_purge_all" class="menu_button nexcore-action-btn nexcore-action-btn--danger" type="button" disabled style="width:auto;min-width:fit-content;padding:6px 14px;font-size:12.5px;white-space:nowrap;flex-shrink:0;">Purge All (0)</button>
                    </div>
                </div>
                <div id="ll_hyg_archived_drawer" style="display:none;flex-shrink:0;padding:10px 14px;border:1px solid var(--nc-border,#444);border-radius:8px;background:rgba(0,0,0,0.32);max-height:28vh;overflow-y:auto;"></div>
                <div id="ll_hyg_bleed_hidden_drawer" style="display:none;flex-shrink:0;padding:10px 14px;border:1px solid var(--nc-border,#444);border-radius:8px;background:rgba(0,0,0,0.32);max-height:28vh;overflow-y:auto;"></div>
                <div id="ll_hyg_bleed_list" style="display:block;flex:1 1 auto;min-height:0;overflow-y:auto;padding-right:4px;"></div>
            </div>

            <div id="ll_hyg_panel_kb_clean" style="display:none;flex-direction:column;gap:10px;flex:1 1 auto;min-height:0;overflow:hidden;">
                <div style="display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:center;">
                    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                        <select id="ll_hyg_kb_realm" class="text_pole" style="width:auto;min-width:170px;">
                            <option value="">All Realms</option>
                        </select>
                        <button id="ll_hyg_kb_preview_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button">Dry Run Preview</button>
                    </div>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;">
                        <button id="ll_hyg_kb_domain_preview_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button">Classify Lore Domains (Dry Run)</button>
                        <button id="ll_hyg_kb_domain_apply_btn" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button" disabled>Apply Domains</button>
                        <button id="ll_hyg_kb_apply_btn" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button" disabled>Apply (Archive Dupes &amp; Reclassify)</button>
                        <button id="ll_hyg_smart_view_hidden" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" style="width:auto;min-width:fit-content;padding:6px 14px;font-size:12.5px;white-space:nowrap;flex-shrink:0;">Hidden (0)</button>
                    </div>
                </div>
                <div id="ll_hyg_kb_clean_summary" style="font-size:0.9em;opacity:0.85;">Click "Dry Run Preview" to scan for 80/20 near-duplicates and mis-typed Scene Memories.</div>
                <div id="ll_hyg_smart_hidden_drawer" style="display:none;flex-shrink:0;padding:10px 14px;border:1px solid var(--nc-border,#444);border-radius:8px;background:rgba(0,0,0,0.32);max-height:26vh;overflow-y:auto;"></div>
                <div id="ll_hyg_kb_clean_list" style="display:block;flex:1 1 auto;min-height:0;overflow-y:auto;padding-right:4px;"></div>
            </div>
        </div>
    `);

    const $status = $modal.find('#ll_hyg_status');
    const $tabDups = $modal.find('#ll_hyg_tab_dups');
    const $tabBleed = $modal.find('#ll_hyg_tab_bleed');
    const $tabKbClean = $modal.find('#ll_hyg_tab_kb_clean');
    const $panelDups = $modal.find('#ll_hyg_panel_dups');
    const $panelBleed = $modal.find('#ll_hyg_panel_bleed');
    const $panelKbClean = $modal.find('#ll_hyg_panel_kb_clean');
    const $kbRealmSel = $modal.find('#ll_hyg_kb_realm');
    const $kbPreviewBtn = $modal.find('#ll_hyg_kb_preview_btn');
    const $kbApplyBtn = $modal.find('#ll_hyg_kb_apply_btn');
    const $kbCleanSummary = $modal.find('#ll_hyg_kb_clean_summary');
    const $kbCleanList = $modal.find('#ll_hyg_kb_clean_list');
    const $dupsList = $modal.find('#ll_hyg_dups_list');
    const $bleedList = $modal.find('#ll_hyg_bleed_list');
    const $mergeBtn = $modal.find('#ll_hyg_merge_btn');
    const $purgeUnmBtn = $modal.find('#ll_hyg_purge_unmentioned');
    const $purgeAllBtn = $modal.find('#ll_hyg_purge_all');

    $tabDups.on('click', () => {
        $tabDups.addClass('lodge-lore-btn-primary');
        $tabBleed.removeClass('lodge-lore-btn-primary');
        $tabKbClean.removeClass('lodge-lore-btn-primary');
        $panelDups.css('display', 'flex');
        $panelBleed.hide();
        $panelKbClean.hide();
    });
    $tabBleed.on('click', () => {
        $tabBleed.addClass('lodge-lore-btn-primary');
        $tabDups.removeClass('lodge-lore-btn-primary');
        $tabKbClean.removeClass('lodge-lore-btn-primary');
        $panelBleed.css('display', 'flex');
        $panelDups.hide();
        $panelKbClean.hide();
    });
    $tabKbClean.on('click', () => {
        $tabKbClean.addClass('lodge-lore-btn-primary');
        $tabDups.removeClass('lodge-lore-btn-primary');
        $tabBleed.removeClass('lodge-lore-btn-primary');
        $panelKbClean.css('display', 'flex');
        $panelDups.hide();
        $panelBleed.hide();
    });

    fetchRealms().then(rData => {
        for (const r of (rData?.realms || [])) {
            if (r.realm_slug === 'ALL') continue;
            $kbRealmSel.append(`<option value="${r.realm_id}">${escapeHtml(r.realm_name)}</option>`);
        }
    }).catch(() => {});

    const runKbClean = async (dryRun) => {
        $kbPreviewBtn.prop('disabled', true);
        $kbApplyBtn.prop('disabled', true);
        $kbCleanSummary.text(dryRun ? 'Scanning World Ledger (80/20 similarity & type classifier)...' : 'Applying soft-archive & reclassification...');
        try {
            const rawRid = $kbRealmSel.val();
            const res = await fetch(`${API_BASE}/fragments/hygiene-auto-clean`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    realm_id: rawRid ? Number(rawRid) : null,
                    similarity_threshold: 0.80,
                    dry_run: dryRun,
                    actions: ['dedupe', 'reclassify'],
                }),
            });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            $kbCleanList.empty();
            if (dryRun) {
                const s = d.summary || {};
                $kbCleanSummary.text(`Scanned ${s.scanned || 0} entries: ${s.duplicate_clusters || 0} duplicate cluster(s) (${s.duplicates_to_archive || 0} to archive), ${s.reclassified_count || 0} to reclassify (WORLD -> MEMORY).`);
                for (const cl of (d.duplicates || [])) {
                    const losersHtml = (cl.archive || []).map(l => `<li>Archive #${l.fragment_id} ${escapeHtml(l.title)} (${Math.round((l.similarity || 0.8) * 100)}%)</li>`).join('');
                    $kbCleanList.append(`<div class="lodge-lore-wardrobe-card" style="display:flex;flex-direction:row;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:8px;padding:9px 12px;border:1px solid var(--nc-border,#333);border-radius:8px;font-size:12.5px;"><div><div><strong>Winner #${cl.winner.fragment_id}</strong> ${escapeHtml(cl.winner.title)}</div><ul style="margin:4px 0 0 18px;">${losersHtml}</ul></div><button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary ll-hyg-hide-smart-btn" data-key="cluster:${cl.winner.fragment_id}" data-label="Cluster #${cl.winner.fragment_id} ${escapeHtml(cl.winner.title)}" style="width:auto;padding:4px 10px;font-size:11.5px;white-space:nowrap;flex-shrink:0;">Hide</button></div>`);
                }
                for (const rc of (d.reclassifications || []).slice(0, 50)) {
                    $kbCleanList.append(`<div class="lodge-lore-wardrobe-card" style="display:flex;flex-direction:row;justify-content:space-between;align-items:center;gap:10px;margin-bottom:8px;padding:8px 12px;border:1px solid var(--nc-border,#333);border-radius:8px;font-size:12.5px;"><span>Reclassify <strong>#${rc.fragment_id}</strong> ${escapeHtml(rc.title)}: <code>WORLD</code> &rarr; <code>MEMORY</code></span><button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary ll-hyg-hide-smart-btn" data-key="reclass:${rc.fragment_id}" data-label="Reclassify #${rc.fragment_id} ${escapeHtml(rc.title)}" style="width:auto;padding:4px 10px;font-size:11.5px;white-space:nowrap;flex-shrink:0;">Hide</button></div>`);
                }
                $kbApplyBtn.prop('disabled', ((s.duplicates_to_archive || 0) + (s.reclassified_count || 0)) === 0);
            } else {
                $kbCleanSummary.text(`Applied: archived ${d.archived_duplicates || 0} duplicate(s), reclassified ${d.reclassified || 0} entry/entries.`);
                toastr.success(`Archived ${d.archived_duplicates || 0} duplicates & reclassified ${d.reclassified || 0} entries.`);
                if (typeof onDone === 'function') await onDone();
            }
        } catch (err) {
            $kbCleanSummary.text(`Auto-clean error: ${err.message}`);
            toastr.error(`Auto-clean failed: ${err.message}`);
        } finally {
            $kbPreviewBtn.prop('disabled', false);
        }
    };
    $kbPreviewBtn.on('click', () => runKbClean(true));
    $kbApplyBtn.on('click', () => runKbClean(false));

    const $domPreviewBtn = $modal.find('#ll_hyg_kb_domain_preview_btn');
    const $domApplyBtn = $modal.find('#ll_hyg_kb_domain_apply_btn');
    const runDomainClassify = async (dryRun) => {
        $domPreviewBtn.prop('disabled', true);
        $domApplyBtn.prop('disabled', true);
        $kbCleanSummary.text(dryRun ? 'Scanning World Lore entries for Location, Wardrobe & Character domains...' : 'Applying domain classifications...');
        try {
            const rawRid = $kbRealmSel.val();
            const res = await fetch(`${API_BASE}/fragments/classify-domains`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ realm_id: rawRid ? Number(rawRid) : null, dry_run: dryRun }),
            });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            $kbCleanList.empty();
            if (dryRun) {
                const c = d.counts || {};
                $kbCleanSummary.text(`Scanned ${d.total_scanned || 0} World Lore entries: ${c.location || 0} Location, ${c.wardrobe || 0} Wardrobe, ${c.character_lore || 0} Character Lore, ${c.world_lore || 0} remaining World Lore.`);
                for (const key of ['location', 'wardrobe', 'character_lore']) {
                    for (const item of (d.samples?.[key] || [])) {
                        $kbCleanList.append(`<div class="lodge-lore-wardrobe-card" style="display:flex;flex-direction:row;justify-content:space-between;align-items:center;gap:10px;margin-bottom:8px;padding:8px 12px;border:1px solid var(--nc-border,#333);border-radius:8px;font-size:12.5px;"><span><strong>#${item.fragment_id}</strong> ${escapeHtml(item.title)} &rarr; <code>${key}</code></span><button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary ll-hyg-hide-smart-btn" data-key="domain:${item.fragment_id}" data-label="Domain #${item.fragment_id} ${escapeHtml(item.title)} (${key})" style="width:auto;padding:4px 10px;font-size:11.5px;white-space:nowrap;flex-shrink:0;">Hide</button></div>`);
                    }
                }
                $domApplyBtn.prop('disabled', ((c.location || 0) + (c.wardrobe || 0) + (c.character_lore || 0)) === 0);
            } else {
                const u = d.updated || {};
                $kbCleanSummary.text(`Domain classification applied: ${u.location || 0} Location, ${u.wardrobe || 0} Wardrobe, ${u.character_lore || 0} Character Lore (${u.total || 0} total).`);
                toastr.success(`Classified ${u.total || 0} entries into Location/Wardrobe/Character domains.`);
                if (typeof onDone === 'function') await onDone();
            }
        } catch (err) {
            $kbCleanSummary.text(`Domain classification error: ${err.message}`);
            toastr.error(`Domain classification failed: ${err.message}`);
        } finally {
            $domPreviewBtn.prop('disabled', false);
        }
    };
    $domPreviewBtn.on('click', () => runDomainClassify(true));
    $domApplyBtn.on('click', () => runDomainClassify(false));

    const safeHygieneJson = async (res, label) => {
        const text = await res.text();
        let data = null;
        try {
            data = text ? JSON.parse(text) : null;
        } catch {
            const snippet = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
            throw new Error(`${label} returned non-JSON (HTTP ${res.status}): ${snippet || '<empty>'}`);
        }
        if (!res.ok || (data && data.ok === false)) {
            throw new Error(data?.error || `${label} failed (HTTP ${res.status})`);
        }
        return data || {};
    };

    const runDryRuns = async () => {
        $status.text('Running dry-run audit...');
        try {
            const reqHeaders = { ...context.getRequestHeaders(), 'Content-Type': 'application/json' };
            const [dupRes, bleedRes] = await Promise.all([
                fetch(`${API_BASE}/entities/merge-duplicates`, {
                    method: 'POST',
                    headers: reqHeaders,
                    body: JSON.stringify({ dryRun: true }),
                }),
                fetch(`${API_BASE}/fragments/audit-estates`, {
                    method: 'POST',
                    headers: reqHeaders,
                    body: JSON.stringify({ dryRun: true }),
                }),
            ]);
            const dupData = await safeHygieneJson(dupRes, 'Duplicate entities audit');
            const bleedData = await safeHygieneJson(bleedRes, 'Cross-realm bleed audit');

            const groups = dupData.duplicateGroups || [];
            const ignoredGroups = dupData.ignoredGroups || [];
            $modal.find('#ll_hyg_dups_summary').text(`Found ${groups.length} duplicate group(s) (${dupData.totalDuplicateRows || 0} extra row(s)).`);
            $modal.find('#ll_hyg_dups_view_ignored').text(`Ignored (${ignoredGroups.length})`);
            const $ignDrawer = $modal.find('#ll_hyg_dups_ignored_drawer');
            if (ignoredGroups.length) {
                const ignRowsHtml = ignoredGroups.map(ig => `
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:6px 0;border-bottom:1px solid rgba(255,255,255,0.06);font-size:12.5px;">
                        <span><strong>#${ig.canonical_id} ${escapeHtml(ig.canonical_name || ig.stem)}</strong> <span style="opacity:0.75;">&harr; ${escapeHtml(ig.ignored_names || '')}</span></span>
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary ll-hyg-unignore-btn" data-stem="${escapeHtml(ig.stem)}" style="width:auto;padding:4px 10px;font-size:11.5px;white-space:nowrap;flex-shrink:0;">Restore</button>
                    </div>`).join('');
                $ignDrawer.html(`
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
                        <strong style="font-size:12.5px;">Ignored Duplicate Pairs (${ignoredGroups.length})</strong>
                        <button id="ll_hyg_unignore_all_btn" type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" style="width:auto;padding:4px 10px;font-size:11.5px;white-space:nowrap;">Restore All</button>
                    </div>
                    ${ignRowsHtml}
                `);
            } else {
                $ignDrawer.html('<div style="font-size:12.5px;opacity:0.75;">No ignored duplicate entity pairs.</div>');
            }

            $dupsList.empty();
            if (groups.length === 0) {
                $dupsList.append('<div style="opacity:0.7;padding:8px;">No duplicate entity groups detected.</div>');
            } else {
                for (const g of groups) {
                    const dupNames = g.duplicates.map(d => `#${d.entity_id} ${d.display_name} (${d.outfit_count} outfits, ${d.fragment_count} links)`).join(', ');
                    const dupIdsJson = JSON.stringify(g.duplicates.map(d => d.entity_id));
                    $dupsList.append(`
                        <div class="lodge-lore-wardrobe-card" style="display:flex;flex-direction:row;justify-content:space-between;align-items:center;gap:12px;margin-bottom:8px;padding:10px 12px;border:1px solid var(--nc-border,#333);border-radius:8px;background:rgba(255,255,255,0.025);">
                            <label style="display:flex;flex-direction:row;align-items:flex-start;gap:10px;cursor:pointer;flex:1 1 auto;margin:0;">
                                <input type="checkbox" class="ll-hyg-dup-chk" value="${g.canonical.entity_id}" checked style="margin-top:3px;flex-shrink:0;" />
                                <div style="font-size:13px;line-height:1.45;">
                                    <div><strong style="color:#4ade80;">Keep:</strong> #${g.canonical.entity_id} ${escapeHtml(g.canonical.display_name)} <span style="opacity:0.8;">(${g.canonical.outfit_count} outfits, ${g.canonical.fragment_count} links)</span></div>
                                    <div style="opacity:0.88;"><strong style="color:#f87171;">Merge &amp; Delete:</strong> ${escapeHtml(dupNames)}</div>
                                </div>
                            </label>
                            <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary ll-hyg-ignore-btn"
                                data-stem="${escapeHtml(g.stem || '')}"
                                data-canon-id="${g.canonical.entity_id}"
                                data-canon-name="${escapeHtml(g.canonical.display_name)}"
                                data-dup-ids="${escapeHtml(dupIdsJson)}"
                                data-dup-names="${escapeHtml(dupNames)}"
                                style="width:auto;min-width:fit-content;padding:5px 12px;font-size:12px;white-space:nowrap;flex-shrink:0;"
                                title="Hide this pair from Duplicate Entities without merging or deleting">Ignore / Hide</button>
                        </div>
                    `);
                }
            }
            $mergeBtn.prop('disabled', groups.length === 0);

            $modal.find('#ll_hyg_bleed_summary').text(
                `Mismatches: ${bleedData.totalMismatches || 0} total (${bleedData.unmentionedMismatches || 0} unmentioned, ${bleedData.mentionedCrossovers || 0} mentioned crossovers) across ${bleedData.affectedFragmentsCount || 0} fragment(s).`,
            );
            const renderBleedOffenders = () => {
                const mFilter = String($modal.find('#ll_hyg_bleed_filter').val() || 'all');
                $bleedList.empty();
                const baseList = mFilter === 'unmentioned'
                    ? (bleedData.unmentionedOffenders || (bleedData.topOffendersByEntity || []).filter(o => Number(o.unmentioned || 0) > 0))
                    : (bleedData.topOffendersByEntity || []);
                const filtered = baseList.filter(off => {
                    if (mFilter === 'unmentioned') return Number(off.unmentioned || 0) > 0;
                    if (mFilter === 'mentioned') return (Number(off.total || 0) - Number(off.unmentioned || 0)) > 0;
                    return true;
                });
                if (filtered.length === 0) {
                    $bleedList.append('<div style="opacity:0.7;padding:8px;">No cross-realm tag bleed matching this filter.</div>');
                    return;
                }
                for (const off of filtered) {
                    const $wrap = $(`
                        <div class="nc-hyg-bleed-item" style="margin-bottom:8px;border:1px solid var(--nc-border,#333);border-radius:8px;background:rgba(255,255,255,0.025);overflow:hidden;">
                            <div class="nc-hyg-bleed-row" data-entity-id="${off.entity_id}" style="display:flex;flex-direction:row;justify-content:space-between;align-items:center;gap:12px;padding:10px 14px;font-size:13px;line-height:1.4;cursor:pointer;">
                                <span><span class="nc-hyg-chev" style="display:inline-block;width:16px;opacity:0.8;">&#9656;</span><strong>${escapeHtml(off.entity_name)}</strong> <span style="opacity:0.72;">(#${off.entity_id})</span></span>
                                <span style="display:inline-flex;align-items:center;gap:8px;flex-shrink:0;">
                                    <span style="padding:3px 10px;border-radius:999px;font-size:12px;background:rgba(255,180,80,0.12);border:1px solid rgba(255,180,80,0.3);color:#ffd180;white-space:nowrap;">${off.unmentioned} unmentioned / ${off.total} total</span>
                                    <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary ll-hyg-hide-bleed-ent-btn" data-entity-id="${off.entity_id}" data-entity-name="${escapeHtml(off.entity_name)}" style="width:auto;padding:3px 10px;font-size:11.5px;white-space:nowrap;" title="Hide this entity from Cross-Realm Tag Bleed without modifying data">Hide</button>
                                </span>
                            </div>
                            <div class="nc-hyg-bleed-detail" style="display:none;border-top:1px solid rgba(255,255,255,0.08);padding:10px 14px;background:rgba(0,0,0,0.3);font-size:12.5px;line-height:1.45;"></div>
                        </div>
                    `);
                    $bleedList.append($wrap);
                }
            };
            renderBleedOffenders();
            $modal.off('change.ncBleedFilter').on('change.ncBleedFilter', '#ll_hyg_bleed_filter', renderBleedOffenders);
            $modal.off('click.ncBleedRow').on('click.ncBleedRow', '.nc-hyg-bleed-row', async function () {
                const $row = $(this);
                const $detail = $row.siblings('.nc-hyg-bleed-detail');
                const $chev = $row.find('.nc-hyg-chev');
                if ($detail.is(':visible')) {
                    $detail.hide();
                    $chev.html('&#9656;');
                    return;
                }
                $detail.show().html('<div style="opacity:0.75;">Loading sample links...</div>');
                $chev.html('&#9662;');
                try {
                    const entityId = Number($row.data('entity-id'));
                    const mFilter = String($modal.find('#ll_hyg_bleed_filter').val() || 'all');
                    const sampleRes = await fetch(`${API_BASE}/fragments/audit-estates`, {
                        method: 'POST',
                        headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                        body: JSON.stringify({ dryRun: true, entity_id: entityId, mention_filter: mFilter }),
                    });
                    const sd = await safeHygieneJson(sampleRes, 'Entity sample audit');
                    const rows = sd.sampleRows || [];
                    if (!rows.length) {
                        $detail.html('<div style="opacity:0.75;">No sample rows for this filter.</div>');
                        return;
                    }
                    const itemsHtml = rows.slice(0, 25).map(r => {
                        const badge = r.is_mentioned
                            ? '<span style="padding:1px 6px;border-radius:4px;background:rgba(96,165,250,0.16);color:#93c5fd;border:1px solid rgba(96,165,250,0.35);white-space:nowrap;">MENTIONED CROSSOVER</span>'
                            : '<span style="padding:1px 6px;border-radius:4px;background:rgba(248,113,113,0.16);color:#fca5a5;border:1px solid rgba(248,113,113,0.35);white-space:nowrap;">UNMENTIONED</span>';
                        return `
                            <div style="padding:6px 0;border-bottom:1px solid rgba(255,255,255,0.06);">
                                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                                    <span><strong>#${r.fragment_id}</strong> ${escapeHtml(r.frag_title || '(untitled)')} <span style="opacity:0.65;font-size:11.5px;">[${escapeHtml(r.frag_type || 'world_lore')}]</span></span>
                                    <span style="display:inline-flex;align-items:center;gap:6px;">
                                        ${badge}
                                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary ll-hyg-hide-bleed-link-btn"
                                            data-frag-id="${r.fragment_id}"
                                            data-entity-id="${r.entity_id}"
                                            data-role="${escapeHtml(r.relation_role || 'mentioned')}"
                                            data-frag-title="${escapeHtml(r.frag_title || '')}"
                                            data-entity-name="${escapeHtml(r.entity_name || '')}"
                                            data-frag-realm="${escapeHtml(r.frag_realm_name || '')}"
                                            data-ent-realm="${escapeHtml(r.entity_home_realm_name || '')}"
                                            style="width:auto;padding:2px 8px;font-size:11px;white-space:nowrap;">Hide Link</button>
                                    </span>
                                </div>
                                <div style="opacity:0.8;margin-top:2px;">Fragment Realm: <b>${escapeHtml(r.frag_realm_name || '')}</b> &bull; Entity Home Realm: <b>${escapeHtml(r.entity_home_realm_name || '')}</b></div>
                                <div style="opacity:0.72;margin-top:2px;">${escapeHtml(r.frag_snippet || '')}</div>
                            </div>`;
                    }).join('');
                    $detail.html(`<div style="margin-bottom:4px;opacity:0.85;">Showing ${Math.min(25, rows.length)} of ${sd.filteredCount || rows.length} matching links:</div>${itemsHtml}`);
                } catch (err) {
                    $detail.html(`<div style="color:#f87171;">Failed loading samples: ${escapeHtml(err.message)}</div>`);
                }
            });
            const archCnt = Number(bleedData.archivedCount || 0);
            $modal.find('#ll_hyg_archive_unmentioned').text(`Archive Unmentioned (${bleedData.unmentionedMismatches || 0})`).prop('disabled', !(bleedData.unmentionedMismatches > 0));
            $modal.find('#ll_hyg_view_archived').text(`Archived (${archCnt})`);
            $modal.find('#ll_hyg_bleed_view_hidden').text(`Hidden (${bleedData.hiddenBleedCount || 0})`);
            $purgeUnmBtn.text(`Purge Unmentioned (${bleedData.unmentionedMismatches || 0})`).prop('disabled', !(bleedData.unmentionedMismatches > 0));
            $purgeAllBtn.text(`Purge All (${bleedData.totalMismatches || 0})`).prop('disabled', !(bleedData.totalMismatches > 0));
            $status.text('Dry-run audit complete.');
        } catch (err) {
            $status.text(`Audit failed: ${err.message}`);
        }
    };

    $modal.find('#ll_hyg_rescan').on('click', runDryRuns);
    $modal.on('click', '#ll_hyg_dups_view_ignored', () => {
        $modal.find('#ll_hyg_dups_ignored_drawer').toggle();
    });
    $modal.on('click', '.ll-hyg-ignore-btn', async function () {
        const $b = $(this).prop('disabled', true);
        try {
            let ignoredIds = [];
            try { ignoredIds = JSON.parse($b.attr('data-dup-ids') || '[]'); } catch { ignoredIds = []; }
            const res = await fetch(`${API_BASE}/entities/ignore-duplicate`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    stem: $b.attr('data-stem'),
                    canonical_id: Number($b.attr('data-canon-id')),
                    canonical_name: $b.attr('data-canon-name'),
                    ignored_ids: ignoredIds,
                    ignored_names: $b.attr('data-dup-names'),
                }),
            });
            await safeHygieneJson(res, 'Ignore duplicate pair');
            toastr.info('Duplicate pair hidden. You can restore it anytime under Ignored.');
            await runDryRuns();
        } catch (err) {
            toastr.error(`Ignore failed: ${err.message}`);
            $b.prop('disabled', false);
        }
    });
    $modal.on('click', '.ll-hyg-unignore-btn', async function () {
        const stem = $(this).attr('data-stem');
        try {
            const res = await fetch(`${API_BASE}/entities/unignore-duplicate`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ stem }),
            });
            await safeHygieneJson(res, 'Restore duplicate pair');
            await runDryRuns();
        } catch (err) {
            toastr.error(`Restore failed: ${err.message}`);
        }
    });
    $modal.on('click', '#ll_hyg_unignore_all_btn', async () => {
        try {
            const res = await fetch(`${API_BASE}/entities/unignore-duplicate`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ all: true }),
            });
            await safeHygieneJson(res, 'Restore all duplicate pairs');
            await runDryRuns();
        } catch (err) {
            toastr.error(`Restore failed: ${err.message}`);
        }
    });

    $mergeBtn.on('click', async () => {
        const canonicalIds = $dupsList.find('.ll-hyg-dup-chk:checked').map((_, el) => Number($(el).val())).get();
        if (canonicalIds.length === 0) return;
        $mergeBtn.prop('disabled', true);
        $status.text('Creating backups & merging selected duplicate entities...');
        try {
            const res = await fetch(`${API_BASE}/entities/merge-duplicates`, {
                method: 'POST',
                headers: context.getRequestHeaders(),
                body: JSON.stringify({ dryRun: false, canonicalIds }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            $status.text(`Merged ${data.mergedGroups} group(s), deleted ${data.deletedEntities} duplicate(s). Backup: ${data.backups?.entitiesBackup}`);
            if (typeof onDone === 'function') await onDone();
            await runDryRuns();
        } catch (err) {
            $status.text(`Merge error: ${err.message}`);
            $mergeBtn.prop('disabled', false);
        }
    });

    const runBleedPurge = async (mode) => {
        $purgeUnmBtn.prop('disabled', true);
        $purgeAllBtn.prop('disabled', true);
        $status.text(`Creating backups & purging cross-realm links (${mode})...`);
        try {
            const res = await fetch(`${API_BASE}/fragments/audit-estates`, {
                method: 'POST',
                headers: context.getRequestHeaders(),
                body: JSON.stringify({ dryRun: false, mode }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            $status.text(`Purged ${data.deletedLinks} cross-realm link(s). Backup: ${data.backups?.fragmentEntityMapBackup}`);
            if (typeof onDone === 'function') await onDone();
            await runDryRuns();
        } catch (err) {
            $status.text(`Purge error: ${err.message}`);
            await runDryRuns();
        }
    };

    const $archUnmBtn = $modal.find('#ll_hyg_archive_unmentioned');
    const $viewArchBtn = $modal.find('#ll_hyg_view_archived');
    const $archDrawer = $modal.find('#ll_hyg_archived_drawer');

    const loadArchivedDrawer = async () => {
        $archDrawer.show().html('<div style="font-size:12.5px;opacity:0.8;">Loading archived cross-realm links...</div>');
        try {
            const res = await fetch(`${API_BASE}/fragments/audit-estates/archived?limit=40`, { headers: context.getRequestHeaders() });
            const d = await safeHygieneJson(res, 'Archived links lookup');
            $viewArchBtn.text(`Archived (${d.archivedCount || 0})`);
            const rows = d.rows || [];
            const listHtml = rows.length
                ? rows.map(r => `
                    <div style="padding:6px 0;border-bottom:1px solid rgba(255,255,255,0.06);font-size:12px;">
                        <div><strong>#${r.fragment_id}</strong> ${escapeHtml(r.frag_title || '(untitled)')} &harr; <strong>${escapeHtml(r.entity_name || `#${r.entity_id}`)}</strong></div>
                        <div style="opacity:0.78;">Original Realms: <b>${escapeHtml(r.frag_realm_name || '')}</b> &bull; Entity Home: <b>${escapeHtml(r.entity_home_realm_name || '')}</b></div>
                    </div>`).join('')
                : '<div style="font-size:12.5px;opacity:0.75;">No archived cross-realm links.</div>';
            $archDrawer.html(`
                <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">
                    <strong style="font-size:12.5px;">Archived Cross-Realm Links (${d.archivedCount || 0}) — Original Realms Preserved</strong>
                    <div style="display:flex;gap:8px;flex-wrap:wrap;">
                        <button id="ll_hyg_restore_all_archived" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button" ${!(d.archivedCount > 0) ? 'disabled' : ''} style="width:auto;padding:4px 12px;font-size:12px;white-space:nowrap;">Restore All Archived</button>
                        <button id="ll_hyg_purge_all_archived" class="menu_button nexcore-action-btn nexcore-action-btn--danger" type="button" ${!(d.archivedCount > 0) ? 'disabled' : ''} style="width:auto;padding:4px 12px;font-size:12px;white-space:nowrap;">Permanently Purge Archived</button>
                    </div>
                </div>
                ${listHtml}
            `);
        } catch (err) {
            $archDrawer.html(`<div style="color:#f87171;font-size:12.5px;">Failed loading archived links: ${escapeHtml(err.message)}</div>`);
        }
    };

    $viewArchBtn.on('click', () => {
        if ($archDrawer.is(':visible')) $archDrawer.hide();
        else loadArchivedDrawer();
    });

    const refreshHiddenDrawers = async () => {
        try {
            const res = await fetch(`${API_BASE}/hygiene/hidden`, { headers: context.getRequestHeaders() });
            const d = await safeHygieneJson(res, 'Hidden hygiene lookup');
            const h = d.hidden || { bleed_entities: [], bleed_links: [], smart_items: [] };
            const bleedTotal = h.bleed_entities.length + h.bleed_links.length;
            $modal.find('#ll_hyg_bleed_view_hidden').text(`Hidden (${bleedTotal})`);
            $modal.find('#ll_hyg_smart_view_hidden').text(`Hidden (${h.smart_items.length})`);

            const $bh = $modal.find('#ll_hyg_bleed_hidden_drawer');
            const entHtml = h.bleed_entities.map(e => `
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:5px 0;border-bottom:1px solid rgba(255,255,255,0.06);font-size:12px;">
                    <span><b>Entity:</b> #${e.entity_id} ${escapeHtml(e.entity_name)}</span>
                    <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary ll-hyg-unhide-btn" data-scope="bleed_entity" data-key="${e.entity_id}" style="width:auto;padding:3px 9px;font-size:11px;white-space:nowrap;">Restore</button>
                </div>`).join('');
            const lnkHtml = h.bleed_links.map(l => `
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:5px 0;border-bottom:1px solid rgba(255,255,255,0.06);font-size:12px;">
                    <span><b>Link:</b> #${l.fragment_id} ${escapeHtml(l.frag_title || '(untitled)')} &harr; ${escapeHtml(l.entity_name || `#${l.entity_id}`)}</span>
                    <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary ll-hyg-unhide-btn" data-scope="bleed_link" data-key="${escapeHtml(l.key)}" style="width:auto;padding:3px 9px;font-size:11px;white-space:nowrap;">Restore</button>
                </div>`).join('');
            $bh.html(`
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
                    <strong style="font-size:12.5px;">Hidden Bleed Entities &amp; Links (${bleedTotal})</strong>
                    <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary ll-hyg-unhide-all-btn" data-scope="bleed_all" ${!bleedTotal ? 'disabled' : ''} style="width:auto;padding:3px 10px;font-size:11.5px;white-space:nowrap;">Restore All</button>
                </div>
                ${entHtml || lnkHtml ? (entHtml + lnkHtml) : '<div style="font-size:12px;opacity:0.75;">No hidden bleed entities or links.</div>'}
            `);

            const $sh = $modal.find('#ll_hyg_smart_hidden_drawer');
            const smHtml = h.smart_items.map(s => `
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:5px 0;border-bottom:1px solid rgba(255,255,255,0.06);font-size:12px;">
                    <span>${escapeHtml(s.label || s.key)}</span>
                    <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary ll-hyg-unhide-btn" data-scope="smart_item" data-key="${escapeHtml(s.key)}" style="width:auto;padding:3px 9px;font-size:11px;white-space:nowrap;">Restore</button>
                </div>`).join('');
            $sh.html(`
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
                    <strong style="font-size:12.5px;">Hidden Smart Dedupe &amp; Domain Items (${h.smart_items.length})</strong>
                    <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary ll-hyg-unhide-all-btn" data-scope="smart_item" ${!h.smart_items.length ? 'disabled' : ''} style="width:auto;padding:3px 10px;font-size:11.5px;white-space:nowrap;">Restore All</button>
                </div>
                ${smHtml || '<div style="font-size:12px;opacity:0.75;">No hidden items.</div>'}
            `);
        } catch { /* ignore */ }
    };
    refreshHiddenDrawers();

    $modal.on('click', '#ll_hyg_bleed_view_hidden', async () => {
        const $d = $modal.find('#ll_hyg_bleed_hidden_drawer');
        if ($d.is(':visible')) $d.hide();
        else { await refreshHiddenDrawers(); $d.show(); }
    });
    $modal.on('click', '#ll_hyg_smart_view_hidden', async () => {
        const $d = $modal.find('#ll_hyg_smart_hidden_drawer');
        if ($d.is(':visible')) $d.hide();
        else { await refreshHiddenDrawers(); $d.show(); }
    });

    $modal.on('click', '.ll-hyg-hide-bleed-ent-btn', async function (e) {
        e.stopPropagation();
        const $b = $(this).prop('disabled', true);
        try {
            const res = await fetch(`${API_BASE}/hygiene/hide`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    scope: 'bleed_entity',
                    item: { entity_id: Number($b.attr('data-entity-id')), entity_name: $b.attr('data-entity-name') },
                }),
            });
            await safeHygieneJson(res, 'Hide bleed entity');
            toastr.info('Entity hidden from Cross-Realm Tag Bleed.');
            await refreshHiddenDrawers();
            await runDryRuns();
        } catch (err) {
            toastr.error(`Hide failed: ${err.message}`);
            $b.prop('disabled', false);
        }
    });

    $modal.on('click', '.ll-hyg-hide-bleed-link-btn', async function (e) {
        e.stopPropagation();
        const $b = $(this).prop('disabled', true);
        try {
            const res = await fetch(`${API_BASE}/hygiene/hide`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    scope: 'bleed_link',
                    item: {
                        fragment_id: Number($b.attr('data-frag-id')),
                        entity_id: Number($b.attr('data-entity-id')),
                        relation_role: $b.attr('data-role'),
                        frag_title: $b.attr('data-frag-title'),
                        entity_name: $b.attr('data-entity-name'),
                        frag_realm_name: $b.attr('data-frag-realm'),
                        entity_home_realm_name: $b.attr('data-ent-realm'),
                    },
                }),
            });
            await safeHygieneJson(res, 'Hide bleed link');
            $b.closest('div[style*="border-bottom"]').remove();
            await refreshHiddenDrawers();
            await runDryRuns();
        } catch (err) {
            toastr.error(`Hide link failed: ${err.message}`);
            $b.prop('disabled', false);
        }
    });

    $modal.on('click', '.ll-hyg-hide-smart-btn', async function () {
        const $b = $(this).prop('disabled', true);
        try {
            const res = await fetch(`${API_BASE}/hygiene/hide`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    scope: 'smart_item',
                    item: { key: $b.attr('data-key'), label: $b.attr('data-label') },
                }),
            });
            await safeHygieneJson(res, 'Hide smart item');
            $b.closest('.lodge-lore-wardrobe-card').remove();
            await refreshHiddenDrawers();
        } catch (err) {
            toastr.error(`Hide failed: ${err.message}`);
            $b.prop('disabled', false);
        }
    });

    $modal.on('click', '.ll-hyg-unhide-btn', async function () {
        const $b = $(this).prop('disabled', true);
        try {
            const res = await fetch(`${API_BASE}/hygiene/unhide`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ scope: $b.attr('data-scope'), key: $b.attr('data-key') }),
            });
            await safeHygieneJson(res, 'Restore hidden item');
            await refreshHiddenDrawers();
            await runDryRuns();
        } catch (err) {
            toastr.error(`Restore failed: ${err.message}`);
            $b.prop('disabled', false);
        }
    });

    $modal.on('click', '.ll-hyg-unhide-all-btn', async function () {
        const $b = $(this).prop('disabled', true);
        try {
            const res = await fetch(`${API_BASE}/hygiene/unhide`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ scope: $b.attr('data-scope'), all: true }),
            });
            await safeHygieneJson(res, 'Restore all hidden items');
            await refreshHiddenDrawers();
            await runDryRuns();
        } catch (err) {
            toastr.error(`Restore all failed: ${err.message}`);
            $b.prop('disabled', false);
        }
    });

    $archDrawer.on('click', '#ll_hyg_restore_all_archived', async () => {
        $status.text('Restoring all archived cross-realm links...');
        try {
            const res = await fetch(`${API_BASE}/fragments/audit-estates/restore`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ all: true }),
            });
            const d = await safeHygieneJson(res, 'Restore archived links');
            toastr.success(`Restored ${d.restoredLinks || 0} archived cross-realm link(s) to active state.`);
            await loadArchivedDrawer();
            await runDryRuns();
            if (typeof onDone === 'function') await onDone();
        } catch (err) {
            $status.text(`Restore failed: ${err.message}`);
            toastr.error(`Restore failed: ${err.message}`);
        }
    });

    $archDrawer.on('click', '#ll_hyg_purge_all_archived', async () => {
        $status.text('Permanently purging archived cross-realm links...');
        try {
            const res = await fetch(`${API_BASE}/fragments/audit-estates/purge-archived`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ confirm: true }),
            });
            const d = await safeHygieneJson(res, 'Purge archived links');
            toastr.success(`Permanently purged ${d.purgedArchivedLinks || 0} archived link(s).`);
            await loadArchivedDrawer();
            await runDryRuns();
        } catch (err) {
            $status.text(`Purge archived failed: ${err.message}`);
            toastr.error(`Purge archived failed: ${err.message}`);
        }
    });

    $archUnmBtn.on('click', async () => {
        $archUnmBtn.prop('disabled', true);
        $status.text('Archiving unmentioned cross-realm links (preserving original realms)...');
        try {
            const res = await fetch(`${API_BASE}/fragments/audit-estates`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ dryRun: false, mode: 'archive_unmentioned' }),
            });
            const d = await safeHygieneJson(res, 'Archive unmentioned links');
            toastr.success(`Archived ${d.archivedLinks || 0} unmentioned cross-realm link(s). You can inspect or restore them under Archived (${d.archivedCount || 0}).`);
            await runDryRuns();
            if (typeof onDone === 'function') await onDone();
        } catch (err) {
            $status.text(`Archive failed: ${err.message}`);
            toastr.error(`Archive failed: ${err.message}`);
        } finally {
            $archUnmBtn.prop('disabled', false);
        }
    });

    $purgeUnmBtn.on('click', () => runBleedPurge('unmentioned_only'));
    $purgeAllBtn.on('click', () => {
        if (window.confirm('Purge ALL cross-realm links (including mentioned crossovers)?')) {
            runBleedPurge('all_cross_estate');
        }
    });

    runDryRuns();
    await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        okButton: 'Close',
    });
}

/**
 * Shared SillyTavern World Info (.json) lorebook import helper used by both
 * General Config and the World Ledger toolbar.
 * Preserves Extensions drawer state, vets JSON, prompts for target realm,
 * posts to /lorebook/import, and reports summary counts.
 */
async function triggerNexcoreLorebookImport({ file, $status = null, defaultRealmId = null, onSuccess = null } = {}) {
    if (!file) return null;
    const context = SillyTavern.getContext();
    const drawerState = $('dialog[open]').length ? null : captureEntryDrawerState();
    const setStatus = (msg, color) => {
        if ($status && $status.length) {
            $status.text(msg);
            if (color) $status.css('color', color);
        }
    };

    try {
        setStatus(`Validating "${file.name}"...`, 'var(--nc-text-muted, #aaa)');
        const raw = await file.text();
        if (!raw || !raw.trim()) {
            throw new Error('Selected file is empty.');
        }
        let parsed;
        try {
            parsed = JSON.parse(raw);
        } catch (parseErr) {
            throw new Error(`Invalid JSON syntax: ${parseErr.message}`);
        }
        if (!parsed || typeof parsed !== 'object') {
            throw new Error('JSON root must be an object or array of World Info entries.');
        }
        if (
            (typeof parsed.spec === 'string' && /^chara_card/i.test(parsed.spec))
            || (parsed.name && (parsed.first_mes !== undefined || parsed.mes_example !== undefined || parsed.description !== undefined) && !parsed.entries)
        ) {
            throw new Error('This looks like a SillyTavern Character Card JSON, not a World Info (Lorebook) JSON.');
        }

        const rawContainer = parsed.entries !== undefined ? parsed.entries : parsed;
        let candidateList = [];
        if (Array.isArray(rawContainer)) {
            candidateList = rawContainer;
        } else if (rawContainer && typeof rawContainer === 'object') {
            candidateList = Object.values(rawContainer);
        } else {
            throw new Error('Missing World Info "entries" object or array.');
        }

        const validEntries = [];
        let invalidCount = 0;
        for (let i = 0; i < candidateList.length; i++) {
            const e = candidateList[i];
            if (!e || typeof e !== 'object' || Array.isArray(e)) {
                invalidCount++;
                continue;
            }
            const content = String(e.content ?? '').trim();
            const keys = Array.isArray(e.key)
                ? e.key.map(k => String(k || '').trim()).filter(Boolean)
                : (typeof e.keys === 'string' ? e.keys.split(',').map(s => s.trim()).filter(Boolean) : (Array.isArray(e.keys) ? e.keys.map(k => String(k || '').trim()).filter(Boolean) : []));
            if (!content) {
                invalidCount++;
                continue;
            }
            validEntries.push({
                ...e,
                uid: e.uid !== undefined && e.uid !== null ? e.uid : i,
                key: keys,
                comment: String(e.comment ?? e.name ?? keys[0] ?? `Entry #${i}`).trim(),
                content,
            });
        }
        if (!validEntries.length) {
            throw new Error(`No valid World Info entries found (${invalidCount} invalid/empty item(s)).`);
        }

        setStatus(`Loading available realms for "${file.name}" (${validEntries.length} valid entries)...`, 'var(--nc-text-muted, #aaa)');
        const [realmsResp, healthResp] = await Promise.all([
            fetch(`${API_BASE}/realms`, { headers: context.getRequestHeaders() }).then(r => r.json()).catch(() => ({ realms: [] })),
            fetch(`${API_BASE}/health`, { headers: context.getRequestHeaders() }).then(r => r.json()).catch(() => ({})),
        ]);
        const realmList = Array.isArray(realmsResp?.realms) ? realmsResp.realms : (Array.isArray(realmsResp) ? realmsResp : []);
        if (!realmList.length) {
            throw new Error('No realms found in active database.');
        }
        const activeDbName = healthResp?.database || 'active DB';
        const numericDefault = Number(defaultRealmId);
        const validDefault = Number.isInteger(numericDefault) && numericDefault > 0
            && realmList.some(r => Number(r.realm_id) === numericDefault)
            ? String(numericDefault)
            : '';

        const selectedRealm = await new Promise((resolve) => {
            $('#nc_cfg_realm_pick_overlay').remove();
            const opts = realmList
                .map(r => `<option value="${escapeHtml(String(r.realm_id))}">#${escapeHtml(String(r.realm_id))} ${escapeHtml(r.realm_name || r.realm_slug)} [${escapeHtml(r.realm_slug || '')}]</option>`)
                .join('');
            const $pick = $(`
                <div id="nc_cfg_realm_pick_overlay" style="position:fixed;inset:0;z-index:2147483100;background:rgba(0,0,0,0.78);display:flex;align-items:center;justify-content:center;padding:16px;">
                    <div style="width:min(92vw,460px);background:var(--nc-bg-modal,#141414);color:var(--nc-text,#eee);border:1px solid var(--nc-border,#444);border-radius:10px;box-shadow:0 20px 54px rgba(0,0,0,0.75);overflow:hidden;font-size:13px;">
                        <div style="padding:11px 15px;border-bottom:1px solid var(--nc-border,#333);background:var(--nc-bg-elevated,#1d1d1d);">
                            <strong style="font-size:13.5px;">Select Target Realm for Lorebook Import</strong>
                        </div>
                        <div style="padding:14px 15px;line-height:1.5;">
                            <div style="margin-bottom:10px;opacity:0.9;">
                                File: <b>${escapeHtml(file.name)}</b><br>
                                Validated Entries: <b>${validEntries.length}</b> (${invalidCount} skipped pre-check)<br>
                                Active DB: <b>${escapeHtml(activeDbName)}</b>
                            </div>
                            <label style="display:block;margin-bottom:6px;font-weight:600;">Destination Realm (required):</label>
                            <select id="nc_cfg_import_realm_sel" class="text_pole" style="width:100%;">
                                <option value="">-- Select Target Realm --</option>
                                ${opts}
                            </select>
                        </div>
                        <div style="padding:10px 15px;border-top:1px solid var(--nc-border,#333);display:flex;justify-content:flex-end;gap:8px;">
                            <button id="nc_cfg_pick_cancel" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button">Cancel</button>
                            <button id="nc_cfg_pick_confirm" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button" disabled>Import to Selected Realm</button>
                        </div>
                    </div>
                </div>
            `);
            if (validDefault) {
                $pick.find('#nc_cfg_import_realm_sel').val(validDefault);
                $pick.find('#nc_cfg_pick_confirm').prop('disabled', false);
            }
            const done = (val) => {
                $pick.remove();
                resolve(val);
            };
            $pick.find('#nc_cfg_import_realm_sel').on('change', function () {
                $pick.find('#nc_cfg_pick_confirm').prop('disabled', !String($(this).val() || '').trim());
            });
            $pick.find('#nc_cfg_pick_cancel').on('click', () => done(null));
            $pick.find('#nc_cfg_pick_confirm').on('click', () => {
                const val = String($pick.find('#nc_cfg_import_realm_sel').val() || '').trim();
                done(val || null);
            });
            $pick.on('click', (e) => {
                if (e.target === $pick[0]) done(null);
            });
            appendTopLayerOverlay($pick);
        });

        if (!selectedRealm) {
            setStatus('Import cancelled (no target realm selected).', 'var(--nc-text-muted, #aaa)');
            return null;
        }

        const ridParam = selectedRealm;
        setStatus(`Importing ${validEntries.length} valid entries into realm #${ridParam} (${activeDbName})...`, 'var(--nc-text-muted, #aaa)');

        const res = await fetch(`${API_BASE}/lorebook/import`, {
            method: 'POST',
            headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ realm_id: ridParam, entries: validEntries, source_lorebook: file.name }),
        });
        const d = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
        if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);

        const sr = d.skip_reasons || {};
        const reasonBits = [];
        if (sr.already_exists) reasonBits.push(`${sr.already_exists} already in realm`);
        if (sr.empty_content) reasonBits.push(`${sr.empty_content} empty content`);
        if (sr.invalid_entry || invalidCount) reasonBits.push(`${Number(sr.invalid_entry || 0) + invalidCount} invalid`);
        const totalSkipped = Number(d.skipped || 0) + invalidCount;
        const skipDetail = reasonBits.length ? ` (${reasonBits.join(', ')})` : '';
        const summary = `Imported ${d.imported} entries into ${d.realm_name || `realm #${d.realm_id}`} (${d.database || 'active DB'}) — ${d.linked_parents} parent links, ${d.non_spatial_hidden} non-spatial hidden, ${totalSkipped} skipped${skipDetail}.`;
        setStatus(summary, '#4ade80');
        fetch(`${API_BASE}/debug/turn-event`, {
            method: 'POST',
            headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ event: 'lorebook_import', file: file.name, imported: d.imported, skipped: totalSkipped, realm_id: d.realm_id, database: d.database }),
        }).catch(() => {});
        if (typeof toastr !== 'undefined') toastr.success(summary);
        if (typeof onSuccess === 'function') {
            await onSuccess(d, summary);
        }
        return d;
    } catch (err) {
        const msg = `Lorebook import failed: ${err.message}`;
        setStatus(msg, '#f87171');
        console.warn('[nexcore] Lorebook import failed:', err);
        fetch(`${API_BASE}/debug/turn-event`, {
            method: 'POST',
            headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ event: 'lorebook_import_error', file: file.name, error: err.message }),
        }).catch(() => {});
        if (typeof toastr !== 'undefined') toastr.error(msg);
        return null;
    } finally {
        if (drawerState && !$('dialog[open]').length) {
            restoreEntryDrawerState(drawerState);
        }
    }
}

async function openManageFragmentsModal() {
    const context = SillyTavern.getContext();
    const $modal = $(`
        <div class="lodge-lore-modal nc-wl-modal">
            <div class="lodge-lore-modal-header" style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;">
                <h3 style="margin:0;">World Ledger (WL)</h3>
                <span class="nc-wl-subtitle" style="font-size:0.8em;color:var(--nc-text-muted);">Structured Lore, Memory &amp; Diagnostic Reference</span>
            </div>
            <div id="nc_wl_lmi_header" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;padding:7px 12px;margin-bottom:8px;border:1px solid var(--nc-border,#333);border-radius:8px;background:rgba(255,255,255,0.03);font-size:0.82em;">
                <div style="display:flex;align-items:center;flex-wrap:wrap;gap:8px;">
                    <strong style="letter-spacing:0.03em;white-space:nowrap;">Lore &amp; Memory Index (LMI)</strong>
                    <span class="nc-wl-lmi-sub" style="color:var(--nc-text-muted);font-size:0.95em;">Lore Entries &bull; Preset / Reasoning Guidance &bull; Memory &amp; Diagnostic Reference</span>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                    <button type="button" class="menu_button nc-lmi-quick is-active" data-type="all" style="width:auto;display:inline-flex;align-items:center;white-space:nowrap;flex-shrink:0;padding:4px 11px;font-size:11.5px;line-height:1.2;border-radius:999px;outline:1px solid var(--SmartThemeQuoteColor,#d4af37);">All Index</button>
                    <button type="button" class="menu_button nc-lmi-quick" data-type="world_lore" style="width:auto;display:inline-flex;align-items:center;white-space:nowrap;flex-shrink:0;padding:4px 11px;font-size:11.5px;line-height:1.2;border-radius:999px;">Lore</button>
                    <button type="button" class="menu_button nc-lmi-quick" data-type="episodic_memory" style="width:auto;display:inline-flex;align-items:center;white-space:nowrap;flex-shrink:0;padding:4px 11px;font-size:11.5px;line-height:1.2;border-radius:999px;">Memories</button>
                    <button type="button" class="menu_button nc-lmi-quick" data-type="toolkit" title="Preset, Reasoning &amp; Diagnostic Directives" style="width:auto;display:inline-flex;align-items:center;white-space:nowrap;flex-shrink:0;padding:4px 11px;font-size:11.5px;line-height:1.2;border-radius:999px;">Directives</button>
                    <button type="button" id="nc_lmi_orphaned_pill" class="menu_button nc-lmi-orphan-pill" title="Show unassigned or dangling entries" style="width:auto;display:inline-flex;align-items:center;white-space:nowrap;flex-shrink:0;padding:4px 11px;font-size:11.5px;line-height:1.2;border-radius:999px;">Orphaned</button>
                    <button type="button" id="nc_wl_filters_toggle" class="menu_button nc-wl-filters-toggle" title="Show or hide search &amp; action filters" style="width:auto;white-space:nowrap;flex-shrink:0;padding:4px 10px;font-size:11.5px;line-height:1.2;border-radius:999px;"><i class="fa-solid fa-sliders"></i> Filters</button>
                </div>
            </div>
            <div class="lodge-lore-modal-toolbar">
                <input id="lodge_lore_mgr_search" class="text_pole" type="text" placeholder="Search WL (commas, AND/OR, &quot;phrase&quot;, -exclude)..." />
                <select id="lodge_lore_mgr_filter" class="text_pole">
                    <option value="all">All Realms</option>
                    <option value="realm_global">Global / Unassigned</option>
                    <option value="orphaned">Orphaned (Unassigned / Dangling)</option>
                    <option value="constant">Constant Only</option>
                    <option value="untriggered">Untriggered (No Keys)</option>
                </select>
                <select id="lodge_lore_mgr_type" class="text_pole">
                    <option value="all">All Types</option>
                    <option value="location">Location / Architecture</option>
                    <option value="world_lore">World Lore</option>
                    <option value="character_lore">Character Lore</option>
                    <option value="wardrobe">Wardrobe / Outfits</option>
                    <option value="episodic_memory">Memory Record</option>
                    <option value="character_growth">Canon Beat (Growth)</option>
                    <option value="anchor">Canon Beat (Anchor)</option>
                    <option value="kb">World Ledger (WL)</option>
                    <option value="toolkit">Directives</option>
                </select>
                <select id="lodge_lore_mgr_arc" class="text_pole">
                    <option value="all">All Arcs</option>
                </select>
                <button id="lodge_lore_mgr_arc_archive" class="menu_button" type="button" style="display:none;" title="Archive entire selected era">
                    <i class="fa-solid fa-box-archive"></i> Archive Era
                </button>
                <button id="lodge_lore_mgr_arc_unarchive" class="menu_button" type="button" style="display:none;" title="Unarchive entire selected era">
                    <i class="fa-solid fa-box-open"></i> Unarchive Era
                </button>
                <label style="display:inline-flex;align-items:center;gap:4px;font-size:0.85em;white-space:nowrap;">
                    <input id="lodge_lore_mgr_archived" type="checkbox" checked /> Include Archived Arcs
                </label>
                <button id="lodge_lore_mgr_refresh" class="menu_button" type="button">
                    <i class="fa-solid fa-rotate"></i> Refresh
                </button>
                <button id="lodge_lore_mgr_new_btn" class="menu_button" type="button">
                    <i class="fa-solid fa-plus"></i> New Entry
                </button>
                <button id="lodge_lore_mgr_compare_toggle" class="menu_button" type="button">
                    <i class="fa-solid fa-code-compare"></i> Compare / Dedupe
                </button>
                <button id="lodge_lore_mgr_hygiene_btn" class="menu_button" type="button" title="Detect duplicate entities and cross-realm tag bleed">
                    <i class="fa-solid fa-broom"></i> DB Hygiene Audit
                </button>
                <button id="nc_kb_bulk_delete_btn" class="menu_button nexcore-action-btn nexcore-action-btn--danger" type="button" disabled title="Permanently delete selected World Ledger entries">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg> Delete Selected (0)
                </button>
                <select id="nc_kb_bulk_realm_sel" class="text_pole" style="width:auto;min-width:150px;max-width:210px;" title="Target realm for selected entries" disabled>
                    <option value="">Move to Realm...</option>
                </select>
                <button id="nc_kb_bulk_move_btn" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button" disabled title="Move selected World Ledger entries to chosen realm">
                    Move
                </button>
                <button id="nc_kb_bulk_gen_keys_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" disabled title="Auto-generate trigger keys from title & content for selected rows (or all untriggered entries)">
                    Generate Keys
                </button>
                <button id="nc_kb_spatial_map_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" title="Open Interactive 2D Architectural Spatial Map">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21"/><line x1="9" y1="3" x2="9" y2="18"/><line x1="15" y1="6" x2="15" y2="21"/></svg> Spatial Map
                </button>
                <button id="nc_wl_import_lorebook_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" style="white-space:nowrap;flex-shrink:0;" title="Import a SillyTavern World Info (.json) lorebook into a realm">
                    <i class="fa-solid fa-file-import"></i> Import Lorebook
                </button>
                <input type="file" id="nc_wl_import_lorebook_file" accept=".json,application/json" style="position:absolute;left:-9999px;width:1px;height:1px;opacity:0;" />
            </div>
            <div id="lodge_lore_mgr_compare_bar" class="lodge-lore-bulk-bar" style="display:none;">
                <span>Selected: <strong id="lodge_lore_mgr_sel_count">0</strong></span>
                <button id="lodge_lore_mgr_cmp_btn" class="menu_button lodge-lore-btn-primary" type="button" disabled>Compare Selected (0)</button>
                <button id="lodge_lore_mgr_bulk_arch" class="menu_button" type="button" disabled>Archive Selected</button>
                <button id="lodge_lore_mgr_bulk_del" class="menu_button lodge-lore-btn-danger" type="button" disabled>Delete Selected</button>
                <button id="lodge_lore_mgr_sel_clear" class="menu_button" type="button">Clear Selection</button>
            </div>
            <div id="lodge_lore_mgr_new_box" class="lodge-lore-wardrobe-card" style="display:none;">
                <div class="lodge-lore-wardrobe-row">
                    <input id="lodge_lore_mgr_new_title" class="text_pole" type="text" placeholder="Entry title..." />
                    <input id="lodge_lore_mgr_new_keys" class="text_pole" type="text" placeholder="Trigger keys (comma-separated)..." />
                    <select id="lodge_lore_mgr_new_vis" class="text_pole">
                        <option value="participants_only">Participants Only</option>
                        <option value="staff_only">Staff Only</option>
                        <option value="public">Public</option>
                    </select>
                </div>
                <textarea id="lodge_lore_mgr_new_content" class="text_pole" rows="3" placeholder="Entry prose content..."></textarea>
                <div class="lodge-lore-builder-actions" style="justify-content:flex-start;margin-top:0;">
                    <button id="lodge_lore_mgr_new_save" class="menu_button" type="button"><i class="fa-solid fa-floppy-disk"></i> Save Entry</button>
                </div>
            </div>
            <div id="lodge_lore_mgr_status" class="lodge-lore-modal-status">Loading World Ledger...</div>
            <div class="lodge-lore-table-wrap">
                <table class="lodge-lore-table">
                    <thead>
                        <tr>
                            <th class="lodge-lore-cmp-col" style="width:28px;text-align:center;"><input type="checkbox" id="nc_kb_select_all" title="Select all visible entries" /></th>
                            <th>Entry</th>
                            <th>Enabled</th>
                            <th>Constant</th>
                            <th>Archived</th>
                            <th>Visibility</th>
                            <th>Priority</th>
                            <th>Trigger Keys</th>
                            <th style="width:1%;white-space:nowrap;">Action</th>
                        </tr>
                    </thead>
                    <tbody id="lodge_lore_mgr_tbody"></tbody>
                </table>
            </div>
        </div>
    `);

    $modal.find('#nc_wl_filters_toggle').on('click', function () {
        const $tb = $modal.find('.lodge-lore-modal-toolbar');
        const nextOpen = !$tb.hasClass('is-open');
        $tb.toggleClass('is-open', nextOpen);
        $(this).toggleClass('is-active', nextOpen);
    });
    const $search = $modal.find('#lodge_lore_mgr_search');
    const $filter = $modal.find('#lodge_lore_mgr_filter');
    const $type = $modal.find('#lodge_lore_mgr_type');
    const $arc = $modal.find('#lodge_lore_mgr_arc');
    const $archived = $modal.find('#lodge_lore_mgr_archived');
    const $status = $modal.find('#lodge_lore_mgr_status');
    const $tbody = $modal.find('#lodge_lore_mgr_tbody');
    let arcsLoaded = false;
    let cachedArcs = [];
    let compareMode = false;
    let lastLoadedFragments = [];
    const selectedIds = new Set();
    let bulkDelConfirm = false;

    const updateSelectionBar = () => {
        const cnt = selectedIds.size;
        const canCompare = cnt >= 2 && cnt <= 8;
        $modal.find('#lodge_lore_mgr_sel_count').text(String(cnt));
        $modal.find('#lodge_lore_mgr_cmp_btn')
            .text(`Compare Selected (${cnt})`)
            .attr('title', canCompare ? 'Compare selected entries side-by-side' : 'Select 2–8 fragments to compare')
            .prop('disabled', !canCompare);
        $modal.find('#lodge_lore_mgr_bulk_arch').prop('disabled', cnt === 0);
        bulkDelConfirm = false;
        $modal.find('#lodge_lore_mgr_bulk_del')
            .text('Delete Selected')
            .prop('disabled', cnt === 0);
        $modal.find('#nc_kb_bulk_delete_btn')
            .html(`<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg> Delete Selected (${cnt})`)
            .prop('disabled', cnt === 0);
        const $bulkRealmSel = $modal.find('#nc_kb_bulk_realm_sel');
        $bulkRealmSel.prop('disabled', cnt === 0);
        $modal.find('#nc_kb_bulk_move_btn').prop('disabled', cnt === 0 || !$bulkRealmSel.val());
        const isUntriggeredView = $modal.find('#lodge_lore_mgr_filter').val() === 'untriggered';
        $modal.find('#nc_kb_bulk_gen_keys_btn').prop('disabled', cnt === 0 && !isUntriggeredView);
        const $visChks = $tbody.find('.nc-kb-row-select');
        const allVisChecked = $visChks.length > 0 && $visChks.filter(':checked').length === $visChks.length;
        $modal.find('#nc_kb_select_all').prop('checked', allVisChecked);
    };

    const compareState = {
        get compareMode() { return compareMode; },
        selectedIds,
        onToggleSelect: (id, checked) => {
            if (checked) selectedIds.add(id);
            else selectedIds.delete(id);
            updateSelectionBar();
        },
    };

    const reload = async () => {
        $status.text('Loading World Ledger...');
        try {
            const data = await fetchFragments(
                $search.val().trim(),
                $filter.val(),
                $type.val(),
                $arc.val(),
                $archived.is(':checked'),
            );
            try {
                const [rData, arcData] = await Promise.all([
                    arcsLoaded ? Promise.resolve(null) : fetchRealms(),
                    fetchStoryArcs(),
                ]);
                if (!arcsLoaded && rData) {
                    arcsLoaded = true;
                    const prevFilter = $filter.val();
                    $filter.find('option[data-dynamic-realm="1"]').remove();
                    const $anchorOpt = $filter.find('option[value="realm_global"]');
                    const $bulkRealmSel = $modal.find('#nc_kb_bulk_realm_sel');
                    const prevBulkRealm = $bulkRealmSel.val();
                    $bulkRealmSel.html('<option value="">Move to Realm...</option><option value="null">Global / Unassigned</option>');
                    for (const r of (rData?.realms || [])) {
                        if (r.realm_slug === 'ALL') continue;
                        $anchorOpt.before(`<option value="realm_${r.realm_id}" data-dynamic-realm="1">${escapeHtml(r.realm_name)}</option>`);
                        $bulkRealmSel.append(`<option value="${r.realm_id}">${escapeHtml(r.realm_name)}</option>`);
                    }
                    if (prevFilter) $filter.val(prevFilter);
                    if (prevBulkRealm) $bulkRealmSel.val(prevBulkRealm);
                }
                const prevArc = $arc.val();
                cachedArcs = arcData?.distinctArcs || data.distinctArcs || [];
                populateGroupedArcSelect($arc, cachedArcs, {
                    includeAll: true,
                    groups: arcData?.groups || null,
                    arcCounts: arcData?.arcCounts || data.arcCounts || null,
                });
                if (prevArc && $arc.find(`option[value="${CSS.escape(prevArc)}"]`).length > 0) {
                    $arc.val(prevArc);
                }
            } catch {
                cachedArcs = data.distinctArcs || [];
                populateGroupedArcSelect($arc, cachedArcs, {
                    includeAll: true,
                    arcCounts: data.arcCounts || null,
                });
            }
            const hasArc = $arc.val() && $arc.val() !== 'all';
            $modal.find('#lodge_lore_mgr_arc_archive, #lodge_lore_mgr_arc_unarchive').toggle(Boolean(hasArc));
            $status.text(`Showing ${data.count} entries. Click any title or Edit to open full inspector.`);
            lastLoadedFragments = data.fragments || [];
            renderFragmentsRows($tbody, lastLoadedFragments, $status, reload, cachedArcs, compareState);
            updateSelectionBar();
        } catch (err) {
            $status.text(`Error loading World Ledger: ${err.message}`);
        }
    };

    $modal.find('#lodge_lore_mgr_compare_toggle').on('click', function () {
        compareMode = !compareMode;
        $(this).toggleClass('active', compareMode);
        $modal.find('#lodge_lore_mgr_compare_bar').toggle(compareMode);
        updateSelectionBar();
    });
    $modal.find('#lodge_lore_mgr_hygiene_btn').on('click', () => openDbHygieneModal(reload));
    $modal.find('#nc_kb_spatial_map_btn').on('click', () => openSpatialMapModal());
    $modal.find('#nc_wl_import_lorebook_btn').on('click', () => {
        const inputEl = $modal.find('#nc_wl_import_lorebook_file')[0];
        if (!inputEl) return;
        inputEl.value = '';
        inputEl.click();
    });
    $modal.find('#nc_wl_import_lorebook_file').on('change', async function () {
        const file = this.files && this.files[0];
        if (!file) return;
        const filterVal = String($filter.val() || '');
        const realmMatch = filterVal.match(/^realm_(\d+)$/);
        const defaultRealmId = realmMatch ? Number(realmMatch[1]) : null;
        try {
            await triggerNexcoreLorebookImport({
                file,
                $status,
                defaultRealmId,
                onSuccess: async (_d, summary) => {
                    arcsLoaded = false;
                    try {
                        const rFresh = await fetchRealms();
                        if (Array.isArray(rFresh?.realms)) cachedRealmsData = rFresh.realms;
                    } catch { /* ignore */ }
                    await reload();
                    $status.text(summary).css('color', '#4ade80');
                },
            });
        } finally {
            this.value = '';
        }
    });

    $modal.find('#nc_kb_bulk_realm_sel').on('change', function () {
        $modal.find('#nc_kb_bulk_move_btn').prop('disabled', selectedIds.size === 0 || !$(this).val());
    });
    $modal.find('#nc_kb_bulk_move_btn').on('click', async () => {
        const ids = [...selectedIds].map(Number).filter(n => Number.isInteger(n) && n > 0);
        const rawTarget = String($modal.find('#nc_kb_bulk_realm_sel').val() || '').trim();
        if (ids.length === 0 || !rawTarget) return;
        const realmId = rawTarget === 'null' ? null : Number(rawTarget);
        if (realmId !== null && (!Number.isInteger(realmId) || realmId <= 0)) {
            toastr.error('Please select a valid target realm.');
            return;
        }
        const realmLabel = $modal.find('#nc_kb_bulk_realm_sel option:selected').text() || 'selected realm';
        const $btn = $modal.find('#nc_kb_bulk_move_btn').prop('disabled', true);
        try {
            const res = await fetch(`${API_BASE}/fragments/bulk-move-realm`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ ids, realm_id: realmId }),
            });
            const d = await res.json();
            const movedCount = Number(d?.moved ?? d?.movedCount ?? 0);
            if (!res.ok || !d?.ok || !(movedCount > 0)) {
                throw new Error(d?.error || `HTTP ${res.status} (0 entries moved)`);
            }
            selectedIds.clear();
            $modal.find('#nc_kb_select_all').prop('checked', false);
            updateSelectionBar();
            try {
                const rFresh = await fetchRealms();
                if (Array.isArray(rFresh?.realms)) cachedRealmsData = rFresh.realms;
            } catch { /* ignore */ }
            await reload();
            toastr.success(`Moved ${movedCount} World Ledger ${movedCount === 1 ? 'entry' : 'entries'} to ${realmLabel}.`);
        } catch (err) {
            toastr.error(`Bulk move failed: ${err.message}`);
        } finally {
            $btn.prop('disabled', selectedIds.size === 0 || !$modal.find('#nc_kb_bulk_realm_sel').val());
        }
    });

    $modal.find('#nc_kb_bulk_gen_keys_btn').on('click', async () => {
        const ids = [...selectedIds].map(Number).filter(n => Number.isInteger(n) && n > 0);
        const isUntriggeredView = $modal.find('#lodge_lore_mgr_filter').val() === 'untriggered';
        if (ids.length === 0 && !isUntriggeredView) return;
        const payload = ids.length > 0 ? { ids } : { only_untriggered: true };
        const $btn = $modal.find('#nc_kb_bulk_gen_keys_btn').prop('disabled', true);
        try {
            const res = await fetch(`${API_BASE}/fragments/generate-keys`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            selectedIds.clear();
            $modal.find('#nc_kb_select_all').prop('checked', false);
            updateSelectionBar();
            toastr.success(`Generated trigger keys for ${Number(d.updated || 0)} ${Number(d.updated || 0) === 1 ? 'entry' : 'entries'}.`);
            await reload();
        } catch (err) {
            toastr.error(`Generate keys failed: ${err.message}`);
        } finally {
            const stillUntrig = $modal.find('#lodge_lore_mgr_filter').val() === 'untriggered';
            $btn.prop('disabled', selectedIds.size === 0 && !stillUntrig);
        }
    });

    $modal.find('#nc_kb_bulk_delete_btn').on('click', () => {
        const ids = [...selectedIds];
        if (ids.length === 0) return;
        const previewTitles = ids.slice(0, 5).map(id => {
            const f = lastLoadedFragments.find(x => Number(x.fragment_id) === id);
            return f ? `#${id} ${f.title || '(untitled)'}` : `#${id}`;
        });
        const extraCnt = Math.max(0, ids.length - previewTitles.length);
        $('#nc_kb_bulk_del_overlay').remove();
        const $ov = $(`
            <div id="nc_kb_bulk_del_overlay" class="nexcore-native-modal-overlay" role="dialog" aria-modal="true">
                <div class="nexcore-native-modal" style="max-width:480px;">
                    <div class="nexcore-native-modal-head">
                        <div class="nexcore-native-modal-title" style="color:var(--nc-danger);">Confirm Permanent Bulk Delete</div>
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-kbd-close">Close</button>
                    </div>
                    <div class="nexcore-native-modal-body" style="display:flex;flex-direction:column;gap:8px;font-size:12px;">
                        <div>Permanently deleting <strong>${ids.length}</strong> World Ledger ${ids.length === 1 ? 'entry' : 'entries'} (and their associated entity/relationship links) <strong>cannot be undone</strong>.</div>
                        <ul style="margin:4px 0 0 18px;padding:0;color:var(--nc-text);font-size:11.5px;">
                            ${previewTitles.map(t => `<li>${escapeHtml(t)}</li>`).join('')}
                            ${extraCnt > 0 ? `<li>...and ${extraCnt} more</li>` : ''}
                        </ul>
                        <div id="nc_kbd_err" style="color:var(--nc-danger);display:none;"></div>
                    </div>
                    <div class="nexcore-native-modal-foot" style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-kbd-close">Cancel</button>
                        <button type="button" id="nc_kbd_confirm" class="menu_button nexcore-action-btn nexcore-action-btn--danger">Permanently Delete ${ids.length} ${ids.length === 1 ? 'Entry' : 'Entries'}</button>
                    </div>
                </div>
            </div>
        `);
        appendTopLayerOverlay($ov);
        const closeKbd = () => { $(document).off('keydown.ncKbd'); $ov.remove(); };
        $ov.find('.nc-kbd-close').on('click', closeKbd);
        $ov.on('click', (e) => { if (e.target === $ov[0]) closeKbd(); });
        $(document).on('keydown.ncKbd', (e) => { if (e.key === 'Escape') closeKbd(); });
        $ov.find('#nc_kbd_confirm').on('click', async () => {
            const $btn = $ov.find('#nc_kbd_confirm').prop('disabled', true);
            try {
                const res = await fetch(`${API_BASE}/fragments/bulk-delete`, {
                    method: 'POST',
                    headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ids }),
                });
                const d = await res.json();
                if (!res.ok || !d.ok) throw new Error(d.error || `HTTP ${res.status}`);
                selectedIds.clear();
                $modal.find('#nc_kb_select_all').prop('checked', false);
                await reload();
                toastr.success(`Permanently deleted ${d.deletedCount} World Ledger ${d.deletedCount === 1 ? 'entry' : 'entries'}.`);
                closeKbd();
            } catch (err) {
                $ov.find('#nc_kbd_err').text(err.message).show();
                $btn.prop('disabled', false);
            }
        });
    });

    $modal.find('#nc_kb_select_all').on('change', function () {
        const checked = $(this).is(':checked');
        $tbody.find('.lodge-lore-mgr-sel-chk').each(function () {
            $(this).prop('checked', checked);
            const id = Number($(this).closest('tr').data('id'));
            if (checked) selectedIds.add(id);
            else selectedIds.delete(id);
        });
        updateSelectionBar();
    });

    $modal.find('#lodge_lore_mgr_sel_clear').on('click', () => {
        selectedIds.clear();
        $modal.find('#nc_kb_select_all').prop('checked', false);
        $tbody.find('.lodge-lore-mgr-sel-chk').prop('checked', false);
        updateSelectionBar();
    });

    $modal.find('#lodge_lore_mgr_cmp_btn').on('click', () => {
        if (selectedIds.size < 2 || selectedIds.size > 8) return;
        openCompareFragmentsModal([...selectedIds], async () => {
            selectedIds.clear();
            await reload();
        });
    });

    $modal.find('#lodge_lore_mgr_bulk_arch').on('click', async () => {
        if (selectedIds.size === 0) return;
        try {
            const res = await fetch(`${API_BASE}/fragments/bulk`, {
                method: 'POST',
                headers: context.getRequestHeaders(),
                body: JSON.stringify({ fragment_ids: [...selectedIds], action: 'archive' }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            selectedIds.clear();
            await reload();
            $status.text(`Archived ${data.affected} selected entry/entries.`);
        } catch (err) {
            $status.text(`Bulk archive failed: ${err.message}`);
        }
    });

    $modal.find('#lodge_lore_mgr_bulk_del').on('click', async function () {
        if (selectedIds.size === 0) return;
        if (!bulkDelConfirm) {
            bulkDelConfirm = true;
            $(this).text(`Confirm Delete (${selectedIds.size})`);
            return;
        }
        try {
            const res = await fetch(`${API_BASE}/fragments/bulk`, {
                method: 'POST',
                headers: context.getRequestHeaders(),
                body: JSON.stringify({ fragment_ids: [...selectedIds], action: 'delete' }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            selectedIds.clear();
            await reload();
            $status.text(`Deleted ${data.affected} selected entry/entries.`);
        } catch (err) {
            $status.text(`Bulk delete failed: ${err.message}`);
        }
    });

    let debounceTimer = null;
    $search.on('input', () => {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(reload, 250);
    });
    $filter.on('change', reload);
    $type.on('change', reload);
    $arc.on('change', reload);
    $archived.on('change', reload);
    const toggleArcArchive = async (archiveFlag) => {
        const arcVal = $arc.val();
        if (!arcVal || arcVal === 'all') return;
        $status.text(`${archiveFlag ? 'Archiving' : 'Unarchiving'} "${arcVal}"...`);
        try {
            const res = await fetch(`${API_BASE}/fragments/archive-arc`, {
                method: 'POST',
                headers: context.getRequestHeaders(),
                body: JSON.stringify({ story_arc: arcVal, is_archived_arc: archiveFlag }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            await reload();
            $status.text(`${archiveFlag ? 'Archived' : 'Unarchived'} ${data.updated} fragment(s) in "${arcVal}".`);
        } catch (err) {
            $status.text(`Arc toggle failed: ${err.message}`);
        }
    };
    $modal.find('#lodge_lore_mgr_arc_archive').on('click', () => toggleArcArchive(true));
    $modal.find('#lodge_lore_mgr_arc_unarchive').on('click', () => toggleArcArchive(false));
    const syncLmiActivePill = (val) => {
        $modal.find('.nc-lmi-quick').each(function () {
            const match = String($(this).data('type') || '') === String(val || 'all');
            $(this).toggleClass('is-active', match).css('outline', match ? '1px solid var(--SmartThemeQuoteColor,#d4af37)' : 'none');
        });
    };
    $modal.find('#lodge_lore_mgr_type').on('change', function () { syncLmiActivePill($(this).val()); });
    const syncOrphanPill = () => {
        const isOrph = String($filter.val() || '') === 'orphaned';
        $modal.find('#nc_lmi_orphaned_pill')
            .toggleClass('is-active', isOrph)
            .css('outline', isOrph ? '1px solid #ef4444' : 'none');
    };
    $filter.on('change', syncOrphanPill);
    $modal.on('click', '#nc_lmi_orphaned_pill', function () {
        const nextVal = String($filter.val() || '') === 'orphaned' ? 'all' : 'orphaned';
        $filter.val(nextVal).trigger('change');
    });
    $modal.on('click', '.nc-lmi-quick', function () {
        const t = String($(this).data('type') || 'all');
        syncLmiActivePill(t);
        $modal.find('#lodge_lore_mgr_type').val(t).trigger('change');
    });
    $modal.find('#lodge_lore_mgr_refresh').on('click', reload);
    $modal.find('#lodge_lore_mgr_new_btn').on('click', () => openFragmentEditorModal({
        fragmentId: null,
        distinctArcs: cachedArcs,
        onDone: reload,
    }));
    $modal.find('#lodge_lore_mgr_new_save').on('click', async () => {
        const title = $modal.find('#lodge_lore_mgr_new_title').val().trim();
        const keys = $modal.find('#lodge_lore_mgr_new_keys').val().split(',').map(s => s.trim()).filter(Boolean);
        const vis = $modal.find('#lodge_lore_mgr_new_vis').val();
        const content = $modal.find('#lodge_lore_mgr_new_content').val().trim();
        if (!content) {
            $status.text('Entry content is required.');
            return;
        }
        try {
            const res = await fetch(`${API_BASE}/upsert`, {
                method: 'POST',
                headers: context.getRequestHeaders(),
                body: JSON.stringify({ title, content, trigger_keys: keys, visibility: vis }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            $modal.find('#lodge_lore_mgr_new_title, #lodge_lore_mgr_new_keys, #lodge_lore_mgr_new_content').val('');
            $modal.find('#lodge_lore_mgr_new_box').slideUp(120);
            $status.text(`Created fragment #${data.fragment_id}.`);
            reload();
        } catch (err) {
            $status.text(`Create failed: ${err.message}`);
        }
    });

    reload();
    await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        okButton: 'Close',
    });
}

async function searchArchive({ q = '', chat_type = 'all', character = '', limit = 25, offset = 0 }) {
    const context = SillyTavern.getContext();
    const params = new URLSearchParams({
        q,
        chat_type,
        character,
        limit: String(limit),
        offset: String(offset),
    });
    const res = await fetch(`${API_BASE}/archive/search?${params.toString()}`, {
        headers: context.getRequestHeaders(),
    });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    return await res.json();
}

async function fetchArchiveContext(chatId, messageIndex, chatType) {
    const context = SillyTavern.getContext();
    const params = new URLSearchParams({ chat_type: chatType || '' });
    const res = await fetch(`${API_BASE}/archive/context/${encodeURIComponent(chatId)}/${messageIndex}?${params.toString()}`, {
        headers: context.getRequestHeaders(),
    });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    return await res.json();
}

async function promoteArchiveToFragment(payload) {
    const context = SillyTavern.getContext();
    const res = await fetch(`${API_BASE}/upsert`, {
        method: 'POST',
        headers: context.getRequestHeaders(),
        body: JSON.stringify(payload),
    });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    return await res.json();
}

function buildHighlightedSnippet(content, query) {
    const text = String(content || '');
    const q = String(query || '').trim();
    let snippet = text;

    if (q) {
        const idx = text.toLowerCase().indexOf(q.toLowerCase().split(/\s+/)[0]);
        if (idx > 120) {
            snippet = '...' + text.slice(Math.max(0, idx - 80), idx + 280) + (idx + 280 < text.length ? '...' : '');
        } else if (text.length > 360) {
            snippet = text.slice(0, 360) + '...';
        }
    } else if (text.length > 360) {
        snippet = text.slice(0, 360) + '...';
    }

    let html = escapeHtml(snippet);
    if (q) {
        const terms = [...new Set(q.split(/\s+/).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(t => t.length >= 2))];
        if (terms.length > 0) {
            const re = new RegExp(`(${terms.join('|')})`, 'gi');
            html = html.replace(re, '<mark>$1</mark>');
        }
    }
    return html;
}

function resolveLedgerStTarget({ ctx, chatId, chatType, groupOrCharName }) {
    const cleanChatId = String(chatId || '').trim().replace(/\.jsonl$/i, '');
    const isGroup = String(chatType || '').toLowerCase() === 'group';
    let targetName = String(groupOrCharName || '').trim();
    const targetLower = targetName.toLowerCase();
    if (!isGroup && (!targetName || targetLower === 'unused' || targetLower === 'unknown' || targetLower === 'unknown character')) {
        const m = cleanChatId.match(/^(.+?)\s+-\s+\d{4}-\d{2}-\d{2}@/);
        if (m && m[1] && m[1].trim()) targetName = m[1].trim();
    }

    if (isGroup) {
        const groupsList = Array.isArray(ctx?.groups) ? ctx.groups : [];
        const targetGroup = groupsList.find(g => Array.isArray(g?.chats) && g.chats.includes(cleanChatId))
            || groupsList.find(g => g?.id === targetName || g?.name === targetName)
            || groupsList.find(g => String(g?.name || '').toLowerCase() === targetName.toLowerCase());
        if (!targetGroup) {
            return { found: false, isGroup: true, cleanChatId, targetName, reason: `Group "${targetName || cleanChatId}" is not present in this SillyTavern account.` };
        }
        if (Array.isArray(targetGroup.chats) && !targetGroup.chats.includes(cleanChatId)) {
            return { found: false, isGroup: true, cleanChatId, targetName, targetGroup, reason: `Chat "${cleanChatId}" was not found in group "${targetGroup.name || targetGroup.id}".` };
        }
        return { found: true, isGroup: true, cleanChatId, targetName, targetGroup };
    }

    const chars = Array.isArray(ctx?.characters) ? ctx.characters : [];
    const normName = targetName.toLowerCase();
    let targetCharIdx = chars.findIndex(c =>
        c?.name === targetName
        || c?.avatar === targetName
        || String(c?.avatar || '').replace(/\.png$/i, '') === targetName);
    if (targetCharIdx < 0 && normName) {
        targetCharIdx = chars.findIndex(c =>
            String(c?.name || '').toLowerCase() === normName
            || String(c?.avatar || '').replace(/\.png$/i, '').toLowerCase() === normName);
    }
    if (targetCharIdx < 0) {
        return { found: false, isGroup: false, cleanChatId, targetName, reason: `Character "${targetName || cleanChatId}" is not present in this SillyTavern account.` };
    }
    return { found: true, isGroup: false, cleanChatId, targetName, targetCharIdx, charObj: chars[targetCharIdx] };
}

async function openChatFromLedger({ chatId, chatType, groupOrCharName, messageIndex = null, closeModal = null }) {
    const cleanChatId = String(chatId || '').trim().replace(/\.jsonl$/i, '');
    if (!cleanChatId) {
        if (typeof toastr !== 'undefined') toastr.warning('Missing chat ID.');
        return false;
    }

    const ctx = SillyTavern.getContext();
    const resolved = resolveLedgerStTarget({ ctx, chatId: cleanChatId, chatType, groupOrCharName });
    if (!resolved.found) {
        if (typeof toastr !== 'undefined') toastr.warning(resolved.reason);
        return false;
    }
    const { isGroup, targetGroup, targetCharIdx, charObj } = resolved;

    if (!isGroup && charObj) {
        try {
            const chatsRes = await fetch('/api/characters/chats', {
                method: 'POST',
                headers: { ...ctx.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ avatar_url: charObj.avatar }),
            });
            if (chatsRes.ok) {
                const chatsList = await chatsRes.json();
                if (Array.isArray(chatsList)) {
                    const found = chatsList.some(item => String(item?.file_name || item || '').trim().replace(/\.jsonl$/i, '') === cleanChatId);
                    if (!found) {
                        if (typeof toastr !== 'undefined') toastr.warning(`Chat "${cleanChatId}" is not available for ${charObj.name}.`);
                        return false;
                    }
                }
            }
        } catch { /* fall through and attempt openCharacterChat */ }
    }

    if (typeof closeModal === 'function') {
        closeModal();
    }

    try {
        const scriptMod = await import('../../../../script.js');
        if (isGroup) {
            const groupMod = await import('../../../group-chats.js');
            if (ctx.groupId !== targetGroup.id && typeof groupMod.openGroupById === 'function') {
                await groupMod.openGroupById(targetGroup.id);
            }
            const afterGroupCtx = SillyTavern.getContext();
            if (String(afterGroupCtx.chatId || '').replace(/\.jsonl$/i, '') !== cleanChatId && typeof groupMod.openGroupChat === 'function') {
                await groupMod.openGroupChat(targetGroup.id, cleanChatId);
            }
        } else {
            if ((ctx.groupId || Number(ctx.characterId) !== targetCharIdx) && typeof scriptMod.selectCharacterById === 'function') {
                await scriptMod.selectCharacterById(targetCharIdx, { switchMenu: false });
            }
            const afterCharCtx = SillyTavern.getContext();
            if (String(afterCharCtx.chatId || '').replace(/\.jsonl$/i, '') !== cleanChatId && typeof scriptMod.openCharacterChat === 'function') {
                await scriptMod.openCharacterChat(cleanChatId);
            }
        }

        if (messageIndex !== null && messageIndex !== undefined && Number.isFinite(Number(messageIndex))) {
            const targetIdx = Number(messageIndex);
            let $target = $(`#chat .mes[mesid="${targetIdx}"]`);
            if ($target.length === 0) {
                for (let wait = 0; wait < 20; wait++) {
                    await new Promise(r => setTimeout(r, 100));
                    $target = $(`#chat .mes[mesid="${targetIdx}"]`);
                    if ($target.length > 0 || $('#chat .mes').length > 0) break;
                }
            }
            let guard = 0;
            while ($target.length === 0 && $('#show_more_messages').length > 0 && guard < 60) {
                guard++;
                if (typeof scriptMod.showMoreMessages === 'function') {
                    await scriptMod.showMoreMessages();
                } else {
                    $('#show_more_messages').trigger('click');
                    await new Promise(r => setTimeout(r, 150));
                }
                $target = $(`#chat .mes[mesid="${targetIdx}"]`);
            }
            if ($target.length > 0) {
                $target[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
                $target.addClass('nc-chat-jump-highlight');
                setTimeout(() => $target.removeClass('nc-chat-jump-highlight'), 2600);
            } else if (typeof toastr !== 'undefined') {
                toastr.info(`Opened chat, but message #${targetIdx} is not in the rendered chat.`);
            }
        }
        return true;
    } catch (err) {
        console.error('[nexcore] openChatFromLedger error:', err);
        if (typeof toastr !== 'undefined') toastr.error(`Failed to open chat: ${err.message}`);
        return false;
    }
}

async function openSearchArchiveModal() {
    const context = SillyTavern.getContext();
    const PAGE_SIZE = 25;
    let currentOffset = 0;
    let lastTotal = 0;
    let viewMode = 'sessions'; // 'sessions' | 'messages'
    let onlyOrphaned = false;
    let savedSessionCharFilter = null;
    const selectedSessions = new Set();
    const selectedMessageIds = new Set();

    const $modal = $(`
        <div class="lodge-lore-modal nc-cl-modal">
            <div class="lodge-lore-modal-header" style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;">
                <h3 style="margin:0;">Chat Ledger</h3>
                <span class="nc-cl-subtitle" style="font-size:0.8em;color:var(--nc-text-muted);">Chat Sessions &amp; Archived Dialogue Turns (Separate from World Ledger)</span>
            </div>
            <div class="nc-cl-topbar" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:7px 12px;margin-bottom:8px;border:1px solid var(--nc-border,#333);border-radius:8px;background:rgba(255,255,255,0.03);font-size:0.82em;">
                <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                    <button type="button" id="nc_cl_mode_sessions" class="menu_button nc-cl-mode-btn is-active" style="width:auto;display:inline-flex;align-items:center;white-space:nowrap;padding:4px 11px;font-size:11.5px;line-height:1.2;border-radius:999px;outline:1px solid var(--SmartThemeQuoteColor,#d4af37);">By Chat Session</button>
                    <button type="button" id="nc_cl_mode_messages" class="menu_button nc-cl-mode-btn" style="width:auto;display:inline-flex;align-items:center;white-space:nowrap;padding:4px 11px;font-size:11.5px;line-height:1.2;border-radius:999px;">By Message</button>
                    <button type="button" id="nc_cl_orphaned_pill" class="menu_button" title="Compare DB chat sessions against SillyTavern .jsonl files on disk" style="width:auto;display:inline-flex;align-items:center;white-space:nowrap;padding:4px 11px;font-size:11.5px;line-height:1.2;border-radius:999px;">Orphaned</button>
                    <button type="button" id="nc_cl_filters_toggle" class="menu_button nc-cl-filters-toggle" title="Show or hide search filters"><i class="fa-solid fa-sliders"></i> Filters</button>
                </div>
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                    <label style="display:inline-flex;align-items:center;gap:5px;cursor:pointer;font-size:12px;">
                        <input type="checkbox" id="nc_cl_select_all" /> Select All
                    </label>
                    <button type="button" id="nc_cl_bulk_delete" class="menu_button nexcore-action-btn nexcore-action-btn--danger" disabled>
                        <i class="fa-solid fa-trash"></i> Delete Selected (0)
                    </button>
                </div>
            </div>
            <div class="lodge-lore-modal-toolbar">
                <input id="lodge_lore_arch_q" class="text_pole" type="text" placeholder="Search chat ID, character/group, or message text..." />
                <select id="lodge_lore_arch_type" class="text_pole">
                    <option value="all">All Chats</option>
                    <option value="group">Group Chats</option>
                    <option value="individual">Individual Chats</option>
                </select>
                <input id="lodge_lore_arch_char" class="text_pole" type="text" placeholder="Filter by character / group..." />
                <button id="lodge_lore_arch_go" class="menu_button" type="button">
                    <i class="fa-solid fa-magnifying-glass"></i> Search
                </button>
            </div>
            <div class="lodge-lore-pager">
                <span id="lodge_lore_arch_status" class="lodge-lore-modal-status">Loading Chat Ledger...</span>
                <div class="nexcore-action-group">
                    <button id="lodge_lore_arch_ingest" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" title="Scan and import legacy .jsonl chat files into Database Archive (idempotent SHA-256)"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg> Ingest Legacy Chats</button>
                    <button id="lodge_lore_arch_prev" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" disabled>Prev</button>
                    <button id="lodge_lore_arch_next" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" disabled>Next</button>
                </div>
            </div>
            <div id="lodge_lore_arch_list" class="lodge-lore-archive-list"></div>
        </div>
    `);

    const $q = $modal.find('#lodge_lore_arch_q');
    const $type = $modal.find('#lodge_lore_arch_type');
    const $char = $modal.find('#lodge_lore_arch_char');
    const $status = $modal.find('#lodge_lore_arch_status');
    const $list = $modal.find('#lodge_lore_arch_list');
    const $prev = $modal.find('#lodge_lore_arch_prev');
    const $next = $modal.find('#lodge_lore_arch_next');
    const $ingestBtn = $modal.find('#lodge_lore_arch_ingest');
    const $selectAll = $modal.find('#nc_cl_select_all');
    const $bulkDelBtn = $modal.find('#nc_cl_bulk_delete');

    const closeLedgerModal = () => {
        const $pop = $modal.closest('.popup, dialog');
        const $ok = $pop.find('.popup-button-ok, .popup-button-cancel').first();
        if ($ok.length > 0) {
            $ok.trigger('click');
        } else {
            $('.popup .popup-button-ok').last().trigger('click');
        }
    };

    const clearLocalDraftForChat = (chatId) => {
        const cleanKeyPart = String(chatId || '').trim().replace(/\.jsonl$/i, '').replace(/[^a-zA-Z0-9._-]/g, '_');
        if (!cleanKeyPart) return;
        try { localStorage.removeItem(`nexcore_draft_${cleanKeyPart}`); } catch { /* ignore */ }
    };

    const updateBulkBar = () => {
        const activeSet = viewMode === 'sessions' ? selectedSessions : selectedMessageIds;
        const cnt = activeSet.size;
        $bulkDelBtn
            .html(`<i class="fa-solid fa-trash"></i> ${viewMode === 'sessions' ? 'Scrub' : 'Delete'} Selected (${cnt})`)
            .prop('disabled', cnt === 0);
        const $vis = $list.find(viewMode === 'sessions' ? '.nc-cl-sess-chk' : '.nc-cl-msg-chk');
        $selectAll.prop('checked', $vis.length > 0 && $vis.filter(':checked').length === $vis.length);
    };

    const syncHeaderPills = () => {
        $modal.find('#nc_cl_mode_sessions')
            .toggleClass('is-active', viewMode === 'sessions')
            .css('outline', viewMode === 'sessions' ? '1px solid var(--SmartThemeQuoteColor,#d4af37)' : 'none');
        $modal.find('#nc_cl_mode_messages')
            .toggleClass('is-active', viewMode === 'messages')
            .css('outline', viewMode === 'messages' ? '1px solid var(--SmartThemeQuoteColor,#d4af37)' : 'none');
        $modal.find('#nc_cl_orphaned_pill')
            .toggle(viewMode === 'sessions')
            .toggleClass('is-active', onlyOrphaned)
            .css('outline', onlyOrphaned ? '1px solid #ef4444' : 'none');
        $prev.toggle(viewMode === 'messages');
        $next.toggle(viewMode === 'messages');
    };

    const openConfirmModal = ({ title, bodyHtml, confirmLabel, onConfirm }) => {
        $('#nc_arch_del_overlay').remove();
        const $ov = $(`
            <div id="nc_arch_del_overlay" class="nexcore-native-modal-overlay" role="dialog" aria-modal="true" style="z-index:10060;">
                <div class="nexcore-native-modal" style="max-width:460px;">
                    <div class="nexcore-native-modal-head">
                        <div class="nexcore-native-modal-title" style="color:var(--nc-danger);">${escapeHtml(title)}</div>
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-ad-close">Close</button>
                    </div>
                    <div class="nexcore-native-modal-body" style="font-size:12.5px;line-height:1.5;">${bodyHtml}</div>
                    <div class="nexcore-native-modal-foot" style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-ad-close">Cancel</button>
                        <button type="button" id="nc_ad_confirm" class="menu_button nexcore-action-btn nexcore-action-btn--danger">${escapeHtml(confirmLabel)}</button>
                    </div>
                </div>
            </div>
        `);
        appendTopLayerOverlay($ov);
        const closeAd = () => { $(document).off('keydown.ncAd'); $ov.remove(); };
        $ov.find('.nc-ad-close').on('click', closeAd);
        $ov.on('click', (ev) => { if (ev.target === $ov[0]) closeAd(); });
        $(document).on('keydown.ncAd', (ev) => { if (ev.key === 'Escape') closeAd(); });
        $ov.find('#nc_ad_confirm').on('click', async () => {
            const $b = $ov.find('#nc_ad_confirm').prop('disabled', true);
            try {
                await onConfirm();
                closeAd();
            } catch (err) {
                toastr.error(`Action failed: ${err.message}`);
                $b.prop('disabled', false);
            }
        });
    };

    const scrubChatById = async (chatId) => {
        const res = await fetch(`${API_BASE}/chat/scrub`, {
            method: 'POST',
            headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: chatId }),
        });
        const data = await res.json();
        if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
        clearLocalDraftForChat(chatId);
        return Number(data.totalDeleted || 0);
    };

    const loadSessions = async () => {
        $status.text('Loading chat sessions...');
        try {
            const params = new URLSearchParams({
                q: $q.val().trim(),
                chat_type: $type.val(),
                character: $char.val().trim(),
                orphaned: onlyOrphaned ? '1' : '0',
            });
            const res = await fetch(`${API_BASE}/archive/sessions?${params.toString()}`, {
                headers: context.getRequestHeaders(),
            });
            const rawText = await res.text();
            let data = null;
            try { data = JSON.parse(rawText); } catch { data = null; }
            if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
            const sessions = Array.isArray(data.sessions) ? data.sessions : [];
            const orphCnt = Number(data.orphanedCount || 0);
            $modal.find('#nc_cl_orphaned_pill').text(orphCnt > 0 ? `Orphaned (${orphCnt})` : 'Orphaned');
            $status.text(`Showing ${sessions.length} chat session(s) (${orphCnt} orphaned, ${Number(data.diskFilesCount || 0)} .jsonl files on disk).`);

            $list.empty();
            if (sessions.length === 0) {
                $list.append(`<div class="lodge-lore-modal-status">${onlyOrphaned ? 'No orphaned chat sessions found.' : 'No chat sessions found in database.'}</div>`);
                updateBulkBar();
                return;
            }

            for (const s of sessions) {
                const badge = s.chat_type === 'group' ? 'Group' : 'Individual';
                const checked = !s.is_remote && selectedSessions.has(s.chat_id) ? 'checked' : '';
                const dateRange = [s.first_date, s.last_date].filter(Boolean).map(d => escapeHtml(String(d))).join(' &rarr; ') || 'No date';
                const orphanBadge = s.is_remote
                    ? `<span style="display:inline-block;padding:1px 7px;border-radius:999px;font-size:10.5px;font-weight:600;background:rgba(59,130,246,0.16);border:1px solid rgba(96,165,250,0.45);color:#93c5fd;">Remote (${escapeHtml(s.remote_instance || s.source_instance || 'other')})</span>`
                    : (s.is_orphaned
                        ? `<span style="display:inline-block;padding:1px 7px;border-radius:999px;font-size:10.5px;font-weight:600;background:rgba(239,68,68,0.16);border:1px solid rgba(239,68,68,0.45);color:#fca5a5;">Orphaned (Not on disk)</span>`
                        : '');
                const chkAttrs = s.is_remote
                    ? `disabled data-remote="1" title="Owned by remote instance (${escapeHtml(s.remote_instance || s.source_instance || 'other')}) — excluded from bulk purge"`
                    : checked;
                const stTarget = resolveLedgerStTarget({
                    ctx: context,
                    chatId: s.chat_id,
                    chatType: s.chat_type,
                    groupOrCharName: s.group_or_char_name,
                });
                const missingInSt = !stTarget.found;
                const missingBadge = missingInSt
                    ? `<span style="font-size:10.5px;padding:1px 6px;border-radius:999px;background:rgba(245,158,11,0.14);color:#fbbf24;border:1px solid rgba(245,158,11,0.35);" title="${escapeHtml(stTarget.reason)}">Missing in ST</span>`
                    : '';
                const openDisabled = Boolean(s.is_remote || s.is_orphaned || missingInSt);
                const openTitle = s.is_remote
                    ? `Cannot open: belongs to remote instance (${s.remote_instance})`
                    : (s.is_orphaned
                        ? 'Cannot open: chat file is orphaned / not on local disk'
                        : (missingInSt ? stTarget.reason : 'Close Chat Ledger and open this chat in SillyTavern'));
                const $card = $(`
                    <div class="lodge-lore-archive-card" data-chat-id="${escapeHtml(s.chat_id)}">
                        <div class="lodge-lore-archive-header" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                            <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0;">
                                <input type="checkbox" class="nc-cl-sess-chk" data-chat-id="${escapeHtml(s.chat_id)}" ${chkAttrs} />
                                <span class="lodge-lore-archive-badge">[${badge}]</span>
                                <b>${escapeHtml(s.group_or_char_name)}</b>
                                ${missingBadge}
                                ${orphanBadge}
                                <span style="font-size:11.5px;color:var(--nc-text-muted);">${Number(s.message_count || 0)} msg(s) &bull; ${dateRange}</span>
                            </div>
                            <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                                <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--primary nc-cl-open-chat" ${openDisabled ? 'disabled' : ''} title="${escapeHtml(openTitle)}"><i class="fa-solid fa-comments"></i> Open / Continue</button>
                                <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-cl-view-msgs" title="View messages for this character/chat">View Messages</button>
                                <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--danger nc-cl-scrub-btn" title="Purge chat_sessions, chat_messages, chat_archive, somatic logs, and chat-stamped fragments">Purge / Scrub Chat</button>
                            </div>
                        </div>
                        <div style="font-size:11.5px;color:var(--nc-text-muted);margin-top:4px;word-break:break-all;">Chat ID: <code>${escapeHtml(s.chat_id)}</code></div>
                    </div>
                `);

                $card.find('.nc-cl-open-chat').on('click', async (e) => {
                    e.stopPropagation();
                    const $btn = $(e.currentTarget).prop('disabled', true);
                    const opened = await openChatFromLedger({
                        chatId: s.chat_id,
                        chatType: s.chat_type,
                        groupOrCharName: s.group_or_char_name,
                        closeModal: closeLedgerModal,
                    });
                    if (!opened) $btn.prop('disabled', openDisabled);
                });

                $card.find('.nc-cl-sess-chk').on('change', function (e) {
                    e.stopPropagation();
                    if ($(this).is(':checked')) selectedSessions.add(s.chat_id);
                    else selectedSessions.delete(s.chat_id);
                    updateBulkBar();
                });

                $card.find('.nc-cl-view-msgs').on('click', (e) => {
                    e.stopPropagation();
                    if (savedSessionCharFilter === null) {
                        savedSessionCharFilter = String($char.val() || '');
                    }
                    viewMode = 'messages';
                    onlyOrphaned = false;
                    $char.val(s.group_or_char_name);
                    syncHeaderPills();
                    runSearch(0);
                });

                $card.find('.nc-cl-scrub-btn').on('click', async (e) => {
                    e.stopPropagation();
                    let previewText = '';
                    try {
                        const pRes = await fetch(`${API_BASE}/chat/scrub-preview`, {
                            method: 'POST',
                            headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                            body: JSON.stringify({ chat_id: s.chat_id }),
                        });
                        const pData = await pRes.json();
                        if (pRes.ok && pData?.ok) {
                            const c = pData.counts || {};
                            previewText = `<div style="margin-top:8px;padding:8px 10px;border:1px solid var(--nc-border);border-radius:6px;background:rgba(0,0,0,0.25);">
                                <div>Total DB rows: <strong>${Number(pData.totalCount || 0)}</strong></div>
                                <div>Sessions: <strong>${Number(c.chatSessions || 0)}</strong> &bull; Messages/Archive: <strong>${Number(c.chatMessages || 0) + Number(c.chatArchive || 0)}</strong> &bull; Somatic: <strong>${Number(c.somaticHistory || 0)}</strong> &bull; Snapshots: <strong>${Number(c.turnSnapshots || 0)}</strong> &bull; Fragments: <strong>${Number(c.loreFragments || 0)}</strong></div>
                            </div>`;
                        }
                    } catch { /* ignore */ }
                    openConfirmModal({
                        title: 'Purge / Scrub Chat from NexCore DB',
                        bodyHtml: `Scrub all NexCore DB data for <strong>${escapeHtml(s.chat_id)}</strong>?${previewText}<div style="margin-top:8px;color:var(--nc-text-muted);">Realm-wide canon, character cards, wardrobes, and other chats will not be touched.</div>`,
                        confirmLabel: 'Purge / Scrub Chat',
                        onConfirm: async () => {
                            const totalDel = await scrubChatById(s.chat_id);
                            selectedSessions.delete(s.chat_id);
                            toastr.success(`Scrubbed ${totalDel} record(s) for "${s.chat_id}".`);
                            await loadSessions();
                        },
                    });
                });

                $list.append($card);
            }
            updateBulkBar();
        } catch (err) {
            $status.text(`Session load error: ${err.message}`);
        }
    };

    $ingestBtn.on('click', async () => {
        $ingestBtn.prop('disabled', true);
        $status.text('Ingesting legacy .jsonl chats into Database Archive...');
        try {
            const res = await fetch(`${API_BASE}/archive/ingest-legacy`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({}),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            const msg = `Scanned ${data.filesScanned} file(s): inserted ${data.messagesInserted} new, skipped ${data.duplicatesSkipped} duplicate(s) in ${data.elapsedMs}ms.`;
            $status.text(msg);
            if (typeof toastr !== 'undefined') toastr.success(msg);
            if (viewMode === 'sessions') await loadSessions();
            else if ($q.val().trim() || $char.val().trim()) await runSearch(0);
        } catch (err) {
            $status.text(`Legacy ingest failed: ${err.message}`);
            if (typeof toastr !== 'undefined') toastr.error(`Legacy ingest failed: ${err.message}`);
        } finally {
            $ingestBtn.prop('disabled', false);
        }
    });

    const runSearch = async (offset = 0) => {
        if (viewMode === 'sessions') {
            await loadSessions();
            return;
        }
        currentOffset = Math.max(0, offset);
        $status.text('Searching Chat Ledger messages...');
        try {
            const qVal = $q.val().trim();
            const data = await searchArchive({
                q: qVal,
                chat_type: $type.val(),
                character: $char.val().trim(),
                limit: PAGE_SIZE,
                offset: currentOffset,
            });
            lastTotal = data.total || 0;
            const start = lastTotal === 0 ? 0 : currentOffset + 1;
            const end = currentOffset + data.count;
            $status.text(`Showing ${start}–${end} of ${lastTotal} matching message(s). Click a card to load ±5 turns.`);
            $prev.prop('disabled', currentOffset <= 0);
            $next.prop('disabled', currentOffset + PAGE_SIZE >= lastTotal);

            $list.empty();
            if (!data.results || data.results.length === 0) {
                $list.append('<div class="lodge-lore-modal-status">No matching messages found.</div>');
                updateBulkBar();
                return;
            }

            for (const row of data.results) {
                const badge = row.chat_type === 'group' ? 'Group' : 'Individual';
                const checked = selectedMessageIds.has(Number(row.archive_id)) ? 'checked' : '';
                const stTarget = resolveLedgerStTarget({
                    ctx: context,
                    chatId: row.chat_id,
                    chatType: row.chat_type,
                    groupOrCharName: row.group_or_char_name,
                });
                const missingInSt = !stTarget.found;
                const missingBadge = missingInSt
                    ? `<span style="font-size:10.5px;padding:1px 6px;border-radius:999px;background:rgba(245,158,11,0.14);color:#fbbf24;border:1px solid rgba(245,158,11,0.35);" title="${escapeHtml(stTarget.reason)}">Missing in ST</span>`
                    : '';
                const openMsgTitle = missingInSt
                    ? stTarget.reason
                    : `Open chat and jump to message #${Number(row.message_index)}`;
                const $card = $(`
                    <div class="lodge-lore-archive-card">
                        <div class="lodge-lore-archive-header" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                                <input type="checkbox" class="nc-cl-msg-chk" data-id="${row.archive_id}" ${checked} />
                                <span class="lodge-lore-archive-badge">[${badge}]</span>
                                <b>${escapeHtml(row.group_or_char_name)}</b>
                                ${missingBadge}
                                <span>&bull; Speaker: <b>${escapeHtml(row.sender_name)}</b></span>
                                <span>&bull; #${row.message_index}</span>
                                ${row.send_date ? `<span>&bull; ${escapeHtml(row.send_date)}</span>` : ''}
                            </div>
                            <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                                <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--primary nc-arch-open-msg-btn" ${missingInSt ? 'disabled' : ''} title="${escapeHtml(openMsgTitle)}">
                                    <i class="fa-solid fa-arrow-up-right-from-square"></i> Open #${Number(row.message_index)}
                                </button>
                                <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--danger nc-arch-del-btn" data-id="${row.archive_id}" title="Delete archived message">
                                    <i class="fa-solid fa-trash"></i> Delete
                                </button>
                            </div>
                        </div>
                        <div class="lodge-lore-archive-snippet">${buildHighlightedSnippet(row.content, qVal)}</div>
                        <div class="lodge-lore-archive-context" style="display:none;"></div>
                    </div>
                `);

                $card.find('.nc-arch-open-msg-btn').on('click', async (e) => {
                    e.stopPropagation();
                    const $btn = $(e.currentTarget).prop('disabled', true);
                    const opened = await openChatFromLedger({
                        chatId: row.chat_id,
                        chatType: row.chat_type,
                        groupOrCharName: row.group_or_char_name,
                        messageIndex: row.message_index,
                        closeModal: closeLedgerModal,
                    });
                    if (!opened) $btn.prop('disabled', false);
                });

                $card.find('.nc-cl-msg-chk').on('click', (e) => e.stopPropagation()).on('change', function () {
                    const aid = Number($(this).data('id'));
                    if ($(this).is(':checked')) selectedMessageIds.add(aid);
                    else selectedMessageIds.delete(aid);
                    updateBulkBar();
                });

                $card.find('.nc-arch-del-btn').on('click', (e) => {
                    e.stopPropagation();
                    openConfirmModal({
                        title: 'Delete Archived Message',
                        bodyHtml: `Permanently delete archived message <strong>#${row.message_index}</strong> from <strong>${escapeHtml(row.group_or_char_name)}</strong>?`,
                        confirmLabel: 'Delete',
                        onConfirm: async () => {
                            const delRes = await fetch(`${API_BASE}/archive/${row.archive_id}`, {
                                method: 'DELETE',
                                headers: context.getRequestHeaders(),
                            });
                            const delData = await delRes.json();
                            if (!delRes.ok || !delData.ok) throw new Error(delData.error || `HTTP ${delRes.status}`);
                            selectedMessageIds.delete(Number(row.archive_id));
                            $card.remove();
                            updateBulkBar();
                            toastr.success('Deleted archived message.');
                        },
                    });
                });
                const $ctxBox = $card.find('.lodge-lore-archive-context');
                $ctxBox.on('click', (e) => e.stopPropagation());

                $card.on('click', async () => {
                    if ($ctxBox.is(':visible')) {
                        $ctxBox.slideUp(120);
                        return;
                    }
                    $ctxBox.show().text('Loading ±5 surrounding messages...');
                    try {
                        const ctxData = await fetchArchiveContext(row.chat_id, row.message_index, row.chat_type);
                        $ctxBox.empty();
                        for (const m of ctxData.messages || []) {
                            const isTarget = Number(m.message_index) === Number(row.message_index);
                            const $turn = $(`
                                <div class="lodge-lore-context-msg ${isTarget ? 'lodge-lore-context-target' : ''}">
                                    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:2px;">
                                        <span><b>${escapeHtml(m.sender_name)}</b> (#${m.message_index})</span>
                                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-arch-ctx-jump" style="padding:2px 7px;font-size:11px;" title="Open chat at #${Number(m.message_index)}">Open #${Number(m.message_index)}</button>
                                    </div>
                                    <div>${escapeHtml(m.content)}</div>
                                </div>
                            `);
                            $turn.find('.nc-arch-ctx-jump').on('click', async (ev) => {
                                ev.stopPropagation();
                                await openChatFromLedger({
                                    chatId: row.chat_id,
                                    chatType: row.chat_type,
                                    groupOrCharName: row.group_or_char_name,
                                    messageIndex: m.message_index,
                                    closeModal: closeLedgerModal,
                                });
                            });
                            $ctxBox.append($turn);
                        }

                        const $promoteBtn = $('<button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" style="margin-top:6px;"><i class="fa-solid fa-star"></i> Promote to World Ledger</button>');
                        const $promoteBox = $('<div class="lodge-lore-promote-box" style="display:none;"></div>');
                        $promoteBtn.on('click', () => {
                            if ($promoteBox.children().length === 0) {
                                $promoteBox.html(`
                                    <input type="text" class="text_pole lodge-lore-prom-title" value="${escapeHtml(`${row.group_or_char_name} - ${row.sender_name} (#${row.message_index})`)}" placeholder="Entry title" />
                                    <input type="text" class="text_pole lodge-lore-prom-keys" value="${escapeHtml([row.group_or_char_name, row.sender_name].filter(Boolean).join(', '))}" placeholder="Trigger keys (comma-separated)" />
                                    <textarea class="text_pole lodge-lore-prom-content" rows="4">${escapeHtml(row.content)}</textarea>
                                    <div style="display:flex; gap:8px; align-items:center;">
                                        <label><input type="checkbox" class="lodge-lore-prom-const" /> Constant</label>
                                        <input type="number" class="text_pole lodge-lore-prio-input lodge-lore-prom-prio" value="100" />
                                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--primary lodge-lore-prom-save">Save Entry</button>
                                        <span class="lodge-lore-prom-msg"></span>
                                    </div>
                                `);
                                $promoteBox.find('.lodge-lore-prom-save').on('click', async () => {
                                    const $msg = $promoteBox.find('.lodge-lore-prom-msg').text('Saving...');
                                    try {
                                        const keys = $promoteBox.find('.lodge-lore-prom-keys').val().split(',').map(s => s.trim()).filter(Boolean);
                                        const saved = await promoteArchiveToFragment({
                                            title: $promoteBox.find('.lodge-lore-prom-title').val().trim(),
                                            content: $promoteBox.find('.lodge-lore-prom-content').val().trim(),
                                            trigger_keys: keys,
                                            is_constant: $promoteBox.find('.lodge-lore-prom-const').is(':checked'),
                                            priority: Number($promoteBox.find('.lodge-lore-prom-prio').val()) || 100,
                                            source_chat: row.group_or_char_name,
                                        });
                                        $msg.text(`Saved as fragment #${saved.fragment_id}`);
                                    } catch (err) {
                                        $msg.text(`Error: ${err.message}`);
                                    }
                                });
                            }
                            $promoteBox.slideToggle(120);
                        });
                        $ctxBox.append($promoteBtn, $promoteBox);
                    } catch (err) {
                        $ctxBox.text(`Context load error: ${err.message}`);
                    }
                });

                $list.append($card);
            }
            updateBulkBar();
        } catch (err) {
            $status.text(`Search error: ${err.message}`);
        }
    };

    $modal.find('#nc_cl_filters_toggle').on('click', function () {
        const $tb = $modal.find('.lodge-lore-modal-toolbar');
        const nextOpen = !$tb.hasClass('is-open');
        $tb.toggleClass('is-open', nextOpen);
        $(this).toggleClass('is-active', nextOpen);
    });
    $modal.find('#nc_cl_mode_sessions').on('click', () => {
        if (savedSessionCharFilter !== null) {
            $char.val(savedSessionCharFilter);
            savedSessionCharFilter = null;
        }
        viewMode = 'sessions';
        syncHeaderPills();
        runSearch(0);
    });
    $modal.find('#nc_cl_mode_messages').on('click', () => {
        viewMode = 'messages';
        syncHeaderPills();
        runSearch(0);
    });
    $modal.find('#nc_cl_orphaned_pill').on('click', () => {
        onlyOrphaned = !onlyOrphaned;
        syncHeaderPills();
        runSearch(0);
    });

    $selectAll.on('change', function () {
        const checked = $(this).is(':checked');
        if (viewMode === 'sessions') {
            $list.find('.nc-cl-sess-chk:not(:disabled)').each(function () {
                const cid = String($(this).data('chat-id') || '');
                $(this).prop('checked', checked);
                if (checked && cid) selectedSessions.add(cid);
                else if (cid) selectedSessions.delete(cid);
            });
        } else {
            $list.find('.nc-cl-msg-chk').each(function () {
                const aid = Number($(this).data('id'));
                $(this).prop('checked', checked);
                if (checked && aid > 0) selectedMessageIds.add(aid);
                else if (aid > 0) selectedMessageIds.delete(aid);
            });
        }
        updateBulkBar();
    });

    $bulkDelBtn.on('click', () => {
        if (viewMode === 'sessions') {
            const cids = [...selectedSessions];
            if (cids.length === 0) return;
            openConfirmModal({
                title: `Scrub ${cids.length} Chat Session(s)`,
                bodyHtml: `Purge all NexCore DB data (<code>chat_sessions</code>, <code>chat_messages</code>, <code>chat_archive</code>, somatic logs, turn snapshots, and chat-stamped fragments) for <strong>${cids.length}</strong> selected chat session(s)?`,
                confirmLabel: `Scrub ${cids.length} Session(s)`,
                onConfirm: async () => {
                    let total = 0;
                    for (const cid of cids) {
                        total += await scrubChatById(cid);
                        selectedSessions.delete(cid);
                    }
                    toastr.success(`Scrubbed ${total} DB record(s) across ${cids.length} chat session(s).`);
                    await loadSessions();
                },
            });
        } else {
            const ids = [...selectedMessageIds].filter(n => Number.isInteger(n) && n > 0);
            if (ids.length === 0) return;
            openConfirmModal({
                title: `Delete ${ids.length} Archived Message(s)`,
                bodyHtml: `Permanently delete <strong>${ids.length}</strong> selected message(s) from <code>chat_archive</code>?`,
                confirmLabel: `Delete ${ids.length} Message(s)`,
                onConfirm: async () => {
                    const res = await fetch(`${API_BASE}/archive/bulk-delete`, {
                        method: 'POST',
                        headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                        body: JSON.stringify({ ids }),
                    });
                    const data = await res.json();
                    if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
                    selectedMessageIds.clear();
                    toastr.success(`Deleted ${Number(data.deletedCount || 0)} archived message(s).`);
                    await runSearch(currentOffset);
                },
            });
        }
    });

    $modal.find('#lodge_lore_arch_go').on('click', () => runSearch(0));
    $q.on('keydown', (e) => { if (e.key === 'Enter') runSearch(0); });
    $type.on('change', () => runSearch(0));
    $prev.on('click', () => runSearch(currentOffset - PAGE_SIZE));
    $next.on('click', () => runSearch(currentOffset + PAGE_SIZE));

    syncHeaderPills();
    runSearch(0);
    await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        okButton: 'Close',
    });
}

async function fetchGrowthCharacters() {
    const context = SillyTavern.getContext();
    const res = await fetch(`${API_BASE}/growth/characters`, {
        headers: context.getRequestHeaders(),
    });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    return await res.json();
}

async function fetchGrowthDossier(entityId, full = false) {
    const context = SillyTavern.getContext();
    const qs = full ? '?full=1' : '?full=0';
    const res = await fetch(`${API_BASE}/growth/dossier/${entityId}${qs}`, {
        headers: context.getRequestHeaders(),
    });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    return await res.json();
}

async function saveCharacterGrowth(payload) {
    const context = SillyTavern.getContext();
    const res = await fetch(`${API_BASE}/growth/save`, {
        method: 'POST',
        headers: context.getRequestHeaders(),
        body: JSON.stringify(payload),
    });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    return await res.json();
}

const GROWTH_SECTIONS_SPEC = `Format the output strictly with these four markdown headings:
### Psychological & Emotional Evolution
### Current Dynamics & Key Relationships
### Titles, Roles, Skills & Permanent Status Changes
### Core Boundaries / Behavioral Shifts (What She No Longer Does)`;

async function synthesizeCharacterGrowth(dossier, $status) {
    const context = SillyTavern.getContext();
    if (typeof context.generateRaw !== 'function') {
        throw new Error('SillyTavern.getContext().generateRaw is unavailable');
    }

    const { entity, existingGrowth, loreFragments = [], batches = [] } = dossier;
    const baseline = (entity.summary || '').slice(0, 2500);
    let runningNotes = existingGrowth?.content ? existingGrowth.content : 'None yet (first synthesis).';

    const systemPrompt = [
        `You are the Character Growth Brain for a persistent roleplay simulation.`,
        `Your job is to synthesize ${entity.display_name}'s cumulative evolution beyond her Day 1 baseline so she never resets to Day 1.`,
        `Be concise, factual, and grounded strictly in the provided evidence. Do not invent events.`,
    ].join(' ');

    if (loreFragments.length > 0) {
        $status.text(`Synthesizing ${loreFragments.length} linked lore fragment(s)...`);
        const loreText = loreFragments
            .map(f => `[${f.title || 'Lore'}]\n${String(f.content || '').slice(0, 1200)}`)
            .join('\n\n')
            .slice(0, 10000);

        runningNotes = await context.generateRaw({
            systemPrompt,
            responseLength: 900,
            trimNames: false,
            prompt: [
                `Character: ${entity.display_name}`,
                `Day 1 Baseline:\n${baseline}`,
                `Prior Growth State:\n${runningNotes}`,
                `Chronological Lore Fragments:\n${loreText}`,
                `Update the running growth state by integrating all permanent emotional, relational, title/role, and boundary shifts shown in these lore fragments.`,
                GROWTH_SECTIONS_SPEC,
            ].join('\n\n'),
        });
    }

    for (let i = 0; i < batches.length; i++) {
        $status.text(`Synthesizing archive batch ${i + 1} of ${batches.length} (${batches[i].length} msgs)...`);
        const batchText = batches[i]
            .map(m => `[${m.send_date || 'undated'} | ${m.group_or_char_name} | #${m.message_index}] ${m.sender_name}: ${String(m.content || '').slice(0, 4000)}`)
            .join('\n')
            .slice(0, 340000);

        runningNotes = await context.generateRaw({
            systemPrompt,
            responseLength: 900,
            trimNames: false,
            prompt: [
                `Character: ${entity.display_name}`,
                `Day 1 Baseline:\n${baseline}`,
                `Current Running Growth State (preserve prior permanent developments unless superseded):\n${runningNotes}`,
                `Chronological Scene Log (Batch ${i + 1}/${batches.length}):\n${batchText}`,
                `Integrate any new emotional, relational, title/role, skill, or behavioral shifts from this batch into the updated growth addendum.`,
                GROWTH_SECTIONS_SPEC,
            ].join('\n\n'),
        });
    }

    return String(runningNotes || '').trim();
}

async function openCharacterGrowthModal() {
    const context = SillyTavern.getContext();
    const $modal = $(`
        <div class="lodge-lore-modal">
            <div class="lodge-lore-growth-split">
                <div class="lodge-lore-growth-sidebar">
                    <input id="lodge_lore_growth_search" class="text_pole" type="text" placeholder="Filter characters..." />
                    <div id="lodge_lore_growth_roster" class="lodge-lore-growth-roster"></div>
                </div>
                <div class="lodge-lore-growth-main">
                    <div class="lodge-lore-modal-toolbar">
                        <select id="lodge_lore_growth_char" class="text_pole"></select>
                        <button id="lodge_lore_growth_synth" class="menu_button" type="button">
                            <i class="fa-solid fa-wand-magic-sparkles"></i> Synthesize Evolution
                        </button>
                        <button id="lodge_lore_growth_save" class="menu_button" type="button">
                            <i class="fa-solid fa-floppy-disk"></i> Save Growth to Database
                        </button>
                    </div>
                    <div id="lodge_lore_growth_stats" class="lodge-lore-growth-stats">Loading characters...</div>
                    <div id="lodge_lore_growth_status" class="lodge-lore-modal-status">Select a character to inspect their dossier.</div>
                    <textarea id="lodge_lore_growth_text" class="text_pole lodge-lore-growth-textarea" placeholder="Synthesized [Character Growth] addendum will appear here for review/editing..."></textarea>
                    <div class="lodge-lore-growth-controls">
                        <label><input id="lodge_lore_growth_const" type="checkbox" checked /> Constant when character is active</label>
                        <label>Priority: <input id="lodge_lore_growth_prio" class="text_pole lodge-lore-prio-input" type="number" value="100" /></label>
                        <label><input id="lodge_lore_growth_full" type="checkbox" /> Full Re-Synthesis (ignore delta)</label>
                    </div>
                </div>
            </div>
        </div>
    `);

    const $rosterSearch = $modal.find('#lodge_lore_growth_search');
    const $rosterList = $modal.find('#lodge_lore_growth_roster');
    const $select = $modal.find('#lodge_lore_growth_char');
    const $stats = $modal.find('#lodge_lore_growth_stats');
    const $status = $modal.find('#lodge_lore_growth_status');
    const $textarea = $modal.find('#lodge_lore_growth_text');
    const $const = $modal.find('#lodge_lore_growth_const');
    const $prio = $modal.find('#lodge_lore_growth_prio');
    const $full = $modal.find('#lodge_lore_growth_full');
    const $synthBtn = $modal.find('#lodge_lore_growth_synth');
    const $saveBtn = $modal.find('#lodge_lore_growth_save');

    let allChars = [];
    let currentDossier = null;

    const renderRoster = (selectedId) => {
        const q = $rosterSearch.val().trim().toLowerCase();
        $rosterList.empty();
        for (const c of allChars) {
            if (q && !c.display_name.toLowerCase().includes(q)) continue;
            const $item = $(`
                <div class="lodge-lore-roster-item ${Number(c.entity_id) === Number(selectedId) ? 'active' : ''}" data-id="${c.entity_id}">
                    <span>${escapeHtml(c.display_name)}</span>
                    ${c.has_growth ? '<span class="lodge-lore-type-badge" data-type="character_growth">GROWTH</span>' : ''}
                </div>
            `);
            $item.on('click', () => {
                $select.val(String(c.entity_id));
                $full.prop('checked', false);
                renderRoster(c.entity_id);
                loadDossier(c.entity_id, false);
            });
            $rosterList.append($item);
        }
    };

    const loadDossier = async (entityId, forceFull = null) => {
        if (!entityId) return;
        $status.text('Loading character dossier...');
        try {
            const useFull = forceFull === null ? $full.is(':checked') : Boolean(forceFull);
            const dossier = await fetchGrowthDossier(entityId, useFull);
            currentDossier = dossier;
            const baselineLen = (dossier.entity?.summary || '').length;
            const loreCount = (dossier.loreFragments || []).length;
            const msgCount = dossier.totalMessages || 0;
            const hasExisting = Boolean(dossier.existingGrowth);
            const modeLabel = dossier.incremental ? 'Incremental Delta' : 'Full History';

            $stats.html(`
                <span><b>Day 1 Baseline:</b> ${baselineLen} chars</span>
                <span><b>Linked Lore:</b> ${loreCount} entry/entries</span>
                <span><b>Archive Messages (${modeLabel}):</b> ${msgCount} (${(dossier.batches || []).length} batch(es))</span>
                <span><b>Living Growth Record:</b> ${hasExisting ? `Exists (#${dossier.existingGrowth.fragment_id})` : 'Not yet created'}</span>
            `);

            if (hasExisting) {
                if (forceFull === null) {
                    $full.prop('checked', false);
                }
                $textarea.val(dossier.existingGrowth.content || '');
                $const.prop('checked', dossier.existingGrowth.is_constant === undefined ? true : Boolean(dossier.existingGrowth.is_constant));
                $prio.val(Number(dossier.existingGrowth.priority ?? 100));
                $status.text(
                    dossier.incremental
                        ? `Incremental mode: ${msgCount} new message(s) since last growth update.`
                        : 'Full Re-Synthesis mode: loaded full history.',
                );
            } else {
                $full.prop('checked', true);
                $textarea.val('');
                $const.prop('checked', true);
                $prio.val(100);
                $status.text('No [Character Growth] record yet. Click "Synthesize Evolution" to generate one.');
            }
        } catch (err) {
            $status.text(`Failed to load dossier: ${err.message}`);
        }
    };

    try {
        const data = await fetchGrowthCharacters();
        const chars = data.characters || [];
        allChars = chars;
        const activeSoloName = !context.groupId
            ? (context.characters || [])[context.characterId]?.name?.toLowerCase()
            : '';

        let defaultId = chars[0]?.entity_id;
        for (const c of chars) {
            const label = c.has_growth ? `${c.display_name} [Growth Saved]` : c.display_name;
            $select.append(`<option value="${c.entity_id}">${escapeHtml(label)}</option>`);
            if (activeSoloName && c.display_name.toLowerCase() === activeSoloName) {
                defaultId = c.entity_id;
            }
        }
        renderRoster(defaultId);
        if (defaultId) {
            $select.val(String(defaultId));
            await loadDossier(defaultId);
        } else {
            $stats.text('No character entities found in database.');
        }
    } catch (err) {
        $stats.text(`Error loading character list: ${err.message}`);
    }

    $rosterSearch.on('input', () => renderRoster(Number($select.val())));
    $select.on('change', () => {
        $full.prop('checked', false);
        const eid = Number($select.val());
        renderRoster(eid);
        loadDossier(eid, false);
    });
    $full.on('change', () => loadDossier(Number($select.val()), $full.is(':checked')));

    $synthBtn.on('click', async () => {
        if (!currentDossier) return;
        $synthBtn.prop('disabled', true);
        $saveBtn.prop('disabled', true);
        try {
            const result = await synthesizeCharacterGrowth(currentDossier, $status);
            $textarea.val(result);
            $status.text('Synthesis complete. Review/edit the addendum below, then click "Save Growth to Database".');
        } catch (err) {
            $status.text(`Synthesis failed: ${err.message}`);
        } finally {
            $synthBtn.prop('disabled', false);
            $saveBtn.prop('disabled', false);
        }
    });

    $saveBtn.on('click', async () => {
        const entityId = Number($select.val());
        const growthContent = $textarea.val().trim();
        if (!entityId || !growthContent) {
            $status.text('Nothing to save: select a character and ensure the growth text is non-empty.');
            return;
        }
        $saveBtn.prop('disabled', true);
        $status.text('Saving [Character Growth] to database...');
        try {
            const saved = await saveCharacterGrowth({
                entityId,
                growthContent,
                isConstant: $const.is(':checked'),
                priority: Number($prio.val()) || 10,
            });
            $status.text(`Saved "${saved.title}" as World Ledger entry #${saved.fragment_id}.`);
            await loadDossier(entityId);
        } catch (err) {
            $status.text(`Save failed: ${err.message}`);
        } finally {
            $saveBtn.prop('disabled', false);
        }
    });

    await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        okButton: 'Close',
    });
}

let autoDistillInFlight = false;
const lastDistilledMsgByChat = new Map();

function getCurrentChatDescriptor(context) {
    const isGroup = Boolean(context.groupId);
    const chatType = isGroup ? 'group' : 'individual';
    const rawChatId = typeof context.getCurrentChatId === 'function'
        ? context.getCurrentChatId()
        : context.chatId;
    const chatId = String(rawChatId || '').replace(/\.jsonl$/i, '').trim();

    let groupOrCharName = '';
    if (isGroup) {
        groupOrCharName = (context.groups || []).find(g => g.id === context.groupId)?.name || chatId;
    } else {
        groupOrCharName = (context.characters || [])[context.characterId]?.name || chatId;
    }
    return { chatType, chatId, groupOrCharName };
}

async function archiveMessageAtIndex(messageIndex) {
    const context = SillyTavern.getContext();
    const settings = getSettings();
    if (!settings.autoArchive) return;

    const chat = context.chat || [];
    const idx = Number(messageIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= chat.length) return;

    const msg = chat[idx];
    const content = String(msg?.mes || '').trim();
    if (!content) return;

    const { chatType, chatId, groupOrCharName } = getCurrentChatDescriptor(context);
    if (!chatId) return;

    try {
        await fetch(`${API_BASE}/archive/append`, {
            method: 'POST',
            headers: context.getRequestHeaders(),
            body: JSON.stringify({
                chat_type: chatType,
                chat_id: chatId,
                group_or_char_name: groupOrCharName,
                message_index: idx,
                sender_name: msg.name || (msg.is_user ? context.name1 : groupOrCharName),
                is_user: Boolean(msg.is_user),
                send_date: msg.send_date || new Date().toISOString(),
                content,
            }),
        });
    } catch (err) {
        console.warn('[lodge-lore] Auto-archive failed:', err);
    }
}

async function maybeTriggerAutoDistill(messageIndex) {
    const context = SillyTavern.getContext();
    const settings = getSettings();
    if (!settings.autoDistill) return;
    if (autoDistillInFlight) return;

    const chat = context.chat || [];
    const idx = Number(messageIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= chat.length) return;

    const msg = chat[idx];
    if (!msg || msg.is_user || msg.is_system || msg.extra?.isSmallSys || !String(msg.mes || '').trim()) {
        return;
    }

    const { chatId, groupOrCharName } = getCurrentChatDescriptor(context);
    if (!chatId) return;

    // Prevent duplicate triggers for the same message index across CHARACTER_MESSAGE_RENDERED & MESSAGE_RECEIVED
    if (lastDistilledMsgByChat.get(chatId) === idx) return;

    if (!settings.autoDistillProgress || typeof settings.autoDistillProgress !== 'object') {
        settings.autoDistillProgress = {};
    }

    const interval = Math.max(5, Number(settings.distillInterval) || 20);
    const lastIdx = Math.max(0, Number(settings.autoDistillProgress[chatId] ?? 0));
    const currentCount = chat.length;
    if ((currentCount - lastIdx) < interval) {
        return;
    }

    const windowMsgs = chat
        .slice(lastIdx, currentCount)
        .filter(m => m && !m.is_system && !m.extra?.isSmallSys && String(m.mes || '').trim());
    if (windowMsgs.length === 0) return;

    autoDistillInFlight = true;
    lastDistilledMsgByChat.set(chatId, idx);
    console.log(`[lodge-lore] Auto-distill triggered for ${chatId} (msgs ${lastIdx}–${currentCount})`);
    if (typeof toastr !== 'undefined' && typeof toastr.info === 'function') {
        toastr.info(`Auto-distilling msgs ${lastIdx}–${currentCount}...`);
    }

    try {
        const activeChars = getActiveCharacterNames(context);
        const realmMeta = await resolveActiveRealmMeta();
        const transcript = windowMsgs
            .map((m, i) => `[#${lastIdx + i}] ${m.name || 'Unknown'}: ${String(m.mes || '').trim()}`)
            .join('\n');

        let committedCount = 0;
        let usedBackend = false;
        try {
            const res = await fetch(`${API_BASE}/distill`, {
                method: 'POST',
                headers: context.getRequestHeaders(),
                body: JSON.stringify({
                    messages: windowMsgs.map(m => ({ speaker: m.name || 'Unknown', text: String(m.mes || '').trim() })),
                    transcript,
                    realm: realmMeta.realmSlug === 'Director_Booth' ? 'Director_Booth' : undefined,
                    realm_id: realmMeta.realmId,
                    realm_name: realmMeta.realmName,
                    story_arc: realmMeta.storyArc,
                    participants: activeChars,
                    chat_name: groupOrCharName,
                    source_chat: chatId,
                    autoCommit: true,
                }),
            });
            const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
            if (res.ok && data.ok) {
                usedBackend = true;
                committedCount = Number(data.committed?.facts || 0) + Number(data.committed?.growth || 0);
            } else {
                throw new Error(data.error || `HTTP ${res.status}`);
            }
        } catch (backendErr) {
            // Fallback to active ST LLM if backend distill is unavailable
            if (typeof context.generateRaw !== 'function') {
                throw backendErr;
            }
            const res = await distillRecentScene({ autoSave: true });
            committedCount = (res.facts?.length || 0) + (res.characterGrowth?.length || 0);
            usedBackend = true;
        }

        if (usedBackend) {
            settings.autoDistillProgress[chatId] = currentCount;
            if (typeof context.saveSettingsDebounced === 'function') {
                context.saveSettingsDebounced();
            }
            if (typeof toastr !== 'undefined' && typeof toastr.success === 'function') {
                toastr.success(`Auto-distilled ${committedCount} beats to database`);
            }
        }
    } catch (err) {
        console.warn('[lodge-lore] Background auto-distill failed:', err);
        if (typeof toastr !== 'undefined' && typeof toastr.warning === 'function') {
            toastr.warning(`Auto-distill failed: ${err.message}`);
        }
    } finally {
        autoDistillInFlight = false;
    }
}

async function fetchLodgeState(realm = getActiveRealm()) {
    const context = SillyTavern.getContext();
    const qs = realm ? `?realm=${encodeURIComponent(realm)}` : '';
    const res = await fetch(`${API_BASE}/state${qs}`, { headers: context.getRequestHeaders() });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return await res.json();
}

async function updateLodgeState(payload) {
    const context = SillyTavern.getContext();
    const res = await fetch(`${API_BASE}/state/update`, {
        method: 'POST',
        headers: context.getRequestHeaders(),
        body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return await res.json();
}

async function createLocation(displayName, summary = '', realmSlug = getActiveRealm()) {
    const context = SillyTavern.getContext();
    const res = await fetch(`${API_BASE}/locations`, {
        method: 'POST',
        headers: context.getRequestHeaders(),
        body: JSON.stringify({ display_name: displayName, summary, realm_slug: realmSlug }),
    });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data.location;
}

async function renameLocation(entityId, displayName) {
    const context = SillyTavern.getContext();
    const res = await fetch(`${API_BASE}/locations/${entityId}`, {
        method: 'PATCH',
        headers: context.getRequestHeaders(),
        body: JSON.stringify({ display_name: displayName }),
    });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data.location;
}

async function deleteLocation(entityId) {
    const context = SillyTavern.getContext();
    const res = await fetch(`${API_BASE}/locations/${entityId}`, {
        method: 'DELETE',
        headers: context.getRequestHeaders(),
    });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
}

const LAST_ESTATE_KEY = 'lodge_lore_last_estate';
const REALM_SHORT_LABELS = {
    Director_Booth: "Director's Booth",
};

function getLastEstate() {
    try {
        return localStorage.getItem(LAST_ESTATE_KEY) || 'default_world';
    } catch {
        return 'default_world';
    }
}

function setLastEstate(slug) {
    if (!slug || slug === 'auto' || slug === 'all') return;
    try {
        localStorage.setItem(LAST_ESTATE_KEY, slug);
    } catch {
        // ignore
    }
}

function resolveAutoDetectEstateSlug(context) {
    const activeChars = getActiveCharacterNames(context);
    const groupName = context.groupId
        ? ((context.groups || []).find(g => g.id === context.groupId)?.name || '')
        : '';
    const recent = getRecentSceneText(context.chat, 4);
    const hay = `${groupName} ${activeChars.join(' ')} ${recent}`.toLowerCase();


    if (/\bdefault world\b/.test(hay)) return 'default_world';
    return getLastEstate();
}

async function openLodgeStateModal(options = {}) {
    const {
        initialRealmSlug = null,
        initialSearch = '',
        focusEntityId = null,
    } = (options && typeof options === 'object' && !options.originalEvent && !options.currentTarget) ? options : {};
    const context = SillyTavern.getContext();
    const $modal = $(`
        <div class="lodge-lore-modal lodge-lore-state-modal">
            <div class="lodge-lore-modal-header" style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;">
                <h3 style="margin:0;">RP Roster</h3>
                <div style="display:flex;align-items:center;gap:8px;">
                    <span class="nc-roster-subtitle" style="font-size:0.8em;color:var(--nc-text-muted);">Scene &amp; Location Overview — Click any character name to open Dossier</span>
                    <button type="button" id="nc_roster_realms_toggle" class="menu_button nc-roster-realms-toggle" title="Show or hide realm filters and realm actions" style="width:auto;white-space:nowrap;flex-shrink:0;padding:4px 10px;font-size:11.5px;line-height:1.2;border-radius:999px;"><i class="fa-solid fa-sliders"></i> Realms / Filters</button>
                </div>
            </div>
            <datalist id="ll-assignment-presets">
                <option value="Off-Duty / Personal Time"></option>
                <option value="Breakfast / Dinner Service"></option>
                <option value="Bartending & Lounge Duty"></option>
                <option value="Housekeeping & Suite Prep"></option>
                <option value="Culinary / Kitchen Prep"></option>
                <option value="Operations & Admin Hub"></option>
                <option value="Equestrian & Stables Care"></option>
                <option value="Dock, Boat & Watercraft Ops"></option>
                <option value="Groundskeeping & Trail Patrol"></option>
                <option value="Estate Security & Perimeter"></option>
                <option value="Mistress Oversight / Briefing"></option>
                <option value="Atelier & Wardrobe Styling"></option>
                <option value="Solarium / Nursery Duty"></option>
                <option value="Private Training / Protocol"></option>
                <option value="Out in Town (Errands)"></option>
                <option value="Hosting / Entertaining Guests"></option>
                <option value="Resting / Retired for Night"></option>
            </datalist>
            <datalist id="ll-status-presets">
                <option value="Alert & On Duty"></option>
                <option value="Relaxed & Off-Duty"></option>
                <option value="Playful / Teasing"></option>
                <option value="Focused & Professional"></option>
                <option value="Warm & Welcoming"></option>
                <option value="Eager to Please"></option>
                <option value="Tired / Winding Down"></option>
                <option value="Sore / Post-Training"></option>
                <option value="Recovering / Resting"></option>
                <option value="Flushed / Aroused"></option>
                <option value="Tipsy / Celebrating"></option>
                <option value="Anxious / On Edge"></option>
                <option value="Guarded / Reserved"></option>
                <option value="Awaiting Orders"></option>
                <option value="Disciplined / Submissive"></option>
            </datalist>
            <div class="nc-roster-realms-bar" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
                <div id="lodge_lore_realm_bar" class="lodge-lore-realm-bar" style="flex:1 1 auto;margin-bottom:0;"></div>
                <div class="nexcore-action-group">
                    <button id="nexcore_roster_new_realm_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" title="Create a new world realm">+ New Realm</button>
                    <button id="nexcore_roster_rename_realm_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" title="Rename the active realm">Rename Realm</button>
                    <button id="nexcore_roster_delete_realm_btn" class="menu_button nexcore-action-btn nexcore-action-btn--danger" type="button" title="Delete the active realm">Delete Realm</button>
                </div>
            </div>

            <div class="lodge-lore-tabs" style="margin-bottom:6px;">
                <button id="nc_roster_tab_chars_btn" class="menu_button lodge-lore-tab-btn active" type="button">
                    <i class="fa-solid fa-users"></i> Characters &amp; Cast
                </button>
                <button id="nc_roster_tab_world_btn" class="menu_button lodge-lore-tab-btn" type="button">
                    <i class="fa-solid fa-map-location-dot"></i> Locations, Realms &amp; World State
                </button>
                <button id="nc_roster_tab_rel_btn" class="menu_button lodge-lore-tab-btn" type="button">
                    <i class="fa-solid fa-heart-pulse"></i> Relationships &amp; Knowledge
                </button>
            </div>
            <div id="nc_roster_pane_rel" class="nc-roster-pane-rel" style="display:none;overflow-y:auto;max-height:calc(82vh - 175px);padding-right:6px;">
                <div class="nc-roster-rel-grid" style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
                    <div class="lodge-lore-loc-panel" style="padding:10px;">
                        <div style="font-weight:700;font-size:13px;margin-bottom:8px;">Per-Pair Relationship Gauges</div>
                        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:6px;">
                            <select id="nc_p9_rel_a" class="text_pole" style="margin:0;font-size:12px;"></select>
                            <select id="nc_p9_rel_b" class="text_pole" style="margin:0;font-size:12px;"></select>
                        </div>
                        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;margin-bottom:6px;font-size:11.5px;">
                            <label>Trust (-100..100)<input id="nc_p9_rel_trust" class="text_pole" type="number" min="-100" max="100" value="0" style="margin:2px 0 0;" /></label>
                            <label>Tension (0..100)<input id="nc_p9_rel_tension" class="text_pole" type="number" min="0" max="100" value="0" style="margin:2px 0 0;" /></label>
                            <label>Affinity (-100..100)<input id="nc_p9_rel_affinity" class="text_pole" type="number" min="-100" max="100" value="0" style="margin:2px 0 0;" /></label>
                        </div>
                        <div style="display:flex;gap:6px;margin-bottom:8px;">
                            <input id="nc_p9_rel_label" class="text_pole" type="text" placeholder="Dynamic note (e.g. Guarded allies)..." style="flex:1;margin:0;font-size:12px;" />
                            <button id="nc_p9_rel_save" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button">Save Pair</button>
                        </div>
                        <div id="nc_p9_rel_list" style="display:flex;flex-direction:column;gap:6px;max-height:36vh;overflow-y:auto;"></div>
                    </div>
                    <div class="lodge-lore-loc-panel" style="padding:10px;">
                        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
                            <strong style="font-size:13px;">Who Knows What (Fog of War)</strong>
                            <button id="nc_p9_km_refresh" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button">Refresh</button>
                        </div>
                        <div id="nc_p9_km_list" style="display:flex;flex-direction:column;gap:6px;max-height:46vh;overflow-y:auto;"></div>
                    </div>
                </div>
            </div>
            <div id="nc_roster_pane_world" style="display:none;overflow-y:auto;max-height:calc(82vh - 175px);padding-right:6px;">
            <div style="display:flex;justify-content:flex-end;margin-bottom:6px;">
                <button id="nc_roster_spatial_map_btn" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button" title="Open Interactive 2D Architectural Spatial Map for this Realm">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21"/><line x1="9" y1="3" x2="9" y2="18"/><line x1="15" y1="6" x2="15" y2="21"/></svg> Spatial Map
                </button>
            </div>
            <details id="nexcore_env_drawer" class="lodge-lore-loc-panel" style="margin-bottom:6px;" open>
                <summary class="lodge-lore-loc-summary">
                    <span id="nexcore_env_summary">&#9656; Environment &amp; Chronometry: Loading...</span>
                </summary>
                <div class="nexcore-env-grid">
                    <label class="lodge-dossier-state-field">
                        <span>In-World Date/Time</span>
                        <input id="nexcore_env_dt" class="text_pole" type="datetime-local" />
                    </label>
                    <label class="lodge-dossier-state-field">
                        <span>Weather</span>
                        <input id="nexcore_env_weather" class="text_pole" type="text" placeholder="e.g. Crisp Autumn Breeze" />
                    </label>
                    <label class="lodge-dossier-state-field" style="max-width:100px;">
                        <span>Temp (°C)</span>
                        <input id="nexcore_env_temp" class="text_pole" type="number" />
                    </label>
                    <label class="lodge-dossier-state-field">
                        <span>Ambient Lighting</span>
                        <input id="nexcore_env_lighting" class="text_pole" type="text" placeholder="Warm hearthlight..." />
                    </label>
                    <label class="lodge-dossier-state-field" style="max-width:95px;">
                        <span>Min / Turn</span>
                        <input id="nexcore_env_mpt" class="text_pole" type="number" min="1" max="1440" />
                    </label>
                    <div class="nexcore-action-group" style="align-self:flex-end;">
                        <button id="nexcore_env_save_btn" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button">Save Env</button>
                    </div>
                </div>
            </details>

            <details id="lodge_lore_loc_drawer" class="lodge-lore-loc-panel" open>
                <summary class="lodge-lore-loc-summary">
                    <span id="lodge_lore_loc_summary_text">&#9656; Manage Locations (0)</span>
                </summary>
                <div class="lodge-lore-loc-add">
                    <input id="lodge_lore_loc_new_name" class="text_pole" type="text" placeholder="New location name..." />
                    <input id="lodge_lore_loc_new_desc" class="text_pole" type="text" placeholder="Optional short description..." />
                    <button id="lodge_lore_loc_add_btn" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button">
                        <i class="fa-solid fa-plus"></i> Add Location
                    </button>
                </div>
                <div id="lodge_lore_loc_list" class="lodge-lore-loc-list"></div>
                <div class="nexcore-edges-section">
                    <div class="nexcore-edges-title">Spatial Connections (Edges — Sight-Lines &amp; Acoustic Bleed)</div>
                    <div class="nexcore-edges-form">
                        <select id="nexcore_edge_from" class="text_pole"></select>
                        <select id="nexcore_edge_type" class="text_pole" style="max-width:130px;">
                            <option value="door">Door</option>
                            <option value="archway">Archway</option>
                            <option value="stairs">Stairs</option>
                            <option value="corridor">Corridor</option>
                            <option value="open_grounds">Open Grounds</option>
                            <option value="locked_gate">Locked Gate</option>
                        </select>
                        <select id="nexcore_edge_to" class="text_pole"></select>
                        <label class="checkbox_label"><input id="nexcore_edge_locked" type="checkbox" /><span>Locked</span></label>
                        <label class="checkbox_label"><input id="nexcore_edge_los" type="checkbox" /><span>Line of Sight</span></label>
                        <label class="checkbox_label"><input id="nexcore_edge_bleed" type="checkbox" /><span>Acoustic Bleed</span></label>
                        <button id="nexcore_edge_add_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button">+ Link Rooms</button>
                    </div>
                    <div id="nexcore_edges_list" class="nexcore-edges-list"></div>
                </div>
                <div class="nexcore-edges-section" id="nexcore_objects_section">
                    <div class="nexcore-edges-title">Room Props &amp; Persistent Objects</div>
                    <div class="nexcore-edges-form">
                        <select id="nexcore_obj_loc" class="text_pole"></select>
                        <input id="nexcore_obj_name" class="text_pole" type="text" placeholder="Object name (e.g. Brass Key)..." style="flex:1 1 210px;min-width:180px;" />
                        <select id="nexcore_obj_type" class="text_pole" style="max-width:120px;">
                            <option value="prop">Prop</option>
                            <option value="furniture">Furniture</option>
                            <option value="container">Container</option>
                            <option value="fixture">Fixture</option>
                            <option value="document">Document</option>
                        </select>
                        <label class="checkbox_label"><input id="nexcore_obj_locked" type="checkbox" /><span>Locked</span></label>
                        <button id="nexcore_obj_add_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button">+ Add Prop</button>
                        <button id="nexcore_obj_seed_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" title="Seed category-grounded room props from lore and spatial renders">Seed Props</button>
                    </div>
                    <div id="nexcore_objects_count" style="font-size:11px;color:var(--nc-text-muted);margin:4px 0 2px;"></div>
                    <div id="nexcore_objects_list" class="nexcore-edges-list" style="max-height:240px;overflow-y:auto;padding:2px;"></div>
                </div>
                <div class="nexcore-edges-section" id="nexcore_triggers_section">
                    <div class="nexcore-edges-title">Zone Tripwires &amp; Automated Triggers</div>
                    <div class="nexcore-edges-form">
                        <input id="nexcore_trig_name" class="text_pole" type="text" placeholder="Trigger name..." style="max-width:150px;" />
                        <select id="nexcore_trig_cond" class="text_pole" style="max-width:145px;">
                            <option value="on_enter_location">On Enter Room</option>
                            <option value="on_time_of_day">On Time of Day</option>
                            <option value="on_keyword">On Keyword</option>
                            <option value="on_object_state">On Object State</option>
                        </select>
                        <select id="nexcore_trig_loc" class="text_pole" style="max-width:150px;"></select>
                        <input id="nexcore_trig_val" class="text_pole" type="text" placeholder="Condition value..." style="max-width:140px;" />
                        <input id="nexcore_trig_note" class="text_pole" type="text" placeholder="Director note / action..." style="max-width:180px;" />
                        <button id="nexcore_trig_add_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button">+ Add Trigger</button>
                    </div>
                    <div id="nexcore_triggers_list" class="nexcore-edges-list"></div>
                </div>
            </details>

            </div>
            <div id="nc_roster_pane_chars">
            <div class="lodge-lore-state-toolbar">
                <input id="lodge_lore_state_search" class="text_pole" type="text" placeholder="Search character, location, attire, or role..." />
                <div id="lodge_lore_filter_pills" class="lodge-lore-filter-pills">
                    <button type="button" class="menu_button lodge-lore-filter-pill active" data-filter="all">All</button>
                    <button type="button" class="menu_button lodge-lore-filter-pill" data-filter="assigned">Active / Assigned</button>
                    <button type="button" class="menu_button lodge-lore-filter-pill" data-filter="unset">Unset</button>
                    <button type="button" class="menu_button lodge-lore-filter-pill" data-filter="unsaved">Unsaved</button>
                </div>
                <button id="lodge_lore_state_save_all" class="menu_button" type="button" disabled>
                    <i class="fa-solid fa-floppy-disk"></i> Save All Modified (0)
                </button>
            </div>

            <div id="lodge_lore_bulk_bar" class="lodge-lore-bulk-bar" style="display:none;">
                <span id="lodge_lore_bulk_count">0 selected</span> &rarr; Move to Estate:
                <select id="lodge_lore_bulk_realm" class="text_pole" style="width:auto; min-width:170px;"></select>
                <button id="lodge_lore_bulk_apply" class="menu_button" type="button">Apply</button>
            </div>

            <div id="lodge_lore_state_status" class="lodge-lore-modal-status">Loading World State...</div>

            <div class="lodge-lore-table-wrap lodge-lore-state-table-wrap">
                <table class="lodge-lore-table lodge-lore-state-table">
                    <colgroup>
                        <col style="width: 195px;" />
                        <col style="width: 140px;" />
                        <col style="width: 210px;" />
                        <col style="width: 220px;" />
                        <col style="width: 175px;" />
                        <col style="width: 155px;" />
                        <col style="width: 168px;" />
                    </colgroup>
                    <thead>
                        <tr>
                            <th><label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="lodge_lore_state_select_all" /> Character</label></th>
                            <th>Realm / World</th>
                            <th>Zone / Location</th>
                            <th>Attire</th>
                            <th>Assignment</th>
                            <th>Status</th>
                            <th>Action</th>
                        </tr>
                    </thead>
                    <tbody id="lodge_lore_state_tbody"></tbody>
                </table>
            </div>
            </div>
        </div>
    `);

    const $realmBar = $modal.find('#lodge_lore_realm_bar');
    const $locDrawer = $modal.find('#lodge_lore_loc_drawer');
    const $locSummaryText = $modal.find('#lodge_lore_loc_summary_text');
    const $status = $modal.find('#lodge_lore_state_status');
    $modal.find('#nc_roster_tab_chars_btn').on('click', function () {
        $(this).addClass('active');
        $modal.find('#nc_roster_tab_world_btn').removeClass('active');
        $modal.find('#nc_roster_pane_chars').show();
        $modal.find('#nc_roster_pane_world').hide();
    });
    $modal.find('#nc_roster_tab_world_btn').on('click', function () {
        $(this).addClass('active');
        $modal.find('#nc_roster_tab_chars_btn').removeClass('active');
        $modal.find('#nc_roster_pane_world').show();
        $modal.find('#nc_roster_pane_chars').hide();
    });
    const $tbody = $modal.find('#lodge_lore_state_tbody');
    const $locList = $modal.find('#lodge_lore_loc_list');
    const $newName = $modal.find('#lodge_lore_loc_new_name');
    const $newDesc = $modal.find('#lodge_lore_loc_new_desc');
    const $search = $modal.find('#lodge_lore_state_search');
    const $saveAllBtn = $modal.find('#lodge_lore_state_save_all');
    const $bulkBar = $modal.find('#lodge_lore_bulk_bar');
    const $bulkCount = $modal.find('#lodge_lore_bulk_count');
    const $bulkRealm = $modal.find('#lodge_lore_bulk_realm');
    const $selectAll = $modal.find('#lodge_lore_state_select_all');

    let currentLocations = [];
    let currentOutfits = [];
    let currentRealms = [];
    let totalCharacters = 0;
    let activeTabSlug = initialRealmSlug || getActiveRealm();
    let activeQuickFilter = 'all';

    const getEffectiveRealmSlug = (tabSlug = activeTabSlug) => {
        if (tabSlug === 'auto') {
            return resolveAutoDetectEstateSlug(context);
        }
        return tabSlug;
    };

    const updateLocSummary = () => {
        const eff = getEffectiveRealmSlug();
        const matchedR = (currentRealms || []).find(r => r.realm_slug === eff);
        const label = eff === 'all' ? 'All Realms' : (matchedR?.realm_name || REALM_SHORT_LABELS[eff] || (typeof nexcoreRuntimeConfig !== 'undefined' && nexcoreRuntimeConfig?.defaultWorldName) || 'Default World');
        const arrow = $locDrawer.prop('open') ? '&#9662;' : '&#9656;';
        $locSummaryText.html(`${arrow} Manage Locations (${currentLocations.length} in ${escapeHtml(label)})`);
    };

    $locDrawer.on('toggle', updateLocSummary);

    const updateSaveAllButton = () => {
        const dirtyCount = $tbody.find('tr.lodge-lore-row-dirty').length;
        $saveAllBtn
            .prop('disabled', dirtyCount === 0)
            .html(`<i class="fa-solid fa-floppy-disk"></i> Save All Modified (${dirtyCount})`);
    };

    const updateBulkBar = () => {
        const checked = $tbody.find('.lodge-lore-st-chk:checked').length;
        if (checked > 0) {
            $bulkCount.text(`${checked} selected`);
            $bulkBar.show();
        } else {
            $bulkBar.hide();
        }
    };

    const applyFilter = () => {
        const q = $search.val().trim().toLowerCase();
        let visibleCount = 0;
        $tbody.find('tr').each(function () {
            const $tr = $(this);
            const charName = String($tr.data('charName') || '').toLowerCase();
            const locVal = $tr.find('.lodge-lore-st-loc').val();
            const locText = $tr.find('.lodge-lore-st-loc option:selected').text().toLowerCase();
            const outfitVal = $tr.find('.lodge-lore-st-outfit').val();
            const outfitText = $tr.find('.lodge-lore-st-outfit option:selected').text().toLowerCase();
            const wearCustom = String($tr.find('.lodge-lore-st-wear-custom').val() || '').toLowerCase();
            const assignText = String($tr.find('.lodge-lore-st-assign').val() || '').toLowerCase();
            const statusText = String($tr.find('.lodge-lore-st-status').val() || '').toLowerCase();
            const isDirty = $tr.hasClass('lodge-lore-row-dirty');

            const isAssigned = Boolean(locVal || (outfitVal && outfitVal !== '__custom__') || wearCustom || assignText);

            let pillOk = true;
            if (activeQuickFilter === 'assigned') pillOk = isAssigned;
            else if (activeQuickFilter === 'unset') pillOk = !isAssigned;
            else if (activeQuickFilter === 'unsaved') pillOk = isDirty;

            const searchOk = !q ||
                charName.includes(q) ||
                locText.includes(q) ||
                outfitText.includes(q) ||
                wearCustom.includes(q) ||
                assignText.includes(q) ||
                statusText.includes(q);

            const match = pillOk && searchOk;
            $tr.toggle(match);
            if (match) visibleCount++;
        });
        $status.text(`Showing ${visibleCount} of ${totalCharacters} characters (${currentLocations.length} locations).`);
    };

    const buildLocationOptionsHtml = (selectedId) => {
        return ['<option value="">(Unset)</option>']
            .concat(currentLocations.map(l =>
                `<option value="${l.entity_id}" ${Number(selectedId) === Number(l.entity_id) ? 'selected' : ''}>${escapeHtml(l.display_name)}</option>`,
            ))
            .join('');
    };

    const getActiveNumericRealmId = () => {
        const eff = getEffectiveRealmSlug(activeTabSlug);
        const found = currentRealms.find(r => r.realm_slug === eff);
        return found ? Number(found.realm_id) : 1;
    };

    const loadEnvironmentBar = async () => {
        const rid = getActiveNumericRealmId();
        try {
            const res = await fetch(`${API_BASE}/environment/${rid}`, { headers: context.getRequestHeaders() });
            const data = await res.json();
            if (data?.ok && data.environment) {
                const env = data.environment;
                $modal.find('#nexcore_env_summary').text(`▸ ${data.formatted || 'Environment & Chronometry'}`);
                const dtIso = String(env.in_world_datetime || '').replace(' ', 'T').slice(0, 16);
                $modal.find('#nexcore_env_dt').val(dtIso);
                $modal.find('#nexcore_env_weather').val(env.weather_summary || '');
                $modal.find('#nexcore_env_temp').val(env.temperature_c ?? 14);
                $modal.find('#nexcore_env_lighting').val(env.ambient_lighting || '');
                $modal.find('#nexcore_env_mpt').val(env.minutes_per_turn ?? 5);
            }
        } catch { /* ignore */ }
    };

    $modal.find('#nexcore_env_save_btn').on('click', async () => {
        const rid = getActiveNumericRealmId();
        try {
            const res = await fetch(`${API_BASE}/environment/${rid}`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    in_world_datetime: $modal.find('#nexcore_env_dt').val(),
                    weather_summary: $modal.find('#nexcore_env_weather').val().trim(),
                    temperature_c: Number($modal.find('#nexcore_env_temp').val()),
                    ambient_lighting: $modal.find('#nexcore_env_lighting').val().trim(),
                    minutes_per_turn: Number($modal.find('#nexcore_env_mpt').val()) || 5,
                }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            $modal.find('#nexcore_env_summary').text(`▸ ${data.formatted}`);
            if (typeof toastr !== 'undefined') toastr.success('Saved realm environment.');
        } catch (err) {
            if (typeof toastr !== 'undefined') toastr.error(`Save env failed: ${err.message}`);
        }
    });

    const populateRoomDropdowns = (selectTargets = {}) => {
        const locName = (l) => l.display_name || l.location_name || l.name || `#${l.entity_id}`;
        const opts = currentLocations.map(l => `<option value="${l.entity_id}">${escapeHtml(locName(l))}</option>`).join('');
        const withNew = (opts || '<option value="">(No locations in realm)</option>') + '<option value="__new__">+ New Room / Location...</option>';
        for (const selId of ['#nexcore_edge_from', '#nexcore_edge_to', '#nexcore_obj_loc']) {
            const $sel = $modal.find(selId);
            if (!$sel.length) continue;
            const prev = selectTargets[selId] !== undefined ? String(selectTargets[selId]) : String($sel.val() || '');
            $sel.html(withNew);
            if (prev && prev !== '__new__' && $sel.find(`option[value="${CSS.escape(prev)}"]`).length > 0) {
                $sel.val(prev);
            } else if (currentLocations.length > 0) {
                $sel.val(String(currentLocations[0].entity_id));
            }
        }
        $modal.find('#nexcore_trig_loc').html('<option value="">(Any Room)</option>' + opts);
    };

    const promptInlineNewRoom = ($triggerSel) => {
        const prevVal = currentLocations[0]?.entity_id ? String(currentLocations[0].entity_id) : '';
        $('#nc_new_room_overlay').remove();
        const $ov = $(`
            <div id="nc_new_room_overlay" class="nexcore-native-modal-overlay" role="dialog" aria-modal="true">
                <div class="nexcore-native-modal" style="max-width:420px;">
                    <div class="nexcore-native-modal-head">
                        <div class="nexcore-native-modal-title">Add New Room / Location</div>
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-nr-close">Close</button>
                    </div>
                    <div class="nexcore-native-modal-body" style="display:flex;flex-direction:column;gap:8px;font-size:12px;">
                        <label for="nc_nr_name">Room / Location Name</label>
                        <input id="nc_nr_name" class="text_pole" type="text" placeholder="e.g. Sunlit Conservatory" />
                        <div id="nc_nr_err" style="color:var(--nc-danger);display:none;"></div>
                    </div>
                    <div class="nexcore-native-modal-foot" style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-nr-close">Cancel</button>
                        <button type="button" id="nc_nr_save" class="menu_button nexcore-action-btn nexcore-action-btn--primary">Create Room</button>
                    </div>
                </div>
            </div>
        `);
        appendTopLayerOverlay($ov);
        const closeNr = (revert = true) => {
            $(document).off('keydown.ncNewRoom');
            $ov.remove();
            if (revert && $triggerSel && String($triggerSel.val()) === '__new__') {
                $triggerSel.val(prevVal);
            }
        };
        $ov.find('.nc-nr-close').on('click', () => closeNr(true));
        $ov.on('click', (e) => { if (e.target === $ov[0]) closeNr(true); });
        $(document).on('keydown.ncNewRoom', (e) => { if (e.key === 'Escape') closeNr(true); });
        $ov.find('#nc_nr_name').focus().on('keydown', (e) => { if (e.key === 'Enter') $ov.find('#nc_nr_save').click(); });
        $ov.find('#nc_nr_save').on('click', async () => {
            const roomName = String($ov.find('#nc_nr_name').val() || '').trim();
            if (!roomName) {
                $ov.find('#nc_nr_err').text('Please enter a room name.').show();
                return;
            }
            const $saveBtn = $ov.find('#nc_nr_save').prop('disabled', true);
            try {
                const created = await createLocation(roomName, '', getEffectiveRealmSlug());
                if (!currentLocations.some(x => Number(x.entity_id) === Number(created.entity_id))) {
                    currentLocations.push(created);
                }
                renderLocationsPanel();
                const selId = '#' + $triggerSel.attr('id');
                populateRoomDropdowns({ [selId]: String(created.entity_id) });
                toastr.success(`Created room "${created.display_name}".`);
                closeNr(false);
            } catch (err) {
                $ov.find('#nc_nr_err').text(err.message).show();
                $saveBtn.prop('disabled', false);
            }
        });
    };

    $modal.find('#nexcore_edge_from, #nexcore_edge_to, #nexcore_obj_loc').on('change', function () {
        if (String($(this).val()) === '__new__') {
            promptInlineNewRoom($(this));
        }
    });

    const loadLocationEdges = async () => {
        const rid = getActiveNumericRealmId();
        populateRoomDropdowns();
        try {
            const res = await fetch(`${API_BASE}/locations/edges?realm_id=${rid}`, { headers: context.getRequestHeaders() });
            const data = await res.json();
            const $list = $modal.find('#nexcore_edges_list').empty();
            for (const ed of (data.edges || [])) {
                const flags = [
                    ed.connection_type,
                    ed.is_locked ? '🔒 Locked' : 'Unlocked',
                    ed.line_of_sight ? '👁️ LOS' : '',
                    ed.acoustic_bleed ? '🔊 Sound' : '',
                ].filter(Boolean).join(' · ');
                const $row = $(`
                    <div class="nexcore-edge-pill">
                        <span><b>${escapeHtml(ed.from_name || '#' + ed.from_location_id)}</b> &harr; <b>${escapeHtml(ed.to_name || '#' + ed.to_location_id)}</b> (${escapeHtml(flags)})</span>
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--danger nexcore-edge-del" data-edge-id="${ed.edge_id}">&times;</button>
                    </div>
                `);
                $row.find('.nexcore-edge-del').on('click', async () => {
                    await fetch(`${API_BASE}/locations/edges/${ed.edge_id}`, { method: 'DELETE', headers: context.getRequestHeaders() });
                    loadLocationEdges();
                });
                $list.append($row);
            }
        } catch { /* ignore */ }
    };

    $modal.find('#nc_roster_spatial_map_btn').on('click', () => openSpatialMapModal({ realmId: getActiveNumericRealmId() }));

    const loadPhase9RosterTab = async () => {
        const rid = getActiveNumericRealmId() || 1;
        const $aSel = $modal.find('#nc_p9_rel_a');
        const $bSel = $modal.find('#nc_p9_rel_b');
        const $relList = $modal.find('#nc_p9_rel_list');
        const $kmList = $modal.find('#nc_p9_km_list');

        try {
            const [gRes, kRes] = await Promise.all([
                fetch(`${API_BASE}/relationships/gauges?realm_id=${rid}`, { headers: context.getRequestHeaders() }),
                fetch(`${API_BASE}/knowledge/matrix?realm_id=${rid}`, { headers: context.getRequestHeaders() }),
            ]);
            const gData = await gRes.json();
            const kData = await kRes.json();

            const chars = Array.isArray(kData?.characters) ? kData.characters : [];
            const opts = chars.map(c => `<option value="${c.entity_id}">${escapeHtml(c.display_name)}</option>`).join('');
            if ($aSel.children().length === 0) $aSel.html(opts);
            if ($bSel.children().length === 0) $bSel.html(opts);
            if ($bSel.children().length > 1 && $aSel.val() === $bSel.val()) {
                $bSel.prop('selectedIndex', 1);
            }

            const gauges = Array.isArray(gData?.gauges) ? gData.gauges : [];
            $relList.empty();
            if (!gauges.length) {
                $relList.html('<div style="opacity:0.7;font-size:12px;">No pair gauges set for this realm yet.</div>');
            } else {
                for (const g of gauges) {
                    const $row = $(`
                        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border:1px solid rgba(148,163,184,0.2);border-radius:8px;font-size:12px;">
                            <div>
                                <strong>${escapeHtml(g.entity_a_name)} &harr; ${escapeHtml(g.entity_b_name)}</strong>
                                <div style="opacity:0.85;">Trust: ${g.trust} · Tension: ${g.tension} · Affinity: ${g.affinity}${g.dynamic_label ? ` · <em>${escapeHtml(g.dynamic_label)}</em>` : ''}</div>
                            </div>
                            <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--danger" data-gid="${g.gauge_id}">&times;</button>
                        </div>
                    `);
                    $row.find('button').on('click', async () => {
                        await fetch(`${API_BASE}/relationships/gauges/${g.gauge_id}`, { method: 'DELETE', headers: context.getRequestHeaders() });
                        loadPhase9RosterTab();
                    });
                    $relList.append($row);
                }
            }

            const frags = Array.isArray(kData?.fragments) ? kData.fragments : [];
            $kmList.empty();
            if (!frags.length) {
                $kmList.html('<div style="opacity:0.7;font-size:12px;">No restricted/secret knowledge entries in this realm.</div>');
            } else {
                for (const fr of frags) {
                    $kmList.append(`
                        <div style="padding:6px 8px;border:1px solid rgba(148,163,184,0.2);border-radius:8px;font-size:12px;">
                            <div><strong>#${fr.fragment_id} ${escapeHtml(fr.title)}</strong> <span style="opacity:0.75;">(${escapeHtml(fr.visibility_scope)})</span></div>
                            <div style="color:#6ee7b7;margin-top:2px;">Known by: ${escapeHtml(fr.known_by_names.join(', ') || 'None')}</div>
                            <div style="color:#fda4af;">Unaware: ${escapeHtml(fr.unaware_names.slice(0, 8).join(', ') || 'None')}${fr.unaware_names.length > 8 ? '…' : ''}</div>
                        </div>
                    `);
                }
            }
        } catch (err) {
            $relList.html(`<div style="color:#fda4af;font-size:12px;">${escapeHtml(err.message)}</div>`);
        }
    };

    $modal.find('#nc_roster_realms_toggle').on('click', function () {
        const $bar = $modal.find('.nc-roster-realms-bar');
        const nextOpen = !$bar.hasClass('is-open');
        $bar.toggleClass('is-open', nextOpen);
        $(this).toggleClass('is-active', nextOpen);
    });
    $modal.find('#nc_roster_tab_rel_btn').on('click', () => {
        $modal.find('.lodge-lore-tab-btn').removeClass('active');
        $modal.find('#nc_roster_tab_rel_btn').addClass('active');
        $modal.find('#nc_roster_pane_world').hide();
        $modal.find('#nc_roster_pane_rel').show();
        loadPhase9RosterTab();
    });
    $modal.find('#nc_roster_tab_chars_btn, #nc_roster_tab_world_btn').on('click', () => {
        $modal.find('#nc_roster_pane_rel').hide();
    });
    $modal.find('#nc_p9_km_refresh').on('click', loadPhase9RosterTab);
    $modal.find('#nc_p9_rel_save').on('click', async () => {
        const rid = getActiveNumericRealmId() || 1;
        const aId = Number($modal.find('#nc_p9_rel_a').val());
        const bId = Number($modal.find('#nc_p9_rel_b').val());
        if (!aId || !bId || aId === bId) {
            toastr.warning('Select two distinct characters.');
            return;
        }
        const res = await fetch(`${API_BASE}/relationships/gauges`, {
            method: 'POST',
            headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({
                realm_id: rid,
                entity_a_id: aId,
                entity_b_id: bId,
                trust: Number($modal.find('#nc_p9_rel_trust').val() || 0),
                tension: Number($modal.find('#nc_p9_rel_tension').val() || 0),
                affinity: Number($modal.find('#nc_p9_rel_affinity').val() || 0),
                dynamic_label: $modal.find('#nc_p9_rel_label').val(),
            }),
        });
        const d = await res.json();
        if (d.ok) {
            toastr.success('Relationship gauge saved.');
            loadPhase9RosterTab();
        } else {
            toastr.error(d.error || 'Failed to save gauge');
        }
    });

    $modal.find('#nexcore_edge_add_btn').on('click', async () => {
        const rid = getActiveNumericRealmId();
        const fromId = Number($modal.find('#nexcore_edge_from').val());
        const toId = Number($modal.find('#nexcore_edge_to').val());
        if (!fromId || !toId || fromId === toId) {
            if (typeof toastr !== 'undefined') toastr.warning('Choose two different rooms to link.');
            return;
        }
        try {
            const res = await fetch(`${API_BASE}/locations/edges`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    realm_id: rid,
                    from_location_id: fromId,
                    to_location_id: toId,
                    connection_type: $modal.find('#nexcore_edge_type').val(),
                    is_locked: $modal.find('#nexcore_edge_locked').is(':checked'),
                    line_of_sight: $modal.find('#nexcore_edge_los').is(':checked'),
                    acoustic_bleed: $modal.find('#nexcore_edge_bleed').is(':checked'),
                    bidirectional: true,
                }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            if (typeof toastr !== 'undefined') toastr.success('Linked spatial connection.');
            loadLocationEdges();
        } catch (err) {
            if (typeof toastr !== 'undefined') toastr.error(`Link failed: ${err.message}`);
        }
    });

    const loadWorldObjectsAndTriggers = async () => {
        const rid = getActiveNumericRealmId();
        populateRoomDropdowns();
        try {
            const [objRes, trigRes] = await Promise.all([
                fetch(`${API_BASE}/objects?realm_id=${rid}`, { headers: context.getRequestHeaders() }).then(r => r.json()),
                fetch(`${API_BASE}/triggers?realm_id=${rid}`, { headers: context.getRequestHeaders() }).then(r => r.json()),
            ]);
            const allObjs = Array.isArray(objRes.objects) ? objRes.objects : [];
            $modal.find('#nexcore_objects_count').text(allObjs.length ? `Showing ${allObjs.length} persistent prop(s) in this realm` : 'No persistent props in this realm yet.');
            const $objList = $modal.find('#nexcore_objects_list').empty();
            for (const o of allObjs) {
                const $p = $(`<div class="nexcore-edge-pill" title="${escapeHtml(o.description || '')}"><span><b>${escapeHtml(o.name)}</b> [${escapeHtml(o.object_type)}] @ ${escapeHtml(o.location_name || '#' + o.location_id)}</span><button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--danger">&times;</button></div>`);
                $p.find('button').on('click', async () => {
                    await fetch(`${API_BASE}/objects/${o.object_id}`, { method: 'DELETE', headers: context.getRequestHeaders() });
                    loadWorldObjectsAndTriggers();
                });
                $objList.append($p);
            }
            const $trigList = $modal.find('#nexcore_triggers_list').empty();
            for (const t of (trigRes.triggers || [])) {
                const $p = $(`<div class="nexcore-edge-pill"><span><b>${escapeHtml(t.trigger_name)}</b> (${escapeHtml(t.condition_type)}${t.has_fired ? ' • Fired' : ''})</span><button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--danger">&times;</button></div>`);
                $p.find('button').on('click', async () => {
                    await fetch(`${API_BASE}/triggers/${t.trigger_id}`, { method: 'DELETE', headers: context.getRequestHeaders() });
                    loadWorldObjectsAndTriggers();
                });
                $trigList.append($p);
            }
        } catch { /* ignore */ }
    };

    $modal.find('#nexcore_obj_add_btn').on('click', async () => {
        const rid = getActiveNumericRealmId();
        const locId = Number($modal.find('#nexcore_obj_loc').val());
        const name = $modal.find('#nexcore_obj_name').val().trim();
        if (!locId) {
            toastr.warning('Select a Room / Location first (create a Location above if none exist).');
            return;
        }
        if (!name) {
            toastr.warning('Enter a Prop / Object name.');
            return;
        }
        const $btn = $modal.find('#nexcore_obj_add_btn').prop('disabled', true);
        try {
            const res = await fetch(`${API_BASE}/objects`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    realm_id: rid,
                    location_id: locId,
                    name,
                    object_type: $modal.find('#nexcore_obj_type').val(),
                    state_json: { is_locked: $modal.find('#nexcore_obj_locked').is(':checked'), is_open: false, is_lit: false },
                }),
            });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            $modal.find('#nexcore_obj_name').val('');
            toastr.success(`Added prop "${name}".`);
            await loadWorldObjectsAndTriggers();
        } catch (err) {
            toastr.error(`Add Prop failed: ${err.message}`);
        } finally {
            $btn.prop('disabled', false);
        }
    });

    $modal.find('#nexcore_obj_seed_btn').on('click', async () => {
        const $btn = $modal.find('#nexcore_obj_seed_btn').prop('disabled', true);
        try {
            const rId = activeTabSlug === 'ALL' ? 1 : activeTabSlug;
            const dryRes = await fetch(`${API_BASE}/objects/seed-by-category`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ realm_id: rId, dry_run: true }),
            });
            const dry = await dryRes.json();
            if (!dryRes.ok || !dry?.ok) throw new Error(dry?.error || `HTTP ${dryRes.status}`);
            if (!dry.planned_count) {
                toastr.info(`All categorized rooms already have props (${dry.skipped_duplicates} existing skipped).`);
                return;
            }
            if (!confirm(`Seed ${dry.planned_count} category-grounded prop(s) across ${dry.folder_scanned || 'this realm'}? (${dry.skipped_duplicates} existing duplicates will be skipped.)`)) {
                return;
            }
            const runRes = await fetch(`${API_BASE}/objects/seed-by-category`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ realm_id: rId, dry_run: false }),
            });
            const run = await runRes.json();
            if (!runRes.ok || !run?.ok) throw new Error(run?.error || `HTTP ${runRes.status}`);
            toastr.success(`Seeded ${run.inserted} room prop(s).`);
            await loadWorldObjectsAndTriggers();
        } catch (err) {
            toastr.error(`Seed Props failed: ${err.message}`);
        } finally {
            $btn.prop('disabled', false);
        }
    });

    $modal.find('#nexcore_trig_add_btn').on('click', async () => {
        const rid = getActiveNumericRealmId();
        const name = $modal.find('#nexcore_trig_name').val().trim();
        if (!name) return;
        await fetch(`${API_BASE}/triggers`, {
            method: 'POST',
            headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({
                realm_id: rid,
                trigger_name: name,
                condition_type: $modal.find('#nexcore_trig_cond').val(),
                location_id: $modal.find('#nexcore_trig_loc').val() ? Number($modal.find('#nexcore_trig_loc').val()) : null,
                condition_value: $modal.find('#nexcore_trig_val').val().trim(),
                action_type: 'inject_director_note',
                action_payload: $modal.find('#nexcore_trig_note').val().trim(),
            }),
        });
        $modal.find('#nexcore_trig_name, #nexcore_trig_val, #nexcore_trig_note').val('');
        loadWorldObjectsAndTriggers();
    });

    const refreshCharacterDropdowns = () => {
        $tbody.find('.lodge-lore-st-loc').each(function () {
            const prevVal = $(this).val();
            $(this).html(buildLocationOptionsHtml(prevVal));
            $(this).attr('title', $(this).find('option:selected').text());
        });
    };

    const renderLocationsPanel = () => {
        $locList.empty();
        const sorted = [...currentLocations].sort((a, b) => a.display_name.localeCompare(b.display_name));
        currentLocations = sorted;

        for (const loc of sorted) {
            const $pill = $(`
                <div class="lodge-lore-loc-pill" data-loc-id="${loc.entity_id}" title="${escapeHtml(loc.display_name)}${loc.summary ? ' — ' + escapeHtml(loc.summary.slice(0, 140)) : ''}">
                    <input type="text" class="text_pole lodge-lore-loc-edit-name" value="${escapeHtml(loc.display_name)}" title="${escapeHtml(loc.display_name)}" />
                    <button type="button" class="menu_button lodge-lore-loc-spatial" title="Edit Lore Block, Parent Container &amp; (X, Y, Z) Coordinates"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg></button>
                    <button type="button" class="menu_button lodge-lore-loc-rename" title="Save renamed location">&#10003;</button>
                    <button type="button" class="menu_button lodge-lore-loc-del" title="Delete location">&#10005;</button>
                </div>
            `);

            $pill.find('.lodge-lore-loc-spatial').on('click', async () => {
                try {
                    const res = await fetch(`${API_BASE}/locations/${loc.entity_id}/fragment`, { headers: context.getRequestHeaders() });
                    const d = await res.json();
                    if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
                    if (d.match_type === 'exact' && d.fragment?.fragment_id) {
                        await openFragmentEditorModal({ fragmentId: Number(d.fragment.fragment_id), onDone: () => loadStateTable(activeTabSlug) });
                    } else if (d.match_type === 'umbrella' && d.umbrella_fragment) {
                        $('#nc_loc_umbrella_overlay').remove();
                        const $ov = $(`
                            <div id="nc_loc_umbrella_overlay" class="nexcore-native-modal-overlay" role="dialog" aria-modal="true">
                                <div class="nexcore-native-modal" style="max-width:480px;">
                                    <div class="nexcore-native-modal-head">
                                        <div class="nexcore-native-modal-title">Location Lore &amp; Spatial Node</div>
                                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-lu-close">Close</button>
                                    </div>
                                    <div class="nexcore-native-modal-body" style="display:flex;flex-direction:column;gap:8px;font-size:12.5px;">
                                        <div>Found <strong>${escapeHtml(loc.display_name)}</strong> inside umbrella block: <strong>${escapeHtml(d.umbrella_fragment.title || '(untitled)')}</strong> (#${d.umbrella_fragment.fragment_id}).</div>
                                        <div style="opacity:0.85;">Edit the umbrella lore block directly, or create a dedicated child room node so you can assign (X, Y, Z) coordinates on the 2D floorplan.</div>
                                    </div>
                                    <div class="nexcore-native-modal-foot" style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;flex-wrap:wrap;">
                                        <button type="button" id="nc_lu_edit_umbrella" class="menu_button nexcore-action-btn nexcore-action-btn--secondary">Edit Umbrella Lore Block</button>
                                        <button type="button" id="nc_lu_create_child" class="menu_button nexcore-action-btn nexcore-action-btn--primary">Create Dedicated Child Room Node</button>
                                    </div>
                                </div>
                            </div>
                        `);
                        appendTopLayerOverlay($ov);
                        const closeLu = () => { $(document).off('keydown.ncLocUmb'); $ov.remove(); };
                        $ov.find('.nc-lu-close').on('click', closeLu);
                        $ov.on('click', (e) => { if (e.target === $ov[0]) closeLu(); });
                        $(document).on('keydown.ncLocUmb', (e) => { if (e.key === 'Escape') closeLu(); });
                        $ov.find('#nc_lu_edit_umbrella').on('click', () => {
                            closeLu();
                            openFragmentEditorModal({ fragmentId: Number(d.umbrella_fragment.fragment_id), onDone: () => loadStateTable(activeTabSlug) });
                        });
                        $ov.find('#nc_lu_create_child').on('click', () => {
                            closeLu();
                            const prefill = { ...(d.prefill || {}) };
                            if (!String(prefill.content || '').trim() && d.umbrella_fragment?.content) {
                                const raw = String(d.umbrella_fragment.content).replace(/\r\n/g, '\n').trim();
                                const targetLc = String(loc.display_name || '').trim().toLowerCase();
                                const paras = raw.split(/\n\s*\n+/);
                                const hit = targetLc ? paras.find(p => p.toLowerCase().includes(targetLc)) : null;
                                prefill.content = hit ? hit.trim() : (raw.length > 600 ? `${raw.slice(0, 597).trimEnd()}...` : raw);
                            }
                            openFragmentEditorModal({ fragmentId: null, prefill, onDone: () => loadStateTable(activeTabSlug) });
                        });
                    } else {
                        await openFragmentEditorModal({ fragmentId: null, prefill: d.prefill || { title: loc.display_name, realm_id: loc.home_realm_id, fragment_type: 'world_lore', map_scale: 'room' }, onDone: () => loadStateTable(activeTabSlug) });
                    }
                } catch (err) {
                    toastr.error(`Lore / Spatial lookup failed: ${err.message}`);
                }
            });

            $pill.find('.lodge-lore-loc-rename').on('click', async () => {
                const updatedName = $pill.find('.lodge-lore-loc-edit-name').val().trim();
                if (!updatedName) return;
                try {
                    const updated = await renameLocation(loc.entity_id, updatedName);
                    loc.display_name = updated.display_name;
                    loc.slug = updated.slug;
                    renderLocationsPanel();
                    refreshCharacterDropdowns();
                    $status.text(`Renamed location to "${updated.display_name}".`);
                } catch (err) {
                    $status.text(`Rename failed: ${err.message}`);
                }
            });

            $pill.find('.lodge-lore-loc-del').on('click', async () => {
                if (!confirm(`Delete location "${loc.display_name}"? Characters currently assigned here will be unset.`)) {
                    return;
                }
                try {
                    await deleteLocation(loc.entity_id);
                    currentLocations = currentLocations.filter(x => Number(x.entity_id) !== Number(loc.entity_id));
                    renderLocationsPanel();
                    refreshCharacterDropdowns();
                    $status.text(`Deleted location "${loc.display_name}".`);
                } catch (err) {
                    $status.text(`Delete failed: ${err.message}`);
                }
            });

            $locList.append($pill);
        }
        refreshCharacterDropdowns();
        populateRoomDropdowns();
        updateLocSummary();
    };

    $modal.find('#lodge_lore_loc_add_btn').on('click', async () => {
        const name = $newName.val().trim();
        const desc = $newDesc.val().trim();
        if (!name) {
            $status.text('Enter a location name first.');
            return;
        }
        try {
            const effRealm = getEffectiveRealmSlug();
            const created = await createLocation(name, desc, effRealm);
            currentLocations.push(created);
            $newName.val('');
            $newDesc.val('');
            renderLocationsPanel();
            $status.text(`Added location "${created.display_name}".`);
        } catch (err) {
            $status.text(`Add location failed: ${err.message}`);
        }
    });

    const buildOutfitOptionsHtml = (entityId, selectedOutfitId, customWearing) => {
        const charOutfits = currentOutfits.filter(o => Number(o.entity_id) === Number(entityId) && o.category !== 'protocol');
        const sharedOutfits = currentOutfits.filter(o => o.entity_id === null && o.category !== 'protocol');
        const isCustom = !selectedOutfitId && Boolean(customWearing);

        const opts = ['<option value="">(Unset)</option>'];
        if (charOutfits.length > 0) {
            opts.push('<optgroup label="Character Outfits">');
            for (const o of charOutfits) {
                opts.push(`<option value="${o.outfit_id}" ${Number(selectedOutfitId) === Number(o.outfit_id) ? 'selected' : ''}>[${escapeHtml(o.category)}] ${escapeHtml(o.outfit_name)}</option>`);
            }
            opts.push('</optgroup>');
        }
        if (sharedOutfits.length > 0) {
            opts.push('<optgroup label="Shared / Lodge Outfits">');
            for (const o of sharedOutfits) {
                opts.push(`<option value="${o.outfit_id}" ${Number(selectedOutfitId) === Number(o.outfit_id) ? 'selected' : ''}>[${escapeHtml(o.category)}] ${escapeHtml(o.outfit_name)}</option>`);
            }
            opts.push('</optgroup>');
        }
        opts.push(`<option value="__custom__" ${isCustom ? 'selected' : ''}>Custom...</option>`);
        return opts.join('');
    };

    const getOutfitTooltip = (outfitId, customWearing) => {
        if (outfitId) {
            const found = currentOutfits.find(o => Number(o.outfit_id) === Number(outfitId));
            if (found) return found.outfit_description || found.outfit_name;
        }
        return customWearing || '';
    };

    const readRowAttirePayload = ($tr) => {
        const selVal = $tr.find('.lodge-lore-st-outfit').val();
        if (selVal === '__custom__') {
            return { outfitId: null, wearing: $tr.find('.lodge-lore-st-wear-custom').val().trim() };
        }
        if (selVal) {
            return { outfitId: Number(selVal), wearing: '' };
        }
        return { outfitId: null, wearing: '' };
    };

    const buildRealmAssignOptionsHtml = (selectedSlug) => {
        return ['<option value="">(Unassigned)</option>']
            .concat(currentRealms.map(r => {
                const shortName = REALM_SHORT_LABELS[r.realm_slug] || r.realm_name;
                return `<option value="${escapeHtml(r.realm_slug)}" ${selectedSlug === r.realm_slug ? 'selected' : ''} title="${escapeHtml(r.realm_name)}">${escapeHtml(shortName)}</option>`;
            }))
            .join('');
    };

    window.__nexcoreRefreshRosterModal = () => loadStateTable(activeTabSlug);

    const openRealmNameModal = ({ title, initialName = '', initialDesc = '', submitLabel = 'Save', onSubmit }) => {
        $('#nexcore_realm_edit_overlay').remove();
        const $ov = $(`
            <div id="nexcore_realm_edit_overlay" class="nexcore-native-modal-overlay" role="dialog" aria-modal="true">
                <div class="nexcore-native-modal" style="max-width:440px;">
                    <div class="nexcore-native-modal-head">
                        <div class="nexcore-native-modal-title">${escapeHtml(title)}</div>
                        <button type="button" id="nc_rm_close" class="menu_button nexcore-action-btn nexcore-action-btn--secondary">Close</button>
                    </div>
                    <div class="nexcore-native-modal-body" style="display:flex;flex-direction:column;gap:10px;">
                        <label style="display:flex;flex-direction:column;gap:4px;font-size:12px;">
                            <span>Realm Name</span>
                            <input id="nc_rm_name" class="text_pole" type="text" value="${escapeHtml(initialName)}" placeholder="e.g. The Northern Reaches" />
                        </label>
                        <label style="display:flex;flex-direction:column;gap:4px;font-size:12px;">
                            <span>Short Setting Description (Optional)</span>
                            <input id="nc_rm_desc" class="text_pole" type="text" value="${escapeHtml(initialDesc)}" placeholder="Brief world summary..." />
                        </label>
                    </div>
                    <div class="nexcore-native-modal-foot" style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">
                        <button type="button" id="nc_rm_cancel" class="menu_button nexcore-action-btn nexcore-action-btn--secondary">Cancel</button>
                        <button type="button" id="nc_rm_save" class="menu_button nexcore-action-btn nexcore-action-btn--primary">${escapeHtml(submitLabel)}</button>
                    </div>
                </div>
            </div>
        `);
        appendTopLayerOverlay($ov);
        $ov.find('#nc_rm_name').focus();
        const closeRm = () => { $(document).off('keydown.ncRm'); $ov.remove(); };
        $ov.find('#nc_rm_close, #nc_rm_cancel').on('click', closeRm);
        $ov.on('click', (e) => { if (e.target === $ov[0]) closeRm(); });
        $(document).on('keydown.ncRm', (e) => { if (e.key === 'Escape') closeRm(); });
        $ov.find('#nc_rm_save').on('click', async () => {
            const name = $ov.find('#nc_rm_name').val().trim();
            const desc = $ov.find('#nc_rm_desc').val().trim();
            if (!name) return;
            await onSubmit({ name, description: desc });
            closeRm();
        });
    };

    $modal.find('#nexcore_roster_new_realm_btn').on('click', () => {
        openRealmNameModal({
            title: 'Create New Realm',
            submitLabel: 'Create Realm',
            onSubmit: async ({ name, description }) => {
                const res = await fetch(`${API_BASE}/realms`, {
                    method: 'POST',
                    headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name, description }),
                }).then(r => r.json());
                if (!res?.ok) throw new Error(res?.error || 'Create failed');
                activeTabSlug = res.realm.realm_slug;
                setActiveRealm(res.realm.realm_slug, { persist: true });
                const rData = await fetchRealms();
                populateRealmSelect($('#lodge_lore_active_realm'), rData, res.realm.realm_slug);
                await loadStateTable(activeTabSlug);
                if (typeof toastr !== 'undefined') toastr.success(`Created realm "${res.realm.realm_name}".`);
            },
        });
    });

    $modal.find('#nexcore_roster_delete_realm_btn').on('click', async () => {
        const effSlug = getEffectiveRealmSlug(activeTabSlug);
        const cur = (currentRealms || []).find(r => r.realm_slug === effSlug) || (currentRealms || [])[0];
        if (!cur) return;
        if (['default_world', 'all', 'director_booth'].includes(String(cur.realm_slug || '').toLowerCase())) {
            toastr.warning(`Protected realm "${cur.realm_name}" cannot be deleted.`);
            return;
        }
        const charCnt = Number(cur.character_count || 0);
        $('#nexcore_realm_delete_overlay').remove();
        const $ov = $(`
            <div id="nexcore_realm_delete_overlay" class="nexcore-native-modal-overlay" role="dialog" aria-modal="true">
                <div class="nexcore-native-modal" style="max-width:440px;">
                    <div class="nexcore-native-modal-head">
                        <div class="nexcore-native-modal-title">Delete Realm</div>
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-rd-close">Close</button>
                    </div>
                    <div class="nexcore-native-modal-body" style="display:flex;flex-direction:column;gap:8px;font-size:12px;">
                        <div>Are you sure you want to delete <strong>${escapeHtml(cur.realm_name)}</strong>?</div>
                        ${charCnt > 0 ? `<div style="color:var(--nc-warning);">Warning: ${charCnt} character(s) are currently assigned to this realm. Deleting it will detach/unassign them from this realm.</div>` : ''}
                        <div id="nc_rd_err" style="color:var(--nc-danger);display:none;"></div>
                    </div>
                    <div class="nexcore-native-modal-foot" style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-rd-close">Cancel</button>
                        <button type="button" id="nc_rd_confirm" class="menu_button nexcore-action-btn nexcore-action-btn--danger">Delete Realm</button>
                    </div>
                </div>
            </div>
        `);
        appendTopLayerOverlay($ov);
        const closeRd = () => { $(document).off('keydown.ncRd'); $ov.remove(); };
        $ov.find('.nc-rd-close').on('click', closeRd);
        $ov.on('click', (e) => { if (e.target === $ov[0]) closeRd(); });
        $(document).on('keydown.ncRd', (e) => { if (e.key === 'Escape') closeRd(); });
        $ov.find('#nc_rd_confirm').on('click', async () => {
            const $btn = $ov.find('#nc_rd_confirm').prop('disabled', true);
            try {
                const res = await fetch(`${API_BASE}/realms/${cur.realm_id}?force=true`, {
                    method: 'DELETE',
                    headers: context.getRequestHeaders(),
                });
                const d = await res.json();
                if (!res.ok || !d.ok) throw new Error(d.error || `HTTP ${res.status}`);
                const rData = await fetchRealms();
                const nextRealm = (rData?.realms || [])[0]?.realm_slug || 'auto';
                activeTabSlug = nextRealm;
                setActiveRealm(nextRealm, { persist: true });
                populateRealmSelect($('#lodge_lore_active_realm'), rData, nextRealm);
                await loadStateTable(activeTabSlug);
                toastr.success(`Deleted realm "${cur.realm_name}".`);
                closeRd();
            } catch (err) {
                $ov.find('#nc_rd_err').text(err.message).show();
                $btn.prop('disabled', false);
            }
        });
    });

    $modal.find('#nexcore_roster_rename_realm_btn').on('click', () => {
        const effSlug = getEffectiveRealmSlug(activeTabSlug);
        const cur = (currentRealms || []).find(r => r.realm_slug === effSlug) || (currentRealms || [])[0];
        if (!cur) return;
        openRealmNameModal({
            title: `Rename Realm (${cur.realm_name})`,
            initialName: cur.realm_name || '',
            initialDesc: cur.description || '',
            submitLabel: 'Rename Realm',
            onSubmit: async ({ name, description }) => {
                const res = await fetch(`${API_BASE}/realms`, {
                    method: 'POST',
                    headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({ realm_id: cur.realm_id, name, description }),
                }).then(r => r.json());
                if (!res?.ok) throw new Error(res?.error || 'Rename failed');
                if (cur.realm_slug === 'default_world') {
                    nexcoreRuntimeConfig.defaultWorldName = name;
                }
                const rData = await fetchRealms();
                populateRealmSelect($('#lodge_lore_active_realm'), rData, getActiveRealm());
                setActiveRealm(getActiveRealm());
                await loadStateTable(activeTabSlug);
                if (typeof toastr !== 'undefined') toastr.success(`Renamed realm to "${name}".`);
            },
        });
    });

    const renderRealmTabs = (realmsData) => {
        const total = Number(realmsData?.total_characters || 0);
        const unassigned = Number(realmsData?.unassigned_characters || 0);
        const realms = realmsData?.realms || currentRealms;
        const autoEff = resolveAutoDetectEstateSlug(context);
        const matchedAuto = (realms || []).find(r => r.realm_slug === autoEff) || (realms || [])[0];
        const autoShort = matchedAuto?.realm_name || REALM_SHORT_LABELS[autoEff] || (typeof nexcoreRuntimeConfig !== 'undefined' && nexcoreRuntimeConfig?.defaultWorldName) || 'Default World';

        $realmBar.empty();
        const tabs = [
            { slug: 'auto', label: `Auto: ${autoShort}` },
            ...realms.map(r => ({
                slug: r.realm_slug,
                label: `${r.realm_name || REALM_SHORT_LABELS[r.realm_slug] || r.realm_slug} (${r.character_count || 0})`,
            })),
            ...(unassigned > 0 ? [{ slug: 'unassigned', label: `Unassigned (${unassigned})` }] : []),
            { slug: 'all', label: `All Realms (${total})` },
        ];

        for (const t of tabs) {
            const $btn = $(`<button type="button" class="menu_button lodge-lore-realm-tab ${activeTabSlug === t.slug ? 'active' : ''}" data-realm="${escapeHtml(t.slug)}">${escapeHtml(t.label)}</button>`);
            $btn.on('click', () => {
                activeTabSlug = t.slug;
                setActiveRealm(t.slug);
                if (t.slug !== 'auto' && t.slug !== 'all') {
                    setLastEstate(t.slug);
                }
                loadStateTable(t.slug);
            });
            $realmBar.append($btn);
        }

        $bulkRealm.empty();
        for (const r of realms) {
            $bulkRealm.append(`<option value="${escapeHtml(r.realm_slug)}">${escapeHtml(r.realm_name)}</option>`);
        }
    };

    const loadStateTable = async (tabSlug = activeTabSlug) => {
        const effSlug = getEffectiveRealmSlug(tabSlug);
        $status.text('Loading World State...');
        $tbody.empty();
        $selectAll.prop('checked', false);
        updateBulkBar();
        try {
            const [realmsData, data] = await Promise.all([
                fetchRealms().catch(() => null),
                fetchLodgeState(effSlug),
            ]);
            currentRealms = data.realms || realmsData?.realms || [];
            if (realmsData) {
                renderRealmTabs(realmsData);
            }
            currentLocations = data.locations || [];
            currentOutfits = data.outfits || [];
            const chars = data.characters || [];
            totalCharacters = chars.length;

            for (const ch of chars) {
                const realmOpts = buildRealmAssignOptionsHtml(ch.home_realm_slug);
                const locOpts = buildLocationOptionsHtml(ch.location_id);
                const outfitOpts = buildOutfitOptionsHtml(ch.entity_id, ch.outfit_id, ch.wearing);
                const isCustom = !ch.outfit_id && Boolean(ch.wearing);
                const attireTip = getOutfitTooltip(ch.outfit_id, ch.wearing);

                const lockSet = new Set(Array.isArray(ch.lockedFields) ? ch.lockedFields : []);
                const lockBtn = (fld, lbl) => {
                    const isL = lockSet.has(fld);
                    return `<button type="button" class="nexcore-lock-btn lodge-roster-lock-btn ${isL ? 'is-locked' : ''}" data-lock-field="${fld}" data-locked="${isL ? '1' : '0'}" title="Lock/Unlock ${lbl}">${isL ? LOCK_SVG_13 : UNLOCK_SVG_13}</button>`;
                };

                const $tr = $(`
                    <tr data-entity-id="${ch.entity_id}" data-char-name="${escapeHtml(ch.display_name)}">
                        <td>
                            <div class="lodge-lore-char-cell">
                                <input type="checkbox" class="lodge-lore-st-chk" />
                                <span class="lodge-lore-realm-pip" data-realm="${escapeHtml(ch.home_realm_slug || '')}" title="${escapeHtml(ch.home_realm_slug || 'unassigned')}"></span>
                                <b class="lodge-roster-char-link" data-entity-id="${ch.entity_id}" title="Open ${escapeHtml(ch.display_name)} in Character Dossier">${escapeHtml(ch.display_name)}</b>
                            </div>
                        </td>
                        <td><select class="text_pole lodge-lore-st-realm">${realmOpts}</select></td>
                        <td><div style="display:flex;align-items:center;gap:4px;"><select class="text_pole lodge-lore-st-loc ${lockSet.has('location') ? 'nexcore-field-locked' : ''}" title="${escapeHtml(ch.location_name || '(Unset)')}">${locOpts}</select>${lockBtn('location', 'Location')}</div></td>
                        <td>
                            <div class="lodge-lore-attire-cell" style="display:flex;align-items:center;gap:4px;">
                                <div style="flex:1;min-width:0;">
                                    <select class="text_pole lodge-lore-st-outfit ${lockSet.has('wearing') ? 'nexcore-field-locked' : ''}" title="${escapeHtml(attireTip)}">${outfitOpts}</select>
                                    <input type="text" class="text_pole lodge-lore-st-wear-custom" value="${escapeHtml(isCustom ? ch.wearing : '')}" placeholder="Custom attire..." style="${isCustom ? '' : 'display:none;'}" />
                                </div>
                                ${lockBtn('wearing', 'Attire')}
                            </div>
                        </td>
                        <td>
                            <div class="lodge-lore-combo-wrap">
                                <input type="text" list="ll-assignment-presets" class="text_pole lodge-lore-st-assign" value="${escapeHtml(ch.assigned_to || '')}" placeholder="Current task / role" />
                                <button type="button" class="lodge-lore-combo-clear" title="Clear assignment" aria-label="Clear assignment" style="${ch.assigned_to ? '' : 'display:none;'}">&times;</button>
                            </div>
                        </td>
                        <td>
                            <div class="lodge-lore-combo-wrap">
                                <input type="text" list="ll-status-presets" class="text_pole lodge-lore-st-status" value="${escapeHtml(ch.status || '')}" placeholder="Mood / condition" />
                                <button type="button" class="lodge-lore-combo-clear" title="Clear status" aria-label="Clear status" style="${ch.status ? '' : 'display:none;'}">&times;</button>
                            </div>
                        </td>
                        <td class="lodge-lore-st-action-cell" style="width:1%;white-space:nowrap;">
                            <div class="nexcore-action-group">
                                <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--primary lodge-lore-st-save"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg> Save</button>
                                <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary lodge-lore-st-sprites" title="Open Sprite Engine for ${escapeHtml(ch.display_name)}"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/></svg> Sprites</button>
                            </div>
                            <span class="lodge-lore-row-saved" style="display:none;">Saved</span>
                        </td>
                    </tr>
                `);

                const markDirty = () => {
                    $tr.addClass('lodge-lore-row-dirty');
                    updateSaveAllButton();
                };

                $tr.find('.lodge-lore-st-chk').on('change', updateBulkBar);

                $tr.find('.lodge-lore-st-realm').on('change', async function () {
                    const chosenSlug = $(this).val();
                    if (!chosenSlug) return;
                    try {
                        await assignEntityRealm(ch.entity_id, chosenSlug, true);
                        $tr.find('.lodge-lore-realm-pip').attr('data-realm', chosenSlug);
                        const $badge = $tr.find('.lodge-lore-row-saved').show();
                        setTimeout(() => $badge.fadeOut(300), 1200);
                        $status.text(`Assigned ${ch.display_name} to ${$(this).find('option:selected').text()}.`);
                    } catch (err) {
                        $status.text(`Realm assign failed for ${ch.display_name}: ${err.message}`);
                    }
                });

                $tr.find('.lodge-lore-st-outfit').on('change', function () {
                    const val = $(this).val();
                    const isCust = val === '__custom__';
                    $tr.find('.lodge-lore-st-wear-custom').toggle(isCust);
                    $(this).attr('title', getOutfitTooltip(isCust ? null : Number(val), ''));
                    markDirty();
                });
                $tr.find('.lodge-lore-st-loc').on('change', function () {
                    $(this).attr('title', $(this).find('option:selected').text());
                    markDirty();
                });
                $tr.find('.lodge-lore-st-wear-custom').on('input', markDirty);
                $tr.find('.lodge-lore-st-assign, .lodge-lore-st-status').on('input change', function () {
                    $(this).siblings('.lodge-lore-combo-clear').toggle(Boolean($(this).val()));
                    markDirty();
                });
                $tr.find('.lodge-lore-combo-clear').on('click', function () {
                    const $inp = $(this).siblings('input');
                    $inp.val('').focus();
                    $(this).hide();
                    markDirty();
                });

                $tr.find('.lodge-lore-st-save').on('click', async () => {
                    const attire = readRowAttirePayload($tr);
                    try {
                        await updateLodgeState({
                            entityId: ch.entity_id,
                            locationId: $tr.find('.lodge-lore-st-loc').val() || null,
                            outfitId: attire.outfitId,
                            wearing: attire.wearing,
                            assignedTo: $tr.find('.lodge-lore-st-assign').val().trim(),
                            status: $tr.find('.lodge-lore-st-status').val().trim(),
                        });
                        $tr.removeClass('lodge-lore-row-dirty');
                        updateSaveAllButton();
                        const $badge = $tr.find('.lodge-lore-row-saved').show();
                        setTimeout(() => $badge.fadeOut(300), 1200);
                    } catch (err) {
                        $status.text(`Save failed for ${ch.display_name}: ${err.message}`);
                    }
                });

                $tr.find('.lodge-lore-st-sprites').on('click', () => {
                    openSpriteEngineModal({ entityId: ch.entity_id }).catch(err => { console.error('[nexcore] Sprites open error:', err); toastr.error(`Sprites error: ${err.message}`); });
                });
                $tr.find('.lodge-roster-char-link').on('click', () => {
                    openCharacterDossierModal(ch.entity_id);
                });
                $tr.on('click', '.lodge-roster-lock-btn', async function () {
                    const fld = $(this).data('lockField');
                    const curL = $(this).attr('data-locked') === '1';
                    try {
                        const nextLocks = await toggleEntityFieldLock(ch.entity_id, fld, curL);
                        const lset = new Set(nextLocks);
                        $tr.find('.lodge-roster-lock-btn').each(function () {
                            const f = $(this).data('lockField');
                            const isL = lset.has(f);
                            $(this).html(isL ? LOCK_SVG_13 : UNLOCK_SVG_13).toggleClass('is-locked', isL).attr('data-locked', isL ? '1' : '0');
                        });
                        $tr.find('.lodge-lore-st-loc').toggleClass('nexcore-field-locked', lset.has('location'));
                        $tr.find('.lodge-lore-st-outfit').toggleClass('nexcore-field-locked', lset.has('wearing'));
                    } catch (err) {
                        if (typeof toastr !== 'undefined') toastr.error(err.message);
                    }
                });

                $tbody.append($tr);
            }

            renderLocationsPanel();
            loadEnvironmentBar();
            loadLocationEdges();
            loadWorldObjectsAndTriggers();
            updateSaveAllButton();
            applyFilter();
        } catch (err) {
            $status.text(`Error loading state: ${err.message}`);
        }
    };

    $selectAll.on('change', function () {
        const checked = $(this).is(':checked');
        $tbody.find('tr:visible .lodge-lore-st-chk').prop('checked', checked);
        updateBulkBar();
    });

    $modal.find('#lodge_lore_bulk_apply').on('click', async () => {
        const targetSlug = $bulkRealm.val();
        if (!targetSlug) return;
        const ids = [];
        $tbody.find('.lodge-lore-st-chk:checked').each(function () {
            ids.push(Number($(this).closest('tr').data('entityId')));
        });
        if (ids.length === 0) return;

        $status.text(`Moving ${ids.length} character(s) to ${targetSlug}...`);
        try {
            await Promise.all(ids.map(id => assignEntityRealm(id, targetSlug, true)));
            await loadStateTable(activeTabSlug);
            $status.text(`Moved ${ids.length} character(s) to ${REALM_SHORT_LABELS[targetSlug] || targetSlug}.`);
        } catch (err) {
            $status.text(`Bulk move failed: ${err.message}`);
        }
    });

    $modal.find('.lodge-lore-filter-pill').on('click', function () {
        $modal.find('.lodge-lore-filter-pill').removeClass('active');
        $(this).addClass('active');
        activeQuickFilter = $(this).data('filter') || 'all';
        applyFilter();
    });

    await loadStateTable(activeTabSlug);

    if (focusEntityId && $tbody.find(`tr[data-entity-id="${Number(focusEntityId)}"]`).length === 0 && activeTabSlug !== 'all') {
        activeTabSlug = 'all';
        await loadStateTable('all');
    }
    if (initialSearch) {
        $search.val(initialSearch);
        applyFilter();
    }
    if (focusEntityId) {
        const $targetRow = $tbody.find(`tr[data-entity-id="${Number(focusEntityId)}"]`).first();
        if ($targetRow.length) {
            $targetRow.css({
                outline: '2px solid #d4af37',
                background: 'rgba(212, 175, 55, 0.14)',
                transition: 'outline-color 0.6s ease, background-color 0.6s ease',
            });
            setTimeout(() => {
                $targetRow[0]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
                $targetRow.find('.lodge-lore-st-loc').trigger('focus');
            }, 60);
            setTimeout(() => {
                $targetRow.css({ outline: '', background: '' });
            }, 2200);
        }
    }

    $search.on('input', applyFilter);

    $saveAllBtn.on('click', async () => {
        const $dirtyRows = $tbody.find('tr.lodge-lore-row-dirty');
        if ($dirtyRows.length === 0) return;

        const updates = [];
        $dirtyRows.each(function () {
            const $tr = $(this);
            const attire = readRowAttirePayload($tr);
            updates.push({
                entityId: Number($tr.data('entityId')),
                locationId: $tr.find('.lodge-lore-st-loc').val() || null,
                outfitId: attire.outfitId,
                wearing: attire.wearing,
                assignedTo: $tr.find('.lodge-lore-st-assign').val().trim(),
                status: $tr.find('.lodge-lore-st-status').val().trim(),
            });
        });

        $saveAllBtn.prop('disabled', true);
        $status.text(`Saving ${updates.length} modified character(s)...`);
        try {
            await updateLodgeState({ updates });
            $dirtyRows.each(function () {
                const $tr = $(this);
                $tr.removeClass('lodge-lore-row-dirty');
                const $badge = $tr.find('.lodge-lore-row-saved').show();
                setTimeout(() => $badge.fadeOut(300), 1200);
            });
            updateSaveAllButton();
            $status.text(`Saved ${updates.length} character(s) to database.`);
        } catch (err) {
            $status.text(`Save All failed: ${err.message}`);
            updateSaveAllButton();
        }
    });

    await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        okButton: 'Close',
    });
}

/**
 * Resiliently extracts and parses JSON from LLM distillation output,
 * stripping markdown fences/trailing commas and salvaging complete entries
 * if the response was truncated mid-array.
 * @param {string} rawText
 * @returns {{ parsed: { facts: Array, stateUpdates: Array }, salvaged: boolean, warning: string|null }}
 */
function parseDistillJson(rawText) {
    const raw = String(rawText || '').trim();
    if (!raw) {
        return { parsed: { facts: [], stateUpdates: [] }, salvaged: false, warning: null };
    }

    // Strip markdown code fences if present
    let cleaned = raw
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```\s*$/i, '')
        .trim();

    const firstBrace = cleaned.indexOf('{');
    const firstBracket = cleaned.indexOf('[');
    let startIdx = firstBrace;
    if (firstBracket !== -1 && (startIdx === -1 || firstBracket < startIdx)) {
        startIdx = firstBracket;
    }
    if (startIdx === -1) {
        const err = new Error('No JSON object or array found in distillation output.');
        err.rawText = raw;
        throw err;
    }
    cleaned = cleaned.slice(startIdx);

    const lastBrace = cleaned.lastIndexOf('}');
    const lastBracket = cleaned.lastIndexOf(']');
    const endIdx = Math.max(lastBrace, lastBracket);
    const candidate = (endIdx > 0 ? cleaned.slice(0, endIdx + 1) : cleaned)
        .replace(/,\s*([}\]])/g, '$1');

    const normalize = (obj) => {
        if (Array.isArray(obj)) return { facts: obj, characterGrowth: [], stateUpdates: [] };
        return {
            facts: Array.isArray(obj?.facts)
                ? obj.facts
                : (Array.isArray(obj?.episodic_memories)
                    ? obj.episodic_memories
                    : (Array.isArray(obj?.fragments) ? obj.fragments : [])),
            characterGrowth: Array.isArray(obj?.characterGrowth)
                ? obj.characterGrowth
                : (Array.isArray(obj?.character_growth) ? obj.character_growth : []),
            stateUpdates: Array.isArray(obj?.stateUpdates)
                ? obj.stateUpdates
                : (Array.isArray(obj?.state_updates) ? obj.state_updates : []),
        };
    };

    try {
        return { parsed: normalize(JSON.parse(candidate)), salvaged: false, warning: null };
    } catch (firstErr) {
        // Compute unclosed brackets/braces outside JSON strings up to endPos
        const closeOpenStructures = (slice) => {
            const stack = [];
            let inStr = false;
            let escaped = false;
            for (let i = 0; i < slice.length; i++) {
                const ch = slice[i];
                if (escaped) {
                    escaped = false;
                    continue;
                }
                if (ch === '\\' && inStr) {
                    escaped = true;
                    continue;
                }
                if (ch === '"') {
                    inStr = !inStr;
                    continue;
                }
                if (inStr) continue;
                if (ch === '{') stack.push('}');
                else if (ch === '[') stack.push(']');
                else if (ch === '}' || ch === ']') {
                    if (stack.length > 0 && stack[stack.length - 1] === ch) {
                        stack.pop();
                    }
                }
            }
            return stack.reverse().join('');
        };

        // Walk backward to the last complete object closing brace '}' and close open structures
        let searchFrom = cleaned.length - 1;
        while (searchFrom > 0) {
            const braceIdx = cleaned.lastIndexOf('}', searchFrom);
            if (braceIdx <= 0) break;
            const prefix = cleaned.slice(0, braceIdx + 1).replace(/,\s*$/, '');
            const suffix = closeOpenStructures(prefix);
            const repaired = (prefix + suffix).replace(/,\s*([}\]])/g, '$1');
            try {
                const obj = JSON.parse(repaired);
                if (obj && typeof obj === 'object') {
                    return {
                        parsed: normalize(obj),
                        salvaged: true,
                        warning: `Truncated LLM output salvaged (${firstErr.message}). Review partial entries before committing.`,
                    };
                }
            } catch {
                // Keep walking backward to an earlier complete '}'
            }
            searchFrom = braceIdx - 1;
        }

        firstErr.rawText = raw;
        throw firstErr;
    }
}

function getDefaultEraForRealm(_realmSlug) {
    return '';
}

async function resolveActiveRealmMeta() {
    const rawSlug = getActiveRealm();
    const isBoothPort = String(window.location.port || '') === '8012';
    const slug = (isBoothPort && rawSlug === 'auto') ? 'Director_Booth' : rawSlug;
    const estateName = (isBoothPort && rawSlug === 'auto')
        ? 'Director_Booth (OOC / Holly)'
        : getActiveEstateDisplayName();
    let realmId = null;
    try {
        const realmsData = await fetchRealms();
        const match = (realmsData?.realms || []).find(r => r.realm_slug === slug);
        if (match) realmId = Number(match.realm_id);
    } catch {
        // non-blocking
    }
    return {
        realmSlug: slug,
        realmId,
        realmName: estateName,
        storyArc: getDefaultEraForRealm(slug),
    };
}

async function distillRecentScene({ autoSave = false, fullChat = false, onProgress = null } = {}) {
    const context = SillyTavern.getContext();
    const settings = getSettings();

    const allValid = (context.chat || [])
        .filter(m => m && !m.is_system && !m.extra?.isSmallSys && String(m.mes || '').trim());
    if (allValid.length === 0) {
        throw new Error('Current chat has no messages to distill.');
    }

    const n = Math.max(50, Number(settings.distillInterval) || 50);
    const activeChars = getActiveCharacterNames(context);
    const { groupOrCharName } = getCurrentChatDescriptor(context);
    const realmMeta = await resolveActiveRealmMeta();

    const chunks = [];
    if (fullChat && allValid.length > 50) {
        const CHUNK_SIZE = 40;
        const CHUNK_OVERLAP = 4;
        for (let start = 0; start < allValid.length; start += (CHUNK_SIZE - CHUNK_OVERLAP)) {
            chunks.push(allValid.slice(start, start + CHUNK_SIZE));
            if (start + CHUNK_SIZE >= allValid.length) break;
        }
    } else {
        chunks.push(allValid.slice(-n));
    }

    const merged = { facts: [], characterGrowth: [], stateUpdates: [] };
    let salvaged = false;
    let warning = null;
    let rawOut = '';

    for (let ci = 0; ci < chunks.length; ci++) {
        if (typeof onProgress === 'function' && chunks.length > 1) {
            onProgress(ci + 1, chunks.length);
        }
        const recent = chunks[ci];
        const transcript = recent
            .map((m, idx) => `[#${idx}] ${m.name || 'Unknown'}: ${String(m.mes || '').trim()}`)
            .join('\n');

        let chunkParsed = null;
        try {
            const res = await fetch(`${API_BASE}/distill`, {
                method: 'POST',
                headers: context.getRequestHeaders(),
                body: JSON.stringify({
                    messages: recent.map(m => ({ speaker: m.name || 'Unknown', text: String(m.mes || '').trim() })),
                    transcript,
                    realm_id: realmMeta.realmId,
                    realm_name: realmMeta.realmName,
                    story_arc: realmMeta.storyArc,
                    participants: activeChars,
                    chat_name: groupOrCharName,
                }),
            });
            const data = await res.json();
            if (res.ok && data.ok) {
                chunkParsed = {
                    facts: data.facts || [],
                    characterGrowth: data.characterGrowth || [],
                    stateUpdates: data.stateUpdates || [],
                };
            }
        } catch {
            // fall through to SillyTavern active LLM fallback
        }

        if (!chunkParsed) {
            if (typeof context.generateRaw !== 'function') {
                throw new Error('Both /distill and generateRaw are unavailable.');
            }
            const isBoothDistill = realmMeta.realmSlug === 'Director_Booth' || String(window.location.port || '') === '8012';
            const sysPrompt = isBoothDistill
                ? `You are a meta-dramaturgy archivist for Director_Booth (Holly & Dave's Director's Booth). Extract ONLY narrative beats, character psychology, cross-realm lore analysis, directorial rulings, and story arc plans as strict JSON. STRICT EXCLUSION RULE: Strictly ignore technical infrastructure, software updates, SillyTavern UI/plugin changes, database schemas, API/port configuration, and SESSION STATE & ARCHITECTURAL HANDOFF blocks.`
                : `You are a canonical narrative archivist for ${realmMeta.realmName}. Extract every distinct scene beat, character growth milestone, and actual state change as strict JSON. Ground strictly in ${realmMeta.realmName}.`;
            const raw = await runUnthrottledQuietPrompt({
                systemPrompt: sysPrompt,
                responseLength: 4096,
                trimNames: false,
                prompt: [
                    `Active Estate: ${realmMeta.realmName}`,
                    `Story Arc: ${realmMeta.storyArc}`,
                    `Active Characters: ${activeChars.join(', ') || 'Unknown'}`,
                    `Chat: ${groupOrCharName}`,
                    `Transcript (${recent.length} turns):\n${transcript.slice(0, 24000)}`,
                    `Return ONLY valid JSON:
{"facts":[{"title":"Descriptive beat title","content":"2-4 sentence canonical memory grounded in ${realmMeta.realmName}.","trigger_keys":["key1","key2"],"fragment_type":"episodic_memory","story_arc":${JSON.stringify(realmMeta.storyArc)},"visibility":"participants_only"}],"characterGrowth":[{"target_character":"Exact character name","title":"Character Growth: Milestone","content":"2-4 sentences on psychological/D/s evolution.","trigger_keys":["CharacterName"],"fragment_type":"character_growth","visibility":"participants_only"}],"stateUpdates":[{"character_name":"Exact character name","location_name":"Only if changed","wearing":"Only if changed","assigned_to":"Only if changed","status":"Only if changed"}]}`,
                ].join('\n\n'),
            }, 4096);

            rawOut = String(raw || '');
            const resParsed = parseDistillJson(rawOut);
            chunkParsed = resParsed.parsed;
            if (resParsed.salvaged) {
                salvaged = true;
                warning = resParsed.warning;
            }
        }

        const isBoothStamp = realmMeta.realmSlug === 'Director_Booth' || String(window.location.port || '') === '8012';
        const stampItems = (arr) => isBoothStamp
            ? (arr || []).map(it => (it && typeof it === 'object' ? { ...it, realm: it.realm || 'Director_Booth' } : it))
            : (arr || []);

        merged.facts.push(...stampItems(chunkParsed.facts));
        merged.characterGrowth.push(...stampItems(chunkParsed.characterGrowth));
        merged.stateUpdates.push(...(chunkParsed.stateUpdates || []));
    }

    if (autoSave) {
        await commitDistilledResult(merged, activeChars, groupOrCharName, realmMeta);
    }
    return {
        ...merged,
        _salvaged: salvaged,
        _warning: warning,
        _raw: rawOut || JSON.stringify(merged, null, 2),
        _realmMeta: realmMeta,
    };
}

async function commitDistilledResult(parsed, activeChars, sourceChat, realmMeta = {}) {
    const context = SillyTavern.getContext();
    const facts = Array.isArray(parsed?.facts) ? parsed.facts : [];
    const growthItems = Array.isArray(parsed?.characterGrowth) ? parsed.characterGrowth : [];
    const stateUpdates = Array.isArray(parsed?.stateUpdates) ? parsed.stateUpdates : [];

    for (const f of facts) {
        if (!f?.content) continue;
        const participants = Array.isArray(f.participants) && f.participants.length > 0
            ? f.participants
            : activeChars;
        await fetch(`${API_BASE}/upsert`, {
            method: 'POST',
            headers: context.getRequestHeaders(),
            body: JSON.stringify({
                title: f.title || 'Distilled Scene Beat',
                content: f.content,
                trigger_keys: Array.isArray(f.trigger_keys) ? f.trigger_keys : participants,
                fragment_type: f.fragment_type || 'episodic_memory',
                story_arc: f.story_arc || realmMeta.storyArc || null,
                realm: f.realm || (realmMeta.realmSlug === 'Director_Booth' ? 'Director_Booth' : undefined),
                realm_id: f.realm_id || realmMeta.realmId || null,
                visibility: ['public_lodge', 'staff_only', 'participants_only'].includes(f.visibility)
                    ? f.visibility
                    : 'participants_only',
                source_chat: sourceChat,
                entities: participants.map(name => ({ display_name: name, entity_type: 'character', relation_role: 'participant' })),
            }),
        });
    }

    for (const g of growthItems) {
        if (!g?.content) continue;
        const targetChar = String(g.target_character || '').trim() || activeChars[0] || '';
        await fetch(`${API_BASE}/upsert`, {
            method: 'POST',
            headers: context.getRequestHeaders(),
            body: JSON.stringify({
                title: g.title || (targetChar ? `Character Growth: ${targetChar}` : 'Character Growth'),
                content: g.content,
                trigger_keys: Array.isArray(g.trigger_keys) ? g.trigger_keys : (targetChar ? [targetChar] : activeChars),
                fragment_type: 'character_growth',
                is_constant: true,
                priority: 100,
                realm: g.realm || (realmMeta.realmSlug === 'Director_Booth' ? 'Director_Booth' : undefined),
                realm_id: g.realm_id || realmMeta.realmId || null,
                visibility: 'participants_only',
                source_chat: sourceChat,
                entities: targetChar
                    ? [{ display_name: targetChar, entity_type: 'character', relation_role: 'character_growth' }]
                    : [],
            }),
        });
    }

    if (stateUpdates.length > 0) {
        const stateData = await fetchLodgeState();
        const charMap = new Map((stateData.characters || []).map(c => [c.display_name.toLowerCase(), c.entity_id]));
        const locMap = new Map((stateData.locations || []).map(l => [l.display_name.toLowerCase(), l.entity_id]));

        const payloadUpdates = [];
        for (const su of stateUpdates) {
            const entId = charMap.get(String(su.character_name || '').trim().toLowerCase());
            if (!entId) continue;
            const upd = { entityId: entId };
            if (su.location_name && String(su.location_name).trim()) {
                const locLower = String(su.location_name).trim().toLowerCase();
                for (const [lname, lid] of locMap.entries()) {
                    if (lname.includes(locLower) || locLower.includes(lname)) {
                        upd.locationId = lid;
                        break;
                    }
                }
            }
            if (su.wearing && String(su.wearing).trim()) upd.wearing = String(su.wearing).trim();
            if (su.assigned_to && String(su.assigned_to).trim()) upd.assignedTo = String(su.assigned_to).trim();
            if (su.status && String(su.status).trim()) upd.status = String(su.status).trim();
            if (Object.keys(upd).length > 1) {
                payloadUpdates.push(upd);
            }
        }
        if (payloadUpdates.length > 0) {
            await updateLodgeState({ updates: payloadUpdates });
        }
    }
}

async function openDistillSceneModal() {
    const context = SillyTavern.getContext();
    const isBoothPort = String(window.location.port || '') === '8012';
    const targetBadgeText = isBoothPort
        ? 'Target Realm: Director Booth'
        : `Target Realm: ${getActiveEstateDisplayName()}`;
    const $modal = $(`
        <div class="lodge-lore-modal">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                <div id="lodge_lore_distill_status" class="lodge-lore-modal-status">Distilling recent turns via active LLM...</div>
                <span id="lodge_lore_distill_realm_badge" class="lodge-lore-estate-badge">${escapeHtml(targetBadgeText)}</span>
            </div>
            <textarea id="lodge_lore_distill_json" class="text_pole lodge-lore-growth-textarea" placeholder="Extracted facts & state updates JSON..."></textarea>
            <div class="lodge-lore-actions">
                <button id="lodge_lore_distill_commit" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button" disabled>
                    <i class="fa-solid fa-check"></i> Commit to Database
                </button>
            </div>
        </div>
    `);

    const $status = $modal.find('#lodge_lore_distill_status');
    const $textarea = $modal.find('#lodge_lore_distill_json');
    const $commit = $modal.find('#lodge_lore_distill_commit');

    const activeChars = getActiveCharacterNames(context);
    const { groupOrCharName } = getCurrentChatDescriptor(context);
    const validMsgCount = (context.chat || [])
        .filter(m => m && !m.is_system && !m.extra?.isSmallSys && String(m.mes || '').trim()).length;

    let fullChat = false;
    if (validMsgCount > 50) {
        fullChat = confirm(`This chat has ${validMsgCount} messages.\n\nClick OK to distill the Full Chat (all chunks), or Cancel for Last 50 Messages.`);
    }

    let activeRealmMeta = {};
    distillRecentScene({
        autoSave: false,
        fullChat,
        onProgress: (cur, tot) => {
            $status.css('color', '').text(`Distilling chunk ${cur}/${tot} (${validMsgCount} messages)...`);
        },
    })
        .then((res) => {
            activeRealmMeta = res._realmMeta || {};
            const cleanObj = {
                facts: res.facts || [],
                characterGrowth: res.characterGrowth || [],
                stateUpdates: res.stateUpdates || [],
            };
            $textarea.val(JSON.stringify(cleanObj, null, 2));
            if (res._salvaged) {
                $status
                    .css('color', 'var(--ll-accent)')
                    .text(`⚠ ${res._warning} Salvaged ${cleanObj.facts.length} beat(s), ${cleanObj.characterGrowth.length} growth item(s), ${cleanObj.stateUpdates.length} state update(s).`);
            } else {
                $status
                    .css('color', '')
                    .text(`Extracted ${cleanObj.facts.length} beat(s), ${cleanObj.characterGrowth.length} growth item(s), and ${cleanObj.stateUpdates.length} state update(s). Review JSON and click Commit.`);
            }
            $commit.prop('disabled', false);
        })
        .catch((err) => {
            if (err?.rawText) {
                $textarea.val(err.rawText);
                $commit.prop('disabled', false);
                $status
                    .css('color', 'var(--ll-danger)')
                    .text(`Distillation parse failed (${err.message}). Raw output loaded below for manual edit.`);
            } else {
                $status
                    .css('color', 'var(--ll-danger)')
                    .text(`Distillation failed: ${err.message}`);
            }
        });

    $commit.on('click', async () => {
        $commit.prop('disabled', true);
        $status.css('color', '').text('Committing to database...');
        try {
            const { parsed } = parseDistillJson($textarea.val());
            const meta = Object.keys(activeRealmMeta).length > 0 ? activeRealmMeta : await resolveActiveRealmMeta();
            await commitDistilledResult(parsed, activeChars, groupOrCharName, meta);
            $status.css('color', 'var(--ll-success)').text('Committed distilled beats, character growth, and state updates to database.');
        } catch (err) {
            $status.css('color', 'var(--ll-danger)').text(`Commit failed: ${err.message}`);
            $commit.prop('disabled', false);
        }
    });

    await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        okButton: 'Close',
    });
}

async function openSceneVisualPromptModal() {
    const context = SillyTavern.getContext();
    const $modal = $(`
        <div class="lodge-lore-modal lodge-lore-visual-modal">
            <div id="lodge_lore_vis_status" class="lodge-lore-modal-status">Gathering canonical appearances, live state, and recent action...</div>
            <textarea id="lodge_lore_vis_text" class="text_pole lodge-lore-growth-textarea" placeholder="Cinematic Gemini image prompt will appear here..."></textarea>
            <div class="lodge-lore-visual-toolbar">
                <select id="lodge_lore_vis_model" class="text_pole">
                    <option value="gemini-3.1-flash-image">gemini-3.1-flash-image</option>
                    <option value="gemini-3.1-flash-image-preview">gemini-3.1-flash-image-preview</option>
                    <option value="gemini-2.5-flash-image">gemini-2.5-flash-image</option>
                </select>
                <button id="lodge_lore_vis_copy" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button">
                    <i class="fa-solid fa-copy"></i> Copy Prompt
                </button>
                <button id="lodge_lore_vis_gen" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button">
                    <i class="fa-solid fa-image"></i> Generate Image
                </button>
            </div>
            <div id="lodge_lore_vis_preview" class="lodge-lore-visual-preview" style="display:none;">
                <img id="lodge_lore_vis_img" alt="Generated Scene Snapshot" />
                <div class="lodge-lore-actions">
                    <a id="lodge_lore_vis_download" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" download="lodge-scene.png">
                        <i class="fa-solid fa-download"></i> Download
                    </a>
                    <button id="lodge_lore_vis_send" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button">
                        <i class="fa-solid fa-paper-plane"></i> Send to Chat
                    </button>
                </div>
            </div>
        </div>
    `);

    const $status = $modal.find('#lodge_lore_vis_status');
    const $textarea = $modal.find('#lodge_lore_vis_text');
    const $model = $modal.find('#lodge_lore_vis_model');
    const $genBtn = $modal.find('#lodge_lore_vis_gen');
    const $preview = $modal.find('#lodge_lore_vis_preview');
    const $img = $modal.find('#lodge_lore_vis_img');
    const $download = $modal.find('#lodge_lore_vis_download');
    const $sendBtn = $modal.find('#lodge_lore_vis_send');

    let latestSnapshot = null;

    $modal.find('#lodge_lore_vis_copy').on('click', async () => {
        try {
            await navigator.clipboard.writeText($textarea.val());
            $status.text('Copied visual prompt to clipboard.');
        } catch {
            $textarea.select();
            document.execCommand('copy');
            $status.text('Copied visual prompt.');
        }
    });

    $genBtn.on('click', async () => {
        const promptText = $textarea.val().trim();
        if (!promptText) {
            $status.text('Prompt is empty. Wait for synthesis or enter a visual prompt.');
            return;
        }
        const selectedModel = $model.val();
        $genBtn.prop('disabled', true);
        $status.html(`<i class="fa-solid fa-spinner fa-spin"></i> Generating scene image via <b>${escapeHtml(selectedModel)}</b>...`);

        try {
            const res = await fetch(`${API_BASE}/generate-image`, {
                method: 'POST',
                headers: context.getRequestHeaders(),
                body: JSON.stringify({
                    prompt: promptText,
                    model: selectedModel,
                }),
            });
            const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
            if (!res.ok || !data.ok) {
                throw new Error(data.error || `HTTP ${res.status}`);
            }

            const dataUri = `data:${data.mimeType};base64,${data.base64}`;
            latestSnapshot = {
                url: data.snapshotUrl || dataUri,
                prompt: promptText,
                model: data.model,
            };

            $img.attr('src', dataUri);
            $download.attr('href', dataUri).attr('download', `lodge-scene-${Date.now()}.png`);
            $preview.show();
            $status.text(`Generated snapshot with ${data.model}.`);
        } catch (err) {
            $status.text(`Image generation error: ${err.message}`);
        } finally {
            $genBtn.prop('disabled', false);
        }
    });

    $sendBtn.on('click', async () => {
        if (!latestSnapshot) return;
        try {
            const msgObj = {
                name: 'NexCore Snapshot',
                is_user: false,
                is_system: false,
                send_date: new Date().toISOString(),
                mes: '',
                extra: {
                    media: [
                        {
                            url: latestSnapshot.url,
                            type: 'image',
                            title: latestSnapshot.prompt.slice(0, 200),
                        },
                    ],
                    inline_image: true,
                },
            };
            await context.addOneMessage(msgObj);
            if (typeof context.saveChat === 'function') {
                await context.saveChat();
            }
            $status.text('Inserted scene snapshot into current chat.');
        } catch (err) {
            $status.text(`Send to chat failed: ${err.message}`);
        }
    });

    (async () => {
        try {
            const activeChars = getActiveCharacterNames(context);
            const userName = String(context.name1 || '').trim();
            const recentMsgs = (context.chat || [])
                .filter(m => m && !m.is_system && !m.extra?.is_system && String(m.mes || '').trim())
                .slice(-12);

            const speakerNames = recentMsgs
                .map(m => String(m.name || '').trim())
                .filter(Boolean);
            const allParticipants = [...new Set([...activeChars, ...(userName ? [userName] : []), ...speakerNames])];

            const recentAction = recentMsgs
                .map(m => `${m.name || (m.is_user ? (userName || 'User') : 'Unknown')}: ${String(m.mes || '').slice(0, 700)}`)
                .join('\n');

            const res = await fetch(`${API_BASE}/visual-context`, {
                method: 'POST',
                headers: context.getRequestHeaders(),
                body: JSON.stringify({
                    characters: allParticipants,
                    userName,
                    sceneText: recentAction,
                }),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();

            const profilesText = (data.profiles || []).map(p => {
                const st = p.state || {};
                const stateLine = [
                    st.location ? `Fallback Wing/Room (only if narrative omits location): ${st.location}` : '',
                    st.wearing ? `Wearing: ${st.wearing}` : '',
                    st.status ? `Status: ${st.status}` : '',
                ].filter(Boolean).join('; ');
                const roleTag = p.is_user ? ' [USER / {{user}}]' : p.metadata_json?.category === 'animal' ? ' [COMPANION / ANIMAL]' : '';
                return `Entity${roleTag}: ${p.display_name}\nAppearance/Notes: ${String(p.summary || '').slice(0, 700)}\nLive State: ${stateLine || 'None recorded'}`;
            }).join('\n\n');

            const loreText = (data.triggeredLore || []).map(l =>
                `- ${l.title}: ${l.content}`
            ).join('\n');

            const promptOut = await context.generateRaw({
                systemPrompt: 'You craft vivid, photorealistic, cinematic image-generation prompts for Gemini Pro. Always depict the full multi-participant scene and exact narrative setting from the recent chat turns, never collapsing into a solo portrait or overriding an explicit in-scene location with a static Lodge wing label.',
                responseLength: 650,
                trimNames: false,
                prompt: [
                    `Synthesize a single copy-ready image generation prompt capturing the current scene's composition, lighting, EXACT narrative physical setting, ALL active participants (explicitly including {{user}}${userName ? ` / ${userName}` : ''} if present in the scene), their physical traits and current outfits, any named animals or companions mentioned in the scene, poses, and mood.`,
                    `SETTING & ENTITY PRIORITY RULES:\n1. Extract the EXACT physical setting, terrain, foliage, water features, weather, and ongoing action from the Recent Scene Window below.\n2. Treat "Fallback Wing/Room" in RP Roster ONLY as a fallback when the Recent Scene Window does not establish where the characters are—NEVER replace an explicit narrative location (such as a woodland clearing, trail, or pond) with a static Lodge wing name like "Stables & Grounds" or "Crown Suite".\n3. Depict any named animals/companions matched below (e.g., Granite, Cashmere, Iron, Echo, Shadow, Marigold, Tripod) using their exact visual descriptions rather than generic background animals.`,
                    `Participants & Triggered Entities (Appearances & Live State):\n${profilesText || 'No profiles matched.'}`,
                    loreText ? `Triggered Scene Lore & Companions:\n${loreText}` : '',
                    data.waterfrontProtocol ? `Waterfront & Swimwear Protocol:\n${data.waterfrontProtocol}` : '',
                    `Recent Scene Window (Last ${recentMsgs.length} Turns):\n${recentAction || 'No recent messages.'}`,
                    `Output ONLY the final image prompt paragraph (no preamble).`,
                ].filter(Boolean).join('\n\n'),
            });

            $textarea.val(String(promptOut || '').trim());
            $status.text('Scene visual prompt ready. Edit if desired, then click Generate Image.');
        } catch (err) {
            $status.text(`Visual prompt error: ${err.message}`);
        }
    })();

    await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        okButton: 'Close',
    });
}

const SPRITE_EMOTION_META = [
    { key: 'neutral', label: 'Neutral', desc: 'Anchor — base reference' },
    { key: 'joy', label: 'Joy', desc: 'Warm smile, eyes crinkling' },
    { key: 'amusement', label: 'Amusement', desc: 'Wry smirk, playful tilt' },
    { key: 'desire', label: 'Desire', desc: 'Soft, lingering, intimate gaze' },
    { key: 'admiration', label: 'Admiration', desc: 'Warm, appreciative gaze' },
    { key: 'approval', label: 'Approval', desc: 'Assured half-smile, steady gaze' },
    { key: 'caring', label: 'Caring', desc: 'Gentle compassionate expression' },
    { key: 'excitement', label: 'Excitement', desc: 'Bright energized expression' },
    { key: 'gratitude', label: 'Gratitude', desc: 'Sincere thankful smile' },
    { key: 'love', label: 'Love', desc: 'Deeply affectionate tender gaze' },
    { key: 'optimism', label: 'Optimism', desc: 'Hopeful bright expression' },
    { key: 'pride', label: 'Pride', desc: 'Poised self-assured expression' },
    { key: 'relief', label: 'Relief', desc: 'Calm eased smile' },
    { key: 'anger', label: 'Anger', desc: 'Stern, sharp brow, commanding' },
    { key: 'annoyance', label: 'Annoyance', desc: 'Irritated glance, furrowed brow' },
    { key: 'disappointment', label: 'Disappointment', desc: 'Let-down expression' },
    { key: 'disapproval', label: 'Disapproval', desc: 'Cool skeptical stare' },
    { key: 'disgust', label: 'Disgust', desc: 'Subtle recoiling expression' },
    { key: 'embarrassment', label: 'Embarrassment', desc: 'Shy averted glance, rosy blush' },
    { key: 'fear', label: 'Fear', desc: 'Tense apprehensive gaze' },
    { key: 'grief', label: 'Grief', desc: 'Deeply sorrowful expression' },
    { key: 'nervousness', label: 'Nervousness', desc: 'Uncertain tense expression' },
    { key: 'remorse', label: 'Remorse', desc: 'Apologetic regretful gaze' },
    { key: 'sadness', label: 'Sadness', desc: 'Pensive, downward gaze' },
    { key: 'confusion', label: 'Confusion', desc: 'Puzzled raised eyebrow' },
    { key: 'curiosity', label: 'Curiosity', desc: 'Intrigued alert gaze' },
    { key: 'realization', label: 'Realization', desc: 'Sudden dawning comprehension' },
    { key: 'surprise', label: 'Surprise', desc: 'Alert, widened eyes' },
];

const ST_28_EMOTIONS = [
    { key: 'neutral', label: 'Neutral', instruction: 'Anchor — base reference, calm relaxed composure' },
    { key: 'admiration', label: 'Admiration', instruction: 'warm, appreciative gaze, soft admiring smile, subtly lifted chin' },
    { key: 'amusement', label: 'Amusement', instruction: 'wry, knowing smirk, playful slight head tilt, eyes bright with amusement' },
    { key: 'anger', label: 'Anger', instruction: 'stern, intensely focused glare, sharp lowered brow, set jaw, commanding posture' },
    { key: 'annoyance', label: 'Annoyance', instruction: 'subtle irritated glance, slightly furrowed brow, tight lips, mild exasperation' },
    { key: 'approval', label: 'Approval', instruction: 'confident approving nod posture, warm assured half-smile, steady gaze' },
    { key: 'caring', label: 'Caring', instruction: 'gentle compassionate expression, softened eyes, empathetic slight head tilt' },
    { key: 'confusion', label: 'Confusion', instruction: 'puzzled expression, one eyebrow slightly raised, head tilted thoughtfully' },
    { key: 'curiosity', label: 'Curiosity', instruction: 'intrigued alert gaze, slightly parted lips, attentive forward lean' },
    { key: 'desire', label: 'Desire', instruction: 'soft, lingering, intimate gaze, slightly parted relaxed mouth, warm flushed expression' },
    { key: 'disappointment', label: 'Disappointment', instruction: 'let-down expression, lowered eyelids, faint downturned mouth' },
    { key: 'disapproval', label: 'Disapproval', instruction: 'cool skeptical stare, arched brow, pursed lips' },
    { key: 'disgust', label: 'Disgust', instruction: 'subtle recoiling expression, crinkled nose, narrowed eyes' },
    { key: 'embarrassment', label: 'Embarrassment', instruction: 'shy averted glance, warm rosy blush across cheeks, self-conscious smile' },
    { key: 'excitement', label: 'Excitement', instruction: 'bright energized expression, wide sparkling eyes, eager radiant smile' },
    { key: 'fear', label: 'Fear', instruction: 'tense apprehensive gaze, widened eyes, slightly drawn-back shoulders' },
    { key: 'gratitude', label: 'Gratitude', instruction: 'sincere thankful smile, softened eyes, gracious relaxed posture' },
    { key: 'grief', label: 'Grief', instruction: 'deeply sorrowful expression, glistening downcast eyes, heavy brow' },
    { key: 'joy', label: 'Joy', instruction: 'warm, genuine smile, eyes crinkling softly with natural warmth and happiness' },
    { key: 'love', label: 'Love', instruction: 'deeply affectionate tender gaze, soft radiant smile, warm expression' },
    { key: 'nervousness', label: 'Nervousness', instruction: 'uncertain fidgeting expression, bitten lower lip, tense shoulders' },
    { key: 'optimism', label: 'Optimism', instruction: 'hopeful bright expression, lifted gaze, confident gentle smile' },
    { key: 'pride', label: 'Pride', instruction: 'poised self-assured expression, chin slightly raised, proud knowing smile' },
    { key: 'realization', label: 'Realization', instruction: 'sudden dawning comprehension, widened eyes, slightly parted lips' },
    { key: 'relief', label: 'Relief', instruction: 'gentle breath-releasing smile, softened brow, eased tension' },
    { key: 'remorse', label: 'Remorse', instruction: 'contrite apologetic expression, troubled eyes, gentle furrowed brow' },
    { key: 'sadness', label: 'Sadness', instruction: 'pensive wistful expression, downward gaze, slightly drooped mouth' },
    { key: 'surprise', label: 'Surprise', instruction: 'alert widened eyes, subtly raised eyebrows, slight intake of breath' },
];

const DEFAULT_STARTER_EMOTIONS = ['neutral', 'joy', 'amusement', 'desire', 'caring', 'surprise', 'anger', 'sadness'];
const DEFAULT_EMOTIONS_STORAGE_KEY = 'lodge_lore_default_emotions';

const getSavedDefaultEmotions = () => {
    try {
        const raw = localStorage.getItem(DEFAULT_EMOTIONS_STORAGE_KEY);
        if (raw) {
            const arr = JSON.parse(raw);
            if (Array.isArray(arr) && arr.length > 0) return arr;
        }
    } catch { /* ignore */ }
    return [...DEFAULT_STARTER_EMOTIONS];
};

const saveDefaultEmotions = (keys) => {
    try {
        if (!Array.isArray(keys) || !keys.length) {
            localStorage.removeItem(DEFAULT_EMOTIONS_STORAGE_KEY);
        } else {
            localStorage.setItem(DEFAULT_EMOTIONS_STORAGE_KEY, JSON.stringify(keys));
        }
    } catch { /* ignore */ }
};

async function openRestartServerModal() {
    const context = SillyTavern.getContext();
    const activePort = window.location.port || (window.location.protocol === 'https:' ? '443' : '8011');
    let polling = false;

    const $modal = $(`
        <div id="lodge-lore-restart-modal" class="lodge-lore-modal" style="height:auto;max-height:50vh;">
            <div class="lodge-lore-modal-status" id="lodge_lore_restart_status">
                Choose which SillyTavern instance to restart cleanly (logs saved to <code>logs/st-&lt;port&gt;.log</code>).
            </div>
            <div class="lodge-lore-restart-actions">
                <button id="lodge_lore_restart_current" class="menu_button nexcore-action-btn nexcore-action-btn--primary lodge-lore-restart-btn" type="button">
                    🔄 Restart This Instance (:${escapeHtml(activePort)})
                </button>
                <button id="lodge_lore_restart_both" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button">
                    🔄 Restart Both (:8011 &amp; :8012)
                </button>
            </div>
        </div>
    `);

    const $status = $modal.find('#lodge_lore_restart_status');
    const $btnCur = $modal.find('#lodge_lore_restart_current');
    const $btnBoth = $modal.find('#lodge_lore_restart_both');

    const triggerRestart = async (target) => {
        if (polling) return;
        polling = true;
        $btnCur.prop('disabled', true);
        $btnBoth.prop('disabled', true);
        $status.html('<i class="fa-solid fa-spinner fa-spin"></i> Sending restart command...');

        try {
            const res = await fetch(`${API_BASE}/server/restart`, {
                method: 'POST',
                headers: context.getRequestHeaders(),
                body: JSON.stringify({ target }),
            });
            const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);

            const msg = 'Restarting SillyTavern... waiting for server to come back online.';
            $status.html(`<i class="fa-solid fa-spinner fa-spin"></i> ${msg}`);
            if (typeof toastr !== 'undefined' && typeof toastr.info === 'function') {
                toastr.info(msg);
            }

            // Wait for old process to exit before polling health
            await new Promise(r => setTimeout(r, 2000));

            const deadline = Date.now() + 45000;
            while (Date.now() < deadline) {
                try {
                    const hr = await fetch(`${API_BASE}/health`, { cache: 'no-store' });
                    if (hr.ok) {
                        $status.text('Server is back online! Reloading UI...');
                        window.location.reload();
                        return;
                    }
                } catch {
                    // expected while server is restarting
                }
                await new Promise(r => setTimeout(r, 1000));
            }
            throw new Error('Timed out waiting 45s for server to come back online.');
        } catch (err) {
            polling = false;
            $btnCur.prop('disabled', false);
            $btnBoth.prop('disabled', false);
            $status.text(`Restart error: ${err.message}`);
        }
    };

    $btnCur.on('click', () => triggerRestart('current'));
    $btnBoth.on('click', () => triggerRestart('both'));

    await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
        wide: false,
        large: false,
        okButton: 'Cancel',
    });
}

async function openServerLogsModal() {
    const context = SillyTavern.getContext();
    let activeFilter = 'all';
    let latestId = 0;
    let pollTimer = null;

    const $modal = $(`
        <div id="lodge-lore-logs-modal" class="lodge-lore-modal lodge-lore-logs-modal">
            <div class="lodge-lore-modal-toolbar" style="justify-content:space-between;flex-wrap:wrap;">
                <div class="lodge-lore-logs-pills">
                    <button type="button" class="menu_button lodge-lore-logs-pill active" data-filter="all">All Output</button>
                    <button type="button" class="menu_button lodge-lore-logs-pill" data-filter="lodge-lore">NexCore Only</button>
                    <button type="button" class="menu_button lodge-lore-logs-pill" data-filter="errors">Errors / Warnings</button>
                </div>
                <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
                    <label style="display:flex;align-items:center;gap:4px;cursor:pointer;" title="Emit per-turn [lodge-lore] diagnostics (persisted in database)">
                        <input id="lodge_lore_logs_debug" type="checkbox" checked />
                        <span>Verbose Turn Logs</span>
                    </label>
                    <label style="display:flex;align-items:center;gap:4px;cursor:pointer;">
                        <input id="lodge_lore_logs_auto" type="checkbox" checked />
                        <span>Auto-Refresh (2s)</span>
                    </label>
                    <label style="display:flex;align-items:center;gap:4px;cursor:pointer;">
                        <input id="lodge_lore_logs_pause" type="checkbox" />
                        <span>Pause Scroll</span>
                    </label>
                    <button id="lodge_lore_logs_copy" class="menu_button" type="button">
                        <i class="fa-solid fa-copy"></i> Copy Logs
                    </button>
                    <button id="lodge_lore_logs_clear" class="menu_button" type="button">
                        <i class="fa-solid fa-trash"></i> Clear Buffer
                    </button>
                </div>
            </div>
            <div id="lodge_lore_logs_status" class="lodge-lore-modal-status">Loading server logs...</div>
            <div id="lodge_lore_logs_viewport" class="lodge-lore-logs-viewport"></div>
        </div>
    `);

    const $status = $modal.find('#lodge_lore_logs_status');
    const $viewport = $modal.find('#lodge_lore_logs_viewport');
    const $debugChk = $modal.find('#lodge_lore_logs_debug');
    const $autoChk = $modal.find('#lodge_lore_logs_auto');
    const $pauseChk = $modal.find('#lodge_lore_logs_pause');

    const appendLines = (lines, replace = false) => {
        if (replace) {
            $viewport.empty();
        }
        for (const item of lines) {
            let cls = 'log-info';
            if (item.level === 'ERROR') cls = 'log-error';
            else if (item.level === 'WARN') cls = 'log-warn';
            else if (item.source === 'lodge-lore') cls = 'log-lodge';

            const timeShort = String(item.timestamp || '').slice(11, 19);
            const $line = $(`<div class="lodge-lore-log-line ${cls}"></div>`)
                .text(`[${timeShort}] [${item.level}] ${item.message}`);
            $viewport.append($line);
        }
        while ($viewport.children().length > 1200) {
            $viewport.children().first().remove();
        }
        if (!$pauseChk.is(':checked') && lines.length > 0) {
            const el = $viewport.get(0);
            if (el) el.scrollTop = el.scrollHeight;
        }
    };

    const fetchLogs = async (fullReload = false) => {
        try {
            const since = fullReload ? 0 : latestId;
            const res = await fetch(
                `${API_BASE}/logs?sinceId=${since}&limit=400&filter=${encodeURIComponent(activeFilter)}`,
                { headers: context.getRequestHeaders() },
            );
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);

            const lines = Array.isArray(data.lines) ? data.lines : [];
            if (fullReload) {
                appendLines(lines, true);
            } else if (lines.length > 0) {
                appendLines(lines, false);
            }
            if (typeof data.debugLogging === 'boolean') {
                $debugChk.prop('checked', data.debugLogging);
            }
            if (Number.isFinite(Number(data.latestId))) {
                latestId = Number(data.latestId);
            }
            $status.text(`Live Server Console (${$viewport.children().length} lines shown, latestId #${latestId})`);
        } catch (err) {
            $status.text(`Log fetch error: ${err.message}`);
        }
    };

    const syncPolling = () => {
        if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
        }
        if ($autoChk.is(':checked')) {
            pollTimer = setInterval(() => fetchLogs(false), 2000);
        }
    };

    $modal.on('click', '.lodge-lore-logs-pill', function () {
        $modal.find('.lodge-lore-logs-pill').removeClass('active');
        $(this).addClass('active');
        activeFilter = String($(this).data('filter') || 'all');
        latestId = 0;
        fetchLogs(true);
    });

    $debugChk.on('change', async () => {
        try {
            const enabled = $debugChk.is(':checked');
            const res = await fetch(`${API_BASE}/logs/debug`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            fetchLogs(false);
        } catch (err) {
            $status.text(`Debug toggle failed: ${err.message}`);
        }
    });

    $autoChk.on('change', syncPolling);

    $modal.find('#lodge_lore_logs_copy').on('click', async () => {
        const text = $viewport.children().map((_, el) => $(el).text()).get().join('\n');
        try {
            await navigator.clipboard.writeText(text);
            $status.text('Copied server logs to clipboard.');
        } catch {
            $status.text('Clipboard copy blocked.');
        }
    });

    $modal.find('#lodge_lore_logs_clear').on('click', async () => {
        try {
            await fetch(`${API_BASE}/logs/clear`, {
                method: 'POST',
                headers: context.getRequestHeaders(),
            });
            latestId = 0;
            $viewport.empty();
            $status.text('Cleared server log buffer.');
        } catch (err) {
            $status.text(`Clear failed: ${err.message}`);
        }
    });

    await fetchLogs(true);
    syncPolling();

    try {
        await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
            wide: true,
            large: true,
            okButton: 'Close',
        });
    } finally {
        if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
        }
    }
}

async function openTransferGroupsModal() {
    const context = SillyTavern.getContext();
    let usersList = [];
    let currentUser = 'default-user';
    let allItems = [];
    let realmsList = [];
    let sortKey = 'last_mes_at';
    let sortDir = -1;

    const $modal = $(`
        <div id="lodge-lore-transfer-modal" class="lodge-lore-modal" style="display:flex;flex-direction:column;gap:10px;max-height:84vh;">
            <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;border-bottom:1px solid rgba(255,255,255,0.12);padding-bottom:8px;">
                <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
                    <label style="font-size:12px;opacity:0.85;">Source User:</label>
                    <select id="ll_tx_source_user" class="text_pole" style="width:auto;min-width:170px;"></select>
                    <label style="font-size:12px;opacity:0.85;">Type:</label>
                    <select id="ll_tx_type_filter" class="text_pole" style="width:auto;min-width:155px;">
                        <option value="all">All Chats</option>
                        <option value="group">Group Chats Only</option>
                        <option value="character">Character Chats Only</option>
                    </select>
                    <label style="font-size:12px;opacity:0.85;">Realm:</label>
                    <select id="ll_tx_realm_filter" class="text_pole" style="width:auto;min-width:175px;">
                        <option value="">All Realms</option>
                        <option value="__exclude_current__">Non-[Current Realm]</option>
                    </select>
                    <input id="ll_tx_search" type="text" class="text_pole" placeholder="Search chat, character, cast..." style="width:185px;" />
                </div>
                <div style="display:flex;gap:6px;align-items:center;">
                    <button id="ll_tx_import_disk_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" title="Scan disk chats/*.jsonl for selected user and import missing ones into database">
                        <i class="fa-solid fa-file-import"></i> Scan &amp; Import Missing Disk Chats
                    </button>
                    <button id="ll_tx_refresh" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button"><i class="fa-solid fa-rotate"></i> Refresh</button>
                </div>
            </div>

            <div id="ll_tx_status" class="lodge-lore-modal-status">Loading users and chats...</div>

            <div style="flex:1 1 auto;overflow:auto;border:1px solid rgba(255,255,255,0.12);border-radius:6px;background:rgba(0,0,0,0.28);min-height:230px;">
                <table style="width:100%;border-collapse:collapse;font-size:12.5px;text-align:left;">
                    <thead style="position:sticky;top:0;background:var(--nc-bg-elevated);z-index:2;border-bottom:1px solid rgba(255,255,255,0.16);">
                        <tr>
                            <th style="padding:8px;"><input id="ll_tx_select_all" type="checkbox" title="Select All Visible" /></th>
                            <th class="ll-tx-sort" data-sort="owner_type" style="padding:8px;cursor:pointer;">Type ⇅</th>
                            <th class="ll-tx-sort" data-sort="chat_name" style="padding:8px;cursor:pointer;">Chat / Group Name ⇅</th>
                            <th class="ll-tx-sort" data-sort="st_user" style="padding:8px;cursor:pointer;">Owner ⇅</th>
                            <th class="ll-tx-sort" data-sort="realm_name" style="padding:8px;cursor:pointer;">Realm ⇅</th>
                            <th style="padding:8px;">Character / Cast</th>
                            <th class="ll-tx-sort" data-sort="session_count" style="padding:8px;cursor:pointer;">Sessions ⇅</th>
                            <th class="ll-tx-sort" data-sort="message_count" style="padding:8px;cursor:pointer;">Messages ⇅</th>
                            <th class="ll-tx-sort" data-sort="last_mes_at" style="padding:8px;cursor:pointer;">Last Active ⇅</th>
                        </tr>
                    </thead>
                    <tbody id="ll_tx_tbody"></tbody>
                </table>
            </div>

            <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;padding:8px 10px;border-radius:6px;background:rgba(212,175,55,0.08);border:1px solid rgba(212,175,55,0.28);">
                <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;">
                    <label style="font-size:12px;font-weight:600;">Target ST User:</label>
                    <select id="ll_tx_target_user" class="text_pole" style="width:auto;min-width:165px;"></select>
                    <label style="font-size:12px;">Reassign Realm:</label>
                    <select id="ll_tx_target_realm" class="text_pole" style="width:auto;min-width:170px;">
                        <option value="">Keep Existing</option>
                    </select>
                    <label style="display:flex;align-items:center;gap:5px;font-size:12px;cursor:pointer;">
                        <input id="ll_tx_copy_cards" type="checkbox" checked />
                        <span>Also copy missing Character PNGs to Target User</span>
                    </label>
                    <label style="display:flex;align-items:center;gap:5px;font-size:12px;cursor:pointer;">
                        <input id="ll_tx_remove_disk" type="checkbox" />
                        <span>Remove old group JSON from source</span>
                    </label>
                </div>
                <button id="ll_tx_execute_btn" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button" style="white-space:nowrap;overflow:visible;">
                    <i class="fa-solid fa-right-left"></i> Transfer (<span id="ll_tx_sel_count">0</span> Selected)
                </button>
            </div>

            <details style="font-size:12px;">
                <summary style="cursor:pointer;opacity:0.85;">Recent Transfer Audit Log</summary>
                <div id="ll_tx_audit" style="margin-top:6px;max-height:110px;overflow:auto;padding:6px 8px;background:rgba(0,0,0,0.25);border-radius:4px;font-family:monospace;font-size:11.5px;"></div>
            </details>
        </div>
    `);

    const $srcSel = $modal.find('#ll_tx_source_user');
    const $dstSel = $modal.find('#ll_tx_target_user');
    const $typeFilter = $modal.find('#ll_tx_type_filter');
    const $realmFilter = $modal.find('#ll_tx_realm_filter');
    const $targetRealm = $modal.find('#ll_tx_target_realm');
    const $search = $modal.find('#ll_tx_search');
    const $tbody = $modal.find('#ll_tx_tbody');
    const $status = $modal.find('#ll_tx_status');
    const $selCount = $modal.find('#ll_tx_sel_count');
    const $selectAll = $modal.find('#ll_tx_select_all');
    const $audit = $modal.find('#ll_tx_audit');

    const updateSelectedCount = () => {
        const count = $tbody.find('.ll-tx-chk:checked').length;
        $selCount.text(String(count));
    };

    const formatMembers = (jsonStr) => {
        try {
            const arr = JSON.parse(jsonStr || '[]');
            if (!Array.isArray(arr) || arr.length === 0) return '-';
            return arr.map(m => String(m).replace(/\.png$/i, '')).join(', ');
        } catch {
            return '-';
        }
    };

    const renderTable = () => {
        const q = String($search.val() || '').trim().toLowerCase();
        const rf = String($realmFilter.val() || '');
        const activeRealmVal = String($('#lodge_lore_active_realm').val() || '');

        let rows = allItems.filter((item) => {
            if (rf === '__exclude_current__' && activeRealmVal && String(item.realm_id || '') === activeRealmVal) {
                return false;
            }
            if (rf && rf !== '__exclude_current__' && String(item.realm_id || '') !== rf) {
                return false;
            }
            if (q) {
                const hay = `${item.owner_type} ${item.owner_key} ${item.chat_name} ${item.realm_name} ${formatMembers(item.members_json)} ${item.last_message_preview || ''}`.toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        });

        rows.sort((a, b) => {
            let va = a[sortKey] ?? '';
            let vb = b[sortKey] ?? '';
            if (sortKey === 'session_count' || sortKey === 'message_count') {
                return (Number(va) - Number(vb)) * sortDir;
            }
            return String(va).localeCompare(String(vb)) * sortDir;
        });

        $tbody.empty();
        if (rows.length === 0) {
            $tbody.append(`<tr><td colspan="9" style="padding:14px;text-align:center;opacity:0.7;">No matching chats found.</td></tr>`);
            updateSelectedCount();
            return;
        }

        for (const item of rows) {
            const membersText = item.owner_type === 'character' ? item.owner_key : formatMembers(item.members_json);
            const lastAt = item.last_mes_at ? new Date(item.last_mes_at).toISOString().slice(0, 16).replace('T', ' ') : '-';
            const typeBadge = item.owner_type === 'group'
                ? `<span style="padding:2px 6px;border-radius:4px;background:rgba(100,149,237,0.25);color:#9ec5fe;font-size:11px;">Group</span>`
                : `<span style="padding:2px 6px;border-radius:4px;background:rgba(212,175,55,0.22);color:#f3d27a;font-size:11px;">Char</span>`;
            const $tr = $(`
                <tr style="border-bottom:1px solid rgba(255,255,255,0.06);">
                    <td style="padding:7px 8px;"><input class="ll-tx-chk" type="checkbox" data-type="${escapeHtml(item.owner_type)}" value="${escapeHtml(item.id)}" /></td>
                    <td style="padding:7px 8px;">${typeBadge}</td>
                    <td style="padding:7px 8px;font-weight:600;max-width:240px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${escapeHtml(item.chat_name)}">${escapeHtml(item.chat_name)}</td>
                    <td style="padding:7px 8px;">${escapeHtml(item.st_user)}</td>
                    <td style="padding:7px 8px;">${escapeHtml(item.realm_name || 'Unassigned')}</td>
                    <td style="padding:7px 8px;max-width:200px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${escapeHtml(membersText)}">${escapeHtml(membersText)}</td>
                    <td style="padding:7px 8px;">${Number(item.session_count || 0)}</td>
                    <td style="padding:7px 8px;">${Number(item.message_count || 0)}</td>
                    <td style="padding:7px 8px;white-space:nowrap;">${escapeHtml(lastAt)}</td>
                </tr>
            `);
            $tbody.append($tr);
        }
        $selectAll.prop('checked', false);
        updateSelectedCount();
    };

    const loadChats = async () => {
        const srcUser = String($srcSel.val() || '');
        const typeVal = String($typeFilter.val() || 'all');
        $status.text(`Loading ${typeVal} chats for ${srcUser || 'all users'}...`);
        const qs = new URLSearchParams();
        if (srcUser) qs.set('st_user', srcUser);
        qs.set('type', typeVal);
        const res = await fetch(`${API_BASE}/admin/chats?${qs.toString()}`, { headers: context.getRequestHeaders() });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
        allItems = Array.isArray(data.chats) ? data.chats : [];
        $status.text(`Showing ${allItems.length} item(s) under ${srcUser || 'all users'} (filter: ${typeVal}).`);
        renderTable();
    };

    const loadAudit = async () => {
        try {
            const res = await fetch(`${API_BASE}/admin/transfer-audit`, { headers: context.getRequestHeaders() });
            const data = await res.json();
            const items = Array.isArray(data.audit) ? data.audit : [];
            if (items.length === 0) {
                $audit.text('No transfers recorded yet.');
                return;
            }
            $audit.html(items.map((a) => {
                const ts = String(a.transferred_at || '').slice(0, 19).replace('T', ' ');
                return `<div>[${escapeHtml(ts)}] ${escapeHtml(a.group_name)} (${escapeHtml(a.group_id)}): ${escapeHtml(a.from_user)} → ${escapeHtml(a.to_user)} (${a.sessions_moved} sessions, ${a.messages_moved} msgs)</div>`;
            }).join(''));
        } catch {
            $audit.text('Failed to load audit log.');
        }
    };

    const bootstrap = async () => {
        const [uRes, rRes] = await Promise.all([
            fetch(`${API_BASE}/admin/users`, { headers: context.getRequestHeaders() }),
            fetch(`${API_BASE}/realms`, { headers: context.getRequestHeaders() }).catch(() => null),
        ]);
        const uData = await uRes.json();
        if (!uRes.ok || !uData.ok) throw new Error(uData.error || 'Failed to load users');
        usersList = Array.isArray(uData.users) ? uData.users : [];
        currentUser = uData.currentUser || 'default-user';

        $srcSel.empty().append(`<option value="">All Users</option>`);
        $dstSel.empty();
        for (const u of usersList) {
            const label = `${u.handle} (${u.group_count} groups / ${u.session_count} chats)`;
            $srcSel.append(`<option value="${escapeHtml(u.handle)}">${escapeHtml(label)}</option>`);
            $dstSel.append(`<option value="${escapeHtml(u.handle)}">${escapeHtml(u.handle)}</option>`);
        }
        $srcSel.val(currentUser);
        const firstOther = usersList.find(u => u.handle !== currentUser);
        if (firstOther) $dstSel.val(firstOther.handle);

        if (rRes && rRes.ok) {
            const rData = await rRes.json();
            realmsList = Array.isArray(rData.realms) ? rData.realms : [];
            for (const r of realmsList) {
                const opt = `<option value="${escapeHtml(String(r.realm_id))}">${escapeHtml(r.realm_name)}</option>`;
                $realmFilter.append(opt);
                $targetRealm.append(opt);
            }
        }

        await Promise.all([loadChats(), loadAudit()]);
    };

    $srcSel.on('change', () => loadChats().catch(e => $status.text(`Error: ${e.message}`)));
    $typeFilter.on('change', () => loadChats().catch(e => $status.text(`Error: ${e.message}`)));
    $realmFilter.on('change', renderTable);
    $search.on('input', renderTable);
    $modal.find('#ll_tx_refresh').on('click', () => loadChats().catch(e => $status.text(`Error: ${e.message}`)));
    $tbody.on('change', '.ll-tx-chk', updateSelectedCount);
    $selectAll.on('change', function () {
        const checked = $(this).is(':checked');
        $tbody.find('.ll-tx-chk').prop('checked', checked);
        updateSelectedCount();
    });
    $modal.on('click', '.ll-tx-sort', function () {
        const key = String($(this).data('sort') || 'chat_name');
        if (sortKey === key) sortDir *= -1;
        else { sortKey = key; sortDir = 1; }
        renderTable();
    });

    $modal.find('#ll_tx_import_disk_btn').on('click', async () => {
        const stUser = String($srcSel.val() || currentUser || 'default-user');
        try {
            $status.text(`Scanning disk chats for ${stUser}...`);
            const res = await fetch(`${API_BASE}/admin/import-user-disk-chats`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ st_user: stUser }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            const msg = `Disk scan for ${data.st_user}: scanned ${data.scannedFiles} files, imported ${data.importedSessions} new chat(s) (${data.importedMessages} msgs).`;
            $status.text(msg);
            toastr.success(msg);
            await loadChats();
        } catch (err) {
            $status.text(`Disk scan failed: ${err.message}`);
            toastr.error(`Disk scan failed: ${err.message}`);
        }
    });

    $modal.find('#ll_tx_execute_btn').on('click', async () => {
        const items = $tbody.find('.ll-tx-chk:checked').map((_, el) => ({
            type: String($(el).data('type') || 'group'),
            id: String($(el).val() || ''),
        })).get();
        const fromUser = String($srcSel.val() || '');
        const toUser = String($dstSel.val() || '');
        const newRealmId = String($targetRealm.val() || '');
        const copyCharacterCard = $modal.find('#ll_tx_copy_cards').is(':checked');
        const removeFromSourceDisk = $modal.find('#ll_tx_remove_disk').is(':checked');

        if (items.length === 0) {
            toastr.warning('Select at least one chat or group to transfer.');
            return;
        }
        if (!toUser) {
            toastr.warning('Select a Target ST User.');
            return;
        }
        if (fromUser && fromUser === toUser && !newRealmId) {
            toastr.warning('Source and Target ST User are the same.');
            return;
        }

        try {
            $status.text(`Transferring ${items.length} item(s) to ${toUser}...`);
            const res = await fetch(`${API_BASE}/admin/transfer-chats`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ items, fromUser, toUser, newRealmId: newRealmId || undefined, copyCharacterCard, removeFromSourceDisk }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            const msg = `Transferred ${data.transferredCount} item(s) (${data.totalSessions} sessions, ${data.totalMessages} msgs, ${data.cardsCopied || 0} PNGs copied) to ${toUser}.`;
            $status.text(msg);
            toastr.success(msg);
            await Promise.all([loadChats(), loadAudit()]);
        } catch (err) {
            $status.text(`Transfer failed: ${err.message}`);
            toastr.error(`Transfer failed: ${err.message}`);
        }
    });

    bootstrap().catch(err => $status.text(`Load failed: ${err.message}`));

    await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        okButton: 'Close',
    });
}

async function openSpriteEngineModal(options = {}) {
    const context = SillyTavern.getContext();
    const initialEntityId = options?.entityId ? Number(options.entityId) : null;

    const buildCardsHtml = (emotionsList = SPRITE_EMOTION_META, emotionPrompts = {}) => emotionsList.map(em => {
        const activeCue = emotionPrompts?.[em.key] || em.instruction || em.desc || em.label;
        return `
        <div class="lodge-lore-sprite-card" data-emotion="${escapeHtml(em.key)}" data-custom="${em.isCustom ? '1' : '0'}">
            <div class="lodge-lore-sprite-card-head">
                <b>${escapeHtml(em.label)}</b>
                <div class="lodge-lore-sprite-card-actions">
                    <span class="lodge-lore-sprite-consistency" data-status="none" style="display:none;"></span>
                    <span class="lodge-lore-sprite-badge" data-state="pending">Pending</span>
                    <button type="button" class="menu_button lodge-lore-sprite-regen-one" data-emotion="${escapeHtml(em.key)}" title="Re-Roll ${escapeHtml(em.label)}">↻</button>
                    <button type="button" class="menu_button lodge-lore-sprite-del-file" data-emotion="${escapeHtml(em.key)}" title="Delete ${escapeHtml(em.label)}.png from set" style="display:none;">🗑️</button>
                    ${em.isCustom ? `<button type="button" class="menu_button lodge-lore-sprite-del-emotion" data-emotion="${escapeHtml(em.key)}" title="Remove emotion slot ${escapeHtml(em.label)}">×</button>` : ''}
                </div>
            </div>
            <div class="lodge-lore-sprite-thumb" title="${escapeHtml(activeCue)}">
                <span>${escapeHtml(activeCue)}</span>
            </div>
            <div class="lodge-lore-sprite-card-footer">
                <textarea rows="2" class="text_pole lodge-lore-sprite-cue-input lodge-sprite-card-prompt" data-emotion="${escapeHtml(em.key)}" title="Per-card Prompt Override (auto-saved to manifest.json)" placeholder="Expression cue...">${escapeHtml(activeCue)}</textarea>
                ${em.key === 'neutral' ? `<span id="lodge_lore_sprite_neutral_seed" class="lodge-lore-sprite-seed-badge" style="display:none;"></span>` : ''}
            </div>
        </div>
    `;
    }).join('');

    const $modal = $(`
        <div id="lodge-lore-sprite-modal" class="lodge-lore-modal lodge-lore-sprite-modal">
            <div class="lodge-lore-modal-toolbar lodge-lore-sprite-top-bar">
                <label style="display:flex;align-items:center;gap:6px;flex:0 1 200px;">
                    <span>Realm:</span>
                    <select id="lodge_lore_sprite_realm" class="text_pole" style="flex:1;"></select>
                </label>
                <label style="display:flex;align-items:center;gap:6px;flex:1 1 200px;">
                    <span>Character:</span>
                    <select id="lodge_lore_sprite_char" class="text_pole" style="flex:1;"></select>
                </label>
                <label style="display:flex;align-items:center;gap:6px;flex:1 1 220px;">
                    <span>Sprite Set:</span>
                    <select id="lodge_lore_sprite_set" class="text_pole" style="flex:1;"></select>
                </label>
                <div class="lodge-lore-sprite-set-actions">
                    <button id="lodge_lore_sprite_set_new" class="menu_button lodge-lore-mini-btn" type="button" title="Create new sprite set">New Set +</button>
                    <button id="lodge_lore_sprite_set_rename" class="menu_button lodge-lore-mini-btn" type="button" title="Rename current sprite set">Rename</button>
                    <button id="lodge_lore_sprite_set_dup" class="menu_button lodge-lore-mini-btn" type="button" title="Duplicate current sprite set">Duplicate</button>
                    <button id="lodge_lore_sprite_set_del" class="menu_button lodge-lore-mini-btn" type="button" title="Delete current sprite set">Delete</button>
                    <button id="lodge_lore_sprite_set_activate" class="menu_button lodge-lore-mini-btn lodge-lore-btn-gold" type="button" title="Copy this set to SillyTavern active character sprites">Activate Set</button>
                    <button id="lodge_lore_sprite_copy_stscript" class="menu_button lodge-lore-mini-btn" type="button" title="Copy STscript command to switch costume/sprite">📋 Copy STscript</button>
                    <button id="lodge_lore_sprite_export_zip" class="menu_button lodge-lore-mini-btn" type="button" title="Export active sprite set as .zip archive">📦 Export Set (.zip)</button>
                </div>
                <button id="lodge_lore_sprite_refresh" class="menu_button lodge-lore-mini-btn" type="button" title="Refresh status">
                    <i class="fa-solid fa-rotate"></i>
                </button>
            </div>

            <div id="lodge_lore_sprite_inline_bar" class="lodge-lore-sprite-inline-bar" style="display:none;">
                <span id="lodge_lore_sprite_inline_label" class="lodge-lore-sprite-inline-label"></span>
                <input id="lodge_lore_sprite_inline_input" class="text_pole lodge-lore-sprite-inline-input" type="text" />
                <input id="lodge_lore_sprite_inline_input2" class="text_pole lodge-lore-sprite-inline-input" type="text" style="display:none;" />
                <label id="lodge_lore_sprite_inline_clone_wrap" class="lodge-lore-sprite-chk" style="display:none;white-space:nowrap;">
                    <input id="lodge_lore_sprite_inline_clone" type="checkbox" />
                    <span>Clone current sprites into new set</span>
                </label>
                <button id="lodge_lore_sprite_inline_ok" class="menu_button lodge-lore-mini-btn lodge-lore-btn-gold" type="button">Save</button>
                <button id="lodge_lore_sprite_inline_cancel" class="menu_button lodge-lore-mini-btn" type="button">Cancel</button>
            </div>

            <div class="lodge-lore-sprite-context">
                <div class="lodge-lore-sprite-ctx-box">
                    <div class="lodge-lore-sprite-ctx-head">
                        <b>Physical Profile</b>
                        <button id="lodge_lore_sprite_profile_reset" class="menu_button lodge-lore-mini-btn" type="button" title="Restore extracted Physical Profile">Reset</button>
                    </div>
                    <div class="lodge-lore-sprite-profile-row">
                        <img id="lodge_lore_sprite_avatar_img" class="lodge-lore-sprite-avatar-thumb" alt="Card Avatar" style="display:none;" />
                        <textarea id="lodge_lore_sprite_profile" class="text_pole lodge-lore-sprite-profile-input" rows="4" placeholder="Loading..."></textarea>
                    </div>
                </div>
                <div class="lodge-lore-sprite-ctx-box">
                    <div class="lodge-lore-sprite-ctx-head">
                        <b>Active Attire &amp; Styling</b>
                        <button id="lodge_lore_sprite_save_wardrobe" class="menu_button lodge-lore-mini-btn" type="button" title="Save edited attire back to selected Wardrobe preset" style="display:none;">💾 Update Wardrobe Preset</button>
                    </div>
                    <select id="lodge_lore_sprite_attire_select" class="text_pole" style="font-size:0.9em;margin-bottom:4px;"></select>
                    <textarea id="lodge_lore_sprite_attire_text" class="text_pole lodge-lore-sprite-attire-input" rows="3" placeholder="Attire description for this sprite set..."></textarea>
                </div>
                <div class="lodge-lore-sprite-ctx-box">
                    <b>Target Path &amp; Set Status</b>
                    <div id="lodge_lore_sprite_path" class="lodge-lore-sprite-ctx-val">Loading...</div>
                </div>
            </div>

            <div class="lodge-lore-sprite-config">
                <label>
                    <span>Style Preset</span>
                    <input id="lodge_lore_sprite_style" class="text_pole" type="text" value="${escapeHtml(nexcoreRuntimeConfig?.spriteStyleDefault || 'Photorealistic (Candid Cinematic Portrait, natural daylight)')}" />
                </label>
                <div class="lodge-lore-sprite-field">
                    <div class="lodge-lore-sprite-ctx-head">
                        <span>Framing &amp; Camera Preset</span>
                        <div class="lodge-lore-sprite-set-actions">
                            <button id="lodge_lore_sprite_framing_save_new" class="menu_button lodge-lore-mini-btn" type="button" title="Save current Framing Prompt Override as a new custom preset">💾 Save As Preset</button>
                            <button id="lodge_lore_sprite_framing_update" class="menu_button lodge-lore-mini-btn" type="button" title="Update selected custom framing preset" style="display:none;">Update Preset</button>
                            <button id="lodge_lore_sprite_framing_delete" class="menu_button lodge-lore-mini-btn" type="button" title="Delete selected custom framing preset" style="display:none;">🗑️</button>
                        </div>
                    </div>
                    <select id="lodge_lore_sprite_framing_preset" class="text_pole"></select>
                </div>
                <div class="lodge-lore-sprite-field">
                    <div class="lodge-lore-sprite-ctx-head">
                        <span>Framing Prompt Override</span>
                        <button id="lodge_lore_sprite_framing_expand" class="menu_button lodge-lore-mini-btn" type="button" title="Expand or collapse Framing Prompt Override">⤢ Expand</button>
                    </div>
                    <textarea id="lodge_lore_sprite_framing" class="text_pole lodge-lore-sprite-framing-input" rows="2">Framed from waist/hips to top of head, conversational upper-body pose, NO furniture, 3:4 aspect ratio, natural posture, hands relaxed.</textarea>
                </div>
                <div class="lodge-lore-sprite-field">
                    <div class="lodge-lore-sprite-ctx-head">
                        <span>Active Sprite Endpoint</span>
                        <div style="display:flex;align-items:center;gap:6px;">
                            <small id="lodge_lore_sprite_key_badge" style="font-size:0.85em;opacity:0.9;"></small>
                            <button id="lodge_lore_sprite_endpoints_btn" class="menu_button lodge-lore-mini-btn" type="button" title="Configure Sprite Endpoints (Vertex AI, AI Studio, PixelLab, Custom REST)">⚙️ Manage</button>
                        </div>
                    </div>
                    <select id="lodge_lore_sprite_model" class="text_pole"></select>
                    <div id="lodge_lore_sprite_ep_note" style="display:none;margin-top:4px;font-size:0.8em;color:#f3c677;line-height:1.3;">
                        Chat LLMs (e.g., DeepSeek) don&apos;t generate images — configure a sprite endpoint below or click Upload Custom Anchor.
                    </div>
                </div>
                <div id="lodge_lore_sprite_endpoints_drawer" class="lodge-lore-endpoints-drawer" style="display:none;grid-column:1 / -1;">
                    <div class="lodge-lore-endpoints-head">
                        <b>Sprite Endpoint Profiles (Secrets stored server-side only)</b>
                        <div style="display:flex;gap:6px;">
                            <button id="lodge_lore_ep_new_btn" class="menu_button lodge-lore-mini-btn" type="button">+ New Profile</button>
                            <button id="lodge_lore_ep_close_btn" class="menu_button lodge-lore-mini-btn" type="button">✕ Close</button>
                        </div>
                    </div>
                    <div id="lodge_lore_ep_list" class="lodge-lore-ep-list"></div>
                    <div id="lodge_lore_ep_form" class="lodge-lore-ep-form" style="display:none;">
                        <input id="lodge_lore_ep_id" type="hidden" />
                        <div class="lodge-lore-ep-grid">
                            <label>
                                <span>Profile Name</span>
                                <input id="lodge_lore_ep_name" class="text_pole" type="text" placeholder="e.g. GCP Vertex AI (Gemini 2.5)" />
                            </label>
                            <label>
                                <span>Provider Type</span>
                                <select id="lodge_lore_ep_provider" class="text_pole">
                                    <option value="vertex_gemini">GCP Vertex AI (Gemini)</option>
                                    <option value="vertex_imagen">GCP Vertex AI (Imagen)</option>
                                    <option value="aistudio_gemini">Google AI Studio</option>
                                    <option value="pixellab">PixelLab v2 API</option>
                                    <option value="custom_rest">Custom REST / OpenAI-Compatible</option>
                                </select>
                            </label>
                            <label data-ep-field="model">
                                <span>Model ID</span>
                                <input id="lodge_lore_ep_model" class="text_pole" type="text" placeholder="gemini-2.5-flash-image" />
                            </label>
                            <label data-ep-field="project">
                                <span>GCP Project ID</span>
                                <input id="lodge_lore_ep_project" class="text_pole" type="text" placeholder="your-gcp-project-id" />
                            </label>
                            <label data-ep-field="location">
                                <span>GCP Location / Region</span>
                                <input id="lodge_lore_ep_location" class="text_pole" type="text" placeholder="australia-southeast1" />
                            </label>
                            <label data-ep-field="baseUrl">
                                <span>Endpoint URL</span>
                                <select id="lodge_lore_ep_url_preset" class="text_pole" style="margin-bottom:4px;">
                                    <option value="https://openrouter.ai/api/v1/images">OpenRouter (Images) — /api/v1/images</option>
                                    <option value="https://openrouter.ai/api/v1/chat/completions">OpenRouter (Chat Completions) — /api/v1/chat/completions</option>
                                    <option value="https://api.openai.com/v1/images/generations">OpenAI (Images) — /v1/images/generations</option>
                                    <option value="__custom__">Custom URL...</option>
                                </select>
                                <input id="lodge_lore_ep_url" class="text_pole" type="text" placeholder="https://openrouter.ai/api/v1/chat/completions" />
                            </label>
                            <label data-ep-field="authType">
                                <span>Auth Mode</span>
                                <select id="lodge_lore_ep_authtype" class="text_pole">
                                    <option value="bearer">Bearer Token</option>
                                    <option value="header">Custom Header</option>
                                    <option value="none">None</option>
                                </select>
                            </label>
                            <label data-ep-field="authHeaderName">
                                <span>Auth Header Name</span>
                                <input id="lodge_lore_ep_header_name" class="text_pole" type="text" placeholder="x-api-key" />
                            </label>
                            <label data-ep-field="apiKey">
                                <span>API Key / Token (saved server-side, masked after save)</span>
                                <select id="lodge_lore_ep_reuse_key" class="text_pole" style="margin-bottom:4px;">
                                    <option value="">— Enter key manually / keep existing —</option>
                                </select>
                                <input id="lodge_lore_ep_apikey" class="text_pole" type="password" autocomplete="off" placeholder="Leave blank to keep existing / use secrets.json" />
                            </label>
                            <label data-ep-field="responsePath">
                                <span>Response Base64 JSON Path</span>
                                <input id="lodge_lore_ep_resp_path" class="text_pole" type="text" placeholder="data[0].b64_json" />
                            </label>
                        </div>
                        <label data-ep-field="payloadTemplate" style="display:block;margin-top:6px;">
                            <span>Custom JSON Payload Template (placeholders: {{prompt}}, {{anchor_base64}}, {{aspect_ratio}}, {{model}}, {{seed}})</span>
                            <select id="lodge_lore_ep_payload_preset" class="text_pole" style="margin-bottom:4px;">
                                <option value='{"model":"{{model}}","prompt":"{{prompt}}","input_references":[{"type":"image_url","image_url":{"url":"data:image/png;base64,{{anchor_base64}}"}}],"aspect_ratio":"{{aspect_ratio}}","seed":{{seed}},"response_format":"b64_json"}'>Default (Full Reference — OpenRouter Images)</option>
                                <option value='{"model":"{{model}}","prompt":"{{prompt}}","aspect_ratio":"{{aspect_ratio}}","seed":{{seed}},"response_format":"b64_json"}'>Text-to-Image Minimal</option>
                                <option value='{"model":"{{model}}","prompt":"{{prompt}}","response_format":"b64_json"}'>OpenAI Images Standard</option>
                                <option value="__custom__">Custom...</option>
                            </select>
                            <textarea id="lodge_lore_ep_payload" class="text_pole" rows="2" placeholder='{"model":"{{model}}","prompt":"{{prompt}}","input_references":[{"type":"image_url","image_url":{"url":"data:image/png;base64,{{anchor_base64}}"}}],"aspect_ratio":"{{aspect_ratio}}","seed":{{seed}},"response_format":"b64_json"}'></textarea>
                        </label>
                        <div style="display:flex;align-items:center;gap:8px;margin-top:8px;flex-wrap:wrap;">
                            <button id="lodge_lore_ep_save_btn" class="menu_button lodge-lore-btn-gold" type="button">💾 Save &amp; Activate</button>
                            <button id="lodge_lore_ep_test_btn" class="menu_button" type="button">🔌 Test Connection</button>
                            <button id="lodge_lore_ep_cancel_btn" class="menu_button" type="button">Cancel</button>
                            <span id="lodge_lore_ep_test_status" style="font-size:0.85em;opacity:0.9;"></span>
                        </div>
                    </div>
                </div>
                <div style="grid-column:1 / -1;display:flex;flex-wrap:wrap;gap:12px;align-items:center;padding-top:4px;">
                    <label class="lodge-lore-sprite-chk">
                        <input id="lodge_lore_sprite_transparent" type="checkbox" checked />
                        <span>Auto-Mask Transparency</span>
                    </label>
                    <label class="lodge-lore-sprite-chk" title="Erode white/gray edge halos around hair & clothing">
                        <span>Edge Cleanup:</span>
                        <input id="lodge_lore_sprite_feather" type="range" min="0" max="3" step="1" value="1" style="width:72px;" />
                        <span id="lodge_lore_sprite_feather_val">1px</span>
                    </label>
                    <label class="lodge-lore-sprite-chk">
                        <span>Aspect:</span>
                        <select id="lodge_lore_sprite_aspect" class="text_pole" style="width:auto;padding:2px 6px;">
                            <option value="3:4" selected>3:4 (Standard VN)</option>
                            <option value="2:3">2:3 (Tall Portrait)</option>
                            <option value="9:16">9:16 (Full Stage)</option>
                        </select>
                    </label>
                    <label class="lodge-lore-sprite-chk">
                        <span>Batch Delay:</span>
                        <select id="lodge_lore_sprite_delay" class="text_pole" style="width:auto;padding:2px 6px;">
                            <option value="1500" selected>1.5s</option>
                            <option value="2000">2s</option>
                            <option value="3000">3s</option>
                            <option value="5000">5s</option>
                        </select>
                    </label>
                    <label class="lodge-lore-sprite-chk">
                        <span>Seed:</span>
                        <input id="lodge_lore_sprite_seed" class="text_pole" type="number" placeholder="Auto" style="width:96px;padding:2px 6px;" />
                        <button id="lodge_lore_sprite_seed_lock" class="menu_button lodge-lore-mini-btn" type="button" title="Toggle Seed Lock across batch runs">🎲 Randomize</button>
                    </label>
                </div>
                <div style="grid-column:1 / -1;display:flex;flex-wrap:wrap;gap:12px;align-items:center;">
                    <label class="lodge-lore-sprite-chk">
                        <input id="lodge_lore_sprite_avatar_ref" type="checkbox" checked />
                        <span>Use Character Card Avatar as Visual Reference</span>
                    </label>
                    <button id="lodge_lore_sprite_upload_anchor_btn" class="menu_button lodge-lore-mini-btn" type="button" title="Upload a custom anchor reference image for this set">📁 Upload Custom Anchor</button>
                    <input id="lodge_lore_sprite_upload_anchor_file" type="file" accept="image/png,image/jpeg,image/webp" style="display:none;" />
                    <img id="lodge_lore_sprite_custom_anchor_thumb" class="lodge-lore-sprite-avatar-thumb" alt="Custom Anchor" style="display:none;width:34px;height:44px;" title="Active Custom Anchor (_anchor_ref.png)" />
                    <label class="lodge-lore-sprite-chk" title="Also set uploaded anchor directly as Neutral sprite">
                        <input id="lodge_lore_sprite_anchor_as_neutral" type="checkbox" checked />
                        <span>Set upload as Neutral</span>
                    </label>
                </div>
            </div>

            <div class="lodge-lore-modal-toolbar" style="flex-wrap:wrap;gap:6px;">
                <button id="lodge_lore_sprite_resume" class="menu_button" type="button">
                    ▶ Resume / Generate Missing
                </button>
                <button id="lodge_lore_sprite_regen_all" class="menu_button" type="button">
                    ↻ Regenerate All (Overwrite)
                </button>
                <button id="lodge_lore_sprite_regen_failed" class="menu_button" type="button" style="display:none;">
                    ⚠️ Regenerate Failed Only
                </button>
                <button id="lodge_lore_sprite_gen_neutral" class="menu_button" type="button">
                    <i class="fa-solid fa-user"></i> Generate Anchor Only (Neutral)
                </button>
                <span id="lodge_lore_sprite_framing_drift_notice" class="lodge-lore-framing-drift-notice" style="display:none;"></span>
                <div style="margin-left:auto;display:flex;flex-wrap:wrap;gap:6px;">
                    <button id="lodge_lore_sprite_default_slots" class="menu_button lodge-lore-mini-btn lodge-lore-btn-gold" type="button" title="Configure your custom default starter emotion slots">⚙️ Default Slots (<span id="lodge_lore_sprite_default_slots_count">8</span>)</button>
                    <button id="lodge_lore_sprite_load_28" class="menu_button lodge-lore-mini-btn" type="button" title="Load your configured default starter emotion slots">Load Starter Emotion Slots</button>
                    <button id="lodge_lore_sprite_add_missing_28" class="menu_button lodge-lore-mini-btn" type="button" title="Selectively add missing standard or custom emotions">+ Add Missing Standard Emotions</button>
                    <button id="lodge_lore_sprite_import_st_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" title="Scan SillyTavern character folder for existing PNG/WEBP sprites">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg> Import from ST Folder
                    </button>
                    <button id="lodge_lore_sprite_add_emotion" class="menu_button lodge-lore-mini-btn" type="button">+ Add Custom Emotion</button>
                    <button id="lodge_lore_sprite_checkerboard" class="menu_button lodge-lore-mini-btn" type="button" title="Toggle transparency checkerboard preview">🏁 Checkerboard Preview</button>
                    <button id="lodge_lore_sprite_stage_preview" class="menu_button lodge-lore-mini-btn" type="button" title="Preview how Neutral sprite sits in SillyTavern stage">👁️ ST Stage Preview</button>
                </div>
            </div>

            <div id="lodge_lore_sprite_stage_preview_box" class="lodge-lore-sprite-stage-preview-box" style="display:none;">
                <div class="lodge-lore-sprite-stage-mock">
                    <div class="lodge-lore-sprite-stage-char">
                        <img id="lodge_lore_sprite_stage_preview_img" alt="Stage Preview" />
                    </div>
                    <div class="lodge-lore-sprite-stage-chat-mock">
                        <b>SillyTavern Chat Stage Preview</b>
                        <small>Verifies bottom-anchored scale, crop boundary, and facial readability against dark chat UI before running a 28-emotion batch.</small>
                    </div>
                </div>
            </div>

            <details class="lodge-lore-sprite-prompt-inspector">
                <summary>
                    <span>Inspect Full Prompt (Anchor / Neutral)</span>
                    <button id="lodge_lore_sprite_prompt_reset" class="menu_button lodge-lore-mini-btn" type="button" title="Re-sync prompt from Physical Profile, Style, Framing, and Attire">Reset Prompt</button>
                </summary>
                <textarea id="lodge_lore_sprite_prompt_preview" class="text_pole lodge-lore-sprite-prompt-preview" rows="6" placeholder="Select a character to preview or customize the image prompt."></textarea>
            </details>

            <div class="lodge-lore-sprite-progress-wrap">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                    <div id="lodge_lore_sprite_status" class="lodge-lore-modal-status">Select a character to inspect or generate sprites.</div>
                    <small id="lodge_lore_sprite_batch_stats" style="font-size:0.82em;opacity:0.85;">Completed 0 / 0 | Failed: 0 | API Calls: 0</small>
                </div>
                <div class="lodge-lore-sprite-progress-bar">
                    <div id="lodge_lore_sprite_progress_fill" class="lodge-lore-sprite-progress-fill"></div>
                </div>
            </div>

            <div id="lodge_lore_sprite_grid" class="lodge-lore-sprite-grid">
                ${buildCardsHtml(SPRITE_EMOTION_META)}
            </div>
        </div>
    `);

    const $spriteRealmSelect = $modal.find('#lodge_lore_sprite_realm');
    const $charSelect = $modal.find('#lodge_lore_sprite_char');
    const $setSelect = $modal.find('#lodge_lore_sprite_set');
    const $setNewBtn = $modal.find('#lodge_lore_sprite_set_new');
    const $setRenameBtn = $modal.find('#lodge_lore_sprite_set_rename');
    const $setDupBtn = $modal.find('#lodge_lore_sprite_set_dup');
    const $setDelBtn = $modal.find('#lodge_lore_sprite_set_del');
    const $setActivateBtn = $modal.find('#lodge_lore_sprite_set_activate');
    const $copyStscriptBtn = $modal.find('#lodge_lore_sprite_copy_stscript');
    const $exportZipBtn = $modal.find('#lodge_lore_sprite_export_zip');
    const $inlineBar = $modal.find('#lodge_lore_sprite_inline_bar');
    const $inlineLabel = $modal.find('#lodge_lore_sprite_inline_label');
    const $inlineInput = $modal.find('#lodge_lore_sprite_inline_input');
    const $inlineInput2 = $modal.find('#lodge_lore_sprite_inline_input2');
    const $inlineCloneWrap = $modal.find('#lodge_lore_sprite_inline_clone_wrap');
    const $inlineClone = $modal.find('#lodge_lore_sprite_inline_clone');
    const $inlineOk = $modal.find('#lodge_lore_sprite_inline_ok');
    const $inlineCancel = $modal.find('#lodge_lore_sprite_inline_cancel');
    const $refreshBtn = $modal.find('#lodge_lore_sprite_refresh');
    const $profile = $modal.find('#lodge_lore_sprite_profile');
    const $profileReset = $modal.find('#lodge_lore_sprite_profile_reset');
    const $avatarImg = $modal.find('#lodge_lore_sprite_avatar_img');
    const $attireSelect = $modal.find('#lodge_lore_sprite_attire_select');
    const $attireText = $modal.find('#lodge_lore_sprite_attire_text');
    const $saveWardrobeBtn = $modal.find('#lodge_lore_sprite_save_wardrobe');
    const $targetPath = $modal.find('#lodge_lore_sprite_path');
    const $promptPreview = $modal.find('#lodge_lore_sprite_prompt_preview');
    const $promptReset = $modal.find('#lodge_lore_sprite_prompt_reset');
    const $style = $modal.find('#lodge_lore_sprite_style');
    const $framingPreset = $modal.find('#lodge_lore_sprite_framing_preset');
    const $framingSaveNewBtn = $modal.find('#lodge_lore_sprite_framing_save_new');
    const $framingUpdateBtn = $modal.find('#lodge_lore_sprite_framing_update');
    const $framingDeleteBtn = $modal.find('#lodge_lore_sprite_framing_delete');
    const $framingExpandBtn = $modal.find('#lodge_lore_sprite_framing_expand');
    const $framing = $modal.find('#lodge_lore_sprite_framing');
    const $modelSelect = $modal.find('#lodge_lore_sprite_model');
    const $keyBadge = $modal.find('#lodge_lore_sprite_key_badge');
    const $epNote = $modal.find('#lodge_lore_sprite_ep_note');
    const $epManageBtn = $modal.find('#lodge_lore_sprite_endpoints_btn');
    const $epDrawer = $modal.find('#lodge_lore_sprite_endpoints_drawer');
    const $epList = $modal.find('#lodge_lore_ep_list');
    const $epForm = $modal.find('#lodge_lore_ep_form');
    const $epTestStatus = $modal.find('#lodge_lore_ep_test_status');
    let spriteEndpointsList = [];
    let activeSpriteEndpointId = '';
    const $transparent = $modal.find('#lodge_lore_sprite_transparent');
    const $feather = $modal.find('#lodge_lore_sprite_feather');
    const $featherVal = $modal.find('#lodge_lore_sprite_feather_val');
    const $aspect = $modal.find('#lodge_lore_sprite_aspect');
    const $batchDelay = $modal.find('#lodge_lore_sprite_delay');
    const $seedInput = $modal.find('#lodge_lore_sprite_seed');
    const $seedLockBtn = $modal.find('#lodge_lore_sprite_seed_lock');
    const $avatarRef = $modal.find('#lodge_lore_sprite_avatar_ref');
    const $uploadAnchorBtn = $modal.find('#lodge_lore_sprite_upload_anchor_btn');
    const $uploadAnchorFile = $modal.find('#lodge_lore_sprite_upload_anchor_file');
    const $customAnchorThumb = $modal.find('#lodge_lore_sprite_custom_anchor_thumb');
    const $anchorAsNeutral = $modal.find('#lodge_lore_sprite_anchor_as_neutral');
    const $resumeBtn = $modal.find('#lodge_lore_sprite_resume');
    const $regenAllBtn = $modal.find('#lodge_lore_sprite_regen_all');
    const $regenFailedBtn = $modal.find('#lodge_lore_sprite_regen_failed');
    const $genNeutralBtn = $modal.find('#lodge_lore_sprite_gen_neutral');
    const $framingDriftNotice = $modal.find('#lodge_lore_sprite_framing_drift_notice');
    const $defaultSlotsBtn = $modal.find('#lodge_lore_sprite_default_slots');
    const $defaultSlotsCount = $modal.find('#lodge_lore_sprite_default_slots_count');
    const $load28Btn = $modal.find('#lodge_lore_sprite_load_28');
    const $addMissing28Btn = $modal.find('#lodge_lore_sprite_add_missing_28');
    const $addEmotionBtn = $modal.find('#lodge_lore_sprite_add_emotion');
    const $checkerboardBtn = $modal.find('#lodge_lore_sprite_checkerboard');
    const $stagePreviewBtn = $modal.find('#lodge_lore_sprite_stage_preview');
    const $stagePreviewBox = $modal.find('#lodge_lore_sprite_stage_preview_box');
    const $stagePreviewImg = $modal.find('#lodge_lore_sprite_stage_preview_img');
    const $status = $modal.find('#lodge_lore_sprite_status');
    const $batchStats = $modal.find('#lodge_lore_sprite_batch_stats');
    const $progressFill = $modal.find('#lodge_lore_sprite_progress_fill');
    const $grid = $modal.find('#lodge_lore_sprite_grid');

    let currentStatus = null;
    let currentEmotions = [...SPRITE_EMOTION_META];
    let currentSetSlug = '';
    let isRunning = false;
    let seedLocked = false;
    let failedEmotions = [];
    let apiCallCounter = 0;
    let defaultPhysicalProfile = '';
    let promptManuallyEdited = false;

    const updateStagePreviewImg = () => {
        const neutralUrl = currentStatus?.sprites?.neutral?.url || '';
        if (neutralUrl) {
            $stagePreviewImg.attr('src', neutralUrl);
        } else {
            $stagePreviewImg.removeAttr('src');
        }
    };

    const updateSeedLockUi = (locked, seedVal = null) => {
        seedLocked = Boolean(locked);
        $seedLockBtn.text(seedLocked ? '🔒 Locked' : '🎲 Randomize');
        $seedLockBtn.toggleClass('lodge-lore-btn-gold', seedLocked);
        if (seedVal !== null && seedVal !== undefined && Number(seedVal) > 0) {
            $seedInput.val(String(seedVal));
            $modal.find('#lodge_lore_sprite_neutral_seed').text(`Seed: ${seedVal}`).show();
        }
    };

    const getSelectedWardrobeId = () => {
        const val = String($attireSelect.val() || '');
        return /^\d+$/.test(val) ? Number(val) : null;
    };

    const setCardState = (emotion, state, url = null, consistency = null) => {
        const $card = $grid.find(`.lodge-lore-sprite-card[data-emotion="${emotion}"]`);
        const $badge = $card.find('.lodge-lore-sprite-badge');
        const $cons = $card.find('.lodge-lore-sprite-consistency');
        const $delFile = $card.find('.lodge-lore-sprite-del-file');
        const $thumb = $card.find('.lodge-lore-sprite-thumb');
        const meta = currentEmotions.find(m => m.key === emotion);

        $badge.attr('data-state', state);
        if (state === 'completed') {
            $badge.text('Completed');
            $delFile.show();
            if (url) {
                $thumb.html(`<img src="${escapeHtml(url)}" alt="${escapeHtml(emotion)}" />`);
            }
            if (consistency && consistency.status && consistency.status !== 'unknown') {
                $cons.attr('data-status', consistency.status).show();
                if (consistency.status === 'anchor') {
                    $cons.text('Anchor').attr('title', 'Visual Anchor Reference');
                } else if (consistency.status === 'consistent') {
                    $cons.text('✓ Consistent').attr('title', 'Silhouette & scale match Neutral anchor');
                } else if (consistency.status === 'drift') {
                    const reasonText = (consistency.reasons || []).join(', ') || 'layout drift';
                    $cons.text('⚠️ Drift').attr('title', `Drift Detected: ${reasonText}. Click ↻ to Re-Roll.`);
                }
            } else {
                $cons.hide();
            }
        } else if (state === 'generating') {
            $badge.text('Generating...');
            $delFile.hide();
            $cons.hide();
        } else if (state === 'error') {
            $badge.text('Error');
            $delFile.hide();
            $cons.hide();
        } else {
            $badge.text('Pending');
            $delFile.hide();
            $cons.hide();
            $thumb.html(`<span>${escapeHtml(meta?.desc || meta?.instruction || emotion)}</span>`);
        }
    };

    const sanitizeClientPromptForFraming = (text, presetKey) => {
        let out = String(text || '').trim();
        if (!out) return '';
        const key = String(presetKey || 'waist_up').toLowerCase();
        if (key !== 'seated_lounge') {
            out = out
                .replace(/\b(seated|sitting|perched)\s+(on|at|upon)\s+(a|an|the)?\s*[^.,;)]+/gi, '')
                .replace(/\b(barstool|bar stool|stool|armchair|recliner|sofa|couch|chair|bench)\b/gi, '')
                .replace(/\b(seated|sitting)\b/gi, '');
        } else {
            out = out.replace(/\bstanding\s+(upright|tall|on)\b/gi, '');
        }
        if (key !== 'closeup') {
            out = out.replace(/\bclose[- ]?up\b/gi, '');
        }
        return out.replace(/\s{2,}/g, ' ').replace(/\s+([.,;])/g, '$1').trim();
    };

    const updateFramingPresetActionButtons = () => {
        const key = String($framingPreset.val() || '');
        const preset = (currentStatus?.framingPresets || []).find(p => p.key === key);
        const isCustom = Boolean(preset && !preset.isBuiltin);
        $framingUpdateBtn.toggle(isCustom);
        $framingDeleteBtn.toggle(isCustom);
    };

    const renderFramingPresetsDropdown = (presets, selectedKey = '') => {
        $framingPreset.empty();
        for (const p of (presets || [])) {
            const tag = p.isBuiltin ? '' : ' ★';
            $framingPreset.append(`<option value="${escapeHtml(p.key)}">${escapeHtml(p.label)}${tag}</option>`);
        }
        if (selectedKey && (presets || []).some(p => p.key === selectedKey)) {
            $framingPreset.val(selectedKey);
        }
        updateFramingPresetActionButtons();
    };

    const renderPromptPreview = (force = false) => {
        if (!currentStatus?.entity) return;
        if (promptManuallyEdited && !force) return;
        const presetKey = String($framingPreset.val() || 'waist_up');
        const resolvedWardrobe = sanitizeClientPromptForFraming($attireText.val(), presetKey);
        const appearanceSnippet = sanitizeClientPromptForFraming(
            String($profile.val() || defaultPhysicalProfile || '').replace(/\s+/g, ' ').trim(),
            presetKey,
        );
        const styleText = $style.val().trim() || nexcoreRuntimeConfig?.spriteStyleDefault || 'Photorealistic (Candid Cinematic Portrait, natural daylight)';
        const framingText = $framing.val().trim() || 'Waist-up medium portrait, 3:4 aspect ratio';
        const presetMeta = (currentStatus.framingPresets || []).find(p => p.key === presetKey);
        const propRule = presetMeta?.allowProps || 'NO chair, NO barstool, NO furniture, NO drinks, NO handheld props.';
        const hasRefImg = ($avatarRef.is(':checked') && Boolean(currentStatus?.avatarExists)) || Boolean(currentStatus?.setConfig?.hasCustomAnchor);
        const charName = currentStatus.entity.display_name;
        const promptLines = [
            ...(hasRefImg ? [`IDENTITY & LIKENESS LOCK (IMAGE-OVER-TEXT AUTHORITY): The attached reference image is the SOLE AUTHORITATIVE SOURCE for ${charName}'s face, facial structure, hair color, hair texture/style, eye color, apparent age, skin tone, and build. Strictly match the person in the attached image; IGNORE any conflicting physical appearance details in the text profile below.`] : []),
            `A natural, candid studio character sprite portrait of ${charName}.`,
            hasRefImg
                ? (appearanceSnippet ? `Secondary Context Only (never override anything visible in the attached reference image): ${appearanceSnippet}` : '')
                : (appearanceSnippet ? `Physical Profile: ${appearanceSnippet}` : ''),
            resolvedWardrobe
                ? `Wearing: ${resolvedWardrobe}.`
                : (hasRefImg
                    ? `Attire: Preserve the clothing and visual styling visible in the attached reference image.`
                    : `Attire: Strictly follow the exact clothing and styling described in Physical Profile above.`),
            `Strict Wardrobe Compliance: For female characters, forbid utilitarian, frumpy, or bulky work boots—use sleek, stylish, tailored equestrian or designer footwear if boots are visible.`,
            `Style & Framing: ${styleText}. ${framingText}.`,
            `Prop & Set Rules: ${propRule}`,
        ].filter(Boolean);
        $promptPreview.val(promptLines.join('\n\n'));
    };

    const populateAttireControls = (data) => {
        const outfits = data.wardrobeOptions || [];
        const equippedId = data.equippedOutfitId ? Number(data.equippedOutfitId) : null;
        const setInfo = data.selectedSet || {};
        const preferredWardrobeId = setInfo.wardrobe_id ? Number(setInfo.wardrobe_id) : equippedId;

        $attireSelect.empty();
        for (const o of outfits) {
            const isEq = equippedId && Number(o.outfit_id) === equippedId;
            $attireSelect.append(
                `<option value="${o.outfit_id}">${escapeHtml(o.outfit_name)}${isEq ? ' [Equipped]' : ''}</option>`,
            );
        }
        $attireSelect.append(`<option value="__none__">None / Base Card Default</option>`);
        $attireSelect.append(`<option value="__custom__">+ Custom One-Off Outfit</option>`);

        if (setInfo.attire_text && !setInfo.wardrobe_id) {
            $attireSelect.val('__custom__');
            $attireText.val(setInfo.attire_text);
            $saveWardrobeBtn.hide();
        } else if (preferredWardrobeId && outfits.some(o => Number(o.outfit_id) === preferredWardrobeId)) {
            $attireSelect.val(String(preferredWardrobeId));
            const match = outfits.find(o => Number(o.outfit_id) === preferredWardrobeId);
            $attireText.val(setInfo.attire_text || (match ? `${match.outfit_name}: ${match.outfit_description}` : ''));
            $saveWardrobeBtn.show();
        } else if (outfits.length > 0) {
            $attireSelect.val(String(outfits[0].outfit_id));
            $attireText.val(`${outfits[0].outfit_name}: ${outfits[0].outfit_description}`);
            $saveWardrobeBtn.show();
        } else {
            $attireSelect.val('__none__');
            $attireText.val('');
            $saveWardrobeBtn.hide();
        }
    };

    const PROVIDER_BADGES = {
        vertex_gemini: 'VERTEX',
        vertex_imagen: 'IMAGEN',
        aistudio_gemini: 'AI STUDIO',
        pixellab: 'PIXELLAB',
        custom_rest: 'REST',
    };

    const updateEndpointBadge = () => {
        const curId = $modelSelect.val() || activeSpriteEndpointId;
        const ep = spriteEndpointsList.find(e => e.id === curId);
        if (!ep) {
            $keyBadge.text('Not Configured').css('color', '#ff8e8e');
            $epNote.show();
            return;
        }
        $keyBadge.text(ep.authLabel || (ep.authReady ? 'Ready' : 'Needs API Key'))
            .css('color', ep.authReady ? '#7ae5a2' : '#ff8e8e');
        $epNote.toggle(!ep.authReady);
    };

    const syncEpFormVisibility = () => {
        const pType = $modal.find('#lodge_lore_ep_provider').val();
        $epForm.find('[data-ep-field]').hide();
        if (pType === 'vertex_gemini' || pType === 'vertex_imagen') {
            $epForm.find('[data-ep-field="model"], [data-ep-field="project"], [data-ep-field="location"]').show();
        } else if (pType === 'aistudio_gemini') {
            $epForm.find('[data-ep-field="model"], [data-ep-field="baseUrl"], [data-ep-field="apiKey"]').show();
        } else if (pType === 'pixellab') {
            $epForm.find('[data-ep-field="baseUrl"], [data-ep-field="apiKey"]').show();
        } else if (pType === 'custom_rest') {
            $epForm.find('[data-ep-field="model"], [data-ep-field="baseUrl"], [data-ep-field="authType"], [data-ep-field="authHeaderName"], [data-ep-field="apiKey"], [data-ep-field="responsePath"], [data-ep-field="payloadTemplate"]').show();
        }
    };

    const DEFAULT_FULL_REF_PAYLOAD = '{"model":"{{model}}","prompt":"{{prompt}}","input_references":[{"type":"image_url","image_url":{"url":"data:image/png;base64,{{anchor_base64}}"}}],"aspect_ratio":"{{aspect_ratio}}","seed":{{seed}},"response_format":"b64_json"}';

    const syncEpUrlPresetFromInput = () => {
        const curUrl = $modal.find('#lodge_lore_ep_url').val().trim();
        const $preset = $modal.find('#lodge_lore_ep_url_preset');
        const hasMatch = $preset.find('option').toArray().some(o => o.value !== '__custom__' && o.value === curUrl);
        $preset.val(hasMatch ? curUrl : '__custom__');
    };

    const syncEpPayloadPresetFromInput = () => {
        const curPayload = $modal.find('#lodge_lore_ep_payload').val().trim();
        const $preset = $modal.find('#lodge_lore_ep_payload_preset');
        const hasMatch = $preset.find('option').toArray().some(o => o.value !== '__custom__' && o.value === curPayload);
        $preset.val(hasMatch ? curPayload : '__custom__');
    };

    const populateReuseKeyDropdown = (excludeId = '') => {
        const $reuse = $modal.find('#lodge_lore_ep_reuse_key');
        $reuse.empty().append('<option value="">— Enter key manually / keep existing —</option>');
        for (const item of spriteEndpointsList) {
            if (!item || (excludeId && item.id === excludeId)) continue;
            if (!item.hasSecret && !item.authReady) continue;
            if (item.providerType === 'vertex_gemini' || item.providerType === 'vertex_imagen') continue;
            $reuse.append(`<option value="${escapeHtml(item.id)}">Reuse key from: ${escapeHtml(item.name)}</option>`);
        }
    };

    const openEpForm = (ep = null, { isCopy = false } = {}) => {
        $epForm.show();
        $epTestStatus.text('');
        const targetId = isCopy ? '' : (ep?.id || '');
        populateReuseKeyDropdown(targetId);
        $modal.find('#lodge_lore_ep_id').val(targetId);
        $modal.find('#lodge_lore_ep_name').val(isCopy && ep?.name ? `${ep.name} (Copy)` : (ep?.name || ''));
        $modal.find('#lodge_lore_ep_provider').val(ep?.providerType || 'custom_rest');
        $modal.find('#lodge_lore_ep_model').val(ep?.model || 'gemini-2.5-flash-image');
        $modal.find('#lodge_lore_ep_project').val(ep?.projectId || '');
        $modal.find('#lodge_lore_ep_location').val(ep?.location || 'australia-southeast1');
        $modal.find('#lodge_lore_ep_url').val(ep?.baseUrl || '');
        syncEpUrlPresetFromInput();
        $modal.find('#lodge_lore_ep_authtype').val(ep?.authType || 'bearer');
        $modal.find('#lodge_lore_ep_header_name').val(ep?.extraOptions?.authHeaderName || '');
        if (isCopy && ep?.id && (ep.hasSecret || ep.authReady)) {
            $modal.find('#lodge_lore_ep_reuse_key').val(ep.id);
            $modal.find('#lodge_lore_ep_apikey').val('');
        } else {
            $modal.find('#lodge_lore_ep_reuse_key').val('');
            $modal.find('#lodge_lore_ep_apikey').val(ep?.secretPreview || '');
        }
        $modal.find('#lodge_lore_ep_resp_path').val(ep?.extraOptions?.responsePath || '');
        const initialPayload = ep ? (ep?.extraOptions?.payloadTemplate || '') : DEFAULT_FULL_REF_PAYLOAD;
        $modal.find('#lodge_lore_ep_payload').val(initialPayload);
        syncEpPayloadPresetFromInput();
        syncEpFormVisibility();
    };

    const renderSpriteEndpointsUi = (endpoints, activeId) => {
        spriteEndpointsList = Array.isArray(endpoints) ? endpoints : [];
        activeSpriteEndpointId = activeId || spriteEndpointsList[0]?.id || '';
        const prevVal = $modelSelect.val();
        $modelSelect.empty();
        for (const ep of spriteEndpointsList) {
            const badge = PROVIDER_BADGES[ep.providerType] || ep.providerType.toUpperCase();
            const modelTxt = ep.model ? ` — ${ep.model}` : '';
            $modelSelect.append(`<option value="${escapeHtml(ep.id)}">[${escapeHtml(badge)}] ${escapeHtml(ep.name)}${escapeHtml(modelTxt)}</option>`);
        }
        const targetId = spriteEndpointsList.some(e => e.id === activeSpriteEndpointId)
            ? activeSpriteEndpointId
            : (spriteEndpointsList.some(e => e.id === prevVal) ? prevVal : spriteEndpointsList[0]?.id);
        if (targetId) $modelSelect.val(targetId);
        updateEndpointBadge();

        $epList.html(spriteEndpointsList.map(ep => {
            const badge = PROVIDER_BADGES[ep.providerType] || ep.providerType;
            const isAct = ep.id === targetId;
            return `
                <div class="lodge-lore-ep-row ${isAct ? 'is-active' : ''}" data-ep-id="${escapeHtml(ep.id)}">
                    <span class="lodge-lore-ep-badge">${escapeHtml(badge)}</span>
                    <div class="lodge-lore-ep-info">
                        <b>${escapeHtml(ep.name)}</b>
                        <small>${escapeHtml(ep.model || ep.baseUrl || '')} • <span style="color:${ep.authReady ? '#7ae5a2' : '#ff8e8e'}">${escapeHtml(ep.authLabel || '')}</span></small>
                    </div>
                    <div class="lodge-lore-ep-actions">
                        ${isAct ? '<span class="lodge-lore-ep-active-tag">ACTIVE</span>' : `<button type="button" class="menu_button lodge-lore-mini-btn lodge-ep-use-btn" data-id="${escapeHtml(ep.id)}">Use</button>`}
                        <button type="button" class="menu_button lodge-lore-mini-btn lodge-ep-test-btn" data-id="${escapeHtml(ep.id)}">Test</button>
                        <button type="button" class="menu_button lodge-lore-mini-btn lodge-ep-edit-btn" data-id="${escapeHtml(ep.id)}">Edit</button>
                        <button type="button" class="menu_button lodge-lore-mini-btn lodge-ep-copy-btn" data-id="${escapeHtml(ep.id)}" title="Copy settings to new profile">Copy</button>
                        <button type="button" class="menu_button lodge-lore-mini-btn lodge-ep-del-btn" data-id="${escapeHtml(ep.id)}" ${spriteEndpointsList.length <= 1 ? 'disabled' : ''}>🗑️</button>
                    </div>
                </div>
            `;
        }).join(''));
    };

    $epManageBtn.on('click', () => $epDrawer.slideToggle(140));
    $modal.find('#lodge_lore_ep_close_btn').on('click', () => $epDrawer.slideUp(140));
    $modal.find('#lodge_lore_ep_new_btn').on('click', () => openEpForm(null));
    $modal.find('#lodge_lore_ep_cancel_btn').on('click', () => $epForm.hide());
    $modal.find('#lodge_lore_ep_provider').on('change', () => {
        const pType = $modal.find('#lodge_lore_ep_provider').val();
        if (pType === 'pixellab' && !$modal.find('#lodge_lore_ep_url').val()) {
            $modal.find('#lodge_lore_ep_url').val('https://api.pixellab.ai/v2/generate-image-v2');
        }
        syncEpUrlPresetFromInput();
        syncEpFormVisibility();
    });
    $modal.find('#lodge_lore_ep_url_preset').on('change', function () {
        const val = $(this).val();
        if (val === '__custom__') {
            $modal.find('#lodge_lore_ep_url').trigger('focus');
        } else {
            $modal.find('#lodge_lore_ep_url').val(val);
        }
    });
    $modal.find('#lodge_lore_ep_url').on('input', syncEpUrlPresetFromInput);
    $modal.find('#lodge_lore_ep_payload_preset').on('change', function () {
        const val = $(this).val();
        if (val === '__custom__') {
            $modal.find('#lodge_lore_ep_payload').trigger('focus');
        } else {
            $modal.find('#lodge_lore_ep_payload').val(val);
        }
    });
    $modal.find('#lodge_lore_ep_payload').on('input', syncEpPayloadPresetFromInput);
    $modal.find('#lodge_lore_ep_apikey').on('input', function () {
        const v = String($(this).val() || '').trim();
        if (v && !v.startsWith('\u2022\u2022\u2022\u2022')) {
            $modal.find('#lodge_lore_ep_reuse_key').val('');
        }
    });

    $modelSelect.on('change', async () => {
        const id = $modelSelect.val();
        activeSpriteEndpointId = id;
        updateEndpointBadge();
        try {
            const res = await fetch(`${API_BASE}/sprite-endpoints`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'set_active', id }),
            });
            const d = await res.json();
            if (res.ok && d?.ok) renderSpriteEndpointsUi(d.endpoints, d.activeEndpointId);
        } catch { /* ignore */ }
    });

    const readEpFormPayload = () => {
        const pType = $modal.find('#lodge_lore_ep_provider').val();
        const extraOptions = {};
        const headerName = $modal.find('#lodge_lore_ep_header_name').val().trim();
        const respPath = $modal.find('#lodge_lore_ep_resp_path').val().trim();
        const payloadTpl = $modal.find('#lodge_lore_ep_payload').val().trim();
        if (headerName) extraOptions.authHeaderName = headerName;
        if (respPath) extraOptions.responsePath = respPath;
        if (payloadTpl) extraOptions.payloadTemplate = payloadTpl;
        const reuseKeyFromProfileId = $modal.find('#lodge_lore_ep_reuse_key').val() || undefined;
        return {
            id: $modal.find('#lodge_lore_ep_id').val().trim() || undefined,
            name: $modal.find('#lodge_lore_ep_name').val().trim() || pType,
            providerType: pType,
            model: $modal.find('#lodge_lore_ep_model').val().trim(),
            projectId: $modal.find('#lodge_lore_ep_project').val().trim(),
            location: $modal.find('#lodge_lore_ep_location').val().trim(),
            baseUrl: $modal.find('#lodge_lore_ep_url').val().trim(),
            authType: $modal.find('#lodge_lore_ep_authtype').val(),
            apiKey: $modal.find('#lodge_lore_ep_apikey').val().trim(),
            ...(reuseKeyFromProfileId ? { reuseKeyFromProfileId } : {}),
            extraOptions,
        };
    };

    $modal.find('#lodge_lore_ep_save_btn').on('click', async () => {
        try {
            const endpoint = readEpFormPayload();
            const res = await fetch(`${API_BASE}/sprite-endpoints`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'upsert', setActive: true, endpoint }),
            });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            renderSpriteEndpointsUi(d.endpoints, d.activeEndpointId);
            $epForm.hide();
            $status.text(`Saved & activated sprite endpoint "${endpoint.name}".`);
        } catch (err) {
            $epTestStatus.text(`Save failed: ${err.message}`).css('color', '#ff8e8e');
        }
    });

    $modal.find('#lodge_lore_ep_test_btn').on('click', async () => {
        $epTestStatus.text('Testing...').css('color', '#f0d57a');
        try {
            const endpoint = readEpFormPayload();
            const res = await fetch(`${API_BASE}/sprite-endpoints/test`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ endpointId: endpoint.id, endpoint }),
            });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            $epTestStatus.text(`✓ ${d.message}`).css('color', '#7ae5a2');
        } catch (err) {
            $epTestStatus.text(`✕ ${err.message}`).css('color', '#ff8e8e');
        }
    });

    $epList.on('click', '.lodge-ep-use-btn', function () {
        $modelSelect.val($(this).data('id')).trigger('change');
    });
    $epList.on('click', '.lodge-ep-edit-btn', function () {
        const ep = spriteEndpointsList.find(e => e.id === $(this).data('id'));
        if (ep) openEpForm(ep);
    });
    $epList.on('click', '.lodge-ep-copy-btn', function () {
        const ep = spriteEndpointsList.find(e => e.id === $(this).data('id'));
        if (ep) openEpForm(ep, { isCopy: true });
    });
    $epList.on('click', '.lodge-ep-test-btn', async function () {
        const id = $(this).data('id');
        $status.text('Testing sprite endpoint connection...');
        try {
            const res = await fetch(`${API_BASE}/sprite-endpoints/test`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ endpointId: id }),
            });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            $status.text(`Endpoint Test Passed: ${d.message}`);
        } catch (err) {
            $status.text(`Endpoint Test Failed: ${err.message}`);
        }
    });
    $epList.on('click', '.lodge-ep-del-btn', async function () {
        const id = $(this).data('id');
        try {
            const res = await fetch(`${API_BASE}/sprite-endpoints`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'delete', id }),
            });
            const d = await res.json();
            if (!res.ok || !d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
            renderSpriteEndpointsUi(d.endpoints, d.activeEndpointId);
        } catch (err) {
            $status.text(`Delete endpoint failed: ${err.message}`);
        }
    });

    const loadCharacterStatus = async (entityId, requestedSetSlug = '') => {
        if (!entityId) return;
        $status.text('Loading character sprite status...');
        try {
            const qs = requestedSetSlug ? `?setSlug=${encodeURIComponent(requestedSetSlug)}` : '';
            const res = await fetch(`${API_BASE}/sprites/status/${entityId}${qs}`, {
                headers: context.getRequestHeaders(),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            currentStatus = data;

            // Populate Sprite Sets dropdown
            const sets = data.sets || [];
            const selectedSet = data.selectedSet || sets[0];
            currentSetSlug = selectedSet?.set_slug || 'default';
            $setSelect.empty();
            for (const s of sets) {
                const activeStar = Number(s.is_active) === 1 ? ' ★ Active' : '';
                $setSelect.append(
                    `<option value="${escapeHtml(s.set_slug)}">${escapeHtml(s.set_name)} (${s.sprite_count || 0})${activeStar}</option>`,
                );
            }
            $setSelect.val(currentSetSlug);
            $setDelBtn.prop('disabled', sets.length <= 1);
            $setActivateBtn.prop('disabled', Number(selectedSet?.is_active) === 1);

            // Populate Framing Presets dropdown
            const presets = data.framingPresets || [];
            const activeFramingKey = selectedSet?.framing_preset || 'waist_up';
            renderFramingPresetsDropdown(presets, activeFramingKey);
            const activePresetObj = presets.find(p => p.key === activeFramingKey);
            if (activePresetObj) {
                $framing.val(activePresetObj.prompt);
            }
            if (selectedSet?.style_preset) {
                $style.val(selectedSet.style_preset);
            }
            if (Array.isArray(data.spriteEndpoints) && data.spriteEndpoints.length > 0) {
                renderSpriteEndpointsUi(data.spriteEndpoints, data.activeEndpointId || data.spriteEndpoints[0].id);
            } else if (Array.isArray(data.spriteImageModels) && data.spriteImageModels.length > 0) {
                const curModel = $modelSelect.val() || 'gemini-2.5-flash-image';
                $modelSelect.empty();
                for (const m of data.spriteImageModels) {
                    $modelSelect.append(`<option value="${escapeHtml(m.key)}">${escapeHtml(m.label)}</option>`);
                }
                if (data.spriteImageModels.some(m => m.key === curModel)) {
                    $modelSelect.val(curModel);
                }
                $keyBadge.text(data.geminiKeyConfigured ? 'Key: Ready' : 'Key: Missing').css('color', data.geminiKeyConfigured ? '#7ae5a2' : '#ff8e8e');
            }

            // Populate Physical Profile & Avatar
            const physicalProfile = String(
                data.physicalProfile || data.entity?.physical_profile || data.entity?.summary || '',
            ).replace(/\s+/g, ' ').trim();
            defaultPhysicalProfile = physicalProfile;
            promptManuallyEdited = false;
            $profile.val(physicalProfile);
            if (data.avatarExists && data.avatarUrl) {
                $avatarImg.attr('src', data.avatarUrl).show();
                $avatarRef.prop('disabled', false).prop('checked', true);
            } else {
                $avatarImg.removeAttr('src').hide();
                $avatarRef.prop('checked', false).prop('disabled', true);
            }

            // Populate Attire dropdown & textarea
            populateAttireControls(data);
            renderPromptPreview();

            // Rebuild emotion grid (core 8 + custom/28 ST emotions)
            const setCfg = data.setConfig || {};
            if (setCfg.aspectRatio) $aspect.val(setCfg.aspectRatio);
            if (setCfg.hasCustomAnchor && setCfg.customAnchorUrl) {
                $customAnchorThumb.attr('src', setCfg.customAnchorUrl).show();
            } else {
                $customAnchorThumb.removeAttr('src').hide();
            }

            currentEmotions = (data.emotions || SPRITE_EMOTION_META).map(em => ({
                ...em,
                desc: SPRITE_EMOTION_META.find(m => m.key === em.key)?.desc || em.instruction || em.label,
            }));
            $grid.html(buildCardsHtml(currentEmotions, setCfg.emotionPrompts || {}));
            updateSeedLockUi(Boolean(setCfg.lockSeed), setCfg.seed || null);

            const totalEmotions = currentEmotions.length || 8;
            const activeBadge = Number(selectedSet?.is_active) === 1 ? 'ACTIVE' : 'Inactive';
            $targetPath.text(`${data.entity.target_dir}_sets/${currentSetSlug}/ (${data.existingCount}/${totalEmotions} sprites • ${activeBadge})`);

            for (const em of currentEmotions) {
                const info = data.sprites?.[em.key];
                if (info?.exists && info?.url) {
                    setCardState(em.key, 'completed', info.url, info.consistency || null);
                } else {
                    setCardState(em.key, 'pending');
                }
            }
            updateStagePreviewImg();
            $batchStats.text(`Completed ${data.existingCount} / ${totalEmotions} | Failed: ${failedEmotions.length} | API Calls: ${apiCallCounter}`);
            $progressFill.css('width', `${Math.round((data.existingCount / totalEmotions) * 100)}%`);
            $status.text(`Ready: ${data.entity.display_name} — Set "${selectedSet?.set_name || currentSetSlug}" (${data.existingCount}/${totalEmotions} sprites).`);

            // Check framing mismatch with neutral anchor
            const checkFramingDrift = () => {
                const neutralExists = Boolean(data.sprites?.neutral?.exists);
                const savedFraming = setCfg.framingPreset || selectedSet?.framing_preset || 'waist_up';
                const selectedFraming = String($framingPreset.val() || activeFramingKey || '');
                if (neutralExists && selectedFraming && savedFraming && selectedFraming !== savedFraming) {
                    $framingDriftNotice
                        .html(`⚠️ Neutral anchor uses "${escapeHtml(savedFraming)}" — re-generate to apply "${escapeHtml(selectedFraming)}"`)
                        .show();
                } else {
                    $framingDriftNotice.hide();
                }
            };
            checkFramingDrift();
            $framingPreset.off('change.framingDrift').on('change.framingDrift', checkFramingDrift);

            $defaultSlotsCount.text(getSavedDefaultEmotions().length);
        } catch (err) {
            $status.text(`Status load error: ${err.message}`);
        }
    };

    const fetchImageAsBase64WithMime = async (url) => {
        if (!url) return null;
        try {
            const resp = await fetch(url, { headers: context.getRequestHeaders() });
            if (!resp.ok) return null;
            const blob = await resp.blob();
            const mimeType = blob.type || 'image/png';
            const dataUrl = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result || ''));
                reader.onerror = reject;
                reader.readAsDataURL(blob);
            });
            const commaIdx = dataUrl.indexOf(',');
            if (commaIdx < 0) return null;
            return { base64: dataUrl.slice(commaIdx + 1), mimeType };
        } catch {
            return null;
        }
    };

    const runGeneration = async (emotionsToRun, mode = 'resume') => {
        if (isRunning) return;
        const entityId = Number($charSelect.val());
        if (!entityId) return;

        const targetEmotions = mode === 'resume'
            ? emotionsToRun.filter(em => !currentStatus?.sprites?.[em]?.exists)
            : emotionsToRun;

        if (targetEmotions.length === 0) {
            $status.text(`All ${emotionsToRun.length} sprite(s) already exist in "${currentSetSlug}". Use ↻ to Re-Roll.`);
            $progressFill.css('width', '100%');
            return;
        }

        isRunning = true;
        failedEmotions = [];
        $regenFailedBtn.hide();
        $resumeBtn.prop('disabled', true);
        $regenAllBtn.prop('disabled', true);
        $regenFailedBtn.prop('disabled', true);
        $genNeutralBtn.prop('disabled', true);
        $grid.find('.lodge-lore-sprite-regen-one, .lodge-lore-sprite-del-emotion, .lodge-lore-sprite-del-file').prop('disabled', true);
        $charSelect.prop('disabled', true);
        $setSelect.prop('disabled', true);

        const total = targetEmotions.length;
        const selectedEndpointId = $modelSelect.val() || activeSpriteEndpointId;
        const selectedEp = spriteEndpointsList.find(e => e.id === selectedEndpointId);
        const selectedModel = selectedEp?.model || (selectedEndpointId && !selectedEp ? selectedEndpointId : 'gemini-2.5-flash-image');
        const selectedEpLabel = selectedEp ? selectedEp.name : selectedModel;
        const delayMs = Math.max(500, Number($batchDelay.val()) || 1500);
        const aspectRatio = $aspect.val() || '3:4';
        const edgeFeatherPx = Number($feather.val()) || 1;
        const seedVal = Number($seedInput.val()) || null;
        let completed = 0;
        let lastModelUsed = selectedModel;
        let lastWarning = '';
        const avatarRefData = ($avatarRef.is(':checked') && currentStatus?.avatarExists && currentStatus?.avatarUrl)
            ? await fetchImageAsBase64WithMime(currentStatus.avatarUrl)
            : null;
        $progressFill.css('width', '0%');
        $batchStats.text(`Completed 0 / ${total} | Failed: 0 | API Calls: ${apiCallCounter}`);

        try {
            for (let i = 0; i < total; i++) {
                const em = targetEmotions[i];
                if (i > 0) {
                    $status.html(`<i class="fa-solid fa-clock"></i> Pacing ${(delayMs / 1000).toFixed(1)}s before ${escapeHtml(em)} (${i + 1} of ${total})...`);
                    await new Promise(r => setTimeout(r, delayMs));
                }
                setCardState(em, 'generating');
                $status.html(`<i class="fa-solid fa-spinner fa-spin"></i> Generating ${i + 1} of ${total} (${escapeHtml(em)}) — ${escapeHtml(selectedEpLabel)}...`);

                const customProfileVal = $profile.val().trim();
                const customPromptVal = promptManuallyEdited ? $promptPreview.val().trim() : '';
                const attireVal = String($attireText.val() || '').trim();
                const wardrobeId = getSelectedWardrobeId();
                const cardCue = String($grid.find(`.lodge-lore-sprite-cue-input[data-emotion="${em}"]`).val() || '').trim();

                apiCallCounter++;
                const neutralRefData = (em !== 'neutral' && currentStatus?.sprites?.neutral?.exists && currentStatus?.sprites?.neutral?.url)
                    ? await fetchImageAsBase64WithMime(currentStatus.sprites.neutral.url)
                    : null;
                const res = await fetch(`${API_BASE}/sprites/generate`, {
                    method: 'POST',
                    headers: context.getRequestHeaders(),
                    body: JSON.stringify({
                        entityId,
                        emotion: em,
                        mode,
                        endpointId: selectedEndpointId,
                        model: selectedModel,
                        aspectRatio,
                        edgeFeatherPx,
                        lockSeed: seedLocked,
                        ...(seedVal ? { seed: seedVal } : {}),
                        ...(cardCue ? { emotionPromptOverride: cardCue } : {}),
                        setSlug: currentSetSlug,
                        framingPreset: $framingPreset.val() || 'waist_up',
                        style: $style.val().trim(),
                        framing: $framing.val().trim(),
                        forceAttire: attireVal,
                        wardrobeId,
                        transparentBackdrop: $transparent.is(':checked'),
                        useAvatarReference: $avatarRef.is(':checked'),
                        ...(avatarRefData ? { avatarReferenceBase64: avatarRefData.base64, avatarReferenceMime: avatarRefData.mimeType } : {}),
                        ...(neutralRefData ? { neutralReferenceBase64: neutralRefData.base64, neutralReferenceMime: neutralRefData.mimeType } : {}),
                        ...(customProfileVal ? { customPhysicalProfile: customProfileVal } : {}),
                        ...(customPromptVal ? { customBasePrompt: customPromptVal } : {}),
                    }),
                });
                const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
                if (!res.ok || !data.ok) {
                    setCardState(em, 'error');
                    failedEmotions.push(em);
                    $regenFailedBtn.show();
                    $batchStats.text(`Completed ${completed} / ${total} | Failed: ${failedEmotions.length} | API Calls: ${apiCallCounter}`);
                    if (total === 1) throw new Error(data.error || `HTTP ${res.status}`);
                    console.warn(`[lodge-lore] Batch item "${em}" failed:`, data.error || res.status);
                    continue;
                }

                if (data.sprites) currentStatus.sprites = data.sprites;
                if (data.seed) updateSeedLockUi(seedLocked, data.seed);
                if (typeof window.__lodgeLoreBustSpriteCache === 'function') {
                    window.__lodgeLoreBustSpriteCache(data.folder_name || currentStatus?.entity?.folder_name);
                }
                const genItem = data.generated?.[0];
                if (genItem?.modelUsed) lastModelUsed = genItem.modelUsed;
                if (genItem?.warning) lastWarning = genItem.warning;
                const info = data.sprites?.[em];
                setCardState(em, 'completed', genItem?.url || info?.url, genItem?.consistency || info?.consistency || null);
                if (em === 'neutral') updateStagePreviewImg();
                completed++;
                $progressFill.css('width', `${Math.round(((completed + failedEmotions.length) / total) * 100)}%`);
                $batchStats.text(`Completed ${completed} / ${total} | Failed: ${failedEmotions.length} | API Calls: ${apiCallCounter}`);
                const totalEm = data.totalEmotions || currentEmotions.length || 8;
                $targetPath.text(`${data.target_dir}_sets/${currentSetSlug}/ (${data.existingCount}/${totalEm} sprites)`);
            }
            $status.text(`Completed ${completed} of ${total} sprite(s) in "${currentSetSlug}" via ${selectedEpLabel} (${lastModelUsed})${failedEmotions.length ? ` — ${failedEmotions.length} failed` : ''}.${lastWarning ? ` ⚠️ ${lastWarning}` : ''}`);
        } catch (err) {
            $status.text(`Sprite generation stopped: ${err.message}`);
        } finally {
            isRunning = false;
            $resumeBtn.prop('disabled', false);
            $regenAllBtn.prop('disabled', false);
            $regenFailedBtn.prop('disabled', false);
            $genNeutralBtn.prop('disabled', false);
            $grid.find('.lodge-lore-sprite-regen-one, .lodge-lore-sprite-del-emotion, .lodge-lore-sprite-del-file').prop('disabled', false);
            $charSelect.prop('disabled', false);
            $setSelect.prop('disabled', false);
        }
    };

    $charSelect.on('change', () => loadCharacterStatus(Number($charSelect.val())));
    $setSelect.on('change', () => loadCharacterStatus(Number($charSelect.val()), String($setSelect.val() || '')));
    $refreshBtn.on('click', () => loadCharacterStatus(Number($charSelect.val()), currentSetSlug));

    $framingPreset.on('change', () => {
        const key = String($framingPreset.val() || 'waist_up');
        const preset = (currentStatus?.framingPresets || []).find(p => p.key === key);
        if (preset) {
            $framing.val(preset.prompt);
            promptManuallyEdited = false;
            renderPromptPreview(true);
        }
        updateFramingPresetActionButtons();
    });

    $framingExpandBtn.on('click', () => {
        const curRows = Number($framing.attr('rows')) || 2;
        const nextRows = curRows <= 2 ? 6 : 2;
        $framing.attr('rows', nextRows);
        $framingExpandBtn.text(nextRows > 2 ? '⤡ Collapse' : '⤢ Expand');
    });

    let inlineActionHandler = null;
    const closeInlineBar = () => {
        inlineActionHandler = null;
        $inlineBar.hide();
        $inlineInput.val('').show();
        $inlineInput2.val('').hide();
        $inlineCloneWrap.hide();
        $inlineClone.prop('checked', false);
    };

    const openInlineBar = ({
        label,
        placeholder = '',
        value = '',
        selectText = false,
        showInput = true,
        input2Placeholder = '',
        input2Value = '',
        showClone = false,
        cloneDefault = false,
        okText = 'Save',
        onSubmit,
    }) => {
        closeInlineBar();
        $inlineLabel.text(label);
        if (showInput) {
            $inlineInput.attr('placeholder', placeholder).val(value).show();
        } else {
            $inlineInput.hide();
        }
        if (input2Placeholder) {
            $inlineInput2.attr('placeholder', input2Placeholder).val(input2Value).show();
        }
        if (showClone) {
            $inlineClone.prop('checked', Boolean(cloneDefault));
            $inlineCloneWrap.show();
        }
        $inlineOk.text(okText);
        inlineActionHandler = async () => {
            await onSubmit({
                val1: String($inlineInput.val() || '').trim(),
                val2: String($inlineInput2.val() || '').trim(),
                cloneChecked: $inlineClone.is(':checked'),
            });
        };
        $inlineBar.slideDown(120, () => {
            if (showInput) {
                $inlineInput.trigger('focus');
                if (selectText && $inlineInput[0]?.select) $inlineInput[0].select();
            } else {
                $inlineOk.trigger('focus');
            }
        });
    };

    $inlineCancel.off('click').on('click', closeInlineBar);
    $inlineOk.off('click').on('click', async () => {
        if (!inlineActionHandler) return;
        $inlineOk.prop('disabled', true);
        try {
            await inlineActionHandler();
        } finally {
            $inlineOk.prop('disabled', false);
        }
    });
    $inlineBar.off('keydown').on('keydown', 'input', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            $inlineOk.trigger('click');
        } else if (e.key === 'Escape') {
            e.preventDefault();
            closeInlineBar();
        }
    });

    $framingSaveNewBtn.off('click').on('click', () => {
        const promptText = String($framing.val() || '').trim();
        if (!promptText) return toastr.warning('Enter a framing prompt first.');
        openInlineBar({
            label: 'New Framing Preset:',
            placeholder: 'e.g. Full-Body Leaning Bar',
            okText: 'Save Preset',
            onSubmit: async ({ val1 }) => {
                if (!val1) return toastr.warning('Enter a preset name.');
                try {
                    const res = await fetch(`${API_BASE}/sprites/framing-presets`, {
                        method: 'POST',
                        headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                        body: JSON.stringify({ label: val1, prompt: promptText, saveAsNew: true }),
                    });
                    const data = await res.json();
                    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
                    if (currentStatus) currentStatus.framingPresets = data.presets;
                    renderFramingPresetsDropdown(data.presets, data.key);
                    renderPromptPreview();
                    closeInlineBar();
                    toastr.success(`Saved custom framing preset "${val1}".`);
                } catch (err) {
                    toastr.error(`Save preset failed: ${err.message}`);
                }
            },
        });
    });

    $framingUpdateBtn.off('click').on('click', async () => {
        const key = String($framingPreset.val() || '');
        const preset = (currentStatus?.framingPresets || []).find(p => p.key === key);
        const promptText = String($framing.val() || '').trim();
        if (!preset || preset.isBuiltin || !promptText) return;
        try {
            const res = await fetch(`${API_BASE}/sprites/framing-presets`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ key, label: preset.label, prompt: promptText, saveAsNew: false }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            if (currentStatus) currentStatus.framingPresets = data.presets;
            renderFramingPresetsDropdown(data.presets, key);
            toastr.success(`Updated preset "${preset.label}".`);
        } catch (err) {
            toastr.error(`Update preset failed: ${err.message}`);
        }
    });

    $framingDeleteBtn.off('click').on('click', () => {
        const key = String($framingPreset.val() || '');
        const preset = (currentStatus?.framingPresets || []).find(p => p.key === key);
        if (!preset || preset.isBuiltin) return;
        openInlineBar({
            label: `Delete custom framing preset "${preset.label}"?`,
            showInput: false,
            okText: 'Confirm Delete',
            onSubmit: async () => {
                try {
                    const res = await fetch(`${API_BASE}/sprites/framing-presets/${encodeURIComponent(key)}`, {
                        method: 'DELETE',
                        headers: context.getRequestHeaders(),
                    });
                    const data = await res.json();
                    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
                    if (currentStatus) currentStatus.framingPresets = data.presets;
                    renderFramingPresetsDropdown(data.presets, 'waist_up');
                    const fallback = (data.presets || []).find(p => p.key === 'waist_up') || data.presets?.[0];
                    if (fallback) $framing.val(fallback.prompt);
                    renderPromptPreview();
                    closeInlineBar();
                    toastr.info(`Deleted framing preset "${preset.label}".`);
                } catch (err) {
                    toastr.error(`Delete preset failed: ${err.message}`);
                }
            },
        });
    });

    $attireSelect.on('change', () => {
        const val = String($attireSelect.val() || '');
        if (val === '__none__') {
            $attireText.val('');
            $saveWardrobeBtn.hide();
        } else if (val === '__custom__') {
            $saveWardrobeBtn.hide();
        } else {
            const oid = Number(val);
            const outfit = (currentStatus?.wardrobeOptions || []).find(o => Number(o.outfit_id) === oid);
            if (outfit) {
                $attireText.val(`${outfit.outfit_name}: ${outfit.outfit_description}`);
            }
            $saveWardrobeBtn.show();
        }
        renderPromptPreview();
    });

    $attireText.on('input', () => renderPromptPreview());
    $saveWardrobeBtn.on('click', async () => {
        const oid = getSelectedWardrobeId();
        const raw = String($attireText.val() || '').trim();
        if (!oid || !raw) return;
        const outfit = (currentStatus?.wardrobeOptions || []).find(o => Number(o.outfit_id) === oid);
        const prefix = outfit ? `${outfit.outfit_name}: ` : '';
        const cleanedDesc = raw.startsWith(prefix) ? raw.slice(prefix.length).trim() : raw;
        try {
            const res = await fetch(`${API_BASE}/wardrobe/${oid}`, {
                method: 'PUT',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ outfit_description: cleanedDesc }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            if (outfit) outfit.outfit_description = cleanedDesc;
            toastr.success('Updated Wardrobe Preset in database.');
        } catch (err) {
            toastr.error(`Wardrobe update failed: ${err.message}`);
        }
    });

    $setNewBtn.off('click').on('click', () => {
        const entityId = Number($charSelect.val());
        if (!entityId) return;
        openInlineBar({
            label: 'Set Name:',
            placeholder: 'e.g. "Black Mini & Boots"',
            showClone: true,
            cloneDefault: false,
            okText: 'Create',
            onSubmit: async ({ val1, cloneChecked }) => {
                if (!val1) return toastr.warning('Enter a sprite set name.');
                try {
                    const res = await fetch(`${API_BASE}/sprites/sets/create`, {
                        method: 'POST',
                        headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            entityId,
                            characterName: currentStatus?.entity?.display_name || '',
                            setName: val1,
                            cloneFromSlug: cloneChecked ? currentSetSlug : '',
                            framingPreset: $framingPreset.val() || 'waist_up',
                            stylePreset: $style.val().trim(),
                            wardrobeId: getSelectedWardrobeId(),
                            attireText: $attireText.val().trim(),
                        }),
                    });
                    const data = await res.json();
                    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
                    closeInlineBar();
                    await loadCharacterStatus(entityId, data.set.set_slug);
                    toastr.success(`Created sprite set "${data.set.set_name}".`);
                } catch (err) {
                    toastr.error(`Create set failed: ${err.message}`);
                }
            },
        });
    });

    $setRenameBtn.off('click').on('click', () => {
        const entityId = Number($charSelect.val());
        if (!entityId || !currentSetSlug) return;
        const curName = currentStatus?.selectedSet?.set_name || currentSetSlug;
        openInlineBar({
            label: 'Rename Set:',
            value: curName,
            selectText: true,
            okText: 'Save Name',
            onSubmit: async ({ val1 }) => {
                if (!val1) return toastr.warning('Enter a new name.');
                try {
                    const res = await fetch(`${API_BASE}/sprites/sets/rename`, {
                        method: 'POST',
                        headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            entityId,
                            characterName: currentStatus?.entity?.display_name || '',
                            setSlug: currentSetSlug,
                            newSetName: val1,
                        }),
                    });
                    const data = await res.json();
                    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
                    closeInlineBar();
                    await loadCharacterStatus(entityId, currentSetSlug);
                    toastr.success(`Renamed sprite set to "${data.set.set_name}".`);
                } catch (err) {
                    toastr.error(`Rename failed: ${err.message}`);
                }
            },
        });
    });

    $setDupBtn.off('click').on('click', () => {
        const entityId = Number($charSelect.val());
        if (!entityId || !currentSetSlug) return;
        const curName = currentStatus?.selectedSet?.set_name || currentSetSlug;
        openInlineBar({
            label: 'Duplicate As:',
            value: `${curName} (Copy)`,
            selectText: true,
            okText: 'Duplicate',
            onSubmit: async ({ val1 }) => {
                if (!val1) return toastr.warning('Enter a name for the duplicated set.');
                try {
                    const res = await fetch(`${API_BASE}/sprites/sets/create`, {
                        method: 'POST',
                        headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            entityId,
                            characterName: currentStatus?.entity?.display_name || '',
                            cloneFromSlug: currentSetSlug,
                            setName: val1,
                            framingPreset: $framingPreset.val() || 'waist_up',
                            stylePreset: $style.val().trim(),
                            wardrobeId: getSelectedWardrobeId(),
                            attireText: $attireText.val().trim(),
                        }),
                    });
                    const data = await res.json();
                    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
                    closeInlineBar();
                    await loadCharacterStatus(entityId, data.set.set_slug);
                    toastr.success(`Duplicated set "${data.set.set_name}".`);
                } catch (err) {
                    toastr.error(`Duplicate failed: ${err.message}`);
                }
            },
        });
    });

    $setDelBtn.off('click').on('click', () => {
        const entityId = Number($charSelect.val());
        const setId = currentStatus?.selectedSet?.set_id;
        if (!entityId || !setId) return;
        const curName = currentStatus?.selectedSet?.set_name || currentSetSlug;
        openInlineBar({
            label: `Delete "${curName}" and its PNG files?`,
            showInput: false,
            okText: 'Confirm Delete',
            onSubmit: async () => {
                try {
                    const res = await fetch(`${API_BASE}/sprites/sets/delete`, {
                        method: 'POST',
                        headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                        body: JSON.stringify({ setId, entityId, setSlug: currentSetSlug }),
                    });
                    const data = await res.json();
                    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
                    closeInlineBar();
                    await loadCharacterStatus(entityId);
                    toastr.success('Sprite set deleted.');
                } catch (err) {
                    toastr.error(`Delete failed: ${err.message}`);
                }
            },
        });
    });

    $setActivateBtn.off('click').on('click', async () => {
        const entityId = Number($charSelect.val());
        if (!entityId || !currentSetSlug) return;
        try {
            const res = await fetch(`${API_BASE}/sprites/sets/activate`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ entityId, setSlug: currentSetSlug }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            if (typeof window.__lodgeLoreBustSpriteCache === 'function') {
                window.__lodgeLoreBustSpriteCache(data.folderName || currentStatus?.entity?.folder_name);
            }
            await loadCharacterStatus(entityId, currentSetSlug);
            toastr.success(`Activated "${currentStatus?.selectedSet?.set_name || currentSetSlug}" on SillyTavern stage.`);
        } catch (err) {
            toastr.error(`Activate failed: ${err.message}`);
        }
    });

    $addEmotionBtn.off('click').on('click', () => {
        const entityId = Number($charSelect.val());
        if (!entityId) return;
        openInlineBar({
            label: 'New Emotion:',
            placeholder: 'key (e.g. smug, flustered)',
            input2Placeholder: 'cue (e.g. knowing half-smile, raised eyebrow)',
            okText: 'Add Emotion',
            onSubmit: async ({ val1, val2 }) => {
                if (!val1) return toastr.warning('Enter an emotion key.');
                const cue = val2 || `${val1} facial expression, subtle head tilt`;
                try {
                    const res = await fetch(`${API_BASE}/sprites/emotions`, {
                        method: 'POST',
                        headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            entityId,
                            key: val1,
                            label: val1.charAt(0).toUpperCase() + val1.slice(1),
                            instruction: cue,
                        }),
                    });
                    const data = await res.json();
                    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
                    closeInlineBar();
                    await loadCharacterStatus(entityId, currentSetSlug);
                    toastr.success(`Added custom emotion "${data.emotion.label}".`);
                } catch (err) {
                    toastr.error(`Add emotion failed: ${err.message}`);
                }
            },
        });
    });

    $grid.on('click', '.lodge-lore-sprite-del-emotion', async function () {
        const entityId = Number($charSelect.val());
        const key = String($(this).data('emotion') || '').trim();
        if (!entityId || !key) return;
        try {
            const res = await fetch(`${API_BASE}/sprites/emotions/${entityId}/${encodeURIComponent(key)}?setSlug=${encodeURIComponent(currentSetSlug)}`, {
                method: 'DELETE',
                headers: context.getRequestHeaders(),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            await loadCharacterStatus(entityId, currentSetSlug);
            toastr.info(`Removed custom emotion "${key}".`);
        } catch (err) {
            toastr.error(`Delete emotion failed: ${err.message}`);
        }
    });

    $profile.on('input', () => renderPromptPreview());
    $avatarRef.on('change', () => renderPromptPreview());
    $style.on('input', () => renderPromptPreview());
    $framing.on('input', () => renderPromptPreview());
    $promptPreview.on('input', () => { promptManuallyEdited = true; });
    $profileReset.on('click', () => {
        $profile.val(defaultPhysicalProfile);
        promptManuallyEdited = false;
        renderPromptPreview(true);
    });
    $promptReset.on('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        promptManuallyEdited = false;
        renderPromptPreview(true);
    });
    $regenFailedBtn.off('click').on('click', () => {
        if (failedEmotions.length > 0) runGeneration([...failedEmotions], 'overwrite');
    });

    $feather.off('input').on('input', () => {
        $featherVal.text(`${$feather.val()}px`);
    });

    $seedLockBtn.off('click').on('click', () => {
        updateSeedLockUi(!seedLocked, Number($seedInput.val()) || null);
    });

    $checkerboardBtn.off('click').on('click', () => {
        $grid.toggleClass('lodge-lore-checkerboard');
        $checkerboardBtn.toggleClass('lodge-lore-btn-gold', $grid.hasClass('lodge-lore-checkerboard'));
    });

    $stagePreviewBtn.off('click').on('click', () => {
        updateStagePreviewImg();
        $stagePreviewBox.slideToggle(120);
        $stagePreviewBtn.toggleClass('lodge-lore-btn-gold');
    });

    $copyStscriptBtn.off('click').on('click', async () => {
        const cmd = `/set-costume ${currentSetSlug || 'default'}\n/sprite neutral`;
        try {
            await navigator.clipboard.writeText(cmd);
            toastr.success(`Copied STscript for "${currentSetSlug || 'default'}".`);
        } catch {
            toastr.info(cmd);
        }
    });

    $exportZipBtn.off('click').on('click', () => {
        const entityId = Number($charSelect.val());
        if (!entityId || !currentSetSlug) return;
        const url = `${API_BASE}/sprites/sets/export?entityId=${encodeURIComponent(entityId)}&setSlug=${encodeURIComponent(currentSetSlug)}`;
        const a = document.createElement('a');
        a.href = url;
        a.download = '';
        document.body.appendChild(a);
        a.click();
        a.remove();
        toastr.info(`Exporting "${currentSetSlug}" as .zip...`);
    });

    $uploadAnchorBtn.off('click').on('click', () => $uploadAnchorFile.trigger('click'));
    $uploadAnchorFile.off('change').on('change', function () {
        const file = this.files?.[0];
        const entityId = Number($charSelect.val());
        if (!file || !entityId) return;
        const reader = new FileReader();
        reader.onload = async () => {
            try {
                const res = await fetch(`${API_BASE}/sprites/sets/upload-anchor`, {
                    method: 'POST',
                    headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        entityId,
                        setSlug: currentSetSlug,
                        imageBase64: String(reader.result || ''),
                        setAsNeutral: $anchorAsNeutral.is(':checked'),
                        transparentBackdrop: $transparent.is(':checked'),
                        edgeFeatherPx: Number($feather.val()) || 1,
                    }),
                });
                const data = await res.json();
                if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
                $customAnchorThumb.attr('src', data.customAnchorUrl).show();
                await loadCharacterStatus(entityId, currentSetSlug);
                toastr.success('Uploaded custom anchor reference.');
            } catch (err) {
                toastr.error(`Anchor upload failed: ${err.message}`);
            } finally {
                $uploadAnchorFile.val('');
            }
        };
        reader.readAsDataURL(file);
    });

    const loadStandardEmotions = async (mode, emotionsList = null) => {
        const entityId = Number($charSelect.val());
        if (!entityId) return;
        try {
            const payload = { entityId, mode };
            if (Array.isArray(emotionsList) && emotionsList.length > 0) {
                payload.emotions = emotionsList;
            }
            const res = await fetch(`${API_BASE}/sprites/emotions/load-standard`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            await loadCharacterStatus(entityId, currentSetSlug);
            const msgParts = [];
            if (Number(data.added || 0) > 0) msgParts.push(`${data.added} added`);
            if (Number(data.pruned || 0) > 0) msgParts.push(`${data.pruned} pending pruned`);
            const detail = msgParts.length ? `${msgParts.join(', ')}, ` : '';
            toastr.success(`Loaded standard emotions (${detail}${data.totalEmotions} total).`);
        } catch (err) {
            toastr.error(`Load emotions failed: ${err.message}`);
        }
    };

    const openDefaultSlotsModal = () => {
        let selectedKeys = new Set(getSavedDefaultEmotions());
        const renderChecklist = () => ST_28_EMOTIONS.map(em => {
            const isChecked = selectedKeys.has(em.key);
            return `
                <label class="lodge-lore-emotion-check-item">
                    <input type="checkbox" value="${escapeHtml(em.key)}" ${isChecked ? 'checked' : ''} />
                    <div class="lodge-lore-emotion-check-text">
                        <b>${escapeHtml(em.label)} <code>${escapeHtml(em.key)}</code></b>
                        <small>${escapeHtml(em.instruction)}</small>
                    </div>
                </label>
            `;
        }).join('');

        $('#lodge-lore-default-slots-dialog').remove();
        const $slotsDialog = $(`
            <dialog id="lodge-lore-default-slots-dialog" class="lodge-lore-slots-dialog">
                <div id="lodge-lore-default-slots-modal" class="lodge-lore-modal lodge-lore-slots-card">
                    <div class="lodge-lore-modal-title" style="display:flex;align-items:center;justify-content:space-between;gap:10px;border-bottom:1px solid rgba(255,255,255,0.12);padding-bottom:8px;flex-shrink:0;">
                        <div>
                            <b style="font-size:15px;color:#f3d675;">⚙️ Custom Default Starter Emotion Slots</b>
                            <div style="font-size:11px;opacity:0.8;">Choose which standard emotions are loaded by default when initializing new character sprite sets.</div>
                        </div>
                        <span id="lodge_lore_default_slots_sel_count" class="lodge-lore-sprite-badge" data-state="completed" style="font-size:12px;padding:3px 8px;flex-shrink:0;">${selectedKeys.size} selected</span>
                    </div>
                    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;flex-shrink:0;">
                        <button type="button" id="lodge_lore_slots_all" class="menu_button lodge-lore-mini-btn">Select All (28)</button>
                        <button type="button" id="lodge_lore_slots_core8" class="menu_button lodge-lore-mini-btn">Core 8 Standard</button>
                        <button type="button" id="lodge_lore_slots_clear" class="menu_button lodge-lore-mini-btn">Clear All</button>
                    </div>
                    <div class="lodge-lore-emotions-checklist-grid lodge-lore-slots-scroll" id="lodge_lore_slots_grid">
                        ${renderChecklist()}
                    </div>
                    <div style="display:flex;gap:8px;align-items:center;justify-content:flex-end;flex-wrap:wrap;border-top:1px solid rgba(255,255,255,0.12);padding-top:10px;flex-shrink:0;">
                        <button type="button" id="lodge_lore_slots_cancel" class="menu_button lodge-lore-mini-btn">Cancel / Close</button>
                        <button type="button" id="lodge_lore_slots_apply_current" class="menu_button lodge-lore-mini-btn">💾 Save &amp; Apply to Current Character</button>
                        <button type="button" id="lodge_lore_slots_save" class="menu_button lodge-lore-mini-btn lodge-lore-btn-gold">💾 Save Default Slots</button>
                    </div>
                </div>
            </dialog>
        `);

        const closeSlotsDialog = () => {
            const dlg = $slotsDialog[0];
            if (dlg && typeof dlg.close === 'function' && dlg.open) {
                try { dlg.close(); } catch { /* ignore */ }
            }
            $slotsDialog.remove();
        };

        $slotsDialog.on('change', 'input[type="checkbox"]', function () {
            const key = $(this).val();
            if (this.checked) selectedKeys.add(key);
            else selectedKeys.delete(key);
            $slotsDialog.find('#lodge_lore_default_slots_sel_count').text(`${selectedKeys.size} selected`);
        });

        $slotsDialog.find('#lodge_lore_slots_all').on('click', () => {
            selectedKeys = new Set(ST_28_EMOTIONS.map(e => e.key));
            $slotsDialog.find('#lodge_lore_slots_grid').html(renderChecklist());
            $slotsDialog.find('#lodge_lore_default_slots_sel_count').text(`${selectedKeys.size} selected`);
        });

        $slotsDialog.find('#lodge_lore_slots_core8').on('click', () => {
            selectedKeys = new Set(DEFAULT_STARTER_EMOTIONS);
            $slotsDialog.find('#lodge_lore_slots_grid').html(renderChecklist());
            $slotsDialog.find('#lodge_lore_default_slots_sel_count').text(`${selectedKeys.size} selected`);
        });

        $slotsDialog.find('#lodge_lore_slots_clear').on('click', () => {
            selectedKeys = new Set(['neutral']);
            $slotsDialog.find('#lodge_lore_slots_grid').html(renderChecklist());
            $slotsDialog.find('#lodge_lore_default_slots_sel_count').text(`${selectedKeys.size} selected`);
        });

        $slotsDialog.find('#lodge_lore_slots_save').on('click', () => {
            if (!selectedKeys.has('neutral')) selectedKeys.add('neutral');
            const arr = Array.from(selectedKeys);
            saveDefaultEmotions(arr);
            $defaultSlotsCount.text(arr.length);
            toastr.success(`Saved ${arr.length} default starter emotion slots.`);
            closeSlotsDialog();
        });

        $slotsDialog.find('#lodge_lore_slots_apply_current').on('click', async () => {
            if (!selectedKeys.has('neutral')) selectedKeys.add('neutral');
            const arr = Array.from(selectedKeys);
            saveDefaultEmotions(arr);
            $defaultSlotsCount.text(arr.length);
            closeSlotsDialog();
            await loadStandardEmotions('replace_defaults', arr);
        });

        $slotsDialog.find('#lodge_lore_slots_cancel').on('click', closeSlotsDialog);
        $slotsDialog.on('click', (e) => {
            if (e.target === $slotsDialog[0]) closeSlotsDialog();
        });
        $slotsDialog.on('cancel', (e) => {
            e.preventDefault();
            closeSlotsDialog();
        });

        $('body').append($slotsDialog);
        const dlgEl = $slotsDialog[0];
        if (dlgEl && typeof dlgEl.showModal === 'function') {
            dlgEl.showModal();
        }
    };

    const openAddMissingEmotionsModal = () => {
        const entityId = Number($charSelect.val());
        if (!entityId) {
            toastr.warning('Please select a character first.');
            return;
        }
        const existingKeys = new Set(currentEmotions.map(e => e.key.toLowerCase()));
        const missing = ST_28_EMOTIONS.filter(e => !existingKeys.has(e.key.toLowerCase()));
        let selectedMissingKeys = new Set(missing.map(e => e.key));

        const renderMissingList = () => {
            if (!missing.length) {
                return `<div style="grid-column:1/-1;padding:12px;text-align:center;opacity:0.8;">All 28 standard SillyTavern classifier emotions are already present in this set!</div>`;
            }
            return missing.map(em => `
                <label class="lodge-lore-emotion-check-item">
                    <input type="checkbox" value="${escapeHtml(em.key)}" ${selectedMissingKeys.has(em.key) ? 'checked' : ''} />
                    <div class="lodge-lore-emotion-check-text">
                        <b>${escapeHtml(em.label)} <code>${escapeHtml(em.key)}</code></b>
                        <small>${escapeHtml(em.instruction)}</small>
                    </div>
                </label>
            `).join('');
        };

        $('#lodge-lore-add-missing-overlay').remove();
        const $addModal = $(`
            <div id="lodge-lore-add-missing-overlay" class="nexcore-native-modal-overlay" role="dialog" aria-modal="true">
            <div id="lodge-lore-add-missing-modal" class="nexcore-native-modal" style="max-width:760px;width:90vw;max-height:85vh;display:flex;flex-direction:column;gap:10px;overflow:auto;">
                <div class="lodge-lore-modal-title" style="display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid rgba(255,255,255,0.1);padding-bottom:8px;">
                    <div>
                        <b style="font-size:15px;color:#f3d675;">+ Add Missing Standard Emotions</b>
                        <div style="font-size:11px;opacity:0.8;">Selectively append standard classifier emotions and/or enter a custom emotion.</div>
                    </div>
                    <span id="lodge_lore_missing_sel_count" class="lodge-lore-sprite-badge" data-state="pending" style="font-size:12px;padding:3px 8px;">${selectedMissingKeys.size} / ${missing.length} Missing</span>
                </div>
                ${missing.length > 0 ? `
                <div style="display:flex;gap:8px;align-items:center;">
                    <button type="button" id="lodge_lore_missing_all" class="menu_button lodge-lore-mini-btn">Select All Missing (${missing.length})</button>
                    <button type="button" id="lodge_lore_missing_clear" class="menu_button lodge-lore-mini-btn">Deselect All</button>
                </div>
                <div class="lodge-lore-emotions-checklist-grid" id="lodge_lore_missing_grid">
                    ${renderMissingList()}
                </div>
                ` : `<div style="padding:10px;text-align:center;opacity:0.85;">All 28 standard emotions are already loaded.</div>`}

                <div style="border-top:1px solid rgba(255,255,255,0.1);padding-top:8px;display:flex;flex-direction:column;gap:6px;">
                    <b style="font-size:12px;color:#ddd;">Or Add a Custom Emotion Slot:</b>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;">
                        <input type="text" id="lodge_lore_custom_key" class="text_pole" placeholder="Key (e.g. smirk)" style="flex:1 1 120px;" />
                        <input type="text" id="lodge_lore_custom_label" class="text_pole" placeholder="Label (e.g. Smirk)" style="flex:1 1 120px;" />
                        <input type="text" id="lodge_lore_custom_cue" class="text_pole" placeholder="Expression cue (optional)" style="flex:2 1 200px;" />
                    </div>
                </div>

                <div style="display:flex;gap:8px;align-items:center;justify-content:flex-end;border-top:1px solid rgba(255,255,255,0.1);padding-top:10px;margin-top:auto;">
                    <button type="button" id="lodge_lore_missing_submit" class="menu_button nexcore-action-btn nexcore-action-btn--primary">Add Selected</button>
                    <button type="button" id="lodge_lore_missing_cancel" class="menu_button nexcore-action-btn nexcore-action-btn--secondary">Cancel</button>
                </div>
            </div>
            </div>
        `);

        $addModal.on('change', 'input[type="checkbox"]', function () {
            const key = $(this).val();
            if (this.checked) selectedMissingKeys.add(key);
            else selectedMissingKeys.delete(key);
            $addModal.find('#lodge_lore_missing_sel_count').text(`${selectedMissingKeys.size} / ${missing.length} Missing`);
        });

        $addModal.find('#lodge_lore_missing_all').on('click', () => {
            selectedMissingKeys = new Set(missing.map(e => e.key));
            $addModal.find('#lodge_lore_missing_grid').html(renderMissingList());
            $addModal.find('#lodge_lore_missing_sel_count').text(`${selectedMissingKeys.size} / ${missing.length} Missing`);
        });

        $addModal.find('#lodge_lore_missing_clear').on('click', () => {
            selectedMissingKeys.clear();
            $addModal.find('#lodge_lore_missing_grid').html(renderMissingList());
            $addModal.find('#lodge_lore_missing_sel_count').text(`0 / ${missing.length} Missing`);
        });

        $addModal.find('#lodge_lore_missing_submit').on('click', async () => {
            const keysToAdd = Array.from(selectedMissingKeys);
            const customKey = String($addModal.find('#lodge_lore_custom_key').val() || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
            const customLabel = String($addModal.find('#lodge_lore_custom_label').val() || '').trim() || (customKey ? customKey.charAt(0).toUpperCase() + customKey.slice(1) : '');
            const customCue = String($addModal.find('#lodge_lore_custom_cue').val() || '').trim();

            if (keysToAdd.length === 0 && !customKey) {
                toastr.warning('Please select at least one missing emotion or enter a custom emotion key.');
                return;
            }

            $addModal.remove();

            if (keysToAdd.length > 0) {
                await loadStandardEmotions('add_missing', keysToAdd);
            }

            if (customKey) {
                try {
                    const res = await fetch(`${API_BASE}/sprites/emotions/custom`, {
                        method: 'POST',
                        headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                        body: JSON.stringify({ entityId, key: customKey, label: customLabel, instruction: customCue }),
                    });
                    const data = await res.json();
                    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
                    await loadCharacterStatus(entityId, currentSetSlug);
                    toastr.success(`Added custom emotion "${customLabel}".`);
                } catch (err) {
                    toastr.error(`Add custom emotion failed: ${err.message}`);
                }
            }
        });

        const closeAddModal = () => { $(document).off('keydown.ncAddMissing'); $addModal.remove(); };
        $addModal.find('#lodge_lore_missing_cancel').on('click', closeAddModal);
        $addModal.on('click', (e) => { if (e.target === $addModal[0]) closeAddModal(); });
        $(document).on('keydown.ncAddMissing', (e) => { if (e.key === 'Escape') closeAddModal(); });

        appendTopLayerOverlay($addModal);
    };

    $load28Btn.off('click').on('click', () => loadStandardEmotions('replace_defaults', getSavedDefaultEmotions()));
    $defaultSlotsBtn.off('click').on('click', () => openDefaultSlotsModal());
    $addMissing28Btn.off('click').on('click', () => openAddMissingEmotionsModal());
    $modal.find('#lodge_lore_sprite_import_st_btn').off('click').on('click', async function () {
        const entityId = Number($charSelect.val());
        if (!entityId) {
            toastr.warning('Please select a character first.');
            return;
        }
        const $btn = $(this).prop('disabled', true);
        const charName = $charSelect.find('option:selected').text();
        try {
            const res = await fetch(`${API_BASE}/sprites/import-st-folder`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ entityId, characterName: charName, setSlug: currentSetSlug || 'default' }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            await loadCharacterStatus(entityId, data.setSlug || currentSetSlug);
            toastr.success(`Imported ${data.importedCount} existing sprite(s) from ST character folder.`);
        } catch (err) {
            toastr.error(`Import from ST Folder failed: ${err.message}`);
        } finally {
            $btn.prop('disabled', false);
        }
    });

    $grid.off('change blur', '.lodge-lore-sprite-cue-input').on('change blur', '.lodge-lore-sprite-cue-input', async function (e) {
        const entityId = Number($charSelect.val());
        const emotionKey = String($(this).data('emotion') || '').trim();
        const prompt = String($(this).val() || '').trim();
        const lastVal = $(this).data('last-saved-val');
        if (!entityId || !emotionKey) return;
        if (lastVal !== undefined && lastVal === prompt && e.type === 'blur') return;
        $(this).data('last-saved-val', prompt);
        try {
            const res = await fetch(`${API_BASE}/sprites/sets/emotion-prompt`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ entityId, setSlug: currentSetSlug, emotionKey, prompt }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            if (e.type === 'change') toastr.success(`Saved prompt override for "${emotionKey}".`);
        } catch (err) {
            toastr.error(`Save cue failed: ${err.message}`);
        }
    });

    $grid.off('click', '.lodge-lore-sprite-del-file').on('click', '.lodge-lore-sprite-del-file', async function () {
        const entityId = Number($charSelect.val());
        const emotionKey = String($(this).data('emotion') || '').trim();
        if (!entityId || !emotionKey) return;
        try {
            const res = await fetch(`${API_BASE}/sprites/sets/delete-sprite`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ entityId, setSlug: currentSetSlug, emotionKey }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            if (currentStatus) currentStatus.sprites = data.sprites;
            setCardState(emotionKey, 'pending');
            if (emotionKey === 'neutral') updateStagePreviewImg();
            const totalEm = currentEmotions.length || 8;
            $batchStats.text(`Completed ${data.existingCount} / ${totalEm} | Failed: ${failedEmotions.length} | API Calls: ${apiCallCounter}`);
            toastr.info(`Deleted ${emotionKey}.png from "${currentSetSlug}".`);
        } catch (err) {
            toastr.error(`Delete sprite failed: ${err.message}`);
        }
    });

    $genNeutralBtn.on('click', () => runGeneration(['neutral'], 'overwrite'));
    $resumeBtn.on('click', () => runGeneration(currentEmotions.map(m => m.key), 'resume'));
    $regenAllBtn.on('click', () => runGeneration(currentEmotions.map(m => m.key), 'overwrite'));
    $grid.on('click', '.lodge-lore-sprite-regen-one', function () {
        const em = String($(this).data('emotion') || '').trim();
        if (em) runGeneration([em], 'overwrite');
    });

    const loadSpriteCharactersForRealm = async (realmSlug = 'ALL', preferEntityId = null) => {
        try {
            const stateData = await fetchLodgeState(realmSlug || 'ALL');
            const chars = stateData.characters || [];
            const activeSoloName = !context.groupId
                ? (context.characters || [])[context.characterId]?.name?.toLowerCase()
                : '';
            $charSelect.empty();
            let defaultId = preferEntityId || chars[0]?.entity_id;
            for (const c of chars) {
                $charSelect.append(`<option value="${c.entity_id}">${escapeHtml(c.display_name)}</option>`);
                if (!preferEntityId && activeSoloName && c.display_name.toLowerCase() === activeSoloName) {
                    defaultId = c.entity_id;
                }
            }
            if (defaultId && $charSelect.find(`option[value="${CSS.escape(String(defaultId))}"]`).length > 0) {
                $charSelect.val(String(defaultId));
                await loadCharacterStatus(Number(defaultId));
            } else if (chars[0]?.entity_id) {
                $charSelect.val(String(chars[0].entity_id));
                await loadCharacterStatus(Number(chars[0].entity_id));
            } else {
                $status.text('No characters found for selected realm.');
            }
        } catch (err) {
            $status.text(`Failed loading character list: ${err.message}`);
        }
    };

    $spriteRealmSelect.on('change', () => {
        loadSpriteCharactersForRealm(String($spriteRealmSelect.val() || 'ALL'));
    });

    (async () => {
        try {
            const rData = await fetchRealms().catch(() => ({ realms: [] }));
            $spriteRealmSelect.html('<option value="ALL">All Realms</option>');
            for (const r of (rData?.realms || [])) {
                if (r.realm_slug === 'ALL') continue;
                $spriteRealmSelect.append(`<option value="${escapeHtml(r.realm_slug)}">${escapeHtml(r.realm_name)}</option>`);
            }
            const activeRealm = getActiveRealm();
            const effRealm = (activeRealm && activeRealm !== 'auto' && $spriteRealmSelect.find(`option[value="${CSS.escape(activeRealm)}"]`).length > 0)
                ? activeRealm
                : 'ALL';
            $spriteRealmSelect.val(initialEntityId ? 'ALL' : effRealm);
            await loadSpriteCharactersForRealm(String($spriteRealmSelect.val() || 'ALL'), initialEntityId);
        } catch (err) {
            $status.text(`Failed loading character list: ${err.message}`);
        }
    })();

    await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        okButton: 'Close',
    });
}

async function openWardrobeModal(options = {}) {
    const context = SillyTavern.getContext();
    const targetCharacterName = typeof options?.targetCharacterName === 'string'
        ? options.targetCharacterName.trim()
        : '';
    const $modal = $(`
        <div class="lodge-lore-modal lodge-lore-wardrobe-modal">
            <div class="lodge-lore-tabs">
                <button id="lodge_lore_tab_saved" class="menu_button lodge-lore-tab-btn active" type="button">
                    <i class="fa-solid fa-shirt"></i> Saved Outfits
                </button>
                <button id="lodge_lore_tab_builder" class="menu_button lodge-lore-tab-btn" type="button">
                    <i class="fa-solid fa-wand-magic-sparkles"></i> Boutique Outfit Builder (<span id="lodge_lore_boutique_total">...</span> Catalog)
                </button>
            </div>

            <div id="lodge_lore_pane_saved" class="lodge-lore-wardrobe-pane">
                <div class="lodge-lore-modal-toolbar">
                    <select id="lodge_lore_wd_filter_char" class="text_pole">
                        <option value="">All Characters & Shared</option>
                        <option value="__shared__">Shared / Global Only</option>
                    </select>
                    <input id="lodge_lore_wd_search" class="text_pole" type="text" placeholder="Search outfit name, category, or description..." />
                    <button id="lodge_lore_wd_seed_starters_btn" class="menu_button" type="button" title="Generate 3 starter outfits for characters missing wardrobes (or selected character)">
                        <i class="fa-solid fa-wand-sparkles"></i> Generate Starter Wardrobes
                    </button>
                    <button id="lodge_lore_wd_refresh" class="menu_button" type="button">
                        <i class="fa-solid fa-rotate"></i> Refresh
                    </button>
                </div>

                <details class="lodge-lore-loc-panel" style="margin-top: 8px;">
                    <summary>Add New Outfit</summary>
                    <div class="lodge-lore-wardrobe-card" style="margin-top: 8px;">
                        <div class="lodge-lore-wardrobe-row">
                            <select id="lodge_lore_wd_new_char" class="text_pole">
                                <option value="">Shared / All Characters</option>
                            </select>
                            <input id="lodge_lore_wd_new_name" class="text_pole" type="text" placeholder="Outfit Name..." />
                            <select id="lodge_lore_wd_new_cat" class="text_pole">
                                <option value="day">day</option>
                                <option value="evening">evening</option>
                                <option value="swimwear">swimwear</option>
                                <option value="work">work</option>
                                <option value="formal">formal</option>
                                <option value="protocol">protocol</option>
                            </select>
                        </div>
                        <input id="lodge_lore_wd_new_keys" class="text_pole" type="text" placeholder="Trigger keys (comma-separated, optional)" />
                        <textarea id="lodge_lore_wd_new_desc" class="text_pole" rows="3" placeholder="Full ensemble description (Outfit, Footwear, Accessories)..."></textarea>
                        <div class="lodge-lore-builder-actions" style="justify-content: flex-start; margin-top: 2px;">
                            <button id="lodge_lore_wd_add_btn" class="menu_button" type="button">
                                <i class="fa-solid fa-plus"></i> Add Outfit
                            </button>
                            <button id="lodge_lore_wd_polish_btn" class="menu_button" type="button">
                                <i class="fa-solid fa-sparkles"></i> Polish with AI
                            </button>
                        </div>
                    </div>
                </details>

                <div id="lodge_lore_wd_status" class="lodge-lore-modal-status" style="margin-top: 6px;">Loading Apparel Catalog...</div>
                <div id="lodge_lore_wd_list" class="lodge-lore-archive-list"></div>
            </div>

            <div id="lodge_lore_pane_builder" class="lodge-lore-wardrobe-pane" style="display:none;">
                <div class="lodge-lore-wardrobe-row">
                    <select id="lodge_lore_bld_char" class="text_pole">
                        <option value="">Shared / All Characters</option>
                    </select>
                    <input id="lodge_lore_bld_name" class="text_pole" type="text" placeholder="Outfit Name (e.g., Crimson Stiletto Evening)" />
                    <select id="lodge_lore_bld_cat" class="text_pole">
                        <option value="day">day</option>
                        <option value="evening">evening</option>
                        <option value="swimwear">swimwear</option>
                        <option value="work">work</option>
                        <option value="formal">formal</option>
                    </select>
                    <label style="display:flex; align-items:center; gap:4px; font-size:0.88em;">
                        <input id="lodge_lore_bld_equip" type="checkbox" /> Equip Immediately
                    </label>
                </div>
                <div class="nexcore-boutique-import-bar" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:6px 0 8px 0;">
                    <button id="nexcore_boutique_add_item_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg> Add Item
                    </button>
                    <button id="nexcore_boutique_import_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg> Import CSV / JSON
                    </button>
                    <span style="font-size:11px;color:var(--nc-text-muted);">Add individual garments or bulk-import custom wardrobe catalogs.</span>
                </div>

                <div id="lodge_lore_bld_slots" class="lodge-lore-builder-rows"></div>

                <div class="lodge-lore-sensory-bar">
                    <label class="lodge-lore-sensory-field">
                        <span>Closure / Access:</span>
                        <select id="lodge_lore_bld_closure" class="text_pole">
                            <option value="auto">Auto-detect</option>
                            <option value="back_zipper">Back zipper</option>
                            <option value="front_buttons">Front buttons</option>
                            <option value="lace_up">Lace-up / Corset</option>
                            <option value="slip_on">Slip-on / Pullover</option>
                            <option value="wrap_tie">Wrap / Tie</option>
                            <option value="buckle_clasp">Buckle / Clasp</option>
                        </select>
                    </label>
                    <label class="lodge-lore-sensory-field">
                        <span>Movement / Feel:</span>
                        <select id="lodge_lore_bld_feel" class="text_pole">
                            <option value="auto">Auto-detect</option>
                            <option value="form_fitting">Form-fitting / Restricts stride</option>
                            <option value="flowing">Flowing / Rustles</option>
                            <option value="sheer">Sheer / Revealing</option>
                            <option value="heavy">Heavy / Structured</option>
                        </select>
                    </label>
                </div>

                <div id="lodge_lore_bld_status" class="lodge-lore-modal-status" style="margin-top: 6px;">Select pieces from any slot dropdown to assemble an ensemble.</div>
                <textarea id="lodge_lore_bld_preview" class="text_pole" rows="4" placeholder="[Current Attire - Character: Outfit Name]&#10;Outfit: ...&#10;Footwear: ...&#10;Accessories: ..."></textarea>

                <div class="lodge-lore-builder-actions nexcore-action-group" style="flex-wrap:wrap;">
                    <button id="lodge_lore_bld_clear" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/></svg> Clear All Slots
                    </button>
                    <button id="lodge_lore_bld_reset" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" title="Discard manual textarea edits and rebuild from slot dropdowns">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg> Reset from Slots
                    </button>
                    <select id="lodge_lore_bld_model_override" class="text_pole" style="width:auto;max-width:190px;color-scheme:dark;" title="Optional model override for Boutique Polish">
                        <option value="default">Polish Model</option>
                        <option value="gemini-2.5-flash">gemini-2.5-flash</option>
                        <option value="gemini-2.5-flash-lite">gemini-2.5-flash-lite</option>
                        <option value="st_active">SillyTavern Active Profile</option>
                    </select>
                    <button id="lodge_lore_bld_polish" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/></svg> Polish with AI
                    </button>
                    <button id="lodge_lore_bld_save" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg> Save to Wardrobe
                    </button>
                </div>
            </div>
        </div>
    `);

    const $tabSaved = $modal.find('#lodge_lore_tab_saved');
    const $tabBuilder = $modal.find('#lodge_lore_tab_builder');
    const $paneSaved = $modal.find('#lodge_lore_pane_saved');
    const $paneBuilder = $modal.find('#lodge_lore_pane_builder');

    const $filterChar = $modal.find('#lodge_lore_wd_filter_char');
    const $search = $modal.find('#lodge_lore_wd_search');
    const $newChar = $modal.find('#lodge_lore_wd_new_char');
    const $status = $modal.find('#lodge_lore_wd_status');
    const $list = $modal.find('#lodge_lore_wd_list');

    const $bldChar = $modal.find('#lodge_lore_bld_char');
    const $bldName = $modal.find('#lodge_lore_bld_name');
    const $bldCat = $modal.find('#lodge_lore_bld_cat');
    const $bldEquip = $modal.find('#lodge_lore_bld_equip');
    const $bldSlots = $modal.find('#lodge_lore_bld_slots');
    const $bldStatus = $modal.find('#lodge_lore_bld_status');
    const $bldClosure = $modal.find('#lodge_lore_bld_closure');
    const $bldFeel = $modal.find('#lodge_lore_bld_feel');
    const $bldPreview = $modal.find('#lodge_lore_bld_preview');

    let allCharacters = [];
    let allOutfits = [];
    let builderInitialized = false;
    let preselectApplied = false;
    let previewDirty = false;

    const selectedBySlot = {
        outerwear: null,
        dress: null,
        top: null,
        bottom: null,
        footwear: null,
        acc1: null,
        acc2: null,
        intimates: null,
    };

    const formatItemLabel = (it) => {
        const col = it.base_colour ? `[${it.base_colour}] ` : '';
        return `${col}${it.product_display_name} (${it.article_type})`;
    };

    const getCleanCharName = ($select, fallback = 'Shared') => {
        const val = $select.val();
        if (!val) return fallback;
        const found = allCharacters.find(c => Number(c.entity_id) === Number(val));
        return found?.display_name || fallback;
    };

    const extractCustomLines = (text) => {
        return String(text || '')
            .split(/\r?\n/)
            .map(l => l.trimEnd())
            .filter(l => {
                const t = l.trim();
                if (!t) return false;
                if (/^\[Current Attire\s*-/i.test(t)) return false;
                if (/^(Outfit|Footwear|Accessories|Undergarments|Intimates):/i.test(t)) return false;
                return true;
            });
    };

    const buildSlotsJsonPayload = () => {
        const accList = [selectedBySlot.acc1, selectedBySlot.acc2].filter(Boolean).map(formatItemLabel).join('; ');
        return {
            outerwear: {
                item: selectedBySlot.outerwear ? formatItemLabel(selectedBySlot.outerwear) : '',
                closure: 'closed',
                state: 'normal',
                conceals: ['top', 'dress', 'intimates'],
                visible: Boolean(selectedBySlot.outerwear),
            },
            top: {
                item: selectedBySlot.top ? formatItemLabel(selectedBySlot.top) : '',
                closure: 'closed',
                state: 'normal',
                conceals: ['intimates'],
                visible: Boolean(selectedBySlot.top) && !selectedBySlot.outerwear,
            },
            bottom: {
                item: selectedBySlot.bottom ? formatItemLabel(selectedBySlot.bottom) : '',
                closure: 'closed',
                state: 'normal',
                conceals: ['intimates'],
                visible: Boolean(selectedBySlot.bottom),
            },
            dress: {
                item: selectedBySlot.dress ? formatItemLabel(selectedBySlot.dress) : '',
                closure: 'closed',
                state: 'normal',
                conceals: ['intimates'],
                visible: Boolean(selectedBySlot.dress) && !selectedBySlot.outerwear,
            },
            footwear: {
                item: selectedBySlot.footwear ? formatItemLabel(selectedBySlot.footwear) : '',
                state: 'normal',
                visible: Boolean(selectedBySlot.footwear),
            },
            accessories: {
                item: accList,
                state: 'normal',
                visible: Boolean(accList),
            },
            intimates: {
                item: selectedBySlot.intimates ? formatItemLabel(selectedBySlot.intimates) : '',
                state: 'normal',
                visible: Boolean(selectedBySlot.intimates) && !selectedBySlot.outerwear && !selectedBySlot.top && !selectedBySlot.bottom && !selectedBySlot.dress,
            },
            _meta: {
                closureAccess: $bldClosure.val() || 'auto',
                movementFeel: $bldFeel.val() || 'auto',
            },
        };
    };

    const updateBuilderPreview = (forceReset = false) => {
        const charName = getCleanCharName($bldChar, 'Shared');
        const outfitName = $bldName.val().trim() || 'Custom Boutique Ensemble';

        const outfitParts = [];
        if (selectedBySlot.dress) outfitParts.push(formatItemLabel(selectedBySlot.dress));
        if (selectedBySlot.top) outfitParts.push(formatItemLabel(selectedBySlot.top));
        if (selectedBySlot.bottom) outfitParts.push(formatItemLabel(selectedBySlot.bottom));

        const CLOSURE_CUES = {
            back_zipper: 'back zipper closure',
            front_buttons: 'front button fastening',
            lace_up: 'lace-up corset ties',
            slip_on: 'slip-on pullover fit',
            wrap_tie: 'wrap-and-tie waist',
            buckle_clasp: 'buckle clasp fastening',
        };
        const FEEL_CUES = {
            form_fitting: 'form-fitting, restricts stride',
            flowing: 'flowing fabric that rustles',
            sheer: 'sheer, revealing finish',
            heavy: 'heavy, structured drape',
        };
        const cCue = CLOSURE_CUES[$bldClosure.val()] || '';
        const fCue = FEEL_CUES[$bldFeel.val()] || '';
        const sensoryCue = [cCue, fCue].filter(Boolean).join('; ');
        const outfitLineBase = outfitParts.join(' + ') || 'None selected';
        const outfitLine = (sensoryCue && outfitLineBase !== 'None selected')
            ? `${outfitLineBase} (${sensoryCue})`
            : outfitLineBase;

        const owStr = selectedBySlot.outerwear ? formatItemLabel(selectedBySlot.outerwear) : '';
        const intimatesStr = selectedBySlot.intimates ? formatItemLabel(selectedBySlot.intimates) : '';
        const footwearStr = selectedBySlot.footwear ? formatItemLabel(selectedBySlot.footwear) : 'None selected';
        const accList = [selectedBySlot.acc1, selectedBySlot.acc2].filter(Boolean).map(formatItemLabel);
        const accStr = accList.length > 0 ? accList.join('; ') : 'None';

        const customLines = (!forceReset && previewDirty)
            ? extractCustomLines($bldPreview.val()).filter(l => !/^(Outerwear|Undergarments|Intimates):/i.test(l.trim()))
            : [];

        const hasOuterLayers = Boolean(owStr || outfitLine !== 'None selected' || footwearStr !== 'None selected' || accStr !== 'None');
        const previewLines = [
            `[Current Attire - ${charName}: ${outfitName}]`,
            ...(owStr ? [`Outerwear: ${owStr}`] : []),
        ];
        if (hasOuterLayers || !intimatesStr) {
            previewLines.push(`Outfit: ${outfitLine}`, `Footwear: ${footwearStr}`, `Accessories: ${accStr}`);
        }
        if (intimatesStr) {
            previewLines.push(`Intimates: ${intimatesStr}`);
        }
        previewLines.push(...customLines);
        $bldPreview.val(previewLines.join('\n'));
    };

    $bldPreview.on('input', () => {
        previewDirty = true;
    });

    const SLOT_DEFS = [
        { key: 'outerwear', label: 'Outerwear', querySlot: 'outerwear', allTypeLabel: 'All Outerwear', defaultType: '' },
        { key: 'dress', label: 'Dress / Full Set', querySlot: 'dress', allTypeLabel: 'All Dresses', defaultType: '' },
        { key: 'top', label: 'Top', querySlot: 'top', allTypeLabel: 'All Tops', defaultType: '' },
        { key: 'bottom', label: 'Bottom', querySlot: 'bottom', allTypeLabel: 'All Bottoms', defaultType: '' },
        { key: 'footwear', label: 'Footwear', querySlot: 'footwear', allTypeLabel: 'All Footwear', defaultType: 'Heels' },
        { key: 'acc1', label: 'Accessory 1', querySlot: 'accessory,accessories', allTypeLabel: 'All Accessories', defaultType: '' },
        { key: 'acc2', label: 'Accessory 2', querySlot: 'accessory,accessories', allTypeLabel: 'All Accessories', defaultType: '' },
        { key: 'intimates', label: 'Intimates', title: 'Undergarments / Intimates', querySlot: 'intimates,intimate', allTypeLabel: 'All Intimates', defaultType: '' },
    ];

    const refreshCatalogAfterInsert = (catalogTotal) => {
        if (typeof catalogTotal === 'number') {
            $modal.find('#lodge_lore_boutique_total').text(catalogTotal.toLocaleString());
        }
        builderInitialized = false;
        initBuilderSlots();
    };

    $modal.find('#nexcore_boutique_add_item_btn').on('click', () => {
        $('#nexcore_boutique_add_modal').remove();
        const $ov = $(`
            <div id="nexcore_boutique_add_modal" class="nexcore-native-modal-overlay" role="dialog" aria-modal="true">
                <div class="nexcore-native-modal" style="max-width:480px;">
                    <div class="nexcore-native-modal-head">
                        <div class="nexcore-native-modal-title">Add Boutique Item</div>
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-bi-close">Close</button>
                    </div>
                    <div class="nexcore-native-modal-body" style="display:flex;flex-direction:column;gap:8px;font-size:12px;">
                        <label style="display:flex;flex-direction:column;gap:3px;">
                            <span>Item Name *</span>
                            <input id="nc_bi_name" class="text_pole" type="text" placeholder="e.g., Ranger's Weathered Wool Cloak" />
                        </label>
                        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
                            <label style="display:flex;flex-direction:column;gap:3px;">
                                <span>Slot *</span>
                                <select id="nc_bi_slot" class="text_pole">
                                    <option value="outerwear">Outerwear</option>
                                    <option value="dress">Dress / Full Set</option>
                                    <option value="top" selected>Top</option>
                                    <option value="bottom">Bottom</option>
                                    <option value="footwear">Footwear</option>
                                    <option value="accessories">Accessories</option>
                                    <option value="intimates">Undergarments / Intimates</option>
                                </select>
                            </label>
                            <label style="display:flex;flex-direction:column;gap:3px;">
                                <span>Brand / Maker</span>
                                <input id="nc_bi_brand" class="text_pole" type="text" placeholder="e.g., Rivendell / Custom" />
                            </label>
                        </div>
                        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
                            <label style="display:flex;flex-direction:column;gap:3px;">
                                <span>Color</span>
                                <input id="nc_bi_color" class="text_pole" type="text" placeholder="e.g., Forest Green" />
                            </label>
                            <label style="display:flex;flex-direction:column;gap:3px;">
                                <span>Style Tag / Type</span>
                                <input id="nc_bi_style" class="text_pole" type="text" placeholder="e.g., Cloak / Tunic / Boots" />
                            </label>
                        </div>
                        <label style="display:flex;flex-direction:column;gap:3px;">
                            <span>Description (Optional)</span>
                            <textarea id="nc_bi_desc" class="text_pole" rows="2" placeholder="Material, cut, closure, or visual notes..."></textarea>
                        </label>
                        <div id="nc_bi_err" style="color:var(--nc-danger);display:none;"></div>
                    </div>
                    <div class="nexcore-native-modal-foot" style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-bi-close">Cancel</button>
                        <button type="button" id="nc_bi_save" class="menu_button nexcore-action-btn nexcore-action-btn--primary">Save Item</button>
                    </div>
                </div>
            </div>
        `);
        appendTopLayerOverlay($ov);
        $ov.find('#nc_bi_name').trigger('focus');
        const closeBi = () => { $(document).off('keydown.ncBi'); $ov.remove(); };
        $ov.find('.nc-bi-close').on('click', closeBi);
        $ov.on('click', (e) => { if (e.target === $ov[0]) closeBi(); });
        $(document).on('keydown.ncBi', (e) => { if (e.key === 'Escape') closeBi(); });
        $ov.find('#nc_bi_save').on('click', async () => {
            const item_name = $ov.find('#nc_bi_name').val().trim();
            if (!item_name) {
                $ov.find('#nc_bi_err').text('Item Name is required.').show();
                return;
            }
            const $btn = $ov.find('#nc_bi_save').prop('disabled', true);
            try {
                const res = await fetch(`${API_BASE}/boutique/items`, {
                    method: 'POST',
                    headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        item_name,
                        slot: $ov.find('#nc_bi_slot').val(),
                        brand: $ov.find('#nc_bi_brand').val().trim(),
                        color: $ov.find('#nc_bi_color').val().trim(),
                        style_tag: $ov.find('#nc_bi_style').val().trim(),
                        description: $ov.find('#nc_bi_desc').val().trim(),
                    }),
                });
                const data = await res.json();
                if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
                refreshCatalogAfterInsert(data.catalog_total);
                toastr.success(`Added "${item_name}" to Boutique catalog.`);
                closeBi();
            } catch (err) {
                $ov.find('#nc_bi_err').text(err.message).show();
                $btn.prop('disabled', false);
            }
        });
    });

    $modal.find('#nexcore_boutique_import_btn').on('click', () => {
        $('#nexcore_boutique_import_modal').remove();
        const sampleCsv = [
            'item_name,slot,brand,color,style_tag,description',
            "Ranger's Weathered Wool Cloak,outerwear,Gondor Outfitters,Forest Green,Cloak,Heavy oiled wool hooded travel cloak with brass clasp",
            'Linen Field Tunic,top,Shire Looms,Oatmeal,Tunic,Breathable woven linen tunic with laced collar',
            'Reinforced Riding Trousers,bottom,Rohan Leatherworks,Charcoal,Trousers,Supple riding breeches with reinforced inner seams',
            'Hobnailed Leather Boots,footwear,Bree Cobblers,Dark Brown,Boots,Mid-calf lace-up leather boots built for rough trails',
        ].join('\n');
        const sampleJson = JSON.stringify([
            {
                item_name: "Ranger's Weathered Wool Cloak",
                slot: 'outerwear',
                brand: 'Gondor Outfitters',
                color: 'Forest Green',
                style_tag: 'Cloak',
                description: 'Heavy oiled wool hooded travel cloak with brass clasp',
            },
            {
                item_name: 'Linen Field Tunic',
                slot: 'top',
                brand: 'Shire Looms',
                color: 'Oatmeal',
                style_tag: 'Tunic',
                description: 'Breathable woven linen tunic with laced collar',
            },
        ], null, 2);

        const triggerDownload = (filename, mime, content) => {
            const blob = new Blob([content], { type: mime });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        };

        const parseCsvRows = (text) => {
            const lines = String(text || '').split(/\r?\n/).filter(l => l.trim());
            if (lines.length < 2) return [];
            const splitLine = (line) => {
                const out = [];
                let cur = '';
                let inQ = false;
                for (let i = 0; i < line.length; i++) {
                    const ch = line[i];
                    if (ch === '"') {
                        if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
                        else inQ = !inQ;
                    } else if (ch === ',' && !inQ) {
                        out.push(cur.trim());
                        cur = '';
                    } else {
                        cur += ch;
                    }
                }
                out.push(cur.trim());
                return out;
            };
            const headers = splitLine(lines[0]).map(h => h.toLowerCase().trim());
            return lines.slice(1).map(line => {
                const vals = splitLine(line);
                const obj = {};
                headers.forEach((h, idx) => { obj[h] = vals[idx] ?? ''; });
                return obj;
            });
        };

        const $ov = $(`
            <div id="nexcore_boutique_import_modal" class="nexcore-native-modal-overlay" role="dialog" aria-modal="true">
                <div class="nexcore-native-modal" style="max-width:520px;">
                    <div class="nexcore-native-modal-head">
                        <div class="nexcore-native-modal-title">Import Boutique Items (CSV / JSON)</div>
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-imp-close">Close</button>
                    </div>
                    <div class="nexcore-native-modal-body" style="display:flex;flex-direction:column;gap:10px;font-size:12px;">
                        <div style="color:var(--nc-text-muted);">Required columns/fields: <code>item_name, slot, brand, color, style_tag, description</code>.</div>
                        <div style="display:flex;gap:8px;flex-wrap:wrap;">
                            <button type="button" id="nc_imp_dl_csv" class="menu_button nexcore-action-btn nexcore-action-btn--secondary">Download Sample CSV</button>
                            <button type="button" id="nc_imp_dl_json" class="menu_button nexcore-action-btn nexcore-action-btn--secondary">Download Sample JSON</button>
                        </div>
                        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 12px;border:1px dashed var(--nc-border-strong);border-radius:8px;background:var(--nc-bg-input);">
                            <input id="nc_imp_file" type="file" accept=".csv,.json,text/csv,application/json" style="display:none;" />
                            <button type="button" id="nc_imp_browse" class="menu_button nexcore-action-btn nexcore-action-btn--secondary">
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg> Browse CSV / JSON File...
                            </button>
                            <span id="nc_imp_file_badge" style="font-size:12px;color:var(--nc-text-muted);word-break:break-word;">No file chosen</span>
                        </div>
                        <div id="nc_imp_status" style="color:var(--nc-text);"></div>
                    </div>
                    <div class="nexcore-native-modal-foot" style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary nc-imp-close">Cancel</button>
                        <button type="button" id="nc_imp_run" class="menu_button nexcore-action-btn nexcore-action-btn--primary">Import Items</button>
                    </div>
                </div>
            </div>
        `);
        appendTopLayerOverlay($ov);
        const closeImp = () => { $(document).off('keydown.ncImp'); $ov.remove(); };
        $ov.find('.nc-imp-close').on('click', closeImp);
        $ov.on('click', (e) => { if (e.target === $ov[0]) closeImp(); });
        $(document).on('keydown.ncImp', (e) => { if (e.key === 'Escape') closeImp(); });
        $ov.find('#nc_imp_dl_csv').on('click', () => triggerDownload('nexcore_boutique_sample.csv', 'text/csv;charset=utf-8', sampleCsv));
        $ov.find('#nc_imp_dl_json').on('click', () => triggerDownload('nexcore_boutique_sample.json', 'application/json;charset=utf-8', sampleJson));
        const $fileInput = $ov.find('#nc_imp_file');
        const $fileBadge = $ov.find('#nc_imp_file_badge');
        let cachedParsedItems = null;
        $ov.find('#nc_imp_browse').on('click', () => {
            if ($fileInput[0]) $fileInput[0].click();
        });
        const inferBoutiqueSlot = (itemName, styleTag, desc, rawUrl = '') => {
            const hay = `${itemName} ${rawUrl} ${styleTag} ${desc}`.toLowerCase();
            if (/\b(panty|panties|thong|brief|briefs|bikini|cheeky|cheekini|shortie|boyshort|garter|lingerie|bra|bralette|corset|bustier|teddy|babydoll|chemise|slip|bodysuit|shaper|shapewear|stockings|hosiery)\b/i.test(hay)) return 'intimates';
            if (/\b(heel|heels|stiletto|stilettos|boot|boots|bootie|pump|pumps|sandal|sandals|shoe|shoes|sneaker|loafer|flat|flats|mule|wedge|platform)\b/i.test(hay)) return 'footwear';
            if (/\b(jacket|coat|blazer|trench|cardigan|cape|cloak|poncho|parka|vest|shawl|wrap|bolero|hoodie|sweater)\b/i.test(hay)) return 'outerwear';
            if (/\b(dress|gown|sundress|minidress|maxidress|romper|jumpsuit|catsuit|robe|kimono)\b/i.test(hay)) return 'dress';
            if (/\b(skirt|miniskirt|pants|trousers|jeans|denim|leggings|shorts|culottes|slacks|joggers)\b/i.test(hay)) return 'bottom';
            if (/\b(necklace|choker|earring|earrings|bracelet|ring|belt|hat|cap|gloves|scarf|sunglasses|glasses|bag|purse|clutch|handbag|tiara|crown|watch)\b/i.test(hay)) return 'accessories';
            if (/\b(top|shirt|blouse|tee|t-shirt|tank|camisole|cami|crop|tube|halter|tunic|polo|henley)\b/i.test(hay)) return 'top';
            return 'top';
        };

        const mapRetailImportRow = (raw = {}) => {
            const item_name = String(raw.item_name || raw.name || raw.title || raw.productName || raw.product_display_name || '').trim();
            if (!item_name) return null;
            const brand = String(raw.brand || raw.family || raw.designer || raw.vendor || '').trim();
            const color = String(raw.color || raw.base_colour || raw.colour || '').trim();
            const style_tag = String(raw.style_tag || raw.genericLabel || raw.article_type || raw.category || raw.type || '').trim();
            const description = String(raw.description || raw.collectionShortDescription || (raw.price ? `${item_name} (${raw.price})` : '') || '').trim();
            const knownSlots = new Set(['outerwear', 'dress', 'top', 'bottom', 'footwear', 'accessories', 'intimates']);
            const rawSlot = String(raw.slot || raw.slot_group || '').trim().toLowerCase();
            const slot = knownSlots.has(rawSlot) ? rawSlot : inferBoutiqueSlot(item_name, style_tag, description, raw.url || '');
            return { item_name, slot, brand, color, style_tag, description };
        };

        const parseImportPayload = (fileName, rawText) => {
            let rawArr = [];
            if (fileName.toLowerCase().endsWith('.json') || rawText.trim().startsWith('[') || rawText.trim().startsWith('{')) {
                const parsed = JSON.parse(rawText);
                rawArr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : []);
            } else {
                rawArr = parseCsvRows(rawText);
            }
            return rawArr.map(mapRetailImportRow).filter(Boolean);
        };

        $fileInput.on('change', async () => {
            const file = $fileInput[0]?.files?.[0];
            cachedParsedItems = null;
            if (!file) {
                $fileBadge.text('No file chosen').css('color', '#94a3b8');
                return;
            }
            try {
                const rawText = await file.text();
                const items = parseImportPayload(file.name, rawText);
                cachedParsedItems = items;
                $fileBadge.text(`Selected: ${file.name} (${items.length} item${items.length === 1 ? '' : 's'} ready)`).css('color', items.length > 0 ? '#38bdf8' : '#fbbf24');
                $ov.find('#nc_imp_status').text('');
            } catch (err) {
                $fileBadge.text(`Error reading ${file.name}: ${err.message}`).css('color', '#f87171');
            }
        });

        $ov.find('#nc_imp_run').on('click', async () => {
            const file = $ov.find('#nc_imp_file')[0]?.files?.[0];
            const $st = $ov.find('#nc_imp_status');
            if (!file) {
                $st.text('Please choose a .csv or .json file first.').css('color', '#f87171');
                return;
            }
            const $btn = $ov.find('#nc_imp_run').prop('disabled', true);
            $st.text('Parsing & importing...').css('color', '#38bdf8');
            try {
                let items = cachedParsedItems;
                if (!Array.isArray(items)) {
                    const rawText = await file.text();
                    items = parseImportPayload(file.name, rawText);
                }
                if (items.length === 0) throw new Error('No valid items found in file.');
                const res = await fetch(`${API_BASE}/boutique/items/import`, {
                    method: 'POST',
                    headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({ items }),
                });
                const data = await res.json();
                if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
                refreshCatalogAfterInsert(data.catalog_total);
                toastr.success(`Imported ${data.inserted} item(s) (${data.skipped} skipped as duplicates).`);
                closeImp();
            } catch (err) {
                $st.text(`Import failed: ${err.message}`).css('color', '#f87171');
                $btn.prop('disabled', false);
            }
        });
    });

    const initBuilderSlots = () => {
        if (builderInitialized) return;
        builderInitialized = true;
        $bldSlots.empty();

        for (const def of SLOT_DEFS) {
            const $row = $(`
                <div class="lodge-lore-slot-row" data-slot="${def.key}">
                    <div class="lodge-lore-slot-filters">
                        <span class="lodge-lore-slot-label" title="${escapeHtml(def.title || def.label)}">${escapeHtml(def.label)}</span>
                        <select class="text_pole lodge-lore-slot-art"><option value="">${escapeHtml(def.allTypeLabel)}</option></select>
                        <select class="text_pole lodge-lore-slot-brand"><option value="">All Brands</option></select>
                        <select class="text_pole lodge-lore-slot-col"><option value="">All Colours</option></select>
                        <input type="text" class="text_pole lodge-lore-slot-q" placeholder="Keyword..." />
                    </div>
                    <div class="lodge-lore-slot-picker-bar">
                        <select class="text_pole lodge-lore-slot-picker"><option value="">-- Select ${escapeHtml(def.label)} (0 matches) --</option></select>
                        <button type="button" class="menu_button lodge-lore-mini-btn lodge-lore-slot-shuffle" title="Load a random slice of 250 matching items">🎲 Shuffle</button>
                        <button type="button" class="menu_button lodge-lore-mini-btn lodge-lore-slot-prev" disabled title="Previous 250 items">◀ Prev 250</button>
                        <button type="button" class="menu_button lodge-lore-mini-btn lodge-lore-slot-next" disabled title="Next 250 items">Next 250 ▶</button>
                        <span class="lodge-lore-slot-count">0 matches</span>
                    </div>
                </div>
            `);

            const $art = $row.find('.lodge-lore-slot-art');
            const $brand = $row.find('.lodge-lore-slot-brand');
            const $col = $row.find('.lodge-lore-slot-col');
            const $q = $row.find('.lodge-lore-slot-q');
            const $picker = $row.find('.lodge-lore-slot-picker');
            const $shuffleBtn = $row.find('.lodge-lore-slot-shuffle');
            const $prevBtn = $row.find('.lodge-lore-slot-prev');
            const $nextBtn = $row.find('.lodge-lore-slot-next');
            const $countBadge = $row.find('.lodge-lore-slot-count');
            let filtersLoaded = false;
            let loadedItems = [];
            let currentOffset = 0;
            let currentTotal = 0;
            const PAGE_LIMIT = 250;

            const loadSlot = async ({ offset = 0, shuffle = false } = {}) => {
                const selectedType = filtersLoaded ? $art.val() : def.defaultType;
                const params = new URLSearchParams({
                    slot: def.querySlot,
                    articleType: selectedType || '',
                    brand: $brand.val() || '',
                    colour: $col.val() || '',
                    q: $q.val().trim(),
                    limit: String(PAGE_LIMIT),
                    offset: String(Math.max(0, offset)),
                    shuffle: shuffle ? '1' : '0',
                    facets: filtersLoaded ? '0' : '1',
                });
                try {
                    const res = await fetch(`${API_BASE}/boutique/items?${params.toString()}`, {
                        headers: context.getRequestHeaders(),
                    });
                    const data = await res.json();
                    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
                    const catalogTotal = data.catalog_total ?? data.total_items;
                    if (typeof catalogTotal === 'number') {
                        $modal.find('#lodge_lore_boutique_total').text(catalogTotal.toLocaleString());
                    }

                    if (!filtersLoaded) {
                        filtersLoaded = true;
                        for (const a of data.articleTypes || []) {
                            const sel = def.defaultType && a.article_type === def.defaultType ? 'selected' : '';
                            $art.append(`<option value="${escapeHtml(a.article_type)}" ${sel}>${escapeHtml(a.article_type)} (${a.count})</option>`);
                        }
                        for (const b of data.brands || []) {
                            $brand.append(`<option value="${escapeHtml(b.brand)}">${escapeHtml(b.brand)} (${b.count})</option>`);
                        }
                        for (const c of data.colours || []) {
                            $col.append(`<option value="${escapeHtml(c.base_colour)}">${escapeHtml(c.base_colour)} (${c.count})</option>`);
                        }
                    }

                    loadedItems = data.items || [];
                    currentOffset = Number(data.offset || 0);
                    currentTotal = typeof data.total_matches === 'number' ? data.total_matches : (typeof data.total === 'number' ? data.total : loadedItems.length);
                    const startIdx = loadedItems.length > 0 ? currentOffset + 1 : 0;
                    const endIdx = currentOffset + loadedItems.length;
                    const matchLabel = currentTotal > 0
                        ? `Showing ${startIdx.toLocaleString()}–${endIdx.toLocaleString()} of ${currentTotal.toLocaleString()} matches`
                        : '0 matches';

                    $countBadge.text(matchLabel);
                    $prevBtn.prop('disabled', currentOffset <= 0);
                    $nextBtn.prop('disabled', endIdx >= currentTotal);

                    const currentSelectedId = selectedBySlot[def.key]?.item_id;
                    $picker.empty().append(`<option value="">-- Select ${escapeHtml(def.label)} (${matchLabel}) --</option>`);
                    for (const item of loadedItems) {
                        const sel = Number(currentSelectedId) === Number(item.item_id) ? 'selected' : '';
                        $picker.append(`<option value="${item.item_id}" ${sel}>${escapeHtml(formatItemLabel(item))}</option>`);
                    }
                } catch (err) {
                    $picker.empty().append(`<option value="">Error: ${escapeHtml(err.message)}</option>`);
                    $countBadge.text('Error');
                }
            };

            let tmr = null;
            $q.on('input', () => { clearTimeout(tmr); tmr = setTimeout(() => loadSlot({ offset: 0, shuffle: false }), 250); });
            $art.on('change', () => loadSlot({ offset: 0, shuffle: false }));
            $brand.on('change', () => loadSlot({ offset: 0, shuffle: false }));
            $col.on('change', () => loadSlot({ offset: 0, shuffle: false }));
            $shuffleBtn.on('click', () => loadSlot({ offset: 0, shuffle: true }));
            $prevBtn.on('click', () => loadSlot({ offset: Math.max(0, currentOffset - PAGE_LIMIT), shuffle: false }));
            $nextBtn.on('click', () => loadSlot({ offset: currentOffset + PAGE_LIMIT, shuffle: false }));
            const syncExclusionMasks = () => {
                const hasDress = Boolean(selectedBySlot.dress);
                for (const lockedKey of ['top', 'bottom']) {
                    const $lockedRow = $bldSlots.find(`.lodge-lore-slot-row[data-slot="${lockedKey}"]`);
                    $lockedRow.toggleClass('is-slot-locked', hasDress);
                    $lockedRow.find('select, input, button').prop('disabled', hasDress);
                    $lockedRow.find('.lodge-lore-slot-label').attr('title', hasDress ? 'Locked while Dress / Full Set is selected' : lockedKey);
                }
            };

            $picker.on('change', function () {
                const id = Number($(this).val());
                selectedBySlot[def.key] = id ? (loadedItems.find(x => Number(x.item_id) === id) || null) : null;
                if (def.key === 'dress' && selectedBySlot.dress) {
                    selectedBySlot.top = null;
                    selectedBySlot.bottom = null;
                    $bldSlots.find('.lodge-lore-slot-row[data-slot="top"] .lodge-lore-slot-picker').val('');
                    $bldSlots.find('.lodge-lore-slot-row[data-slot="bottom"] .lodge-lore-slot-picker').val('');
                } else if ((def.key === 'top' || def.key === 'bottom') && selectedBySlot[def.key]) {
                    selectedBySlot.dress = null;
                    $bldSlots.find('.lodge-lore-slot-row[data-slot="dress"] .lodge-lore-slot-picker').val('');
                }
                syncExclusionMasks();
                updateBuilderPreview();
            });

            $bldSlots.append($row);
            loadSlot({ offset: 0, shuffle: false });
        }
        updateBuilderPreview();
    };

    $modal.find('#lodge_lore_bld_clear').on('click', () => {
        for (const k of Object.keys(selectedBySlot)) {
            selectedBySlot[k] = null;
        }
        previewDirty = false;
        $bldSlots.find('.lodge-lore-slot-picker').val('');
        $bldSlots.find('.lodge-lore-slot-row').removeClass('is-slot-locked').find('select, input, button').prop('disabled', false);
        updateBuilderPreview(true);
        $bldStatus.text('Cleared all slot selections.');
    });

    $modal.find('#lodge_lore_bld_reset').on('click', () => {
        previewDirty = false;
        updateBuilderPreview(true);
        $bldStatus.text('Reset preview from current slot selections.');
    });

    $tabSaved.on('click', () => {
        $tabSaved.addClass('active');
        $tabBuilder.removeClass('active');
        $paneSaved.show();
        $paneBuilder.hide();
    });

    $tabBuilder.on('click', () => {
        $tabBuilder.addClass('active');
        $tabSaved.removeClass('active');
        $paneBuilder.show();
        $paneSaved.hide();
        initBuilderSlots();
    });

    $bldChar.on('change', updateBuilderPreview);
    $bldName.on('input', updateBuilderPreview);
    $bldClosure.on('change', () => updateBuilderPreview(false));
    $bldFeel.on('change', () => updateBuilderPreview(false));

    const getCharacterPersonaSnippet = (charName) => {
        const estateName = getActiveEstateDisplayName();
        if (!charName || charName === 'Shared' || charName === estateName || charName === 'Default World') return '';
        const ch = (context.characters || []).find(
            c => String(c?.name || '').toLowerCase() === charName.toLowerCase(),
        );
        if (!ch) return '';
        return String(ch.description || ch.personality || '').slice(0, 600);
    };

    $modal.find('#lodge_lore_bld_polish').on('click', async () => {
        if (typeof context.generateRaw !== 'function') {
            $bldStatus.text('generateRaw is unavailable.');
            return;
        }
        let currentDraft = $bldPreview.val().trim();
        if (!currentDraft) {
            updateBuilderPreview(true);
            currentDraft = $bldPreview.val().trim();
        }
        if (!currentDraft) return;
        const estateName = getActiveEstateDisplayName();
        const charName = getCleanCharName($bldChar, estateName);
        const occasion = $bldCat.val() || 'day';
        const personaSnippet = getCharacterPersonaSnippet(charName);
        const $btn = $modal.find('#lodge_lore_bld_polish').prop('disabled', true);
        $bldStatus.html('<i class="fa-solid fa-spinner fa-spin"></i> Polishing ensemble description with AI...');
        try {
            const closureLabel = $bldClosure.val() !== 'auto' ? $bldClosure.find('option:selected').text() : 'Auto-detect';
            const feelLabel = $bldFeel.val() !== 'auto' ? $bldFeel.find('option:selected').text() : 'Auto-detect';
            const polishSys = `You polish outfit drafts for ${estateName} into cohesive, sensory-rich RPG attire blocks with zero markdown bolding (**), zero asterisks, and zero bullet lists. Enforce a strict ~90-140 word total cap. Treat the user's current_draft as the authoritative source of truth.`;
            const polishPrompt = [
                `Polish the following outfit description for ${charName} (${estateName}, occasion: ${occasion}) into a crisp, sensory-rich RPG attire block.`,
                `SENSORY & REMOVAL MECHANICS: Weave fabric texture, sheerness/finish, and a crisp 3-6 word removal/movement cue (Closure/Access: ${closureLabel}; Movement/Feel: ${feelLabel}) naturally into the Outfit: line. Keep the ENTIRE output between 90 and 140 words.`,
                `CRITICAL: Preserve every user-specified color override, quantity, item name, and custom line (such as Collar or Outerwear) with 100% fidelity—do NOT revert colors or drop custom lines.`,
                personaSnippet ? `Character Role & Physique Context:\n${personaSnippet}` : '',
                `Strict formatting rules:\n- Plain prose only (no ** markdown, asterisks, or bullet lists).\n- Preserve the exact structure:\n[Current Attire - ${charName}: <Outfit Name>]\n(Outerwear: ... if present)\nOutfit: ...\n(Intimates: ... if present)\nFootwear: ...\nAccessories: ...`,
                `Authoritative Current Draft:\n${currentDraft}`,
            ].filter(Boolean).join('\n\n');
            const modelOverride = $modal.find('#lodge_lore_bld_model_override').val() || 'default';
            let polished = '';
            if (modelOverride === 'st_active' && typeof context.generateRaw === 'function') {
                polished = await runUnthrottledQuietPrompt({
                    systemPrompt: polishSys,
                    responseLength: 420,
                    trimNames: false,
                    prompt: polishPrompt,
                }, 420);
            } else {
                const pRes = await fetch(`${API_BASE}/boutique/polish`, {
                    method: 'POST',
                    headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        systemPrompt: polishSys,
                        prompt: polishPrompt,
                        overrideModel: modelOverride,
                    }),
                });
                const pData = await pRes.json();
                if (!pRes.ok || !pData.ok) throw new Error(pData.error || `HTTP ${pRes.status}`);
                polished = pData.polished || '';
            }
            $bldPreview.val(String(polished || '').replace(/\*\*/g, '').trim());
            previewDirty = true;
            $bldStatus.text('Polished ensemble ready. Review and click Save to Wardrobe.');
        } catch (err) {
            $bldStatus.text(`Polish failed: ${err.message}`);
        } finally {
            $btn.prop('disabled', false);
        }
    });

    $modal.find('#lodge_lore_bld_save').on('click', async () => {
        const outfitName = $bldName.val().trim();
        let outfitDesc = $bldPreview.val().trim();
        const entityId = $bldChar.val() || null;
        const hasAnySlot = Object.values(selectedBySlot).some(Boolean);
        if (!outfitDesc && hasAnySlot) {
            updateBuilderPreview(true);
            outfitDesc = $bldPreview.val().trim();
        }
        if (!outfitName || (!outfitDesc && !hasAnySlot)) {
            $bldStatus.text('Enter an Outfit Name and select at least one piece first.');
            return;
        }
        try {
            const res = await fetch(`${API_BASE}/wardrobe`, {
                method: 'POST',
                headers: context.getRequestHeaders(),
                body: JSON.stringify({
                    entity_id: entityId,
                    outfit_name: outfitName,
                    category: $bldCat.val(),
                    outfit_description: outfitDesc,
                    slots_json: buildSlotsJsonPayload(),
                }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            allOutfits.unshift(data.outfit);
            refreshWardrobeCharDropdowns();
            if (!preselectApplied && targetCharacterName) {
                preselectApplied = true;
                const tLower = targetCharacterName.toLowerCase();
                const matchedChar = allCharacters.find(c => String(c.display_name || '').trim().toLowerCase() === tLower)
                    || allCharacters.find(c => String(c.display_name || '').trim().toLowerCase().includes(tLower));
                if (matchedChar) {
                    const eidStr = String(matchedChar.entity_id);
                    $filterChar.val(eidStr);
                    $newChar.val(eidStr);
                    $bldChar.val(eidStr);
                }
            }
            renderList();

            if ($bldEquip.is(':checked') && entityId) {
                await updateLodgeState({
                    entityId: Number(entityId),
                    outfitId: data.outfit.outfit_id,
                    wearing: '',
                });
                $bldStatus.text(`Saved "${outfitName}" (#${data.outfit.outfit_id}) and equipped immediately!`);
            } else {
                $bldStatus.text(`Saved "${outfitName}" (#${data.outfit.outfit_id}) to Wardrobe!`);
            }
        } catch (err) {
            $bldStatus.text(`Save failed: ${err.message}`);
        }
    });

    const computeOutfitCounts = () => {
        const counts = new Map();
        let sharedCount = 0;
        let total = 0;
        for (const o of allOutfits) {
            if (o.is_active === 0) continue;
            total++;
            if (o.entity_id === null || o.entity_id === undefined) {
                sharedCount++;
            } else {
                const eid = Number(o.entity_id);
                counts.set(eid, (counts.get(eid) || 0) + 1);
            }
        }
        return { counts, sharedCount, total };
    };

    const buildCharOptions = (selectedId) => {
        const { counts, sharedCount } = computeOutfitCounts();
        return [`<option value="">Shared / All Characters (${sharedCount})</option>`]
            .concat(allCharacters.map(c => {
                const cnt = counts.get(Number(c.entity_id)) || 0;
                return `<option value="${c.entity_id}" ${Number(selectedId) === Number(c.entity_id) ? 'selected' : ''}>${escapeHtml(c.display_name)} (${cnt})</option>`;
            }))
            .join('');
    };

    const refreshWardrobeCharDropdowns = () => {
        const { counts, sharedCount, total } = computeOutfitCounts();
        const prevFilter = $filterChar.val();
        const prevNew = $newChar.val();
        const prevBld = $bldChar.val();

        $filterChar.empty()
            .append(`<option value="">All Characters (${total})</option>`)
            .append(`<option value="__shared__">Shared / All Characters (${sharedCount})</option>`);
        for (const c of allCharacters) {
            const cnt = counts.get(Number(c.entity_id)) || 0;
            $filterChar.append(`<option value="${c.entity_id}">${escapeHtml(c.display_name)} (${cnt})</option>`);
        }
        if (prevFilter !== undefined && prevFilter !== null) {
            $filterChar.val(prevFilter);
        }

        $newChar.html(buildCharOptions(prevNew));
        $bldChar.html(buildCharOptions(prevBld));
    };

    const renderList = () => {
        const charFilter = $filterChar.val();
        const q = $search.val().trim().toLowerCase();

        const filtered = allOutfits.filter(o => {
            if (charFilter === '__shared__' && o.entity_id !== null) return false;
            if (charFilter && charFilter !== '__shared__' && Number(o.entity_id) !== Number(charFilter)) return false;
            if (!q) return true;
            const hay = `${o.outfit_name} ${o.category} ${o.character_name || ''} ${o.outfit_description} ${o.trigger_keys || ''}`.toLowerCase();
            return hay.includes(q);
        });

        $status.text(`Showing ${filtered.length} of ${allOutfits.length} outfit(s).`);
        $list.empty();
        if (filtered.length === 0) {
            $list.append('<div class="lodge-lore-modal-status">No outfits match the current filter.</div>');
            return;
        }

        const categories = ['day', 'evening', 'swimwear', 'work', 'formal', 'protocol', 'general'];
        for (const o of filtered) {
            const catOpts = categories.map(c => `<option value="${c}" ${o.category === c ? 'selected' : ''}>${c}</option>`).join('');
            const $card = $(`
                <div class="lodge-lore-wardrobe-card" data-outfit-id="${o.outfit_id}">
                    <div class="lodge-lore-wardrobe-row">
                        <select class="text_pole lodge-lore-wd-char">${buildCharOptions(o.entity_id)}</select>
                        <input type="text" class="text_pole lodge-lore-wd-name" value="${escapeHtml(o.outfit_name)}" />
                        <select class="text_pole lodge-lore-wd-cat">${catOpts}</select>
                    </div>
                    <input type="text" class="text_pole lodge-lore-wd-keys" value="${escapeHtml(o.trigger_keys || '')}" placeholder="Trigger keys..." />
                    <textarea class="text_pole lodge-lore-wd-desc" rows="3">${escapeHtml(o.outfit_description || '')}</textarea>
                    <div class="lodge-lore-actions nexcore-action-group" style="flex-wrap:wrap;">
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--primary lodge-lore-wd-save"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg> Save</button>
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--secondary lodge-lore-wd-edit"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg> Edit</button>
                        <button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--danger lodge-lore-wd-del"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg> Delete</button>
                        <span class="lodge-lore-row-saved" style="display:none;">Saved</span>
                    </div>
                </div>
            `);

            $card.find('.lodge-lore-wd-edit').on('click', () => {
                const $desc = $card.find('.lodge-lore-wd-desc');
                $desc.attr('rows', Number($desc.attr('rows')) > 3 ? '3' : '6');
                $card.find('.lodge-lore-wd-name').trigger('focus').trigger('select');
            });

            $card.find('.lodge-lore-wd-save').on('click', async () => {
                try {
                    const res = await fetch(`${API_BASE}/wardrobe/${o.outfit_id}`, {
                        method: 'PATCH',
                        headers: context.getRequestHeaders(),
                        body: JSON.stringify({
                            entity_id: $card.find('.lodge-lore-wd-char').val() || null,
                            outfit_name: $card.find('.lodge-lore-wd-name').val().trim(),
                            category: $card.find('.lodge-lore-wd-cat').val(),
                            trigger_keys: $card.find('.lodge-lore-wd-keys').val().trim(),
                            outfit_description: $card.find('.lodge-lore-wd-desc').val().trim(),
                        }),
                    });
                    const data = await res.json();
                    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
                    const catalogTotal = data.catalog_total ?? data.total_items;
                    if (typeof catalogTotal === 'number') {
                        $modal.find('#lodge_lore_boutique_total').text(catalogTotal.toLocaleString());
                    }
                    Object.assign(o, data.outfit);
                    refreshWardrobeCharDropdowns();
                    renderList();
                    if (typeof toastr !== 'undefined') {
                        toastr.success(`Saved outfit "${o.outfit_name}".`);
                    }
                } catch (err) {
                    $status.text(`Save failed: ${err.message}`);
                    if (typeof toastr !== 'undefined') toastr.error(`Save failed: ${err.message}`);
                }
            });

            $card.find('.lodge-lore-wd-del').on('click', async () => {
                if (!confirm(`Delete outfit "${o.outfit_name}"?`)) return;
                try {
                    const res = await fetch(`${API_BASE}/wardrobe/${o.outfit_id}`, {
                        method: 'DELETE',
                        headers: context.getRequestHeaders(),
                    });
                    const data = await res.json();
                    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
                    const catalogTotal = data.catalog_total ?? data.total_items;
                    if (typeof catalogTotal === 'number') {
                        $modal.find('#lodge_lore_boutique_total').text(catalogTotal.toLocaleString());
                    }
                    allOutfits = allOutfits.filter(x => Number(x.outfit_id) !== Number(o.outfit_id));
                    refreshWardrobeCharDropdowns();
                    renderList();
                    if (typeof toastr !== 'undefined') {
                        toastr.success(`Deleted outfit "${o.outfit_name}".`);
                    }
                } catch (err) {
                    $status.text(`Delete failed: ${err.message}`);
                    if (typeof toastr !== 'undefined') toastr.error(`Delete failed: ${err.message}`);
                }
            });

            $list.append($card);
        }
    };

    const loadAll = async () => {
        $status.text('Loading Apparel Catalog...');
        try {
            const activeRealm = getActiveRealm();
            const charUrl = (activeRealm && activeRealm !== 'auto' && activeRealm !== 'all')
                ? `${API_BASE}/state?realm=${encodeURIComponent(activeRealm)}`
                : `${API_BASE}/growth/characters`;
            const [charRes, wdRes] = await Promise.all([
                fetch(charUrl, { headers: context.getRequestHeaders() }),
                fetch(`${API_BASE}/wardrobe`, { headers: context.getRequestHeaders() }),
            ]);
            const charData = await charRes.json();
            const wdData = await wdRes.json();
            allCharacters = charData.characters || [];
            allOutfits = wdData.outfits || [];
            if (typeof wdData.catalog_total === 'number') {
                $modal.find('#lodge_lore_boutique_total').text(wdData.catalog_total.toLocaleString());
            }

            refreshWardrobeCharDropdowns();
            if (!preselectApplied && targetCharacterName) {
                preselectApplied = true;
                const tLower = targetCharacterName.toLowerCase();
                const matchedChar = allCharacters.find(c => String(c.display_name || '').trim().toLowerCase() === tLower)
                    || allCharacters.find(c => String(c.display_name || '').trim().toLowerCase().includes(tLower));
                if (matchedChar) {
                    const eidStr = String(matchedChar.entity_id);
                    $filterChar.val(eidStr);
                    $newChar.val(eidStr);
                    $bldChar.val(eidStr);
                }
            }
            renderList();
        } catch (err) {
            $status.text(`Load failed: ${err.message}`);
        }
    };

    $modal.find('#lodge_lore_wd_add_btn').on('click', async () => {
        const outfitName = $modal.find('#lodge_lore_wd_new_name').val().trim();
        const outfitDesc = $modal.find('#lodge_lore_wd_new_desc').val().trim();
        if (!outfitName || !outfitDesc) {
            $status.text('Outfit Name and Outfit Description are required.');
            return;
        }
        try {
            const res = await fetch(`${API_BASE}/wardrobe`, {
                method: 'POST',
                headers: context.getRequestHeaders(),
                body: JSON.stringify({
                    entity_id: $newChar.val() || null,
                    outfit_name: outfitName,
                    category: $modal.find('#lodge_lore_wd_new_cat').val(),
                    trigger_keys: $modal.find('#lodge_lore_wd_new_keys').val().trim(),
                    outfit_description: outfitDesc,
                }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            allOutfits.unshift(data.outfit);
            $modal.find('#lodge_lore_wd_new_name').val('');
            $modal.find('#lodge_lore_wd_new_keys').val('');
            $modal.find('#lodge_lore_wd_new_desc').val('');
            refreshWardrobeCharDropdowns();
            if (!preselectApplied && targetCharacterName) {
                preselectApplied = true;
                const tLower = targetCharacterName.toLowerCase();
                const matchedChar = allCharacters.find(c => String(c.display_name || '').trim().toLowerCase() === tLower)
                    || allCharacters.find(c => String(c.display_name || '').trim().toLowerCase().includes(tLower));
                if (matchedChar) {
                    const eidStr = String(matchedChar.entity_id);
                    $filterChar.val(eidStr);
                    $newChar.val(eidStr);
                    $bldChar.val(eidStr);
                }
            }
            renderList();
            $status.text(`Added outfit "${data.outfit.outfit_name}".`);
        } catch (err) {
            $status.text(`Add failed: ${err.message}`);
        }
    });

    $modal.find('#lodge_lore_wd_polish_btn').on('click', async () => {
        if (typeof context.generateRaw !== 'function') {
            $status.text('generateRaw is unavailable.');
            return;
        }
        const $nameInput = $modal.find('#lodge_lore_wd_new_name');
        const $catSelect = $modal.find('#lodge_lore_wd_new_cat');
        const $keysInput = $modal.find('#lodge_lore_wd_new_keys');
        const $descInput = $modal.find('#lodge_lore_wd_new_desc');

        const roughDesc = $descInput.val().trim();
        const existingName = $nameInput.val().trim();
        const existingCat = $catSelect.val();
        const existingKeys = $keysInput.val().trim();

        if (!roughDesc && !existingName) {
            $status.text('Enter rough outfit notes or an outfit name first before polishing.');
            return;
        }

        const estateName = getActiveEstateDisplayName();
        const charName = getCleanCharName($newChar, estateName);
        const personaSnippet = getCharacterPersonaSnippet(charName);
        const $btn = $modal.find('#lodge_lore_wd_polish_btn').prop('disabled', true);
        $status.html('<i class="fa-solid fa-spinner fa-spin"></i> Polishing outfit with AI...');

        try {
            const raw = await runUnthrottledQuietPrompt({
                systemPrompt: `You expand rough wardrobe shorthand into canonical ${estateName} outfit JSON. Use plain narrative prose with zero markdown bolding (**), zero asterisks, and zero bullet lists.`,
                responseLength: 600,
                trimNames: false,
                prompt: [
                    `Character: ${charName}`,
                    `Estate: ${estateName}`,
                    personaSnippet ? `Character Role & Physique Context:\n${personaSnippet}` : '',
                    `Existing Outfit Name (if any): ${existingName || '(none)'}`,
                    `Existing Category: ${existingCat}`,
                    `Existing Trigger Keys (if any): ${existingKeys || '(none)'}`,
                    `Rough Shorthand Notes:\n${roughDesc || existingName}`,
                    `Return ONLY valid JSON with this exact shape:
{
  "outfit_name": "Concise evocative outfit name",
  "category": "day|evening|swimwear|work|formal",
  "trigger_keys": "comma, separated, trigger, keys",
  "outfit_description": "[Current Attire - ${charName}: <Outfit Name>]\\nOutfit: ...\\nFootwear: ...\\nAccessories: ..."
}
Strict rules:
- Write a complete, self-contained 2-3 sentence outfit description ending cleanly with a period (never trailing mid-clause).
- Use plain narrative prose inside outfit_description with ZERO ** markdown bolding, asterisks, or bullet lists.
- Ground details in the character's actual role, physique, and ${estateName} setting.`,
                ].filter(Boolean).join('\n\n'),
            }, 600);

            const jsonMatch = String(raw || '').match(/\{[\s\S]*\}/);
            if (!jsonMatch) {
                throw new Error('Model did not return valid JSON.');
            }
            const parsed = JSON.parse(jsonMatch[0]);

            const cleanName = String(parsed.outfit_name || '').replace(/\*\*/g, '').trim();
            const cleanCat = String(parsed.category || '').trim().toLowerCase();
            const cleanKeys = String(parsed.trigger_keys || '').replace(/\*\*/g, '').trim();
            const cleanDesc = String(parsed.outfit_description || '').replace(/\*\*/g, '').trim();

            if (!existingName && cleanName) {
                $nameInput.val(cleanName);
            }
            if (existingCat === 'day' && ['day', 'evening', 'swimwear', 'work', 'formal'].includes(cleanCat) && cleanCat !== 'day') {
                $catSelect.val(cleanCat);
            }
            if (!existingKeys && cleanKeys) {
                $keysInput.val(cleanKeys);
            }
            if (cleanDesc) {
                $descInput.val(cleanDesc);
            }
            $status.text('Polished outfit ready. Review fields and click "+ Add Outfit" to save.');
        } catch (err) {
            $status.text(`Polish failed: ${err.message}`);
        } finally {
            $btn.prop('disabled', false);
        }
    });

    $filterChar.on('change', () => {
        const val = $filterChar.val();
        if (val === '__shared__') {
            $newChar.val('');
        } else if (val) {
            $newChar.val(val);
        }
        renderList();
    });
    $search.on('input', renderList);
    $modal.find('#lodge_lore_wd_refresh').on('click', loadAll);
    $modal.find('#lodge_lore_wd_seed_starters_btn').on('click', async function () {
        const $btn = $(this).prop('disabled', true);
        const selChar = String($filterChar.val() || '').trim();
        const isSingleChar = selChar && selChar !== '__shared__';
        const payload = isSingleChar ? { characterKey: selChar, force: false } : {};
        $status.html('<i class="fa-solid fa-spinner fa-spin"></i> Topping up wardrobes to minimum 3 outfits...');
        toastr.info('Checking & topping up wardrobes (minimum 3 outfits)...');
        try {
            const res = await fetch(`${API_BASE}/wardrobe/seed-starters`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            const gen = Number(data.generatedCount ?? data.outfitsCreated ?? 0);
            const topped = Number(data.toppedUp ?? data.seededCharacters ?? 0);
            const skipped = Number(data.skippedAlreadyComplete ?? 0);
            const msg = gen > 0
                ? `Wardrobe Top-Up Complete: Generated ${gen} new outfit(s) across ${topped} character(s)${skipped ? ` (${skipped} already >= 3)` : ''}.`
                : `All ${data.checked || 0} checked character(s) already have 3+ outfits.`;
            $status.text(msg);
            toastr.success(msg);
            await loadAll();
        } catch (err) {
            $status.text(`Wardrobe top-up failed: ${err.message}`);
            toastr.error(`Wardrobe top-up failed: ${err.message}`);
        } finally {
            $btn.prop('disabled', false);
        }
    });

    loadAll();
    await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        okButton: 'Close',
    });
}

function bindSettingsUI() {
    const context = SillyTavern.getContext();
    const settings = getSettings();

    const $realmBar = $('#lodge_lore_active_realm');
    $realmBar.val(getActiveRealm()).on('change', function () {
        setActiveRealm($(this).val(), { persist: true });
    });
    setActiveRealm(getActiveRealm());
    fetchRealms()
        .then((data) => {
            const isPort8012 = typeof window !== 'undefined' && String(window.location?.port || '') === '8012';
            const savedScopedRealm = (() => { try { return localStorage.getItem(REALM_STORAGE_KEY); } catch { return null; } })();
            const persistedRealm = savedScopedRealm
                || (data?.activeRealm && data.activeRealm !== 'auto' ? data.activeRealm : null)
                || (isPort8012 ? 'Director_Booth' : (settings?.activeRealm || getActiveRealm()));
            populateRealmSelect($realmBar, data, persistedRealm);
            const resolvedSlug = ($realmBar.length ? $realmBar.val() : null) || persistedRealm || getActiveRealm();
            setActiveRealm(resolvedSlug, { persist: false });
            const $anRealm = $('#lodge_lore_an_realm');
            if ($anRealm.length > 0 && Array.isArray(data?.realms)) {
                $anRealm.empty();
                const ordered = [...data.realms].sort((a, b) => (Number(a.realm_id) === 6 ? -1 : Number(b.realm_id) === 6 ? 1 : Number(a.realm_id) - Number(b.realm_id)));
                for (const r of ordered) {
                    $anRealm.append(`<option value="${escapeHtml(String(r.realm_id))}">${escapeHtml(r.realm_name)}</option>`);
                }
            }
        })
        .catch(() => {});

    // Somatic Tracking controls (MariaDB lore_settings)
    const $somaticChk = $('#lodge_lore_somatic_enabled');
    const $somaticPrompt = $('#lodge_lore_somatic_prompt');
    const $somaticStatus = $('#lodge_lore_somatic_status');
    fetch(`${API_BASE}/somatic-settings`, { headers: context.getRequestHeaders() })
        .then(r => r.json())
        .then((d) => {
            if (d?.ok) {
                $somaticChk.prop('checked', Boolean(d.enabled));
                $somaticPrompt.val(String(d.prompt || ''));
            }
        })
        .catch(() => {});
    $somaticChk.on('change', async function () {
        const enabled = $(this).is(':checked');
        try {
            const res = await fetch(`${API_BASE}/somatic-settings`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled }),
            });
            const d = await res.json();
            if (!res.ok || !d.ok) throw new Error(d.error || `HTTP ${res.status}`);
            $somaticStatus.text(enabled ? 'Enabled' : 'Disabled');
        } catch (err) {
            $somaticStatus.text(`Error: ${err.message}`);
        }
    });
    $('#lodge_lore_somatic_save').on('click', async () => {
        try {
            const res = await fetch(`${API_BASE}/somatic-settings`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled: $somaticChk.is(':checked'), prompt: String($somaticPrompt.val() || '') }),
            });
            const d = await res.json();
            if (!res.ok || !d.ok) throw new Error(d.error || `HTTP ${res.status}`);
            $somaticStatus.text('Saved!');
            setTimeout(() => $somaticStatus.text(''), 1500);
        } catch (err) {
            $somaticStatus.text(`Save failed: ${err.message}`);
        }
    });

    // Modular Author's Notes (MariaDB lodge_authors_notes)
    const $anList = $('#lodge_lore_authors_notes_list');
    const $anForm = $('#lodge_lore_an_form');
    const $anStatus = $('#lodge_lore_an_status');
    let cachedAuthorNotes = [];
    const renderAuthorNotes = () => {
        $anList.empty();
        if (cachedAuthorNotes.length === 0) {
            $anList.html('<div style="font-size:11.5px;opacity:0.7;">No Author\'s Notes saved yet.</div>');
            return;
        }
        for (const n of cachedAuthorNotes) {
            const $row = $(`
                <div class="lodge-lore-an-row">
                    <label style="display:flex;align-items:center;gap:6px;flex:1;min-width:0;cursor:pointer;">
                        <input class="ll-an-toggle" type="checkbox" data-id="${n.note_id}" ${n.is_enabled ? 'checked' : ''} />
                        <span style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${escapeHtml(n.content)}">${escapeHtml(n.title)}</span>
                    </label>
                    <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
                        <span class="lodge-lore-an-badge">${escapeHtml(n.realm_name || 'Global')}</span>
                        <span class="lodge-lore-an-badge">D${Number(n.injection_depth ?? 1)}</span>
                        <button class="menu_button ll-an-edit" type="button" data-id="${n.note_id}" title="Edit" style="padding:2px 6px;font-size:11px;">✎</button>
                        <button class="menu_button ll-an-del" type="button" data-id="${n.note_id}" title="Delete" style="padding:2px 6px;font-size:11px;">✕</button>
                    </div>
                </div>
            `);
            $anList.append($row);
        }
    };
    const refreshAuthorNotes = async () => {
        try {
            const res = await fetch(`${API_BASE}/authors-notes`, { headers: context.getRequestHeaders() });
            const d = await res.json();
            if (res.ok && d.ok) {
                cachedAuthorNotes = Array.isArray(d.notes) ? d.notes : [];
                renderAuthorNotes();
            }
        } catch { /* ignore */ }
    };
    refreshAuthorNotes();
    $('#lodge_lore_an_add_toggle').on('click', () => {
        $('#lodge_lore_an_edit_id').val('');
        $('#lodge_lore_an_title').val('');
        $('#lodge_lore_an_content').val('');
        $('#lodge_lore_an_depth').val('1');
        $('#lodge_lore_an_realm').val('6');
        $anForm.css('display', $anForm.is(':visible') ? 'none' : 'flex');
    });
    $('#lodge_lore_an_cancel').on('click', () => $anForm.hide());
    $('#lodge_lore_an_save').on('click', async () => {
        const note_id = $('#lodge_lore_an_edit_id').val() || undefined;
        const title = String($('#lodge_lore_an_title').val() || '').trim();
        const content = String($('#lodge_lore_an_content').val() || '').trim();
        const realm_id = Number($('#lodge_lore_an_realm').val() || 6);
        const injection_depth = Number($('#lodge_lore_an_depth').val() || 1);
        if (!title || !content) {
            toastr.warning('Title and Content are required.');
            return;
        }
        try {
            const res = await fetch(`${API_BASE}/authors-notes`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ note_id, title, content, realm_id, injection_depth }),
            });
            const d = await res.json();
            if (!res.ok || !d.ok) throw new Error(d.error || `HTTP ${res.status}`);
            $anForm.hide();
            $anStatus.text('Saved!');
            setTimeout(() => $anStatus.text(''), 1500);
            await refreshAuthorNotes();
        } catch (err) {
            toastr.error(`Save failed: ${err.message}`);
        }
    });
    $anList.on('change', '.ll-an-toggle', async function () {
        const note_id = Number($(this).data('id'));
        const is_enabled = $(this).is(':checked');
        await fetch(`${API_BASE}/authors-notes/toggle`, {
            method: 'POST',
            headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ note_id, is_enabled }),
        });
    });
    $anList.on('click', '.ll-an-edit', function () {
        const note_id = Number($(this).data('id'));
        const found = cachedAuthorNotes.find(x => Number(x.note_id) === note_id);
        if (!found) return;
        $('#lodge_lore_an_edit_id').val(String(found.note_id));
        $('#lodge_lore_an_title').val(found.title);
        $('#lodge_lore_an_content').val(found.content);
        $('#lodge_lore_an_realm').val(String(found.realm_id));
        $('#lodge_lore_an_depth').val(String(found.injection_depth));
        $anForm.css('display', 'flex');
    });
    $anList.on('click', '.ll-an-del', async function () {
        const note_id = Number($(this).data('id'));
        if (!confirm('Delete this Author\'s Note?')) return;
        await fetch(`${API_BASE}/authors-notes/${note_id}`, { method: 'DELETE', headers: context.getRequestHeaders() });
        await refreshAuthorNotes();
    });

    fetch(`${API_BASE}/health`, { headers: context.getRequestHeaders() })
        .then(r => r.json())
        .then(j => {
            if (j?.ok) {
                const isSqlite = String(j.driver || '').toLowerCase() === 'sqlite';
                const connTarget = isSqlite
                    ? (j.database || 'nexcore.sqlite')
                    : (j.host ? `${j.host}:${j.port || 3306}` : 'MariaDB');
                $('#lodge_lore_status_dot').removeClass('offline');
                $('#lodge_lore_status_label').text(`CONNECTED (${connTarget})`);
                window.__nexcoreDevMode = Boolean(j?.devMode);
                $('#nexcore_pool_badge').text(isSqlite ? 'SQLITE LIVE' : 'MARIADB LIVE').removeClass('offline');
                const EXPECTED_PLUGIN_VERSION = '2.0.0';
                const actualVer = String(j.pluginVersion || '').trim();
                $('#nexcore_version_mismatch_banner').remove();
                if (!actualVer || actualVer !== EXPECTED_PLUGIN_VERSION) {
                    const actualLabel = actualVer || 'unknown/legacy';
                    const $banner = $(
                        `<div id="nexcore_version_mismatch_banner" style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;margin-bottom:8px;border-radius:6px;border:1px solid rgba(251,191,36,0.5);background:rgba(251,191,36,0.12);color:#fde68a;font-size:12px;line-height:1.35;">` +
                        `<span>NexCore server plugin is out of date (running <code>${escapeHtml(actualLabel)}</code> vs expected <code>${escapeHtml(EXPECTED_PLUGIN_VERSION)}</code>). Update <code>plugins/nexcore/index.js</code> and restart SillyTavern.</span>` +
                        `<button type="button" class="menu_button lodge-lore-mini-btn" title="Dismiss">&times;</button>` +
                        `</div>`,
                    );
                    $banner.find('button').on('click', () => $banner.remove());
                    $('#lodge_lore_mode_banner').after($banner);
                }
            } else {
                $('#lodge_lore_status_dot').addClass('offline');
                $('#lodge_lore_status_label').text('DB OFFLINE');
                $('#nexcore_pool_badge').text('DB OFFLINE').addClass('offline');
            }
        })
        .catch(() => {
            $('#lodge_lore_status_dot').addClass('offline');
            $('#lodge_lore_status_label').text('DB OFFLINE');
            $('#nexcore_pool_badge').text('DB OFFLINE').addClass('offline');
        });

    $('#lodge_lore_enabled')
        .prop('checked', Boolean(settings.enabled))
        .on('change', function () {
            settings.enabled = $(this).is(':checked');
            context.saveSettingsDebounced();
        });

    const $logPromptsChk = $('#lodge_lore_log_prompts');
    $logPromptsChk.prop('checked', Boolean(settings.logPromptsToConsole));
    fetch(`${API_BASE}/prompt-log-settings`, { headers: context.getRequestHeaders() })
        .then(r => r.json())
        .then((d) => {
            if (d?.ok) {
                const en = Boolean(d.enabled);
                $logPromptsChk.prop('checked', en);
                settings.logPromptsToConsole = en;
            }
        })
        .catch(() => {});
    $logPromptsChk.on('change', async function () {
        const enabled = $(this).is(':checked');
        settings.logPromptsToConsole = enabled;
        context.saveSettingsDebounced();
        try {
            await fetch(`${API_BASE}/prompt-log-settings`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled }),
            });
        } catch { /* ignore */ }
    });

    $('#lodge_lore_auto_archive')
        .prop('checked', Boolean(settings.autoArchive))
        .on('change', function () {
            settings.autoArchive = $(this).is(':checked');
            context.saveSettingsDebounced();
        });

    $('#lodge_lore_auto_distill')
        .prop('checked', Boolean(settings.autoDistill))
        .on('change', function () {
            settings.autoDistill = $(this).is(':checked');
            context.saveSettingsDebounced();
        });

    $('#lodge_lore_distill_interval')
        .val(settings.distillInterval)
        .on('input', function () {
            settings.distillInterval = Math.max(5, Number($(this).val()) || 20);
            context.saveSettingsDebounced();
        });

    $('#lodge_lore_token_budget')
        .val(settings.tokenBudget)
        .on('input', function () {
            settings.tokenBudget = Math.max(100, Number($(this).val()) || 2000);
            context.saveSettingsDebounced();
        });

    $('#lodge_lore_scan_depth')
        .val(settings.scanDepth)
        .on('input', function () {
            settings.scanDepth = Math.max(1, Number($(this).val()) || 6);
            context.saveSettingsDebounced();
        });

    $('#lodge_lore_position')
        .val(String(settings.position))
        .on('change', function () {
            settings.position = Number($(this).val());
            context.saveSettingsDebounced();
        });

    $('#lodge_lore_depth')
        .val(settings.depth)
        .on('input', function () {
            settings.depth = Math.max(0, Number($(this).val()) || 0);
            context.saveSettingsDebounced();
        });

    $('#lodge_lore_role')
        .val(String(settings.role))
        .on('change', function () {
            settings.role = Number($(this).val());
            context.saveSettingsDebounced();
        });

    $('#lodge_lore_proactive_mode')
        .val(String(settings.proactiveMode || 'balanced'))
        .on('change', function () {
            settings.proactiveMode = String($(this).val() || 'balanced');
            context.saveSettingsDebounced();
        });

    $('#lodge_lore_character_agenda')
        .val(getChatAgenda(context))
        .on('input', function () {
            setChatAgenda(context, $(this).val());
        });

    $('#lodge_lore_manage_btn').on('click', openManageFragmentsModal);
    $('#lodge_lore_archive_btn').on('click', openSearchArchiveModal);
    $('#lodge_lore_growth_btn').on('click', openCharacterGrowthModal);
    $('#lodge_lore_state_btn').on('click', () => openLodgeStateModal());
    $('#lodge_lore_wardrobe_btn').on('click', openWardrobeModal);
    $('#lodge_lore_dossier_btn').on('click', () => openCharacterDossierModal());
    window.__nexcoreDossierBridgeReady = true;
    document.addEventListener('nc:open-dossier', async (ev) => {
        const d = ev?.detail || {};
        let eid = d.entityId ? Number(d.entityId) : null;
        if (!eid && d.name) {
            try {
                const res = await fetch(`${API_BASE}/somatic/batch-latest`, {
                    method: 'POST',
                    headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({ names: [d.name] }),
                });
                const j = await res.json();
                const hit = (j?.characters || []).find(c => String(c.display_name || '').toLowerCase() === String(d.name).toLowerCase());
                if (hit?.entity_id) eid = Number(hit.entity_id);
            } catch { /* ignore */ }
        }
        openCharacterDossierModal(eid || null);
    });
    $('#lodge_lore_distill_btn').on('click', openDistillSceneModal);
    $('#lodge_lore_visual_btn').on('click', openSceneVisualPromptModal);
    $('#lodge_lore_concierge_btn').on('click', () => openConciergeModal());
    $('#lodge_lore_spatial_map_btn').on('click', () => (typeof window.nexcoreOpenSpatialMap === 'function' ? window.nexcoreOpenSpatialMap() : openSpatialMapModal()));
    $('#lodge_lore_sprites_btn').on('click', () => openSpriteEngineModal().catch(err => { console.error('[nexcore] Sprites open error:', err); toastr.error(`Sprites error: ${err.message}`); }));
    $('#lodge_lore_logs_btn').on('click', openServerLogsModal);
    $('#lodge_lore_restart_btn').on('click', openRestartServerModal);
    $('#lodge_lore_transfer_groups_btn').on('click', openTransferGroupsModal);
    $('#lodge_lore_toolkit_btn').on('click', openDirectorsToolkitModal);
    $('#lodge_lore_sync_chars_btn').on('click', () => syncAllStCharacters({ manual: true }));
    $('#lodge_lore_vertex_wire_btn').on('click', openVertexWireModal);
    (async () => {
        try {
            const r = await fetch(`${API_BASE}/debug/vertex-wire`, { headers: context.getRequestHeaders() });
            const d = await r.json().catch(() => null);
            if (d?.ok) {
                $('#lodge_lore_vertex_wire_debug').prop('checked', Boolean(d.enabled));
            }
        } catch { /* ignore */ }
    })();
    $('#lodge_lore_vertex_wire_debug').on('change', async function () {
        const enabled = $(this).is(':checked');
        try {
            await fetch(`${API_BASE}/debug/vertex-wire`, {
                method: 'POST',
                headers: context.getRequestHeaders(),
                body: JSON.stringify({ enabled }),
            });
        } catch { /* ignore */ }
    });
    $('#lodge_lore_ui_theme')
        .val(getSavedUiTheme())
        .on('change', function () {
            applyLodgeTheme($(this).val());
        });
    applyLodgeTheme();
    refreshToolkitBadge();

    const updateNexcoreModeBanner = () => {
        const isDirector = String(window.location.port || '') === '8012'
            || String(getActiveRealm() || '').toLowerCase() === 'director_booth'
            || Boolean(nexcoreRuntimeConfig?.directorBoothMode);
        $('#lodge_lore_mode_banner').text(isDirector ? 'Mode: Director Booth' : 'Mode: Active RP');
    };
    window.__nexcoreUpdateModeBanner = updateNexcoreModeBanner;
    updateNexcoreModeBanner();

    const SPRITE_POS_KEY = 'lodge_lore_sprite_pos';
    const SPRITE_SELECTOR = '#lodge-sprite-stage, #prome-stage .prome-actor-slot';
    let isRestoringSpriteGeometry = false;

    const saveStageGeometry = (holder) => {
        if (!holder || isRestoringSpriteGeometry) return;
        if (holder.style.display === 'none') return;
        const rect = holder.getBoundingClientRect();
        if (rect.width < 40 || rect.height < 40) return;
        const isProme = holder.matches('#prome-stage .prome-actor-slot');
        const payload = {
            left: Math.round(isProme ? (parseFloat(holder.style.left || '0') + 18) : rect.left),
            top: Math.round(rect.top),
            bottom: Math.round(Math.max(0, window.innerHeight - rect.bottom)),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
        };
        try {
            localStorage.setItem(SPRITE_POS_KEY, JSON.stringify(payload));
        } catch { /* ignore */ }
    };

    const ensureStageResetButton = (holder) => {
        if (!holder || holder.matches('#prome-stage .prome-actor-slot')) return;
        if (holder.querySelector('.lodge-sprite-stage-reset')) return;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'lodge-sprite-stage-reset';
        btn.title = 'Reset stage sprite position & size';
        btn.textContent = '↺';
        btn.addEventListener('pointerdown', (e) => {
            e.stopPropagation();
        });
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            holder.style.left = '18px';
            holder.style.bottom = '0px';
            holder.style.top = 'auto';
            holder.style.width = '';
            holder.style.height = '';
            try { localStorage.removeItem(SPRITE_POS_KEY); } catch { /* ignore */ }
            if (typeof window.__lodgeLoreSyncStageHudPos === 'function') window.__lodgeLoreSyncStageHudPos();
        });
        holder.appendChild(btn);
    };

    const attachStageResizeObserver = (holder) => {
        if (!holder || holder.__lodgeResizeObserved || typeof ResizeObserver === 'undefined') return;
        holder.__lodgeResizeObserved = true;
        let timer = null;
        const ro = new ResizeObserver(() => {
            if (isRestoringSpriteGeometry) return;
            clearTimeout(timer);
            timer = setTimeout(() => saveStageGeometry(holder), 120);
        });
        ro.observe(holder);
    };

    const applySavedSpritePosition = () => {
        const holder = document.querySelector(SPRITE_SELECTOR);
        if (!holder) return;
        ensureStageResetButton(holder);
        attachStageResizeObserver(holder);
        try {
            const raw = localStorage.getItem(SPRITE_POS_KEY);
            if (!raw) return;
            const pos = JSON.parse(raw);
            isRestoringSpriteGeometry = true;
            if (holder.matches('#prome-stage .prome-actor-slot')) {
                if (Number.isFinite(pos?.left) && Number.isFinite(pos?.bottom)) {
                    const clampedX = Math.max(-200, Math.min(window.innerWidth - 140, pos.left - 18));
                    const clampedY = Math.max(-200, Math.min(window.innerHeight - 140, pos.bottom));
                    holder.style.left = `${clampedX}px`;
                    holder.style.bottom = `${clampedY}px`;
                }
            } else {
                if (Number.isFinite(pos?.width) && pos.width >= 140) {
                    const maxW = Math.round(window.innerWidth * 0.55);
                    holder.style.width = `${Math.min(maxW, Math.round(pos.width))}px`;
                }
                holder.style.height = '';
                if (Number.isFinite(pos?.left)) {
                    const clampedLeft = Math.max(0, Math.min(window.innerWidth - 140, pos.left));
                    holder.style.left = `${Math.round(clampedLeft)}px`;
                }
                if (Number.isFinite(pos?.bottom)) {
                    const hEst = Math.max(180, holder.offsetHeight || 260);
                    const clampedBottom = Math.max(0, Math.min(Math.max(0, window.innerHeight - hEst - 54), pos.bottom));
                    holder.style.bottom = `${Math.round(clampedBottom)}px`;
                    holder.style.top = 'auto';
                } else if (Number.isFinite(pos?.top)) {
                    const clampedTop = Math.max(54, Math.min(window.innerHeight - 180, pos.top));
                    holder.style.top = `${Math.round(clampedTop)}px`;
                    holder.style.bottom = 'auto';
                }
            }
        } catch {
            // ignore invalid stored position
        } finally {
            setTimeout(() => { isRestoringSpriteGeometry = false; }, 50);
        }
    };
    window.__lodgeLoreApplySpritePos = applySavedSpritePosition;

    const initLeftStageSpriteDrag = () => {
        if (context?.extensionSettings?.expressions) {
            context.extensionSettings.expressions.draggable = true;
        }
        if (typeof window.__lodgeLoreApplySpritePos === 'function') window.__lodgeLoreApplySpritePos();

        if (window.__lodgeLoreSpriteDragInit) return;
        window.__lodgeLoreSpriteDragInit = true;

        let dragState = null;
        document.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            if (e.target?.closest?.('.lodge-sprite-stage-reset')) return;
            const holder = e.target?.closest?.(SPRITE_SELECTOR);
            if (!holder) return;
            const rect = holder.getBoundingClientRect();
            // Leave the bottom-right resize handle free for native 2-axis CSS resize
            if (e.clientX >= rect.right - 22 && e.clientY >= rect.bottom - 22) {
                return;
            }
            const isProme = holder.matches('#prome-stage .prome-actor-slot');
            const curLeft = parseFloat(holder.style.left || '0') || (isProme ? 0 : rect.left);
            const curBottom = parseFloat(holder.style.bottom || '0') || (isProme ? 0 : Math.max(0, window.innerHeight - rect.bottom));
            dragState = {
                holder,
                isProme,
                startX: e.clientX,
                startY: e.clientY,
                startLeft: curLeft,
                startBottom: curBottom,
            };
        });

        document.addEventListener('pointermove', (e) => {
            if (!dragState) return;
            const dx = e.clientX - dragState.startX;
            const dy = e.clientY - dragState.startY;
            const minL = dragState.isProme ? -200 : 0;
            const nextLeft = Math.max(minL, Math.min(window.innerWidth - 100, dragState.startLeft + dx));
            const nextBottom = Math.max(0, Math.min(window.innerHeight - 100, dragState.startBottom - dy));
            dragState.holder.style.left = `${Math.round(nextLeft)}px`;
            dragState.holder.style.bottom = `${Math.round(nextBottom)}px`;
            if (!dragState.isProme) dragState.holder.style.top = 'auto';
        });

        const finishDrag = () => {
            if (!dragState) return;
            saveStageGeometry(dragState.holder);
            dragState = null;
            if (typeof window.__lodgeLoreSyncStageHudPos === 'function') window.__lodgeLoreSyncStageHudPos();
        };
        document.addEventListener('pointerup', finishDrag);
        document.addEventListener('pointercancel', finishDrag);

        document.addEventListener('dblclick', (e) => {
            const holder = e.target?.closest?.(SPRITE_SELECTOR);
            if (!holder) return;
            const isProme = holder.matches('#prome-stage .prome-actor-slot');
            holder.style.left = isProme ? '0px' : '18px';
            holder.style.bottom = '0px';
            holder.style.top = 'auto';
            holder.style.width = '';
            holder.style.height = '';
            try { localStorage.removeItem(SPRITE_POS_KEY); } catch { /* ignore */ }
        });
    };

    initLeftStageSpriteDrag();

    $('#lodge_lore_health_btn').on('click', async () => {
        const $out = $('#lodge_lore_test_output').show().text('Checking database connection...');
        try {
            const res = await fetch(`${API_BASE}/health`, {
                headers: context.getRequestHeaders(),
            });
            if (!res.ok) {
                const body = await res.text();
                throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
            }
            const json = await res.json();
            $out.text(JSON.stringify(json, null, 2));
        } catch (err) {
            $out.text(`Health check error: ${err.message}`);
        }
    });

    $('#lodge_lore_test_btn').on('click', async () => {
        const $modal = $(`
            <div class="lodge-lore-modal">
                <div class="lodge-lore-diag-bar">
                    <span id="lodge_lore_tq_meta">Querying database...</span>
                    <button id="lodge_lore_tq_copy" class="menu_button" type="button" disabled>
                        <i class="fa-solid fa-copy"></i> Copy Payload
                    </button>
                </div>
                <div id="lodge_lore_tq_list" class="lodge-lore-archive-list"></div>
            </div>
        `);

        const $meta = $modal.find('#lodge_lore_tq_meta');
        const $copy = $modal.find('#lodge_lore_tq_copy');
        const $list = $modal.find('#lodge_lore_tq_list');
        let rawPayload = '';

        (async () => {
            const t0 = performance.now();
            try {
                const characters = getActiveCharacterNames(context);
                const data = await queryLodgeLore();
                const ms = Math.round(performance.now() - t0);
                const estTokens = Math.ceil((data.totalChars || 0) / 4);
                $meta.html(`<b>${ms}ms</b> &bull; <b>${data.count}</b> entry/entries &bull; <b>~${estTokens}</b> tokens &bull; Realm: <b>${escapeHtml(data.active_realm_name || data.active_realm || 'auto')}</b>`);

                rawPayload = (data.fragments || [])
                    .map(f => `[${f.title || 'Lore'}]\n${f.content}`)
                    .join('\n\n');
                $copy.prop('disabled', false);

                $list.empty();
                for (const f of data.fragments || []) {
                    const srcType = f.matched_by === 'lodge_state'
                        ? 'lodge_state'
                        : (f.fragment_type || (f.matched_by === 'character_growth' ? 'character_growth' : 'world_lore'));
                    const badgeText = f.matched_by === 'lodge_state'
                        ? 'RP Roster'
                        : (srcType === 'anchor' ? 'Anchor' : (srcType === 'episodic_memory' ? 'Episodic Memory' : (srcType === 'character_growth' ? 'Character Growth' : 'World Lore')));

                    $list.append(`
                        <div class="lodge-lore-archive-card">
                            <div class="lodge-lore-archive-header">
                                <span class="lodge-lore-type-badge" data-type="${escapeHtml(srcType)}">${escapeHtml(badgeText)}</span>
                                <b>${escapeHtml(f.title || '(untitled)')}</b>
                                <span>&bull; matched_by: ${escapeHtml(f.matched_by)}</span>
                                <span>&bull; ~${Math.ceil(String(f.content || '').length / 4)} tok</span>
                            </div>
                            <div class="lodge-lore-archive-snippet">${escapeHtml(f.content || '')}</div>
                        </div>
                    `);
                }
            } catch (err) {
                $meta.text(`Query error: ${err.message}`);
            }
        })();

        $copy.on('click', async () => {
            if (!rawPayload) return;
            await navigator.clipboard.writeText(rawPayload).catch(() => {});
            $meta.text('Copied injected lore payload to clipboard.');
        });

        await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
            wide: true,
            large: true,
            okButton: 'Close',
        });
    });
}

function getActivePanelCharacterName() {
    const context = SillyTavern.getContext();
    if ($('#rm_ch_create_block').is(':visible')) {
        const poleName = String($('#character_name_pole').val() || '').trim();
        if (poleName) return poleName;
    }
    const chid = context.characterId;
    if (chid !== undefined && chid !== null && context.characters?.[chid]?.name) {
        return String(context.characters[chid].name).trim();
    }
    const headerName = String($('#rm_button_selected_ch h2').first().text() || '').trim();
    return headerName;
}

function injectCharacterWardrobeButtons() {
    const $btnBar = $('#rm_ch_create_block .form_create_bottom_buttons_block');
    if ($btnBar.length > 0 && $('#lodge_lore_char_wardrobe_btn').length === 0) {
        const $shirtBtn = $('<div id="lodge_lore_char_wardrobe_btn" class="menu_button fa-solid fa-shirt" title="Open Character Wardrobe"></div>');
        $shirtBtn.on('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openWardrobeModal({ targetCharacterName: getActivePanelCharacterName() });
        });
        const $worldBtn = $btnBar.find('#world_button');
        if ($worldBtn.length > 0) {
            $worldBtn.after($shirtBtn);
        } else {
            $btnBar.append($shirtBtn);
        }
    }

    const $extMenu = $('#extensionsMenu');
    if ($extMenu.length > 0 && $('#lodge_lore_wand_wardrobe_btn').length === 0) {
        const $wandItem = $(`
            <div id="lodge_lore_wand_wardrobe_btn" class="list-group-item flex-container flexGap5 interactable" tabindex="0">
                <i class="fa-solid fa-shirt extensionsMenuExtensionButton"></i>
                <span>Character Wardrobe</span>
            </div>
        `);
        $wandItem.on('click', () => {
            openWardrobeModal({ targetCharacterName: getActivePanelCharacterName() });
        });
        $extMenu.append($wandItem);
    }
}

const syncedCharNames = new Set();

async function syncCharacterCardToMariaDB(charObj, { force = false } = {}) {
    const name = String(charObj?.name || '').trim();
    if (!name) return;
    const key = name.toLowerCase();
    if (!force && syncedCharNames.has(key)) return;
    syncedCharNames.add(key);

    const context = SillyTavern.getContext();
    try {
        const res = await fetch(`${API_BASE}/entities/sync-character`, {
            method: 'POST',
            headers: context.getRequestHeaders(),
            body: JSON.stringify({
                name,
                avatar: charObj.avatar || '',
                description: charObj.description || charObj.personality || '',
                personality: charObj.personality || '',
                scenario: charObj.scenario || '',
                first_mes: charObj.first_mes || '',
                tags: charObj.tags || [],
                realm_slug: getActiveRealm(),
            }),
        });
        if (!res.ok) return;
        const data = await res.json();
        if (data?.created && typeof window.toastr?.success === 'function') {
            window.toastr.success(`Registered ${data.display_name} into NexCore (${getActiveEstateDisplayName()})`);
        }
    } catch {
        syncedCharNames.delete(key);
    }
}

async function syncActiveContextCharacters() {
    const context = SillyTavern.getContext();
    const chars = Array.isArray(context.characters) ? context.characters : [];
    const chid = context.characterId;
    if (chid !== undefined && chid !== null && chars[chid]) {
        await syncCharacterCardToMariaDB(chars[chid]);
    }
    if (context.groupId && Array.isArray(context.groups)) {
        const grp = context.groups.find(g => g.id === context.groupId);
        for (const memberAvatar of grp?.members || []) {
            const member = chars.find(c => c.avatar === memberAvatar);
            if (member) await syncCharacterCardToMariaDB(member);
        }
    }
}

async function syncAllStCharacters({ manual = false } = {}) {
    const context = SillyTavern.getContext();
    const chars = (Array.isArray(context.characters) ? context.characters : []).filter(c => c?.name);
    if (chars.length === 0) {
        if (manual && typeof window.toastr?.info === 'function') {
            window.toastr.info('No SillyTavern character cards found to sync.');
        }
        return;
    }

    const $btn = $('#lodge_lore_sync_chars_btn').prop('disabled', true);
    try {
        const payload = {
            realm_slug: getActiveRealm(),
            characters: chars.map(c => ({
                name: c.name,
                avatar: c.avatar || '',
                description: c.description || c.personality || '',
                personality: c.personality || '',
                scenario: c.scenario || '',
                first_mes: c.first_mes || '',
                tags: c.tags || [],
            })),
        };
        const res = await fetch(`${API_BASE}/sync-st-chars`, {
            method: 'POST',
            headers: context.getRequestHeaders(),
            body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
        for (const c of chars) {
            syncedCharNames.add(String(c.name).trim().toLowerCase());
        }
        if (manual && typeof window.toastr?.success === 'function') {
            window.toastr.success(
                `Synced ${chars.length} ST cards: ${data.created} new, ${data.updated ?? data.existing ?? 0} refreshed (${data.skipped} skipped).`,
            );
        }
    } catch (err) {
        if (manual && typeof window.toastr?.error === 'function') {
            window.toastr.error(`Sync ST Characters failed: ${err.message}`);
        }
    } finally {
        $btn.prop('disabled', false);
    }
}

async function openCharacterDossierModal(initialEntityId = null) {
    const context = SillyTavern.getContext();
    const MODE_META = {
        'Baseline': { color: '#2ecc71', badgeBg: 'rgba(46, 204, 113, 0.16)', amp: 0.85 },
        'Guarded Tension': { color: '#f39c12', badgeBg: 'rgba(243, 156, 18, 0.18)', amp: 1.05 },
        'Heightened Arousal': { color: '#ff4d6d', badgeBg: 'rgba(255, 77, 109, 0.2)', amp: 1.25 },
        'Adrenaline Spike': { color: '#c04dff', badgeBg: 'rgba(192, 77, 255, 0.22)', amp: 1.45 },
    };
    const getModeStyle = (mode) => MODE_META[mode] || MODE_META['Baseline'];

    const $modal = $(`
        <div id="lodge-lore-dossier-modal" class="lodge-lore-modal lodge-dossier-modal">
            <div class="lodge-dossier-layout">
                <aside class="lodge-dossier-sidebar">
                    <div class="lodge-dossier-sidebar-controls">
                        <select id="lodge_dossier_realm_filter" class="text_pole">
                            <option value="all">All Realms</option>
                        </select>
                        <select id="lodge_dossier_cat_filter" class="text_pole">
                            <option value="all">All Categories</option>
                            <option value="human">Humans</option>
                            <option value="animal">Animals &amp; Mounts</option>
                        </select>
                        <input id="lodge_dossier_search" class="text_pole" type="text" placeholder="Search character..." />
                    </div>
                    <div id="lodge_dossier_roster" class="lodge-dossier-roster">
                        <div class="lodge-dossier-empty">Loading roster...</div>
                    </div>
                </aside>

                <section class="lodge-dossier-main">
                    <div class="lodge-dossier-header">
                        <div class="lodge-dossier-hero" style="justify-content:space-between;width:100%;">
                            <div style="display:flex;align-items:center;gap:12px;min-width:0;">
                                <img id="lodge_dossier_avatar" class="lodge-dossier-avatar" alt="Avatar" style="display:none;" />
                                <div>
                                    <h3 id="lodge_dossier_title" style="margin:0;">Select a Character</h3>
                                    <div id="lodge_dossier_subtitle" class="lodge-dossier-subtitle">Unified Dossier &amp; Live Somatic Biometrics</div>
                                </div>
                            </div>
                        </div>
                        <datalist id="ll-dossier-assignment-presets">
                            <option value="Off-Duty / Personal Time"></option>
                            <option value="Breakfast / Dinner Service"></option>
                            <option value="Bartending & Lounge Duty"></option>
                            <option value="Housekeeping & Suite Prep"></option>
                            <option value="Culinary / Kitchen Prep"></option>
                            <option value="Operations & Admin Hub"></option>
                            <option value="Equestrian & Stables Care"></option>
                            <option value="Dock, Boat & Watercraft Ops"></option>
                            <option value="Groundskeeping & Trail Patrol"></option>
                            <option value="Estate Security & Perimeter"></option>
                            <option value="Mistress Oversight / Briefing"></option>
                            <option value="Atelier & Wardrobe Styling"></option>
                            <option value="Solarium / Nursery Duty"></option>
                            <option value="Private Training / Protocol"></option>
                            <option value="Out in Town (Errands)"></option>
                            <option value="Hosting / Entertaining Guests"></option>
                            <option value="Resting / Retired for Night"></option>
                        </datalist>
                        <datalist id="ll-dossier-status-presets">
                            <option value="Alert & On Duty"></option>
                            <option value="Relaxed & Off-Duty"></option>
                            <option value="Playful / Teasing"></option>
                            <option value="Focused & Professional"></option>
                            <option value="Warm & Welcoming"></option>
                            <option value="Eager to Please"></option>
                            <option value="Tired / Winding Down"></option>
                            <option value="Sore / Post-Training"></option>
                            <option value="Recovering / Resting"></option>
                            <option value="Flushed / Aroused"></option>
                            <option value="Tipsy / Celebrating"></option>
                            <option value="Anxious / On Edge"></option>
                            <option value="Guarded / Reserved"></option>
                            <option value="Awaiting Orders"></option>
                            <option value="Disciplined / Submissive"></option>
                        </datalist>
                        <div id="lodge_dossier_state_bar" class="lodge-dossier-state-bar">
                            <label class="lodge-dossier-state-field">
                                <span>Realm / World</span>
                                <select id="lodge_dossier_state_realm" class="text_pole"></select>
                            </label>
                            <label class="lodge-dossier-state-field">
                                <span class="nexcore-lock-label">Zone / Location <button type="button" class="nexcore-lock-btn" data-lock-field="location" title="Lock/Unlock Location"></button></span>
                                <select id="lodge_dossier_state_loc" class="text_pole"></select>
                            </label>
                            <label class="lodge-dossier-state-field">
                                <span class="nexcore-lock-label">Equipped Outfit <button type="button" class="nexcore-lock-btn" data-lock-field="wearing" title="Lock/Unlock Attire"></button></span>
                                <select id="lodge_dossier_state_outfit" class="text_pole"></select>
                            </label>
                            <label class="lodge-dossier-state-field">
                                <span class="nexcore-lock-label">Assignment / Role <button type="button" class="nexcore-lock-btn" data-lock-field="assigned_to" title="Lock/Unlock Assignment"></button></span>
                                <input id="lodge_dossier_state_assign" class="text_pole" type="text" list="ll-dossier-assignment-presets" placeholder="Assignment / Role..." />
                            </label>
                            <label class="lodge-dossier-state-field">
                                <span class="nexcore-lock-label">Status / Mood <button type="button" class="nexcore-lock-btn" data-lock-field="status" title="Lock/Unlock Status"></button></span>
                                <input id="lodge_dossier_state_status" class="text_pole" type="text" list="ll-dossier-status-presets" placeholder="Status / Mood..." />
                            </label>
                            <div class="nexcore-action-group lodge-dossier-state-actions">
                                <button id="lodge_dossier_state_save" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button" title="Save Estate, Location, Outfit, Assignment, and Status"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg> Save State</button>
                                <button id="lodge_dossier_state_sprites" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" title="Open Sprite Generator for this character"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/></svg> Sprites</button>
                            </div>
                        </div>
                        <div class="lodge-dossier-tabs">
                            <button type="button" class="menu_button lodge-dossier-tab is-active" data-tab="somatic"><span class="lodge-dossier-tab-icon">💓</span> Somatic Telemetry</button>
                            <button type="button" class="menu_button lodge-dossier-tab" data-tab="profile"><span class="lodge-dossier-tab-icon">🪪</span> Profile &amp; Card Editor</button>
                            <button type="button" class="menu_button lodge-dossier-tab" data-tab="wardrobe"><span class="lodge-dossier-tab-icon">👗</span> Wardrobe &amp; Location</button>
                            <button type="button" class="menu_button lodge-dossier-tab" data-tab="canon"><span class="lodge-dossier-tab-icon">🧠</span> Canon Beats</button>
                        </div>
                    </div>

                    <div id="lodge_dossier_tab_somatic" class="lodge-dossier-panel is-active">
                        <div class="lodge-dossier-ecg-wrap">
                            <div class="lodge-dossier-ecg-hud">
                                <div class="lodge-dossier-bpm-box">
                                    <span id="lodge_dossier_bpm_val" class="lodge-dossier-bpm-num">--</span>
                                    <small>BPM</small>
                                </div>
                                <span id="lodge_dossier_mode_badge" class="lodge-dossier-mode-badge">Baseline</span>
                                <span id="lodge_dossier_arousal_badge" class="lodge-dossier-arousal-badge">Arousal: --/100</span>
                            </div>
                            <canvas id="lodge_dossier_ecg_canvas" width="760" height="145"></canvas>
                        </div>

                        <div class="lodge-dossier-somatic-cards">
                            <div class="lodge-dossier-info-card">
                                <b>Somatic Tell &amp; Posture</b>
                                <div id="lodge_dossier_tell">No somatic telemetry recorded yet.</div>
                            </div>
                            <div class="lodge-dossier-info-card">
                                <b>Contact &amp; Sensory Reaction</b>
                                <div id="lodge_dossier_contact">—</div>
                            </div>
                            <div class="lodge-dossier-info-card">
                                <b>Lingering Inertia</b>
                                <div id="lodge_dossier_inertia">—</div>
                            </div>
                        </div>

                        <div class="lodge-dossier-traj-wrap">
                            <div class="lodge-dossier-traj-head">
                                <b>Emotional &amp; Arousal Trajectory (Last 100 Turns)</b>
                                <label style="display:flex;align-items:center;gap:6px;font-size:0.85em;">
                                    <span>Compare Character:</span>
                                    <select id="lodge_dossier_compare_char" class="text_pole" style="width:180px;">
                                        <option value="">None</option>
                                    </select>
                                </label>
                            </div>
                            <canvas id="lodge_dossier_traj_canvas" width="760" height="190"></canvas>
                            <div id="lodge_dossier_traj_tooltip" class="lodge-dossier-traj-tooltip">Click or hover a point on the timeline to inspect turn telemetry.</div>
                        </div>
                    </div>

                    <div id="lodge_dossier_tab_profile" class="lodge-dossier-panel">
                        <div class="lodge-dossier-form-grid">
                            <label>
                                <span>Display Name</span>
                                <input id="lodge_dossier_ed_name" class="text_pole" type="text" />
                            </label>
                            <label>
                                <span>Category</span>
                                <select id="lodge_dossier_ed_cat" class="text_pole">
                                    <option value="human">human</option>
                                    <option value="animal">animal</option>
                                    <option value="location">location</option>
                                </select>
                            </label>
                            <label>
                                <span>Home Realm</span>
                                <select id="lodge_dossier_ed_realm" class="text_pole"></select>
                            </label>
                            <label>
                                <span>Tags (comma-separated)</span>
                                <input id="lodge_dossier_ed_tags" class="text_pole" type="text" />
                            </label>
                        </div>
                        <div class="lodge-dossier-realms-box">
                            <b>Realm Assignments &amp; Roles</b>
                            <div id="lodge_dossier_ed_realms_list" class="lodge-dossier-realms-list"></div>
                        </div>
                        <label class="lodge-dossier-textarea-lbl">
                            <span>Description (Full Unclipped Bio / Physical Attributes)</span>
                            <textarea id="lodge_dossier_ed_desc" class="text_pole" rows="6"></textarea>
                        </label>
                        <label class="lodge-dossier-textarea-lbl">
                            <span>Personality</span>
                            <textarea id="lodge_dossier_ed_pers" class="text_pole" rows="3"></textarea>
                        </label>
                        <label class="lodge-dossier-textarea-lbl">
                            <span>Scenario</span>
                            <textarea id="lodge_dossier_ed_scen" class="text_pole" rows="3"></textarea>
                        </label>
                        <label class="lodge-dossier-textarea-lbl">
                            <span>First Message</span>
                            <textarea id="lodge_dossier_ed_first" class="text_pole" rows="4"></textarea>
                        </label>
                        <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:6px;">
                            <button id="lodge_dossier_save_btn" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg> Save &amp; Sync to Database + .png</button>
                        </div>
                    </div>

                    <div id="lodge_dossier_tab_wardrobe" class="lodge-dossier-panel">
                        <div class="lodge-dossier-wardrobe-top">
                            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;width:100%;">
                                <b>Current Location:</b> <span id="lodge_dossier_loc">—</span>
                                <select id="lodge_dossier_loc_zone" class="text_pole" style="width:auto;min-width:150px;" title="Canonical Zone"></select>
                                <input id="lodge_dossier_loc_notes" class="text_pole" type="text" placeholder="Transient spot (e.g. Fireplace)..." style="width:180px;" />
                                <button id="lodge_dossier_loc_save" class="menu_button lodge-lore-mini-btn lodge-lore-btn-gold" type="button" title="Save canonical zone & transient spot">📍 Save</button>
                            </div>
                            <div><b>Equipped Outfit:</b> <span id="lodge_dossier_wearing">—</span></div>
                            <div class="nexcore-action-group" style="flex-wrap:wrap;">
                                <button id="lodge_dossier_reseed_wd" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/></svg> Top-Up / Re-Seed Wardrobe (Min 3)</button>
                                <button id="lodge_dossier_backfill_slots" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" title="Decompose legacy saved outfits into individual garment layers"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/></svg> Split Legacy Outfits into Layers</button>
                            </div>
                        </div>
                        <div id="lodge_dossier_attire_slots" class="lodge-dossier-attire-slots"></div>
                        <div id="lodge_dossier_wardrobe_list" class="lodge-dossier-wardrobe-list"></div>
                    </div>

                    <div id="lodge_dossier_tab_canon" class="lodge-dossier-panel">
                        <div class="lodge-dossier-canon-split">
                            <div>
                                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px;">
                                    <b>Relationships &amp; State</b>
                                </div>
                                <div id="lodge_dossier_rels_list" class="lodge-dossier-canon-list"></div>
                                <div style="margin-top:10px;border-top:1px solid rgba(148,163,184,0.2);padding-top:8px;">
                                    <b class="nexcore-lock-label">Agendas &amp; Sentience Goals <button type="button" class="nexcore-lock-btn" data-lock-field="agenda" title="Lock/Unlock Agenda"></button></b>
                                    <div style="display:flex;flex-wrap:wrap;gap:6px;margin:6px 0;">
                                        <input id="nexcore_dossier_ag_goal" class="text_pole" type="text" placeholder="Private agenda goal..." style="flex:1 1 160px;" />
                                        <select id="nexcore_dossier_ag_phase" class="text_pole" style="width:auto;color-scheme:dark;">
                                            <option value="observing">observing</option>
                                            <option value="maneuvering">maneuvering</option>
                                            <option value="executing">executing</option>
                                            <option value="cooldown">cooldown</option>
                                            <option value="completed">completed</option>
                                        </select>
                                        <input id="nexcore_dossier_ag_bpm" class="text_pole" type="number" value="115" min="60" max="190" style="width:70px;" title="Escalation BPM threshold" />
                                        <button id="nexcore_dossier_ag_add" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button">+ Add Agenda</button>
                                    </div>
                                    <div id="nexcore_dossier_agendas_list" class="lodge-dossier-canon-list"></div>
                                </div>
                            </div>
                            <div>
                                <b>Linked World Ledger Entries</b>
                                <div id="lodge_dossier_frags_list" class="lodge-dossier-canon-list"></div>
                            </div>
                        </div>
                    </div>
                </section>
            </div>
            <div class="lodge-dossier-resize-handle" title="Drag to resize Dossier"></div>
        </div>
    `);

    const $realmFilter = $modal.find('#lodge_dossier_realm_filter');
    const $catFilter = $modal.find('#lodge_dossier_cat_filter');
    const $search = $modal.find('#lodge_dossier_search');
    const $roster = $modal.find('#lodge_dossier_roster');
    const $avatar = $modal.find('#lodge_dossier_avatar');
    const $title = $modal.find('#lodge_dossier_title');
    const $subtitle = $modal.find('#lodge_dossier_subtitle');
    const $bpmVal = $modal.find('#lodge_dossier_bpm_val');
    const $modeBadge = $modal.find('#lodge_dossier_mode_badge');
    const $arousalBadge = $modal.find('#lodge_dossier_arousal_badge');
    const $tell = $modal.find('#lodge_dossier_tell');
    const $contact = $modal.find('#lodge_dossier_contact');
    const $inertia = $modal.find('#lodge_dossier_inertia');
    const $compareSelect = $modal.find('#lodge_dossier_compare_char');
    const $trajTooltip = $modal.find('#lodge_dossier_traj_tooltip');
    const ecgCanvas = $modal.find('#lodge_dossier_ecg_canvas')[0];
    const trajCanvas = $modal.find('#lodge_dossier_traj_canvas')[0];

    let rosterData = [];
    let activeDossier = null;
    let compareHistory = [];
    let selectedEntityId = initialEntityId ? Number(initialEntityId) : null;
    let ecgAnimId = null;
    let ecgBpm = 72;
    let ecgMode = 'Baseline';
    let ecgPhase = 0;
    let ecgPoints = [];
    let trajPlotPoints = [];

    const pqrstSample = (p) => {
        // p in [0, 1) representing one cardiac cycle
        if (p > 0.10 && p < 0.18) return -0.18 * Math.sin(((p - 0.10) / 0.08) * Math.PI);
        if (p >= 0.22 && p < 0.25) return 0.16;
        if (p >= 0.25 && p < 0.29) return -1.0 * Math.sin(((p - 0.25) / 0.04) * Math.PI);
        if (p >= 0.29 && p < 0.33) return 0.32 * Math.sin(((p - 0.29) / 0.04) * Math.PI);
        if (p >= 0.42 && p < 0.56) return -0.26 * Math.sin(((p - 0.42) / 0.14) * Math.PI);
        return 0;
    };

    const startEcgLoop = () => {
        if (ecgAnimId) cancelAnimationFrame(ecgAnimId);
        let lastTime = performance.now();
        const renderFrame = (now) => {
            if (!document.body.contains(ecgCanvas)) return;
            const dt = Math.min(0.05, (now - lastTime) / 1000);
            lastTime = now;
            const ctx2d = ecgCanvas.getContext('2d');
            const w = ecgCanvas.width;
            const h = ecgCanvas.height;
            const style = getModeStyle(ecgMode);

            const beatsPerSec = Math.max(0.8, Math.min(3.2, (ecgBpm || 72) / 60));
            ecgPhase = (ecgPhase + dt * beatsPerSec) % 1;
            const yOffset = pqrstSample(ecgPhase) * (h * 0.36) * style.amp;
            ecgPoints.push((h * 0.54) + yOffset);
            if (ecgPoints.length > w) ecgPoints.shift();

            ctx2d.fillStyle = '#090c12';
            ctx2d.fillRect(0, 0, w, h);

            // Subtle medical grid
            ctx2d.strokeStyle = 'rgba(255,255,255,0.05)';
            ctx2d.lineWidth = 1;
            for (let gx = 0; gx < w; gx += 25) {
                ctx2d.beginPath(); ctx2d.moveTo(gx, 0); ctx2d.lineTo(gx, h); ctx2d.stroke();
            }
            for (let gy = 0; gy < h; gy += 25) {
                ctx2d.beginPath(); ctx2d.moveTo(0, gy); ctx2d.lineTo(w, gy); ctx2d.stroke();
            }

            ctx2d.strokeStyle = style.color;
            ctx2d.lineWidth = 2.2;
            ctx2d.shadowColor = style.color;
            ctx2d.shadowBlur = 8;
            ctx2d.beginPath();
            const startX = w - ecgPoints.length;
            for (let i = 0; i < ecgPoints.length; i++) {
                const x = startX + i;
                const y = ecgPoints[i];
                if (i === 0) ctx2d.moveTo(x, y);
                else ctx2d.lineTo(x, y);
            }
            ctx2d.stroke();
            ctx2d.shadowBlur = 0;

            ecgAnimId = requestAnimationFrame(renderFrame);
        };
        ecgAnimId = requestAnimationFrame(renderFrame);
    };

    const drawTrajectoryGraph = () => {
        const ctx2d = trajCanvas.getContext('2d');
        const w = trajCanvas.width;
        const h = trajCanvas.height;
        ctx2d.fillStyle = '#0b0e14';
        ctx2d.fillRect(0, 0, w, h);

        const padL = 38, padR = 16, padT = 16, padB = 24;
        const plotW = w - padL - padR;
        const plotH = h - padT - padB;

        ctx2d.strokeStyle = 'rgba(255,255,255,0.08)';
        ctx2d.fillStyle = 'rgba(255,255,255,0.5)';
        ctx2d.font = '11px sans-serif';
        for (const val of [0, 25, 50, 75, 100]) {
            const y = padT + plotH - (val / 100) * plotH;
            ctx2d.beginPath(); ctx2d.moveTo(padL, y); ctx2d.lineTo(w - padR, y); ctx2d.stroke();
            ctx2d.fillText(String(val), 8, y + 4);
        }

        const primary = activeDossier?.somaticHistory || [];
        trajPlotPoints = [];
        if (primary.length === 0) {
            ctx2d.fillStyle = 'rgba(255,255,255,0.45)';
            ctx2d.fillText('No turn-by-turn somatic telemetry recorded yet for this character.', padL + 20, h / 2);
            return;
        }

        const plotSeries = (series, strokeColor, recordHits = false) => {
            if (series.length === 0) return;
            ctx2d.strokeStyle = strokeColor;
            ctx2d.lineWidth = 2;
            ctx2d.beginPath();
            series.forEach((pt, idx) => {
                const x = series.length === 1 ? padL + plotW / 2 : padL + (idx / (series.length - 1)) * plotW;
                const y = padT + plotH - (Math.max(0, Math.min(100, Number(pt.arousal_score) || 0)) / 100) * plotH;
                if (idx === 0) ctx2d.moveTo(x, y);
                else ctx2d.lineTo(x, y);
            });
            ctx2d.stroke();

            series.forEach((pt, idx) => {
                const x = series.length === 1 ? padL + plotW / 2 : padL + (idx / (series.length - 1)) * plotW;
                const y = padT + plotH - (Math.max(0, Math.min(100, Number(pt.arousal_score) || 0)) / 100) * plotH;
                const ptColor = recordHits ? getModeStyle(pt.nervous_system_mode).color : strokeColor;
                ctx2d.fillStyle = ptColor;
                ctx2d.beginPath();
                ctx2d.arc(x, y, recordHits ? 4.5 : 3.2, 0, Math.PI * 2);
                ctx2d.fill();
                if (recordHits) trajPlotPoints.push({ x, y, pt });
            });
        };

        if (compareHistory.length > 0) {
            plotSeries(compareHistory, 'rgba(130, 180, 255, 0.75)', false);
        }
        plotSeries(primary, '#d4af37', true);
    };

    const renderRoster = () => {
        const rSlug = $realmFilter.val();
        const cat = $catFilter.val();
        const q = String($search.val() || '').trim().toLowerCase();
        const filtered = rosterData.filter(c => {
            if (rSlug !== 'all' && c.realm_slug !== rSlug) return false;
            if (cat !== 'all' && (c.entity_category || 'human') !== cat) return false;
            if (q && !c.display_name.toLowerCase().includes(q)) return false;
            return true;
        });

        if (filtered.length === 0) {
            $roster.html('<div class="lodge-dossier-empty">No matching characters.</div>');
            return;
        }

        $roster.html(filtered.map(c => {
            const activeCls = Number(c.entity_id) === Number(selectedEntityId) ? 'is-selected' : '';
            const somMode = c.latest_somatic?.nervous_system_mode || 'Baseline';
            const dotColor = c.latest_somatic ? getModeStyle(somMode).color : '#555';
            const bpmTxt = c.latest_somatic ? `${c.latest_somatic.estimated_bpm} BPM` : '—';
            return `
                <button type="button" class="lodge-dossier-roster-item ${activeCls}" data-entity-id="${c.entity_id}">
                    <img src="${escapeHtml(c.avatar_url)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'" />
                    <div class="lodge-dossier-roster-meta">
                        <b>${escapeHtml(c.display_name)}</b>
                        <small>${escapeHtml(c.location_name || c.realm_name)}</small>
                    </div>
                    <span class="lodge-dossier-pulse-dot" style="background:${dotColor};" title="${escapeHtml(somMode)} (${bpmTxt})"></span>
                </button>
            `;
        }).join(''));
    };

    const loadDossier = async (entityId) => {
        if (!entityId) return;
        selectedEntityId = Number(entityId);
        renderRoster();
        try {
            const res = await fetch(`${API_BASE}/characters/${entityId}/dossier`, {
                headers: context.getRequestHeaders(),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            activeDossier = data;
            const ent = data.entity;

            $title.text(ent.display_name);
            $subtitle.text(`${ent.realm_name || 'Unassigned'} • ${ent.entity_category || 'human'} • ${ent.has_png ? 'PNG Linked' : 'DB Only'}`);
            if (ent.avatar_url) $avatar.attr('src', ent.avatar_url).show();
            else $avatar.hide();

            // Tab 1: Somatic Telemetry
            const hist = data.somaticHistory || [];
            const latest = hist[hist.length - 1] || null;
            ecgBpm = latest?.estimated_bpm || 72;
            ecgMode = latest?.nervous_system_mode || 'Baseline';
            const mStyle = getModeStyle(ecgMode);
            $bpmVal.text(latest ? String(latest.estimated_bpm) : '72');
            $modeBadge.text(ecgMode).css({ color: mStyle.color, background: mStyle.badgeBg, borderColor: mStyle.color });
            $arousalBadge.text(`Arousal: ${latest ? latest.arousal_score : '--'}/100`);
            $tell.text(latest?.somatic_tell || 'No somatic telemetry recorded yet.');
            $contact.text(latest?.contact_reaction || '—');
            $inertia.text(latest?.lingering_inertia || '—');
            drawTrajectoryGraph();

            // Tab 2: Profile & Bidirectional Card Editor
            $modal.find('#lodge_dossier_ed_name').val(ent.display_name || '');
            $modal.find('#lodge_dossier_ed_cat').val(ent.entity_category || 'human');
            $modal.find('#lodge_dossier_ed_tags').val(ent.card_tags || '');
            $modal.find('#lodge_dossier_ed_desc').val(ent.card_description || ent.summary || '');
            $modal.find('#lodge_dossier_ed_pers').val(ent.card_personality || '');
            $modal.find('#lodge_dossier_ed_scen').val(ent.card_scenario || '');
            $modal.find('#lodge_dossier_ed_first').val(ent.card_first_mes || '');

            const $edRealm = $modal.find('#lodge_dossier_ed_realm').empty();
            for (const r of (data.allRealms || [])) {
                $edRealm.append(`<option value="${r.realm_id}">${escapeHtml(r.realm_name)}</option>`);
            }
            if (ent.home_realm_id) $edRealm.val(String(ent.home_realm_id));

            const erMap = new Map((data.entityRealms || []).map(er => [Number(er.realm_id), er]));
            $modal.find('#lodge_dossier_ed_realms_list').html((data.allRealms || []).map(r => {
                const er = erMap.get(Number(r.realm_id));
                return `
                    <label class="lodge-dossier-realm-row">
                        <input type="checkbox" class="lodge-dossier-er-chk" data-realm-id="${r.realm_id}" ${er ? 'checked' : ''} />
                        <span>${escapeHtml(r.realm_name)}</span>
                        <input type="text" class="text_pole lodge-dossier-er-role" data-realm-id="${r.realm_id}" value="${escapeHtml(er?.realm_role || '')}" placeholder="Role in realm..." />
                    </label>
                `;
            }).join(''));

            // Tab 3: Wardrobe & Location
            const locDisplay = (data.locationName && data.locationNotes && data.locationNotes.toLowerCase() !== data.locationName.toLowerCase())
                ? `${data.locationName} (${data.locationNotes})`
                : (data.locationName || data.locationNotes || 'Unassigned');
            $modal.find('#lodge_dossier_loc').text(locDisplay);
            const $locZone = $modal.find('#lodge_dossier_loc_zone').empty().append('<option value="">(Unassigned)</option>');
            for (const loc of (data.allLocations || [])) {
                $locZone.append(`<option value="${loc.entity_id}" ${Number(data.locationId) === Number(loc.entity_id) ? 'selected' : ''}>${escapeHtml(loc.display_name)}</option>`);
            }
            $modal.find('#lodge_dossier_loc_notes').val(data.locationNotes || '');
            const equippedObj = (data.wardrobeOutfits || []).find(w => Number(w.outfit_id) === Number(data.equippedOutfitId));
            const fallbackOutfit = (data.wardrobeOutfits || [])[0]?.outfit_name || 'Default Attire';
            const cleanWearing = (data.wearingText && data.wearingText.toLowerCase() !== String(ent.display_name || '').toLowerCase()) ? data.wearingText : '';
            const activeWearingName = equippedObj ? equippedObj.outfit_name : (cleanWearing || fallbackOutfit);
            $modal.find('#lodge_dossier_wearing').text(activeWearingName);

            const renderDossierAttireSlots = (attireStateObj) => {
                const $slotsBox = $modal.find('#lodge_dossier_attire_slots');
                const slotDefs = [
                    { key: 'outerwear', label: 'Outerwear', hasClosure: true },
                    { key: 'top', label: 'Top', hasClosure: true },
                    { key: 'bottom', label: 'Bottom', hasClosure: false },
                    { key: 'dress', label: 'Dress', hasClosure: true },
                    { key: 'footwear', label: 'Footwear', hasClosure: false },
                    { key: 'accessories', label: 'Accessories', hasClosure: false },
                    { key: 'intimates', label: 'Intimates', hasClosure: false },
                ];
                const rowsHtml = slotDefs.map(sd => {
                    const g = attireStateObj?.[sd.key];
                    if (!g || !g.item) return '';
                    const visBadge = g.state === 'removed'
                        ? '<span class="lodge-slot-vis-badge is-removed">Removed</span>'
                        : (g.visible ? '<span class="lodge-slot-vis-badge is-visible">Visible</span>' : '<span class="lodge-slot-vis-badge is-concealed">Concealed</span>');
                    const closureSelect = sd.hasClosure ? `
                        <select class="text_pole lodge-dossier-slot-closure" data-slot="${sd.key}" style="width:auto;min-width:110px;">
                            <option value="closed" ${g.closure === 'closed' ? 'selected' : ''}>Closed</option>
                            <option value="unzipped" ${g.closure === 'unzipped' || g.closure === 'open' ? 'selected' : ''}>Unzipped / Open</option>
                            <option value="removed" ${g.closure === 'removed' ? 'selected' : ''}>Removed</option>
                        </select>` : '';
                    const stateSelect = `
                        <select class="text_pole lodge-dossier-slot-state" data-slot="${sd.key}" style="width:auto;min-width:120px;">
                            <option value="normal" ${g.state === 'normal' ? 'selected' : ''}>Normal</option>
                            <option value="partially_undone" ${g.state === 'partially_undone' ? 'selected' : ''}>Partially Undone</option>
                            <option value="unfastened" ${g.state === 'unfastened' ? 'selected' : ''}>Unfastened</option>
                            <option value="disheveled" ${g.state === 'disheveled' ? 'selected' : ''}>Disheveled</option>
                            <option value="damp" ${g.state === 'damp' ? 'selected' : ''}>Damp</option>
                            <option value="removed" ${g.state === 'removed' ? 'selected' : ''}>Removed</option>
                        </select>`;
                    return `
                        <div class="lodge-dossier-slot-state-row">
                            <div style="flex:1;min-width:160px;">
                                <button type="button" class="nexcore-lock-btn" data-lock-field="wearing.${sd.key}" title="Lock/Unlock ${escapeHtml(sd.label)}"></button> <b>${escapeHtml(sd.label)}:</b> <span>${escapeHtml(g.item)}</span> ${visBadge}
                            </div>
                            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                                ${closureSelect}
                                ${stateSelect}
                            </div>
                        </div>
                    `;
                }).filter(Boolean).join('');
                $slotsBox.html(rowsHtml ? `<div style="margin-bottom:8px;"><b style="font-size:0.88em;color:#f3d675;">Live Garment Layers &amp; Visibility</b>${rowsHtml}</div>` : '');
            };
            renderDossierAttireSlots(data.attireState);
            refreshDossierAgendas(ent);
            const syncDossierLocks = (lockArr) => {
                const lset = new Set(Array.isArray(lockArr) ? lockArr : []);
                $modal.find('.nexcore-lock-btn[data-lock-field]').each(function () {
                    const f = $(this).data('lockField');
                    const isL = lset.has(f);
                    $(this).html(isL ? LOCK_SVG_13 : UNLOCK_SVG_13).toggleClass('is-locked', isL).attr('data-locked', isL ? '1' : '0');
                    const $fieldWrap = $(this).closest('.lodge-dossier-state-field, .lodge-dossier-slot-state-row');
                    $fieldWrap.toggleClass('nexcore-field-locked', isL);
                });
            };
            syncDossierLocks(ent.lockedFields || []);
            $modal.off('click.dossierLock').on('click.dossierLock', '.nexcore-lock-btn[data-lock-field]', async function (e) {
                e.preventDefault();
                e.stopPropagation();
                if (!selectedEntityId) return;
                const f = $(this).data('lockField');
                const curL = $(this).attr('data-locked') === '1';
                try {
                    const nextLocks = await toggleEntityFieldLock(selectedEntityId, f, curL);
                    if (activeDossier?.entity) activeDossier.entity.lockedFields = nextLocks;
                    syncDossierLocks(nextLocks);
                } catch (err) {
                    if (typeof toastr !== 'undefined') toastr.error(err.message);
                }
            });

            // Populate unified Active Character State bar
            const $stateRealm = $modal.find('#lodge_dossier_state_realm').empty();
            $stateRealm.append('<option value="">— Unassigned —</option>');
            for (const r of (data.allRealms || [])) {
                $stateRealm.append(`<option value="${r.realm_id}" ${Number(ent.home_realm_id) === Number(r.realm_id) ? 'selected' : ''}>${escapeHtml(r.realm_name)}</option>`);
            }
            const populateDossierStateLocations = (realmIdVal, selectedLocId) => {
                const $stateLoc = $modal.find('#lodge_dossier_state_loc').empty();
                $stateLoc.append('<option value="">— Unassigned —</option>');
                const rid = realmIdVal ? Number(realmIdVal) : null;
                const locs = (data.rosterLocations || data.allLocations || []).filter(loc => {
                    if (!rid) return true;
                    return loc.home_realm_id === null || Number(loc.home_realm_id) === 6 || Number(loc.home_realm_id) === rid;
                });
                for (const loc of locs) {
                    $stateLoc.append(`<option value="${loc.entity_id}" ${Number(selectedLocId) === Number(loc.entity_id) ? 'selected' : ''}>${escapeHtml(loc.display_name)}</option>`);
                }
            };
            populateDossierStateLocations(ent.home_realm_id, data.locationId);
            $stateRealm.off('change.dossierState').on('change.dossierState', function () {
                populateDossierStateLocations($(this).val(), $modal.find('#lodge_dossier_state_loc').val());
            });

            const $stateOutfit = $modal.find('#lodge_dossier_state_outfit').empty();
            $stateOutfit.append('<option value="">— None / Default —</option>');
            for (const w of (data.wardrobeOutfits || [])) {
                $stateOutfit.append(`<option value="${w.outfit_id}" ${Number(data.equippedOutfitId) === Number(w.outfit_id) ? 'selected' : ''}>${escapeHtml(w.outfit_name)}</option>`);
            }
            $modal.find('#lodge_dossier_state_assign').val(data.assignedTo || '');
            $modal.find('#lodge_dossier_state_status').val(data.status || '');
            $modal.off('change.attireSlot').on('change.attireSlot', '.lodge-dossier-slot-closure, .lodge-dossier-slot-state', async function () {
                const slotKey = $(this).data('slot');
                const $r = $(this).closest('.lodge-dossier-slot-state-row');
                const closure = $r.find('.lodge-dossier-slot-closure').val();
                const state = $r.find('.lodge-dossier-slot-state').val();
                try {
                    const res = await fetch(`${API_BASE}/attire/state`, {
                        method: 'POST',
                        headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                        body: JSON.stringify({ entityId: ent.entity_id, slot: slotKey, ...(closure !== undefined ? { closure } : {}), state }),
                    });
                    const d = await res.json();
                    if (res.ok && d?.ok) {
                        renderDossierAttireSlots(d.attireState);
                        if (typeof toastr !== 'undefined') toastr.success(`Updated ${slotKey} state.`);
                    }
                } catch (err) {
                    if (typeof toastr !== 'undefined') toastr.error(`Update failed: ${err.message}`);
                }
            });
            $modal.find('#lodge_dossier_wardrobe_list').html((data.wardrobeOutfits || []).map(o => {
                const isEq = Number(o.outfit_id) === Number(data.equippedOutfitId);
                return `
                    <div class="lodge-dossier-wd-card ${isEq ? 'is-equipped' : ''}">
                        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                            <b>${escapeHtml(o.outfit_name)} <small>(${escapeHtml(o.category || 'general')})</small></b>
                            <button type="button" class="menu_button nexcore-action-btn ${isEq ? 'nexcore-action-btn--active' : 'nexcore-action-btn--primary'} lodge-dossier-equip-btn" data-outfit-id="${o.outfit_id}" ${isEq ? 'disabled' : ''}>${isEq ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg> Equipped' : 'Equip'}</button>
                        </div>
                        <small>${escapeHtml(o.outfit_description || '')}</small>
                    </div>
                `;
            }).join('') || '<div class="lodge-dossier-empty">No wardrobe outfits saved.</div>');

            // Tab 4: Canon Beats & Relationships
            const relLabelMap = {
                currently_located_in: 'Current Location',
                currently_wearing: 'Currently Wearing',
                assigned_to: 'Assigned To',
                status: 'Status',
            };
            const formattedRels = [];
            for (const r of (data.relationships || [])) {
                const pred = String(r.predicate || '');
                const label = relLabelMap[pred] || pred.replace(/_/g, ' ');
                let val = '';
                if (pred === 'currently_wearing') {
                    val = equippedObj ? equippedObj.outfit_name : (cleanWearing || fallbackOutfit);
                } else if (pred === 'currently_located_in') {
                    val = r.object_name || r.notes || '';
                } else if (pred === 'assigned_to') {
                    val = r.notes || (r.object_name && r.object_name.toLowerCase() !== String(ent.display_name || '').toLowerCase() ? r.object_name : '');
                    if (!val || val.toLowerCase() === String(ent.display_name || '').toLowerCase()) {
                        continue;
                    }
                } else {
                    const isSelf = Number(r.object_entity_id) === Number(ent.entity_id);
                    val = isSelf ? (r.notes || '') : (r.object_name || r.notes || '');
                    if (isSelf && (!val || val.toLowerCase() === String(ent.display_name || '').toLowerCase())) {
                        continue;
                    }
                }
                if (!val) continue;
                formattedRels.push(`<div class="lodge-dossier-canon-item"><b>${escapeHtml(label)}</b><div>${escapeHtml(val)}</div></div>`);
            }
            $modal.find('#lodge_dossier_rels_list').html(formattedRels.join('') || '<div class="lodge-dossier-empty">No relationships recorded.</div>');
            $modal.find('#lodge_dossier_frags_list').html((data.fragments || []).map(f => `
                <div class="lodge-dossier-canon-item"><b>#${f.fragment_id} ${escapeHtml(f.title)}</b><div>${escapeHtml(String(f.content || '').slice(0, 260))}</div></div>
            `).join('') || '<div class="lodge-dossier-empty">No linked World Ledger entries.</div>');
        } catch (err) {
            toastr.error(`Dossier load failed: ${err.message}`);
        }
    };

    $modal.on('click', '.lodge-dossier-tab', function () {
        const tab = String($(this).data('tab') || 'somatic');
        $modal.find('.lodge-dossier-tab').removeClass('is-active');
        $(this).addClass('is-active');
        $modal.find('.lodge-dossier-panel').removeClass('is-active');
        $modal.find(`#lodge_dossier_tab_${tab}`).addClass('is-active');
    });

    $roster.on('click', '.lodge-dossier-roster-item', function () {
        loadDossier(Number($(this).data('entity-id')));
    });
    $realmFilter.on('change', renderRoster);
    $catFilter.on('change', renderRoster);
    $search.on('input', renderRoster);

    $compareSelect.on('change', async function () {
        const cid = Number($(this).val());
        if (!cid) {
            compareHistory = [];
            drawTrajectoryGraph();
            return;
        }
        try {
            const res = await fetch(`${API_BASE}/characters/${cid}/dossier`, { headers: context.getRequestHeaders() });
            const d = await res.json();
            compareHistory = d?.somaticHistory || [];
            drawTrajectoryGraph();
        } catch { /* ignore */ }
    });

    $(trajCanvas).on('mousemove click', (e) => {
        if (!trajPlotPoints.length) return;
        const rect = trajCanvas.getBoundingClientRect();
        const mx = (e.clientX - rect.left) * (trajCanvas.width / rect.width);
        const my = (e.clientY - rect.top) * (trajCanvas.height / rect.height);
        let best = null;
        let bestDist = 18;
        for (const item of trajPlotPoints) {
            const d = Math.hypot(item.x - mx, item.y - my);
            if (d < bestDist) {
                bestDist = d;
                best = item.pt;
            }
        }
        if (best) {
            $trajTooltip.html(
                `<b>Turn #${best.message_index ?? '?'} • ${escapeHtml(best.nervous_system_mode)} (${best.estimated_bpm} BPM, Arousal ${best.arousal_score}/100)</b><br/>`
                + `<i>Tell:</i> ${escapeHtml(best.somatic_tell || '—')} | <i>Contact:</i> ${escapeHtml(best.contact_reaction || '—')} | <i>Inertia:</i> ${escapeHtml(best.lingering_inertia || '—')}`,
            );
        }
    });

    $modal.find('#lodge_dossier_save_btn').on('click', async () => {
        if (!selectedEntityId) return;
        const entityRealms = [];
        const primaryId = Number($modal.find('#lodge_dossier_ed_realm').val()) || null;
        $modal.find('.lodge-dossier-er-chk:checked').each((_, el) => {
            const rid = Number($(el).data('realm-id'));
            const role = String($modal.find(`.lodge-dossier-er-role[data-realm-id="${rid}"]`).val() || '').trim();
            entityRealms.push({ realm_id: rid, realm_role: role, is_primary_realm: rid === primaryId });
        });
        try {
            const res = await fetch(`${API_BASE}/characters/${selectedEntityId}/save`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    display_name: $modal.find('#lodge_dossier_ed_name').val(),
                    entity_category: $modal.find('#lodge_dossier_ed_cat').val(),
                    home_realm_id: primaryId,
                    card_tags: $modal.find('#lodge_dossier_ed_tags').val(),
                    card_description: $modal.find('#lodge_dossier_ed_desc').val(),
                    card_personality: $modal.find('#lodge_dossier_ed_pers').val(),
                    card_scenario: $modal.find('#lodge_dossier_ed_scen').val(),
                    card_first_mes: $modal.find('#lodge_dossier_ed_first').val(),
                    entityRealms,
                }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            toastr.success(`Saved dossier to database${data.pngSynced ? ' and synced .png across :8011/:8012' : ''}.`);
            await loadDossier(selectedEntityId);
        } catch (err) {
            toastr.error(`Save failed: ${err.message}`);
        }
    });

    $modal.on('click', '.lodge-dossier-equip-btn', async function () {
        const oid = Number($(this).data('outfit-id'));
        if (!selectedEntityId || !oid) return;
        try {
            const res = await fetch(`${API_BASE}/state/update`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ entityId: selectedEntityId, outfitId: oid }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            toastr.success('Equipped outfit in RP Roster.');
            await loadDossier(selectedEntityId);
        } catch (err) {
            toastr.error(`Equip failed: ${err.message}`);
        }
    });

    $modal.find('#lodge_dossier_loc_save').on('click', async () => {
        if (!selectedEntityId) return;
        const locationId = $modal.find('#lodge_dossier_loc_zone').val() || null;
        const locationNotes = $modal.find('#lodge_dossier_loc_notes').val().trim();
        try {
            await updateLodgeState({
                entityId: selectedEntityId,
                locationId: locationId ? Number(locationId) : null,
                locationNotes,
            });
            const zoneLabel = locationId ? $modal.find('#lodge_dossier_loc_zone option:selected').text() : '';
            const nextDisp = (zoneLabel && locationNotes) ? `${zoneLabel} (${locationNotes})` : (zoneLabel || locationNotes || 'Unassigned');
            $modal.find('#lodge_dossier_loc').text(nextDisp);
            if (typeof toastr !== 'undefined') toastr.success(`Updated location to ${nextDisp}.`);
        } catch (err) {
            if (typeof toastr !== 'undefined') toastr.error(`Location save failed: ${err.message}`);
        }
    });

    $modal.find('#lodge_dossier_backfill_slots').on('click', async () => {
        if (!selectedEntityId) return;
        try {
            const res = await fetch(`${API_BASE}/wardrobe/backfill-slots`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            toastr.success(`Split ${data.updated} legacy outfit(s) into garment layers (${data.total} total).`);
            await loadDossier(selectedEntityId);
        } catch (err) {
            toastr.error(`Backfill failed: ${err.message}`);
        }
    });

    $modal.find('#lodge_dossier_reseed_wd').on('click', async () => {
        if (!selectedEntityId) return;
        try {
            const res = await fetch(`${API_BASE}/wardrobe/seed-starters`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ characterKey: String(selectedEntityId), force: false }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            toastr.success(`Generated ${data.generatedCount || 0} new outfit(s).`);
            await loadDossier(selectedEntityId);
        } catch (err) {
            toastr.error(`Wardrobe top-up failed: ${err.message}`);
        }
    });

    (async () => {
        try {
            const res = await fetch(`${API_BASE}/characters/dossier-list`, { headers: context.getRequestHeaders() });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            rosterData = data.characters || [];
            for (const r of (data.realms || [])) {
                $realmFilter.append(`<option value="${escapeHtml(r.realm_slug)}">${escapeHtml(r.realm_name)}</option>`);
            }
            for (const c of rosterData) {
                $compareSelect.append(`<option value="${c.entity_id}">${escapeHtml(c.display_name)}</option>`);
            }
            const activeName = !context.groupId ? (context.characters || [])[context.characterId]?.name?.toLowerCase() : '';
            const defaultChar = (initialEntityId && rosterData.find(c => c.entity_id === Number(initialEntityId)))
                || (activeName && rosterData.find(c => c.display_name.toLowerCase() === activeName))
                || rosterData[0];
            if (defaultChar) {
                await loadDossier(defaultChar.entity_id);
            } else {
                renderRoster();
            }
            startEcgLoop();
        } catch (err) {
            $roster.html(`<div class="lodge-dossier-empty">Load failed: ${escapeHtml(err.message)}</div>`);
        }
    })();

    const DOSSIER_SIZE_KEY = 'lodge_lore_dossier_size';
    const syncDossierCanvasSizes = () => {
        const ecgParentW = ecgCanvas?.parentElement?.clientWidth || 760;
        const nextEcgW = Math.max(320, ecgParentW - 18);
        if (ecgCanvas && ecgCanvas.width !== nextEcgW) {
            ecgCanvas.width = nextEcgW;
        }
        const trajParentW = trajCanvas?.parentElement?.clientWidth || 760;
        const nextTrajW = Math.max(320, trajParentW - 22);
        if (trajCanvas && trajCanvas.width !== nextTrajW) {
            trajCanvas.width = nextTrajW;
            drawTrajectoryGraph();
        }
    };

    let dossierResizeObserver = null;
    let resizeCleanup = null;

    const setupDossierResize = () => {
        const popupEl = $modal[0]?.closest('dialog.popup, .popup') || document.querySelector('dialog.popup:has(#lodge-lore-dossier-modal), .popup:has(#lodge-lore-dossier-modal)');
        if (!popupEl) return false;

        try {
            const saved = JSON.parse(localStorage.getItem(DOSSIER_SIZE_KEY) || 'null');
            if (saved?.width && saved?.height) {
                const clampW = Math.max(720, Math.min(Math.round(window.innerWidth * 0.96), saved.width));
                const clampH = Math.max(480, Math.min(Math.round(window.innerHeight * 0.94), saved.height));
                popupEl.style.setProperty('width', `${clampW}px`, 'important');
                popupEl.style.setProperty('height', `${clampH}px`, 'important');
            }
        } catch { /* ignore */ }

        if (typeof ResizeObserver !== 'undefined' && !dossierResizeObserver) {
            dossierResizeObserver = new ResizeObserver(() => {
                syncDossierCanvasSizes();
            });
            dossierResizeObserver.observe(popupEl);
        }

        const $handle = $modal.find('.lodge-dossier-resize-handle');
        let resizeDrag = null;

        $handle.off('.lodgeResize').on('pointerdown.lodgeResize', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (e.target.setPointerCapture && e.pointerId != null) {
                try { e.target.setPointerCapture(e.pointerId); } catch { /* ignore */ }
            }
            const rect = popupEl.getBoundingClientRect();
            resizeDrag = {
                pointerId: e.pointerId,
                target: e.target,
                startX: e.clientX,
                startY: e.clientY,
                startW: rect.width,
                startH: rect.height,
            };
        });

        const onMove = (e) => {
            if (!resizeDrag) return;
            e.preventDefault();
            e.stopPropagation();
            const nextW = Math.max(720, Math.min(Math.round(window.innerWidth * 0.96), Math.round(resizeDrag.startW + (e.clientX - resizeDrag.startX))));
            const nextH = Math.max(480, Math.min(Math.round(window.innerHeight * 0.94), Math.round(resizeDrag.startH + (e.clientY - resizeDrag.startY))));
            popupEl.style.setProperty('width', `${nextW}px`, 'important');
            popupEl.style.setProperty('height', `${nextH}px`, 'important');
            syncDossierCanvasSizes();
        };

        const onUp = (e) => {
            if (!resizeDrag) return;
            e.preventDefault();
            e.stopPropagation();
            if (resizeDrag.target?.releasePointerCapture && resizeDrag.pointerId != null) {
                try { resizeDrag.target.releasePointerCapture(resizeDrag.pointerId); } catch { /* ignore */ }
            }
            const rect = popupEl.getBoundingClientRect();
            try {
                localStorage.setItem(DOSSIER_SIZE_KEY, JSON.stringify({
                    width: Math.round(rect.width),
                    height: Math.round(rect.height),
                }));
            } catch { /* ignore */ }
            resizeDrag = null;
            syncDossierCanvasSizes();
        };

        $(window).off('.lodgeDossierResize').on('pointermove.lodgeDossierResize', onMove).on('pointerup.lodgeDossierResize pointercancel.lodgeDossierResize', onUp);

        resizeCleanup = () => {
            $(window).off('.lodgeDossierResize');
            $handle.off('.lodgeResize');
            if (dossierResizeObserver) {
                dossierResizeObserver.disconnect();
                dossierResizeObserver = null;
            }
        };

        syncDossierCanvasSizes();
        return true;
    };

    requestAnimationFrame(() => setupDossierResize());
    setTimeout(() => setupDossierResize(), 50);
    setTimeout(() => setupDossierResize(), 150);
    setTimeout(() => setupDossierResize(), 350);

    const refreshDossierAgendas = async (ent) => {
        if (!ent?.entity_id) return;
        try {
            const res = await fetch(`${API_BASE}/agendas?entity_id=${ent.entity_id}`, { headers: context.getRequestHeaders() });
            const data = await res.json();
            const $list = $modal.find('#nexcore_dossier_agendas_list').empty();
            for (const ag of (data.agendas || [])) {
                const $row = $(`<div class="nexcore-edge-pill" style="justify-content:space-between;width:100%;"><span><b>${escapeHtml(ag.goal_title)}</b> (${escapeHtml(ag.phase)} • ${ag.somatic_escalation_bpm} BPM)</span><button type="button" class="menu_button nexcore-action-btn nexcore-action-btn--danger">&times;</button></div>`);
                $row.find('button').on('click', async () => {
                    await fetch(`${API_BASE}/agendas/${ag.agenda_id}`, { method: 'DELETE', headers: context.getRequestHeaders() });
                    refreshDossierAgendas(ent);
                });
                $list.append($row);
            }
        } catch { /* ignore */ }
    };

    $modal.find('#nexcore_dossier_ag_add').on('click', async () => {
        if (!selectedEntityId) return;
        const goal = $modal.find('#nexcore_dossier_ag_goal').val().trim();
        if (!goal) return;
        await fetch(`${API_BASE}/agendas`, {
            method: 'POST',
            headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({
                entity_id: selectedEntityId,
                realm_id: activeDossier?.entity?.home_realm_id || 1,
                goal_title: goal,
                phase: $modal.find('#nexcore_dossier_ag_phase').val(),
                somatic_escalation_bpm: Number($modal.find('#nexcore_dossier_ag_bpm').val()) || 115,
            }),
        });
        $modal.find('#nexcore_dossier_ag_goal').val('');
        refreshDossierAgendas(activeDossier?.entity);
    });

    $modal.find('#lodge_dossier_state_save').on('click', async () => {
        if (!selectedEntityId) return;
        const realmVal = $modal.find('#lodge_dossier_state_realm').val();
        const locVal = $modal.find('#lodge_dossier_state_loc').val();
        const outfitVal = $modal.find('#lodge_dossier_state_outfit').val();
        const assignedTo = $modal.find('#lodge_dossier_state_assign').val().trim();
        const status = $modal.find('#lodge_dossier_state_status').val().trim();
        try {
            await updateLodgeState({
                entityId: selectedEntityId,
                homeRealmId: realmVal ? Number(realmVal) : null,
                locationId: locVal ? Number(locVal) : null,
                outfitId: outfitVal ? Number(outfitVal) : null,
                assignedTo,
                status,
            });
            if (typeof toastr !== 'undefined') toastr.success('Character state saved.');
            await loadDossier(selectedEntityId);
        } catch (err) {
            if (typeof toastr !== 'undefined') toastr.error(`Save state failed: ${err.message}`);
        }
    });

    $modal.find('#lodge_dossier_state_sprites').on('click', () => {
        if (!selectedEntityId) return;
        openSpriteEngineModal({ entityId: selectedEntityId });
    });

    await openNexcorePopup(context, $modal, context.POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        okButton: 'Close',
    });
    if (resizeCleanup) resizeCleanup();
    $(window).off('.lodgeDossierResize');
    if (dossierResizeObserver) dossierResizeObserver.disconnect();
    if (ecgAnimId) cancelAnimationFrame(ecgAnimId);
}

jQuery(async () => {
    const context = SillyTavern.getContext();
    const html = await context.renderExtensionTemplateAsync(`third-party/${EXTENSION_NAME}`, 'settings');
    $('#extensions_settings2').append(html);
    bindSettingsUI();
    applyLodgeTheme();
    injectCharacterWardrobeButtons();
    syncActiveContextCharacters();

    const observeTarget = (el) => {
        if (!el) return;
        const obs = new MutationObserver(() => injectCharacterWardrobeButtons());
        obs.observe(el, { childList: true, subtree: false });
    };
    observeTarget(document.querySelector('#rm_ch_create_block .form_create_bottom_buttons_block'));
    observeTarget(document.getElementById('extensionsMenu'));

    const spriteInventoryCache = new Map();
    const lastStageSwitchByMsg = new Map();

    const stripAvatarExt = (avatarName) => String(avatarName || '')
        .trim()
        .replace(/\.(png|webp|jpg|jpeg|gif)$/i, '');

    const resolveFolderFromCharacterObj = (ch) => {
        if (!ch) return '';
        const stem = stripAvatarExt(ch.avatar);
        if (stem) return stem;
        return String(ch.name || '').trim();
    };

    const resolveCharacterFolderFromMessage = (messageId) => {
        const ctx = SillyTavern.getContext();
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const idx = Number.isInteger(Number(messageId)) ? Number(messageId) : (chat.length - 1);
        const msg = chat[idx];
        if (!msg || msg.is_user || msg.is_system) return '';

        const chars = Array.isArray(ctx?.characters) ? ctx.characters : [];
        if (msg.original_avatar) {
            const stem = stripAvatarExt(msg.original_avatar);
            if (stem) return stem;
        }
        const byName = chars.find(c => c && (c.name === msg.name || stripAvatarExt(c.avatar) === msg.name));
        if (byName) return resolveFolderFromCharacterObj(byName);

        if (ctx?.characterId !== undefined && ctx?.characterId !== null && chars[ctx.characterId]) {
            return resolveFolderFromCharacterObj(chars[ctx.characterId]);
        }
        return String(msg.name || '').trim();
    };

    const resolveActiveChatCharacterFolder = () => {
        const ctx = SillyTavern.getContext();
        const chars = Array.isArray(ctx?.characters) ? ctx.characters : [];
        if (ctx?.characterId !== undefined && ctx?.characterId !== null && chars[ctx.characterId]) {
            return resolveFolderFromCharacterObj(chars[ctx.characterId]);
        }
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        for (let i = chat.length - 1; i >= 0; i--) {
            const m = chat[i];
            if (m && !m.is_user && !m.is_system) {
                const f = resolveCharacterFolderFromMessage(i);
                if (f) return f;
            }
        }
        if (ctx?.groupId && Array.isArray(ctx?.groups)) {
            const grp = ctx.groups.find(g => g?.id === ctx.groupId);
            const firstMem = Array.isArray(grp?.members) ? grp.members[0] : '';
            const memStem = stripAvatarExt(firstMem);
            if (memStem) return memStem;
        }
        return '';
    };

    const fetchCharacterSpriteInventory = async (folderName, forceRefresh = false) => {
        const key = String(folderName || '').trim().toLowerCase();
        if (!key) return null;
        if (!forceRefresh && spriteInventoryCache.has(key)) {
            return spriteInventoryCache.get(key);
        }
        try {
            const ctx = SillyTavern.getContext();
            const res = await fetch(`${API_BASE}/sprites/inventory?folder=${encodeURIComponent(folderName)}`, {
                headers: ctx?.getRequestHeaders ? ctx.getRequestHeaders() : {},
            });
            if (!res.ok) return null;
            const data = await res.json();
            if (data?.ok) {
                spriteInventoryCache.set(key, data);
                return data;
            }
        } catch { /* ignore */ }
        return null;
    };

    window.__lodgeLoreBustSpriteCache = (folderName) => {
        if (!folderName) {
            spriteInventoryCache.clear();
            return;
        }
        spriteInventoryCache.delete(String(folderName).trim().toLowerCase());
    };

    const EMOTION_PATTERNS = [
        { key: 'joy', patterns: [/\b(laugh(?:s|ed|ing)?|laughter|smil(?:e|es|ed|ing)|delight(?:ed)?|cheerful(?:ly)?|warmth|warmly|beam(?:s|ed|ing)?|grin(?:s|ned|ning)?|happy|happiness|elated|brighten(?:s|ed|ing)?|joy(?:ful|ous)?|radiant)\b/gi] },
        { key: 'amusement', patterns: [/\b(smirk(?:s|ed|ing)?|teas(?:e|es|ed|ing)|playful(?:ly)?|wry(?:ly)?|chuckl(?:e|es|ed|ing)|amus(?:e|ed|ing)|mischiev(?:ous|ously)|banter|quip(?:s|ped)?|snicker(?:s|ed|ing)?|giggl(?:e|es|ed|ing)|wicked grin|arch(?:ed|es)? (?:a |an |one )?brow)\b/gi] },
        { key: 'desire', patterns: [/\b(purr(?:s|ed|ing)?|longing|intimat(?:e|ely|cy)|blush(?:es|ed|ing)?|sensual(?:ly)?|adoration|desire|hunger|breathless(?:ly)?|shiver(?:s|ed|ing)?|flush(?:ed|ing)?|bit(?:e|es|ing)? (?:her|his|their) lip|sultry|seduct(?:ive|ively)|murmur(?:s|ed|ing)?|lean(?:s|ed|ing)? in close)\b/gi] },
        { key: 'annoyance', patterns: [/\b(sigh(?:s|ed|ing)?|eye[- ]?roll|roll(?:s|ed|ing)? (?:her|his|their) eyes|irritat(?:e|ed|ing)|impatient(?:ly)?|miffed|annoy(?:ed|ing)?|exasperat(?:e|ed|ing)|scoff(?:s|ed|ing)?|tch|huff(?:s|ed|ing)?|deadpan)\b/gi] },
        { key: 'anger', patterns: [/\b(glar(?:e|es|ed|ing)|snap(?:s|ped|ping)?|furious(?:ly)?|anger|angry|rage|scowl(?:s|ed|ing)?|snarl(?:s|ed|ing)?|fierce(?:ly)?|seeth(?:e|es|ed|ing)|clench(?:ed|ing)? (?:her|his|their) jaw|barked|coldly)\b/gi] },
        { key: 'sadness', patterns: [/\b(sorrow|tear(?:s|ful)?|melanchol(?:y|ic)|hurt|heavy[- ]hearted|sad(?:ly|ness)?|grief|sob(?:s|bed|bing)?|weep(?:s|ing)?|ache(?:s|d|ing)?|wistful(?:ly)?|somber(?:ly)?|frown(?:s|ed|ing)?|downcast)\b/gi] },
        { key: 'surprise', patterns: [/\b(gasp(?:s|ed|ing)?|widen(?:ed|s|ing)?|stunned|brows? shot up|eyebrows? (?:rose|raised|lifted|shot up)|startl(?:e|ed|ing)|shock(?:ed|ing)?|astonish(?:ed|ing)?|jaw drop(?:ped|s)?|wide[- ]eyed)\b/gi] },
    ];

    const classifyLodgeLoreEmotion = (text, availableSprites = {}) => {
        const clean = String(text || '').trim();
        if (!clean) return 'neutral';

        const scores = {};
        for (const entry of EMOTION_PATTERNS) {
            if (!availableSprites[entry.key]?.exists) continue;
            let score = 0;
            for (const rx of entry.patterns) {
                const matches = clean.match(rx);
                if (matches) score += matches.length;
            }
            if (score > 0) scores[entry.key] = score;
        }

        let bestEmotion = 'neutral';
        let bestScore = 0;
        for (const [em, sc] of Object.entries(scores)) {
            if (sc > bestScore) {
                bestScore = sc;
                bestEmotion = em;
            }
        }
        return bestEmotion;
    };

    const STAGE_STATE_STORAGE_KEY = 'lodge_lore_stage_state';
    let currentStageState = { characterName: '', emotion: '', messageId: -1 };

    const saveStageEmotionState = (state) => {
        currentStageState = { ...state };
        try {
            const raw = sessionStorage.getItem(STAGE_STATE_STORAGE_KEY);
            const map = raw ? JSON.parse(raw) : {};
            const key = String(state.characterName || '').trim().toLowerCase();
            if (key) {
                map[key] = currentStageState;
                sessionStorage.setItem(STAGE_STATE_STORAGE_KEY, JSON.stringify(map));
            }
        } catch { /* ignore */ }
    };

    const getSavedStageEmotionState = (characterName) => {
        try {
            const raw = sessionStorage.getItem(STAGE_STATE_STORAGE_KEY);
            const map = raw ? JSON.parse(raw) : {};
            const key = String(characterName || '').trim().toLowerCase();
            return key && map?.[key] ? map[key] : null;
        } catch {
            return null;
        }
    };

    const hideBuiltInExpressionHolder = () => {
        document.querySelectorAll('#expression-wrapper, #visual-novel-wrapper, #expression-holder, .expression-holder')
            .forEach((el) => {
                el.style.setProperty('display', 'none', 'important');
                el.style.setProperty('visibility', 'hidden', 'important');
                el.style.setProperty('pointer-events', 'none', 'important');
            });
    };

    const ensureStageExpressionElements = () => {
        hideBuiltInExpressionHolder();
        let holder = document.getElementById('lodge-sprite-stage');
        let img = document.getElementById('lodge-sprite-img');
        if (!holder) {
            holder = document.createElement('div');
            holder.id = 'lodge-sprite-stage';
            document.body.appendChild(holder);
        }
        if (!img) {
            img = document.createElement('img');
            img.id = 'lodge-sprite-img';
            img.addEventListener('load', () => {
                if (typeof window.__lodgeLoreSyncStageHudPos === 'function') {
                    window.__lodgeLoreSyncStageHudPos();
                }
            });
            holder.appendChild(img);
        }
        let badge = holder.querySelector('.lodge-sprite-stage-badge');
        if (!badge) {
            badge = document.createElement('span');
            badge.className = 'lodge-sprite-stage-badge';
            holder.appendChild(badge);
        }
        return { holder, img, badge };
    };

    const hideLodgeSpriteStage = () => {
        const holder = document.getElementById('lodge-sprite-stage');
        const img = document.getElementById('lodge-sprite-img');
        const badge = holder?.querySelector('.lodge-sprite-stage-badge');
        if (img) img.removeAttribute('src');
        if (badge) badge.textContent = '';
        if (holder) holder.style.setProperty('display', 'none', 'important');
    };

    const applyStageSprite = (folderName, emotion, inv, messageId = -1) => {
        const sprites = inv?.sprites || {};
        const chosen = (sprites[emotion]?.exists ? emotion : (sprites.neutral?.exists ? 'neutral' : ''));
        if (!chosen) {
            hideLodgeSpriteStage();
            return false;
        }

        // Guard against stale/lower-priority background updates overwriting a newer messageId's emotion with neutral
        if (
            chosen === 'neutral' &&
            currentStageState.characterName.toLowerCase() === String(folderName || '').toLowerCase() &&
            currentStageState.emotion &&
            currentStageState.emotion !== 'neutral' &&
            Number(messageId) >= 0 &&
            Number(messageId) <= Number(currentStageState.messageId)
        ) {
            return false;
        }

        const item = sprites[chosen];
        const targetUrl = item.publicUrl || item.url;
        if (!targetUrl) return false;

        const { holder, img, badge } = ensureStageExpressionElements();
        holder.style.removeProperty('display');
        holder.style.visibility = 'visible';
        if (img.getAttribute('src') !== targetUrl) {
            img.src = targetUrl;
        }
        img.alt = `${folderName} (${chosen})`;
        img.style.visibility = 'visible';
        if (badge) {
            badge.textContent = `${folderName} · ${chosen}`;
        }
        saveStageEmotionState({ characterName: folderName, emotion: chosen, messageId: Number(messageId) });
        if (typeof window.__lodgeLoreApplySpritePos === 'function') window.__lodgeLoreApplySpritePos();
        console.log(`[lodge-lore] Sprite switched: ${folderName} -> ${chosen} (${targetUrl})`);
        return true;
    };

    const handleStageSpriteForMessage = async (messageId) => {
        const ctx = SillyTavern.getContext();
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const idx = Number.isInteger(Number(messageId)) ? Number(messageId) : (chat.length - 1);
        const msg = chat[idx];
        if (!msg || msg.is_user || msg.is_system) return;

        if (ctx?.groupId) {
            const grp = Array.isArray(ctx.groups) ? ctx.groups.find(g => g.id === ctx.groupId) : null;
            const hideMuted = Boolean(grp?.hideMutedSprites || $('#rm_group_hidemutedsprites').is(':checked'));
            if (hideMuted && Array.isArray(grp?.disabled_members)) {
                const msgChar = Array.isArray(ctx.characters)
                    ? ctx.characters.find(c => (msg.original_avatar && c.avatar === msg.original_avatar) || String(c.name || '').toLowerCase() === String(msg.name || '').toLowerCase())
                    : null;
                if (msgChar?.avatar && grp.disabled_members.includes(msgChar.avatar)) {
                    hideLodgeSpriteStage();
                    return;
                }
            }
        }
        const folderName = resolveCharacterFolderFromMessage(idx);
        if (!folderName) return;

        const text = String(msg.mes || '');
        const dedupeKey = `${ctx?.chatId || 'chat'}:${idx}`;
        if (lastStageSwitchByMsg.get(dedupeKey) === text.length && text.length > 0) return;

        const inv = await fetchCharacterSpriteInventory(folderName);
        if (!inv || inv.existingCount === 0) return;

        const emotion = classifyLodgeLoreEmotion(text, inv.sprites);
        lastStageSwitchByMsg.set(dedupeKey, text.length);
        applyStageSprite(inv.folderName || folderName, emotion, inv, idx);
    };

    $(document).on('nc:group-hide-muted-changed', () => {
        const c = SillyTavern.getContext();
        if (!c?.groupId) return;
        const grp = Array.isArray(c.groups) ? c.groups.find(g => g.id === c.groupId) : null;
        const hideMuted = Boolean(grp?.hideMutedSprites || $('#rm_group_hidemutedsprites').is(':checked'));
        if (!hideMuted) return;
        const chat = Array.isArray(c.chat) ? c.chat : [];
        const lastAi = [...chat].reverse().find(m => m && !m.is_user && !m.is_system);
        if (!lastAi) return;
        const chObj = Array.isArray(c.characters)
            ? c.characters.find(ch => (lastAi.original_avatar && ch.avatar === lastAi.original_avatar) || String(ch.name || '').toLowerCase() === String(lastAi.name || '').toLowerCase())
            : null;
        if (chObj?.avatar && Array.isArray(grp?.disabled_members) && grp.disabled_members.includes(chObj.avatar)) {
            hideLodgeSpriteStage();
        }
    });

    const handleStageSpriteOnChatChanged = async () => {
        const folderName = resolveActiveChatCharacterFolder();
        if (!folderName) {
            hideLodgeSpriteStage();
            return;
        }
        const inv = await fetchCharacterSpriteInventory(folderName);
        if (!inv || inv.existingCount === 0) {
            hideLodgeSpriteStage();
            return;
        }
        const ctx = SillyTavern.getContext();
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const lastAiIdx = (() => {
            for (let i = chat.length - 1; i >= 0; i--) {
                if (chat[i] && !chat[i].is_user && !chat[i].is_system) return i;
            }
            return -1;
        })();
        let emotion = lastAiIdx >= 0 ? classifyLodgeLoreEmotion(chat[lastAiIdx].mes, inv.sprites) : 'neutral';
        if (emotion === 'neutral' && lastAiIdx < 0) {
            const saved = getSavedStageEmotionState(inv.folderName || folderName);
            if (saved?.emotion && inv.sprites?.[saved.emotion]?.exists) {
                emotion = saved.emotion;
            }
        }
        applyStageSprite(inv.folderName || folderName, emotion, inv, lastAiIdx);
    };

    const parseDirectorDbQueryTag = (rawBody) => {
        const raw = String(rawBody || '').trim();
        if (!raw) return null;
        const payload = {};
        if (raw.includes('|')) {
            const parts = raw.split('|').map(s => s.trim()).filter(Boolean);
            if (parts.length === 0) return null;
            const firstKv = parts[0].match(/^([a-zA-Z_]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(.+))$/);
            if (firstKv) {
                payload[firstKv[1].toLowerCase()] = (firstKv[2] ?? firstKv[3] ?? firstKv[4] ?? '').trim();
            } else {
                payload.action = parts[0].toLowerCase();
            }
            for (let i = 1; i < parts.length; i++) {
                const m = parts[i].match(/^([a-zA-Z_]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(.+))$/);
                if (m) {
                    payload[m[1].toLowerCase()] = (m[2] ?? m[3] ?? m[4] ?? '').trim();
                }
            }
        } else {
            const kvRegex = /([a-zA-Z_]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))/g;
            let matchedAny = false;
            let m;
            while ((m = kvRegex.exec(raw)) !== null) {
                matchedAny = true;
                payload[m[1].toLowerCase()] = (m[2] ?? m[3] ?? m[4] ?? '').trim();
            }
            if (!payload.action) {
                const leadingBare = raw.replace(kvRegex, '').trim().split(/\s+/)[0];
                if (leadingBare) payload.action = leadingBare.toLowerCase();
                else if (!matchedAny) return null;
            }
        }
        if (payload.action) payload.action = String(payload.action).trim().toLowerCase();
        return payload.action ? payload : null;
    };

    const handleDirectorDbQueryTag = async (messageId) => {
        const ctx = SillyTavern.getContext();
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const idx = Number.isInteger(Number(messageId)) ? Number(messageId) : (chat.length - 1);
        const msg = chat[idx];
        if (!msg || msg.is_user || msg.is_system) return;

        const latestUserIdx = (() => {
            for (let i = chat.length - 1; i >= 0; i--) {
                if (chat[i]?.is_user) return i;
            }
            return -1;
        })();
        if (latestUserIdx !== directorQueryLastUserIdx) {
            directorQueryLastUserIdx = latestUserIdx;
            directorQueryHopCount = 0;
        }
        const rawText = String(msg.mes || '');
        const tagMatch = rawText.match(/\[\[DB_QUERY:\s*([^\]]+)\]\]/i);
        if (!tagMatch) {
            if (window.__nexcoreDbQueryInFlight && Number(window.__nexcoreDbQueryTargetMsgId) === idx) {
                window.__nexcoreDbQueryInFlight = false;
                window.__nexcoreDbQueryTargetMsgId = null;
            }
            return;
        }

        const stripDbNoise = (s) => String(s || '')
            .replace(/\[DIRECTOR DATABASE RESULT[\s\S]*?\[\/DIRECTOR DATABASE RESULT\]/gi, '')
            .replace(/\[\[DB_QUERY:\s*[^\]]+\]\]/gi, '')
            .trim();

        const DB_PILL_SVG = '<svg class="nexcore-lucide-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5V19A9 3 0 0 0 21 19V5"/><path d="M3 12A9 3 0 0 0 21 12"/></svg>';

        if (directorQueryHopCount >= 2) {
            const cleaned = stripDbNoise(rawText);
            msg.mes = cleaned;
            if (Array.isArray(msg.swipes) && Number.isInteger(msg.swipe_id) && msg.swipes[msg.swipe_id] !== undefined) {
                msg.swipes[msg.swipe_id] = cleaned;
            }
            const $m = $(`#chat .mes[mesid="${idx}"] .mes_text`);
            if ($m.length > 0 && (/\[\[DB_QUERY:/i.test($m.html()) || /\[DIRECTOR DATABASE RESULT/i.test($m.html()))) {
                $m.html(stripDbNoise($m.html()));
            }
            if (typeof ctx.saveChat === 'function') ctx.saveChat().catch(() => {});
            return;
        }

        const parsed = parseDirectorDbQueryTag(tagMatch[1]);
        if (!parsed || !parsed.action) return;

        directorQueryHopCount++;
        window.__nexcoreDbQueryInFlight = true;
        window.__nexcoreDbQueryTargetMsgId = idx;
        clearTimeout(window.__nexcoreDbQuerySafetyTimer);
        window.__nexcoreDbQuerySafetyTimer = setTimeout(() => {
            window.__nexcoreDbQueryInFlight = false;
            window.__nexcoreDbQueryTargetMsgId = null;
        }, 30000);
        const preTagText = stripDbNoise(rawText.slice(0, tagMatch.index));
        const $mesText = $(`#chat .mes[mesid="${idx}"] .mes_text`);
        const formattedPre = typeof ctx.messageFormatting === 'function'
            ? ctx.messageFormatting(preTagText, msg.name, msg.is_system, msg.is_user, idx)
            : escapeHtml(preTagText).replace(/\n/g, '<br>');
        if ($mesText.length > 0) {
            const loadingPill = `<div class="nexcore-db-query-pill is-loading">${DB_PILL_SVG}<span>Querying database (${escapeHtml(parsed.action)})...</span></div>`;
            $mesText.html(formattedPre ? `${formattedPre}${loadingPill}` : loadingPill);
        }

        const clientStart = performance.now();
        try {
            const dqPayload = { allow_cross_realm: true, ...parsed };
            const res = await fetch(`${API_BASE}/director-query`, {
                method: 'POST',
                headers: { ...ctx.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify(dqPayload),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
            const elapsedMs = Number.isFinite(Number(data.elapsedMs)) ? Number(data.elapsedMs) : Math.round(performance.now() - clientStart);

            msg.mes = preTagText;
            if (Array.isArray(msg.swipes) && Number.isInteger(msg.swipe_id) && msg.swipes[msg.swipe_id] !== undefined) {
                msg.swipes[msg.swipe_id] = preTagText;
            }

            if ($mesText.length > 0) {
                const pillHtml = `
                    <details class="nexcore-db-query-pill">
                        <summary>${DB_PILL_SVG}<span>DB Query (${Number(data.rowCount || 0)} rows &bull; ${elapsedMs}ms)</span></summary>
                        <pre class="nexcore-db-query-detail">${escapeHtml(data.formattedText || 'No matching rows.')}</pre>
                    </details>`;
                $mesText.html(formattedPre ? `${formattedPre}${pillHtml}` : pillHtml);
            }

            if (typeof ctx.saveChat === 'function') {
                ctx.saveChat().catch(() => {});
            }

            pendingDirectorQueryResult =
                `[DIRECTOR DATABASE RESULT — ${parsed.action} SUCCEEDED (${Number(data.rowCount || 0)} rows)]\n` +
                `${data.formattedText || 'No matching rows.'}\n` +
                `[/DIRECTOR DATABASE RESULT]\n` +
                `[INSTRUCTION: The database query above has ALREADY completed. Do NOT emit another [[DB_QUERY]] tag. Immediately continue your response by presenting the full, exact diagnostic findings and numbers from the result above clearly to the user.]`;
            setTimeout(() => {
                const liveCtx = SillyTavern.getContext();
                if (typeof liveCtx?.generate === 'function') {
                    liveCtx.generate('continue');
                } else if (typeof window.Generate === 'function') {
                    window.Generate('continue');
                }
            }, 0);
        } catch (err) {
            window.__nexcoreDbQueryInFlight = false;
            window.__nexcoreDbQueryTargetMsgId = null;
            console.warn('[nexcore] [[DB_QUERY]] failed:', err.message);
            const fallbackText = stripDbNoise(rawText);
            msg.mes = fallbackText;
            if (Array.isArray(msg.swipes) && Number.isInteger(msg.swipe_id) && msg.swipes[msg.swipe_id] !== undefined) {
                msg.swipes[msg.swipe_id] = fallbackText;
            }
            if ($mesText.length > 0) {
                const errPill = `
                    <div class="nexcore-db-query-pill is-error">
                        ${DB_PILL_SVG}<span>DB Query failed (${escapeHtml(err.message || 'error')})</span>
                    </div>`;
                const formattedFallback = typeof ctx.messageFormatting === 'function'
                    ? ctx.messageFormatting(fallbackText, msg.name, msg.is_system, msg.is_user, idx)
                    : escapeHtml(fallbackText).replace(/\n/g, '<br>');
                $mesText.html(formattedFallback ? `${formattedFallback}${errPill}` : errPill);
            }
            if (typeof ctx.saveChat === 'function') {
                ctx.saveChat().catch(() => {});
            }
        }
    };

    const loggedSomaticMessageKeys = new Set();
    const renderSomaticPillForMessage = (messageId, { logToDb = false } = {}) => {
        const ctx = SillyTavern.getContext();
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const idx = Number.isInteger(Number(messageId)) ? Number(messageId) : (chat.length - 1);
        const msg = chat[idx];
        if (!msg || msg.is_user || msg.is_system) return;

        const $mesText = $(`#chat .mes[mesid="${idx}"] .mes_text`);
        if ($mesText.length === 0) return;

        const rawText = String(msg.mes || '');
        const match = rawText.match(/<somatic>([\s\S]*?)(?:<\/somatic>|$)/i);
        const bareMatch = (!match && /(?:Somatic Tell|Contact\s*(?:&|and)\s*Sensory|Lingering Inertia)\s*:/i.test(rawText))
            ? rawText.match(/(?:^|\n)\s*(?:[-*]\s*)?(?:\*{0,2})Nervous System Mode\s*:[\s\S]*$/i)
            : null;
        if (!match && !bareMatch) return;

        const somaticBody = String((match ? match[1] : bareMatch[0]) || '').trim();
        if (!somaticBody) return;

        if (logToDb) {
            const chatId = ctx?.getCurrentChatId ? ctx.getCurrentChatId() : (ctx?.chatId || 'active');
            const dedupeKey = `${chatId}:${idx}:${msg.name || ''}`;
            if (!loggedSomaticMessageKeys.has(dedupeKey)) {
                loggedSomaticMessageKeys.add(dedupeKey);
                fetch(`${API_BASE}/somatic/log`, {
                    method: 'POST',
                    headers: { ...ctx.getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        characterName: msg.name || '',
                        chatId: String(chatId || ''),
                        messageIndex: idx,
                        rawSomaticText: somaticBody,
                    }),
                })
                    .then(r => r.ok ? r.json() : null)
                    .then((logged) => {
                        if (logged?.ok && typeof window.__lodgeLoreRefreshStageHud === 'function') {
                            window.__lodgeLoreRefreshStageHud({ focusCharacterName: msg.name || '', fromSpeaker: true });
                        }
                    })
                    .catch(() => {});
            }
        }

        $mesText.parent().find('.lodge-somatic-pill').remove();
        $mesText.find('somatic').remove();
        $mesText.find('ul, p').each((_, el) => {
            const txt = $(el).text();
            if (/^\s*(?:[-*]\s*)?(?:Nervous System Mode|Somatic Tell(?:\s*(?:&|and)\s*Posture)?|Contact\s*(?:&|and)\s*Sensory\s*Reaction|Lingering Inertia)\s*:/i.test(txt)) {
                $(el).remove();
            }
        });
        const html = $mesText.html();
        const cleanedHtml = html
            .replace(/<somatic>[\s\S]*?(?:<\/somatic>|$)/gi, '')
            .replace(/&lt;somatic&gt;[\s\S]*?(?:&lt;\/somatic&gt;|$)/gi, '')
            .replace(/(?:<br\s*\/?>|\n|\r)*\s*(?:<[^\/][^>]*>\s*)*(?:[-*]\s*)?(?:\*{0,2}|<\/?strong>|<\/?em>)*Nervous System Mode\s*:[\s\S]*$/i, '')
            .replace(/(?:<br\s*\/?>\s*)+$/i, '');
        $mesText.html(cleanedHtml);

        const $pill = $(`
            <details class="lodge-somatic-pill">
                <summary>💓 Somatic</summary>
                <div class="lodge-somatic-body"></div>
            </details>
        `);
        $pill.find('.lodge-somatic-body').text(somaticBody);
        $pill.on('click mousedown pointerdown', (e) => e.stopPropagation());
        $mesText.after($pill);
    };

    const renderAllSomaticPills = () => {
        const ctx = SillyTavern.getContext();
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const start = Math.max(0, chat.length - 40);
        for (let i = start; i < chat.length; i++) {
            renderSomaticPillForMessage(i);
        }
    };

    // =========================================================================
    // Docked Stage Biometrics HUD (Live Sprite-Stage ECG & Group Cast Switcher)
    // =========================================================================
    const STAGE_HUD_COLLAPSE_KEY = 'lodge_lore_stage_hud_collapsed';
    const STAGE_HUD_SIZE_KEY = 'lodge_lore_stage_hud_size';
    const STAGE_HUD_POS_KEY = 'lodge_lore_stage_hud_pos';
    const HUD_MODE_META = {
        'Baseline': { color: '#2ecc71', badgeBg: 'rgba(46, 204, 113, 0.16)', amp: 0.85 },
        'Guarded Tension': { color: '#f39c12', badgeBg: 'rgba(243, 156, 18, 0.18)', amp: 1.05 },
        'Heightened Arousal': { color: '#ff4d6d', badgeBg: 'rgba(255, 77, 109, 0.2)', amp: 1.25 },
        'Adrenaline Spike': { color: '#c04dff', badgeBg: 'rgba(192, 77, 255, 0.22)', amp: 1.45 },
    };
    const getHudModeStyle = (mode) => HUD_MODE_META[mode] || HUD_MODE_META['Baseline'];

    const hudPqrstSample = (p) => {
        if (p > 0.10 && p < 0.18) return -0.18 * Math.sin(((p - 0.10) / 0.08) * Math.PI);
        if (p >= 0.22 && p < 0.25) return 0.16;
        if (p >= 0.25 && p < 0.29) return -1.0 * Math.sin(((p - 0.25) / 0.04) * Math.PI);
        if (p >= 0.29 && p < 0.33) return 0.32 * Math.sin(((p - 0.29) / 0.04) * Math.PI);
        if (p >= 0.42 && p < 0.56) return -0.26 * Math.sin(((p - 0.42) / 0.14) * Math.PI);
        return 0;
    };

    let stageHudCast = [];
    let stageHudSelectedName = '';
    let stageHudAutoFollow = true;
    let stageHudCollapsed = false;
    try { stageHudCollapsed = localStorage.getItem(STAGE_HUD_COLLAPSE_KEY) === '1'; } catch { /* ignore */ }
    let stageHudEcgAnimId = null;
    let stageHudEcgPhase = 0;
    let stageHudEcgPoints = [];

    const ensureStageBiometricsHud = () => {
        let hud = document.getElementById('lodge-stage-biometrics-hud');
        if (hud) return hud;
        hud = document.createElement('div');
        hud.id = 'lodge-stage-biometrics-hud';
        if (stageHudCollapsed) hud.classList.add('is-collapsed');
        hud.innerHTML = `
            <div class="lodge-stage-hud-top">
                <div id="lodge_stage_hud_cast" class="lodge-stage-hud-cast"></div>
                <div class="lodge-stage-hud-controls">
                    <button id="lodge_stage_hud_auto" type="button" class="lodge-stage-hud-btn is-active" title="Auto-Follow Active Speaker">🎯 Auto</button>
                    <button id="lodge_stage_hud_dossier" type="button" class="lodge-stage-hud-btn" title="Open Character Dossier (Somatic Telemetry)">🧬</button>
                    <button id="lodge_stage_hud_reset_pos" type="button" class="lodge-stage-hud-btn" title="Reset Stage HUD Position (Dock Above Stage)">↺</button>
                    <button id="lodge_stage_hud_collapse" type="button" class="lodge-stage-hud-btn" title="Collapse / Expand Stage Biometrics HUD">${stageHudCollapsed ? '▸' : '▾'}</button>
                </div>
            </div>
            <div class="lodge-stage-hud-body">
                <div class="lodge-stage-hud-mid">
                    <div class="lodge-stage-hud-stats">
                        <div class="lodge-stage-hud-bpm"><span id="lodge_stage_hud_bpm">--</span><small>BPM</small></div>
                        <div class="lodge-stage-hud-pills">
                            <span id="lodge_stage_hud_mode" class="lodge-stage-hud-mode">Baseline</span>
                            <span id="lodge_stage_hud_arousal" class="lodge-stage-hud-arousal">--/100</span>
                        </div>
                    </div>
                    <canvas id="lodge_stage_hud_ecg" width="210" height="46"></canvas>
                </div>
                <div id="lodge_stage_hud_ticker" class="lodge-stage-hud-ticker" title="">Waiting for somatic telemetry...</div>
            </div>
            <div class="lodge-hud-resize-handle" title="Drag to resize Stage Biometrics HUD"></div>
        `;
        document.body.appendChild(hud);

        const applySavedStageHudSize = () => {
            try {
                const raw = localStorage.getItem(STAGE_HUD_SIZE_KEY);
                if (raw) {
                    const sz = JSON.parse(raw);
                    if (sz && typeof sz.width === 'number' && typeof sz.height === 'number') {
                        const maxW = Math.floor(window.innerWidth * 0.90);
                        const clampedW = Math.min(Math.max(sz.width, 240), Math.max(240, maxW));
                        const clampedH = Math.min(Math.max(sz.height, 144), 420);
                        hud.style.width = `${clampedW}px`;
                        hud.style.height = `${clampedH}px`;
                        const extraH = Math.max(0, clampedH - 144);
                        const lines = Math.min(8, 3 + Math.floor(extraH / 16));
                        hud.style.setProperty('--lodge-hud-ticker-lines', String(lines));
                    }
                }
            } catch { /* ignore storage error */ }
        };
        applySavedStageHudSize();

        // Free-drag positioning by top header bar
        const header = hud.querySelector('.lodge-stage-hud-top');
        if (header) {
            let isDragging = false;
            let startX = 0, startY = 0;
            let initialLeft = 0, initialTop = 0;

            header.addEventListener('pointerdown', (e) => {
                if (e.button !== 0) return;
                if (e.target.closest('button') || e.target.closest('.lodge-stage-hud-pill') || e.target.closest('.lodge-hud-resize-handle')) {
                    return;
                }
                e.preventDefault();
                e.stopPropagation();
                header.setPointerCapture(e.pointerId);
                isDragging = true;
                header.style.cursor = 'grabbing';
                startX = e.clientX;
                startY = e.clientY;
                const rect = hud.getBoundingClientRect();
                initialLeft = rect.left;
                initialTop = rect.top;
            });

            header.addEventListener('pointermove', (e) => {
                if (!isDragging) return;
                e.preventDefault();
                const dx = e.clientX - startX;
                const dy = e.clientY - startY;
                const hudW = hud.offsetWidth || 280;
                const hudH = hud.offsetHeight || (stageHudCollapsed ? 34 : 128);
                const maxL = Math.max(8, window.innerWidth - hudW - 8);
                const maxT = Math.max(8, window.innerHeight - hudH - 8);
                const nextLeft = Math.max(8, Math.min(maxL, Math.round(initialLeft + dx)));
                const nextTop = Math.max(8, Math.min(maxT, Math.round(initialTop + dy)));
                hud.style.left = `${nextLeft}px`;
                hud.style.top = `${nextTop}px`;
            });

            const stopDrag = (e) => {
                if (!isDragging) return;
                isDragging = false;
                header.style.cursor = '';
                try { header.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
                const rect = hud.getBoundingClientRect();
                const savedPos = {
                    left: Math.round(rect.left),
                    top: Math.round(rect.top),
                };
                try {
                    localStorage.setItem(STAGE_HUD_POS_KEY, JSON.stringify(savedPos));
                } catch { /* ignore */ }
            };

            header.addEventListener('pointerup', stopDrag);
            header.addEventListener('pointercancel', stopDrag);

            header.addEventListener('dblclick', (e) => {
                if (e.target.closest('button') || e.target.closest('.lodge-stage-hud-pill')) return;
                try { localStorage.removeItem(STAGE_HUD_POS_KEY); } catch { /* ignore */ }
                syncStageHudPosition(true);
            });
        }

        const handle = hud.querySelector('.lodge-hud-resize-handle');
        if (handle) {
            let startX = 0, startY = 0, startW = 0, startH = 0;
            let isResizing = false;

            handle.addEventListener('pointerdown', (e) => {
                if (e.button !== 0) return;
                e.preventDefault();
                e.stopPropagation();
                handle.setPointerCapture(e.pointerId);
                isResizing = true;
                startX = e.clientX;
                startY = e.clientY;
                const rect = hud.getBoundingClientRect();
                startW = rect.width;
                startH = rect.height;
            });

            handle.addEventListener('pointermove', (e) => {
                if (!isResizing) return;
                e.preventDefault();
                const dx = e.clientX - startX;
                const dy = e.clientY - startY;
                const maxW = Math.floor(window.innerWidth * 0.90);
                const nextW = Math.min(Math.max(Math.round(startW + dx), 240), Math.max(240, maxW));
                const nextH = Math.min(Math.max(Math.round(startH + dy), 144), 420);
                hud.style.width = `${nextW}px`;
                hud.style.height = `${nextH}px`;
                const extraH = Math.max(0, nextH - 144);
                const lines = Math.min(8, 3 + Math.floor(extraH / 16));
                hud.style.setProperty('--lodge-hud-ticker-lines', String(lines));

                const canvas = hud.querySelector('#lodge_stage_hud_ecg');
                if (canvas && canvas.clientWidth > 40 && canvas.width !== canvas.clientWidth) {
                    canvas.width = canvas.clientWidth;
                }
            });

            const stopResize = (e) => {
                if (!isResizing) return;
                isResizing = false;
                try { handle.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
                const rect = hud.getBoundingClientRect();
                const finalW = Math.round(rect.width);
                const finalH = Math.round(rect.height);
                try {
                    localStorage.setItem(STAGE_HUD_SIZE_KEY, JSON.stringify({ width: finalW, height: finalH }));
                } catch { /* ignore */ }
                syncStageHudPosition();
            };

            handle.addEventListener('pointerup', stopResize);
            handle.addEventListener('pointercancel', stopResize);
        }

        if (window.ResizeObserver) {
            const ro = new ResizeObserver(() => {
                const canvas = hud.querySelector('#lodge_stage_hud_ecg');
                if (canvas && canvas.clientWidth > 40 && canvas.width !== canvas.clientWidth) {
                    canvas.width = canvas.clientWidth;
                }
            });
            ro.observe(hud);
        }

        $(hud).on('click', '#lodge_stage_hud_auto', () => {
            stageHudAutoFollow = true;
            $(hud).find('#lodge_stage_hud_auto').addClass('is-active');
            renderStageHud();
        });

        $(hud).on('click', '#lodge_stage_hud_reset_pos', (e) => {
            e.stopPropagation();
            try { localStorage.removeItem(STAGE_HUD_POS_KEY); } catch { /* ignore */ }
            syncStageHudPosition(true);
        });

        $(hud).on('click', '#lodge_stage_hud_collapse', () => {
            stageHudCollapsed = !stageHudCollapsed;
            hud.classList.toggle('is-collapsed', stageHudCollapsed);
            $(hud).find('#lodge_stage_hud_collapse').text(stageHudCollapsed ? '▸' : '▾');
            try { localStorage.setItem(STAGE_HUD_COLLAPSE_KEY, stageHudCollapsed ? '1' : '0'); } catch { /* ignore */ }
            syncStageHudPosition();
        });

        $(hud).on('click', '#lodge_stage_hud_dossier', () => {
            const active = stageHudCast.find(c => c.display_name.toLowerCase() === stageHudSelectedName.toLowerCase()) || stageHudCast[0];
            openCharacterDossierModal(active?.entity_id || null);
        });

        $(hud).on('click', '.lodge-stage-hud-pill', function () {
            const name = String($(this).data('char') || '').trim();
            if (!name) return;
            if (!stageHudAutoFollow && stageHudSelectedName.toLowerCase() === name.toLowerCase()) {
                stageHudAutoFollow = true;
                $(hud).find('#lodge_stage_hud_auto').addClass('is-active');
            } else {
                stageHudAutoFollow = false;
                stageHudSelectedName = name;
                $(hud).find('#lodge_stage_hud_auto').removeClass('is-active');
            }
            renderStageHud();
        });

        startStageHudEcgLoop();
        return hud;
    };

    const syncStageHudPosition = (forceDefault = false) => {
        const hud = document.getElementById('lodge-stage-biometrics-hud');
        if (!hud) return;
        const minLeft = getStageRailMinLeft(8);

        if (!forceDefault) {
            try {
                const rawPos = localStorage.getItem(STAGE_HUD_POS_KEY);
                if (rawPos) {
                    const pos = JSON.parse(rawPos);
                    if (pos && typeof pos.left === 'number' && typeof pos.top === 'number') {
                        const hudW = hud.offsetWidth || 280;
                        const hudH = hud.offsetHeight || (stageHudCollapsed ? 34 : 128);
                        const maxL = Math.max(minLeft, window.innerWidth - hudW - 8);
                        const maxT = Math.max(8, window.innerHeight - hudH - 8);
                        const left = Math.max(minLeft, Math.min(maxL, pos.left));
                        const top = Math.max(8, Math.min(maxT, pos.top));
                        hud.style.left = `${Math.round(left)}px`;
                        hud.style.top = `${Math.round(top)}px`;
                        return;
                    }
                }
            } catch { /* ignore */ }
        }

        const gutter = computeLeftGutterRect({ maxWidth: 340, minSaneWidth: 220 });
        hud.style.left = `${Math.round(gutter.left)}px`;
        hud.style.top = '54px';
        hud.style.width = `${Math.round(gutter.width)}px`;
    };

    const startStageHudEcgLoop = () => {
        if (stageHudEcgAnimId) cancelAnimationFrame(stageHudEcgAnimId);
        let lastTime = performance.now();
        const tick = (now) => {
            const hud = document.getElementById('lodge-stage-biometrics-hud');
            const canvas = document.getElementById('lodge_stage_hud_ecg');
            if (!hud || !canvas) return;
            const dt = Math.min(0.05, (now - lastTime) / 1000);
            lastTime = now;

            if (!stageHudCollapsed && hud.style.display !== 'none') {
                const active = stageHudCast.find(c => c.display_name.toLowerCase() === stageHudSelectedName.toLowerCase()) || stageHudCast[0];
                const som = active?.latest_somatic;
                const bpm = som?.estimated_bpm || 72;
                const mode = som?.nervous_system_mode || 'Baseline';
                const style = getHudModeStyle(mode);

                const ctx2d = canvas.getContext('2d');
                const w = canvas.width;
                const h = canvas.height;
                const beatsPerSec = Math.max(0.8, Math.min(3.2, bpm / 60));
                stageHudEcgPhase = (stageHudEcgPhase + dt * beatsPerSec) % 1;
                stageHudEcgPoints.push((h * 0.54) + hudPqrstSample(stageHudEcgPhase) * (h * 0.36) * style.amp);
                if (stageHudEcgPoints.length > w) stageHudEcgPoints.shift();

                ctx2d.fillStyle = 'rgba(9, 12, 18, 0.92)';
                ctx2d.fillRect(0, 0, w, h);
                ctx2d.strokeStyle = 'rgba(255,255,255,0.05)';
                ctx2d.lineWidth = 1;
                ctx2d.beginPath();
                ctx2d.moveTo(0, h * 0.54);
                ctx2d.lineTo(w, h * 0.54);
                ctx2d.stroke();

                ctx2d.strokeStyle = style.color;
                ctx2d.lineWidth = 1.8;
                ctx2d.shadowColor = style.color;
                ctx2d.shadowBlur = 5;
                ctx2d.beginPath();
                const startX = w - stageHudEcgPoints.length;
                for (let i = 0; i < stageHudEcgPoints.length; i++) {
                    if (i === 0) ctx2d.moveTo(startX + i, stageHudEcgPoints[i]);
                    else ctx2d.lineTo(startX + i, stageHudEcgPoints[i]);
                }
                ctx2d.stroke();
                ctx2d.shadowBlur = 0;
            }
            stageHudEcgAnimId = requestAnimationFrame(tick);
        };
        stageHudEcgAnimId = requestAnimationFrame(tick);
    };

    const renderStageHud = () => {
        const hud = ensureStageBiometricsHud();
        if (stageHudCast.length === 0) {
            hud.style.display = 'none';
            return;
        }
        hud.style.display = 'flex';
        const active = stageHudCast.find(c => c.display_name.toLowerCase() === stageHudSelectedName.toLowerCase()) || stageHudCast[0];
        if (active) stageHudSelectedName = active.display_name;

        document.dispatchEvent(new CustomEvent('nc:somatic-hud-updated'));
        const $cast = $(hud).find('#lodge_stage_hud_cast');
        $cast.html(stageHudCast.map(c => {
            const som = c.latest_somatic;
            const mode = som?.nervous_system_mode || 'Baseline';
            const dotColor = som ? getHudModeStyle(mode).color : '#666';
            const bpm = som ? som.estimated_bpm : '--';
            const isSel = active && c.display_name.toLowerCase() === active.display_name.toLowerCase();
            return `
                <button type="button" class="lodge-stage-hud-pill ${isSel ? 'is-selected' : ''}" data-char="${escapeHtml(c.display_name)}" title="${escapeHtml(c.display_name)}: ${escapeHtml(mode)} (${bpm} BPM)">
                    <span class="lodge-stage-hud-dot" style="background:${dotColor};"></span>
                    <span>${escapeHtml(c.display_name)}</span>
                    <small>${bpm}</small>
                </button>
            `;
        }).join(''));

        const som = active?.latest_somatic;
        const mode = som?.nervous_system_mode || 'Baseline';
        const mStyle = getHudModeStyle(mode);
        $(hud).find('#lodge_stage_hud_bpm').text(som ? String(som.estimated_bpm) : '--').css('color', mStyle.color);
        $(hud).find('#lodge_stage_hud_mode').text(mode).css({ color: mStyle.color, background: mStyle.badgeBg, borderColor: mStyle.color });
        $(hud).find('#lodge_stage_hud_arousal').text(som ? `${som.arousal_score}/100` : '--/100');

        const parts = [
            som?.somatic_tell,
            som?.contact_reaction ? `Contact: ${som.contact_reaction}` : null,
            som?.lingering_inertia ? `Inertia: ${som.lingering_inertia}` : null,
        ].filter(Boolean);
        const fullSomatic = parts.length ? parts.join(' | ') : 'No somatic telemetry recorded yet.';
        $(hud).find('#lodge_stage_hud_ticker').text(fullSomatic).attr('title', fullSomatic);

        syncStageHudPosition();
    };

    const getActiveChatCastNames = () => {
        const ctx = SillyTavern.getContext();
        const chars = Array.isArray(ctx?.characters) ? ctx.characters : [];
        if (ctx?.groupId && Array.isArray(ctx?.groups)) {
            const grp = ctx.groups.find(g => g.id === ctx.groupId);
            const names = [];
            for (const memberAvatar of grp?.members || []) {
                const member = chars.find(c => c.avatar === memberAvatar);
                if (member?.name) names.push(member.name);
            }
            if (names.length > 0) return names;
        }
        const solo = chars[ctx?.characterId];
        return solo?.name ? [solo.name] : [];
    };

    const refreshStageBiometricsHud = async ({ focusCharacterName = null, fromSpeaker = false } = {}) => {
        const ctx = SillyTavern.getContext();
        const names = getActiveChatCastNames();
        if (names.length === 0) {
            stageHudCast = [];
            renderStageHud();
            return;
        }
        if (focusCharacterName && (!fromSpeaker || stageHudAutoFollow)) {
            stageHudSelectedName = focusCharacterName;
        } else if (!stageHudSelectedName || !names.some(n => n.toLowerCase() === stageHudSelectedName.toLowerCase())) {
            // Default to last AI speaker in chat if available, else first cast member
            const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
            const lastAi = [...chat].reverse().find(m => m && !m.is_user && !m.is_system && m.name);
            stageHudSelectedName = (lastAi && names.some(n => n.toLowerCase() === lastAi.name.toLowerCase()))
                ? lastAi.name
                : names[0];
        }

        try {
            const res = await fetch(`${API_BASE}/somatic/batch-latest`, {
                method: 'POST',
                headers: { ...ctx.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ names }),
            });
            const data = await res.json();
            if (res.ok && data?.ok) {
                const byLower = new Map((data.characters || []).map(c => [String(c.display_name || '').toLowerCase(), c]));
                stageHudCast = names.map(n => byLower.get(n.toLowerCase()) || { entity_id: null, display_name: n, latest_somatic: null });
                renderStageHud();
            }
        } catch { /* ignore */ }
    };
    window.__lodgeLoreRefreshStageHud = refreshStageBiometricsHud;
    window.__lodgeLoreSyncStageHudPos = syncStageHudPosition;

    // Restore stage sprite immediately on initial page load (in case CHAT_CHANGED already fired before ready)
    setTimeout(() => {
        handleStageSpriteOnChatChanged();
        renderAllSomaticPills();
        refreshStageBiometricsHud();
    }, 180);

    if (context.eventSource && context.eventTypes) {
        const lastAttireDeltaMsgIdx = new Set();
        let simTickTurnCounter = 0;
        let simTickDeferred = false;
        let lastAttireDeltaTurnId = null;
        const triggerAttireDeltaForMessage = async (messageId) => {
            try {
                const ctx = SillyTavern.getContext();
                if (getActiveRealm() === 'Director_Booth' || String(window.location.port || '') === '8012') return;
                const idx = Number(messageId);
                if (!Number.isInteger(idx) || idx < 0 || lastAttireDeltaMsgIdx.has(idx)) return;
                const msg = ctx?.chat?.[idx];
                if (!msg || msg.is_system) return;
                const text = String(msg.mes || '').trim();
                if (text.length < 15) return;
                lastAttireDeltaMsgIdx.add(idx);
                lastAttireDeltaTurnId = idx;
                let targetCharName = !msg.is_user ? String(msg.name || '').trim() : '';
                if (!targetCharName && !ctx.groupId && ctx.characters?.[ctx.characterId]?.name) {
                    targetCharName = ctx.characters[ctx.characterId].name;
                }
                if (!targetCharName) return;
                const deltaRes = await fetch(`${API_BASE}/attire/delta`, {
                    method: 'POST',
                    headers: { ...ctx.getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        characterName: targetCharName,
                        speakerName: msg.name || '',
                        messageText: text,
                    }),
                }).then(r => r.json()).catch(() => null);
                if (deltaRes?.staged) {
                    refreshPendingDeltaBar();
                }
            } catch { /* ignore background delta errors */ }
        };

        context.eventSource.on(context.eventTypes.USER_MESSAGE_RENDERED, (messageId) => {
            directorQueryHopCount = 0;
            archiveMessageAtIndex(messageId);
            triggerAttireDeltaForMessage(messageId);
        });
        context.eventSource.on(context.eventTypes.MESSAGE_RECEIVED, (messageId) => {
            archiveMessageAtIndex(messageId);
            maybeTriggerAutoDistill(messageId);
            handleStageSpriteForMessage(messageId);
            $(document).trigger('nc:scene-location-check');
        });
        if (context.eventTypes.CHARACTER_MESSAGE_RENDERED) {
            context.eventSource.on(context.eventTypes.CHARACTER_MESSAGE_RENDERED, (messageId) => {
                archiveMessageAtIndex(messageId);
                handleStageSpriteForMessage(messageId);
                handleDirectorDbQueryTag(messageId);
                const runDistillWhenIdle = (attempt = 0) => {
                    const liveC = SillyTavern.getContext();
                    const busy = Boolean(window.__nexcoreDbQueryInFlight || liveC?.is_send_press || liveC?.is_group_generating);
                    if (busy && attempt < 40) {
                        setTimeout(() => runDistillWhenIdle(attempt + 1), 500);
                        return;
                    }
                    maybeTriggerAutoDistill(messageId);
                };
                setTimeout(() => runDistillWhenIdle(0), 250);
                renderSomaticPillForMessage(messageId, { logToDb: true });
                triggerAttireDeltaForMessage(messageId);
                (async () => {
                    try {
                        const c = SillyTavern.getContext();
                        const st = getSettings();
                        if (!st?.enabled) return;
                        const slug = getActiveRealm();
                        if (slug === 'Director_Booth') return;
                        const m = Array.isArray(c?.chat) ? c.chat[Number(messageId)] : null;
                        const realmTarget = encodeURIComponent(slug === 'auto' || slug === 'all' ? '1' : slug);
                        await fetch(`${API_BASE}/environment/${realmTarget}/advance`, {
                            method: 'POST',
                            headers: { ...c.getRequestHeaders(), 'Content-Type': 'application/json' },
                            body: JSON.stringify({ turnText: m?.mes || '' }),
                        });
                        simTickTurnCounter++;
                        const attireFiredThisTurn = Number(messageId) === lastAttireDeltaTurnId;
                        const cadence = Math.max(1, Number(nexcoreRuntimeConfig?.simTickCadence || 5));
                        if (simTickTurnCounter % cadence === 0 || simTickDeferred) {
                            if (attireFiredThisTurn) {
                                simTickDeferred = true;
                            } else {
                                simTickDeferred = false;
                                await fetch(`${API_BASE}/simulation/tick`, {
                                    method: 'POST',
                                    headers: { ...c.getRequestHeaders(), 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ realm: slug === 'auto' || slug === 'all' ? '1' : slug }),
                                });
                            }
                        }
                    } catch { /* non-fatal clock/sim advance */ }
                })();
            });
        }
        if (context.eventTypes.CHARACTER_EDITED) {
            context.eventSource.on(context.eventTypes.CHARACTER_EDITED, (charData) => {
                const chars = Array.isArray(context.characters) ? context.characters : [];
                const target = (charData && typeof charData === 'object')
                    ? charData
                    : chars[Number(charData)] || chars[context.characterId];
                if (target?.name) {
                    syncCharacterCardToMariaDB(target, { force: true });
                }
            });
        }
        let rewindDebounceTimer = null;
        const rewindTimelineDb = async (targetIdx, { silent = false } = {}) => {
            const ctx = SillyTavern.getContext();
            const chatId = ctx?.getCurrentChatId?.() || ctx?.chatId || '';
            if (!chatId || !Number.isInteger(Number(targetIdx)) || Number(targetIdx) < -1) return null;
            const targetMsg = Array.isArray(ctx?.chat) && Number(targetIdx) >= 0 ? ctx.chat[Number(targetIdx)] : null;
            try {
                const res = await fetch(`${API_BASE}/timeline/rewind`, {
                    method: 'POST',
                    headers: { ...ctx.getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        chat_id: chatId,
                        target_message_index: Number(targetIdx),
                        message_hash: targetMsg?.extra?.msg_hash || null,
                    }),
                });
                const data = await res.json();
                if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
                const rb = data.rolledBack || {};
                const totalRolled = Number(rb.chatMessages || 0) + Number(rb.somaticHistory || 0) + Number(rb.loreFragments || 0);
                if (!silent && typeof toastr !== 'undefined') {
                    toastr.success(`Rewound database to #${targetIdx} (${rb.chatMessages || 0} msgs, ${rb.somaticHistory || 0} somatic, ${rb.loreFragments || 0} lore).`);
                } else if (silent && totalRolled > 0 && typeof toastr !== 'undefined') {
                    toastr.info(`Timeline synced: rolled back ${totalRolled} downstream DB record(s).`);
                }
                refreshStageBiometricsHud();
                renderAllSomaticPills();
                return data;
            } catch (err) {
                if (!silent && typeof toastr !== 'undefined') toastr.error(`Timeline rewind failed: ${err.message}`);
                return null;
            }
        };

        const openNexcoreRewindModal = () => {
            const ctx = SillyTavern.getContext();
            const chatId = ctx?.getCurrentChatId?.() || ctx?.chatId || '';
            if (!chatId) {
                if (typeof toastr !== 'undefined') toastr.warning('Open a chat first before rewinding database.');
                return;
            }
            const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
            const lastIdx = chat.length - 1;
            const defaultTarget = Math.max(-1, lastIdx);
            const undoLastTarget = Math.max(-1, lastIdx - 1);

            $('#nexcore_rewind_overlay').remove();

            const REWIND_SVG_16 = '<svg class="nexcore-lucide-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>';
            const REWIND_SVG_13 = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>';
            const WARN_SVG_14 = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="flex-shrink:0;color:var(--nc-warning);"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';

            const optionsHtml = ['<option value="-1">-1 — Clear Entire Chat DB (Reset all turns)</option>'];
            for (let i = chat.length - 1; i >= 0; i--) {
                const m = chat[i] || {};
                const speaker = String(m.name || (m.is_user ? 'User' : 'Character')).trim();
                const snippet = String(m.mes || '').replace(/\s+/g, ' ').trim().slice(0, 60);
                const ellipsis = String(m.mes || '').trim().length > 60 ? '...' : '';
                optionsHtml.push(`<option value="${i}">#${i} — ${escapeHtml(speaker)}: ${escapeHtml(snippet)}${ellipsis}</option>`);
            }

            const $overlay = $(`
                <div id="nexcore_rewind_overlay" class="nexcore-rewind-overlay" role="dialog" aria-modal="true" aria-labelledby="nexcore_rewind_title">
                    <div id="nexcore_rewind_modal" class="nexcore-rewind-modal">
                        <div class="nexcore-rewind-header">
                            <div class="nexcore-rewind-title-wrap">
                                ${REWIND_SVG_16}
                                <h3 id="nexcore_rewind_title">Rewind Database Timeline</h3>
                            </div>
                            <button type="button" id="nexcore_rewind_close" class="nexcore-rewind-close" title="Close (Esc)" aria-label="Close">&times;</button>
                        </div>
                        <div class="nexcore-rewind-body">
                            <div class="nexcore-rewind-meta">Active Chat: <b>${escapeHtml(String(chatId).replace(/\.jsonl$/i, ''))}</b> (${chat.length} message${chat.length === 1 ? '' : 's'})</div>

                            <div class="nexcore-rewind-pills">
                                <button type="button" id="nexcore_rewind_pill_undo" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" ${lastIdx < 0 ? 'disabled' : ''}>
                                    ${REWIND_SVG_13} Undo Last Turn (#${undoLastTarget})
                                </button>
                                <button type="button" id="nexcore_rewind_pill_clear" class="menu_button nexcore-action-btn nexcore-action-btn--danger">
                                    Clear Entire Chat DB (-1)
                                </button>
                            </div>

                            <label class="nexcore-rewind-field">
                                <span>Select Turn to Keep (Downstream turns will be rolled back)</span>
                                <select id="nexcore_rewind_select" class="text_pole">${optionsHtml.join('')}</select>
                            </label>

                            <label class="nexcore-rewind-field">
                                <span>Exact Target Message Index (-1 to ${Math.max(0, lastIdx)})</span>
                                <input id="nexcore_rewind_index" class="text_pole" type="number" min="-1" max="${Math.max(0, lastIdx)}" step="1" value="${defaultTarget}" />
                            </label>

                            <div id="nexcore_rewind_warning" class="nexcore-rewind-warning"></div>
                        </div>
                        <div class="nexcore-rewind-footer">
                            <div class="nexcore-action-group">
                                <button type="button" id="nexcore_rewind_cancel" class="menu_button nexcore-action-btn nexcore-action-btn--secondary">Cancel</button>
                                <button type="button" id="nexcore_rewind_confirm" class="menu_button nexcore-action-btn nexcore-action-btn--danger">${REWIND_SVG_13} Rewind Database</button>
                            </div>
                        </div>
                    </div>
                </div>
            `);

            appendTopLayerOverlay($overlay);

            const $select = $overlay.find('#nexcore_rewind_select');
            const $idxInput = $overlay.find('#nexcore_rewind_index');
            const $warning = $overlay.find('#nexcore_rewind_warning');
            const $confirmBtn = $overlay.find('#nexcore_rewind_confirm');

            const syncTargetUi = (val) => {
                const parsed = Number(val);
                const valid = Number.isInteger(parsed) && parsed >= -1;
                $confirmBtn.prop('disabled', !valid);
                if (!valid) {
                    $warning.html(`${WARN_SVG_14}<span>Please enter a valid integer index (&ge; -1).</span>`);
                    return;
                }
                if ($select.find(`option[value="${parsed}"]`).length) {
                    $select.val(String(parsed));
                }
                $idxInput.val(String(parsed));
                if (parsed === -1) {
                    $warning.html(`${WARN_SVG_14}<span>All <b>chat_messages</b>, <b>character_somatic_history</b>, and turn-stamped <b>lore_fragments</b> for this chat will be rolled back.</span>`);
                } else {
                    const downstreamCount = Math.max(0, lastIdx - parsed);
                    $warning.html(`${WARN_SVG_14}<span>Downstream records after message <b>#${parsed}</b> (${downstreamCount} chat message${downstreamCount === 1 ? '' : 's'}, plus any <b>character_somatic_history</b> and turn-stamped <b>lore_fragments</b>) will be rolled back in database.</span>`);
                }
            };

            syncTargetUi(defaultTarget);

            $select.on('change', function () {
                syncTargetUi($(this).val());
            });
            $idxInput.on('input change', function () {
                syncTargetUi($(this).val());
            });
            $overlay.find('#nexcore_rewind_pill_undo').on('click', () => syncTargetUi(undoLastTarget));
            $overlay.find('#nexcore_rewind_pill_clear').on('click', () => syncTargetUi(-1));

            const closeModal = () => {
                $(document).off('keydown.nexcoreRewind');
                $overlay.remove();
            };

            $overlay.find('#nexcore_rewind_close, #nexcore_rewind_cancel').on('click', closeModal);
            $overlay.on('click', (e) => {
                if (e.target === $overlay[0]) closeModal();
            });
            $(document).on('keydown.nexcoreRewind', (e) => {
                if (e.key === 'Escape') closeModal();
            });

            $confirmBtn.on('click', async () => {
                const targetIdx = Number($idxInput.val());
                if (!Number.isInteger(targetIdx) || targetIdx < -1) return;
                $confirmBtn.prop('disabled', true);
                await rewindTimelineDb(targetIdx, { silent: false });
                closeModal();
            });
        };

// nexcoreRuntimeConfig initialized at module scope
        fetch(`${API_BASE}/config`, { headers: context.getRequestHeaders() })
            .then(r => r.json())
            .then(d => { if (d?.ok && d.config) { nexcoreRuntimeConfig = { ...nexcoreRuntimeConfig, ...d.config }; setActiveRealm(getActiveRealm(), { persist: false }); } })
            .catch(() => {});

        const openGeneralConfigModal = async () => {
            $('#nexcore_general_config_overlay').remove();
            let cfg = { ...nexcoreRuntimeConfig };
            try {
                const res = await fetch(`${API_BASE}/config`, { headers: context.getRequestHeaders() });
                const data = await res.json();
                if (data?.ok && data.config) cfg = { ...cfg, ...data.config };
            } catch { /* fallback to cached */ }

            const GEAR_SVG = '<svg class="nexcore-lucide-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';

            const $overlay = $(`
                <div id="nexcore_general_config_overlay" class="nexcore-rewind-overlay" role="dialog" aria-modal="true">
                    <div id="nexcore_general_config_modal" class="nexcore-rewind-modal" style="max-width:660px;">
                        <div class="nexcore-rewind-header">
                            <div class="nexcore-rewind-title-wrap">
                                ${GEAR_SVG}
                                <h3>NexCore General Config</h3>
                            </div>
                            <button type="button" id="nexcore_cfg_close" class="nexcore-rewind-close" aria-label="Close">&times;</button>
                        </div>
                        <div class="nexcore-cfg-tabs">
                            <button type="button" class="menu_button nexcore-cfg-tab is-active" data-tab="models">Models &amp; Providers</button>
                            <button type="button" class="menu_button nexcore-cfg-tab" data-tab="automation">Automation &amp; Defaults</button>
                            <button type="button" class="menu_button nexcore-cfg-tab" data-tab="portability">Database &amp; Portability</button>
                        </div>
                        <div class="nexcore-rewind-body">
                            <div class="nexcore-cfg-pane is-active" data-pane="models">
                                <label class="nexcore-rewind-field">
                                    <span>Provider Preset</span>
                                    <select id="nc_cfg_provider" class="text_pole">
                                        <option value="google_gemini" ${cfg.providerPreset === 'google_gemini' ? 'selected' : ''}>Google Gemini API</option>
                                        <option value="openai_compatible" ${cfg.providerPreset === 'openai_compatible' ? 'selected' : ''}>OpenAI-Compatible / OpenRouter / Local</option>
                                        <option value="st_active" ${cfg.providerPreset === 'st_active' ? 'selected' : ''}>SillyTavern Active Profile</option>
                                    </select>
                                </label>
                                <label class="nexcore-rewind-field">
                                    <span>Base URL</span>
                                    <input id="nc_cfg_baseurl" class="text_pole" type="text" value="${escapeHtml(cfg.baseUrl || '')}" placeholder="https://generativelanguage.googleapis.com" />
                                </label>
                                <label class="nexcore-rewind-field">
                                    <span>API Key ${cfg.hasApiKey ? `(${escapeHtml(cfg.apiKeyMasked)} saved)` : ''}</span>
                                    <input id="nc_cfg_apikey" class="text_pole" type="password" value="" placeholder="${cfg.hasApiKey ? 'Leave blank to keep saved key...' : 'Enter API key (optional for Vertex AI)...'}" />
                                </label>
                                <label class="nexcore-rewind-field">
                                    <span>Default Memory / Distill Model</span>
                                    <input id="nc_cfg_distill_model" class="text_pole" type="text" value="${escapeHtml(cfg.distillModel || 'gemini-2.5-flash')}" />
                                </label>
                                <label class="nexcore-rewind-field">
                                    <span>Default Attire &amp; Sim-Tick Model</span>
                                    <input id="nc_cfg_attire_model" class="text_pole" type="text" value="${escapeHtml(cfg.attireSimModel || 'gemini-2.5-flash-lite')}" />
                                </label>
                                <label class="nexcore-rewind-field">
                                    <span>Default Sprite / Image Model</span>
                                    <input id="nc_cfg_sprite_model" class="text_pole" type="text" value="${escapeHtml(cfg.spriteModel || 'gemini-2.5-flash-image')}" />
                                </label>
                                <div style="display:flex;align-items:center;gap:8px;">
                                    <button type="button" id="nc_cfg_test_conn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary">Test Connection</button>
                                    <span id="nc_cfg_test_status" style="font-size:12px;color:var(--nc-text-muted);"></span>
                                </div>
                            </div>

                            <div class="nexcore-cfg-pane" data-pane="automation" style="display:none;">
                                <label class="checkbox_label">
                                    <input id="nc_cfg_autocommit" type="checkbox" ${cfg.autoCommitDistill !== false ? 'checked' : ''} />
                                    <span>Auto-Commit Distill State Updates (Location, Attire, Status)</span>
                                </label>
                                <label class="checkbox_label">
                                    <input id="nc_cfg_attire_delta" type="checkbox" ${cfg.attireDeltaEnabled !== false ? 'checked' : ''} />
                                    <span>Enable Post-Turn Attire Delta Extractor</span>
                                </label>
                                <label class="nexcore-rewind-field">
                                    <span>Off-Stage Simulation Tick Cadence (Turns Interval)</span>
                                    <input id="nc_cfg_sim_cadence" class="text_pole" type="number" min="1" max="50" value="${Number(cfg.simTickCadence || 5)}" />
                                </label>
                                <label class="nexcore-rewind-field">
                                    <span>Review Gate Mode</span>
                                    <select id="nc_cfg_review_gate" class="text_pole">
                                        <option value="auto_commit" ${cfg.reviewGateMode !== 'stage_for_approval' && cfg.reviewGateMode !== 'stage_approval' ? 'selected' : ''}>Auto-Commit</option>
                                        <option value="stage_for_approval" ${cfg.reviewGateMode === 'stage_for_approval' || cfg.reviewGateMode === 'stage_approval' ? 'selected' : ''}>Stage for Approval</option>
                                    </select>
                                </label>
                                <div style="margin-top:8px;padding-top:8px;border-top:1px solid rgba(56,189,248,0.2);">
                                    <div style="font-size:12.5px;font-weight:600;color:var(--nc-accent);margin-bottom:6px;">Scene-Pacing Beat Nudges (Phase 9)</div>
                                    <label class="checkbox_label">
                                        <input id="nc_cfg_pacing_enabled" type="checkbox" ${cfg.pacingNudgesEnabled === true ? 'checked' : ''} />
                                        <span>Enable Optional Scene-Pacing Beat Nudges (Ephemeral Depth 1)</span>
                                    </label>
                                    <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:4px;">
                                        <label class="nexcore-rewind-field">
                                            <span>Turn Threshold</span>
                                            <input id="nc_cfg_pacing_threshold" class="text_pole" type="number" min="1" max="30" value="${Number(cfg.pacingTurnThreshold || 6)}" />
                                        </label>
                                        <label class="nexcore-rewind-field">
                                            <span>Pacing Style</span>
                                            <select id="nc_cfg_pacing_style" class="text_pole">
                                                <option value="balanced" ${cfg.pacingStyle === 'balanced' || !cfg.pacingStyle ? 'selected' : ''}>Balanced</option>
                                                <option value="escalate" ${cfg.pacingStyle === 'escalate' ? 'selected' : ''}>Escalate</option>
                                                <option value="breather" ${cfg.pacingStyle === 'breather' ? 'selected' : ''}>Breather</option>
                                            </select>
                                        </label>
                                    </div>
                                </div>
                                <div style="margin-top:8px;padding-top:8px;border-top:1px solid rgba(56,189,248,0.2);">
                                    <div style="font-size:12.5px;font-weight:600;color:var(--nc-accent);margin-bottom:6px;">World &amp; Setting Identity</div>
                                    <label class="nexcore-rewind-field">
                                        <span>Default World / Realm Name</span>
                                        <input id="nc_cfg_world_name" class="text_pole" type="text" value="${escapeHtml(cfg.defaultWorldName || 'Default World')}" placeholder="Default World" />
                                        <small style="color:var(--nc-text-muted);font-size:11px;">Used when initializing a new database or creating your primary world realm.</small>
                                    </label>
                                    <label class="nexcore-rewind-field">
                                        <span>Default Sprite Visual Style</span>
                                        <input id="nc_cfg_sprite_style" class="text_pole" type="text" value="${escapeHtml(cfg.spriteStyleDefault || 'Photorealistic (Candid Cinematic Portrait, natural daylight)')}" />
                                        <small style="color:var(--nc-text-muted);font-size:11px;">Pre-fills the Style Preset in Sprite Studio so generated portraits share a consistent aesthetic.</small>
                                    </label>
                                    <label class="nexcore-rewind-field">
                                        <span>Off-Site / Fallback Zone Name</span>
                                        <input id="nc_cfg_offsite_zone" class="text_pole" type="text" value="${escapeHtml(cfg.offSiteZoneLabel || 'Off-Site / In Transit')}" />
                                        <small style="color:var(--nc-text-muted);font-size:11px;">Used by the 2-Layer Location Engine when a character travels outside defined Canonical Zones.</small>
                                    </label>
                                    <label class="nexcore-rewind-field">
                                        <span>World Atmosphere / Genre Tag</span>
                                        <input id="nc_cfg_genre_note" class="text_pole" type="text" value="${escapeHtml(cfg.worldGenreNote || 'Grounded contemporary realism')}" />
                                        <small style="color:var(--nc-text-muted);font-size:11px;">Optional tone anchor passed to Boutique Polish and Scene Prompt helpers.</small>
                                    </label>
                                </div>
                            </div>

                            <div class="nexcore-cfg-pane" data-pane="portability" style="display:none;">
                                <div id="nc_cfg_db_health" class="nexcore-rewind-meta">Checking database pool health...</div>
                                <div class="nexcore-action-group" style="flex-wrap:wrap;">
                                    <button type="button" id="nc_cfg_repair_schema" class="menu_button nexcore-action-btn nexcore-action-btn--secondary">Initialize / Repair Schema</button>
                                    <button type="button" id="nc_cfg_export_lorebook" class="menu_button nexcore-action-btn nexcore-action-btn--primary">Export Active Realm to ST Lorebook JSON</button>
                                    <button type="button" id="nc_cfg_import_lorebook" class="menu_button nexcore-action-btn nexcore-action-btn--secondary">Import ST Lorebook JSON</button>
                                    <input type="file" id="nc_cfg_import_lorebook_file" accept=".json,application/json" style="position:absolute;left:-9999px;width:1px;height:1px;opacity:0;" />
                                </div>
                                <div id="nc_cfg_import_status" class="nexcore-rewind-meta" style="margin-top:10px;min-height:18px;"></div>
                            </div>
                        </div>
                        <div class="nexcore-rewind-footer">
                            <span id="nc_cfg_save_status" style="font-size:12px;color:var(--nc-text-muted);margin-right:auto;"></span>
                            <div class="nexcore-action-group">
                                <button type="button" id="nc_cfg_cancel" class="menu_button nexcore-action-btn nexcore-action-btn--secondary">Cancel</button>
                                <button type="button" id="nc_cfg_save" class="menu_button nexcore-action-btn nexcore-action-btn--primary">Save Config</button>
                            </div>
                        </div>
                    </div>
                </div>
            `);

            appendTopLayerOverlay($overlay);
            fetch(`${API_BASE}/health`, { headers: context.getRequestHeaders() })
                .then(r => r.json())
                .then(h => $overlay.find('#nc_cfg_db_health').html(h?.ok ? `Driver: <b>${escapeHtml(h.driverLabel || h.driver || 'SQLite Local')}</b> — <b>CONNECTED</b> (${escapeHtml(h.host)}${h.port ? ':' + h.port : ''} / ${escapeHtml(h.database)})` : `Database (${escapeHtml(h?.driverLabel || h?.driver || 'SQLite')}): Offline`))
                .catch(() => $overlay.find('#nc_cfg_db_health').text('Database: Offline (Server plugin not loaded)'));

            $overlay.on('click', '.nexcore-cfg-tab', function () {
                const t = $(this).data('tab');
                $overlay.find('.nexcore-cfg-tab').removeClass('is-active');
                $(this).addClass('is-active');
                $overlay.find('.nexcore-cfg-pane').hide();
                $overlay.find(`.nexcore-cfg-pane[data-pane="${t}"]`).show();
            });

            $overlay.find('#nc_cfg_test_conn').on('click', async () => {
                const $st = $overlay.find('#nc_cfg_test_status').text('Pinging worker LLM...');
                const res = await fetch(`${API_BASE}/config/test`, {
                    method: 'POST',
                    headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        providerPreset: $overlay.find('#nc_cfg_provider').val(),
                        baseUrl: $overlay.find('#nc_cfg_baseurl').val().trim(),
                        apiKey: $overlay.find('#nc_cfg_apikey').val().trim(),
                        model: $overlay.find('#nc_cfg_attire_model').val().trim() || $overlay.find('#nc_cfg_distill_model').val().trim(),
                    }),
                }).then(r => r.json()).catch(e => ({ ok: false, message: e.message }));
                const summary = res.ok
                    ? `${res.provider} • ${res.model} • ${res.latencyMs}ms${res.replyPreview ? ` ("${res.replyPreview}")` : ''}`
                    : (res.error || res.message || 'Failed');
                $st.text(summary).css('color', res.ok ? '#4ade80' : '#f87171');
            });

            $overlay.find('#nc_cfg_repair_schema').on('click', async () => {
                const res = await fetch(`${API_BASE}/config/repair-schema`, { method: 'POST', headers: context.getRequestHeaders() }).then(r => r.json());
                if (typeof toastr !== 'undefined') toastr[res.ok ? 'success' : 'error'](res.message || res.error);
            });

            $overlay.find('#nc_cfg_export_lorebook').on('click', () => {
                const slug = getActiveRealm();
                const ridParam = (slug && slug !== 'auto') ? slug : 'all';
                window.open(`${API_BASE}/config/export-lorebook?realm_id=${encodeURIComponent(ridParam)}`, '_blank');
            });
            $overlay.on('click', '#nc_cfg_import_lorebook', () => {
                const inputEl = $overlay.find('#nc_cfg_import_lorebook_file')[0];
                if (!inputEl) return;
                inputEl.value = '';
                inputEl.click();
            });
            $overlay.on('change', '#nc_cfg_import_lorebook_file', async function () {
                const file = this.files && this.files[0];
                if (!file) return;
                try {
                    await triggerNexcoreLorebookImport({
                        file,
                        $status: $overlay.find('#nc_cfg_import_status'),
                    });
                } finally {
                    this.value = '';
                }
            });

            const closeCfg = () => { $(document).off('keydown.nexcoreCfg'); $overlay.remove(); };
            $overlay.find('#nexcore_cfg_close, #nc_cfg_cancel').on('click', closeCfg);
            $overlay.on('click', (e) => { if (e.target === $overlay[0]) closeCfg(); });
            $(document).on('keydown.nexcoreCfg', (e) => { if (e.key === 'Escape') closeCfg(); });

            $overlay.find('#nc_cfg_save').on('click', async () => {
                const $saveStatus = $overlay.find('#nc_cfg_save_status');
                $saveStatus.css('color', 'var(--nc-text-muted)').text('Saving...');
                const payload = {
                    providerPreset: $overlay.find('#nc_cfg_provider').val(),
                    baseUrl: $overlay.find('#nc_cfg_baseurl').val().trim(),
                    apiKey: $overlay.find('#nc_cfg_apikey').val().trim(),
                    distillModel: $overlay.find('#nc_cfg_distill_model').val().trim(),
                    attireSimModel: $overlay.find('#nc_cfg_attire_model').val().trim(),
                    spriteModel: $overlay.find('#nc_cfg_sprite_model').val().trim(),
                    autoCommitDistill: $overlay.find('#nc_cfg_autocommit').is(':checked'),
                    attireDeltaEnabled: $overlay.find('#nc_cfg_attire_delta').is(':checked'),
                    simTickCadence: Number($overlay.find('#nc_cfg_sim_cadence').val()) || 5,
                    pacingNudgesEnabled: $overlay.find('#nc_cfg_pacing_enabled').is(':checked'),
                    pacingTurnThreshold: Math.max(1, Number($overlay.find('#nc_cfg_pacing_threshold').val()) || 6),
                    pacingStyle: String($overlay.find('#nc_cfg_pacing_style').val() || 'balanced'),
                    reviewGateMode: $overlay.find('#nc_cfg_review_gate').val(),
                    defaultWorldName: $overlay.find('#nc_cfg_world_name').val().trim() || 'Default World',
                    spriteStyleDefault: $overlay.find('#nc_cfg_sprite_style').val().trim() || 'Photorealistic (Candid Cinematic Portrait, natural daylight)',
                    offSiteZoneLabel: $overlay.find('#nc_cfg_offsite_zone').val().trim() || 'Off-Site / In Transit',
                    worldGenreNote: $overlay.find('#nc_cfg_genre_note').val().trim(),
                };
                try {
                    const rawRes = await fetch(`${API_BASE}/config`, {
                        method: 'POST',
                        headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload),
                    });
                    const text = await rawRes.text();
                    let res = null;
                    try { res = JSON.parse(text); } catch { /* non-JSON */ }
                    if (!rawRes.ok || !res?.ok) {
                        const errMsg = res?.error || `HTTP ${rawRes.status} ${rawRes.statusText || ''}`.trim();
                        $saveStatus.css('color', '#f87171').text(`Save failed: ${errMsg}`);
                        if (typeof toastr !== 'undefined') toastr.error(`Failed to save config: ${errMsg}`);
                        return;
                    }
                    nexcoreRuntimeConfig = { ...nexcoreRuntimeConfig, ...res.config };
                    try {
                        const rData = await fetchRealms();
                        populateRealmSelect($('#lodge_lore_active_realm'), rData, getActiveRealm());
                        setActiveRealm(getActiveRealm());
                        if (typeof window.__nexcoreRefreshRosterModal === 'function') {
                            window.__nexcoreRefreshRosterModal();
                        }
                    } catch { /* ignore */ }
                    $saveStatus.css('color', '#4ade80').text('Saved.');
                    if (typeof toastr !== 'undefined') toastr.success('Saved NexCore General Config.');
                    closeCfg();
                } catch (err) {
                    const msg = err?.message || 'Network or plugin error';
                    $saveStatus.css('color', '#f87171').text(`Save failed: ${msg}`);
                    if (typeof toastr !== 'undefined') toastr.error(`Failed to save config: ${msg}`);
                }
            });
        };

        const refreshPendingDeltaBar = async () => {
            try {
                const res = await fetch(`${API_BASE}/deltas/pending`, { headers: context.getRequestHeaders() }).then(r => r.json());
                const items = Array.isArray(res?.pending) ? res.pending : [];
                $('#nexcore_delta_review_bar').remove();
                if (items.length === 0) return;
                const latest = items[items.length - 1];
                const $bar = $(`
                    <div id="nexcore_delta_review_bar" class="nexcore-delta-review-bar">
                        <span class="nexcore-delta-review-text"><b>Pending Delta (${items.length}):</b> ${escapeHtml(latest.characterName)} — ${escapeHtml(latest.summary || 'Garment update')}</span>
                        <div class="nexcore-action-group">
                            <button type="button" id="nexcore_delta_accept" class="menu_button nexcore-action-btn nexcore-action-btn--primary">Accept</button>
                            <button type="button" id="nexcore_delta_dismiss" class="menu_button nexcore-action-btn nexcore-action-btn--secondary">Dismiss</button>
                        </div>
                    </div>
                `);
                const $sendForm = $('#send_form');
                if ($sendForm.length) $sendForm.before($bar);
                else $('body').append($bar);

                $bar.find('#nexcore_delta_accept').on('click', async () => {
                    await fetch(`${API_BASE}/deltas/commit`, { method: 'POST', headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ deltaId: latest.deltaId }) });
                    if (typeof toastr !== 'undefined') toastr.success('Committed staged delta.');
                    refreshPendingDeltaBar();
                });
                $bar.find('#nexcore_delta_dismiss').on('click', async () => {
                    await fetch(`${API_BASE}/deltas/dismiss`, { method: 'POST', headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ deltaId: latest.deltaId }) });
                    refreshPendingDeltaBar();
                });
            } catch { /* ignore */ }
        };
        setTimeout(refreshPendingDeltaBar, 400);

        const openTokenAuditModal = async () => {
            $('#nexcore_token_audit_overlay').remove();
            let data = null;
            try {
                data = await fetch(`${API_BASE}/telemetry/tokens`, { headers: context.getRequestHeaders() }).then(r => r.json());
            } catch { data = null; }
            const sections = data?.sections || {};
            const cap = Number(data?.budgetCap || 2000);
            const total = Number(data?.totalTokens || 0);
            const meta = [
                { key: 'environment', label: 'Environment & Chronometry', color: '#38bdf8' },
                { key: 'locationAndRoster', label: 'Location & Roster State', color: '#818cf8' },
                { key: 'attire', label: 'Attire & Garment Layers', color: '#a855f7' },
                { key: 'somaticHud', label: 'Somatic Tracking', color: '#f43f5e' },
                { key: 'roomProps', label: 'Room Props (Objects)', color: '#fbbf24' },
                { key: 'agendas', label: 'Character Agendas', color: '#34d399' },
                { key: 'triggers', label: 'Zone Triggers', color: '#fb923c' },
                { key: 'directives', label: 'Active Directives', color: '#c084fc' },
                { key: 'activeCastAndDynamics', label: 'Active Cast & Dynamics', color: '#2dd4bf' },
                { key: 'directorAndDbCapability', label: 'Agency / Director / DB Capability', color: '#f59e0b' },
                { key: 'authorsNotes', label: "Author's Notes", color: '#94a3b8' },
                { key: 'loreFragments', label: 'World Ledger (Lore & Memories)', color: '#60a5fa' },
                { key: 'tier1Other', label: 'Other Tier 1 Context', color: '#64748b' },
            ];
            const barSegments = meta.map(m => {
                const t = Number(sections[m.key] || 0);
                const pct = cap > 0 ? Math.min(100, (t / Math.max(cap, total, 1)) * 100) : 0;
                return pct > 0 ? `<div style="width:${pct.toFixed(1)}%;background:${m.color};height:100%;" title="${m.label}: ${t} tok"></div>` : '';
            }).join('');
            const rowsHtml = meta.map(m => {
                const t = Number(sections[m.key] || 0);
                const pct = cap > 0 ? ((t / cap) * 100).toFixed(1) : '0.0';
                return `<tr><td><span style="display:inline-block;width:9px;height:9px;border-radius:2px;background:${m.color};margin-right:6px;"></span>${m.label}</td><td style="text-align:right;font-weight:600;">${t} tok</td><td style="text-align:right;color:var(--nc-text-muted);">${pct}%</td></tr>`;
            }).join('');

            const $ov = $(`
                <div id="nexcore_token_audit_overlay" class="nexcore-rewind-overlay" role="dialog" aria-modal="true">
                    <div id="nexcore_token_audit_modal" class="nexcore-rewind-modal" style="max-width:540px;">
                        <div class="nexcore-rewind-header">
                            <div class="nexcore-rewind-title-wrap"><h3>Prompt Token Budget Inspector</h3></div>
                            <button type="button" id="nc_ta_close" class="nexcore-rewind-close">&times;</button>
                        </div>
                        <div class="nexcore-rewind-body">
                            <div class="nexcore-rewind-meta">Last Query Total: <b>${total} tok</b> / Budget Cap: <b>${cap} tok</b> ${data?.timestamp ? `(${escapeHtml(data.timestamp)})` : '(Send a turn or Test Query first)'}</div>
                            <div class="nexcore-token-bar">${barSegments || '<div style="width:100%;background:rgba(148,163,184,0.2);height:100%;"></div>'}</div>
                            <table class="lodge-lore-table" style="width:100%;">
                                <thead><tr><th>Section</th><th style="text-align:right;">Tokens</th><th style="text-align:right;">% Cap</th></tr></thead>
                                <tbody>${rowsHtml}</tbody>
                            </table>
                        </div>
                        <div class="nexcore-rewind-footer">
                            <button type="button" id="nc_ta_ok" class="menu_button nexcore-action-btn nexcore-action-btn--primary">Close</button>
                        </div>
                    </div>
                </div>
            `);
            appendTopLayerOverlay($ov);
            const closeTa = () => { $(document).off('keydown.ncTa'); $ov.remove(); };
            $ov.find('#nc_ta_close, #nc_ta_ok').on('click', closeTa);
            $ov.on('click', (e) => { if (e.target === $ov[0]) closeTa(); });
            $(document).on('keydown.ncTa', (e) => { if (e.key === 'Escape') closeTa(); });
        };

        const downloadActiveLorebook = async () => {
            const slug = getActiveRealm();
            const ridParam = (slug && slug !== 'auto') ? slug : 'all';
            try {
                const res = await fetch(`${API_BASE}/config/export-lorebook?realm_id=${encodeURIComponent(ridParam)}`, { headers: context.getRequestHeaders() });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const data = await res.json();
                const count = Object.keys(data?.entries || {}).length;
                const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `${ridParam}_nexcore_lorebook.json`;
                document.body.appendChild(a);
                a.click();
                a.remove();
                URL.revokeObjectURL(url);
                if (typeof toastr !== 'undefined') toastr.success(`Exported ${count} World Info entries to ${ridParam}_nexcore_lorebook.json.`);
            } catch (err) {
                if (typeof toastr !== 'undefined') toastr.error(`Lorebook export failed: ${err.message}`);
            }
        };

        $('#nexcore_token_audit_btn').on('click', openTokenAuditModal);
        $('#nexcore_export_lorebook_btn').on('click', downloadActiveLorebook);
        $('#nexcore_general_config_btn').on('click', openGeneralConfigModal);
        $('#lodge_lore_rewind_btn').on('click', openNexcoreRewindModal);

        if (context.eventTypes.MESSAGE_DELETED) {
            context.eventSource.on(context.eventTypes.MESSAGE_DELETED, () => {
                clearTimeout(rewindDebounceTimer);
                rewindDebounceTimer = setTimeout(() => {
                    const ctx = SillyTavern.getContext();
                    const chatLen = Array.isArray(ctx?.chat) ? ctx.chat.length : 0;
                    rewindTimelineDb(Math.max(-1, chatLen - 1), { silent: false });
                }, 200);
            });
        }
        if (context.eventTypes.MESSAGE_SWIPED) {
            context.eventSource.on(context.eventTypes.MESSAGE_SWIPED, (messageId) => {
                const idx = Number(messageId);
                if (Number.isInteger(idx) && idx >= 0) {
                    clearTimeout(rewindDebounceTimer);
                    rewindDebounceTimer = setTimeout(() => {
                        rewindTimelineDb(idx, { silent: true });
                    }, 180);
                }
            });
        }

        // Per-Chat Prompt Draft Auto-Recovery
        let draftDebounceTimer = null;
        let isRestoringDraft = false;
        const getDraftStorageKey = () => {
            const c = SillyTavern.getContext();
            const rawId = c?.getCurrentChatId?.() || c?.chatId || '';
            const clean = String(rawId || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
            return clean ? `nexcore_draft_${clean}` : 'nexcore_draft_global';
        };
        const clearPromptDraft = () => {
            clearTimeout(draftDebounceTimer);
            try {
                localStorage.removeItem(getDraftStorageKey());
                localStorage.removeItem('nexcore_draft_global');
            } catch { /* ignore */ }
        };
        const restorePromptDraft = () => {
            const ta = document.getElementById('send_textarea');
            if (!ta || String(ta.value || '').trim() !== '') return;
            const key = getDraftStorageKey();
            if (key === 'nexcore_draft_global') return;
            let saved = '';
            try {
                saved = localStorage.getItem(key) || '';
            } catch {
                saved = '';
            }
            if (!saved || !saved.trim()) return;
            isRestoringDraft = true;
            ta.value = saved;
            ta.dispatchEvent(new Event('input', { bubbles: true }));
            isRestoringDraft = false;
            if (typeof toastr !== 'undefined') toastr.info('Restored unsent prompt draft');
        };

        $(document)
            .off('input.nexcoreDraft', '#send_textarea')
            .on('input.nexcoreDraft', '#send_textarea', function () {
                if (isRestoringDraft) return;
                const val = String($(this).val() || '');
                if (val.trim().length === 0) {
                    clearPromptDraft();
                    return;
                }
                const key = getDraftStorageKey();
                clearTimeout(draftDebounceTimer);
                draftDebounceTimer = setTimeout(() => {
                    try {
                        localStorage.setItem(key, val);
                    } catch { /* ignore */ }
                }, 250);
            });

        $(document)
            .off('click.nexcoreDraft', '#send_but')
            .on('click.nexcoreDraft', '#send_but', clearPromptDraft);

        if (context.eventTypes.MESSAGE_SENT) {
            context.eventSource.on(context.eventTypes.MESSAGE_SENT, clearPromptDraft);
        }
        if (context.eventTypes.USER_MESSAGE_RENDERED) {
            context.eventSource.on(context.eventTypes.USER_MESSAGE_RENDERED, clearPromptDraft);
        }
        setTimeout(restorePromptDraft, 250);

        context.eventSource.on(context.eventTypes.CHAT_CHANGED, () => {
            $(document).trigger('nc:scene-location-check');
            injectCharacterWardrobeButtons();
            syncActiveContextCharacters();
            applyLodgeTheme();
            if (typeof window.__lodgeLoreApplySpritePos === 'function') window.__lodgeLoreApplySpritePos();
            handleStageSpriteOnChatChanged();
            setTimeout(() => {
                renderAllSomaticPills();
                refreshStageBiometricsHud();
                restorePromptDraft();
                const ctx = SillyTavern.getContext();
                if (Array.isArray(ctx?.chat) && ctx.chat.length > 0) {
                    rewindTimelineDb(ctx.chat.length - 1, { silent: true });
                }
            }, 150);
            $('#lodge_lore_character_agenda').val(getChatAgenda(SillyTavern.getContext()));
        });
        if (context.eventTypes.GROUP_UPDATED) {
            context.eventSource.on(context.eventTypes.GROUP_UPDATED, () => {
                refreshStageBiometricsHud();
            });
        }
        if (context.eventTypes.CHARACTER_EDITED) {
            context.eventSource.on(context.eventTypes.CHARACTER_EDITED, () => {
                injectCharacterWardrobeButtons();
                syncActiveContextCharacters();
            });
        }

        const promptScrubDeletedChat = async (rawChatName) => {
            const cleanChat = String(rawChatName || '').trim().replace(/\.jsonl$/i, '');
            if (!cleanChat) return;
            const cleanKeyPart = cleanChat.replace(/[^a-zA-Z0-9._-]/g, '_');
            const draftKey = cleanKeyPart ? `nexcore_draft_${cleanKeyPart}` : '';
            let hasLocalDraft = false;
            try {
                hasLocalDraft = Boolean(draftKey && localStorage.getItem(draftKey));
            } catch {
                hasLocalDraft = false;
            }

            let preview = null;
            try {
                const res = await fetch(`${API_BASE}/chat/scrub-preview`, {
                    method: 'POST',
                    headers: { ...SillyTavern.getContext().getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({ chat_id: cleanChat }),
                });
                const data = await res.json();
                if (res.ok && data?.ok) preview = data;
            } catch {
                preview = null;
            }

            const totalDbCount = Number(preview?.totalCount || 0);
            if (totalDbCount === 0 && !hasLocalDraft) return;

            const c = preview?.counts || {};
            $('#nexcore_chat_scrub_overlay').remove();
            const $ov = $(`
                <div id="nexcore_chat_scrub_overlay" class="nexcore-rewind-overlay" role="dialog" aria-modal="true" style="z-index:10050;">
                    <div class="nexcore-rewind-modal" style="max-width:480px;">
                        <div class="nexcore-rewind-header">
                            <div class="nexcore-rewind-title-wrap">
                                <h3>Scrub Chat from NexCore DB?</h3>
                            </div>
                            <button type="button" id="nc_scrub_close" class="nexcore-rewind-close" aria-label="Close">&times;</button>
                        </div>
                        <div class="nexcore-rewind-body" style="display:flex;flex-direction:column;gap:10px;">
                            <div style="font-size:13px;color:var(--nc-text-muted);">
                                Chat deleted in SillyTavern: <strong style="color:var(--nc-text);word-break:break-all;">${escapeHtml(cleanChat)}</strong>
                            </div>
                            <div style="padding:10px 12px;border:1px solid var(--nc-border);border-radius:8px;background:rgba(0,0,0,0.28);font-size:12.5px;line-height:1.55;">
                                <div><strong>Chat-Scoped Records Found (${totalDbCount} DB rows${hasLocalDraft ? ' + 1 local draft' : ''}):</strong></div>
                                <div>&bull; Chat Sessions: <strong>${Number(c.chatSessions || 0)}</strong></div>
                                <div>&bull; Archived / Mirrored Messages: <strong>${Number(c.chatMessages || 0) + Number(c.chatArchive || 0)}</strong></div>
                                <div>&bull; Somatic Telemetry Logs: <strong>${Number(c.somaticHistory || 0)}</strong></div>
                                <div>&bull; Turn Undo Snapshots: <strong>${Number(c.turnSnapshots || 0)}</strong></div>
                                <div>&bull; Chat-Stamped Lore / Memories: <strong>${Number(c.loreFragments || 0)}</strong></div>
                                <div>&bull; Local Prompt Draft: <strong>${hasLocalDraft ? escapeHtml(draftKey) : 'None'}</strong></div>
                            </div>
                            <div style="font-size:12px;color:var(--nc-text-muted);">
                                Realm-wide canon, character cards, wardrobes, spatial maps, and other chats will <strong>not</strong> be touched.
                            </div>
                            <div id="nc_scrub_status" style="font-size:12px;color:var(--nc-text-muted);min-height:16px;"></div>
                        </div>
                        <div class="nexcore-rewind-footer" style="justify-content:flex-end;gap:8px;">
                            <button type="button" id="nc_scrub_keep" class="menu_button nexcore-action-btn nexcore-action-btn--primary">Keep DB Data</button>
                            <button type="button" id="nc_scrub_confirm" class="menu_button nexcore-action-btn nexcore-action-btn--danger">Scrub from NexCore DB</button>
                        </div>
                    </div>
                </div>
            `);
            appendTopLayerOverlay($ov);
            const closeScrub = () => { $(document).off('keydown.ncChatScrub'); $ov.remove(); };
            $ov.find('#nc_scrub_close, #nc_scrub_keep').on('click', closeScrub);
            $ov.on('click', (e) => { if (e.target === $ov[0]) closeScrub(); });
            $(document).on('keydown.ncChatScrub', (e) => { if (e.key === 'Escape') closeScrub(); });
            setTimeout(() => $ov.find('#nc_scrub_keep').trigger('focus'), 30);

            $ov.find('#nc_scrub_confirm').on('click', async function () {
                const $btn = $(this);
                $btn.prop('disabled', true).text('Scrubbing...');
                $ov.find('#nc_scrub_keep').prop('disabled', true);
                $ov.find('#nc_scrub_status').text('Removing chat-scoped records...');
                try {
                    let totalDeleted = 0;
                    if (totalDbCount > 0) {
                        const res = await fetch(`${API_BASE}/chat/scrub`, {
                            method: 'POST',
                            headers: { ...SillyTavern.getContext().getRequestHeaders(), 'Content-Type': 'application/json' },
                            body: JSON.stringify({ chat_id: cleanChat }),
                        });
                        const data = await res.json();
                        if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
                        totalDeleted = Number(data.totalDeleted || 0);
                    }
                    if (draftKey) {
                        try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
                    }
                    if (typeof toastr !== 'undefined') {
                        toastr.success(`Scrubbed ${totalDeleted} NexCore DB record(s)${hasLocalDraft ? ' and local draft' : ''} for "${cleanChat}".`);
                    }
                    closeScrub();
                } catch (err) {
                    $ov.find('#nc_scrub_status').text(`Scrub failed: ${err.message}`);
                    $btn.prop('disabled', false).text('Scrub from NexCore DB');
                    $ov.find('#nc_scrub_keep').prop('disabled', false);
                }
            });
        };

        if (context.eventTypes.CHAT_DELETED) {
            context.eventSource.on(context.eventTypes.CHAT_DELETED, (chatName) => {
                promptScrubDeletedChat(chatName);
            });
        }
        if (context.eventTypes.GROUP_CHAT_DELETED) {
            context.eventSource.on(context.eventTypes.GROUP_CHAT_DELETED, (chatId) => {
                promptScrubDeletedChat(chatId);
            });
        }
    }
    // ==================== PHASE 8: SCENE CONTROL BAR, LOADOUTS, UNDO & CONTINUITY ====================
    const initPhase8SceneControl = () => {
        const RECT_KEY = 'nc_phase8_scene_bar_rect';
        const defaultRect = { left: 16, top: 210, width: 340, height: 0, collapsed: false, visible: false };
        const computeDefaultSceneRect = () => {
            const gutter = computeLeftGutterRect({ maxWidth: 360, minSaneWidth: 220 });
            let topPos = 210;
            const hud = document.getElementById('lodge-stage-biometrics-hud');
            if (hud && hud.offsetParent !== null && hud.style.display !== 'none') {
                const hRect = hud.getBoundingClientRect();
                if (hRect.bottom > 0) {
                    topPos = Math.max(54, Math.min(window.innerHeight - 180, Math.round(hRect.bottom + 12)));
                }
            }
            return { ...defaultRect, left: gutter.left, top: topPos, width: gutter.width, height: 0 };
        };
        let hasSavedPos = false;
        let hasManualSize = false;
        const loadRect = () => {
            try {
                const raw = localStorage.getItem(RECT_KEY);
                if (raw) {
                    const parsed = JSON.parse(raw);
                    if (parsed && typeof parsed.left === 'number' && typeof parsed.top === 'number') {
                        hasSavedPos = true;
                        hasManualSize = Boolean(parsed.manualSize);
                        return { ...defaultRect, ...parsed };
                    }
                    return { ...computeDefaultSceneRect(), ...parsed };
                }
            } catch { /* ignore */ }
            return computeDefaultSceneRect();
        };
        const saveRect = (r) => {
            try { localStorage.setItem(RECT_KEY, JSON.stringify({ ...r, manualSize: hasManualSize })); } catch { /* ignore */ }
        };

        let rect = loadRect();
        const minSceneLeft = getStageRailMinLeft(8);
        if (rect.left < minSceneLeft) {
            rect.left = minSceneLeft;
            if (hasSavedPos) saveRect(rect);
        }
        $('#nc_phase8_scene_bar').remove();
        const $bar = $(`
            <div id="nc_phase8_scene_bar" style="left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;${(!rect.collapsed && rect.height > 0) ? `height:${rect.height}px;` : ''}${rect.visible ? '' : 'display:none;'}">
                <div class="nc-p8-header" title="Drag to move">
                    <strong style="font-size:12px;letter-spacing:0.03em;">Scene Control</strong>
                    <div class="nc-p8-hdr-btns">
                        <button id="nc_p8_collapse" class="menu_button" type="button" title="Collapse / Expand">${rect.collapsed ? '&#9656;' : '&#9662;'}</button>
                        <button id="nc_p8_reset" class="menu_button" type="button" title="Reset Position">&#8634;</button>
                        <button id="nc_p8_hide" class="menu_button" type="button" title="Hide Bar">&times;</button>
                    </div>
                </div>
                <div class="nc-p8-body">
                    <div class="nc-p8-row">
                        <select id="nc_p8_loadout_sel" class="text_pole" style="flex:1 1 130px;min-width:110px;margin:0;font-size:12px;">
                            <option value="">-- Scene Loadout --</option>
                        </select>
                        <button id="nc_p8_apply_btn" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button" disabled>Apply</button>
                        <button id="nc_p8_save_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" title="Snapshot current environment, locations &amp; outfits">Save Current</button>
                        <button id="nc_p8_del_btn" class="menu_button nexcore-action-btn nexcore-action-btn--danger" type="button" disabled title="Delete selected loadout">&times;</button>
                    </div>
                    <div id="nc_p8_save_inline" class="nc-p8-row" style="display:none;">
                        <input id="nc_p8_save_name" class="text_pole" type="text" placeholder="Loadout name (e.g. Evening Fireside)..." style="flex:1 1 140px;margin:0;font-size:12px;" />
                        <button id="nc_p8_save_confirm" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button">Save</button>
                        <button id="nc_p8_save_cancel" class="menu_button" type="button">Cancel</button>
                    </div>
                    <div class="nc-p8-row" style="justify-content:space-between;">
                        <button id="nc_p8_undo_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" disabled>Undo Last Turn State</button>
                        <span id="nc_p8_undo_label" style="font-size:11.5px;opacity:0.78;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:190px;">No turn snapshot</span>
                    </div>
                    <div class="nc-p8-row" style="justify-content:space-between;align-items:center;border-top:1px solid rgba(148,163,184,0.14);padding-top:4px;">
                        <span id="nc_p9_beat_label" style="font-size:11.5px;opacity:0.85;">Beat: Turn 0</span>
                        <div style="display:flex;align-items:center;gap:4px;">
                            <button id="nc_p9_nudge_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" title="Queue an ephemeral pacing cue for the next turn">Nudge Beat</button>
                            <button id="nc_p9_reset_beat_btn" class="menu_button nexcore-action-btn nexcore-action-btn--secondary" type="button" title="Reset beat turn counter">Reset Beat</button>
                        </div>
                    </div>
                </div>
            </div>
        `);
        if (rect.collapsed) $bar.addClass('is-collapsed');
        $('body').append($bar);

        const resolveActiveRealmId = async () => {
            try {
                const slug = getActiveRealm();
                const r = await fetch(`${API_BASE}/realms`, { headers: context.getRequestHeaders() }).then(x => x.json());
                const list = r?.realms || [];
                const hit = list.find(x => String(x.realm_slug) === String(slug) || String(x.realm_id) === String(slug));
                return Number(hit?.realm_id || list[0]?.realm_id || 1);
            } catch {
                return 1;
            }
        };

        const refreshPhase8State = async () => {
            try {
                const rid = await resolveActiveRealmId();
                const [loRes, undoRes] = await Promise.all([
                    fetch(`${API_BASE}/scene-loadouts?realm_id=${rid}`, { headers: context.getRequestHeaders() }).then(r => r.json()).catch(() => ({ loadouts: [] })),
                    fetch(`${API_BASE}/turn-undo/latest?realm_id=${rid}`, { headers: context.getRequestHeaders() }).then(r => r.json()).catch(() => ({ available: false })),
                ]);
                const $sel = $bar.find('#nc_p8_loadout_sel');
                const prev = String($sel.val() || '');
                $sel.html('<option value="">-- Scene Loadout --</option>');
                for (const lo of (loRes.loadouts || [])) {
                    $sel.append(`<option value="${lo.loadout_id}">${escapeHtml(lo.name)}${lo.location_name ? ` (${escapeHtml(lo.location_name)})` : ''}</option>`);
                }
                if (prev) $sel.val(prev);
                const hasSel = Boolean($sel.val());
                $bar.find('#nc_p8_apply_btn, #nc_p8_del_btn').prop('disabled', !hasSel);

                const $undoBtn = $bar.find('#nc_p8_undo_btn');
                const $undoLbl = $bar.find('#nc_p8_undo_label');
                if (undoRes?.available && undoRes.snapshot) {
                    $undoBtn.prop('disabled', false);
                    $undoLbl.text(undoRes.snapshot.summary || 'Turn snapshot ready').attr('title', undoRes.snapshot.summary || '');
                } else {
                    $undoBtn.prop('disabled', true);
                    $undoLbl.text('No turn snapshot');
                }
            } catch { /* ignore */ }
        };

        // Dragging
        let dragging = false, sx = 0, sy = 0, sl = 0, st = 0;
        $bar.find('.nc-p8-header').on('pointerdown', (e) => {
            if ($(e.target).closest('button').length) return;
            dragging = true;
            sx = e.clientX; sy = e.clientY;
            sl = $bar.position().left; st = $bar.position().top;
            e.target.setPointerCapture?.(e.pointerId);
        });
        $(window).on('pointermove.ncP8', (e) => {
            if (!dragging) return;
            const minL = getStageRailMinLeft(8);
            const nl = Math.max(minL, Math.min(window.innerWidth - 100, sl + (e.clientX - sx)));
            const nt = Math.max(8, Math.min(window.innerHeight - 50, st + (e.clientY - sy)));
            $bar.css({ left: `${nl}px`, top: `${nt}px` });
            rect.left = nl; rect.top = nt;
        });
        const clampFloatingWidgetsToRail = () => {
            syncStageHudPosition(false);
            if (!hasSavedPos && !hasManualSize) {
                const def = computeDefaultSceneRect();
                rect.left = def.left;
                rect.top = def.top;
                rect.width = def.width;
                $bar.css({ left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px` });
            } else {
                const minL = getStageRailMinLeft(8);
                if (rect.left < minL) {
                    rect.left = minL;
                    $bar.css({ left: `${rect.left}px` });
                    saveRect(rect);
                }
            }
        };
        $(window).off('nc:stage-rail-layout.ncClamp resize.ncClamp').on('nc:stage-rail-layout.ncClamp resize.ncClamp', clampFloatingWidgetsToRail);
        $(window).on('pointerup.ncP8', () => {
            if (dragging) {
                dragging = false;
                hasSavedPos = true;
                saveRect(rect);
            }
        });

        if (typeof ResizeObserver !== 'undefined') {
            let initObserved = false;
            new ResizeObserver(() => {
                if (!initObserved) { initObserved = true; return; }
                if (!rect.collapsed && $bar.is(':visible')) {
                    const nw = Math.round($bar.outerWidth());
                    const nh = Math.round($bar.outerHeight());
                    if (Math.abs(nw - (rect.width || 0)) > 2 || Math.abs(nh - (rect.height || 0)) > 2) {
                        rect.width = nw;
                        rect.height = nh;
                        hasManualSize = true;
                        saveRect(rect);
                    }
                }
            }).observe($bar[0]);
        }

        $bar.find('#nc_p8_collapse').on('click', () => {
            rect.collapsed = !rect.collapsed;
            $bar.toggleClass('is-collapsed', rect.collapsed);
            $bar.find('#nc_p8_collapse').html(rect.collapsed ? '&#9656;' : '&#9662;');
            if (!rect.collapsed && rect.height > 0) $bar.css('height', `${rect.height}px`);
            saveRect(rect);
        });
        $bar.find('#nc_p8_reset').on('click', () => {
            try { localStorage.removeItem(STAGE_HUD_POS_KEY); } catch { /* ignore */ }
            syncStageHudPosition(true);
            const def = computeDefaultSceneRect();
            rect = { ...def, visible: true };
            hasSavedPos = false;
            hasManualSize = false;
            $bar.removeClass('is-collapsed').css({ left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: 'auto' }).show();
            $bar.find('#nc_p8_collapse').html('&#9662;');
            saveRect(rect);
        });
        $bar.find('#nc_p8_hide').on('click', () => {
            rect.visible = false;
            $bar.hide();
            saveRect(rect);
        });
        $(document).on('click.ncP8Toggle', '#nc_p8_toggle_bar_btn', () => {
            rect.visible = !rect.visible;
            if (rect.visible) {
                if (!hasSavedPos) {
                    const def = computeDefaultSceneRect();
                    rect.left = def.left;
                    rect.top = def.top;
                    $bar.css({ left: `${rect.left}px`, top: `${rect.top}px` });
                }
                $bar.show();
                refreshPhase8State();
            } else {
                $bar.hide();
            }
            saveRect(rect);
        });

        $bar.find('#nc_p8_loadout_sel').on('change', function () {
            const has = Boolean($(this).val());
            $bar.find('#nc_p8_apply_btn, #nc_p8_del_btn').prop('disabled', !has);
        });
        $bar.find('#nc_p8_save_btn').on('click', () => {
            $bar.find('#nc_p8_save_inline').toggle();
            $bar.find('#nc_p8_save_name').focus();
        });
        $bar.find('#nc_p8_save_cancel').on('click', () => $bar.find('#nc_p8_save_inline').hide());
        $bar.find('#nc_p8_save_confirm').on('click', async () => {
            const name = String($bar.find('#nc_p8_save_name').val() || '').trim();
            if (!name) return;
            const rid = await resolveActiveRealmId();
            const res = await fetch(`${API_BASE}/scene-loadouts`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ realm_id: rid, name, capture_current: true }),
            }).then(r => r.json());
            if (res?.ok) {
                $bar.find('#nc_p8_save_name').val('');
                $bar.find('#nc_p8_save_inline').hide();
                toastr.success(`Saved Scene Loadout "${name}".`);
                await refreshPhase8State();
            } else {
                toastr.error(res?.error || 'Failed saving loadout');
            }
        });
        $bar.find('#nc_p8_apply_btn').on('click', async () => {
            const id = Number($bar.find('#nc_p8_loadout_sel').val());
            if (!id) return;
            const res = await fetch(`${API_BASE}/scene-loadouts/${id}/apply`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({}),
            }).then(r => r.json());
            if (res?.ok) {
                toastr.success(`Applied Scene Loadout "${res.applied?.name}".`);
                refreshStageBiometricsHud?.();
                await refreshPhase8State();
            } else {
                toastr.error(res?.error || 'Failed applying loadout');
            }
        });
        $bar.find('#nc_p8_del_btn').on('click', async () => {
            const id = Number($bar.find('#nc_p8_loadout_sel').val());
            if (!id) return;
            const res = await fetch(`${API_BASE}/scene-loadouts/${id}`, {
                method: 'DELETE',
                headers: context.getRequestHeaders(),
            }).then(r => r.json());
            if (res?.ok) {
                toastr.info('Scene Loadout deleted.');
                await refreshPhase8State();
            }
        });
        $bar.find('#nc_p8_undo_btn').on('click', async () => {
            const rid = await resolveActiveRealmId();
            const res = await fetch(`${API_BASE}/turn-undo/revert`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ realm_id: rid }),
            }).then(r => r.json());
            if (res?.ok) {
                toastr.success(`Reverted "${res.summary}" (${res.restoredEntities} entities, ${res.deletedFragments} fragments).`);
                refreshStageBiometricsHud?.();
                await refreshPhase8State();
            } else {
                toastr.error(res?.error || 'Nothing to undo');
            }
        });

        // Soft Continuity Conflict Nudge on MESSAGE_RECEIVED
        if (context?.eventSource && context?.eventTypes?.MESSAGE_RECEIVED) {
            context.eventSource.on(context.eventTypes.MESSAGE_RECEIVED, async (msgId) => {
                try {
                    const ctx = SillyTavern.getContext();
                    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
                    const msg = chat[msgId] || chat[chat.length - 1];
                    if (!msg || msg.is_user || msg.is_system) return;
                    const rid = await resolveActiveRealmId();
                    const res = await fetch(`${API_BASE}/continuity/check`, {
                        method: 'POST',
                        headers: { ...ctx.getRequestHeaders(), 'Content-Type': 'application/json' },
                        body: JSON.stringify({ realm_id: rid, text: String(msg.mes || '') }),
                    }).then(r => r.json()).catch(() => null);
                    $('#nc_p8_continuity_banner').remove();
                    if (res?.ok && Array.isArray(res.conflicts) && res.conflicts.length > 0) {
                        const summaryText = res.conflicts.map(c => c.message).join(' ');
                        const $banner = $(`
                            <div id="nc_p8_continuity_banner">
                                <span><strong>Continuity Nudge:</strong> ${escapeHtml(summaryText)}</span>
                                <span style="display:inline-flex;gap:6px;flex-shrink:0;">
                                    <button id="nc_p8_sync_nudge" class="menu_button nexcore-action-btn nexcore-action-btn--primary" type="button" style="width:auto;padding:3px 10px;font-size:11.5px;">Sync State to Narrative</button>
                                    <button id="nc_p8_dismiss_nudge" class="menu_button" type="button" style="width:auto;padding:3px 10px;font-size:11.5px;">Dismiss</button>
                                </span>
                            </div>
                        `);
                        $banner.find('#nc_p8_dismiss_nudge').on('click', () => $banner.remove());
                        $banner.find('#nc_p8_sync_nudge').on('click', async () => {
                            const sr = await fetch(`${API_BASE}/continuity/sync`, {
                                method: 'POST',
                                headers: { ...ctx.getRequestHeaders(), 'Content-Type': 'application/json' },
                                body: JSON.stringify({ realm_id: rid, conflicts: res.conflicts }),
                            }).then(r => r.json());
                            if (sr?.ok) {
                                toastr.success(`Synced ${sr.synced} continuity update(s) to database.`);
                                $banner.remove();
                                refreshPhase8State();
                            }
                        });
                        const $anchor = $('#send_form').length ? $('#send_form') : $('#form_sheld');
                        if ($anchor.length) $anchor.before($banner);
                    }
                    refreshPhase8State();
                } catch { /* non-blocking */ }
            });
        }

        const refreshPacingPill = async () => {
            try {
                const rid = getActiveNumericRealmId() || 1;
                const r = await fetch(`${API_BASE}/pacing/status?realm_id=${rid}`, { headers: context.getRequestHeaders() });
                const d = await r.json();
                if (d?.ok) {
                    $bar.find('#nc_p9_beat_label').text(`Beat: Turn ${d.turns_in_beat}/${d.threshold}${d.nudge_due ? ' (Cue Ready)' : ''}`);
                }
            } catch { /* ignore */ }
        };
        $bar.find('#nc_p9_nudge_btn').on('click', async () => {
            const rid = getActiveNumericRealmId() || 1;
            await fetch(`${API_BASE}/pacing/status`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ realm_id: rid, action: 'nudge' }),
            });
            toastr.info('Scene pacing cue queued for next turn.');
            refreshPacingPill();
        });
        $bar.find('#nc_p9_reset_beat_btn').on('click', async () => {
            const rid = getActiveNumericRealmId() || 1;
            await fetch(`${API_BASE}/pacing/status`, {
                method: 'POST',
                headers: { ...context.getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ realm_id: rid, action: 'reset' }),
            });
            refreshPacingPill();
        });
        refreshPhase8State();
        refreshPacingPill();
    };
    initPhase8SceneControl();
});
