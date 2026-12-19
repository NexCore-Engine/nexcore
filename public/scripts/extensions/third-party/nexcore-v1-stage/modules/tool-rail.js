// NexCore v1 — Left Fade-In Tool Rail
// Auto-hiding left icon dock with Pin toggle, ST TopBar reveal pill, and NexCore v2 modal launchers.

const PIN_KEY = 'nc_v1_rail_pinned';
const ST_TOPBAR_KEY = 'nc_v1_show_st_topbar';

const RAIL_ITEMS = [
    { id: 'wardrobe', icon: 'fa-shirt', label: 'Wardrobe', btnSelector: '#lodge_lore_wardrobe_btn' },
    { id: 'spatial_map', icon: 'fa-map-location-dot', label: '2D Spatial Map', btnSelector: '#nc_kb_spatial_map_btn' },
    { id: 'world_ledger', icon: 'fa-book-atlas', label: 'World Ledger', btnSelector: '#lodge_lore_manage_btn' },
    { id: 'chat_ledger', icon: 'fa-box-archive', label: 'Chat Ledger', btnSelector: '#lodge_lore_archive_btn' },
    { id: 'dossier', icon: 'fa-dna', label: 'Character Dossier', btnSelector: '#lodge_lore_dossier_btn' },
    { id: 'sprite_studio', icon: 'fa-masks-theater', label: 'Sprites', btnSelector: '#lodge_lore_sprites_btn' },
    { id: 'scene_loadouts', icon: 'fa-clapperboard', label: 'Scene Loadouts', btnSelector: '#nc_p8_toggle_bar_btn' },
    { id: 'concierge', icon: 'fa-circle-question', label: 'Concierge (Holly)', btnSelector: '#lodge_lore_concierge_btn' },
];

function triggerNexcoreV2Action(item) {
    if (item.id === 'spatial_map') {
        const directBtn = document.querySelector('#nc_kb_spatial_map_btn') || document.querySelector('#nc_roster_spatial_map_btn');
        if (directBtn) {
            directBtn.click();
            return;
        }
        const wlBtn = document.querySelector('#lodge_lore_manage_btn');
        if (wlBtn) {
            wlBtn.click();
            setTimeout(() => {
                const mapBtn = document.querySelector('#nc_kb_spatial_map_btn');
                if (mapBtn) mapBtn.click();
            }, 350);
            return;
        }
    }

    const el = document.querySelector(item.btnSelector);
    if (el) {
        el.click();
    } else if (typeof toastr !== 'undefined') {
        toastr.info(`${item.label} requires NexCore v2 extension to be enabled.`);
    }
}

