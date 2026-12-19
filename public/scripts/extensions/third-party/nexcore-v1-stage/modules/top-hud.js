// NexCore v1 — Integrated Top Pill & Scene Header
// Compact draggable single-pill header (<Location> | Realm: <Realm> · <BPM> · <Env>).
// Biometrics ECG remains in NexCore v2's dedicated HUD on the right (no duplicate ECG).

import { fetchBiometricsRoster } from './api-client.js';
import { getRealStageElement, isRealStageVisible } from './stage-overlay.js';

const HUD_STATE_KEY = 'nc_v1_top_hud_state';
const BIO_VISIBLE_KEY = 'nc_v1_bio_hud_visible';

export function createTopHud(container, { onToggleQueue, onToggleStage } = {}) {
    let state = { left: null, top: 10 };
    try {
        const saved = JSON.parse(localStorage.getItem(HUD_STATE_KEY) || 'null');
        if (saved && typeof saved === 'object') state = { ...state, ...saved };
    } catch { /* ignore */ }

    const saveState = () => {
        try { localStorage.setItem(HUD_STATE_KEY, JSON.stringify(state)); } catch { /* ignore */ }
    };

    const wrap = document.createElement('div');
    wrap.id = 'nc_v1_top_hud';
    wrap.className = 'nc-v1-top-wrap';
    if (state.left !== null) {
        wrap.style.left = `${state.left}px`;
        wrap.style.top = `${state.top}px`;
        wrap.style.transform = 'none';
    }

    wrap.innerHTML = `
        <header class="nc-v1-top-pill" id="nc_v1_top_pill">
            <span class="nc-v1-pill-drag" id="nc_v1_pill_drag" title="Drag Top Pill">⋮⋮</span>
            <span class="nc-v1-pill-brand"><i class="fa-solid fa-house"></i> NEXCORE</span>
            <span class="nc-v1-pill-sep">—</span>
            <span class="nc-v1-pill-scene" id="nc_v1_scene_header">Unset Location | Realm: Auto</span>

            <span class="nc-v1-pill-env" id="nc_v1_pill_env"></span>
            <div class="nc-v1-pill-actions">
                <button type="button" class="nc-v1-hud-btn nc-v1-bio-btn" id="nc_v1_btn_bio" title="Toggle BIO Readings HUD (On/Off)">
                    <i class="fa-solid fa-heart-pulse"></i><span>BIO: ON</span>
                </button>
                <button type="button" class="nc-v1-hud-btn" id="nc_v1_btn_stage" title="Toggle Character Stage">
                    <i class="fa-solid fa-user"></i>
                </button>
                <button type="button" class="nc-v1-hud-btn" id="nc_v1_btn_queue" title="Toggle Group Queue">
                    <i class="fa-solid fa-users-line"></i>
                </button>
                <button type="button" class="nc-v1-hud-btn" id="nc_v1_btn_reset_hud" title="Reset Top Bar Position">&#8634;</button>
            </div>
        </header>
    `;
    container.appendChild(wrap);

    const pillEnvEl = wrap.querySelector('#nc_v1_pill_env');
    const sceneEl = wrap.querySelector('#nc_v1_scene_header');
    const dragHandle = wrap.querySelector('#nc_v1_pill_drag');

    const bioBtn = wrap.querySelector('#nc_v1_btn_bio');
    const bioLabelEl = bioBtn.querySelector('span');
    const getBioHudEl = () => document.getElementById('lodge-stage-biometrics-hud');
    const readBioPref = () => {
        try { return localStorage.getItem(BIO_VISIBLE_KEY) !== 'false'; } catch { return true; }
    };
    const saveBioPref = (visible) => {
        try { localStorage.setItem(BIO_VISIBLE_KEY, visible ? 'true' : 'false'); } catch { /* ignore */ }
    };
    const applyBioVisibility = (visible) => {
        const hud = getBioHudEl();
        if (hud) {
            hud.style.display = visible ? 'flex' : 'none';
        }
        bioBtn.classList.toggle('is-bio-on', visible);
        bioBtn.classList.toggle('is-bio-off', !visible);
        if (bioLabelEl) bioLabelEl.textContent = visible ? 'BIO: ON' : 'BIO: OFF';
        bioBtn.title = visible ? 'BIO Readings HUD is ON (click to hide)' : 'BIO Readings HUD is OFF (click to show)';
    };
    const syncBioBtn = () => {
        applyBioVisibility(readBioPref());
    };
    bioBtn.addEventListener('click', () => {
        const nextVisible = !readBioPref();
        saveBioPref(nextVisible);
        applyBioVisibility(nextVisible);
    });

    const stageBtn = wrap.querySelector('#nc_v1_btn_stage');
    const syncStageBtn = () => {
        const el = getRealStageElement();
        if (!el) {
            stageBtn.style.display = 'none';
            return;
        }
        stageBtn.style.display = '';
        stageBtn.classList.toggle('is-active', isRealStageVisible());
    };
    stageBtn.addEventListener('click', () => {
        onToggleStage?.();
        syncStageBtn();
    });
    wrap.querySelector('#nc_v1_btn_queue').addEventListener('click', () => onToggleQueue?.());
    wrap.querySelector('#nc_v1_btn_reset_hud').addEventListener('click', () => {
        state.left = null; state.top = 10;
        wrap.style.left = '50%';
        wrap.style.top = '10px';
        wrap.style.transform = 'translateX(-50%)';
        saveState();
    });

    let dragging = false, sx = 0, sy = 0, il = 0, it = 0;
    dragHandle.addEventListener('pointerdown', (e) => {
        dragging = true;
        dragHandle.setPointerCapture(e.pointerId);
        const r = wrap.getBoundingClientRect();
        wrap.style.transform = 'none';
        wrap.style.left = `${r.left}px`;
        wrap.style.top = `${r.top}px`;
        sx = e.clientX; sy = e.clientY; il = r.left; it = r.top;
    });
    dragHandle.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const nx = Math.max(8, Math.min(window.innerWidth - 260, il + (e.clientX - sx)));
        const ny = Math.max(4, Math.min(window.innerHeight - 60, it + (e.clientY - sy)));
        wrap.style.left = `${nx}px`;
        wrap.style.top = `${ny}px`;
        state.left = nx; state.top = ny;
    });
    dragHandle.addEventListener('pointerup', () => {
        if (!dragging) return;
        dragging = false;
        saveState();
    });

    let pollTimer = null;

    async function refresh() {
        const data = await fetchBiometricsRoster();
        const loc = data.locationName || 'Unset Location';
        const rlm = data.realmName || 'Auto';
        sceneEl.textContent = `${loc} | Realm: ${rlm}`;
        const env = data.raw?.environment || {};
        const envParts = [];
        if (env.temperature_c !== undefined && env.temperature_c !== null) envParts.push(`${env.temperature_c}°C`);
        if (env.time_of_day) envParts.push(env.time_of_day);
        pillEnvEl.textContent = envParts.length ? `· ${envParts.join(' · ')}` : '';

    }

    syncBioBtn();
    setTimeout(syncBioBtn, 1200);
    syncStageBtn();
    refresh();
    pollTimer = setInterval(() => { syncBioBtn(); syncStageBtn(); refresh(); }, 8000);

    return {
        element: wrap,
        refresh,
        destroy() {
            if (pollTimer) clearInterval(pollTimer);
            wrap.remove();
        },
    };
}
