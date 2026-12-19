// NexCore v1 — Frontend (Standalone Stage Workspace & Custom UI Shell)
// Decoupled from NexCore v2 Persistent World Engine; sits cleanly on /api/plugins/nexcore/* and ST routes.

import { getStContext } from './modules/api-client.js';
import { createToolRail } from './modules/tool-rail.js';
import { createTopHud } from './modules/top-hud.js';
import { createGroupQueue } from './modules/group-queue.js';
import { createStageOverlay } from './modules/stage-overlay.js';
import { installCardLoreIntercept } from './modules/card-lore-import.js';
import { createSlashPalette } from './modules/slash-palette.js';
import { registerNexCoreSlashCommands } from './modules/nc-commands.js';

const ACTIVE_KEY = 'nc_v1_stage_active';
const AUTO_KEY = 'nc_v1_stage_autostart';
const EXT_BASE = '/scripts/extensions/third-party/nexcore-v1-stage';

let shellRoot = null;
let toolRail = null;
let topHud = null;
let groupQueue = null;
let stageOverlay = null;
let slashPalette = null;
let isMounted = false;

function updateSettingsStatus(active) {
    const el = document.getElementById('nc_v1_stage_status');
    if (el) el.textContent = active ? 'Shell: Active (Stage Workspace)' : 'Shell: Inactive';
    const btn = document.getElementById('nc_v1_stage_toggle_btn');
    if (btn) btn.classList.toggle('is-active', active);
}

function mountShell() {
    if (isMounted) return;
    isMounted = true;
    document.body.classList.add('nc-v1-stage-active');
    try { localStorage.setItem(ACTIVE_KEY, '1'); } catch { /* ignore */ }

    shellRoot = document.createElement('div');
    shellRoot.id = 'nc_v1_stage_shell';
    shellRoot.className = 'nc-v1-stage-shell';
    document.body.appendChild(shellRoot);

    stageOverlay = createStageOverlay(shellRoot);
    groupQueue = createGroupQueue(shellRoot);
    topHud = createTopHud(shellRoot, {
        onToggleQueue: () => groupQueue?.toggleVisible(),
        onToggleStage: () => stageOverlay?.toggleVisible(),
        onSelectCharacter: (ch) => stageOverlay?.setCharacter(ch),
    });
    toolRail = createToolRail(shellRoot, {
        onToggleWorkspace: (next) => setWorkspaceActive(Boolean(next)),
    });
    slashPalette = createSlashPalette(shellRoot);
    registerNexCoreSlashCommands({
        onToggleBio: (mode) => {
            let cur = true;
            try { cur = localStorage.getItem('nc_v1_bio_hud_visible') !== 'false'; } catch { /* ignore */ }
            const next = mode === 'on' ? true : (mode === 'off' ? false : !cur);
            try { localStorage.setItem('nc_v1_bio_hud_visible', next ? 'true' : 'false'); } catch { /* ignore */ }
            const hud = document.getElementById('lodge-stage-biometrics-hud');
            if (hud) hud.style.display = next ? 'flex' : 'none';
            const btn = document.getElementById('nc_v1_btn_bio');
            if (btn) {
                btn.classList.toggle('is-bio-on', next);
                btn.classList.toggle('is-bio-off', !next);
                const lbl = btn.querySelector('span');
                if (lbl) lbl.textContent = next ? 'BIO: ON' : 'BIO: OFF';
            }
            return next ? 'on' : 'off';
        },
        onToggleStage: (mode) => {
            if (!stageOverlay) return;
            if (mode === 'toggle') stageOverlay.toggleVisible();
            else stageOverlay.toggleVisible();
        },
        onToggleQueue: (mode) => {
            if (!groupQueue) return;
            groupQueue.toggleVisible();
        },
        onSetSlashMode: (mode) => slashPalette?.setMode(mode) || 'basic',
    });

    updateSettingsStatus(true);
}