export function createToolRail(container, { onToggleWorkspace } = {}) {
    let isPinned = false;
    let showStTopBar = false;
    try {
        isPinned = localStorage.getItem(PIN_KEY) === '1';
        showStTopBar = localStorage.getItem(ST_TOPBAR_KEY) === '1';
    } catch { /* ignore */ }

    document.body.classList.toggle('nc-v1-show-st-topbar', showStTopBar);

    const rail = document.createElement('aside');
    rail.id = 'nc_v1_tool_rail';
    rail.className = `nc-v1-tool-rail${isPinned ? ' is-pinned' : ''}`;
    rail.setAttribute('aria-label', 'NexCore Stage Tool Rail');

    const hotspot = document.createElement('div');
    hotspot.className = 'nc-v1-rail-hotspot';
    hotspot.title = 'Hover to reveal tools';

    const list = document.createElement('div');
    list.className = 'nc-v1-rail-list';

    // Top brand + pin header
    const brand = document.createElement('div');
    brand.className = 'nc-v1-rail-brand';
    brand.innerHTML = `
        <span class="nc-v1-rail-logo"><i class="fa-solid fa-house"></i><small>NEXCORE</small></span>
        <button type="button" id="nc_v1_rail_pin" class="nc-v1-rail-pin${isPinned ? ' is-on' : ''}" title="Pin / Autohide Left Rail">
            <i class="fa-solid fa-thumbtack"></i>
        </button>
    `;
    list.appendChild(brand);

    // Rolled-in SillyTavern TopBar pill
    const stBarBtn = document.createElement('button');
    stBarBtn.type = 'button';
    stBarBtn.id = 'nc_v1_rail_st_topbar';
    stBarBtn.className = `nc-v1-rail-st-pill${showStTopBar ? ' is-on' : ''}`;
    stBarBtn.title = 'Expand / Hide SillyTavern TopBar';
    stBarBtn.innerHTML = `<i class="fa-solid fa-bars"></i><span>ST TopBar</span>`;
    stBarBtn.addEventListener('click', () => {
        showStTopBar = !showStTopBar;
        document.body.classList.toggle('nc-v1-show-st-topbar', showStTopBar);
        stBarBtn.classList.toggle('is-on', showStTopBar);
        try { localStorage.setItem(ST_TOPBAR_KEY, showStTopBar ? '1' : '0'); } catch { /* ignore */ }
    });
    list.appendChild(stBarBtn);

    const divTop = document.createElement('div');
    divTop.className = 'nc-v1-rail-divider';
    list.appendChild(divTop);

    for (const item of RAIL_ITEMS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'nc-v1-rail-btn';
        btn.dataset.toolId = item.id;
        btn.innerHTML = `<i class="fa-solid ${item.icon}"></i><span class="nc-v1-rail-label">${item.label}</span>`;
        btn.addEventListener('click', () => triggerNexcoreV2Action(item));
        list.appendChild(btn);
    }

    const divider = document.createElement('div');
    divider.className = 'nc-v1-rail-divider';
    list.appendChild(divider);

    const adminBtn = document.createElement('button');
    adminBtn.type = 'button';
    adminBtn.id = 'nc_v1_rail_admin_btn';
    adminBtn.className = 'nc-v1-rail-btn';
    adminBtn.title = 'Open NexCore Admin Tools';
    adminBtn.innerHTML = `<i class="fa-solid fa-gear"></i><span class="nc-v1-rail-label">Admin</span>`;
    adminBtn.addEventListener('click', () => {
        const extIcon = document.querySelector('#extensions-settings-button .drawer-toggle, #extensions-settings-button');
        const extContent = document.querySelector('#extensions_settings');
        if (extIcon && extContent && extContent.style.display === 'none') {
            extIcon.click();
        }
        const ncDrawer = document.querySelector('#lodge_lore_settings .inline-drawer');
        const ncToggle = ncDrawer?.querySelector('.inline-drawer-toggle');
        const ncContent = ncDrawer?.querySelector('.inline-drawer-content');
        if (ncToggle && ncContent && ncContent.style.display === 'none') {
            ncToggle.click();
        }
        const sections = document.querySelectorAll('#lodge_lore_settings details.lodge-lore-card-section');
        const adminSection = sections.length >= 2 ? sections[1] : null;
        if (adminSection) {
            adminSection.open = true;
            setTimeout(() => adminSection.scrollIntoView({ behavior: 'smooth', block: 'center' }), 80);
        }
    });
    list.appendChild(adminBtn);

    const exitBtn = document.createElement('button');
    exitBtn.type = 'button';
    exitBtn.className = 'nc-v1-rail-btn nc-v1-rail-btn--exit';
    exitBtn.innerHTML = `<i class="fa-solid fa-up-right-from-square"></i><span class="nc-v1-rail-label">Exit Stage Shell</span>`;
    exitBtn.addEventListener('click', () => {
        if (typeof onToggleWorkspace === 'function') onToggleWorkspace(false);
    });
    list.appendChild(exitBtn);

    rail.appendChild(hotspot);
    rail.appendChild(list);
    container.appendChild(rail);

    const pinBtn = brand.querySelector('#nc_v1_rail_pin');
    pinBtn.addEventListener('click', () => {
        isPinned = !isPinned;
        rail.classList.toggle('is-pinned', isPinned);
        pinBtn.classList.toggle('is-on', isPinned);
        try { localStorage.setItem(PIN_KEY, isPinned ? '1' : '0'); } catch { /* ignore */ }
        window.dispatchEvent(new CustomEvent('nc:stage-rail-layout'));
    });
    setTimeout(() => window.dispatchEvent(new CustomEvent('nc:stage-rail-layout')), 50);

    return {
        element: rail,
        destroy() {
            document.body.classList.remove('nc-v1-show-st-topbar');
            rail.remove();
        },
    };
}
