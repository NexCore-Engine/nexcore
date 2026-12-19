// NexCore v1 — Decoupled API & Context Adapter
// Sits cleanly on top of /api/plugins/nexcore/* and SillyTavern routes without touching src/** or NexCore v2 files.

const NEXCORE_API = '/api/plugins/nexcore';

export function getStContext() {
    try {
        if (typeof SillyTavern !== 'undefined' && typeof SillyTavern.getContext === 'function') {
            return SillyTavern.getContext();
        }
    } catch { /* ignore */ }
    return window.__ncStContext || {};
}

export function getHeaders() {
    const ctx = getStContext();
    if (typeof ctx.getRequestHeaders === 'function') {
        return ctx.getRequestHeaders();
    }
    return { 'Content-Type': 'application/json' };
}

export async function fetchNexcoreState() {
    try {
        const res = await fetch(`${NEXCORE_API}/state`, { headers: getHeaders() });
        if (!res.ok) return null;
        return await res.json();
    } catch {
        return null;
    }
}

export async function fetchNexcoreRealms() {
    try {
        const res = await fetch(`${NEXCORE_API}/realms`, { headers: getHeaders() });
        if (!res.ok) return [];
        const data = await res.json();
        return Array.isArray(data?.realms) ? data.realms : (Array.isArray(data) ? data : []);
    } catch {
        return [];
    }
}

export async function fetchBiometricsRoster(realmId = null) {
    try {
        const qs = realmId ? `?realm_id=${encodeURIComponent(realmId)}` : '';
        const res = await fetch(`${NEXCORE_API}/state${qs}`, { headers: getHeaders() });
        if (!res.ok) return { characters: [], realm: null, location: null };
        const data = await res.json();
        const chars = Array.isArray(data?.characters) ? data.characters
            : (Array.isArray(data?.entities) ? data.entities : []);
        const realmName = data?.realm_name || data?.realm?.name || data?.active_realm || 'Auto';
        const locationName = data?.current_location || data?.location_name || data?.scene_location || 'Unset Location';
        return {
            raw: data,
            characters: chars,
            realmId: data?.realm_id || realmId || 1,
            realmName,
            locationName,
        };
    } catch {
        return { characters: [], realm: null, realmName: 'Auto', locationName: 'Unset Location' };
    }
}

export async function fetchGroupMembersContext() {
    const ctx = getStContext();
    const groups = Array.isArray(ctx.groups) ? ctx.groups : [];
    const groupId = ctx.groupId || null;
    const activeGroup = groupId ? groups.find(g => g.id === groupId) : null;
    const allChars = Array.isArray(ctx.characters) ? ctx.characters : [];
    return {
        isGroup: Boolean(activeGroup),
        groupId,
        group: activeGroup,
        characters: allChars,
        chat: Array.isArray(ctx.chat) ? ctx.chat : [],
    };
}

export async function saveGroupUpdate(groupObj) {
    if (!groupObj || !groupObj.id) return false;
    try {
        const res = await fetch('/api/groups/edit', {
            method: 'POST',
            headers: { ...getHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify(groupObj),
        });
        return res.ok;
    } catch {
        return false;
    }
}

let _allCharsCache = null;
export async function fetchAllCharacters(forceRefresh = false) {
    if (_allCharsCache && !forceRefresh) return _allCharsCache;
    const ctx = getStContext();
    const fallback = Array.isArray(ctx.characters) ? ctx.characters : [];
    try {
        const res = await fetch('/api/characters/all', {
            method: 'POST',
            headers: { ...getHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
        });
        if (!res.ok) return fallback;
        const list = await res.json();
        if (Array.isArray(list) && list.length > 0) {
            _allCharsCache = list;
            return list;
        }
        return fallback;
    } catch {
        return fallback;
    }
}

export async function fetchSomaticBatch(names = []) {
    if (!Array.isArray(names) || names.length === 0) return new Map();
    try {
        const res = await fetch(`${NEXCORE_API}/somatic/batch-latest`, {
            method: 'POST',
            headers: { ...getHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ names }),
        });
        if (!res.ok) return new Map();
        const data = await res.json();
        const map = new Map();
        for (const c of (data?.characters || [])) {
            const k = String(c.display_name || '').trim().toLowerCase();
            if (k) map.set(k, { ...(c.latest_somatic || {}), entity_id: c.entity_id || null });
        }
        return map;
    } catch {
        return new Map();
    }
}
