// NexCore v1 — Stage Shell `/` Slash Command Palette
// Opaque #141923 palette with #d4a853 accents, Basic/Advanced toggle, side-by-side inspector,
// inline argument/enum autocomplete, task-keyword search, and capture-phase keyboard navigation.

import { SlashCommandParser } from '/scripts/slash-commands/SlashCommandParser.js';

const MODE_KEY = 'nc_v1_slash_mode';

const BASIC_COMMAND_META = {
    sys: { summary: 'Insert an out-of-character narrator / system message into the chat', keywords: ['narrate', 'narrator', 'ooc', 'system'] },
    comment: { summary: 'Add a hidden or visible author note / narrator comment', keywords: ['narrate', 'note', 'ooc'] },
    sendas: { summary: 'Send a message spoken by a specific character name', keywords: ['speak', 'character', 'roleplay', 'impersonate'] },
    impersonate: { summary: 'Generate a reply written as your user persona', keywords: ['user', 'persona', 'auto', 'reply'] },
    continue: { summary: 'Continue generating from the end of the last message', keywords: ['more', 'resume', 'generate'] },
    checkpoint: { summary: 'Create a named checkpoint to save or branch the story', keywords: ['branch', 'save', 'bookmark', 'snapshot'] },
    branch: { summary: 'Fork the current chat into a new branch from this point', keywords: ['checkpoint', 'fork', 'split', 'save'] },
    costume: { summary: 'Change the active character sprite / outfit folder', keywords: ['outfit', 'clothes', 'wardrobe', 'sprite', 'dress'] },
    sprite: { summary: 'Set or override the current character expression sprite', keywords: ['outfit', 'clothes', 'expression', 'avatar', 'portrait'] },
    bg: { summary: 'Change or set the chat background image', keywords: ['background', 'scene', 'location', 'room'] },
    persona: { summary: 'Switch your active user persona', keywords: ['user', 'identity', 'profile'] },
    newchat: { summary: 'Start a fresh chat with the current character or group', keywords: ['reset', 'clear', 'new', 'fresh'] },
    addmember: { summary: 'Add a character to the current group chat', keywords: ['group', 'cast', 'join', 'invite'] },
    removemember: { summary: 'Remove a character from the current group chat', keywords: ['group', 'cast', 'kick', 'leave'] },
    enable: { summary: 'Unmute / enable a character in the current group chat', keywords: ['group', 'unmute', 'allow'] },
    disable: { summary: 'Mute / disable a character in the current group chat', keywords: ['group', 'mute', 'silence'] },
    hide: { summary: 'Hide specific messages from the AI prompt context', keywords: ['context', 'mute', 'ignore'] },
    unhide: { summary: 'Restore hidden messages back into the AI prompt context', keywords: ['context', 'show', 'restore'] },
    cut: { summary: 'Delete a range of messages from the chat', keywords: ['delete', 'remove', 'trim'] },
    del: { summary: 'Delete the last N messages from the chat', keywords: ['delete', 'remove', 'undo'] },
    echo: { summary: 'Display a local toast or message without sending to AI', keywords: ['print', 'toast', 'test'] },
    help: { summary: 'Show SillyTavern slash command help', keywords: ['docs', 'commands', 'guide'] },
};

const TASK_KEYWORD_SYNONYMS = {
    outfit: ['costume', 'sprite'],
    clothes: ['costume', 'sprite'],
    wardrobe: ['costume', 'sprite'],
    dress: ['costume', 'sprite'],
    branch: ['checkpoint', 'branch'],
    save: ['checkpoint', 'branch'],
    fork: ['branch', 'checkpoint'],
    narrate: ['sys', 'comment', 'sendas'],
    narrator: ['sys', 'comment'],
    ooc: ['sys', 'comment'],
    scene: ['bg'],
    background: ['bg'],
    location: ['bg'],
    group: ['addmember', 'removemember', 'enable', 'disable'],
    mute: ['disable', 'hide'],
    unmute: ['enable', 'unhide'],
    reset: ['newchat', 'clear'],
    delete: ['del', 'cut'],
    undo: ['del'],
};