function unmountShell() {
    if (!isMounted) return;
    isMounted = false;
    document.body.classList.remove('nc-v1-stage-active');
    try { localStorage.setItem(ACTIVE_KEY, '0'); } catch { /* ignore */ }

    toolRail?.destroy(); toolRail = null;
    topHud?.destroy(); topHud = null;
    groupQueue?.destroy(); groupQueue = null;
    stageOverlay?.destroy(); stageOverlay = null;
    slashPalette?.destroy(); slashPalette = null;
    if (shellRoot) {
        shellRoot.remove();
        shellRoot = null;
    }
    updateSettingsStatus(false);
}

export function setWorkspaceActive(active) {
    if (active) mountShell();
    else unmountShell();
}

function hookEvents() {
    const ctx = getStContext();
    const es = ctx.eventSource;
    const et = ctx.eventTypes || ctx.event_types;
    if (!es || !et) return;

    const refreshAll = (attempt = 0) => {
        if (!isMounted) return;
        const liveCtx = getStContext();
        if ((window.__nexcoreDbQueryInFlight || liveCtx?.is_send_press || liveCtx?.is_group_generating) && attempt < 30) {
            setTimeout(() => refreshAll(attempt + 1), 400);
            return;
        }
        topHud?.refresh();
        groupQueue?.refresh();
        stageOverlay?.setCharacter();
        stageOverlay?.decorateTranscriptPills();
    };

    if (et.CHAT_CHANGED) es.on(et.CHAT_CHANGED, () => { groupQueue?.setGenerating(false); refreshAll(); });
    if (et.GROUP_UPDATED) es.on(et.GROUP_UPDATED, () => groupQueue?.refresh());
    if (et.MESSAGE_SENT) es.on(et.MESSAGE_SENT, () => groupQueue?.refresh());
    if (et.MESSAGE_RECEIVED) es.on(et.MESSAGE_RECEIVED, () => { groupQueue?.setGenerating(false); refreshAll(); });
    if (et.CHARACTER_MESSAGE_RENDERED) es.on(et.CHARACTER_MESSAGE_RENDERED, () => { groupQueue?.setGenerating(false); refreshAll(); });
    if (et.GENERATION_STARTED) es.on(et.GENERATION_STARTED, () => groupQueue?.setGenerating(true));
    if (et.GENERATION_ENDED) es.on(et.GENERATION_ENDED, () => { groupQueue?.setGenerating(false); refreshAll(); });
    if (et.GENERATION_STOPPED) es.on(et.GENERATION_STOPPED, () => { groupQueue?.setGenerating(false); refreshAll(); });
    document.addEventListener('nc:somatic-hud-updated', () => groupQueue?.refresh());
}

async function mountSettings() {
    try {
        const res = await fetch(`${EXT_BASE}/settings.html`);
        if (!res.ok) return;
        const html = await res.text();
        const target = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (!target) return;
        target.insertAdjacentHTML('beforeend', html);

        const toggleBtn = document.getElementById('nc_v1_stage_toggle_btn');
        const autoChk = document.getElementById('nc_v1_stage_autostart_chk');

        if (autoChk) {
            try { autoChk.checked = localStorage.getItem(AUTO_KEY) === '1'; } catch { /* ignore */ }
            autoChk.addEventListener('change', () => {
                try { localStorage.setItem(AUTO_KEY, autoChk.checked ? '1' : '0'); } catch { /* ignore */ }
            });
        }

        if (toggleBtn) {
            toggleBtn.addEventListener('click', () => setWorkspaceActive(!isMounted));
        }
        updateSettingsStatus(isMounted);
    } catch { /* ignore */ }
}

jQuery(async () => {
    installCardLoreIntercept();
    await mountSettings();
    hookEvents();

    let shouldAuto = false;
    try {
        shouldAuto = localStorage.getItem(AUTO_KEY) === '1' || localStorage.getItem(ACTIVE_KEY) === '1';
    } catch { /* ignore */ }

    if (shouldAuto) {
        mountShell();
    }
});
