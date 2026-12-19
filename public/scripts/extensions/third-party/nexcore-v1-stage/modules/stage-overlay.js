// NexCore v1 — Transcript Somatic Pills & Real Stage Toggle Adapter
// Never spawns a duplicate character-card PNG overlay; toggles NexCore v2's #lodge-sprite-stage
// (or SillyTavern's #expression-holder) cleanly.

import { fetchBiometricsRoster } from './api-client.js';

export function getRealStageElement() {
    return document.getElementById('lodge-sprite-stage') || document.getElementById('expression-holder') || null;
}

export function isRealStageVisible() {
    const el = getRealStageElement();
    if (!el) return false;
    return el.style.display !== 'none' && getComputedStyle(el).display !== 'none';
}

export function createStageOverlay() {
    async function decorateTranscriptPills() {
        const bio = await fetchBiometricsRoster();
        const bioMap = new Map();
        for (const ch of (bio.characters || [])) {
            const key = String(ch.display_name || ch.name || '').toLowerCase();
            if (key) bioMap.set(key, ch);
        }

        const messages = document.querySelectorAll('#chat .mes[is_user="false"]');
        messages.forEach((mes) => {
            const hasExistingSomatic = mes.querySelector('.nc-v1-msg-somatic-pill, [class*="somatic"]') ||
                Array.from(mes.querySelectorAll('.mes_block button, .mes_block span, .mes_block div')).some(el => /^\s*[♥❤]?\s*Somatic\b/i.test(el.textContent || ''));
            if (hasExistingSomatic) return;

            const chName = (mes.getAttribute('ch_name') || '').trim();
            if (!chName) return;
            const chBio = bioMap.get(chName.toLowerCase());
            const mode = chBio?.mode || chBio?.arousal_label || 'Baseline';

            const block = mes.querySelector('.mes_block');
            if (block) {
                const pill = document.createElement('div');
                pill.className = 'nc-v1-msg-somatic-pill';
                pill.title = `${chName} · ${mode}`;
                pill.innerHTML = `<i class="fa-solid fa-heart"></i> Somatic`;
                block.appendChild(pill);
            }
        });
    }

    decorateTranscriptPills();

    return {
        setCharacter() {},
        decorateTranscriptPills,
        toggleVisible() {
            const el = getRealStageElement();
            if (!el) return false;
            const currentlyVisible = isRealStageVisible();
            if (currentlyVisible) {
                el.dataset.ncV1PrevDisplay = el.style.display || '';
                el.style.display = 'none';
                return false;
            } else {
                el.style.display = el.dataset.ncV1PrevDisplay || '';
                if (getComputedStyle(el).display === 'none') {
                    el.style.display = 'flex';
                }
                return true;
            }
        },
        destroy() {},
    };
}