function stripHtml(raw) {
    if (!raw) return '';
    return String(raw)
        .replace(/<br\s*\/?>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/\s+/g, ' ')
        .trim();
}

function firstSentence(text, maxLen = 140) {
    if (!text) return '';
    const dotIdx = text.search(/[.!?](\s|$)/);
    let s = dotIdx > 0 && dotIdx < maxLen ? text.slice(0, dotIdx + 1) : text;
    if (s.length > maxLen) s = s.slice(0, maxLen - 1).trimEnd() + '…';
    return s;
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function resolveArgEnumItems(arg) {
    let items = Array.isArray(arg?.enumList) ? arg.enumList : [];
    if ((!items || items.length === 0) && typeof arg?.enumProvider === 'function') {
        try {
            const dyn = arg.enumProvider(null, null);
            if (Array.isArray(dyn)) items = dyn;
        } catch { /* ignore provider needing runtime scope */ }
    }
    return items.map(e => {
        if (typeof e === 'object' && e !== null) {
            return {
                value: String(e.value ?? e.label ?? ''),
                desc: e.description ? stripHtml(e.description) : '',
            };
        }
        return { value: String(e), desc: '' };
    }).filter(x => x.value !== '');
}

function collectCommands() {
    const rawMap = SlashCommandParser?.commands || window.SlashCommandParser?.commands || {};
    const seen = new Set();
    const list = [];

    for (const cmd of Object.values(rawMap)) {
        if (!cmd || !cmd.name) continue;
        const primary = String(cmd.name);
        if (seen.has(primary)) continue;
        seen.add(primary);

        const basicMeta = BASIC_COMMAND_META[primary] || BASIC_COMMAND_META[primary.toLowerCase()];
        const cleanHelp = stripHtml(cmd.helpString);
        const namedArgs = Array.isArray(cmd.namedArgumentList) ? cmd.namedArgumentList : [];
        const unnamedArgs = Array.isArray(cmd.unnamedArgumentList) ? cmd.unnamedArgumentList : [];
        const aliases = Array.isArray(cmd.aliases) ? cmd.aliases.filter(Boolean) : [];
        const isBasic = Boolean(basicMeta) || primary.toLowerCase().startsWith('nc-');

        list.push({
            name: primary,
            aliases,
            returns: cmd.returns ? String(cmd.returns) : 'void',
            summary: basicMeta?.summary || firstSentence(cleanHelp) || `Run /${primary}`,
            help: cleanHelp || basicMeta?.summary || '',
            keywords: basicMeta?.keywords || [],
            namedArgs,
            unnamedArgs,
            isBasic,
        });
    }

    list.sort((a, b) => a.name.localeCompare(b.name));
    return list;
}

function findCommandByName(name) {
    const l = String(name || '').toLowerCase();
    if (!l) return null;
    const all = collectCommands();
    return all.find(c => c.name.toLowerCase() === l || c.aliases.some(a => a.toLowerCase() === l)) || null;
}

function getActiveSlashContext(text, cursor) {
    const before = text.slice(0, cursor);
    const lineStart = before.lastIndexOf('\n') + 1;
    const pipeIdx = before.lastIndexOf('|');
    const segStart = Math.max(lineStart, pipeIdx >= lineStart ? pipeIdx + 1 : lineStart);
    const seg = before.slice(segStart);

    // 1. Typing /cmd name (no whitespace after /cmd yet)
    const cmdMatch = seg.match(/^\s*(\/([^\s|]*))$/);
    if (cmdMatch) {
        const slashOffset = seg.indexOf('/');
        return {
            kind: 'command',
            start: segStart + slashOffset,
            end: cursor,
            query: cmdMatch[2] || '',
        };
    }

    // 2. Inside arguments after /cmd <rest>
    const argSegMatch = seg.match(/^\s*\/([^\s|]+)\s+(.*)$/);
    if (!argSegMatch) return null;

    const cmdName = argSegMatch[1];
    const cmd = findCommandByName(cmdName);
    if (!cmd) return null;

    const rest = argSegMatch[2] || '';
    const lastSpaceIdx = rest.search(/\s[^\s]*$/);
    const currentToken = lastSpaceIdx >= 0 ? rest.slice(lastSpaceIdx + 1) : rest;
    const beforeToken = lastSpaceIdx >= 0 ? rest.slice(0, lastSpaceIdx) : '';
    const tokenStart = cursor - currentToken.length;

    // Collect already-used named args from beforeToken
    const usedNamed = new Set();
    const usedMatches = beforeToken.matchAll(/(?:^|\s)([a-zA-Z0-9_-]+)=/g);
    for (const m of usedMatches) {
        usedNamed.add(m[1].toLowerCase());
    }

    // 2a. Enum value completion: argName=valQuery
    const eqMatch = currentToken.match(/^([a-zA-Z0-9_-]+)=([^\s]*)$/);
    if (eqMatch) {
        const argName = eqMatch[1];
        const valQuery = eqMatch[2] || '';
        const argObj = cmd.namedArgs.find(
            a => a.name.toLowerCase() === argName.toLowerCase()
                || (Array.isArray(a.aliasList) && a.aliasList.some(al => al.toLowerCase() === argName.toLowerCase()))
        );
        if (!argObj) return null;
        const enumItems = resolveArgEnumItems(argObj);
        if (enumItems.length === 0) return null;
        return {
            kind: 'enum',
            cmd,
            arg: argObj,
            argName,
            start: cursor - valQuery.length,
            end: cursor,
            query: valQuery,
            enumItems,
        };
    }

    // 2b. Named argument key completion (only if command has unused namedArgs)
    if (cmd.namedArgs.length > 0 && !currentToken.startsWith('"') && !currentToken.startsWith("'")) {
        return {
            kind: 'arg',
            cmd,
            start: tokenStart,
            end: cursor,
            query: currentToken,
            usedNamed,
        };
    }

    return null;
}

function scoreCommand(cmd, q) {
    if (!q) return cmd.isBasic ? 100 : 50;
    const lq = q.toLowerCase();
    const lname = cmd.name.toLowerCase();

    if (lname === lq) return 1000;
    if (lname.startsWith(lq)) return 800 - lname.length;
    if (cmd.aliases.some(a => a.toLowerCase() === lq)) return 750;
    if (cmd.aliases.some(a => a.toLowerCase().startsWith(lq))) return 650;
    if (lname.includes(lq)) return 500;

    for (const [syn, targets] of Object.entries(TASK_KEYWORD_SYNONYMS)) {
        if (syn.includes(lq) || lq.includes(syn)) {
            if (targets.includes(lname)) return 460;
        }
    }

    if (cmd.keywords.some(k => k.toLowerCase().includes(lq))) return 420;
    if (cmd.summary.toLowerCase().includes(lq)) return 300;
    if (cmd.help.toLowerCase().includes(lq)) return 200;
    return 0;
}

export function createSlashPalette(container) {
    let mode = 'basic';
    try {
        const saved = localStorage.getItem(MODE_KEY);
        if (saved === 'advanced' || saved === 'basic') mode = saved;
    } catch { /* ignore */ }

    const palette = document.createElement('div');
    palette.id = 'nc_v1_slash_palette';
    palette.className = 'nc-v1-slash-palette';
    palette.style.display = 'none';
    palette.innerHTML = `
        <div class="nc-v1-slash-header">
            <div class="nc-v1-slash-title">
                <i class="fa-solid fa-terminal"></i>
                <span id="nc_v1_slash_title_text">Slash Commands</span>
                <span class="nc-v1-slash-count" id="nc_v1_slash_count">0</span>
            </div>
            <div class="nc-v1-slash-mode-pills">
                <button type="button" class="nc-v1-slash-mode-btn" data-mode="basic">Basic</button>
                <button type="button" class="nc-v1-slash-mode-btn" data-mode="advanced">Advanced</button>
            </div>
        </div>
        <div class="nc-v1-slash-body">
            <div class="nc-v1-slash-list" id="nc_v1_slash_list"></div>
            <div class="nc-v1-slash-detail" id="nc_v1_slash_detail"></div>
        </div>
        <div class="nc-v1-slash-footer">
            <span>↑↓ or Hover to inspect · Enter / Tab to insert · Esc to close</span>
        </div>
    `;
    container.appendChild(palette);

    const titleTextEl = palette.querySelector('#nc_v1_slash_title_text');
    const countEl = palette.querySelector('#nc_v1_slash_count');
    const listEl = palette.querySelector('#nc_v1_slash_list');
    const detailEl = palette.querySelector('#nc_v1_slash_detail');
    const modePillsEl = palette.querySelector('.nc-v1-slash-mode-pills');
    const modeBtns = Array.from(palette.querySelectorAll('.nc-v1-slash-mode-btn'));

    let isOpen = false;
    let activeCtx = null;
    let filtered = [];
    let selectedIndex = 0;
    let boundTextarea = null;

    const syncModePills = () => {
        modeBtns.forEach(btn => {
            btn.classList.toggle('is-active', btn.dataset.mode === mode);
        });
    };

    const setMode = (nextMode) => {
        const resolved = nextMode === 'toggle'
            ? (mode === 'basic' ? 'advanced' : 'basic')
            : (nextMode === 'advanced' ? 'advanced' : 'basic');
        mode = resolved;
        try { localStorage.setItem(MODE_KEY, mode); } catch { /* ignore */ }
        syncModePills();
        if (isOpen && activeCtx?.kind === 'command') refreshResults();
        return mode;
    };

    const positionPalette = () => {
        const ta = boundTextarea || document.getElementById('send_textarea');
        if (!ta) return;
        const sheld = document.getElementById('sheld');
        const form = ta.closest('#send_form') || ta.parentElement;
        const rect = (form || ta).getBoundingClientRect();
        const sheldW = sheld ? sheld.getBoundingClientRect().width : rect.width;
        const targetW = Math.max(rect.width, sheldW, 760);
        const width = Math.min(targetW, 920, window.innerWidth - 24);
        const centerX = rect.left + rect.width / 2;
        const left = Math.max(12, Math.min(centerX - width / 2, window.innerWidth - width - 12));
        const bottom = Math.max(12, window.innerHeight - rect.top + 8);
        palette.style.width = `${width}px`;
        palette.style.left = `${left}px`;
        palette.style.bottom = `${bottom}px`;
    };

    const formatArgSig = (arg, isNamed) => {
        const types = Array.isArray(arg.typeList) && arg.typeList.length ? arg.typeList.join('|') : 'string';
        const multi = arg.acceptsMultiple ? '...' : '';
        if (isNamed) {
            const inner = `${arg.name}=<${types}>${multi}`;
            return arg.isRequired ? inner : `[${inner}]`;
        }
        const label = arg.description ? arg.description.split(/[.(]/)[0].trim().slice(0, 24) : types;
        const inner = `${label || types}${multi}`;
        return arg.isRequired ? `<${inner}>` : `[${inner}]`;
    };

    const renderCommandDetail = (cmd) => {
        if (!cmd) {
            detailEl.innerHTML = `<div class="nc-v1-slash-empty-detail">No matching slash commands. Try switching to <strong>Advanced</strong>.</div>`;
            return;
        }
        const sigParts = [
            `/${cmd.name}`,
            ...cmd.namedArgs.map(a => formatArgSig(a, true)),
            ...cmd.unnamedArgs.map(a => formatArgSig(a, false)),
        ];
        const aliasHtml = cmd.aliases.length
            ? `<span class="nc-v1-slash-aliases">Aliases: ${cmd.aliases.map(a => `<code>/${escapeHtml(a)}</code>`).join(', ')}</span>`
            : '';
        const retHtml = `<span class="nc-v1-slash-ret">returns <code>${escapeHtml(cmd.returns || 'void')}</code></span>`;

        const renderArgRow = (arg, isNamed) => {
            const types = Array.isArray(arg.typeList) && arg.typeList.length ? arg.typeList.join('|') : 'string';
            const reqTag = arg.isRequired
                ? `<span class="nc-v1-arg-req">required</span>`
                : `<span class="nc-v1-arg-opt">optional</span>`;
            const nameLabel = isNamed
                ? `<code>${escapeHtml(arg.name)}=</code>`
                : `<code>&lt;arg&gt;</code>`;
            const defTag = arg.defaultValue !== null && arg.defaultValue !== undefined && arg.defaultValue !== ''
                ? `<span class="nc-v1-arg-def">default: <code>${escapeHtml(String(arg.defaultValue))}</code></span>`
                : '';
            const enums = resolveArgEnumItems(arg).slice(0, 10).map(x => x.value);
            const hasDynProvider = typeof arg.enumProvider === 'function' && enums.length === 0;
            const enumHtml = enums.length
                ? `<div class="nc-v1-arg-enums">Options: ${enums.map(v => `<code>${escapeHtml(v)}</code>`).join(' ')}</div>`
                : (hasDynProvider ? `<div class="nc-v1-arg-enums">Options: <em>dynamic autocomplete (variables / names)</em></div>` : '');
            const desc = arg.description ? escapeHtml(stripHtml(arg.description)) : '';
            return `
                <div class="nc-v1-arg-item">
                    <div class="nc-v1-arg-head">
                        ${nameLabel}
                        <span class="nc-v1-arg-type">${escapeHtml(types)}</span>
                        ${reqTag}
                        ${defTag}
                    </div>
                    ${desc ? `<div class="nc-v1-arg-desc">${desc}</div>` : ''}
                    ${enumHtml}
                </div>
            `;
        };

        const allArgRows = [
            ...cmd.namedArgs.map(a => renderArgRow(a, true)),
            ...cmd.unnamedArgs.map(a => renderArgRow(a, false)),
        ].join('');

        detailEl.innerHTML = `
            <div class="nc-v1-slash-detail-top">
                <code class="nc-v1-slash-sig">${escapeHtml(sigParts.join(' '))}</code>
                ${retHtml}
                ${aliasHtml}
            </div>
            <div class="nc-v1-slash-detail-desc">${escapeHtml(cmd.help || cmd.summary)}</div>
            ${allArgRows ? `<div class="nc-v1-slash-args-list">${allArgRows}</div>` : ''}
        `;
    };

    const renderDetail = () => {
        const item = filtered[selectedIndex];
        if (!activeCtx) return;
        if (activeCtx.kind === 'command') {
            renderCommandDetail(item);
        } else {
            renderCommandDetail(activeCtx.cmd);
        }
    };

    const renderList = () => {
        countEl.textContent = String(filtered.length);
        if (filtered.length === 0) {
            listEl.innerHTML = `<div class="nc-v1-slash-empty">No matching items.</div>`;
            renderDetail();
            return;
        }

        if (selectedIndex >= filtered.length) selectedIndex = 0;

        if (activeCtx?.kind === 'enum') {
            listEl.innerHTML = filtered.map((opt, idx) => `
                <button type="button" class="nc-v1-slash-row ${idx === selectedIndex ? 'is-selected' : ''}" data-idx="${idx}">
                    <div class="nc-v1-slash-row-main">
                        <span class="nc-v1-slash-cmd">${escapeHtml(opt.value)}</span>
                        ${opt.desc ? `<span class="nc-v1-slash-summary">${escapeHtml(opt.desc)}</span>` : ''}
                    </div>
                </button>
            `).join('');
        } else if (activeCtx?.kind === 'arg') {
            listEl.innerHTML = filtered.map((arg, idx) => {
                const types = Array.isArray(arg.typeList) && arg.typeList.length ? arg.typeList.join('|') : 'string';
                return `
                    <button type="button" class="nc-v1-slash-row ${idx === selectedIndex ? 'is-selected' : ''}" data-idx="${idx}">
                        <div class="nc-v1-slash-row-main">
                            <span class="nc-v1-slash-cmd">${escapeHtml(arg.name)}=</span>
                            ${arg.isRequired ? `<span class="nc-v1-slash-req">required</span>` : `<span class="nc-v1-arg-opt">${escapeHtml(types)}</span>`}
                            <span class="nc-v1-slash-summary">${escapeHtml(stripHtml(arg.description || ''))}</span>
                        </div>
                    </button>
                `;
            }).join('');
        } else {
            listEl.innerHTML = filtered.map((cmd, idx) => {
                const reqNamed = cmd.namedArgs.filter(a => a.isRequired).map(a => `${a.name}=`);
                const reqUnnamed = cmd.unnamedArgs.filter(a => a.isRequired).map(a => `<${a.description || 'arg'}>`);
                const reqBadge = [...reqNamed, ...reqUnnamed].join(' ');
                return `
                    <button type="button" class="nc-v1-slash-row ${idx === selectedIndex ? 'is-selected' : ''}" data-idx="${idx}">
                        <div class="nc-v1-slash-row-main">
                            <span class="nc-v1-slash-cmd">/${escapeHtml(cmd.name)}</span>
                            ${reqBadge ? `<span class="nc-v1-slash-req">${escapeHtml(reqBadge)}</span>` : ''}
                            <span class="nc-v1-slash-summary">${escapeHtml(cmd.summary)}</span>
                        </div>
                    </button>
                `;
            }).join('');
        }

        const activeRow = listEl.querySelector('.nc-v1-slash-row.is-selected');
        if (activeRow) activeRow.scrollIntoView({ block: 'nearest' });
        renderDetail();
    };

    const refreshResults = () => {
        if (!activeCtx) return;

        if (activeCtx.kind === 'enum') {
            titleTextEl.textContent = `Values · ${activeCtx.argName}=`;
            modePillsEl.style.display = 'none';
            const lq = activeCtx.query.toLowerCase();
            filtered = activeCtx.enumItems.filter(it => !lq || it.value.toLowerCase().includes(lq) || it.desc.toLowerCase().includes(lq));
            selectedIndex = 0;
            if (filtered.length === 0) { closePalette(); return; }
            renderList();
            return;
        }

        if (activeCtx.kind === 'arg') {
            titleTextEl.textContent = `Args · /${activeCtx.cmd.name}`;
            modePillsEl.style.display = 'none';
            const lq = activeCtx.query.toLowerCase();
            filtered = activeCtx.cmd.namedArgs.filter(arg => {
                if (activeCtx.usedNamed.has(arg.name.toLowerCase())) return false;
                if (!lq) return true;
                return arg.name.toLowerCase().includes(lq) || stripHtml(arg.description || '').toLowerCase().includes(lq);
            });
            selectedIndex = 0;
            if (filtered.length === 0) { closePalette(); return; }
            renderList();
            return;
        }

        titleTextEl.textContent = 'Slash Commands';
        modePillsEl.style.display = '';
        const all = collectCommands();
        const pool = mode === 'basic' ? all.filter(c => c.isBasic) : all;
        const q = activeCtx.query || '';
        const scored = pool
            .map(cmd => ({ cmd, score: scoreCommand(cmd, q) }))
            .filter(item => item.score > 0);
        scored.sort((a, b) => b.score - a.score || a.cmd.name.localeCompare(b.cmd.name));
        filtered = scored.map(s => s.cmd);
        selectedIndex = 0;
        renderList();
    };

    const openPalette = (ctx) => {
        activeCtx = ctx;
        isOpen = true;
        document.body.classList.add('nc-v1-slash-palette-open');
        palette.style.display = 'flex';
        positionPalette();
        refreshResults();
    };

    const closePalette = () => {
        if (!isOpen) return;
        isOpen = false;
        activeCtx = null;
        document.body.classList.remove('nc-v1-slash-palette-open');
        palette.style.display = 'none';
    };

    const acceptSelected = () => {
        const item = filtered[selectedIndex];
        const ta = boundTextarea || document.getElementById('send_textarea');
        if (!item || !ta || !activeCtx) {
            closePalette();
            return;
        }

        let insert = '';
        if (activeCtx.kind === 'command') {
            insert = `/${item.name} `;
        } else if (activeCtx.kind === 'arg') {
            insert = `${item.name}=`;
        } else if (activeCtx.kind === 'enum') {
            const val = String(item.value);
            insert = /\s/.test(val) ? `"${val}" ` : `${val} `;
        }

        const val = ta.value;
        ta.value = val.slice(0, activeCtx.start) + insert + val.slice(activeCtx.end);
        const nextPos = activeCtx.start + insert.length;
        ta.setSelectionRange(nextPos, nextPos);
        ta.focus();
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        if (activeCtx?.kind !== 'arg') {
            evaluateTextarea();
        }
    };

    const moveSelection = (delta) => {
        const len = filtered.length;
        if (len <= 0) return;
        selectedIndex = (selectedIndex + delta + len) % len;
        renderList();
    };

    modeBtns.forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            setMode(btn.dataset.mode);
            (boundTextarea || document.getElementById('send_textarea'))?.focus();
        });
    });

    const setSelectedIndex = (nextIdx) => {
        if (nextIdx === selectedIndex) return;
        const prevRow = listEl.querySelector(`.nc-v1-slash-row[data-idx="${selectedIndex}"]`);
        if (prevRow) prevRow.classList.remove('is-selected');
        selectedIndex = nextIdx;
        const nextRow = listEl.querySelector(`.nc-v1-slash-row[data-idx="${selectedIndex}"]`);
        if (nextRow) nextRow.classList.add('is-selected');
        renderDetail();
    };

    listEl.addEventListener('mouseover', (e) => {
        const row = e.target.closest('.nc-v1-slash-row');
        if (!row) return;
        const idx = Number(row.dataset.idx);
        if (Number.isFinite(idx)) setSelectedIndex(idx);
    });

    listEl.addEventListener('click', (e) => {
        const row = e.target.closest('.nc-v1-slash-row');
        if (!row) return;
        selectedIndex = Number(row.dataset.idx) || 0;
        acceptSelected();
    });

    const evaluateTextarea = () => {
        const ta = boundTextarea || document.getElementById('send_textarea');
        if (!ta) return;
        const cursor = ta.selectionStart ?? ta.value.length;
        const ctx = getActiveSlashContext(ta.value, cursor);
        if (ctx) {
            openPalette(ctx);
        } else {
            closePalette();
        }
    };

    const onKeyDownCapture = (e) => {
        if (!isOpen) return;
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            e.stopImmediatePropagation();
            moveSelection(1);
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            e.stopImmediatePropagation();
            moveSelection(-1);
        } else if (e.key === 'Enter' || e.key === 'Tab') {
            if (filtered.length > 0) {
                e.preventDefault();
                e.stopImmediatePropagation();
                acceptSelected();
            }
        } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopImmediatePropagation();
            closePalette();
        }
    };

    const onDocClick = (e) => {
        if (!isOpen) return;
        if (palette.contains(e.target) || e.target === boundTextarea) return;
        closePalette();
    };

    const attachTextarea = () => {
        const ta = document.getElementById('send_textarea');
        if (!ta || ta === boundTextarea) return;
        if (boundTextarea) {
            boundTextarea.removeEventListener('keydown', onKeyDownCapture, true);
            boundTextarea.removeEventListener('input', evaluateTextarea);
            boundTextarea.removeEventListener('click', evaluateTextarea);
        }
        boundTextarea = ta;
        boundTextarea.addEventListener('keydown', onKeyDownCapture, true);
        boundTextarea.addEventListener('input', evaluateTextarea);
        boundTextarea.addEventListener('click', evaluateTextarea);
    };

    syncModePills();
    attachTextarea();
    const rebindTimer = setInterval(attachTextarea, 2000);
    document.addEventListener('click', onDocClick);
    window.addEventListener('resize', positionPalette);

    return {
        element: palette,
        setMode,
        close: closePalette,
        destroy() {
            clearInterval(rebindTimer);
            closePalette();
            document.removeEventListener('click', onDocClick);
            window.removeEventListener('resize', positionPalette);
            if (boundTextarea) {
                boundTextarea.removeEventListener('keydown', onKeyDownCapture, true);
                boundTextarea.removeEventListener('input', evaluateTextarea);
                boundTextarea.removeEventListener('click', evaluateTextarea);
                boundTextarea = null;
            }
            palette.remove();
        },
    };
}
