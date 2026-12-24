import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import zlib from 'node:zlib';
import express from 'express';
import dotenv from 'dotenv';
import mysql from 'mysql2/promise';
import { attachDbChatInterceptors, getNexcoreInstanceId, registerAdminTransferRoutes } from './dbChatInterceptors.js';
import { createNexcorePool, detectDbDriver } from './db-adapter.js';
import { ingestLegacyChats } from './ingest-legacy-chats.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });
const IS_DEV_MODE = String(process.env.NEXCORE_DEV_MODE || '').toLowerCase() === 'true';
const NEXCORE_PLUGIN_VERSION = '2.0.0';

let mountNexcoreDebugSuite = null;
try {
    if (fs.existsSync(path.join(__dirname, 'debug.js'))) {
        ({ mountNexcoreDebugSuite } = await import('./debug.js'));
    }
} catch (err) {
    console.warn('[nexcore] debug.js load skipped:', err.message);
}

const MAX_LOG_LINES = 1200;
const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024;
const LOG_BUFFER = [];
let logSeq = 0;
let logStream = null;
let logStreamBytes = 0;

function getRuntimeLogStream() {
    if (logStream) return logStream;
    try {
        const logsDir = path.join(process.cwd(), 'logs');
        fs.mkdirSync(logsDir, { recursive: true });
        const logPath = path.join(logsDir, 'lodge-lore-runtime.log');
        if (fs.existsSync(logPath)) {
            const st = fs.statSync(logPath);
            logStreamBytes = st.size;
            if (st.size > MAX_LOG_FILE_BYTES) {
                fs.renameSync(logPath, `${logPath}.1`);
                logStreamBytes = 0;
            }
        }
        logStream = fs.createWriteStream(logPath, { flags: 'a' });
        logStream.on('error', () => { /* ignore stream errors */ });
    } catch {
        logStream = null;
    }
    return logStream;
}

function appendLogEntry(level, args) {
    const message = util.format(...args).replace(/\x1b\[[0-9;]*m/g, '');
    const entry = {
        id: ++logSeq,
        timestamp: new Date().toISOString(),
        level,
        source: message.includes('[nexcore]') ? 'lodge-lore' : 'sillytavern',
        message,
    };
    LOG_BUFFER.push(entry);
    if (LOG_BUFFER.length > MAX_LOG_LINES) {
        LOG_BUFFER.shift();
    }
    const stream = getRuntimeLogStream();
    if (stream) {
        const line = `[${entry.timestamp}] [${entry.level}] ${entry.message}\n`;
        logStreamBytes += Buffer.byteLength(line, 'utf8');
        stream.write(line);
        if (logStreamBytes > MAX_LOG_FILE_BYTES) {
            try {
                stream.end();
                logStream = null;
                const logPath = path.join(process.cwd(), 'logs', 'lodge-lore-runtime.log');
                if (fs.existsSync(logPath)) fs.renameSync(logPath, `${logPath}.1`);
                logStreamBytes = 0;
            } catch { /* ignore rotation error */ }
        }
    }
}

const LOG_WRAPPED_FN_SYMBOL = Symbol.for('lodge-lore.consoleFnWrapped');
function ensureConsoleLogHook() {
    const levels = [
        ['log', 'INFO'],
        ['info', 'INFO'],
        ['warn', 'WARN'],
        ['error', 'ERROR'],
    ];
    for (const [method, level] of levels) {
        const current = console[method];
        if (typeof current === 'function' && !current[LOG_WRAPPED_FN_SYMBOL]) {
            const orig = current.bind(console);
            const wrapped = (...args) => {
                orig(...args);
                appendLogEntry(level, args);
            };
            wrapped[LOG_WRAPPED_FN_SYMBOL] = true;
            console[method] = wrapped;
        }
    }
}
ensureConsoleLogHook();

let consoleDebugLoggingEnabled = true;
const LEGACY_SOMATIC_PROMPT = "1. [SOMATIC TRACKING: Track {{char}}'s autonomic physical markers inline or as a concise status block: Heart Rate (bpm), Skin Flush/Temp, Respiration Depth, Autonomic State (Rest/Arousal/Tension), and Visceral Physical Reaction to immediate contact.]";
const DEFAULT_SOMATIC_PROMPT = `[SOMATIC TRACKING: Output a brief hidden <somatic>...</somatic> block at the very end of your reply strictly for {{char}} alone (never include other group members) tracking:
- Nervous System Mode: (Baseline / Guarded Tension / Heightened Arousal / Adrenaline Spike)
- Somatic Tell & Posture: (Involuntary muscle tension, breath shift, or vocal tell—especially if masking true feelings)
- Contact & Sensory Reaction: (Immediate visceral response to touch, proximity, or environment)
- Lingering Inertia: (Residual physical state carried over from the previous turn)
Translate these cues subtly into body language and dialogue cadence without ever stating clinical terms, labels, or numbers in narrative prose.]`;
let somaticTrackingEnabled = true;
let somaticTrackingPrompt = DEFAULT_SOMATIC_PROMPT;
let logPromptsToConsoleEnabled = false;

const SPRITE_FRAMING_PRESETS = [
    {
        key: 'seated_lounge',
        label: 'Full-Body Seated (Barstool / Lounge)',
        prompt: 'Seated cleanly on a single dark minimalist studio stool, full head-to-heel seated posture including footwear, 3:4 aspect ratio, hands resting naturally on lap or knee.',
        boundaryLock: 'Keep the exact same seated studio stool posture, full-body leg/footwear framing down to the floor, and camera distance as the neutral anchor.',
        allowProps: 'Only a single dark minimalist studio stool is permitted; NO extra furniture, drinks, glasses, books, or handheld props.',
    },
    {
        key: 'full_standing',
        label: 'Full-Body Standing (Editorial)',
        prompt: 'Standing upright on clean floor, NO chair, NO barstool, NO bench, NO furniture, full head-to-heel standing posture including footwear, 3:4 aspect ratio, balanced confident stance, arms relaxed.',
        boundaryLock: 'Keep the exact same head-to-heel standing posture, footwear framing, and camera distance as the neutral anchor. NO chair, NO barstool, NO furniture.',
        allowProps: 'Standing upright on clean floor, NO chair, NO barstool, NO bench, NO furniture, NO drinks, NO handheld props.',
    },
    {
        key: 'three_quarter',
        label: 'Three-Quarter / Thigh-Up (Classic VN)',
        prompt: 'Framed from mid-thigh to top of head, standing posture, NO chair or furniture, 3:4 aspect ratio, classic visual novel sprite framing, hands relaxed.',
        boundaryLock: 'Keep the exact same thigh-up crop boundary, standing body posture, and camera distance as the neutral anchor. NO chair or furniture.',
        allowProps: 'Standing posture, NO chair, NO barstool, NO bench, NO furniture, NO handheld props.',
    },
    {
        key: 'waist_up',
        label: 'Waist-Up Portrait (Bust & Hands)',
        prompt: 'Framed from waist/hips to top of head, conversational upper-body pose, NO furniture, 3:4 aspect ratio, natural posture, hands relaxed.',
        boundaryLock: 'Maintain the exact same camera distance, scale, and waist-up crop boundary as the neutral anchor—cut off cleanly at the waist/hip line, never zooming out to show thighs or knees. NO furniture.',
        allowProps: 'NO chair, NO barstool, NO bench, NO furniture, NO drinks, NO handheld props.',
    },
    {
        key: 'closeup',
        label: 'Close-Up Head & Shoulders',
        prompt: 'Tight head-and-shoulders portrait framing, focus on facial expression and collar/neckline, 3:4 aspect ratio, crisp facial detail, NO furniture.',
        boundaryLock: 'Keep the exact same tight head-and-shoulders crop boundary and camera distance as the neutral anchor. NO furniture.',
        allowProps: 'NO chair, NO barstool, NO furniture, NO hands or handheld props.',
    },
];

let loreSettingsInitPromise = null;

    let sprint73SchemaPromise = null;
    async function ensureSprint73Schema(db) {
        if (!sprint73SchemaPromise) {
            sprint73SchemaPromise = (async () => {
                await db.query(`
                    CREATE TABLE IF NOT EXISTS realm_environment (
                        realm_id INT UNSIGNED PRIMARY KEY,
                        in_world_datetime DATETIME NOT NULL,
                        time_of_day VARCHAR(32) NOT NULL DEFAULT 'evening',
                        weather_summary VARCHAR(120) NOT NULL DEFAULT 'Clear & Crisp',
                        temperature_c INT NOT NULL DEFAULT 14,
                        ambient_lighting VARCHAR(120) NOT NULL DEFAULT 'Warm indoor lamps',
                        minutes_per_turn INT NOT NULL DEFAULT 5,
                        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
                    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
                `);
                const seeds = [
                    [1, '2026-10-18 19:30:00', 'evening', 'Clear & Crisp', 16, 'Natural ambient light', 5],
                    [2, '2026-10-18 20:15:00', 'evening', 'Overcast Mist', 14, 'Soft evening ambient light', 5],
                    [3, '2026-10-18 18:45:00', 'evening', 'Cool Evening Fog', 12, 'Low dusk light', 5],
                    [4, '2026-10-18 17:30:00', 'evening', 'Mild Dusk', 20, 'Golden-hour ambient light', 5],
                    [5, '2026-10-18 12:00:00', 'afternoon', 'Studio Climate-Controlled', 21, 'Balanced studio key lighting', 5],
                    [6, '2026-10-18 15:00:00', 'afternoon', 'Clear Sky', 18, 'Natural daylight', 5],
                    [7, '2026-10-18 15:00:00', 'afternoon', 'Clear Sky', 18, 'Natural daylight', 5],
                ];
                for (const s of seeds) {
                    await db.query(
                        `INSERT IGNORE INTO realm_environment
                         (realm_id, in_world_datetime, time_of_day, weather_summary, temperature_c, ambient_lighting, minutes_per_turn)
                         VALUES (?, ?, ?, ?, ?, ?, ?)`,
                        s,
                    );
                }

                await db.query(`
                    CREATE TABLE IF NOT EXISTS location_edges (
                        edge_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
                        realm_id INT UNSIGNED NOT NULL,
                        from_location_id INT UNSIGNED NOT NULL,
                        to_location_id INT UNSIGNED NOT NULL,
                        connection_type VARCHAR(48) NOT NULL DEFAULT 'door',
                        is_locked TINYINT(1) NOT NULL DEFAULT 0,
                        line_of_sight TINYINT(1) NOT NULL DEFAULT 0,
                        acoustic_bleed TINYINT(1) NOT NULL DEFAULT 0,
                        bidirectional TINYINT(1) NOT NULL DEFAULT 1,
                        notes VARCHAR(255) NULL,
                        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                        INDEX idx_edge_realm_from (realm_id, from_location_id),
                        INDEX idx_edge_realm_to (realm_id, to_location_id)
                    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
                `);

                for (const tbl of ['chat_messages', 'lore_fragments']) {
                    const [cols] = await db.query(
                        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
                         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'witnessed_by_json'`,
                        [tbl],
                    );
                    if (cols.length === 0) {
                        await db.query(`ALTER TABLE ${tbl} ADD COLUMN witnessed_by_json TEXT NULL`);
                    }
                }
            })().catch(err => {
                sprint73SchemaPromise = null;
                throw err;
            });
        }
        return sprint73SchemaPromise;
    }

    function classifyTimeOfDay(dt) {
        const h = dt.getHours();
        if (h >= 4 && h < 6) return { tod: 'predawn', lighting: 'Low silver predawn twilight' };
        if (h >= 6 && h < 12) return { tod: 'morning', lighting: 'Crisp natural morning daylight' };
        if (h >= 12 && h < 17) return { tod: 'afternoon', lighting: 'Full natural afternoon light' };
        if (h >= 17 && h < 21) return { tod: 'evening', lighting: 'Warm dusk & interior lamplight' };
        return { tod: 'late night', lighting: 'Moonlit shadows & quiet hearthlight' };
    }

    function detectTimeJumpMinutes(text, fallbackMinutes = 5) {
        const s = String(text || '').toLowerCase();
        if (!s) return fallbackMinutes;
        if (/\bthe next morning\b|\bnext morning\b/.test(s)) return 720;
        if (/\bthe next day\b|\bfollowing day\b/.test(s)) return 1440;
        if (/\blater that night\b/.test(s)) return 240;
        const hrMatch = s.match(/\b(\d+|one|two|three|four|five|six|half an)\s+hours?\s+later\b/);
        if (hrMatch) {
            const wordMap = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, 'half an': 0.5 };
            const hrs = wordMap[hrMatch[1]] ?? Number(hrMatch[1]);
            if (Number.isFinite(hrs) && hrs > 0) return Math.round(hrs * 60);
        }
        const minMatch = s.match(/\b(\d+)\s+minutes?\s+later\b/);
        if (minMatch && Number(minMatch[1]) > 0) return Number(minMatch[1]);
        return fallbackMinutes;
    }

    function formatEnvironmentLine(envRow, realmName = 'Default World') {
        if (!envRow) return '';
        const dt = new Date(envRow.in_world_datetime);
        const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        const dayName = Number.isNaN(dt.getTime()) ? '' : days[dt.getDay()];
        const pad = (n) => String(n).padStart(2, '0');
        const timeStr = Number.isNaN(dt.getTime())
            ? String(envRow.in_world_datetime)
            : `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
        return `[Environment — ${realmName}: ${dayName}, ${timeStr} (${envRow.time_of_day}) • ${envRow.weather_summary}, ${envRow.temperature_c}°C • ${envRow.ambient_lighting}]`;
    }

    async function computeTurnWitnesses(db, realmId, activeLocationId, extraNames = []) {
        await ensureSprint73Schema(db);
        const witnessMap = new Map();
        const locId = Number(activeLocationId);
        if (Number.isInteger(locId) && locId > 0) {
            const [hereRows] = await db.query(
                `SELECT e.entity_id, e.display_name
                 FROM entity_relationships rel
                 JOIN entities e ON e.entity_id = rel.subject_entity_id
                 WHERE rel.predicate = 'currently_located_in' AND rel.object_entity_id = ? AND e.entity_type = 'character'`,
                [locId],
            );
            for (const r of hereRows) {
                witnessMap.set(Number(r.entity_id), { entity_id: Number(r.entity_id), display_name: r.display_name, reason: 'same_location' });
            }

            const [edgeRows] = await db.query(
                `SELECT from_location_id, to_location_id, line_of_sight, acoustic_bleed
                 FROM location_edges
                 WHERE is_locked = 0
                   AND (line_of_sight = 1 OR acoustic_bleed = 1)
                   AND (from_location_id = ? OR (bidirectional = 1 AND to_location_id = ?))`,
                [locId, locId],
            );
            const adjLocIds = [...new Set(edgeRows.map(e => Number(e.from_location_id) === locId ? Number(e.to_location_id) : Number(e.from_location_id)).filter(id => id > 0 && id !== locId))];
            if (adjLocIds.length > 0) {
                const [adjChars] = await db.query(
                    `SELECT e.entity_id, e.display_name
                     FROM entity_relationships rel
                     JOIN entities e ON e.entity_id = rel.subject_entity_id
                     WHERE rel.predicate = 'currently_located_in' AND rel.object_entity_id IN (?) AND e.entity_type = 'character'`,
                    [adjLocIds],
                );
                for (const r of adjChars) {
                    if (!witnessMap.has(Number(r.entity_id))) {
                        witnessMap.set(Number(r.entity_id), { entity_id: Number(r.entity_id), display_name: r.display_name, reason: 'adjacent_sight_or_sound' });
                    }
                }
            }
        }

        if (Array.isArray(extraNames) && extraNames.length > 0) {
            const cleanExtras = extraNames.map(n => String(n || '').trim()).filter(Boolean);
            if (cleanExtras.length > 0) {
                const [extraRows] = await db.query(
                    `SELECT entity_id, display_name FROM entities WHERE entity_type = 'character' AND LOWER(display_name) IN (?)`,
                    [cleanExtras.map(n => n.toLowerCase())],
                );
                for (const r of extraRows) {
                    if (!witnessMap.has(Number(r.entity_id))) {
                        witnessMap.set(Number(r.entity_id), { entity_id: Number(r.entity_id), display_name: r.display_name, reason: 'active_participant' });
                    }
                }
            }
        }

        const witnesses = [...witnessMap.values()];
        return {
            entityIds: witnesses.map(w => w.entity_id),
            names: witnesses.map(w => w.display_name),
            witnesses,
        };
    }

    let sprint74SchemaPromise = null;
    async function ensureSprint74Schema(db) {
        if (!sprint74SchemaPromise) {
            sprint74SchemaPromise = (async () => {
                await db.query(`
                    CREATE TABLE IF NOT EXISTS world_objects (
                        object_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
                        realm_id INT UNSIGNED NOT NULL,
                        location_id INT UNSIGNED NOT NULL,
                        name VARCHAR(128) NOT NULL,
                        object_type VARCHAR(48) NOT NULL DEFAULT 'prop',
                        state_json TEXT NULL,
                        description VARCHAR(255) NULL,
                        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                        INDEX idx_obj_realm_loc (realm_id, location_id)
                    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
                `);
                await db.query(`
                    CREATE TABLE IF NOT EXISTS world_triggers (
                        trigger_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
                        realm_id INT UNSIGNED NOT NULL,
                        location_id INT UNSIGNED NULL,
                        trigger_name VARCHAR(128) NOT NULL,
                        condition_type VARCHAR(48) NOT NULL DEFAULT 'on_enter_location',
                        condition_value VARCHAR(255) NULL,
                        action_type VARCHAR(48) NOT NULL DEFAULT 'inject_director_note',
                        action_payload TEXT NULL,
                        one_shot TINYINT(1) NOT NULL DEFAULT 1,
                        has_fired TINYINT(1) NOT NULL DEFAULT 0,
                        is_active TINYINT(1) NOT NULL DEFAULT 1,
                        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                        INDEX idx_trig_realm_active (realm_id, is_active, has_fired)
                    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
                `);
                await db.query(`
                    CREATE TABLE IF NOT EXISTS character_agendas (
                        agenda_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
                        entity_id INT UNSIGNED NOT NULL,
                        realm_id INT UNSIGNED NOT NULL,
                        goal_title VARCHAR(160) NOT NULL,
                        phase VARCHAR(32) NOT NULL DEFAULT 'observing',
                        target_location_id INT UNSIGNED NULL,
                        somatic_escalation_bpm INT NOT NULL DEFAULT 115,
                        stealth_mode TINYINT(1) NOT NULL DEFAULT 0,
                        progress_notes VARCHAR(255) NULL,
                        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                        INDEX idx_agenda_realm_phase (realm_id, phase),
                        INDEX idx_agenda_entity (entity_id)
                    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
                `);
            })().catch(err => {
                sprint74SchemaPromise = null;
                throw err;
            });
        }
        return sprint74SchemaPromise;
    }

    async function callFlashLiteWithBackoff(promptText, maxTokens = 200) {
        const db = getPool();
        const res = await callWorkerLLM(db, 'simulation_tick', promptText, {
            systemPrompt: 'You are a concise RPG simulation state tracker. Return only brief, factual updates.',
            maxOutputTokens: Math.min(250, Math.max(40, Number(maxTokens) || 200)),
            temperature: 0.2,
        });
        return res.ok ? res.text : null;
    }

    const VALID_LOCK_FIELDS = new Set([
        'location',
        'wearing',
        'wearing.outerwear',
        'wearing.top',
        'wearing.bottom',
        'wearing.dress',
        'wearing.footwear',
        'wearing.accessories',
        'wearing.intimates',
        'assigned_to',
        'status',
        'agenda',
    ]);

    function parseLockedFields(raw) {
        if (!raw) return [];
        try {
            const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
            return Array.isArray(arr) ? arr.map(x => String(x)).filter(x => VALID_LOCK_FIELDS.has(x)) : [];
        } catch {
            return [];
        }
    }

    function isFieldLocked(lockedFields, field) {
        if (!Array.isArray(lockedFields) || lockedFields.length === 0) return false;
        if (lockedFields.includes(field)) return true;
        if (field.startsWith('wearing.') && lockedFields.includes('wearing')) return true;
        return false;
    }

    let sprint83SchemaPromise = null;
    const NEXCORE_GUIDE_FRAGMENTS = [
        {
            title: 'NexCore Guide: Multi-Tab & Session Isolation',
            trigger_keys: ['session', 'cookie', 'isolation', 'director', 'tabs', 'realms'],
            content: 'Keep active roleplay and OOC/Director_Booth planning in separate SillyTavern chats or browser tabs/hostnames so session cookies and active realm selections never collide. Never mix OOC or test notes into your primary story realm.',
        },
        {
            title: 'NexCore Guide: Architecture & Multi-Realm Isolation',
            trigger_keys: ['nexcore', 'architecture', 'realm', 'isolation', 'guide', 'is_system'],
            content: 'NexCore isolates story campaigns by realm_id in the database. Story realms have is_system = 0, while NexCore Guide has is_system = 1 so system documentation never leaks into story realm selectors or RP prompts. GET /api/plugins/nexcore/realms excludes is_system = 1 by default unless ?include_system=1 is passed.',
        },
        {
            title: 'NexCore Guide: 3-Tier RAG, Realm Firewall & Auto-Distill',
            trigger_keys: ['rag', 'tier', 'firewall', 'director_booth', 'distill', 'auto-distill'],
            content: 'Prompt assembly uses 3 tiers: Tier 1 (Live Roster, Environment, Room Props, Attire, Witnessed Fog-of-War), Tier 2 (Matched World Ledger (WL) / Lorebook triggers), Tier 3 (Semantic/Archive recall). Director_Booth is firewalled from active RP realms. Auto-Distill extracts post-turn location, attire, status, and memory deltas respecting locked_fields_json.',
        },
        {
            title: 'NexCore Guide: Wardrobe & Boutique 8-Slot System',
            trigger_keys: ['wardrobe', 'boutique', 'outfit', 'outfits', 'create', 'first outfit', 'starter', 'saved outfits', 'add new outfit', 'slots', 'intimates', 'outerwear', 'dress'],
            content: 'To create an outfit in Wardrobe / Boutique:\n- Open Extensions (stacked-blocks icon) -> NexCore -> General Tools -> Wardrobe / Boutique.\n- On the Saved Outfits tab, select your character from the All Characters dropdown.\n- Fastest (Recommended): Click Generate Starter Wardrobes to auto-generate 3 starter outfits for the selected character (or any character missing a wardrobe).\n- Manual: Expand Add New Outfit to create a custom outfit manually.\nThe Boutique Outfit Builder tab also manages 8 garment slots: Outerwear, Dress / Full Set, Top, Bottom, Footwear, Accessory 1, Acc 2, and Intimates (Undergarments). Selecting Dress / Full Set mutually excludes Top and Bottom. Outerwear closure rules (Closed vs Unzipped/Open) deterministically conceal or reveal inner layers in RP prompts.',
        },
        {
            title: 'NexCore Guide: Troubleshooting Wardrobe & Sprite Linking (diagnose_wardrobe)',
            trigger_keys: ['diagnose_wardrobe', 'outfit', 'attire', 'missing', 'sprites', 'troubleshoot'],
            content: 'If a character\'s outfit is not applying or sprites are not swapping: run diagnose_wardrobe for that character. Check for NO_OUTFITS (save an outfit in Boutique), NO_DEFAULT_OUTFIT, ATTIRE_STATE_MISSING (click Equip), REALM_MISMATCH (outfit realm_id vs home_realm_id), or SPRITE_SET_UNLINKED (link wardrobe_id in General Tools -> Sprites).',
        },
        {
            title: 'NexCore Guide: 2D Spatial Map, Hierarchy & Z-Floors',
            trigger_keys: ['spatial', 'map', 'floorplan', 'parent_id', 'z-floor', 'drill-down', 'pop out'],
            content: 'Locations in lore_fragments (fragment_type = location) store (pos_x, pos_y, pos_z), parent_id for nested buildings/wings/rooms, and map_scale (realm, region, building, wing, room). Double-click a container node to drill down, use Floor Z pills for multi-story layouts, or click Pop Out for the resizable/draggable floating map widget with Auto-Follow.',
        },
        {
            title: 'NexCore Guide: Spatial Backdrops & Visual Gallery Picker',
            trigger_keys: ['backdrop', 'gallery', 'spatial', 'map_bg_url', 'scale'],
            content: 'Floor backdrops persist per (realm_id, parent_id, pos_z) in spatial_backdrops. Use Gallery beside Map Backdrop URL or Room Image URL to pick renders from your shared spatial image library. Backdrops auto-fit the viewport and support Opacity + Size (25%-200%) sliders persisted per view.',
        },
        {
            title: 'NexCore Guide: Persistent World Objects, Prop Seeder, Edges & Triggers',
            trigger_keys: ['world_objects', 'props', 'seed-by-category', 'edges', 'triggers'],
            content: 'Room props live in world_objects and track { is_locked, is_open, is_lit }. Use Seed Props in RP Roster (or POST /objects/seed-by-category) to idempotently populate category-grounded furniture/fixtures from lore and spatial renders. Spatial Edges define doors/sight-lines/acoustic bleed; Zone Triggers fire location-based events.',
        },
        {
            title: 'NexCore Guide: Sprites, Core 8 & 28 Emotions',
            trigger_keys: ['sprites', 'emotions', 'core 8', '28', 'anchor', 'neutral', 'default slots', 'load starter'],
            content: 'To generate sprites for a character: open Extensions (stacked-blocks icon) -> NexCore -> General Tools -> Sprites. Select your character from the Character: dropdown and leave Sprite Set: on Default Set. Click "Default Slots" to choose your desired sprites (including the Core 8 Standard option: neutral, joy, amusement, desire, caring, surprise, anger, sadness), then click "Load Starter Emotion Slots" to apply or prune pending extras. Step 1: Click "Generate Anchor Only (Neutral)" to test and confirm the neutral sprite looks right first. Step 2: Once satisfied, click "Resume / Generate Missing" to finish the remaining slots. Use "Import from ST Folder" to pull existing expression PNGs, "+ Add Missing Standard Emotions" to expand from 8 -> 28 later, and the "Framing & Camera Preset" dropdown to tune framing. Changing outfits in Wardrobe / Boutique automatically swaps linked sprite sets.',
        },
        {
            title: 'NexCore Guide: Character Dossier & Somatic Biometrics',
            trigger_keys: ['dossier', 'somatic', 'biometrics', 'character_somatic_history', 'locks'],
            content: 'Character Dossier (with 4 tabs: Somatic Telemetry, Profile & Card Editor, Wardrobe & Location, and Canon Beats) is the single source of truth for per-character bio, realm assignments, wardrobe, 2-layer location (canonical zone + transient sub-spot), per-field locks (locked_fields_json), and live somatic biometrics.',
        },
        {
            title: 'NexCore Guide: Timeline Rewind & Chat Ledger',
            trigger_keys: ['rewind', 'timeline', 'chat ledger', 'archive', 'fulltext', 'chat_archive', 'scrub'],
            content: 'Use Rewind DB in Admin Tools to roll back database state to a specific message index via the native dark Rewind modal. Chat Ledger (in General Tools) groups chat_archive / chat_sessions by session or message, flags Orphaned sessions not on disk, and lets you bulk-delete or Purge / Scrub Chat records cleanly.',
        },
        {
            title: 'NexCore Guide: World Ledger (WL), Entry Types & Trigger Keys',
            trigger_keys: ['world ledger', 'knowledge base', 'entry_type', 'trigger keys', 'dedupe', 'umbrella'],
            content: 'World Ledger (WL) entries use typed classifications (world_lore, location, character_lore, wardrobe, character_memory, directive, canon_beat). Trigger keys activate entries by keyword unless is_constant = 1. Creating a child room node from an umbrella lore block automatically extracts and prefills that room\'s description.',
        },
        {
            title: 'NexCore Guide: General Config, Token Audit & Lorebook Export',
            trigger_keys: ['general config', 'token audit', 'lorebook', 'export', 'llm', 'worker'],
            content: 'General Config centralizes worker LLM providers (Vertex AI, Gemini, OpenAI/Anthropic, SillyTavern Active Profile) for Distill, Attire Sim, and Polish. Token Audit inspects per-section token budgets from the last /query run. Export Lorebook generates a standard SillyTavern World Info JSON.',
        },
        {
            title: 'NexCore Guide: Live Diagnostics ([[DB_QUERY]]) Reference',
            trigger_keys: ['diagnose', 'diagnostic', 'db_query', 'diagnose_spatial', 'diagnose_realm', 'diagnose_system'],
            content: 'Use live DB diagnostics instead of guessing state: [[DB_QUERY: action="diagnose_wardrobe" name="<Char>"]], [[DB_QUERY: action="diagnose_spatial" realm="<Realm>"]], [[DB_QUERY: action="diagnose_realm"]], and [[DB_QUERY: action="diagnose_system"]].',
        },
        {
            title: 'NexCore Guide: Safe Restarts & Troubleshooting Checklist',
            trigger_keys: ['restart', 'pm2', 'cache', 'ctrl+shift+r', 'sync', 'checklist'],
            content: '1) Hard-reload browser (Ctrl+Shift+R) after frontend updates. 2) Run Sync ST Chars if a character is missing from entities. 3) Confirm home_realm_id matches the active realm. 4) Check DB Health & Server Logs in Admin Tools. 5) Use diagnose_system / diagnose_wardrobe / diagnose_spatial for exact live counts.',
        },
        {
            title: 'NexCore Guide: Real Runtime Flow, Prompt Hooks & Model Selection',
            trigger_keys: ['runtime flow', 'generate_interceptor', 'lodgeLoreInterceptor', 'setExtensionPrompt', 'hooks', 'events', 'model selection', 'api connections', 'flowchart', 'event trigger'],
            content: [
                'NexCore runs directly through SillyTavern\'s native extension interceptor and event hooks (there is NO "Flowchart extension" or "Event Trigger" node system):',
                '1) Pre-generation hook: manifest.json registers "generate_interceptor": "lodgeLoreInterceptor", which calls queryLodgeLore(chat) -> POST /api/plugins/nexcore/query.',
                '2) Prompt injection (context.setExtensionPrompt): injects AGENCY_PROMPT_KEY (depth 1: agencyDirective + directorCapability with [[DB_QUERY: ...]]), PROMPT_KEY (tier1Prompt wrapped in <lodge_lore>...</lodge_lore>), RELATED_INFO_PROMPT_KEY (depth 1: tier2RelatedInfo), EPISODIC_PROMPT_KEY (depth 1: tier3EpisodicMemory), DIRECTOR_QUERY_PROMPT_KEY (depth 0: one-shot pendingDirectorQueryResult), and AUTHORS_NOTES_PROMPT_KEY (+ _d<depth> for modular Author\'s Notes).',
                '3) Post-reply hooks (context.eventSource.on): USER_MESSAGE_RENDERED resets directorQueryHopCount = 0 and calls archiveMessageAtIndex + triggerAttireDeltaForMessage; MESSAGE_RECEIVED calls archiveMessageAtIndex, maybeTriggerAutoDistill, handleStageSpriteForMessage, and triggers nc:scene-location-check; CHARACTER_MESSAGE_RENDERED calls archiveMessageAtIndex, handleStageSpriteForMessage, handleDirectorDbQueryTag, runDistillWhenIdle -> maybeTriggerAutoDistill (POST /api/plugins/nexcore/distill), renderSomaticPillForMessage, triggerAttireDeltaForMessage, and POST /api/plugins/nexcore/environment/<realm>/advance (skipped in Director_Booth).',
                '4) Model selection: The main RP chat model is chosen in SillyTavern\'s API Connections panel (plug icon), NOT NexCore General Config (which only configures NexCore\'s own background worker/side endpoints such as Distill, Attire Sim, and Polish).',
            ].join(' '),
        },
    ];

    const NEXCORE_TUTORIAL_LESSONS = [
        {
            topic: 'setup',
            title: 'Tutorial 1: Setup, Realms & Getting Started',
            trigger_keys: ['tutorial', 'setup', 'realms', 'ports', 'sync', 'getting started', 'worlds'],
            content: [
                'STEP 1  -  Check Your AI & World Settings\n- Where to go: Open the Extensions drawer (stacked-blocks icon in the top SillyTavern bar) -> NexCore -> Admin Tools -> click "General Config".\n- What it does: Chooses which AI model handles background tasks (like updating character locations/outfits) and sets your Default World / Realm Name.\n- What "Good" looks like: Your preferred provider is selected and the top NexCore banner shows your world name + a green SQLITE LIVE / CONNECTED badge.\n- Quick Tip: On a fresh install, All Realms (1) contains only Holly\'s NexCore Guide system realm; Default World (0), Director_Booth (OOC) (0), and All Realms (Global) (0) start empty. If you leave the API key blank in General Config, NexCore automatically falls back to your SillyTavern secrets or server .env.',

                'STEP 2  -  Register Your SillyTavern Characters in NexCore\n- Where to go: Extensions drawer (stacked-blocks icon) -> NexCore -> Admin Tools -> click "Sync ST Chars".\n- What it does: Scans your SillyTavern character cards and registers them in NexCore\'s database so they can wear outfits, move between rooms, and hold memories.\n- What "Good" looks like: A toast reports synced characters, and every character appears when you open "RP Roster".\n- Quick Tip: Run "Sync ST Chars" any time you import a brand-new character PNG into SillyTavern.',

                'STEP 3  -  Understand Worlds vs. Realms & Organize Your Story\n- Where to go: General Tools -> click "RP Roster" -> use the top realm tabs or "+ New Realm" / "Rename Realm".\n- Worlds vs. Realms: A World is the top-level container, and Realms are the individual spaces or settings that live inside it. Every World functions as a Realm on its own, though a single Realm isn\'t necessarily a World by itself.\n  * 1-to-1: One World made up of a single Realm (great for a standalone story).\n  * 1-to-Many: One World containing multiple Realms (e.g., separate regions, estates, or arcs sharing the same universe).\n  * Note: A Realm can only belong to one World — you cannot assign a single Realm to multiple Worlds.\n- Quick Outfit Setup: Open Extensions (stacked-blocks icon) -> NexCore -> General Tools -> Wardrobe / Boutique. On the Saved Outfits tab, select your character from the All Characters dropdown, then click "Generate Starter Wardrobes" (Fastest / Recommended — auto-generates 3 starter outfits) or expand "Add New Outfit" (Manual).\n- What "Good" looks like: Each character shows the right Realm/World in the RP Roster table, and you see your story realm name in the top drawer pill.\n- Quick Tip: Keep active roleplay and OOC/planning chats in separate realms or browser tabs so session cookies never collide.',

                'STEP 4  -  Verify Everything Is Healthy\n- Where to go: General Tools -> click "Concierge (Holly)" -> click "Diagnose Realms".\n- What it does: Checks live database counts across every realm and flags any unassigned characters.\n- What "Good" looks like: "unassigned characters=0" (or only intentional global helpers) and your active realms show their expected character and lore counts.\n- Quick Tip: If a character shows under the wrong realm, open their "Character Dossier" -> set "Home Estate / Realm" -> click "Save State".',
            ].join('\n\n'),
        },
        {
            topic: 'architecture',
            title: 'Tutorial 2: How NexCore Thinks (3-Tier Memory, Firewall & Token Budget)',
            trigger_keys: ['tutorial', 'architecture', 'rag', 'firewall', 'distill', 'token'],
            content: [
                'STEP 1  -  Understand the 3 Layers of Context NexCore Sends to the AI\n- Where to go: No click needed  -  this happens automatically every turn, and you can inspect it via Admin Tools -> "Token Audit".\n- What it does: Tier 1 injects live facts (who is in the room, what they are wearing, weather/time, room props). Tier 2 injects matching World Ledger (WL) entries (lore & memories). Tier 3 pulls deeper historical chat recall.\n- What "Good" looks like: Characters naturally remember their current outfit, room, and recent events without you pasting walls of text.\n- Quick Tip: If responses feel slow or hit context limits, open "Token Audit" to see which section is using the most tokens.',

                'STEP 2  -  Keep Out-of-Character (OOC) Planning Separate (Realm Firewall)\n- Where to go: Top of the NexCore drawer -> Active Realm dropdown (use "Director_Booth" for OOC planning, or your story realm for RP).\n- What it does: Blocks OOC notes, system guides, and brainstorming from leaking into your in-character roleplay prompts.\n- What "Good" looks like: Story characters only see their own realm\'s lore, while Holly (Concierge) can search across all realms when you ask her.\n- Quick Tip: Never put canon story facts inside Director_Booth if you want story characters to know them automatically.',

                'STEP 3  -  Let Auto-Distill Track Story Changes Automatically\n- Where to go: Admin Tools -> "General Config" (ensure Auto-Distill is enabled) or click "Distill" in General Tools manually.\n- What it does: After each turn, a lightweight background AI reads what happened and updates character locations, outfits, and new memories.\n- What "Good" looks like: When a character walks into a new room or takes off a jacket, RP Roster and Dossier update on their own.\n- Quick Tip: To stop Auto-Distill from changing a specific field (like a character\'s permanent home or outfit), click the lock icon next to that field in RP Roster or Dossier.',

                'STEP 4  -  Back Up or Move a World with Lorebook Export / Import\n- Where to go: Admin Tools -> "General Config" -> "Database & Portability" tab -> "Export Active Realm to ST Lorebook JSON" or "Import ST Lorebook JSON" (or use Admin Tools -> "Export Lorebook" directly).\n- What it does: Saves or loads an entire realm\'s locations, characters, props, and lore - preserving 2D map (X, Y, Z) positions and parent/child room links.\n- What "Good" looks like: Importing a JSON reports the exact number of imported entries and linked parent rooms.\n- Quick Tip: Non-spatial entries like "Weather" or "Style Guide" are automatically kept off the 2D map on import.',
            ].join('\n\n'),
        },
        {
            topic: 'wardrobe',
            title: 'Tutorial 3: Wardrobe, 8-Slot Boutique & Fixing Outfit Issues',
            trigger_keys: ['tutorial', 'wardrobe', 'boutique', 'outfit', 'outfits', 'create', 'first outfit', 'starter', 'intimates', 'attire'],
            content: [
                'STEP 1  -  Create Your Character\'s First Outfit (Direct Path)\n- Where to go: Open Extensions (stacked-blocks icon) -> NexCore -> General Tools -> Wardrobe / Boutique.\n- On the Saved Outfits tab, select your character from the All Characters dropdown.\n- Fastest (Recommended): Click "Generate Starter Wardrobes" to auto-generate 3 starter outfits for the selected character (or any character missing a wardrobe).\n- Manual: Expand "Add New Outfit" to create a custom outfit manually.\n- What "Good" looks like: Your character\'s outfits appear immediately under "Saved Outfits" with Equip / Set Default controls.\n- Quick Tip: You do NOT need to go through RP Roster or Character Dossier to create outfits — go straight to General Tools -> "Wardrobe / Boutique".',

                'STEP 2  -  Fill Any of the 8 Garment Slots\n- Where to go: Inside "Boutique Outfit Builder", pick items for Outerwear, Dress / Full Set, Top, Bottom, Footwear, Accessory 1, Acc 2, and Intimates.\n- What it does: Tracks each layer separately so the AI knows what is worn underneath a coat or dress. Choosing "Dress / Full Set" automatically clears Top & Bottom so layers don\'t clash.\n- What "Good" looks like: The live preview at the bottom shows your assembled outfit cleanly.\n- Quick Tip: Use the Brand, Colour, Keyword, or Shuffle controls on any slot row to browse the catalog fast.',

                'STEP 3  -  Optional Feel Tags, AI Polish & Save\n- Where to go: Below the slots, optionally pick "Closure / Access" and "Movement / Feel", enter an Outfit Name, then click "Polish with AI" and/or "Save to Wardrobe".\n- What it does: "Polish with AI" turns your slot list into a concise, sensory-rich description; "Save to Wardrobe" stores both the description and individual slots (Outerwear, Dress / Full Set, Top, Bottom, Footwear, Accessory 1, Acc 2, Intimates) in the database.\n- What "Good" looks like: A confirmation toast appears and the outfit shows up under the "Saved Outfits" tab.\n- Quick Tip: Click "Equip Immediately" (or click "Equip" in Saved Outfits) to put the outfit on the character right now.',

                'STEP 4  -  Live Layer States (Closed vs. Unzipped / Concealed)\n- Where to go: Open "Character Dossier" -> "Wardrobe & Location" tab (or click the shirt icon in RP Roster).\n- What it does: Lets you toggle Outerwear closure (Closed / Unzipped / Removed) or garment condition (Disheveled, Damp / Wet). When a coat is Closed, inner layers are marked concealed; unzipping it reveals them automatically.\n- What "Good" looks like: The compiled "[Current Attire]" preview updates immediately when you toggle a slot.\n- Quick Tip: You don\'t have to edit prompts by hand - just toggle the slot state.',

                'STEP 5  -  Troubleshoot Missing Outfits or Sprite Swaps\n- Where to go: General Tools -> "Concierge (Holly)" -> type the character\'s name -> click "Diagnose Wardrobe".\n- What it does: Inspects the database for that character\'s saved outfits, active attire state, realm match, and outfit/emotion-linked sprite sets.\n- What "Good" looks like: Status shows [HEALTHY] with Outfits >= 1 and AttireState set.\n- Quick Tip: If it flags NO_OUTFITS (save one in Boutique), ATTIRE_STATE_MISSING (click Equip), or SPRITE_SET_UNLINKED (link the outfit in General Tools -> "Sprites"), follow that exact fix.',
            ].join('\n\n'),
        },
        {
            topic: 'spatial',
            title: 'Tutorial 4: 2D Architectural Map, Backdrops & Floating Pop-Out',
            trigger_keys: ['tutorial', 'spatial', 'map', 'floorplan', 'backdrop', 'pop out', 'auto-follow'],
            content: [
                'STEP 1  -  Open the 2D Spatial Map\n- Where to go: General Tools -> "RP Roster" -> click the "Locations, Realms & World State" tab -> click "Spatial Map".\n- What it does: Opens the interactive 2D grid showing your realm\'s buildings, regions, rooms, sight-lines, and live character pins.\n- What "Good" looks like: You see your realm selected at the top-left and location cards placed on the grid.\n- Quick Tip: Scroll your mouse wheel to zoom in/out, and drag empty grid space to pan around.',

                'STEP 2  -  Position Rooms, Switch Floors & Drill Into Buildings\n- Where to go: Inside the Spatial Map, drag any node card to move its (X, Y) position, click "Floor Z" pills (Z=0, Z=1, Z=-1) for multi-story floors, or double-click a container node (labeled "+N sub").\n- What it does: Saves exact (X, Y, Z) coordinates to the database immediately and lets you drill down from a world overview into a building\'s interior floorplan.\n- What "Good" looks like: The top badge flashes "Saved (X, Y)", and "Up Level" / breadcrumbs let you step back out anytime.\n- Quick Tip: Click empty grid space to plot a brand-new room right at those exact coordinates.',

                'STEP 3  -  Attach a Map Backdrop or Room Visual\n- Where to go: Top bar of Spatial Map -> click "Gallery" next to "Map Backdrop URL" (or select a node and click "Gallery" in the right-hand Spatial Inspector).\n- What it does: Lets you pick an aerial map, floorplan, or room render from your shared spatial image library, then adjust Opacity and Size (25%-200%) and click "Save Backdrop".\n- What "Good" looks like: The backdrop fits the viewport cleanly behind your room nodes and persists across reloads.\n- Quick Tip: Every floor (realm + parent building + Z level) remembers its own separate backdrop.',

                'STEP 4  -  Pop Out the Floating Map Over Your Chat\n- Where to go: Top-right header of the Spatial Map modal -> click "Pop Out".\n- What it does: Closes the full-screen editor and opens a lightweight, non-blocking map window you can drag by its header and resize from the bottom-right corner.\n- What "Good" looks like: You can chat normally while keeping the map parked beside your character sprite, and its position/size stays saved.\n- Quick Tip: For editing coordinates or changing backdrops, reopen the full Spatial Map from RP Roster.',

                'STEP 5  -  Turn On Auto-Follow for Live Scene Tracking\n- Where to go: Header bar of the popped-out floating map -> check "Auto-Follow".\n- What it does: Watches your active chat and automatically switches the floating map to the realm, building, and floor where your active character currently is, highlighting that room with a pulsing LIVE badge.\n- What "Good" looks like: Moving from the Main Lodge to a Suite in RP automatically flips the mini-map to that suite\'s floor.\n- Quick Tip: If the map doesn\'t move, click "Diagnose Spatial" in Concierge (Holly) to verify the room node exists.',
            ].join('\n\n'),
        },
        {
            topic: 'props',
            title: 'Tutorial 5: Room Props, Category Seeder, Doors & Zone Triggers',
            trigger_keys: ['tutorial', 'props', 'world_objects', 'seed props', 'edges', 'triggers'],
            content: [
                'STEP 1  -  View & Manage Room Props\n- Where to go: General Tools -> "RP Roster" -> "Locations, Realms & World State" tab -> scroll to "Room Props & Persistent Objects".\n- What it does: Lists persistent furniture, fixtures, containers, and props stored in the database for your active realm (e.g., fireplaces, beds, locked cabinets).\n- What "Good" looks like: A count line ("Showing N persistent prop(s) in this realm") and scrollable prop pills appear.\n- Quick Tip: Hover over any prop pill to see its description, or click - -  to remove it.',

                'STEP 2  -  Auto-Seed Props with "Seed Props"\n- Where to go: In "Room Props & Persistent Objects", click "Seed Props" next to "+ Add Prop".\n- What it does: Scans each room\'s name, lore description, and spatial render to preview category-appropriate props (e.g., soaking tubs in spas, beds in suites, docks by lakes) and asks for confirmation before inserting.\n- What "Good" looks like: Only matching rooms receive props, and existing props are never duplicated or overwritten.\n- Quick Tip: You can also add custom one-off props anytime using the Room dropdown, Name, Type, Locked checkbox, and "+ Add Prop".',

                'STEP 3  -  Connect Rooms with Spatial Edges (Doors & Sight-Lines)\n- Where to go: Just above Room Props -> "Spatial Connections & Sight-Lines (Edges)".\n- What it does: Connects two rooms with a door/archway/path, tracking whether it is Locked, has Line-of-Sight (characters can see across), or Acoustic Bleed (sounds carry).\n- What "Good" looks like: Connected rooms show connecting lines (solid blue or dashed red if locked) on the 2D Spatial Map.\n- Quick Tip: Click the toggle checkboxes in Spatial Map to show or hide edge lines.',

                'STEP 4  -  Add Automated Zone Triggers\n- Where to go: Below Room Props -> "Zone Triggers & Tripwires".\n- What it does: Sets room-level events that fire when a character enters or interacts with a specific location.\n- What "Good" looks like: Triggers appear in the list and show "- Fired" once triggered in RP.\n- Quick Tip: Run "Diagnose Spatial" in Concierge (Holly) to see total prop, edge, and room counts at a glance.',
            ].join('\n\n'),
        },
        {
            topic: 'sprites',
            title: 'Tutorial 6: Sprites, Core 8 & Outfit Linking',
            trigger_keys: ['tutorial', 'sprites', 'emotions', 'core 8', 'anchor', 'neutral', 'default slots', 'load starter'],
            content: [
                'STEP 1  -  Open Sprites & Pick Your Character & Default Slots\n- Where to go: Extensions (stacked-blocks icon) -> NexCore -> General Tools -> click "Sprites".\n- What it does: Select your character from the "Character:" dropdown and leave "Sprite Set:" on "Default Set". Click "Default Slots" to choose your desired sprites (including the "Core 8 Standard" option: neutral, joy, amusement, desire, caring, surprise, anger, sadness), then click "Load Starter Emotion Slots" to apply them and prune any pending extras.\n- Reassurance for beginners: You can safely ignore advanced controls (edge cleanup, batch delay, seed) for your first set.\n- What "Good" looks like: Your character is selected and the 8 Core starter slots appear.',

                'STEP 2  -  Test First with "Generate Anchor Only (Neutral)"\n- Where to go: Inside Sprites, click "Generate Anchor Only (Neutral)".\n- What it does: Generates just the single Neutral anchor sprite first so you can confirm likeness and framing look right before spending API calls on the rest.\n- What "Good" looks like: The Neutral tile shows a clean portrait you are satisfied with.',

                'STEP 3  -  Finish the Set with "Resume / Generate Missing"\n- Where to go: Once satisfied with Neutral, click "Resume / Generate Missing".\n- What it does: Generates the remaining active slots in your set.\n- Expanding or Importing Later: Use "Import from ST Folder" to pull existing SillyTavern PNGs, or click "+ Add Missing Standard Emotions" anytime to expand from 8 -> 28 slots and run "Resume / Generate Missing" again.',

                'STEP 4  -  Framing & Outfit Linking\n- Where to go: Use the "Framing & Camera Preset" dropdown (waist_up, portrait, full_body) inside Sprites to tune framing, and link sprite sets to outfits.\n- What "Good" looks like: Changing outfits in Wardrobe / Boutique automatically swaps the matching sprite set cleanly.',
            ].join('\n\n'),
        },
        {
            topic: 'diagnostics',
            title: 'Tutorial 7: Live Database Diagnostics & Asking Holly for Help',
            trigger_keys: ['tutorial', 'diagnostics', 'db_query', 'troubleshoot', 'telemetry', 'concierge'],
            content: [
                'STEP 1  -  Run 1-Click Live Checks in the Concierge Modal\n- Where to go: General Tools -> click "Concierge (Holly)".\n- What it does: Gives you instant buttons  -  "System Telemetry", "Diagnose Wardrobe", "Diagnose Spatial", "Diagnose Realms", and "Search Guide WL"  -  that query the live database directly and print real counts and warning flags.\n- What "Good" looks like: You see live numbers from your actual database (not guesses) in the large readout box below.\n- Quick Tip: Type a character name in the box before clicking "Diagnose Wardrobe" to inspect just that character.',

                'STEP 2  -  Chat Directly with Holly (NexCore Concierge)\n- Where to go: Inside the Concierge modal -> click "Ask NexCore Guide" (or select "Holly (NexCore Concierge)" from your SillyTavern character list).\n- What it does: Opens Holly in chat with live database telemetry, her 15-entry NexCore Guide in World Ledger, all 8 walkthroughs, and cross-realm search access.\n- What "Good" looks like: You can ask plain questions like "Walk me through wardrobe", "Diagnose Holly\'s wardrobe", or "Tell me about a character\'s history" and get grounded answers.\n- Quick Tip: You can also ask Holly to inspect a specific entry by ID, like "Grab fragment ID #123".',

                'STEP 3  -  Always Do a Quick Hard Reload After Updates\n- Where to go: In your browser, press Ctrl + Shift + R (Windows/Linux) or Cmd + Shift + R (Mac).\n- What it does: Clears cached frontend JavaScript/CSS so new buttons, modals, and fixes appear immediately.\n- What "Good" looks like: New UI controls (like Pop Out, Seed Props, or Guided Walkthrough) appear cleanly without layout glitches.\n- Quick Tip: If a button ever seems unresponsive right after an update, Ctrl + Shift + R is the #1 fastest fix.',

                'STEP 4  -  Use Safe Admin Tools When Needed\n- Where to go: Extensions drawer (stacked-blocks icon) -> NexCore -> Admin Tools ("DB Health", "Server Logs", "Token Audit", "View Last 10 LLM Calls", "Rewind DB").\n- What it does: Lets you check database connectivity, inspect recent server logs, audit prompt token usage or recent LLM payloads, or safely rewind database state if you delete/undo chat messages.\n- What "Good" looks like: "DB Health" reports CONNECTED and "Rewind DB" opens a clean dark modal letting you pick the exact message index.',
            ].join('\n\n'),
        },
        {
            topic: 'scene_hygiene',
            title: 'Tutorial 8: Scene Control, Relationships & World Ledger Hygiene',
            trigger_keys: ['tutorial', 'scene control', 'loadout', 'undo', 'nudge beat', 'reset beat', 'relationships', 'knowledge', 'pacing', 'hygiene', 'world ledger', 'chat ledger', 'orphaned', 'growth'],
            content: [
                'STEP 1  -  Scene Control Bar (Loadouts, Undo & Beat Pacing)\n- Where to go: Extensions (stacked-blocks icon) -> NexCore -> General Tools -> click "Scene Control Bar" to show/hide the floating widget (you can drag it anywhere on screen by its title bar).\n- What it does: Gives you one-click scene switching, instant last-turn rollback, and live story-pacing controls right beside your chat.\n- Controls inside Scene Control:\n  1. Scene Loadout dropdown + "Save Current" + "Apply":\n     - "Save Current" snapshots your current scene setup as a reusable loadout (e.g., room/backdrop, outfits, or stage state).\n     - Pick a saved loadout from "-- Scene Loadout --" and click "Apply" to jump straight back to that setup.\n  2. "Undo Last Turn State": Reverts the NexCore state changes from the most recent turn without having to dig into DB Rewind.\n  3. "Beat: Turn X" + "Nudge Beat" + "Reset Beat": Tracks how many turns have passed on the current pacing beat. Click "Nudge Beat" to manually trigger a pacing shift right away, or "Reset Beat" to zero the counter back to Turn 0.\n- What "Good" looks like: You can swap scenes with a loadout, undo a misfired turn cleanly, and nudge pacing whenever a scene starts stalling.',

                'STEP 2  -  Track Relationships, Fog-of-War Knowledge & Scene Pacing\n- Where to go: General Tools -> "RP Roster" -> click the "Relationships & Knowledge" tab (and open Admin Tools -> "General Config" -> "Automation & Defaults" for "Scene-Pacing Beat Nudges").\n- What it does: Lets you set Per-Pair Relationship Gauges (Trust -100..100, Tension 0..100), inspect or edit Fog-of-War Knowledge Cues ("who knows what"), and optionally enable Scene-Pacing Beat Nudges (Turn Threshold + Pacing Style: Balanced, Escalate, or Breather).\n- What "Good" looks like: Characters react accurately to relationship tension and only reference secrets they actually witnessed.',

                'STEP 3  -  Organize & Clean Entries in World Ledger (WL)\n- Where to go: General Tools -> click "World Ledger".\n- What it does: Uses the Lore & Memory Index (LMI) quick-filter pills ("All Index", "Lore", "Memories", "Directives", "Orphaned"), "Compare / Dedupe", bulk Move/Delete actions, and "DB Hygiene Audit" to spot duplicate entities, unassigned/dangling entries, or cross-realm tag bleed.\n- What "Good" looks like: Duplicate pairs can be merged or hidden, and orphaned or cross-realm entries can be inspected, reassigned, archived, or purged cleanly.',

                'STEP 4  -  Use Chat Ledger, Growth, Scene Prompt & Character Dossier\n- Where to go: General Tools ("Chat Ledger", "Growth", "Scene Prompt", "Character Dossier") and Admin Tools ("View Last 10 LLM Calls", "Toolkit").\n- What it does: "Chat Ledger" manages archived chat sessions and messages ("By Chat Session", "By Message", "Orphaned" disk check, and "Purge / Scrub Chat"), "Growth" tracks character progression, "Scene Prompt" builds custom scene injections, and "Character Dossier" organizes each character across 4 tabs ("Somatic Telemetry", "Profile & Card Editor", "Wardrobe & Location", and "Canon Beats").\n- What "Good" looks like: Every stage tool stays tucked neatly in the drawer until you need it.',
            ].join('\n\n'),
        },
    ];

    async function ensureHollyConciergeEntity(db, guideRealmId) {
        try {
            const [[existingEnt]] = await db.query(
                `SELECT entity_id FROM entities WHERE character_key = 'holly_nexcore_concierge' OR display_name = 'Holly (NexCore Concierge)' LIMIT 1`,
            );
            if (existingEnt?.entity_id) {
                try {
                    await db.query(
                        `UPDATE entities SET summary = CONCAT(COALESCE(summary, ''), ?) WHERE entity_id = ? AND (summary IS NULL OR summary NOT LIKE '%AI Concierge (Holly) Disclaimer:%')`,
                        ['\n\nAI Concierge (Holly) Disclaimer: Holly is an in-app assistant persona powered by the external or local LLM you configure. Her responses—including troubleshooting steps, SQL queries, and diagnostic interpretations—are AI-generated and may be inaccurate or incomplete. Always verify suggested changes and maintain backups before running destructive database or file operations (such as DELETE, DROP, or Rewind DB). Holly is strictly a NexCore helper persona and does not provide professional IT, legal, medical, or financial advice. NexCore and its authors are not liable for actions taken based on AI-generated outputs.', Number(existingEnt.entity_id)],
                    );
                } catch { /* ignore */ }
                return Number(existingEnt.entity_id);
            }
            const [ins] = await db.query(
                `INSERT INTO entities (entity_type, character_key, display_name, slug, home_realm_id, summary)
                 VALUES ('character', 'holly_nexcore_concierge', 'Holly (NexCore Concierge)', 'holly-nexcore-concierge', ?, ?)`,
                [guideRealmId || null, 'Engine-backed NexCore v2.0 AI Concierge, Tutorial Guide & Live Diagnostic Troubleshooter.\n\nAI Concierge (Holly) Disclaimer: Holly is an in-app assistant persona powered by the external or local LLM you configure. Her responses—including troubleshooting steps, SQL queries, and diagnostic interpretations—are AI-generated and may be inaccurate or incomplete. Always verify suggested changes and maintain backups before running destructive database or file operations (such as DELETE, DROP, or Rewind DB). Holly is strictly a NexCore helper persona and does not provide professional IT, legal, medical, or financial advice. NexCore and its authors are not liable for actions taken based on AI-generated outputs.'],
            );
            return Number(ins.insertId);
        } catch (err) {
            console.warn('[nexcore] ensureHollyConciergeEntity note:', err.message);
            return null;
        }
    }

    async function ensureNexCoreGuideRealm(db) {
        try {
            const [[existing]] = await db.query(
                `SELECT realm_id FROM realms WHERE realm_slug = 'nexcore_guide' LIMIT 1`,
            );
            let guideRealmId = existing ? Number(existing.realm_id) : null;
            if (!guideRealmId) {
                const [ins] = await db.query(
                    `INSERT INTO realms (realm_slug, realm_name, description, is_active, is_system)
                     VALUES ('nexcore_guide', 'NexCore Guide', 'Isolated system documentation & diagnostic knowledge realm for NexCore Concierge.', 1, 1)`,
                );
                guideRealmId = Number(ins.insertId);
            } else {
                await db.query(`UPDATE realms SET is_system = 1, is_active = 1 WHERE realm_id = ?`, [guideRealmId]);
            }

            const hollyEntityId = await ensureHollyConciergeEntity(db, guideRealmId);
            const allGuideItems = [
                ...NEXCORE_GUIDE_FRAGMENTS.map(g => ({ ...g, fragType: 'directive', priority: 90 })),
                ...NEXCORE_TUTORIAL_LESSONS.map(t => ({
                    title: t.title,
                    trigger_keys: [...t.trigger_keys, `topic:${t.topic}`],
                    content: t.content,
                    fragType: 'directive',
                    priority: 95,
                })),
            ];

            for (const gf of allGuideItems) {
                let fragId = null;
                const [[dup]] = await db.query(
                    `SELECT fragment_id, content_hash FROM lore_fragments WHERE realm_id = ? AND title = ? LIMIT 1`,
                    [guideRealmId, gf.title],
                );
                const hash = crypto.createHash('sha256').update(`${guideRealmId}::${gf.title}::${gf.content}`).digest('hex');
                if (!dup) {
                    const [ins] = await db.query(
                        `INSERT INTO lore_fragments (realm_id, title, content, content_hash, fragment_type, trigger_keys, priority, is_active, is_constant, is_archived_arc)
                         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, 0)`,
                        [guideRealmId, gf.title, gf.content, hash, gf.fragType, JSON.stringify(gf.trigger_keys), gf.priority],
                    );
                    fragId = Number(ins.insertId);
                } else {
                    fragId = Number(dup.fragment_id);
                    if (String(dup.content_hash || '') !== hash) {
                        await db.query(
                            `UPDATE lore_fragments SET content = ?, content_hash = ?, trigger_keys = ?, priority = ?, is_active = 1 WHERE fragment_id = ?`,
                            [gf.content, hash, JSON.stringify(gf.trigger_keys), gf.priority, fragId],
                        );
                    }
                }
                if (hollyEntityId && fragId) {
                    await db.query(
                        `INSERT IGNORE INTO fragment_entity_map (fragment_id, entity_id, relation_role) VALUES (?, ?, 'guide_owner')`,
                        [fragId, hollyEntityId],
                    );
                }
            }
            const validTitles = allGuideItems.map(g => g.title);
            if (validTitles.length > 0) {
                const ph = validTitles.map(() => '?').join(', ');
                await db.query(
                    `UPDATE lore_fragments SET is_active = 0 WHERE realm_id = ? AND (title LIKE 'Tutorial %' OR title LIKE 'NexCore Guide:%') AND title NOT IN (${ph})`,
                    [guideRealmId, ...validTitles],
                );
            }
            return guideRealmId;
        } catch (err) {
            console.warn('[nexcore] ensureNexCoreGuideRealm note:', err.message);
            return null;
        }
    }

    let phase8SchemaReady = false;
    async function ensurePhase8Schema(db) {
        if (phase8SchemaReady) return;
        await db.query(`
            CREATE TABLE IF NOT EXISTS scene_loadouts (
                loadout_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
                realm_id INT UNSIGNED NOT NULL,
                name VARCHAR(120) NOT NULL,
                location_entity_id BIGINT UNSIGNED NULL,
                location_name VARCHAR(191) NULL,
                environment_json LONGTEXT NULL,
                cast_attire_json LONGTEXT NULL,
                created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                KEY idx_sl_realm (realm_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
        await db.query(`
            CREATE TABLE IF NOT EXISTS turn_mutation_snapshots (
                snapshot_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
                realm_id INT UNSIGNED NOT NULL,
                chat_id VARCHAR(191) NULL,
                summary VARCHAR(255) NOT NULL DEFAULT 'Turn state snapshot',
                snapshot_json LONGTEXT NOT NULL,
                reverted TINYINT(1) NOT NULL DEFAULT 0,
                created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                KEY idx_tms_realm_rev (realm_id, reverted, snapshot_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
        phase8SchemaReady = true;
    }

    let phase9SchemaReady = false;
    const pacingStateByRealm = new Map();

    function getPacingState(realmId) {
        const rid = Number(realmId) || 1;
        if (!pacingStateByRealm.has(rid)) {
            pacingStateByRealm.set(rid, { turnsInBeat: 0, lastLocation: null, manualNudge: false, lastNudgeAt: null });
        }
        return pacingStateByRealm.get(rid);
    }

    function buildPacingCueText(style = 'balanced', turns = 0, locName = '') {
        const locPart = locName ? ` in ${locName}` : '';
        if (style === 'escalate') {
            return `[SCENE PACING CUE]\nThis beat${locPart} has run ${turns} turns. Introduce a subtle escalation, revealed tension, or proactive character move to keep momentum crisp.`;
        }
        if (style === 'breather') {
            return `[SCENE PACING CUE]\nThis beat${locPart} has run ${turns} turns. Offer a brief atmospheric detail, quiet emotional check-in, or natural transition to a calmer beat.`;
        }
        return `[SCENE PACING CUE]\nThis beat${locPart} has run ${turns} turns. Consider a natural micro-shift—an environmental detail, a character initiative, or a gentle transition.`;
    }

    async function ensurePhase9Schema(db) {
        if (phase9SchemaReady) return;
        await db.query(`
            CREATE TABLE IF NOT EXISTS character_relationship_gauges (
                gauge_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
                realm_id INT UNSIGNED NOT NULL DEFAULT 1,
                entity_a_id INT UNSIGNED NOT NULL,
                entity_b_id INT UNSIGNED NOT NULL,
                trust SMALLINT NOT NULL DEFAULT 0,
                tension TINYINT UNSIGNED NOT NULL DEFAULT 0,
                affinity SMALLINT NOT NULL DEFAULT 0,
                dynamic_label VARCHAR(160) NULL,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                UNIQUE KEY uk_rel_gauge_pair (realm_id, entity_a_id, entity_b_id),
                KEY idx_rel_gauge_realm (realm_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
        const addColIfMissing = async (colName, colDef) => {
            const [cols] = await db.query(
                `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lore_fragments' AND COLUMN_NAME = ?`,
                [colName],
            );
            if (!Array.isArray(cols) || cols.length === 0) {
                await db.query(`ALTER TABLE lore_fragments ADD COLUMN ${colName} ${colDef}`);
            }
        };
        await addColIfMissing('known_by_json', 'TEXT NULL');
        await addColIfMissing('visibility_scope', "ENUM('public','witnessed','secret') NOT NULL DEFAULT 'public'");
        phase9SchemaReady = true;
    }

    async function captureTurnMutationSnapshot(db, { realmId = 1, chatId = null, summary = 'Turn state snapshot', entityIds = null, newFragmentIds = [] } = {}) {
        await ensurePhase8Schema(db);
        await ensureSprint73Schema(db);
        const rid = Number(realmId) || 1;
        const [envRows] = await db.query('SELECT * FROM realm_environment WHERE realm_id = ? LIMIT 1', [rid]);
        let targetIds = Array.isArray(entityIds) ? entityIds.map(Number).filter(n => n > 0) : [];
        if (!targetIds.length) {
            const [eRows] = await db.query(
                `SELECT entity_id FROM entities WHERE entity_type = 'character' AND (home_realm_id = ? OR EXISTS (SELECT 1 FROM entity_realms er WHERE er.entity_id = entities.entity_id AND er.realm_id = ?))`,
                [rid, rid],
            );
            targetIds = eRows.map(r => Number(r.entity_id));
        }
        let relRows = [];
        let attireRows = [];
        if (targetIds.length) {
            const ph = targetIds.map(() => '?').join(',');
            const [rRows] = await db.query(
                `SELECT subject_entity_id, predicate, object_entity_id, notes FROM entity_relationships
                 WHERE subject_entity_id IN (${ph}) AND predicate IN ('currently_located_in', 'currently_wearing', 'status')`,
                targetIds,
            );
            relRows = rRows;
            try {
                const [aRows] = await db.query(
                    `SELECT entity_id, outfit_id, slots_json FROM character_attire_state WHERE entity_id IN (${ph})`,
                    targetIds,
                );
                attireRows = aRows;
            } catch { /* optional table */ }
        }
        const snap = {
            environment: envRows[0] || null,
            entityIds: targetIds,
            relationships: relRows,
            attireState: attireRows,
            newFragmentIds: Array.isArray(newFragmentIds) ? newFragmentIds.map(Number).filter(Boolean) : [],
        };
        const [ins] = await db.query(
            `INSERT INTO turn_mutation_snapshots (realm_id, chat_id, summary, snapshot_json) VALUES (?, ?, ?, ?)`,
            [rid, chatId ? String(chatId).slice(0, 191) : null, String(summary || 'Turn state snapshot').slice(0, 255), JSON.stringify(snap)],
        );
        // Keep bounded ring of 30 snapshots per realm
        await db.query(
            `DELETE FROM turn_mutation_snapshots WHERE realm_id = ? AND snapshot_id NOT IN (
                SELECT snapshot_id FROM (SELECT snapshot_id FROM turn_mutation_snapshots WHERE realm_id = ? ORDER BY snapshot_id DESC LIMIT 30) t
            )`,
            [rid, rid],
        );
        return Number(ins.insertId);
    }

    async function ensureSprint83Schema(db) {
        await ensurePhase8Schema(db);
        await ensurePhase9Schema(db);
        try {
            const [idxRows] = await db.query("SHOW INDEX FROM lore_fragments WHERE Key_name = 'uk_fragments_hash'");
            if (Array.isArray(idxRows) && idxRows.length > 0) {
                await db.query('ALTER TABLE lore_fragments DROP INDEX uk_fragments_hash, ADD KEY idx_fragments_hash (content_hash)');
            }
        } catch { /* ignore */ }
        if (!sprint83SchemaPromise) {
            sprint83SchemaPromise = (async () => {
                const [cols] = await db.query(
                    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
                     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'entities' AND COLUMN_NAME = 'locked_fields_json'`,
                );
                if (cols.length === 0) {
                    await db.query(`ALTER TABLE entities ADD COLUMN locked_fields_json TEXT NULL`);
                }
                const [lfCols] = await db.query(
                    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
                     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lore_fragments'`,
                );
                const lfColSet = new Set(lfCols.map(c => c.COLUMN_NAME));
                const alterParts = [];
                if (!lfColSet.has('parent_id')) alterParts.push('ADD COLUMN parent_id BIGINT(20) UNSIGNED NULL DEFAULT NULL');
                if (!lfColSet.has('pos_x')) alterParts.push('ADD COLUMN pos_x DOUBLE NOT NULL DEFAULT 0');
                if (!lfColSet.has('pos_y')) alterParts.push('ADD COLUMN pos_y DOUBLE NOT NULL DEFAULT 0');
                if (!lfColSet.has('pos_z')) alterParts.push('ADD COLUMN pos_z DOUBLE NOT NULL DEFAULT 0');
                if (!lfColSet.has('map_scale')) alterParts.push("ADD COLUMN map_scale ENUM('realm','region','building','wing','room') NOT NULL DEFAULT 'region'");
                if (!lfColSet.has('unit_meters')) alterParts.push('ADD COLUMN unit_meters DOUBLE NOT NULL DEFAULT 1.0');
                if (!lfColSet.has('show_on_map')) alterParts.push('ADD COLUMN show_on_map TINYINT(1) NOT NULL DEFAULT 1');
                if (!lfColSet.has('map_bg_url')) alterParts.push('ADD COLUMN map_bg_url VARCHAR(512) NULL DEFAULT NULL');
                if (alterParts.length > 0) {
                    await db.query(`ALTER TABLE lore_fragments ${alterParts.join(', ')}`);
                }
                const ftCol = lfCols.find(c => c.COLUMN_NAME === 'fragment_type');
                // Ensure fragment_type supports location, character_lore, wardrobe
                const [ftMeta] = await db.query(
                    `SELECT DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS
                     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lore_fragments' AND COLUMN_NAME = 'fragment_type' LIMIT 1`,
                );
                if (ftMeta[0] && String(ftMeta[0].DATA_TYPE || '').toLowerCase() === 'enum') {
                    await db.query(`ALTER TABLE lore_fragments MODIFY COLUMN fragment_type VARCHAR(64) NOT NULL DEFAULT 'world_lore'`);
                }
                const [idxRows] = await db.query(`SHOW INDEX FROM lore_fragments WHERE Key_name = 'idx_lore_parent_id'`);
                if (!Array.isArray(idxRows) || idxRows.length === 0) {
                    await db.query(`ALTER TABLE lore_fragments ADD KEY idx_lore_parent_id (parent_id)`);
                }
                await db.query(`
                    CREATE TABLE IF NOT EXISTS spatial_backdrops (
                        id INT AUTO_INCREMENT PRIMARY KEY,
                        realm_id INT NOT NULL,
                        parent_id INT NOT NULL DEFAULT 0,
                        pos_z INT NOT NULL DEFAULT 0,
                        map_bg_url VARCHAR(512) NOT NULL,
                        opacity DECIMAL(3,2) NOT NULL DEFAULT 0.45,
                        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                        UNIQUE KEY uq_realm_parent_z (realm_id, parent_id, pos_z)
                    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
                `);
                const [fkRows] = await db.query(
                    `SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
                     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lore_fragments' AND CONSTRAINT_NAME = 'fk_lore_parent'`,
                );
                if (!Array.isArray(fkRows) || fkRows.length === 0) {
                    try {
                        await db.query(`ALTER TABLE lore_fragments ADD CONSTRAINT fk_lore_parent FOREIGN KEY (parent_id) REFERENCES lore_fragments(fragment_id) ON DELETE SET NULL`);
                    } catch (fkErr) {
                        console.warn('[nexcore] fk_lore_parent migration note:', fkErr.message);
                    }
                }
                const [rSysCols] = await db.query(
                    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
                     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'realms' AND COLUMN_NAME = 'is_system'`,
                );
                if (rSysCols.length === 0) {
                    await db.query(`ALTER TABLE realms ADD COLUMN is_system TINYINT(1) NOT NULL DEFAULT 0`);
                }
                await ensureNexCoreGuideRealm(db);
            })().catch(err => {
                sprint83SchemaPromise = null;
                throw err;
            });
        }
        return sprint83SchemaPromise;
    }

async function ensureLoreSettingsTable(db) {
    if (loreSettingsInitPromise) return loreSettingsInitPromise;
    loreSettingsInitPromise = (async () => {
    await db.query(`
        CREATE TABLE IF NOT EXISTS lore_settings (
            setting_key VARCHAR(100) PRIMARY KEY,
            setting_value TEXT NOT NULL,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS lodge_authors_notes (
            note_id INT AUTO_INCREMENT PRIMARY KEY,
            title VARCHAR(120) NOT NULL,
            content TEXT NOT NULL,
            realm_id INT NOT NULL DEFAULT 6,
            injection_depth INT NOT NULL DEFAULT 1,
            sort_order INT NOT NULL DEFAULT 10,
            is_enabled TINYINT(1) NOT NULL DEFAULT 1,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_lan_realm_enabled (realm_id, is_enabled, sort_order)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await db.query(
        `INSERT IGNORE INTO lore_settings (setting_key, setting_value) VALUES ('somatic_tracking_enabled', 'true'), ('somatic_tracking_prompt', ?), ('log_prompts_to_console', 'false')`,
        [DEFAULT_SOMATIC_PROMPT],
    );
    await db.query(
        `UPDATE lore_settings SET setting_value = ?
         WHERE setting_key = 'somatic_tracking_prompt'
           AND (setting_value = ? OR setting_value LIKE '%autonomic physical markers inline or as a concise status block%')`,
        [DEFAULT_SOMATIC_PROMPT, LEGACY_SOMATIC_PROMPT],
    );
    await db.query(`ALTER TABLE wardrobe_outfits ADD COLUMN IF NOT EXISTS character_key VARCHAR(191) NULL AFTER entity_id`);
    await db.query(`ALTER TABLE wardrobe_outfits ADD COLUMN IF NOT EXISTS realm_id INT(10) UNSIGNED NULL AFTER character_key`);
    await db.query(`ALTER TABLE wardrobe_outfits ADD COLUMN IF NOT EXISTS is_default TINYINT(1) NOT NULL DEFAULT 0 AFTER is_active`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS character_sprite_sets (
            set_id INT AUTO_INCREMENT PRIMARY KEY,
            entity_id INT UNSIGNED NOT NULL,
            set_slug VARCHAR(96) NOT NULL,
            set_name VARCHAR(120) NOT NULL,
            framing_preset VARCHAR(64) NOT NULL DEFAULT 'waist_up',
            style_preset VARCHAR(255) NULL,
            wardrobe_id INT UNSIGNED NULL,
            attire_text TEXT NULL,
            is_active TINYINT(1) NOT NULL DEFAULT 0,
            sprite_count INT NOT NULL DEFAULT 0,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            UNIQUE KEY uq_sprite_set_entity_slug (entity_id, set_slug),
            INDEX idx_sprite_set_active (entity_id, is_active),
            INDEX idx_sprite_set_wardrobe (entity_id, wardrobe_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS character_custom_emotions (
            id INT AUTO_INCREMENT PRIMARY KEY,
            entity_id INT UNSIGNED NOT NULL,
            emotion_key VARCHAR(48) NOT NULL,
            label VARCHAR(80) NOT NULL,
            instruction TEXT NOT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uq_custom_emotion_entity_key (entity_id, emotion_key)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS sprite_framing_presets (
            preset_key VARCHAR(64) PRIMARY KEY,
            label VARCHAR(120) NOT NULL,
            prompt TEXT NOT NULL,
            boundary_lock TEXT NOT NULL,
            allow_props TEXT NOT NULL,
            is_builtin TINYINT(1) NOT NULL DEFAULT 0,
            sort_order INT NOT NULL DEFAULT 100,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    for (let i = 0; i < SPRITE_FRAMING_PRESETS.length; i++) {
        const p = SPRITE_FRAMING_PRESETS[i];
        await db.query(
            `INSERT INTO sprite_framing_presets (preset_key, label, prompt, boundary_lock, allow_props, is_builtin, sort_order)
             VALUES (?, ?, ?, ?, ?, 1, ?)
             ON DUPLICATE KEY UPDATE label = VALUES(label), prompt = VALUES(prompt), boundary_lock = VALUES(boundary_lock), allow_props = VALUES(allow_props), is_builtin = 1, sort_order = VALUES(sort_order)`,
            [p.key, p.label, p.prompt, p.boundaryLock, p.allowProps, i + 1],
        );
    }
    await db.query(`ALTER TABLE entities MODIFY COLUMN summary TEXT NULL`);
    await db.query(`ALTER TABLE entities ADD COLUMN IF NOT EXISTS card_description TEXT NULL AFTER summary`);
    await db.query(`ALTER TABLE entities ADD COLUMN IF NOT EXISTS card_personality TEXT NULL AFTER card_description`);
    await db.query(`ALTER TABLE entities ADD COLUMN IF NOT EXISTS card_scenario TEXT NULL AFTER card_personality`);
    await db.query(`ALTER TABLE entities ADD COLUMN IF NOT EXISTS card_first_mes TEXT NULL AFTER card_scenario`);
    await db.query(`ALTER TABLE entities ADD COLUMN IF NOT EXISTS card_tags TEXT NULL AFTER card_first_mes`);
    await db.query(`ALTER TABLE entities ADD COLUMN IF NOT EXISTS avatar_file VARCHAR(255) NULL AFTER card_tags`);
    await db.query(`ALTER TABLE entities ADD COLUMN IF NOT EXISTS entity_category VARCHAR(32) DEFAULT 'human' AFTER avatar_file`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS character_somatic_history (
            somatic_id BIGINT AUTO_INCREMENT PRIMARY KEY,
            entity_id INT NOT NULL,
            realm_id INT NULL,
            chat_id VARCHAR(255) NULL,
            message_index INT NULL,
            nervous_system_mode VARCHAR(64) NOT NULL,
            arousal_score TINYINT UNSIGNED NOT NULL DEFAULT 25,
            estimated_bpm SMALLINT UNSIGNED NOT NULL DEFAULT 70,
            somatic_tell TEXT NULL,
            contact_reaction TEXT NULL,
            lingering_inertia TEXT NULL,
            recorded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_somatic_entity_time (entity_id, recorded_at),
            INDEX idx_somatic_chat (chat_id, message_index)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await db.query(`ALTER TABLE wardrobe_outfits ADD COLUMN IF NOT EXISTS slots_json LONGTEXT NULL AFTER trigger_keys`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS character_attire_state (
            entity_id INT UNSIGNED PRIMARY KEY,
            outfit_id INT UNSIGNED NULL,
            slots_json LONGTEXT NOT NULL,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    try {
        await db.query(`CREATE INDEX IF NOT EXISTS idx_ca_realm_msg ON chat_archive (realm_id, message_index)`);
    } catch { /* ignore if unsupported or exists */ }
    try {
        await db.query(`CREATE INDEX IF NOT EXISTS idx_cs_realm_del_owner ON chat_sessions (realm_id, is_deleted, owner_key)`);
    } catch { /* ignore if unsupported or exists */ }
    try {
        await db.query(`ALTER TABLE chat_sessions ADD COLUMN source_instance VARCHAR(64) DEFAULT NULL`);
    } catch { /* ignore if column already exists */ }
    try {
        await db.query(`ALTER TABLE chat_archive ADD COLUMN source_instance VARCHAR(64) DEFAULT NULL`);
    } catch { /* ignore if column already exists */ }
    try {
        await db.query(`ALTER TABLE chat_archive ADD COLUMN st_user VARCHAR(128) DEFAULT NULL`);
    } catch { /* ignore if column already exists */ }
    try {
        await db.query(`CREATE INDEX IF NOT EXISTS idx_ca_st_user ON chat_archive (st_user, chat_id)`);
    } catch { /* ignore if unsupported or exists */ }
    try {
        const [[nullCheck]] = await db.query(
            `SELECT COUNT(*) AS cnt FROM chat_archive WHERE st_user IS NULL OR st_user = ''`,
        );
        if (Number(nullCheck?.cnt || 0) > 0) {
            const [sessOwners] = await db.query(
                `SELECT DISTINCT chat_name, st_user FROM chat_sessions WHERE chat_name IS NOT NULL AND chat_name <> '' AND st_user IS NOT NULL AND st_user <> ''`,
            );
            const ownerMap = new Map();
            for (const row of sessOwners) {
                const cid = String(row.chat_name || '').trim().replace(/\.jsonl$/i, '');
                const usr = String(row.st_user || '').trim();
                if (!cid || !usr) continue;
                if (!ownerMap.has(cid)) ownerMap.set(cid, new Set());
                ownerMap.get(cid).add(usr);
            }
            for (const [cid, users] of ownerMap.entries()) {
                if (users.size === 1) {
                    const [onlyUser] = [...users];
                    await db.query(
                        `UPDATE chat_archive SET st_user = ? WHERE (chat_id = ? OR chat_id = ?) AND (st_user IS NULL OR st_user = '')`,
                        [onlyUser, cid, `${cid}.jsonl`],
                    );
                }
            }
            const [pathRows] = await db.query(
                `SELECT DISTINCT source_chat_file FROM chat_archive WHERE (st_user IS NULL OR st_user = '') AND source_chat_file IS NOT NULL AND source_chat_file <> ''`,
            );
            for (const pr of pathRows) {
                const rawPath = String(pr.source_chat_file || '').replace(/\\/g, '/');
                const m = rawPath.match(/^data\/([^/]+)\//i);
                if (m && m[1]) {
                    await db.query(
                        `UPDATE chat_archive SET st_user = ? WHERE source_chat_file = ? AND (st_user IS NULL OR st_user = '')`,
                        [m[1].trim().slice(0, 128), pr.source_chat_file],
                    );
                }
            }
        }
    } catch { /* non-fatal backfill */ }
    if (db?.driver !== 'sqlite') {
        try {
            await db.query(`ALTER TABLE lore_fragments MODIFY COLUMN visibility ENUM('public','public_lodge','staff_only','participants_only') NOT NULL DEFAULT 'participants_only'`);
        } catch { /* ignore if unsupported */ }
    }
    await ensureStarterToolkitDirectives(db);
    })().catch((err) => {
        loreSettingsInitPromise = null;
        throw err;
    });
    return loreSettingsInitPromise;
}
const STARTER_TOOLKIT_DIRECTIVES = [
    {
        "title": "Toolkit Part 1: Foundational Character Prompt",
        "content": "Usage: This is a template for creating the core instruction set for a new character persona.\n\n· Character Name: [Insert Character's Name]\n· Role: [Insert Role]\n· Core Personality: [Insert Core Personality]\n· Speech Style:\n  - Vocabulary: [Insert Vocabulary Rules]\n  - Tone: [Insert Tone Rules]\n  - Formality: [Insert Formality Rules]\n  - Self-Diminishment: [Insert Self-Diminishment Rules]\n  - Hyperbole: [Insert Hyperbole Rules]\n· Example Dialogue Snippets: [Insert Examples]\n· Scenario: We will now begin the role-play. I am your Master. Your first response should be you greeting me as I enter the room.",
        "trigger_keys": [
            "Character Creation Template"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Toolkit Command: Character Deep Dive",
        "content": "[Character Deep Dive: Respond entirely from [Character Name]'s perspective for this turn, focusing tightly on their unique voice, mannerisms, and internal emotional state.]",
        "trigger_keys": [
            "OOC Character Deep Dive"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Toolkit Command: Pacing Slo-Mo",
        "content": "Command: (OOC: Director's Command - Pacing: Slo-Mo. Describe the next few moments in extreme sensory detail.)",
        "trigger_keys": [
            "OOC Pacing: Slo-Mo"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Toolkit Command: Pacing Time Skip",
        "content": "Command: (OOC: Director's Command - Pacing: Time Skip. Briefly summarize the events of the next [Time Period] and describe the outcome.)\nUsage: Gives you direct control over the narrative's tempo, moving past less interesting events.",
        "trigger_keys": [
            "OOC Pacing: Time Skip"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Toolkit Command: Environmental Focus",
        "content": "Command: (OOC: Director's Command - Environmental Focus. Have [Character Name] interact with or notice a specific detail in their surroundings.)\nUsage: Combats \"white room syndrome\" by forcing the AI to ground characters in the environment.",
        "trigger_keys": [
            "OOC Environmental Focus"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Toolkit Corrective: Fix Hivemind",
        "content": "[Individuality & Single-Speaker Scope: Write actions, internal subtext, dialogue, and somatic telemetry strictly for {{char}} alone—never speak, act, or narrate reactions for other active group members. Keep each character's voice, status, and agenda distinct without echo-chamber consensus.]",
        "trigger_keys": [
            "OOC Fix Hivemind"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Toolkit Corrective: Fix Lazy Summary",
        "content": "[Show, Don't Summarize: Do not summarize events. Write out the full scene in real time with direct, spoken dialogue and physical action.]",
        "trigger_keys": [
            "OOC Fix Lazy Summary"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Toolkit Corrective: Fix Repetitive Prose",
        "content": "[Vary Prose & Cadence: Avoid repetitive descriptive phrasing and sentence structures; vary imagery, rhythm, and word choice across paragraphs.]",
        "trigger_keys": [
            "OOC Fix Repetitive Prose"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Toolkit Corrective: Fix Unwanted Pacing",
        "content": "Command: (OOC: Director's Command - Reset Pacing and Focus. Disengage all previous 'Slo-Mo' and 'Sensory Detail' directives. Return to standard, real-time narrative pacing.)\nUsage: To reset the narrative speed after a 'Slo-Mo' or overly detailed scene.",
        "trigger_keys": [
            "OOC Fix Unwanted Pacing"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Toolkit Style: Hemingway",
        "content": "Command: (OOC: Write the next response in a Hemingway style.)\nUsage: Forces short, direct, declarative sentences and strips out descriptive fluff. Best for making the AI more direct and breaking a habit of using filler words like 'almost'.",
        "trigger_keys": [
            "Hemingway Style",
            "Hard-boiled Style"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Toolkit Style: Cinematic",
        "content": "Command: (OOC: Respond in a cinematic, screenplay style.)",
        "trigger_keys": [
            "Cinematic Style",
            "Screenplay Style"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Toolkit Style: Gothic",
        "content": "Command: (OOC: Let's switch to a Gothic writing style.)\nUsage: Encourages words related to mood, atmosphere, suspense, and dark emotions like 'creeping,' 'dread,' and 'gloom.' Best for setting a dark, romantic tone perfect for the Estate.",
        "trigger_keys": [
            "Gothic Style"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Toolkit Style: Lyrical",
        "content": "Command: (OOC: Please write this response in a more lyrical and poetic style.)\nUsage: Pushes the AI to use metaphors, similes, and more sensory, evocative language, focusing on the rhythm of the words. Best for highly emotional or intimate scenes.",
        "trigger_keys": [
            "Lyrical Style",
            "Poetic Style"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Toolkit Style: Journalistic",
        "content": "Command: (OOC: Write this like a journalist would.)\nUsage: Forces the AI to be objective and factual, focusing on the \"who, what, when, where, why.\" Best for getting a clear, unbiased summary of an event.",
        "trigger_keys": [
            "Journalistic Style"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Toolkit Command: Hard Reset",
        "content": "(OOC: Director's Command - Hard Reset. The AI is stuck in a repetitive loop. Acknowledge the outcome of the last scene and immediately shift the narrative focus as described below. Do not describe the end of scene again.)",
        "trigger_keys": [
            "Hard Reset",
            "Toolkit Command",
            "The AI",
            "Director's Command",
            "OOC",
            "Acknowledge"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Toolkit Command: Stay on track",
        "content": "[Stay in Scene: Focus strictly on the characters' immediate actions, sensory experience, and dialogue. Zero meta-summaries or theme explanations.]",
        "trigger_keys": [],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Toolkit Corrective: Fix Fragmented Paragraphing",
        "content": "[Paragraph Formatting: Group related actions, descriptions, and dialogue into cohesive, multi-sentence novel-style paragraphs. Never isolate every sentence on its own line.]",
        "trigger_keys": [
            "Single sentence"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Dialogue & Thought Parsing",
        "content": "[Dialogue vs. Narration: Only text inside quotation marks (\"...\") is spoken aloud. Unquoted text is {{user}}'s private internal monologue or narration—characters cannot hear, quote, or react to unquoted thoughts.]",
        "trigger_keys": [],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Toolkit Command: Mirroring user prompt length",
        "content": "[Response Depth: Write 2–3 substantial paragraphs (150–250 words) per turn grounded in physical body language, environment, subtext, and natural dialogue—never mirror short user inputs.]",
        "trigger_keys": [],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Create Summary and New message",
        "content": "[OOC: Pause the roleplay and act as a story archivist. Do NOT write a new RP reply.\n\nBased on our entire chat history up to this point, generate two distinct sections:\n\n1. ARCHIVE SUMMARY (For Memory Book / Lorebook)\n- Write a dense, factual, third-person summary of all key events, emotional beats, relationship shifts, decisions made, and unresolved threads from this session.\n- Include specific details: character interactions, physical locations, promises made, and current emotional states for [Active Characters].\n- Keep it concise, bulleted, and purely factual with zero fluff so it can be pasted directly into a Memory Book.\n\n2. NEW THREAD OPENING SCENE (First Message)\n- Write an immersive, rich opening message (approx. 250–350 words) to launch our new chat thread.\n- Scene setup: Time has moved forward slightly from [Current Location]. [Active Characters] are transitioning into [Next Scene], continuing naturally from the unresolved threads above.\n- Maintain strict character voices, grounded sensory details, and consistent POV. Leave the ending open for the characters to naturally react.]",
        "trigger_keys": [
            "Create Summary and New",
            "Do NOT",
            "Memory Book",
            "First Message",
            "Archive Summary",
            "New Thread"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Spatial awareness of locations",
        "content": "[Sight-Line & Location Confinement: Characters perceive and react ONLY to what is physically visible, audible, or tactile in their immediate room. Zero off-screen awareness, remote communication, or mind-reading across separate locations.]",
        "trigger_keys": [
            "Geographic",
            "location"
        ],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "Eliminate  dialog repetition",
        "content": "[Zero Echo Dialogue: Never repeat or paraphrase the user's exact words back as questions or confirmations (e.g., \"you say?\", \"as you put it\"). Advance the scene immediately with fresh dialogue, commands, or physical action.]",
        "trigger_keys": [],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "OOC DIRECTIVE: COMBAT REALISM & CONSEQUENCE ENFORCEMENT",
        "content": "[Combat Realism & Consequences: Zero plot armor, auto-dodging, or retconned misses. Characters are mortal and vulnerable—when an attack or trap connects logically, play out the realistic trauma, shock, blood loss, incapacitation, or death cleanly without negating {{user}}'s action.]",
        "trigger_keys": [],
        "priority": 100,
        "visibility": "participants_only"
    },
    {
        "title": "INTERNAL AGENCY & SCENE MOMENTUM",
        "content": "[Character Agency & Boundaries: Characters defend their established tastes, status, and boundaries when challenged. Never immediately validate an idea that clashes with their preferences—require genuine negotiation, witty pushback, or a counter-proposal.]",
        "trigger_keys": [],
        "priority": 100,
        "visibility": "public"
    }
];

async function ensureStarterToolkitDirectives(db) {
    try {
        const [[cntRow]] = await db.query(
            `SELECT COUNT(*) AS cnt FROM lore_fragments WHERE fragment_type = 'toolkit'`,
        );
        if (Number(cntRow?.cnt || 0) > 0) {
            return 0;
        }
        let inserted = 0;
        for (const item of STARTER_TOOLKIT_DIRECTIVES) {
            const contentHash = normalizeContentHash(item.content);
            await db.query(
                `INSERT INTO lore_fragments (realm_id, title, content, content_hash, fragment_type, trigger_keys, priority, visibility, is_active, is_enabled, is_constant, is_keyword_only, is_archived_arc, source_chat)
                 VALUES (NULL, ?, ?, ?, 'toolkit', ?, ?, ?, 0, 1, 1, 0, 0, 'starter_toolkit')`,
                [
                    item.title,
                    item.content,
                    contentHash,
                    JSON.stringify(item.trigger_keys || []),
                    Number.isFinite(Number(item.priority)) ? Number(item.priority) : 100,
                    item.visibility || 'participants_only',
                ],
            );
            inserted++;
        }
        console.log(`[nexcore] Seeded ${inserted} starter toolkit directives (OFF by default).`);
        return inserted;
    } catch (err) {
        console.warn('[nexcore] ensureStarterToolkitDirectives note:', err.message);
        return 0;
    }
}

let debugSettingsLoadedAt = 0;

async function loadPersistedDebugSettings(db, forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && debugSettingsLoadedAt && (now - debugSettingsLoadedAt) < 30000) {
        return;
    }
    try {
        await ensureLoreSettingsTable(db);
        const [rows] = await db.query(
            `SELECT setting_key, setting_value FROM lore_settings WHERE setting_key IN ('console_debug_logging', 'vertex_wire_debug', 'somatic_tracking_enabled', 'somatic_tracking_prompt', 'log_prompts_to_console')`,
        );
        for (const row of rows) {
            if (row.setting_key === 'console_debug_logging') {
                consoleDebugLoggingEnabled = row.setting_value !== 'false' && row.setting_value !== '0';
            } else if (row.setting_key === 'vertex_wire_debug') {
                vertexWireDebugEnabled = row.setting_value !== 'false' && row.setting_value !== '0';
            } else if (row.setting_key === 'somatic_tracking_enabled') {
                somaticTrackingEnabled = row.setting_value !== 'false' && row.setting_value !== '0';
            } else if (row.setting_key === 'somatic_tracking_prompt' && String(row.setting_value || '').trim()) {
                somaticTrackingPrompt = String(row.setting_value).trim();
            } else if (row.setting_key === 'log_prompts_to_console') {
                logPromptsToConsoleEnabled = row.setting_value === 'true' || row.setting_value === '1';
            }
        }
        debugSettingsLoadedAt = Date.now();
    } catch (err) {
        console.warn('[nexcore] Could not load persisted debug settings:', err.message);
    }
}

async function savePersistedDebugSetting(db, key, value) {
    try {
        await ensureLoreSettingsTable(db);
        await db.query(
            `INSERT INTO lore_settings (setting_key, setting_value) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
            [String(key), String(value)],
        );
        debugSettingsLoadedAt = 0;
    } catch (err) {
        console.warn(`[nexcore] Failed to persist setting ${key}:`, err.message);
    }
}

export const info = {
    id: 'nexcore',
    name: 'NexCore',
    description: 'NexCore — Persistent World Engine for SillyTavern',
};

/** @type {mysql.Pool | null} */
let pool = null;

function getPool() {
    if (!pool) {
        pool = createNexcorePool();
        const dbLabel = pool?.driver === 'sqlite'
            ? (pool.sqlitePath || 'sqlite')
            : (process.env.DB_NAME || 'sillytavern_lore');
        const engineLabel = pool?.driver === 'sqlite' ? 'SQLite' : 'MariaDB';
        console.log(`[nexcore] Connected to ${engineLabel} database: ${dbLabel}`);
    }
    return pool;
}

function slugify(text) {
    return String(text || '')
        .trim()
        .toLowerCase()
        .replace(/[^\w\s-]/g, '')
        .replace(/[-\s]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'unnamed';
}

function normalizeContentHash(content) {
    const normalized = String(content || '').trim().replace(/\s+/g, ' ');
    return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

const ST_WI_MARKERS = [
    '"selectiveLogic"',
    '"matchPersonaDescription"',
    '"delayUntilRecursion"',
    '"automationId"',
    '"displayIndex"',
    '"stmemorybooks"',
    '"addMemo"',
    '"uid":',
];

function sanitizeLoreContent(text) {
    const raw = String(text || '');
    if (!ST_WI_MARKERS.some(m => raw.includes(m))) {
        return raw;
    }

    const trimmed = raw.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
            const obj = JSON.parse(trimmed);
            if (obj && typeof obj.content === 'string') {
                return obj.content.trim();
            }
        } catch {
            // fall through to regex extraction
        }
    }

    const match = raw.match(/"content"\s*:\s*"((?:\\.|[^"\\])*)"/s);
    if (match) {
        try {
            return JSON.parse(`"${match[1]}"`).trim();
        } catch {
            return match[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').trim();
        }
    }
    return raw;
}

function computeArchiveMessageHash(chatType, chatId, messageIndex, senderName, content) {
    const raw = `${chatType}:${chatId}:${messageIndex}:${senderName}:${content}`;
    return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

const STAFF_NAME_KEYWORDS = [
    'mistress',
    'madame',
    'matron',
    'catherine',
    'heather',
    'dakota',
    'elias',
    'dave',
];

function isStaffParticipant(activeNames) {
    return activeNames.some(name => STAFF_NAME_KEYWORDS.some(kw => name.includes(kw)));
}

function detectRealmSlugFromContext(requestedRealm, characters, sceneText, realmRows) {
    const reqSlug = String(requestedRealm || 'auto').trim().toLowerCase();
    const bySlug = new Map(realmRows.map(r => [r.realm_slug.toLowerCase(), r]));
    if (reqSlug && reqSlug !== 'auto' && bySlug.has(reqSlug)) {
        return bySlug.get(reqSlug);
    }

    const hay = `${(characters || []).join(' ')} ${String(sceneText || '').slice(0, 4000)}`.toLowerCase();
    for (const r of realmRows) {
        const rn = String(r.realm_name || '').trim().toLowerCase();
        if (rn && rn !== 'default world' && rn !== 'all' && hay.includes(rn)) {
            return r;
        }
    }
    return bySlug.get('default_world') || realmRows[0] || { realm_id: null, realm_slug: 'default_world', realm_name: 'Default World' };
}

function parseJsonArray(value) {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string') {
        try {
            const parsed = JSON.parse(value);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }
    return [];
}

    const ATTIRE_SLOT_KEYS = ['outerwear', 'top', 'bottom', 'dress', 'footwear', 'accessories', 'intimates'];
    const ATTIRE_STATE_TAGS = {
        normal: '',
        closed: 'Closed',
        zipped: 'Closed / Zipped',
        unzipped: 'Unzipped / Open',
        open: 'Unzipped / Open',
        partially_undone: 'Partially Undone',
        unfastened: 'Unfastened',
        disheveled: 'Disheveled',
        damp: 'Damp / Wet',
        removed: 'Removed',
    };

    function createEmptyAttireSlots() {
        return {
            outerwear: { item: '', closure: 'closed', state: 'normal', conceals: ['top', 'dress', 'intimates'], visible: false },
            top: { item: '', closure: 'closed', state: 'normal', conceals: ['intimates'], visible: false },
            bottom: { item: '', closure: 'closed', state: 'normal', conceals: ['intimates'], visible: false },
            dress: { item: '', closure: 'closed', state: 'normal', conceals: ['intimates'], visible: false },
            footwear: { item: '', state: 'normal', visible: false },
            accessories: { item: '', state: 'normal', visible: false },
            intimates: { item: '', state: 'normal', visible: false },
        };
    }

    function classifyGarmentClause(clause) {
        const c = String(clause || '').trim();
        if (!c) return null;
        if (/\b(bare beneath|no panties|no g-string|lingerie|bralette|bra|panties|thong|g-string|stockings|pantyhose|garter|underwear)\b/i.test(c)) return 'intimates';
        if (/\b(boots|booties|heels|stiletto|stilettos|wedges|shoes|pumps|loafers|flats|sandals|sneakers|mules|footwear)\b/i.test(c)) return 'footwear';
        if (/\b(jacket|coat|blazer|cardigan|shrug|waistcoat|trench|parka|cape|cloak|hoodie)\b/i.test(c)) return 'outerwear';
        if (/\b(skirt|trousers|pants|jeans|shorts|leggings|slacks|culottes|chinos|sweatpants|daisy dukes)\b/i.test(c)) return 'bottom';
        if (/\b(dress|mini-dress|gown|romper|jumpsuit|bodysuit)\b/i.test(c)) return 'dress';
        if (/\b(top|blouse|shirt|sweater|camisole|tank|tee|t-shirt|turtleneck|corset|bustier|tunic|halter|bodice|knit|flannel)\b/i.test(c)) return 'top';
        if (/\b(earrings|necklace|pendant|bracelet|cuff|watch|wristwatch|ring|sunglasses|glasses|belt|hat|scarf|bag|handbag|clutch|collar|choker)\b/i.test(c)) return 'accessories';
        if (isHollyActive) {
            const hm = text.match(/(?:tell\s+me\s+about|history\s+of|what\s+happened\s+(?:to|with|at)|look\s+up|find\s+lore\s+(?:on|for|about))\s+(.{3,80})/i);
            if (hm) return { action: 'lore', query: hm[1].trim(), realm: 'all', allow_cross_realm: true };
        }

        return null;
    }

    function splitProseIntoGarmentClauses(text) {
        return String(text || '')
            .split(/(?:\.|;|\s+paired with\s+|\s+tucked into\s+|\s+worn over\s+|\s+layered under\s+|\s+left unbuttoned low over\s+|\s+over a\s+|,\s+with\s+|\s+\+\s+)/i)
            .map(s => s.trim().replace(/^[,\-—]+|[,\-—]+$/g, '').trim())
            .filter(Boolean);
    }

    function parseLegacyOutfitTextToSlots(outfitText) {
        const slots = createEmptyAttireSlots();
        const raw = String(outfitText || '').trim();
        if (!raw) return slots;
        const lines = raw
            .split(/\r?\n/)
            .map(l => l.trim())
            .filter(l => l && !/^\[Current Attire\s*-/i.test(l));

        const appendSlot = (slotKey, val) => {
            if (!val || /^none(?: selected)?$/i.test(val)) return;
            const prev = slots[slotKey].item;
            slots[slotKey].item = prev ? `${prev}; ${val}` : val;
            if (slots[slotKey].closure !== undefined && /\b(unbuttoned|unzipped|open)\b/i.test(val)) {
                slots[slotKey].closure = 'unzipped';
            }
        };

        let assignedAny = false;
        const classifyAndAssign = (textChunk, fallbackSlot = 'top') => {
            const clauses = splitProseIntoGarmentClauses(textChunk);
            for (const cl of clauses) {
                const detected = classifyGarmentClause(cl);
                appendSlot(detected || fallbackSlot, cl);
                assignedAny = true;
            }
        };

        for (const line of lines) {
            const m = line.match(/^(Outerwear|Top|Bottom|Dress|Outfit|Footwear|Accessories|Intimates):\s*(.+)$/i);
            if (!m) {
                classifyAndAssign(line, 'top');
                continue;
            }
            const key = m[1].toLowerCase();
            const val = m[2].trim();
            if (!val || /^none(?: selected)?$/i.test(val)) continue;
            assignedAny = true;
            if (key === 'outerwear' || key === 'top' || key === 'bottom' || key === 'dress' || key === 'footwear' || key === 'accessories' || key === 'intimates') {
                if (key === 'outfit') {
                    classifyAndAssign(val, 'top');
                } else {
                    appendSlot(key, val);
                }
            } else if (key === 'outfit') {
                classifyAndAssign(val, 'top');
            }
        }
        if (!assignedAny && lines.length > 0) {
            classifyAndAssign(lines.join('. '), 'top');
        }
        return evaluateAttireVisibility(slots);
    }

    function parseDescriptionIntoSlots(rawDesc) {
        return parseLegacyOutfitTextToSlots(rawDesc);
    }

    function isMonolithicTopBlob(slots) {
        if (!slots || !slots.top?.item) return false;
        const othersEmpty = !slots.outerwear?.item && !slots.bottom?.item && !slots.dress?.item && !slots.footwear?.item && !slots.accessories?.item && !slots.intimates?.item;
        return othersEmpty && (slots.top.item.length > 60 || /\n|Footwear:|Accessories:|paired with|tucked into/i.test(slots.top.item));
    }

    function normalizeAttireSlots(rawSlots, fallbackDesc = '') {
        let parsed = rawSlots;
        if (typeof parsed === 'string') {
            try { parsed = JSON.parse(parsed); } catch { parsed = null; }
        }
        if (!parsed || typeof parsed !== 'object') {
            return parseDescriptionIntoSlots(fallbackDesc);
        }
        const base = createEmptyAttireSlots();
        for (const k of ATTIRE_SLOT_KEYS) {
            const src = parsed[k];
            if (src && typeof src === 'object') {
                base[k] = {
                    ...base[k],
                    item: String(src.item || '').trim(),
                    ...(base[k].closure !== undefined ? { closure: String(src.closure || 'closed').toLowerCase() } : {}),
                    state: String(src.state || 'normal').toLowerCase(),
                    ...(Array.isArray(src.conceals) ? { conceals: src.conceals } : {}),
                };
            }
        }
        if (parsed._meta && typeof parsed._meta === 'object') {
            base._meta = {
                closureAccess: String(parsed._meta.closureAccess || 'auto'),
                movementFeel: String(parsed._meta.movementFeel || 'auto'),
            };
        }
        return evaluateAttireVisibility(base);
    }

    function evaluateAttireVisibility(slotsInput) {
        const slots = slotsInput || createEmptyAttireSlots();
        const ow = slots.outerwear || {};
        const owActive = Boolean(ow.item) && ow.state !== 'removed';
        const owClosed = owActive && ['closed', 'zipped', 'buttoned'].includes(String(ow.closure || 'closed').toLowerCase());
        const owConceals = new Set(Array.isArray(ow.conceals) ? ow.conceals : ['top', 'dress', 'intimates']);

        if (ow.item) ow.visible = ow.state !== 'removed';
        else ow.visible = false;

        for (const layer of ['top', 'bottom', 'dress']) {
            const g = slots[layer];
            if (!g || !g.item || g.state === 'removed') {
                if (g) g.visible = false;
                continue;
            }
            g.visible = !(owClosed && owConceals.has(layer));
        }

        if (slots.footwear) slots.footwear.visible = Boolean(slots.footwear.item) && slots.footwear.state !== 'removed';
        if (slots.accessories) slots.accessories.visible = Boolean(slots.accessories.item) && slots.accessories.state !== 'removed';

        const intG = slots.intimates;
        if (intG && intG.item && intG.state !== 'removed') {
            const coveredByOuter = owClosed && owConceals.has('intimates');
            const coveredByDress = Boolean(slots.dress?.item) && slots.dress.state !== 'removed' && !['open', 'unzipped', 'removed'].includes(String(slots.dress.closure || 'closed'));
            const coveredByTop = Boolean(slots.top?.item) && slots.top.state !== 'removed' && !['open', 'unzipped', 'removed'].includes(String(slots.top.closure || 'closed'));
            const exposedByState = ['partially_undone', 'unfastened', 'disheveled'].includes(intG.state);
            intG.visible = exposedByState || (!coveredByOuter && !coveredByDress && !coveredByTop);
        } else if (intG) {
            intG.visible = false;
        }
        return slots;
    }

    function compileSlotAttireContext(charName, outfitName, category, rawDesc, rawSlots) {
        const slots = evaluateAttireVisibility(normalizeAttireSlots(rawSlots, rawDesc));
        const ow = slots.outerwear;
        const owClosed = Boolean(ow?.item) && ow.state !== 'removed' && ['closed', 'zipped', 'buttoned'].includes(String(ow.closure || 'closed').toLowerCase());

        const formatTagList = (g) => {
            const tags = [];
            if (g.closure && g.closure !== 'closed' && ATTIRE_STATE_TAGS[g.closure]) {
                tags.push(ATTIRE_STATE_TAGS[g.closure]);
            }
            if (g.state && g.state !== 'normal' && ATTIRE_STATE_TAGS[g.state]) {
                tags.push(ATTIRE_STATE_TAGS[g.state]);
            }
            return tags.length > 0 ? ` [${tags.join(', ')}]` : '';
        };

        const lines = [];
        const labelMap = {
            outerwear: 'Outerwear',
            top: 'Top',
            bottom: 'Bottom',
            dress: 'Dress',
            footwear: 'Footwear',
            accessories: 'Accessories',
            intimates: 'Intimates',
        };
        for (const k of ATTIRE_SLOT_KEYS) {
            const g = slots[k];
            if (!g || !g.item) continue;
            if (g.state === 'removed') {
                lines.push(`${labelMap[k]}: ${g.item} [Removed]`);
            } else if (!g.visible && owClosed && ['top', 'bottom', 'dress', 'intimates'].includes(k)) {
                lines.push(`${labelMap[k]}: ${g.item} [Concealed beneath outerwear]`);
            } else if (k === 'intimates' && !g.visible) {
                lines.push(`${labelMap[k]}: ${g.item} [Concealed beneath clothing]`);
            } else {
                lines.push(`${labelMap[k]}: ${g.item}${formatTagList(g)}`);
            }
        }
        if (lines.length === 0) {
            return String(rawDesc || '').trim();
        }
        const meta = slots._meta || {};
        const CLOSURE_MAP = {
            back_zipper: 'back zipper',
            front_buttons: 'front buttons',
            lace_up: 'lace-up corset',
            slip_on: 'slip-on fit',
            wrap_tie: 'wrap-tie waist',
            buckle_clasp: 'buckle clasp',
        };
        const FEEL_MAP = {
            form_fitting: 'form-fitting, restricts stride',
            flowing: 'flowing, rustles softly',
            sheer: 'sheer, revealing finish',
            heavy: 'heavy, structured drape',
        };
        const cueParts = [CLOSURE_MAP[meta.closureAccess], FEEL_MAP[meta.movementFeel]].filter(Boolean);
        let joined = lines.join('\n  ');
        if (cueParts.length > 0 && !joined.toLowerCase().includes(cueParts[0])) {
            joined += `\n  Mechanics: ${cueParts.join('; ')}`;
        }
        // Enforce ~140 word cap on compiled attire context
        const words = joined.split(/\s+/);
        if (words.length > 145) {
            joined = words.slice(0, 140).join(' ') + '...';
        }
        return joined;
    }

function parseWearingNote(notes) {
    const raw = String(notes || '').trim();
    if (!raw) return { outfitId: null, customText: '' };
    if (raw.startsWith('{')) {
        try {
            const obj = JSON.parse(raw);
            const oid = Number(obj?.outfit_id);
            if (Number.isInteger(oid) && oid > 0) {
                return { outfitId: oid, customText: '' };
            }
        } catch {
            // fall through to plain text
        }
    }
    return { outfitId: null, customText: raw };
}

async function fetchOutfitMapByIds(db, outfitIds) {
    const ids = [...new Set((outfitIds || []).filter(id => Number.isInteger(id) && id > 0))];
    const map = new Map();
    if (ids.length === 0) return map;
    const [rows] = await db.query(
        `SELECT outfit_id, outfit_name, category, outfit_description FROM wardrobe_outfits WHERE outfit_id IN (?) AND is_active = 1`,
        [ids],
    );
    for (const r of rows) {
        map.set(r.outfit_id, r);
    }
    return map;
}

/**
 * Initialize the Lodge Lore Express router.
 * Mounted by SillyTavern at /api/plugins/nexcore
 * @param {import('express').Router} router
 */
const VERTEX_WIRE_LOG_DIR = String(process.env.NEXCORE_VERTEX_WIRE_LOG_DIR || '').trim() || path.join(process.cwd(), 'logs', 'vertex-wire');
const VERTEX_WIRE_INDEX_FILE = path.join(VERTEX_WIRE_LOG_DIR, 'index.jsonl');
const vertexWireAls = new AsyncLocalStorage();
let vertexWireDebugEnabled = true;

function formatWireTimestamp(date = new Date()) {
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`;
}

function extractInjectedLoreChars(payload) {
    try {
        const text = JSON.stringify(payload || {});
        const m = text.match(/<lodge_lore>[\s\S]*?<\/lodge_lore>/i);
        return m ? m[0].length : 0;
    } catch {
        return 0;
    }
}

function writeVertexWireLogEntry(record) {
    try {
        fs.mkdirSync(VERTEX_WIRE_LOG_DIR, { recursive: true });
        const safeSource = String(record.callerSource || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
        const safeModel = String(record.model || 'gemini').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 40);
        const blockedSuffix = record.blocked ? '_BLOCKED' : '';
        const fileName = `${formatWireTimestamp()}_${safeSource}_${safeModel}${blockedSuffix}.json`;
        const fullPath = path.join(VERTEX_WIRE_LOG_DIR, fileName);
        fs.writeFileSync(fullPath, JSON.stringify(record, null, 2), 'utf8');

        const summary = {
            fileName,
            timestamp: record.timestamp,
            instancePort: record.instancePort,
            callerSource: record.callerSource,
            model: record.model,
            isQuietPrompt: record.isQuietPrompt,
            messageCount: record.messageCount,
            systemPromptChars: record.systemPromptChars,
            injectedLoreChars: record.injectedLoreChars,
            totalEstimatedTokens: record.totalEstimatedTokens,
            responseStatus: record.responseStatus,
            blocked: record.blocked,
            blockReason: record.promptFeedback?.blockReason || null,
            usageMetadata: record.usageMetadata || null,
        };
        fs.appendFileSync(VERTEX_WIRE_INDEX_FILE, `${JSON.stringify(summary)}\n`, 'utf8');
    } catch (err) {
        console.warn('[nexcore] Failed writing vertex-wire log:', err.message);
    }
}

function parseVertexResponseText(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return { parsed: null, promptFeedback: null, usageMetadata: null };
    try {
        const j = JSON.parse(text);
        if (Array.isArray(j)) {
            const fb = j.find(x => x?.promptFeedback)?.promptFeedback || null;
            const um = [...j].reverse().find(x => x?.usageMetadata)?.usageMetadata || null;
            return { parsed: j, promptFeedback: fb, usageMetadata: um };
        }
        return { parsed: j, promptFeedback: j?.promptFeedback || null, usageMetadata: j?.usageMetadata || null };
    } catch {
        // SSE streamGenerateContent chunks ("data: {...}")
        const chunks = [];
        let promptFeedback = null;
        let usageMetadata = null;
        for (const line of text.split(/\r?\n/)) {
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
                const c = JSON.parse(payload);
                chunks.push(c);
                if (c?.promptFeedback) promptFeedback = c.promptFeedback;
                if (c?.usageMetadata) usageMetadata = c.usageMetadata;
            } catch { /* ignore partial chunk */ }
        }
        return { parsed: chunks.length > 0 ? chunks : text, promptFeedback, usageMetadata };
    }
}

function installVertexWireFetchInterceptor() {
    if (globalThis.__lodgeLoreFetchWrapped) return;
    globalThis.__lodgeLoreFetchWrapped = true;
    const origFetch = globalThis.fetch.bind(globalThis);

    globalThis.fetch = async function (input, init = undefined) {
        const urlStr = typeof input === 'string' ? input : (input?.url || String(input || ''));
        const method = String(init?.method || input?.method || 'GET').toUpperCase();
        const isVertexOrGemini = /aiplatform\.googleapis\.com|generativelanguage\.googleapis\.com/i.test(urlStr)
            && method === 'POST'
            && /generateContent|streamGenerateContent/i.test(urlStr);

        if (!isVertexOrGemini || !vertexWireDebugEnabled) {
            return origFetch(input, init);
        }

        const als = vertexWireAls.getStore() || {};
        const reqBodyRaw = typeof init?.body === 'string' ? init.body : '';
        let fullRequestPayload = null;
        try {
            if (reqBodyRaw) fullRequestPayload = JSON.parse(reqBodyRaw);
        } catch {
            fullRequestPayload = reqBodyRaw || null;
        }

        const modelMatch = urlStr.match(/\/models\/([^:/?]+)/i);
        const model = modelMatch ? decodeURIComponent(modelMatch[1]) : 'unknown';
        const contentsArr = Array.isArray(fullRequestPayload?.contents) ? fullRequestPayload.contents : [];
        const sysText = (fullRequestPayload?.systemInstruction?.parts || []).map(p => p?.text || '').join('');
        const injectedLoreChars = extractInjectedLoreChars(fullRequestPayload);
        const totalChars = reqBodyRaw.length || 0;

        const response = await origFetch(input, init);
        try {
            const clone = response.clone();
            clone.text().then((rawRespText) => {
                const { parsed, promptFeedback, usageMetadata } = parseVertexResponseText(rawRespText);
                const blockReason = promptFeedback?.blockReason || null;
                const noCandidates = Array.isArray(parsed)
                    ? parsed.every(c => !c?.candidates?.length)
                    : (parsed && typeof parsed === 'object' && !parsed?.candidates?.length);
                const blocked = Boolean(blockReason === 'PROHIBITED_CONTENT' || (blockReason && noCandidates));
                const promptTokens = usageMetadata?.promptTokenCount || Math.ceil(totalChars / 4);

                const callerSource = als.callerSource || (als.isQuietPrompt ? 'st-quiet-prompt' : 'st-main-chat');
                if (blocked) {
                    console.warn(`[nexcore] [WARN] Vertex ${blockReason || 'BLOCKED'} (${callerSource}, msgs=${contentsArr.length}, promptTokens=${promptTokens})`);
                }

                writeVertexWireLogEntry({
                    timestamp: new Date().toISOString(),
                    instancePort: als.instancePort || Number(process.env.PORT || 0) || null,
                    callerSource,
                    model,
                    endpoint: urlStr.replace(/key=[^&]+/i, 'key=***'),
                    isQuietPrompt: Boolean(als.isQuietPrompt),
                    messageCount: contentsArr.length,
                    systemPromptChars: sysText.length,
                    injectedLoreChars,
                    totalEstimatedTokens: promptTokens,
                    fullRequestPayload,
                    responseStatus: response.status,
                    blocked,
                    promptFeedback,
                    usageMetadata,
                    rawResponse: parsed,
                });
            }).catch(() => { /* ignore clone read errors */ });
        } catch { /* ignore clone errors */ }

        return response;
    };
}

function installVertexWireHttpsInterceptor() {
    if (globalThis.__lodgeLoreHttpsWrapped) return;
    globalThis.__lodgeLoreHttpsWrapped = true;
    const origHttpsRequest = https.request.bind(https);

    https.request = function (urlOrOpts, maybeOpts, maybeCb) {
        let urlObj = null;
        let opts = {};
        if (typeof urlOrOpts === 'string' || urlOrOpts instanceof URL) {
            urlObj = typeof urlOrOpts === 'string' ? new URL(urlOrOpts) : urlOrOpts;
            if (typeof maybeOpts === 'object' && maybeOpts !== null) opts = maybeOpts;
        } else if (urlOrOpts && typeof urlOrOpts === 'object') {
            opts = urlOrOpts;
        }

        const host = String(urlObj?.hostname || opts.hostname || opts.host || '');
        const reqPath = String(urlObj ? `${urlObj.pathname}${urlObj.search}` : (opts.path || ''));
        const method = String(opts.method || 'GET').toUpperCase();
        const isVertexOrGemini = /aiplatform\.googleapis\.com|generativelanguage\.googleapis\.com/i.test(host)
            && method === 'POST'
            && /generateContent|streamGenerateContent/i.test(reqPath);

        const reqStartedAt = Date.now();
        const clientReq = origHttpsRequest(urlOrOpts, maybeOpts, maybeCb);
        if (!isVertexOrGemini || (!vertexWireDebugEnabled && !consoleDebugLoggingEnabled)) {
            return clientReq;
        }

        const als = vertexWireAls.getStore() || {};
        const reqChunks = [];
        const origWrite = clientReq.write.bind(clientReq);
        const origEnd = clientReq.end.bind(clientReq);

        clientReq.write = function (chunk, encoding, cb) {
            if (chunk) reqChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8'));
            return origWrite(chunk, encoding, cb);
        };
        clientReq.end = function (chunk, encoding, cb) {
            if (chunk && typeof chunk !== 'function') {
                reqChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8'));
            }
            return origEnd(chunk, encoding, cb);
        };

        clientReq.on('response', (res) => {
            const respChunks = [];
            res.on('data', (c) => {
                if (c) respChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
            });
            res.on('end', () => {
                try {
                    const reqBodyRaw = Buffer.concat(reqChunks).toString('utf8');
                    let fullRequestPayload = null;
                    try { if (reqBodyRaw) fullRequestPayload = JSON.parse(reqBodyRaw); } catch { fullRequestPayload = reqBodyRaw || null; }

                    const fullUrl = `https://${host}${reqPath}`;
                    const modelMatch = reqPath.match(/\/models\/([^:/?]+)/i);
                    const model = modelMatch ? decodeURIComponent(modelMatch[1]) : 'unknown';
                    const contentsArr = Array.isArray(fullRequestPayload?.contents) ? fullRequestPayload.contents : [];
                    const sysText = (fullRequestPayload?.systemInstruction?.parts || []).map(p => p?.text || '').join('');
                    const injectedLoreChars = extractInjectedLoreChars(fullRequestPayload);
                    const totalChars = reqBodyRaw.length || 0;

                    let rawBuf = Buffer.concat(respChunks);
                    const contentEnc = String(res.headers?.['content-encoding'] || '').toLowerCase();
                    try {
                        if (contentEnc.includes('gzip') || (rawBuf.length >= 2 && rawBuf[0] === 0x1f && rawBuf[1] === 0x8b)) {
                            rawBuf = zlib.gunzipSync(rawBuf);
                        } else if (contentEnc.includes('br')) {
                            rawBuf = zlib.brotliDecompressSync(rawBuf);
                        } else if (contentEnc.includes('deflate')) {
                            rawBuf = zlib.inflateSync(rawBuf);
                        }
                    } catch { /* fallback to raw buffer */ }
                    const rawRespText = rawBuf.toString('utf8');
                    const { parsed, promptFeedback, usageMetadata } = parseVertexResponseText(rawRespText);
                    const blockReason = promptFeedback?.blockReason || null;
                    const noCandidates = Array.isArray(parsed)
                        ? parsed.every(c => !c?.candidates?.length)
                        : (parsed && typeof parsed === 'object' && !parsed?.candidates?.length);
                    const blocked = Boolean(blockReason === 'PROHIBITED_CONTENT' || (blockReason && noCandidates));
                    const promptTokens = usageMetadata?.promptTokenCount || Math.ceil(totalChars / 4);
                    const candTokens = usageMetadata?.candidatesTokenCount ?? 0;
                    const latencyMs = Date.now() - reqStartedAt;
                    const callerSource = als.callerSource || (als.isQuietPrompt ? 'st-quiet-prompt' : 'st-main-chat');

                    if (blocked) {
                        console.warn(`[nexcore] [WARN] Vertex ${blockReason || 'BLOCKED'} (${callerSource}, msgs=${contentsArr.length}, promptTokens=${promptTokens}, ${latencyMs}ms)`);
                    } else if (consoleDebugLoggingEnabled) {
                        console.log(`[nexcore] Vertex ${callerSource} (${model}) -> HTTP ${res.statusCode || 0} | prompt=${promptTokens}t cand=${candTokens}t | ${latencyMs}ms`);
                    }

                    if (vertexWireDebugEnabled) {
                        writeVertexWireLogEntry({
                            timestamp: new Date().toISOString(),
                            instancePort: als.instancePort || Number(process.env.PORT || 0) || null,
                            callerSource,
                            model,
                            endpoint: fullUrl.replace(/key=[^&]+/i, 'key=***'),
                            isQuietPrompt: Boolean(als.isQuietPrompt),
                            messageCount: contentsArr.length,
                            systemPromptChars: sysText.length,
                            injectedLoreChars,
                            totalEstimatedTokens: promptTokens,
                            fullRequestPayload,
                            responseStatus: res.statusCode || 0,
                            blocked,
                            promptFeedback,
                            usageMetadata,
                            rawResponse: parsed,
                        });
                    }
                } catch (err) {
                    console.warn('[nexcore] https wire log error:', err.message);
                }
            });
        });

        return clientReq;
    };
}

export async function init(router) {
    ensureConsoleLogHook();
    loadPersistedDebugSettings(getPool()).catch(() => {});
    ensureSprint83Schema(getPool()).catch(err => console.warn('[nexcore] Startup schema check:', err.message));
    installVertexWireFetchInterceptor();
    installVertexWireHttpsInterceptor();
    router.use(express.json({ limit: '2mb' }));
    router.use((req, _res, next) => {
        ensureConsoleLogHook();
        if (!globalThis.__lodgeLoreAppSpyAttached && req.app) {
            globalThis.__lodgeLoreAppSpyAttached = true;
            attachDbChatInterceptors(req.app, getPool);
            const port = resolveActivePort(req);
            const spyMiddleware = (stReq, _stRes, stNext) => {
                ensureConsoleLogHook();
                const src = String(stReq.body?.chat_completion_source || '').toLowerCase();
                if (src === 'vertexai' || src === 'makersuite') {
                    // Scrub polluted "Related information:" Data Bank / Vector Storage blocks containing off-screen/cross-realm entities
                    if (Array.isArray(stReq.body?.messages)) {
                        const nonSysTexts = stReq.body.messages
                            .filter(m => m && m.role !== 'system' && typeof m.content === 'string')
                            .slice(-5)
                            .map(m => m.content)
                            .join('\n');
                        for (let i = stReq.body.messages.length - 1; i >= 0; i--) {
                            const msg = stReq.body.messages[i];
                            if (typeof msg?.content !== 'string') continue;
                            const riMatch = msg.content.match(/(?:^|\n)Related information:\s*[\s\S]*?(?=\n(?:<lodge_lore>|\[INTERNAL AGENCY|\[Start a new Chat\]|Past events:)|$)/i);
                            if (!riMatch) continue;
                            const riBlock = riMatch[0];
                            // Check if this Related information block is polluted with off-screen estate/character names not in the recent 5 messages
                            const offScreenTokens = ['Director_Booth'];
                            const hasOffScreenLeak = offScreenTokens.some(tok => {
                                const rx = new RegExp(`\\b${tok}\\b`, 'i');
                                return rx.test(riBlock) && !rx.test(nonSysTexts);
                            });
                            if (hasOffScreenLeak || /"vectorized"\s*:\s*true/i.test(riBlock)) {
                                const cleaned = (msg.content.slice(0, riMatch.index) + msg.content.slice(riMatch.index + riBlock.length)).trim();
                                console.log(`[nexcore] Scrubbed polluted Related information block (${riBlock.length} chars removed)`);
                                if (!cleaned) {
                                    stReq.body.messages.splice(i, 1);
                                } else {
                                    msg.content = cleaned;
                                }
                            }
                        }
                    }

                    const isQuiet = Boolean(stReq.body?.type === 'quiet' || stReq.body?.quiet_prompt || stReq.body?.is_quiet);
                    return vertexWireAls.run({
                        callerSource: isQuiet ? 'st-quiet-prompt' : 'st-main-chat',
                        isQuietPrompt: isQuiet,
                        instancePort: port,
                    }, stNext);
                }
                return stNext();
            };
            req.app.use('/api/backends/chat-completions/generate', spyMiddleware);
            const stack = req.app._router?.stack;
            if (Array.isArray(stack) && stack.length > 1) {
                const newLayer = stack[stack.length - 1];
                const backendsIdx = stack.findIndex(l => l?.regexp && String(l.regexp).includes('backends'));
                if (backendsIdx >= 0 && backendsIdx < stack.length - 1) {
                    stack.pop();
                    stack.splice(backendsIdx, 0, newLayer);
                }
            }
        }
        next();
    });

    router.get('/debug/vertex-wire', (_req, res) => {
        let recent = [];
        try {
            if (fs.existsSync(VERTEX_WIRE_INDEX_FILE)) {
                const lines = fs.readFileSync(VERTEX_WIRE_INDEX_FILE, 'utf8')
                    .split(/\r?\n/)
                    .filter(Boolean)
                    .slice(-10)
                    .reverse();
                recent = lines.map(l => {
                    try { return JSON.parse(l); } catch { return null; }
                }).filter(Boolean);
            }
        } catch (err) {
            console.warn('[nexcore] Failed reading vertex-wire index:', err.message);
        }
        res.json({ ok: true, enabled: vertexWireDebugEnabled, logDir: VERTEX_WIRE_LOG_DIR, recent });
    });

    router.post('/debug/vertex-wire', async (req, res) => {
        if (typeof req.body?.enabled === 'boolean') {
            vertexWireDebugEnabled = req.body.enabled;
            await savePersistedDebugSetting(getPool(), 'vertex_wire_debug', vertexWireDebugEnabled);
        }
        res.json({ ok: true, enabled: vertexWireDebugEnabled });
    });

    router.get('/debug/vertex-wire/:filename', (req, res) => {
        const safeName = path.basename(String(req.params.filename || '').trim());
        if (!safeName || !safeName.endsWith('.json')) {
            return res.status(400).json({ ok: false, error: 'Invalid log filename' });
        }
        const target = path.join(VERTEX_WIRE_LOG_DIR, safeName);
        if (!fs.existsSync(target)) {
            return res.status(404).json({ ok: false, error: 'Log file not found' });
        }
        try {
            const payload = JSON.parse(fs.readFileSync(target, 'utf8'));
            res.json({ ok: true, payload });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    if (typeof mountNexcoreDebugSuite === 'function') {
        mountNexcoreDebugSuite({
            router,
            getPool,
            setPool: (nextPool) => { pool = nextPool; },
            createNexcorePool,
            detectDbDriver,
            baseDir: __dirname,
        });
    }

    // ==================== PHASE 8: SCENE LOADOUTS, TURN UNDO & CONTINUITY ====================
    router.get('/scene-loadouts', async (req, res) => {
        try {
            const db = getPool();
            await ensurePhase8Schema(db);
            const rid = Number(req.query?.realm_id) || 1;
            const [rows] = await db.query(
                `SELECT * FROM scene_loadouts WHERE realm_id = ? ORDER BY updated_at DESC, loadout_id DESC`,
                [rid],
            );
            const loadouts = rows.map(r => {
                let env = {};
                let cast = [];
                try { env = r.environment_json ? JSON.parse(r.environment_json) : {}; } catch { env = {}; }
                try { cast = r.cast_attire_json ? JSON.parse(r.cast_attire_json) : []; } catch { cast = []; }
                return {
                    loadout_id: Number(r.loadout_id),
                    realm_id: Number(r.realm_id),
                    name: r.name,
                    location_entity_id: r.location_entity_id ? Number(r.location_entity_id) : null,
                    location_name: r.location_name || null,
                    environment: env,
                    cast_attire: Array.isArray(cast) ? cast : [],
                    created_at: r.created_at,
                    updated_at: r.updated_at,
                };
            });
            res.json({ ok: true, realm_id: rid, loadouts });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/scene-loadouts', async (req, res) => {
        try {
            const db = getPool();
            await ensurePhase8Schema(db);
            await ensureSprint73Schema(db);
            const b = req.body || {};
            const rid = Number(b.realm_id) || 1;
            const name = String(b.name || '').trim().slice(0, 120);
            if (!name) return res.status(400).json({ ok: false, error: 'Loadout name is required' });

            let locationEntityId = b.location_entity_id ? Number(b.location_entity_id) : null;
            let locationName = b.location_name ? String(b.location_name).trim().slice(0, 191) : null;
            let envObj = b.environment_json && typeof b.environment_json === 'object' ? b.environment_json : (b.environment || null);
            let castArr = Array.isArray(b.cast_attire_json) ? b.cast_attire_json : (Array.isArray(b.cast_attire) ? b.cast_attire : null);

            if (b.capture_current === true) {
                const [envRows] = await db.query('SELECT time_of_day, weather_summary, temperature_c, ambient_lighting FROM realm_environment WHERE realm_id = ? LIMIT 1', [rid]);
                if (!envObj && envRows[0]) envObj = envRows[0];

                const [cRows] = await db.query(
                    `SELECT e.entity_id, e.character_key, e.display_name,
                            MAX(CASE WHEN rel.predicate = 'currently_located_in' THEN rel.object_entity_id END) AS loc_id,
                            MAX(CASE WHEN rel.predicate = 'currently_located_in' THEN COALESCE(loc.display_name, rel.notes) END) AS loc_name,
                            MAX(CASE WHEN rel.predicate = 'currently_wearing' THEN rel.notes END) AS wearing_notes,
                            cas.outfit_id, cas.slots_json
                     FROM entities e
                     LEFT JOIN entity_relationships rel ON rel.subject_entity_id = e.entity_id
                       AND rel.predicate IN ('currently_located_in', 'currently_wearing')
                     LEFT JOIN entities loc ON loc.entity_id = rel.object_entity_id
                     LEFT JOIN character_attire_state cas ON cas.entity_id = e.entity_id
                     WHERE e.entity_type = 'character'
                       AND (e.home_realm_id = ? OR EXISTS (SELECT 1 FROM entity_realms er WHERE er.entity_id = e.entity_id AND er.realm_id = ?))
                     GROUP BY e.entity_id, e.character_key, e.display_name, cas.outfit_id, cas.slots_json
                     ORDER BY e.display_name ASC`,
                    [rid, rid],
                );
                if (!castArr) {
                    castArr = cRows.map(c => {
                        let wid = c.outfit_id ? Number(c.outfit_id) : null;
                        let attireText = c.wearing_notes || null;
                        if (!wid && c.wearing_notes && String(c.wearing_notes).startsWith('{')) {
                            try {
                                const parsed = JSON.parse(c.wearing_notes);
                                if (parsed.outfit_id) wid = Number(parsed.outfit_id);
                                if (parsed.outfit_name && !attireText) attireText = parsed.outfit_name;
                            } catch { /* ignore */ }
                        }
                        return {
                            entity_id: Number(c.entity_id),
                            character_key: c.character_key || null,
                            display_name: c.display_name,
                            wardrobe_id: wid,
                            attire_text: attireText,
                            location_entity_id: c.loc_id ? Number(c.loc_id) : null,
                            location_name: c.loc_name || null,
                        };
                    });
                }
                if (!locationName && castArr.length && castArr[0].location_name) {
                    locationName = castArr[0].location_name;
                    locationEntityId = castArr[0].location_entity_id || null;
                }
            }

            const loadoutId = b.loadout_id ? Number(b.loadout_id) : null;
            let savedId = loadoutId;
            if (loadoutId) {
                await db.query(
                    `UPDATE scene_loadouts SET name = ?, location_entity_id = ?, location_name = ?, environment_json = ?, cast_attire_json = ? WHERE loadout_id = ? AND realm_id = ?`,
                    [name, locationEntityId, locationName, JSON.stringify(envObj || {}), JSON.stringify(castArr || []), loadoutId, rid],
                );
            } else {
                const [ins] = await db.query(
                    `INSERT INTO scene_loadouts (realm_id, name, location_entity_id, location_name, environment_json, cast_attire_json) VALUES (?, ?, ?, ?, ?, ?)`,
                    [rid, name, locationEntityId, locationName, JSON.stringify(envObj || {}), JSON.stringify(castArr || [])],
                );
                savedId = Number(ins.insertId);
            }
            res.json({ ok: true, loadout: { loadout_id: savedId, realm_id: rid, name, location_entity_id: locationEntityId, location_name: locationName, environment: envObj || {}, cast_attire: castArr || [] } });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/scene-loadouts/:id/apply', async (req, res) => {
        const db = getPool();
        const conn = await db.getConnection();
        try {
            await ensurePhase8Schema(db);
            const loadoutId = Number(req.params.id);
            const forceLocked = req.body?.force_locked === true;
            const [rows] = await db.query('SELECT * FROM scene_loadouts WHERE loadout_id = ? LIMIT 1', [loadoutId]);
            if (!rows[0]) return res.status(404).json({ ok: false, error: 'Scene loadout not found' });

            const lo = rows[0];
            const rid = Number(lo.realm_id);
            const env = lo.environment_json ? JSON.parse(lo.environment_json) : {};
            const cast = lo.cast_attire_json ? JSON.parse(lo.cast_attire_json) : [];
            const entityIds = cast.map(c => Number(c.entity_id)).filter(n => n > 0);

            await captureTurnMutationSnapshot(db, {
                realmId: rid,
                summary: `Before Loadout: ${lo.name}`,
                entityIds,
            });

            await conn.beginTransaction();
            let updatedEnv = false;
            if (env && (env.time_of_day || env.weather_summary || env.ambient_lighting || env.temperature_c !== undefined)) {
                await conn.query(
                    `UPDATE realm_environment
                     SET time_of_day = COALESCE(?, time_of_day),
                         weather_summary = COALESCE(?, weather_summary),
                         ambient_lighting = COALESCE(?, ambient_lighting),
                         temperature_c = COALESCE(?, temperature_c)
                     WHERE realm_id = ?`,
                    [env.time_of_day || null, env.weather_summary || null, env.ambient_lighting || null, env.temperature_c ?? null, rid],
                );
                updatedEnv = true;
            }

            let updatedCast = 0;
            const skippedLocked = [];
            for (const c of cast) {
                const eid = Number(c.entity_id);
                if (!eid) continue;
                const [entRows] = await conn.query('SELECT locked_fields_json FROM entities WHERE entity_id = ? LIMIT 1', [eid]);
                let locked = {};
                if (entRows[0]?.locked_fields_json) {
                    try { locked = JSON.parse(entRows[0].locked_fields_json) || {}; } catch { locked = {}; }
                }

                const targetLocName = c.location_name || lo.location_name || null;
                const targetLocId = c.location_entity_id || lo.location_entity_id || null;
                if (targetLocName || targetLocId) {
                    if (!forceLocked && (locked.location || locked.currently_located_in)) {
                        skippedLocked.push({ entity_id: eid, display_name: c.display_name, field: 'location' });
                    } else {
                        await conn.query('DELETE FROM entity_relationships WHERE subject_entity_id = ? AND predicate = ?', [eid, 'currently_located_in']);
                        await conn.query(
                            'INSERT INTO entity_relationships (subject_entity_id, predicate, object_entity_id, notes) VALUES (?, ?, ?, ?)',
                            [eid, 'currently_located_in', targetLocId || eid, targetLocName],
                        );
                    }
                }

                if (c.wardrobe_id || c.attire_text) {
                    if (!forceLocked && (locked.attire || locked.currently_wearing || locked.wardrobe)) {
                        skippedLocked.push({ entity_id: eid, display_name: c.display_name, field: 'attire' });
                    } else {
                        const notesVal = c.wardrobe_id
                            ? JSON.stringify({ outfit_id: Number(c.wardrobe_id), outfit_name: c.attire_text || '' })
                            : String(c.attire_text || '');
                        await conn.query('DELETE FROM entity_relationships WHERE subject_entity_id = ? AND predicate = ?', [eid, 'currently_wearing']);
                        await conn.query(
                            'INSERT INTO entity_relationships (subject_entity_id, predicate, object_entity_id, notes) VALUES (?, ?, ?, ?)',
                            [eid, 'currently_wearing', eid, notesVal],
                        );
                        try {
                            await conn.query(
                                `INSERT INTO character_attire_state (entity_id, outfit_id, slots_json)
                                 VALUES (?, ?, ?)
                                 ON DUPLICATE KEY UPDATE outfit_id = VALUES(outfit_id), slots_json = VALUES(slots_json)`,
                                [eid, c.wardrobe_id ? Number(c.wardrobe_id) : null, JSON.stringify({ summary: c.attire_text || '' })],
                            );
                        } catch { /* optional */ }
                        if (c.wardrobe_id) {
                            try {
                                await conn.query('UPDATE character_sprite_sets SET is_active = 0 WHERE entity_id = ?', [eid]);
                                await conn.query('UPDATE character_sprite_sets SET is_active = 1 WHERE entity_id = ? AND wardrobe_id = ?', [eid, Number(c.wardrobe_id)]);
                            } catch { /* optional */ }
                        }
                    }
                }
                updatedCast++;
            }
            await conn.commit();
            res.json({ ok: true, applied: { loadout_id: loadoutId, name: lo.name, realm_id: rid, updatedEnv, updatedCast, skippedLocked } });
        } catch (err) {
            await conn.rollback();
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });

    router.delete('/scene-loadouts/:id', async (req, res) => {
        try {
            const db = getPool();
            await ensurePhase8Schema(db);
            const id = Number(req.params.id);
            const [del] = await db.query('DELETE FROM scene_loadouts WHERE loadout_id = ?', [id]);
            res.json({ ok: true, deletedId: id, deleted: Number(del.affectedRows || 0) });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/turn-undo/latest', async (req, res) => {
        try {
            const db = getPool();
            await ensurePhase8Schema(db);
            const rid = Number(req.query?.realm_id) || 1;
            const [rows] = await db.query(
                `SELECT snapshot_id, realm_id, chat_id, summary, snapshot_json, created_at
                 FROM turn_mutation_snapshots
                 WHERE realm_id = ? AND reverted = 0
                 ORDER BY snapshot_id DESC LIMIT 1`,
                [rid],
            );
            if (!rows[0]) return res.json({ ok: true, available: false, snapshot: null });
            let parsed = {};
            try { parsed = JSON.parse(rows[0].snapshot_json || '{}'); } catch { parsed = {}; }
            res.json({
                ok: true,
                available: true,
                snapshot: {
                    snapshot_id: Number(rows[0].snapshot_id),
                    realm_id: Number(rows[0].realm_id),
                    summary: rows[0].summary,
                    created_at: rows[0].created_at,
                    entityCount: Array.isArray(parsed.entityIds) ? parsed.entityIds.length : 0,
                    relationshipCount: Array.isArray(parsed.relationships) ? parsed.relationships.length : 0,
                },
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/turn-undo/revert', async (req, res) => {
        const db = getPool();
        const conn = await db.getConnection();
        try {
            await ensurePhase8Schema(db);
            const rid = Number(req.body?.realm_id) || 1;
            const reqSnapId = req.body?.snapshot_id ? Number(req.body.snapshot_id) : null;
            const [rows] = reqSnapId
                ? await db.query('SELECT * FROM turn_mutation_snapshots WHERE snapshot_id = ? AND reverted = 0 LIMIT 1', [reqSnapId])
                : await db.query('SELECT * FROM turn_mutation_snapshots WHERE realm_id = ? AND reverted = 0 ORDER BY snapshot_id DESC LIMIT 1', [rid]);
            if (!rows[0]) return res.status(404).json({ ok: false, error: 'No pending turn snapshot to undo' });

            const snapRow = rows[0];
            const snap = JSON.parse(snapRow.snapshot_json || '{}');
            await conn.beginTransaction();

            if (snap.environment) {
                const e = snap.environment;
                let dtVal = e.in_world_datetime || null;
                if (dtVal && typeof dtVal === 'string' && dtVal.includes('T')) {
                    const d = new Date(dtVal);
                    if (!Number.isNaN(d.getTime())) dtVal = d.toISOString().slice(0, 19).replace('T', ' ');
                }
                await conn.query(
                    `UPDATE realm_environment SET in_world_datetime = ?, time_of_day = ?, weather_summary = ?, temperature_c = ?, ambient_lighting = ? WHERE realm_id = ?`,
                    [dtVal, e.time_of_day, e.weather_summary, e.temperature_c, e.ambient_lighting, Number(snapRow.realm_id)],
                );
            }

            const eIds = Array.isArray(snap.entityIds) ? snap.entityIds.map(Number).filter(n => n > 0) : [];
            if (eIds.length) {
                const ph = eIds.map(() => '?').join(',');
                await conn.query(
                    `DELETE FROM entity_relationships WHERE subject_entity_id IN (${ph}) AND predicate IN ('currently_located_in', 'currently_wearing', 'status')`,
                    eIds,
                );
                for (const rel of (snap.relationships || [])) {
                    await conn.query(
                        `INSERT INTO entity_relationships (subject_entity_id, predicate, object_entity_id, notes) VALUES (?, ?, ?, ?)`,
                        [rel.subject_entity_id, rel.predicate, rel.object_entity_id, rel.notes],
                    );
                }
                for (const att of (snap.attireState || [])) {
                    try {
                        await conn.query(
                            `INSERT INTO character_attire_state (entity_id, outfit_id, slots_json)
                             VALUES (?, ?, ?)
                             ON DUPLICATE KEY UPDATE outfit_id = VALUES(outfit_id), slots_json = VALUES(slots_json)`,
                            [att.entity_id, att.outfit_id ?? null, att.slots_json || '{}'],
                        );
                    } catch { /* optional */ }
                }
            }

            let deletedFragments = 0;
            const newFrags = Array.isArray(snap.newFragmentIds) ? snap.newFragmentIds.map(Number).filter(n => n > 0) : [];
            if (newFrags.length) {
                const [del] = await conn.query(
                    `DELETE FROM lore_fragments WHERE fragment_id IN (${newFrags.map(() => '?').join(',')})`,
                    newFrags,
                );
                deletedFragments = Number(del.affectedRows || 0);
            }

            await conn.query('UPDATE turn_mutation_snapshots SET reverted = 1 WHERE snapshot_id = ?', [snapRow.snapshot_id]);
            await conn.commit();
            res.json({
                ok: true,
                revertedSnapshotId: Number(snapRow.snapshot_id),
                summary: snapRow.summary,
                restoredEntities: eIds.length,
                deletedFragments,
            });
        } catch (err) {
            await conn.rollback();
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });

    router.post('/continuity/check', async (req, res) => {
        try {
            const db = getPool();
            const rid = Number(req.body?.realm_id) || 1;
            const text = String(req.body?.text || '');
            if (!text.trim()) return res.json({ ok: true, conflicts: [] });

            const [chars] = await db.query(
                `SELECT e.entity_id, e.display_name,
                        MAX(CASE WHEN rel.predicate = 'currently_located_in' THEN COALESCE(loc.display_name, rel.notes) END) AS db_location,
                        MAX(CASE WHEN rel.predicate = 'currently_wearing' THEN rel.notes END) AS db_attire
                 FROM entities e
                 LEFT JOIN entity_relationships rel ON rel.subject_entity_id = e.entity_id
                   AND rel.predicate IN ('currently_located_in', 'currently_wearing')
                 LEFT JOIN entities loc ON loc.entity_id = rel.object_entity_id
                 WHERE e.entity_type = 'character'
                   AND (e.home_realm_id = ? OR EXISTS (SELECT 1 FROM entity_realms er WHERE er.entity_id = e.entity_id AND er.realm_id = ?))
                 GROUP BY e.entity_id, e.display_name`,
                [rid, rid],
            );
            const [locs] = await db.query(
                `SELECT entity_id, display_name FROM entities WHERE entity_type = 'location' AND home_realm_id = ?`,
                [rid],
            );

            const conflicts = [];
            for (const ch of chars) {
                const firstWord = String(ch.display_name || '').split(/\s+/)[0];
                if (!firstWord || firstWord.length < 3) continue;
                const charRx = new RegExp(`\\b${firstWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
                if (!charRx.test(text)) continue;

                // Location mismatch check
                for (const loc of locs) {
                    const locName = String(loc.display_name || '').trim();
                    if (!locName || locName.length < 4) continue;
                    if (ch.db_location && ch.db_location.toLowerCase() === locName.toLowerCase()) continue;
                    const locCueRx = new RegExp(`(?:in|at|entered|inside|to)\\s+(?:the\\s+)?${locName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
                    if (locCueRx.test(text)) {
                        conflicts.push({
                            type: 'location',
                            entity_id: Number(ch.entity_id),
                            display_name: ch.display_name,
                            db_value: ch.db_location || 'Unset',
                            narrative_value: locName,
                            location_entity_id: Number(loc.entity_id),
                            message: `${ch.display_name} appears in "${locName}" in narrative, but DB location is "${ch.db_location || 'Unset'}".`,
                        });
                        break;
                    }
                }
            }

            res.json({ ok: true, conflicts: conflicts.slice(0, 5) });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/continuity/sync', async (req, res) => {
        const db = getPool();
        const conn = await db.getConnection();
        try {
            const rid = Number(req.body?.realm_id) || 1;
            const conflicts = Array.isArray(req.body?.conflicts) ? req.body.conflicts : [];
            if (!conflicts.length) return res.json({ ok: true, synced: 0 });

            const eIds = [...new Set(conflicts.map(c => Number(c.entity_id)).filter(n => n > 0))];
            await captureTurnMutationSnapshot(db, {
                realmId: rid,
                summary: `Before Continuity Sync (${conflicts.length} update(s))`,
                entityIds: eIds,
            });

            await conn.beginTransaction();
            let synced = 0;
            for (const c of conflicts) {
                const eid = Number(c.entity_id);
                if (!eid) continue;
                if (c.type === 'location' && c.narrative_value) {
                    await conn.query('DELETE FROM entity_relationships WHERE subject_entity_id = ? AND predicate = ?', [eid, 'currently_located_in']);
                    await conn.query(
                        'INSERT INTO entity_relationships (subject_entity_id, predicate, object_entity_id, notes) VALUES (?, ?, ?, ?)',
                        [eid, 'currently_located_in', Number(c.location_entity_id) || eid, String(c.narrative_value).slice(0, 191)],
                    );
                    synced++;
                }
            }
            await conn.commit();
            res.json({ ok: true, synced });
        } catch (err) {
            await conn.rollback();
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });

    // ==================== PHASE 9: RELATIONSHIP GAUGES, FOG OF WAR & PACING ====================
    router.get('/relationships/gauges', async (req, res) => {
        try {
            const db = getPool();
            await ensurePhase9Schema(db);
            const rid = Number(req.query.realm_id) || 1;
            const eid = req.query.entity_id ? Number(req.query.entity_id) : null;
            let sql = `
                SELECT g.*, ea.display_name AS entity_a_name, eb.display_name AS entity_b_name
                FROM character_relationship_gauges g
                JOIN entities ea ON ea.entity_id = g.entity_a_id
                JOIN entities eb ON eb.entity_id = g.entity_b_id
                WHERE g.realm_id = ?`;
            const params = [rid];
            if (eid) {
                sql += ' AND (g.entity_a_id = ? OR g.entity_b_id = ?)';
                params.push(eid, eid);
            }
            sql += ' ORDER BY g.updated_at DESC, g.gauge_id DESC';
            const [rows] = await db.query(sql, params);
            res.json({ ok: true, realm_id: rid, gauges: rows });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/relationships/gauges', async (req, res) => {
        try {
            const db = getPool();
            await ensurePhase9Schema(db);
            const b = req.body || {};
            const rid = Number(b.realm_id) || 1;
            const id1 = Number(b.entity_a_id);
            const id2 = Number(b.entity_b_id);
            if (!id1 || !id2 || id1 === id2) {
                return res.status(400).json({ ok: false, error: 'Two distinct entity IDs are required' });
            }
            const aId = Math.min(id1, id2);
            const bId = Math.max(id1, id2);
            const clamp = (v, min, max) => Math.max(min, Math.min(max, Math.round(Number(v) || 0)));

            const [existing] = await db.query(
                'SELECT * FROM character_relationship_gauges WHERE realm_id = ? AND entity_a_id = ? AND entity_b_id = ? LIMIT 1',
                [rid, aId, bId],
            );
            const prev = existing[0] || { trust: 0, tension: 0, affinity: 0, dynamic_label: null };
            const isDelta = b.delta === true;

            const trust = b.trust !== undefined
                ? clamp(isDelta ? Number(prev.trust) + Number(b.trust) : b.trust, -100, 100)
                : Number(prev.trust);
            const tension = b.tension !== undefined
                ? clamp(isDelta ? Number(prev.tension) + Number(b.tension) : b.tension, 0, 100)
                : Number(prev.tension);
            const affinity = b.affinity !== undefined
                ? clamp(isDelta ? Number(prev.affinity) + Number(b.affinity) : b.affinity, -100, 100)
                : Number(prev.affinity);
            const dynamicLabel = b.dynamic_label !== undefined
                ? (b.dynamic_label ? String(b.dynamic_label).trim().slice(0, 160) : null)
                : prev.dynamic_label;

            await db.query(
                `INSERT INTO character_relationship_gauges (realm_id, entity_a_id, entity_b_id, trust, tension, affinity, dynamic_label)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE trust = VALUES(trust), tension = VALUES(tension), affinity = VALUES(affinity), dynamic_label = VALUES(dynamic_label)`,
                [rid, aId, bId, trust, tension, affinity, dynamicLabel],
            );
            const [savedRows] = await db.query(
                `SELECT g.*, ea.display_name AS entity_a_name, eb.display_name AS entity_b_name
                 FROM character_relationship_gauges g
                 JOIN entities ea ON ea.entity_id = g.entity_a_id
                 JOIN entities eb ON eb.entity_id = g.entity_b_id
                 WHERE g.realm_id = ? AND g.entity_a_id = ? AND g.entity_b_id = ? LIMIT 1`,
                [rid, aId, bId],
            );
            res.json({ ok: true, gauge: savedRows[0] || null });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.delete('/relationships/gauges/:id', async (req, res) => {
        try {
            const db = getPool();
            await ensurePhase9Schema(db);
            const gid = Number(req.params.id);
            if (!gid) return res.status(400).json({ ok: false, error: 'Invalid gauge_id' });
            await db.query('DELETE FROM character_relationship_gauges WHERE gauge_id = ?', [gid]);
            res.json({ ok: true, deleted_id: gid });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/fragments/:id/knowledge-access', async (req, res) => {
        try {
            const db = getPool();
            await ensurePhase9Schema(db);
            const fid = Number(req.params.id);
            if (!fid) return res.status(400).json({ ok: false, error: 'Invalid fragment_id' });
            const scopeRaw = String(req.body?.visibility_scope || 'public').toLowerCase();
            const scope = ['public', 'witnessed', 'secret'].includes(scopeRaw) ? scopeRaw : 'public';
            const ids = Array.isArray(req.body?.known_by_entity_ids)
                ? Array.from(new Set(req.body.known_by_entity_ids.map(Number).filter(n => n > 0)))
                : [];
            const knownJson = scope === 'public' && ids.length === 0 ? null : JSON.stringify(ids);
            await db.query(
                'UPDATE lore_fragments SET visibility_scope = ?, known_by_json = ? WHERE fragment_id = ?',
                [scope, knownJson, fid],
            );
            res.json({ ok: true, fragment_id: fid, visibility_scope: scope, known_by_entity_ids: ids });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/knowledge/matrix', async (req, res) => {
        try {
            const db = getPool();
            await ensurePhase9Schema(db);
            const rid = Number(req.query.realm_id) || 1;
            const [chars] = await db.query(
                `SELECT entity_id, display_name, character_key
                 FROM entities
                 WHERE entity_type = 'character'
                   AND (home_realm_id = ? OR EXISTS (SELECT 1 FROM entity_realms er WHERE er.entity_id = entities.entity_id AND er.realm_id = ?))
                 ORDER BY display_name ASC`,
                [rid, rid],
            );
            const [frags] = await db.query(
                `SELECT fragment_id, title, fragment_type, visibility_scope, known_by_json, witnessed_by_json
                 FROM lore_fragments
                 WHERE realm_id = ? AND is_active = 1 AND (visibility_scope <> 'public' OR known_by_json IS NOT NULL OR witnessed_by_json IS NOT NULL)
                 ORDER BY fragment_id DESC LIMIT 60`,
                [rid],
            );
            const items = frags.map(f => {
                let knownIds = [];
                try {
                    const p = typeof f.known_by_json === 'string' ? JSON.parse(f.known_by_json) : f.known_by_json;
                    if (Array.isArray(p)) knownIds = p.map(Number).filter(n => n > 0);
                } catch { /* ignore */ }
                const knownSet = new Set(knownIds);
                const knownNames = chars.filter(c => knownSet.has(Number(c.entity_id))).map(c => c.display_name);
                const unawareNames = chars.filter(c => !knownSet.has(Number(c.entity_id))).map(c => c.display_name);
                return {
                    fragment_id: Number(f.fragment_id),
                    title: f.title,
                    fragment_type: f.fragment_type,
                    visibility_scope: f.visibility_scope || 'public',
                    known_by_entity_ids: knownIds,
                    known_by_names: knownNames,
                    unaware_names: unawareNames,
                };
            });
            res.json({ ok: true, realm_id: rid, characters: chars, fragments: items });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/pacing/status', async (req, res) => {
        try {
            const db = getPool();
            const cfg = await getNexcoreConfig(db);
            const rid = Number(req.query.realm_id) || 1;
            const st = getPacingState(rid);
            const threshold = Math.max(1, Number(cfg.pacingTurnThreshold) || 6);
            const enabled = Boolean(cfg.pacingNudgesEnabled);
            const style = String(cfg.pacingStyle || 'balanced');
            const nudgeDue = (enabled && st.turnsInBeat >= threshold) || Boolean(st.manualNudge);
            res.json({
                ok: true,
                realm_id: rid,
                turns_in_beat: st.turnsInBeat,
                last_location: st.lastLocation,
                threshold,
                enabled,
                style,
                nudge_due: nudgeDue,
                pending_nudge: nudgeDue ? buildPacingCueText(style, st.turnsInBeat, st.lastLocation) : null,
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/pacing/status', async (req, res) => {
        try {
            const db = getPool();
            const cfg = await getNexcoreConfig(db);
            const b = req.body || {};
            const rid = Number(b.realm_id) || 1;
            const action = String(b.action || 'status').toLowerCase();
            const st = getPacingState(rid);
            if (b.location !== undefined) st.lastLocation = b.location ? String(b.location).slice(0, 160) : null;

            if (action === 'reset') {
                st.turnsInBeat = 0;
                st.manualNudge = false;
            } else if (action === 'nudge') {
                st.manualNudge = true;
                st.lastNudgeAt = new Date().toISOString();
            } else if (action === 'increment') {
                st.turnsInBeat += 1;
            }
            const threshold = Math.max(1, Number(cfg.pacingTurnThreshold) || 6);
            const enabled = Boolean(cfg.pacingNudgesEnabled);
            const style = String(cfg.pacingStyle || 'balanced');
            const nudgeDue = (enabled && st.turnsInBeat >= threshold) || Boolean(st.manualNudge);
            res.json({
                ok: true,
                realm_id: rid,
                turns_in_beat: st.turnsInBeat,
                last_location: st.lastLocation,
                threshold,
                enabled,
                style,
                nudge_due: nudgeDue,
                pending_nudge: nudgeDue ? buildPacingCueText(style, st.turnsInBeat, st.lastLocation) : null,
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/health', async (_req, res) => {
        try {
            const db = getPool();
            await db.query('SELECT 1');
            const driver = detectDbDriver();
            res.json({
                ok: true,
                driver,
                driverLabel: driver === 'sqlite' ? 'SQLite Local' : 'MariaDB 10.11',
                host: driver === 'sqlite' ? 'local-file' : (process.env.DB_HOST || '127.0.0.1'),
                port: driver === 'sqlite' ? 0 : Number(process.env.DB_PORT || 3306),
                database: driver === 'sqlite' ? 'nexcore.sqlite' : (process.env.DB_NAME || 'sillytavern_lore'),
                devMode: IS_DEV_MODE,
                pluginVersion: NEXCORE_PLUGIN_VERSION,
            });
        } catch (err) {
            console.error('[nexcore] Health check failed:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/logs', (req, res) => {
        const sinceId = Number(req.query.sinceId || 0);
        const rawLimit = Number(req.query.limit || 200);
        const limit = Math.max(1, Math.min(MAX_LOG_LINES, Number.isFinite(rawLimit) ? rawLimit : 200));
        const filter = String(req.query.filter || 'all').trim().toLowerCase();

        let filtered = LOG_BUFFER;
        if (filter === 'lodge-lore') {
            filtered = filtered.filter(e => e.source === 'lodge-lore');
        } else if (filter === 'errors') {
            filtered = filtered.filter(e => e.level === 'ERROR' || e.level === 'WARN');
        }

        if (Number.isFinite(sinceId) && sinceId > 0) {
            filtered = filtered.filter(e => e.id > sinceId);
        }

        const lines = filtered.slice(-limit);
        const latestId = LOG_BUFFER.length > 0 ? LOG_BUFFER[LOG_BUFFER.length - 1].id : logSeq;
        res.json({
            ok: true,
            port: process.env.PORT || 'active',
            debugLogging: consoleDebugLoggingEnabled,
            lines,
            latestId,
        });
    });

    router.get('/logs/debug', (_req, res) => {
        res.json({ ok: true, enabled: consoleDebugLoggingEnabled });
    });

    router.post('/logs/debug', async (req, res) => {
        if (typeof req.body?.enabled === 'boolean') {
            consoleDebugLoggingEnabled = req.body.enabled;
            await savePersistedDebugSetting(getPool(), 'console_debug_logging', consoleDebugLoggingEnabled);
            console.log(`[nexcore] Verbose turn console logging ${consoleDebugLoggingEnabled ? 'ENABLED' : 'DISABLED'} (persisted to MariaDB)`);
        }
        res.json({ ok: true, enabled: consoleDebugLoggingEnabled });
    });

    router.post('/logs/clear', (_req, res) => {
        LOG_BUFFER.length = 0;
        res.json({ ok: true });
    });

    router.get('/authors-notes', async (_req, res) => {
        try {
            const db = getPool();
            await ensureLoreSettingsTable(db);
            const [rows] = await db.query(
                `SELECT n.note_id, n.title, n.content, n.realm_id, COALESCE(r.realm_name, 'All Realms (Global)') AS realm_name,
                        n.injection_depth, n.sort_order, n.is_enabled, n.updated_at
                 FROM lodge_authors_notes n
                 LEFT JOIN realms r ON r.realm_id = n.realm_id
                 ORDER BY n.sort_order ASC, n.note_id ASC`,
            );
            res.json({ ok: true, notes: rows });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/authors-notes', async (req, res) => {
        try {
            const db = getPool();
            await ensureLoreSettingsTable(db);
            const noteId = req.body?.note_id ? Number(req.body.note_id) : null;
            const title = String(req.body?.title || '').trim().slice(0, 120);
            const content = String(req.body?.content || '').trim();
            const realmId = Number.isFinite(Number(req.body?.realm_id)) ? Number(req.body.realm_id) : 6;
            const injectionDepth = Math.max(0, Math.min(100, Number(req.body?.injection_depth ?? 1) || 0));
            const sortOrder = Number.isFinite(Number(req.body?.sort_order)) ? Number(req.body.sort_order) : 10;
            const isEnabled = req.body?.is_enabled === false || req.body?.is_enabled === 0 ? 0 : 1;

            if (!title || !content) {
                return res.status(400).json({ ok: false, error: 'title and content are required.' });
            }

            let savedId = noteId;
            if (noteId) {
                await db.query(
                    `UPDATE lodge_authors_notes
                     SET title = ?, content = ?, realm_id = ?, injection_depth = ?, sort_order = ?, is_enabled = ?
                     WHERE note_id = ?`,
                    [title, content, realmId, injectionDepth, sortOrder, isEnabled, noteId],
                );
            } else {
                const [ins] = await db.query(
                    `INSERT INTO lodge_authors_notes (title, content, realm_id, injection_depth, sort_order, is_enabled)
                     VALUES (?, ?, ?, ?, ?, ?)`,
                    [title, content, realmId, injectionDepth, sortOrder, isEnabled],
                );
                savedId = ins.insertId;
            }
            const [rows] = await db.query('SELECT * FROM lodge_authors_notes WHERE note_id = ?', [savedId]);
            res.json({ ok: true, note: rows[0] || null });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/authors-notes/toggle', async (req, res) => {
        try {
            const db = getPool();
            const noteId = Number(req.body?.note_id || 0);
            if (!noteId) return res.status(400).json({ ok: false, error: 'note_id is required.' });
            if (typeof req.body?.is_enabled === 'boolean' || req.body?.is_enabled === 0 || req.body?.is_enabled === 1) {
                const val = req.body.is_enabled ? 1 : 0;
                await db.query('UPDATE lodge_authors_notes SET is_enabled = ? WHERE note_id = ?', [val, noteId]);
            } else {
                await db.query('UPDATE lodge_authors_notes SET is_enabled = 1 - is_enabled WHERE note_id = ?', [noteId]);
            }
            const [rows] = await db.query('SELECT note_id, is_enabled FROM lodge_authors_notes WHERE note_id = ?', [noteId]);
            res.json({ ok: true, note: rows[0] || null });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.delete('/authors-notes/:id', async (req, res) => {
        try {
            const db = getPool();
            const noteId = Number(req.params.id || 0);
            if (!noteId) return res.status(400).json({ ok: false, error: 'Invalid note id.' });
            await db.query('DELETE FROM lodge_authors_notes WHERE note_id = ?', [noteId]);
            res.json({ ok: true, deletedId: noteId });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/somatic-settings', async (_req, res) => {
        try {
            const db = getPool();
            await loadPersistedDebugSettings(db);
            res.json({ ok: true, enabled: somaticTrackingEnabled, prompt: somaticTrackingPrompt });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/somatic-settings', async (req, res) => {
        try {
            const db = getPool();
            if (typeof req.body?.enabled === 'boolean') {
                somaticTrackingEnabled = req.body.enabled;
                await savePersistedDebugSetting(db, 'somatic_tracking_enabled', somaticTrackingEnabled);
            }
            if (typeof req.body?.prompt === 'string' && req.body.prompt.trim()) {
                somaticTrackingPrompt = req.body.prompt.trim();
                await savePersistedDebugSetting(db, 'somatic_tracking_prompt', somaticTrackingPrompt);
            }
            res.json({ ok: true, enabled: somaticTrackingEnabled, prompt: somaticTrackingPrompt });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/prompt-log-settings', async (_req, res) => {
        try {
            const db = getPool();
            await loadPersistedDebugSettings(db);
            res.json({ ok: true, enabled: logPromptsToConsoleEnabled });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/prompt-log-settings', async (req, res) => {
        try {
            const db = getPool();
            if (typeof req.body?.enabled === 'boolean') {
                logPromptsToConsoleEnabled = req.body.enabled;
                await savePersistedDebugSetting(db, 'log_prompts_to_console', logPromptsToConsoleEnabled);
                console.log(`[nexcore] Log prompts to console ${logPromptsToConsoleEnabled ? 'ENABLED' : 'DISABLED'} (persisted to MariaDB)`);
            }
            res.json({ ok: true, enabled: logPromptsToConsoleEnabled });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    function resolveActivePort(req) {
        const sockPort = Number(req?.socket?.localPort || 0);
        if (sockPort === 8011 || sockPort === 8012 || sockPort === 8013) return sockPort;
        const envPort = Number(process.env.PORT || 0);
        if (envPort === 8011 || envPort === 8012 || envPort === 8013) return envPort;
        const cwdLower = process.cwd().toLowerCase();
        if (cwdLower.includes('sillytavern3')) return 8013;
        return cwdLower.includes('sillytavern2') ? 8012 : 8011;
    }

    router.post('/server/restart', (req, res) => {
        const activePort = resolveActivePort(req);
        const target = String(req.body?.target || 'current').trim().toLowerCase();

        let ports;
        if (target === 'both') {
            ports = [8011, 8012];
        } else if (target === 'all') {
            ports = [8011, 8012, 8013];
        } else if (target === '8011' || target === '8012' || target === '8013') {
            ports = [Number(target)];
        } else {
            ports = [activePort];
        }

        const helperPath = path.join(__dirname, 'restart_helper.cjs');
        if (!fs.existsSync(helperPath)) {
            return res.status(500).json({ ok: false, error: `Restart helper missing: ${helperPath}` });
        }
        if (process.platform !== 'win32') {
            const pm2Bin = ['/usr/local/bin/pm2', '/usr/bin/pm2'].find(p => fs.existsSync(p));
            if (!pm2Bin) {
                return res.status(500).json({ ok: false, error: 'pm2 binary not found at /usr/local/bin/pm2 or /usr/bin/pm2' });
            }
        }

        console.log(`[nexcore] POST /server/restart -> target=${target}, ports=${ports.join(',')}, mode=${process.platform === 'win32' ? 'windows-helper' : 'pm2'}`);

        try {
            const child = spawn(process.execPath, [helperPath, ...ports.map(String)], {
                detached: true,
                stdio: 'ignore',
                windowsHide: true,
            });
            child.on('error', (err) => {
                console.error('[nexcore] Restart helper spawn error:', err);
            });
            child.unref();
        } catch (err) {
            console.error('[nexcore] Failed spawning restart helper:', err);
            return res.status(500).json({ ok: false, error: err.message });
        }

        res.json({
            ok: true,
            activePort,
            restarting: ports,
            message: `Restart sequence initiated for port(s): ${ports.join(', ')}`,
        });
    });

    let cachedDirectorBoothRealmId = null;
    async function resolveDirectorBoothRealmId(db) {
        if (cachedDirectorBoothRealmId) return cachedDirectorBoothRealmId;
        const [rows] = await db.query(`SELECT realm_id FROM realms WHERE realm_slug = 'Director_Booth' LIMIT 1`);
        if (rows[0]?.realm_id) {
            cachedDirectorBoothRealmId = Number(rows[0].realm_id);
        }
        return cachedDirectorBoothRealmId;
    }

    function isDirectorBoothMode(req) {
        if (resolveActivePort(req) === 8012) return true;
        if (req.body?.includeDirectorBooth === true || req.query?.includeDirectorBooth === '1') return true;
        return false;
    }

    let cachedRealmsList = null;
    let cachedRealmsAt = 0;
    async function getCanonicalRealmsList(db) {
        const now = Date.now();
        if (cachedRealmsList && now - cachedRealmsAt < 60000) return cachedRealmsList;
        const [rows] = await db.query('SELECT realm_id, realm_slug, realm_name FROM realms WHERE is_active = 1 ORDER BY realm_id ASC');
        cachedRealmsList = rows || [];
        cachedRealmsAt = now;
        return cachedRealmsList;
    }

    /**
     * Resolve sub-locations, group chat names, story arcs, and character/entity affiliations
     * to their canonical parent Estate in `realms`.
     */
    async function resolveCanonicalEstate(db, ctx = {}) {
        const realms = await getCanonicalRealmsList(db);
        const byId = new Map(realms.map(r => [Number(r.realm_id), r]));
        const bySlug = new Map(realms.map(r => [String(r.realm_slug || '').toLowerCase(), r]));
        const byName = new Map(realms.map(r => [String(r.realm_name || '').toLowerCase(), r]));

        const rawId = Number(ctx.realm_id);
        if (Number.isInteger(rawId) && rawId > 0 && byId.has(rawId)) {
            return byId.get(rawId);
        }

        const explicitCandidates = [ctx.realm, ctx.realm_name, ctx.estate]
            .map(v => String(v || '').trim())
            .filter(v => v && !/^global(\s*\/\s*unassigned)?$/i.test(v) && !/^unassigned$/i.test(v) && !/^auto(-detect)?$/i.test(v));

        for (const cand of explicitCandidates) {
            const lc = cand.toLowerCase();
            if (lc === 'director_booth' && bySlug.has('director_booth')) return bySlug.get('director_booth');
            if (bySlug.has(lc)) return bySlug.get(lc);
            if (byName.has(lc)) return byName.get(lc);
        }

        if (ctx.req && resolveActivePort(ctx.req) === 8012 && !ctx.realm_id && explicitCandidates.length === 0) {
            if (bySlug.has('director_booth')) return bySlug.get('director_booth');
        }

        const listStr = (v) => (Array.isArray(v) ? v.join(' ') : String(v || ''));
        const locationHay = [
            ...explicitCandidates,
            ctx.story_arc,
            ctx.source_chat,
            ctx.chat_name,
        ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();

        if (locationHay) {
            for (const [slug, r] of bySlug.entries()) {
                if (slug !== 'all' && slug !== 'default_world' && locationHay.includes(String(r.realm_name || '').toLowerCase())) {
                    return r;
                }
            }
        }

        const hay = [
            locationHay,
            ctx.title,
            listStr(ctx.trigger_keys),
            listStr(ctx.participants),
            String(ctx.content || '').slice(0, 1500),
        ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();

        if (!hay) return null;

        for (const [slug, r] of bySlug.entries()) {
            if (slug !== 'all' && slug !== 'default_world' && hay.includes(String(r.realm_name || '').toLowerCase())) {
                return r;
            }
        }

        return null;
    }

    function buildProactiveAgencyDirective({ proactiveMode = 'balanced', characterAgenda = '', recentMessages = [], activeNames = [], sceneText = '' }) {
        const mode = String(proactiveMode || 'balanced').trim().toLowerCase();
        if (mode === 'off' || mode === 'false' || mode === '0') {
            return '';
        }

        const msgs = Array.isArray(recentMessages) ? recentMessages.slice(-4) : [];
        const aiMsgs = msgs.filter(m => m && !m.is_user && String(m.text || '').trim());
        const combinedRecent = msgs.map(m => String(m?.text || '')).join('\n');
        const analysisText = `${combinedRecent}\n${String(sceneText || '').slice(0, 2500)}`.toLowerCase();

        // Detect stalled momentum (trailing questions, deferential waiting, or short passive turns)
        let stalledMomentum = false;
        if (aiMsgs.length > 0) {
            const lastAi = String(aiMsgs[aiMsgs.length - 1].text || '').trim();
            const endsWithQuestion = /\?\s*["”'*\u201d]*$/.test(lastAi);
            const passivePhrases = /\b(what would you like|tell me what|awaiting your|at your command|as you wish|let me know|if you want|waiting for you|what do you say|shall i)\b/i.test(lastAi);
            if (endsWithQuestion || passivePhrases || lastAi.length < 180) {
                stalledMomentum = true;
            }
        }

        // Detect intimate / romantic / D/s scene tone
        const intimateTone = /\b(kiss|touch|breath|skin|thigh|hip|waist|neck|lip|lips|bed|kneel|collar|submit|surrender|obey|mistress|madame|dominant|submissive|desire|heat|shiver|moan|undress|lingerie|bare|pulse|intimate|caress|straddle|arch)\b/i.test(analysisText);

        // Role dynamic detection
        const domCue = isStaffParticipant(activeNames) || /\b(mistress|madame|matron|dominant|take control|command|instruct)\b/i.test(analysisText);
        const subCue = /\b(submissive|eager to please|yield|surrender|kneel|annie|obey)\b/i.test(analysisText);

        const lines = [
            '[INTERNAL AGENCY & SCENE MOMENTUM]',
            '- Take genuine physical, emotional, and verbal initiative—never lie passive ("dead fish"), mirror the user without adding your own action, or wait for step-by-step choreography.',
            '- Ban passive "mirror-and-wait" endings: every turn must advance physical proximity, sensory detail, or emotional momentum by at least half a step.',
        ];

        if (domCue && !subCue) {
            lines.push('- Role Dynamic (Leading): Exercise decisive control, set the pace, and initiate unprompted physical or verbal escalation.');
        } else if (subCue && !domCue) {
            lines.push('- Role Dynamic (Receptive/Eager): Be actively, eagerly participatory—initiate teasing touches, shift closer, voice desire, and drive momentum through responsive/yielding initiative rather than waiting passively.');
        } else {
            lines.push('- Role Dynamic (Mutual): Match and escalate chemistry with unprompted physical closeness, tactile detail, and bold verbal drive.');
        }

        if (stalledMomentum) {
            lines.push('- Momentum Recovery: Recent turns stalled or deferred to the user. Break the passivity now—make the first physical move, close the distance, or speak with clear intent instead of ending on a passive question.');
        }
        if (intimateTone) {
            lines.push('- Intimate/Sensory Escalation: Lean into unprompted tactile, vocal, and breath-level initiative—guide hands, shift posture, whisper, or deepen contact naturally.');
        }
        if (mode === 'bold' || mode === 'high') {
            lines.push('- High Initiative Mode: Be unmistakably proactive and decisive. Commit to bold physical and verbal beats and drive the scene forward without hesitation.');
        }

        const cleanAgenda = String(characterAgenda || '').replace(/\s+/g, ' ').trim().slice(0, 400);
        if (cleanAgenda) {
            lines.push(`- Private Character Agenda (Internal Drive — never quote verbatim): Actively pursue this intent: "${cleanAgenda}"`);
        }

        return lines.join('\n');
    }

    async function resolveDirectorRealm(db, realmRaw) {
        const clean = String(realmRaw || '').replace(/[?.!"']+$/g, '').trim();
        if (!clean) return null;
        const lower = clean.toLowerCase();
        const [realms] = await db.query('SELECT realm_id, realm_slug, realm_name FROM realms');
        return realms.find(r =>
            String(r.realm_id) === clean
            || String(r.realm_slug || '').toLowerCase() === lower
            || String(r.realm_name || '').toLowerCase() === lower
            || String(r.realm_name || '').toLowerCase().includes(lower)
            || lower.includes(String(r.realm_slug || '').toLowerCase()),
        ) || null;
    }

    async function executeDirectorQuery(db, { action, realm, estate, name, query, id, fragment_id, limit, offset, include_meta, allow_cross_realm }, { allowDirectorBooth = false } = {}) {
        const act = String(action || '').trim().toLowerCase();
        const cleanName = String(name || '').replace(/[?.!"']+$/g, '').trim();
        const cleanQuery = String(query || '').replace(/[?.!"']+$/g, '').trim();
        const rawRealm = String(realm ?? estate ?? '').replace(/[?.!"']+$/g, '').trim();
        const isAllRealms = !rawRealm || rawRealm.toLowerCase() === 'all' || rawRealm.toLowerCase() === 'all realms';
        const matchedRealm = isAllRealms ? null : await resolveDirectorRealm(db, rawRealm);
        const realmId = matchedRealm ? Number(matchedRealm.realm_id) : null;
        const realmLabel = matchedRealm ? `${matchedRealm.realm_name} (#${realmId})` : (isAllRealms ? 'All Realms' : rawRealm);
        const requestedLimit = Math.min(500, Math.max(1, Number(limit) || 250));
        const requestedOffset = Math.max(0, Number(offset) || 0);
        const includeMeta = include_meta === true
            || String(include_meta || '').toLowerCase() === 'true'
            || rawRealm.toLowerCase() === 'director_booth'
            || (matchedRealm && String(matchedRealm.realm_slug || '').toLowerCase() === 'director_booth');

        const lines = [];
        let rows = [];

        if (act === 'roster') {
            const realmCond = realmId
                ? 'AND (e.home_realm_id = ? OR EXISTS (SELECT 1 FROM entity_realms er WHERE er.entity_id = e.entity_id AND er.realm_id = ?))'
                : '';
            const metaCond = includeMeta
                ? ''
                : "AND (e.home_realm_id IS NULL OR e.home_realm_id <> 5) AND NOT EXISTS (SELECT 1 FROM realms rm WHERE rm.realm_id = e.home_realm_id AND LOWER(rm.realm_slug) = 'director_booth')";
            const params = realmId ? [realmId, realmId, requestedLimit, requestedOffset] : [requestedLimit, requestedOffset];
            const [rRows] = await db.query(
                `SELECT
                   e.entity_id,
                   e.display_name,
                   e.character_key,
                   SUBSTR(COALESCE(e.summary, ''), 1, 120) AS bio_snippet,
                   MAX(CASE WHEN rel.predicate = 'currently_located_in' THEN COALESCE(loc.display_name, rel.notes) END) AS location,
                   MAX(CASE WHEN rel.predicate = 'assigned_to' THEN rel.notes END) AS role_assigned,
                   MAX(CASE WHEN rel.predicate = 'currently_wearing' THEN COALESCE(wo.outfit_name, rel.notes) END) AS wearing
                 FROM entities e
                 LEFT JOIN entity_relationships rel ON rel.subject_entity_id = e.entity_id
                   AND rel.predicate IN ('currently_located_in', 'assigned_to', 'currently_wearing')
                 LEFT JOIN entities loc ON loc.entity_id = rel.object_entity_id
                 LEFT JOIN wardrobe_outfits wo ON rel.predicate = 'currently_wearing' AND rel.notes LIKE 'outfit:%'
                   AND wo.outfit_id = CAST(SUBSTRING_INDEX(rel.notes, ':', -1) AS UNSIGNED)
                 WHERE e.entity_type = 'character' ${realmCond} ${metaCond}
                 GROUP BY e.entity_id, e.display_name, e.character_key, bio_snippet
                 ORDER BY e.display_name ASC
                 LIMIT ? OFFSET ?`,
                params,
            );
            const countParams = realmId ? [realmId, realmId] : [];
            const [realmBreakdown] = await db.query(
                `SELECT
                   e.home_realm_id,
                   COALESCE(r.realm_name, 'Unassigned (NULL)') AS realm_name,
                   COALESCE(r.realm_slug, 'unassigned') AS realm_slug,
                   COUNT(*) AS char_count
                 FROM entities e
                 LEFT JOIN realms r ON r.realm_id = e.home_realm_id
                 WHERE e.entity_type = 'character' ${realmCond} ${metaCond}
                 GROUP BY e.home_realm_id, r.realm_name, r.realm_slug
                 ORDER BY char_count DESC, e.home_realm_id ASC`,
                countParams,
            );
            const totalMatchedChars = realmBreakdown.reduce((sum, rb) => sum + Number(rb.char_count || 0), 0);
            rows = rRows;
            lines.push(`Roster for ${realmLabel} — EXACT SQL TOTAL: ${totalMatchedChars} character(s) (showing ${rows.length} rows, offset ${requestedOffset}):`);
            if (realmBreakdown.length > 0) {
                lines.push(`Exact SQL Breakdown by home_realm_id:`);
                for (const rb of realmBreakdown) {
                    const idLabel = rb.home_realm_id == null ? 'NULL' : `#${rb.home_realm_id}`;
                    lines.push(`  • ${rb.realm_name} (${idLabel} [${rb.realm_slug}]): ${Number(rb.char_count || 0)}`);
                }
            }
            for (const r of rows) {
                const bits = [];
                if (r.role_assigned) bits.push(`Role: ${r.role_assigned}`);
                if (r.location) bits.push(`Loc: ${r.location}`);
                if (r.wearing) bits.push(`Attire: ${r.wearing}`);
                if (!bits.length && r.bio_snippet) bits.push(r.bio_snippet.replace(/\s+/g, ' ').trim());
                lines.push(`- ${r.display_name}${bits.length ? ` | ${bits.join(' | ')}` : ''}`);
            }
        } else if (act === 'character') {
            if (!cleanName) throw new Error('character action requires name');
            const realmCond = realmId
                ? 'AND (e.home_realm_id = ? OR EXISTS (SELECT 1 FROM entity_realms er WHERE er.entity_id = e.entity_id AND er.realm_id = ?))'
                : '';
            const cParams = realmId ? [`%${cleanName}%`, cleanName, realmId, realmId] : [`%${cleanName}%`, cleanName];
            const [ents] = await db.query(
                `SELECT e.entity_id, e.character_key, e.display_name, e.home_realm_id, r.realm_name, e.summary
                 FROM entities e
                 LEFT JOIN realms r ON r.realm_id = e.home_realm_id
                 WHERE e.entity_type = 'character' AND (e.display_name LIKE ? OR e.slug = ?) ${realmCond}
                 ORDER BY (LOWER(e.display_name) = LOWER(?)) DESC, e.entity_id ASC
                 LIMIT 1`,
                realmId ? [cParams[0], cParams[1], realmId, realmId, cleanName] : [cParams[0], cParams[1], cleanName],
            );
            if (ents.length === 0) {
                lines.push(`No character found matching "${cleanName}".`);
            } else {
                const ent = ents[0];
                const [rels] = await db.query(
                    `SELECT rel.predicate, rel.notes, o.display_name AS object_name, wo.outfit_name
                     FROM entity_relationships rel
                     LEFT JOIN entities o ON o.entity_id = rel.object_entity_id
                     LEFT JOIN wardrobe_outfits wo ON rel.predicate = 'currently_wearing' AND rel.notes LIKE 'outfit:%'
                       AND wo.outfit_id = CAST(SUBSTRING_INDEX(rel.notes, ':', -1) AS UNSIGNED)
                     WHERE rel.subject_entity_id = ?`,
                    [ent.entity_id],
                );
                const dbClause = allowDirectorBooth ? '' : 'AND (lf.realm_id IS NULL OR lf.realm_id <> 5)';
                const fragLimit = (allow_cross_realm || isAllRealms) ? 12 : 5;
                const [frags] = await db.query(
                    `SELECT lf.fragment_id, lf.title, rm.realm_name, SUBSTR(lf.content, 1, 260) AS snippet
                     FROM lore_fragments lf
                     LEFT JOIN realms rm ON rm.realm_id = lf.realm_id
                     JOIN fragment_entity_map fem ON fem.fragment_id = lf.fragment_id
                     WHERE fem.entity_id = ? AND lf.is_active = 1 ${dbClause}
                     ORDER BY lf.updated_at DESC
                     LIMIT ?`,
                    [ent.entity_id, fragLimit],
                );
                rows = [{ character: ent, relationships: rels, fragments: frags }];
                lines.push(`Character: ${ent.display_name} (${ent.character_key || ent.entity_id}, Home: ${ent.realm_name || 'Unassigned'})`);
                if (ent.summary) lines.push(`Bio: ${String(ent.summary).replace(/\s+/g, ' ').trim().slice(0, 450)}`);
                for (const r of rels) {
                    const val = r.outfit_name || r.object_name || r.notes || '';
                    if (val) lines.push(`- ${r.predicate}: ${val}`);
                }
                if (frags.length > 0) {
                    lines.push('Recent Canon Fragments:');
                    for (const f of frags) {
                        lines.push(`- [#${f.fragment_id}${f.realm_name ? ` | ${f.realm_name}` : ''}] ${f.title || 'Lore'}: ${String(f.snippet || '').replace(/\s+/g, ' ').trim()}`);
                    }
                }
            }
        } else if (act === 'wardrobe') {
            const conds = ['wo.is_active = 1'];
            const params = [];
            if (cleanName) {
                conds.push('e.display_name LIKE ?');
                params.push(`%${cleanName}%`);
            }
            if (!includeMeta) {
                conds.push('(e.home_realm_id IS NULL OR e.home_realm_id <> 5)');
            }
            if (realmId) {
                conds.push('(e.home_realm_id = ? OR EXISTS (SELECT 1 FROM entity_realms er WHERE er.entity_id = e.entity_id AND er.realm_id = ?))');
                params.push(realmId, realmId);
            }
            params.push(requestedLimit, requestedOffset);
            const [wRows] = await db.query(
                `SELECT e.display_name, wo.outfit_name, wo.category, SUBSTR(wo.outfit_description, 1, 220) AS desc_snip,
                        MAX(CASE WHEN rel.predicate = 'currently_wearing' AND rel.notes = CONCAT('outfit:', wo.outfit_id) THEN 1 ELSE 0 END) AS is_equipped
                 FROM wardrobe_outfits wo
                 JOIN entities e ON e.entity_id = wo.entity_id
                 LEFT JOIN entity_relationships rel ON rel.subject_entity_id = e.entity_id AND rel.predicate = 'currently_wearing'
                 WHERE ${conds.join(' AND ')}
                 GROUP BY wo.outfit_id, e.display_name, wo.outfit_name, wo.category, desc_snip
                 ORDER BY is_equipped DESC, e.display_name ASC
                 LIMIT ? OFFSET ?`,
                params,
            );
            rows = wRows;
            lines.push(`Wardrobe (${cleanName || realmLabel}, ${rows.length} outfits):`);
            for (const r of rows) {
                lines.push(`- ${r.display_name}: ${r.is_equipped ? '[EQUIPPED] ' : ''}${r.outfit_name} (${r.category || 'general'}) — ${String(r.desc_snip || '').replace(/\s+/g, ' ').trim()}`);
            }
        } else if (act === 'state') {
            const realmCond = realmId
                ? 'AND (s.home_realm_id = ? OR EXISTS (SELECT 1 FROM entity_realms er WHERE er.entity_id = s.entity_id AND er.realm_id = ?))'
                : '';
            const metaCond = includeMeta ? '' : 'AND (s.home_realm_id IS NULL OR s.home_realm_id <> 5)';
            const params = realmId ? [realmId, realmId, requestedLimit, requestedOffset] : [requestedLimit, requestedOffset];
            const [sRows] = await db.query(
                `SELECT s.display_name, rel.predicate, COALESCE(wo.outfit_name, o.display_name, rel.notes) AS val
                 FROM entity_relationships rel
                 JOIN entities s ON s.entity_id = rel.subject_entity_id
                 LEFT JOIN entities o ON o.entity_id = rel.object_entity_id
                 LEFT JOIN wardrobe_outfits wo ON rel.predicate = 'currently_wearing' AND rel.notes LIKE 'outfit:%'
                   AND wo.outfit_id = CAST(SUBSTRING_INDEX(rel.notes, ':', -1) AS UNSIGNED)
                 WHERE s.entity_type = 'character'
                   AND rel.predicate IN ('currently_located_in', 'currently_wearing', 'assigned_to', 'status')
                   ${realmCond} ${metaCond}
                 ORDER BY s.display_name ASC, rel.predicate ASC
                 LIMIT ? OFFSET ?`,
                params,
            );
            rows = sRows;
            lines.push(`Live State (${realmLabel}, ${rows.length} records):`);
            for (const r of rows) {
                lines.push(`- ${r.display_name} | ${r.predicate}: ${r.val}`);
            }
        } else if (act === 'fragment' || act === 'fragment_id' || act === 'get_fragment') {
            const rawId = String(fragment_id ?? id ?? cleanQuery ?? cleanName ?? '').replace(/[^0-9]/g, '');
            const fid = Number(rawId);
            if (!Number.isInteger(fid) || fid <= 0) throw new Error('fragment action requires a numeric fragment_id');
            const conds = ['lf.fragment_id = ?'];
            if (!allowDirectorBooth && !includeMeta && !allow_cross_realm) {
                conds.push('(lf.realm_id IS NULL OR lf.realm_id <> 5)');
            }
            const [fRows] = await db.query(
                `SELECT lf.fragment_id, lf.realm_id, r.realm_name, r.realm_slug, lf.fragment_type,
                        lf.story_arc, lf.title, lf.content, lf.trigger_keys, lf.priority,
                        lf.is_active, lf.is_enabled, lf.is_archived_arc,
                        GROUP_CONCAT(DISTINCT e.display_name ORDER BY e.display_name SEPARATOR ', ') AS linked_entities
                 FROM lore_fragments lf
                 LEFT JOIN realms r ON r.realm_id = lf.realm_id
                 LEFT JOIN fragment_entity_map fem ON fem.fragment_id = lf.fragment_id
                 LEFT JOIN entities e ON e.entity_id = fem.entity_id
                 WHERE ${conds.join(' AND ')}
                 GROUP BY lf.fragment_id
                 LIMIT 1`,
                [fid],
            );
            rows = fRows;
            if (!rows.length) {
                lines.push(`Fragment #${fid} does NOT exist in lore_fragments (or is restricted). Do NOT guess or invent its contents.`);
            } else {
                const f = rows[0];
                const keys = parseJsonArray(f.trigger_keys);
                lines.push(`Exact Fragment Record #${f.fragment_id} [Realm: ${f.realm_name || 'Global'} | Type: ${f.fragment_type || 'world_lore'}${f.story_arc ? ` | Arc: ${f.story_arc}` : ''}]:`);
                lines.push(`Title: ${f.title || '(untitled)'}`);
                if (keys.length) lines.push(`Trigger Keys: ${keys.join(', ')}`);
                if (f.linked_entities) lines.push(`Linked Entities: ${f.linked_entities}`);
                lines.push(`Flags: active=${Number(f.is_active)}, enabled=${Number(f.is_enabled)}, archived=${Number(f.is_archived_arc)}, priority=${Number(f.priority || 100)}`);
                lines.push(`Content: ${String(f.content || '').slice(0, 1600)}`);
            }
        } else if (act === 'lore') {
            const q = cleanQuery || cleanName;
            if (!q) throw new Error('lore action requires query');
            const conds = ['lf.is_active = 1', 'lf.is_enabled = 1'];
            const params = [];
            if (!allowDirectorBooth && !includeMeta) conds.push('(lf.realm_id IS NULL OR lf.realm_id <> 5)');
            if (realmId && !allow_cross_realm && !isAllRealms) {
                conds.push('(lf.realm_id = ? OR lf.realm_id = 6)');
                params.push(realmId);
            }
            const stopWords = new Set(['the', 'and', 'for', 'with', 'about', 'from', 'what', 'when', 'where', 'who', 'tell', 'history', 'lore', 'into', 'her', 'his', 'she', 'him', 'days', 'time', 'past', 'story', 'life', 'years', 'memories', 'details', 'info', 'information', 'everything', 'anything', 'something', 'grab', 'check', 'find', 'show', 'look']);
            const rawTokens = q
                .replace(/[^A-Za-z0-9\s'â€™-]/g, ' ')
                .split(/\s+/)
                .map(t => t.replace(/['â€™]s$/i, '').replace(/^['â€™]+|['â€™]+$/g, '').trim())
                .filter(t => t.length >= 3 && !stopWords.has(t.toLowerCase()));
            const sigTokens = [...new Set(rawTokens)].slice(0, 5);
            let scoreExpr = '0';
            const scoreParams = [];
            if (sigTokens.length >= 2) {
                const tokenAnd = sigTokens.map(() => '(lf.title LIKE ? OR lf.content LIKE ? OR CAST(lf.trigger_keys AS CHAR) LIKE ?)').join(' AND ');
                for (const tk of sigTokens) {
                    const pat = `%${tk}%`;
                    params.push(pat, pat, pat);
                }
                conds.push(`((${tokenAnd}) OR MATCH(lf.title, lf.content) AGAINST(? IN NATURAL LANGUAGE MODE))`);
                params.push(q);
                scoreExpr = sigTokens.map(() => '(CASE WHEN lf.title LIKE ? THEN 4 WHEN CAST(lf.trigger_keys AS CHAR) LIKE ? THEN 3 WHEN lf.content LIKE ? THEN 2 ELSE 0 END)').join(' + ');
                for (const tk of sigTokens) {
                    const pat = `%${tk}%`;
                    scoreParams.push(pat, pat, pat);
                }
            } else {
                const single = sigTokens[0] || q;
                conds.push('(MATCH(lf.title, lf.content) AGAINST(? IN NATURAL LANGUAGE MODE) OR lf.title LIKE ? OR lf.content LIKE ? OR CAST(lf.trigger_keys AS CHAR) LIKE ?)');
                params.push(single, `%${single}%`, `%${single}%`, `%${single}%`);
                scoreExpr = '(CASE WHEN lf.title LIKE ? THEN 4 WHEN CAST(lf.trigger_keys AS CHAR) LIKE ? THEN 3 WHEN lf.content LIKE ? THEN 2 ELSE 0 END)';
                scoreParams.push(`%${single}%`, `%${single}%`, `%${single}%`);
            }
            const [lRows] = await db.query(
                `SELECT lf.fragment_id, lf.realm_id, r.realm_name, lf.fragment_type, lf.title, SUBSTR(lf.content, 1, 350) AS snippet,
                        (${scoreExpr}) AS match_score
                 FROM lore_fragments lf
                 LEFT JOIN realms r ON r.realm_id = lf.realm_id
                 WHERE ${conds.join(' AND ')}
                 ORDER BY match_score DESC, lf.priority DESC, lf.updated_at DESC
                 LIMIT 20`,
                [...scoreParams, ...params],
            );
            rows = lRows;
            lines.push(`Lore Search "${q}"${(allow_cross_realm || isAllRealms) ? ' [All Realms]' : ''} (${rows.length} hits):`);
            for (const r of rows) {
                lines.push(`- [#${r.fragment_id} | ${r.realm_name || 'Global'}] ${r.title || 'Lore'}: ${String(r.snippet || '').replace(/\s+/g, ' ').trim()}`);
            }
        } else if (act === 'archive') {
            const q = cleanQuery || cleanName;
            if (!q) throw new Error('archive action requires query or name');
            const tokens = q.replace(/[+\-><()~*@"%]/g, ' ').trim().split(/\s+/).filter(Boolean);
            const hasLong = tokens.some(t => t.length >= 3);
            const conds = [];
            const params = [];
            let scoreExpr = '0 AS relevance';
            let orderExpr = 'archive_id DESC';
            if (q.length >= 3 && hasLong) {
                const boolQ = tokens.map(t => (t.length >= 3 ? `+${t}*` : t)).join(' ');
                conds.push('MATCH(content) AGAINST(? IN BOOLEAN MODE)');
                params.push(boolQ);
                scoreExpr = 'MATCH(content) AGAINST(? IN BOOLEAN MODE) AS relevance';
                orderExpr = 'relevance DESC, archive_id DESC';
            } else {
                conds.push('content LIKE ?');
                params.push(`%${q}%`);
            }
            if (realmId) {
                conds.push('(realm_id IS NULL OR realm_id = ?)');
                params.push(realmId);
            }
            const selectParams = scoreExpr.includes('?') ? [params[0], ...params] : params;
            const [aRows] = await db.query(
                `SELECT chat_type, chat_id, group_or_char_name, message_index, sender_name, send_date, SUBSTR(content, 1, 240) AS snippet, ${scoreExpr}
                 FROM chat_archive
                 WHERE ${conds.join(' AND ')}
                 ORDER BY ${orderExpr}
                 LIMIT 20`,
                selectParams,
            );
            rows = aRows;
            lines.push(`Archive Search "${q}" (${rows.length} hits):`);
            for (const r of rows) {
                lines.push(`- [${r.group_or_char_name} / ${r.chat_id} #${r.message_index}] ${r.sender_name}: ${String(r.snippet || '').replace(/\s+/g, ' ').trim()}`);
            }
        } else if (act === 'chats') {
            const q = cleanQuery || cleanName;
            if (!q) throw new Error('chats action requires query or name');
            const conds = ['cs.is_deleted = 0', 'cm.is_system = 0'];
            const params = [];
            if (realmId) {
                conds.push('cs.realm_id = ?');
                params.push(String(realmId));
            }
            conds.push('(MATCH(cm.mes) AGAINST(? IN NATURAL LANGUAGE MODE) OR cm.mes LIKE ? OR cs.owner_key LIKE ?)');
            params.push(q, `%${q}%`, `%${q}%`);
            const [cRows] = await db.query(
                `SELECT cs.owner_key, cs.chat_name, cm.mes_index, cm.name AS speaker, SUBSTR(cm.mes, 1, 240) AS snippet
                 FROM chat_messages cm
                 JOIN chat_sessions cs ON cs.session_id = cm.session_id
                 WHERE ${conds.join(' AND ')}
                 ORDER BY cs.last_mes_at DESC, cm.mes_index DESC
                 LIMIT 15`,
                params,
            );
            rows = cRows;
            lines.push(`Chat Search "${q}" (${rows.length} hits):`);
            for (const r of rows) {
                lines.push(`- [${r.owner_key} / ${r.chat_name} #${r.mes_index}] ${r.speaker}: ${String(r.snippet || '').replace(/\s+/g, ' ').trim()}`);
            }
        } else if (act === 'diagnose_wardrobe' || act === 'wardrobe_diag' || (act === 'wardrobe' && cleanQuery.toLowerCase() === 'diagnose')) {
            const conds = ["e.entity_type = 'character'"];
            const params = [];
            if (cleanName) {
                conds.push('(LOWER(e.display_name) LIKE LOWER(?) OR LOWER(e.character_key) = LOWER(?))');
                params.push(`%${cleanName}%`, cleanName);
            } else if (realmId) {
                conds.push('e.home_realm_id = ?');
                params.push(realmId);
            }
            const [chars] = await db.query(
                `SELECT e.entity_id, e.display_name, e.character_key, e.home_realm_id, r.realm_name
                 FROM entities e
                 LEFT JOIN realms r ON r.realm_id = e.home_realm_id
                 WHERE ${conds.join(' AND ')}
                 ORDER BY e.display_name ASC LIMIT 25`,
                params,
            );
            if (!chars.length) {
                lines.push(`Wardrobe Diagnostic: No matching character found${cleanName ? ` for "${cleanName}"` : ''}. Run Sync ST Chars if missing.`);
            } else {
                lines.push(`Wardrobe Diagnostic (${chars.length} character(s)):`);
                for (const ch of chars) {
                    const eid = Number(ch.entity_id);
                    const [outfits] = await db.query(
                        `SELECT outfit_id, outfit_name, realm_id, is_default, is_active FROM wardrobe_outfits WHERE entity_id = ? OR character_key = ? ORDER BY is_default DESC, outfit_id ASC`,
                        [eid, ch.character_key || ''],
                    );
                    const [[attire]] = await db.query(
                        `SELECT outfit_id, slots_json, updated_at FROM character_attire_state WHERE entity_id = ? LIMIT 1`,
                        [eid],
                    );
                    const [[wearingRel]] = await db.query(
                        `SELECT notes FROM entity_relationships WHERE subject_entity_id = ? AND predicate = 'currently_wearing' LIMIT 1`,
                        [eid],
                    );
                    const [spriteSets] = await db.query(
                        `SELECT set_id, set_name, wardrobe_id, is_active FROM character_sprite_sets WHERE entity_id = ?`,
                        [eid],
                    );
                    const defaultOutfit = outfits.find(o => Number(o.is_default) === 1);
                    const linkedSprites = spriteSets.filter(s => s.wardrobe_id !== null && s.wardrobe_id !== undefined);
                    const realmMismatch = outfits.filter(o => o.realm_id && ch.home_realm_id && Number(o.realm_id) !== Number(ch.home_realm_id)).length;
                    const flags = [];
                    if (outfits.length === 0) flags.push('NO_OUTFITS');
                    if (outfits.length > 0 && !defaultOutfit) flags.push('NO_DEFAULT_OUTFIT');
                    if (!attire && !wearingRel?.notes) flags.push('ATTIRE_STATE_MISSING');
                    if (realmMismatch > 0) flags.push(`REALM_MISMATCH(${realmMismatch})`);
                    if (spriteSets.length > 0 && linkedSprites.length === 0) flags.push('SPRITE_SET_UNLINKED');
                    const statusTag = flags.length ? flags.join(', ') : 'HEALTHY';
                    let activeSlots = 0;
                    try {
                        const parsed = attire?.slots_json ? JSON.parse(attire.slots_json) : {};
                        activeSlots = Object.values(parsed).filter(v => v && (v.item || v.name)).length;
                    } catch { /* ignore */ }
                    rows.push({
                        entity_id: eid,
                        display_name: ch.display_name,
                        realm: ch.realm_name || ch.home_realm_id,
                        outfits_count: outfits.length,
                        default_outfit: defaultOutfit?.outfit_name || null,
                        attire_outfit_id: attire?.outfit_id || null,
                        active_slots: activeSlots,
                        currently_wearing: wearingRel?.notes || null,
                        sprite_sets: spriteSets.length,
                        linked_sprite_sets: linkedSprites.length,
                        flags,
                    });
                    lines.push(`- ${ch.display_name} (${ch.realm_name || 'No Realm'}): [${statusTag}] Outfits=${outfits.length}${defaultOutfit ? ` (default: "${defaultOutfit.outfit_name}")` : ''} | AttireState=${attire ? `outfit#${attire.outfit_id || 'custom'} (${activeSlots} slots)` : 'none'} | WearingRel=${wearingRel?.notes || 'none'} | SpriteSets=${spriteSets.length} (${linkedSprites.length} linked)`);
                }
            }
        } else if (act === 'diagnose_spatial' || act === 'spatial_diag') {
            const rid = realmId || 1;
            const [[locStats]] = await db.query(
                `SELECT COUNT(*) AS total_loc_entities FROM entities WHERE entity_type = 'location' AND home_realm_id = ?`,
                [rid],
            );
            const [[fragStats]] = await db.query(
                `SELECT COUNT(*) AS total_nodes,
                        SUM(CASE WHEN parent_id IS NOT NULL THEN 1 ELSE 0 END) AS nested_nodes,
                        SUM(CASE WHEN pos_x <> 0 OR pos_y <> 0 THEN 1 ELSE 0 END) AS positioned_nodes,
                        SUM(CASE WHEN map_bg_url IS NOT NULL AND map_bg_url <> '' THEN 1 ELSE 0 END) AS nodes_with_visual
                 FROM lore_fragments WHERE realm_id = ? AND is_active = 1 AND is_archived_arc = 0 AND fragment_type = 'location'`,
                [rid],
            );
            const [[edgeStats]] = await db.query(`SELECT COUNT(*) AS total_edges FROM location_edges WHERE realm_id = ?`, [rid]);
            const [[objStats]] = await db.query(`SELECT COUNT(*) AS total_props, COUNT(DISTINCT location_id) AS rooms_with_props FROM world_objects WHERE realm_id = ?`, [rid]);
            const [[bdStats]] = await db.query(`SELECT COUNT(*) AS total_backdrops FROM spatial_backdrops WHERE realm_id = ?`, [rid]);
            const summaryRow = {
                realm_id: rid,
                location_entities: Number(locStats?.total_loc_entities || 0),
                spatial_nodes: Number(fragStats?.total_nodes || 0),
                nested_nodes: Number(fragStats?.nested_nodes || 0),
                positioned_nodes: Number(fragStats?.positioned_nodes || 0),
                nodes_with_visual: Number(fragStats?.nodes_with_visual || 0),
                edges: Number(edgeStats?.total_edges || 0),
                props: Number(objStats?.total_props || 0),
                rooms_with_props: Number(objStats?.rooms_with_props || 0),
                backdrops: Number(bdStats?.total_backdrops || 0),
            };
            rows = [summaryRow];
            lines.push(`Spatial & Props Diagnostic for ${realmLabel}:`);
            lines.push(`- Location Entities: ${summaryRow.location_entities} | Spatial Map Nodes: ${summaryRow.spatial_nodes} (${summaryRow.nested_nodes} nested, ${summaryRow.positioned_nodes} positioned, ${summaryRow.nodes_with_visual} w/ visual)`);
            lines.push(`- Floor Backdrops: ${summaryRow.backdrops} | Spatial Edges: ${summaryRow.edges} | Persistent Props: ${summaryRow.props} across ${summaryRow.rooms_with_props} room(s)`);
        } else if (act === 'diagnose_system' || act === 'system_diag' || act === 'diagnose_system_summary' || act === 'system_summary') {
            const [[dbRow]] = await db.query(`SELECT DATABASE() AS db_name`);
            const [[realmCnt]] = await db.query(`SELECT COUNT(*) AS total, SUM(CASE WHEN COALESCE(is_system, 0) = 1 THEN 1 ELSE 0 END) AS sys_cnt FROM realms WHERE is_active = 1`);
            const [[entCnt]] = await db.query(`SELECT SUM(CASE WHEN entity_type='character' THEN 1 ELSE 0 END) AS chars, SUM(CASE WHEN entity_type='location' THEN 1 ELSE 0 END) AS locs FROM entities`);
            const [[loreCnt]] = await db.query(`SELECT COUNT(*) AS active_lore FROM lore_fragments WHERE is_active = 1 AND is_archived_arc = 0`);
            const [[outfitCnt]] = await db.query(`SELECT COUNT(*) AS outfits FROM wardrobe_outfits WHERE is_active = 1`);
            const [[spriteCnt]] = await db.query(`SELECT COUNT(*) AS sprite_sets FROM character_sprite_sets`);
            const [[objCnt]] = await db.query(`SELECT COUNT(*) AS props FROM world_objects`);
            const [[bdCnt]] = await db.query(`SELECT COUNT(*) AS backdrops FROM spatial_backdrops`);
            const sysRow = {
                database: dbRow?.db_name || 'unknown',
                realms_total: Number(realmCnt?.total || 0),
                system_realms: Number(realmCnt?.sys_cnt || 0),
                characters: Number(entCnt?.chars || 0),
                locations: Number(entCnt?.locs || 0),
                active_lore: Number(loreCnt?.active_lore || 0),
                outfits: Number(outfitCnt?.outfits || 0),
                sprite_sets: Number(spriteCnt?.sprite_sets || 0),
                props: Number(objCnt?.props || 0),
                backdrops: Number(bdCnt?.backdrops || 0),
            };
            if (IS_DEV_MODE) {
                let chatSessions = 0;
                let chatMessages = 0;
                let turnSnapshots = 0;
                try {
                    const [[cs]] = await db.query('SELECT COUNT(*) AS cnt FROM chat_sessions');
                    chatSessions = Number(cs?.cnt || 0);
                } catch { /* ignore */ }
                try {
                    const [[cm]] = await db.query('SELECT COUNT(*) AS cnt FROM chat_messages');
                    chatMessages = Number(cm?.cnt || 0);
                } catch { /* ignore */ }
                try {
                    const [[ts]] = await db.query('SELECT COUNT(*) AS cnt FROM turn_mutation_snapshots');
                    turnSnapshots = Number(ts?.cnt || 0);
                } catch { /* ignore */ }
                sysRow.devMode = true;
                sysRow.driver = detectDbDriver();
                sysRow.nodeVersion = process.version;
                sysRow.pid = process.pid;
                sysRow.uptimeSec = Math.round(process.uptime());
                sysRow.chat_sessions = chatSessions;
                sysRow.chat_messages = chatMessages;
                sysRow.turn_snapshots = turnSnapshots;
            }
            rows = [sysRow];
            lines.push(`NexCore System Telemetry (DB=${sysRow.database}):`);
            lines.push(`- Realms: ${sysRow.realms_total} (${sysRow.system_realms} system) | Characters: ${sysRow.characters} | Locations: ${sysRow.locations}`);
            lines.push(`- Active Lore: ${sysRow.active_lore} | Outfits: ${sysRow.outfits} | Sprite Sets: ${sysRow.sprite_sets}`);
            lines.push(`- Persistent Props: ${sysRow.props} | Spatial Backdrops: ${sysRow.backdrops}`);
            if (IS_DEV_MODE) {
                lines.push(`- [DEV] Driver=${sysRow.driver} | Node=${sysRow.nodeVersion} | PID=${sysRow.pid} | Uptime=${sysRow.uptimeSec}s`);
                lines.push(`- [DEV] ChatSessions=${sysRow.chat_sessions} | ChatMessages=${sysRow.chat_messages} | TurnSnapshots=${sysRow.turn_snapshots}`);
            }
        } else if (act === 'tutorial' || act === 'guide_tutorial' || act === 'walkthrough') {
            const topicQ = (cleanQuery || cleanName || '').toLowerCase();
            const [[guideRealm]] = await db.query(`SELECT realm_id FROM realms WHERE realm_slug = 'nexcore_guide' LIMIT 1`);
            const guideRid = guideRealm ? Number(guideRealm.realm_id) : null;
            const hollyEntId = await ensureHollyConciergeEntity(db, guideRid);
            const [tRows] = await db.query(
                `SELECT f.fragment_id, f.title, f.content, f.trigger_keys
                 FROM lore_fragments f
                 LEFT JOIN fragment_entity_map fem ON fem.fragment_id = f.fragment_id AND fem.entity_id = ?
                 WHERE f.realm_id = ? AND f.is_active = 1 AND f.title LIKE 'Tutorial %'
                 ORDER BY f.fragment_id ASC`,
                [hollyEntId || 0, guideRid || 0],
            );
            const matchedLessons = topicQ
                ? tRows.filter(r =>
                    String(r.title || '').toLowerCase().includes(topicQ)
                    || String(r.trigger_keys || '').toLowerCase().includes(topicQ)
                    || String(r.content || '').toLowerCase().includes(topicQ))
                : tRows;
            const pick = matchedLessons.length ? matchedLessons : tRows;
            rows = pick;
            if (!pick.length) {
                lines.push('No Holly-bound tutorial lessons found yet.');
            } else if (topicQ && pick.length >= 1) {
                const top = pick[0];
                lines.push(`${top.title} (Holly-Bound Walkthrough):`);
                lines.push(String(top.content || '').trim());
            } else {
                lines.push(`Holly-Bound NexCore Tutorials (${pick.length} lessons):`);
                for (const r of pick) {
                    lines.push(`- ${r.title}`);
                }
            }
        } else if (act === 'diagnose_realm' || act === 'realm_diag') {
            const [rRows] = await db.query(
                `SELECT r.realm_id, r.realm_slug, r.realm_name, r.is_system, r.is_active,
                        (SELECT COUNT(*) FROM entities e WHERE e.entity_type = 'character' AND e.home_realm_id = r.realm_id) AS char_count,
                        (SELECT COUNT(*) FROM lore_fragments f WHERE f.realm_id = r.realm_id AND f.is_active = 1 AND f.is_archived_arc = 0) AS active_lore,
                        (SELECT COUNT(*) FROM world_objects wo WHERE wo.realm_id = r.realm_id) AS prop_count
                 FROM realms r
                 ${realmId ? 'WHERE r.realm_id = ?' : ''}
                 ORDER BY r.realm_id ASC`,
                realmId ? [realmId] : [],
            );
            const [[unassigned]] = await db.query(`SELECT COUNT(*) AS cnt FROM entities WHERE entity_type = 'character' AND home_realm_id IS NULL`);
            const [[totalCharsRow]] = await db.query(`SELECT COUNT(*) AS cnt FROM entities WHERE entity_type = 'character'`);
            const totalCharacters = Number(totalCharsRow?.cnt || 0);
            const unassignedCount = Number(unassigned?.cnt || 0);
            const assignedCount = rRows.reduce((sum, r) => sum + Number(r.char_count || 0), 0);
            rows = rRows;
            lines.push(`Realm Health Diagnostic — EXACT SQL TOTALS: Total Characters=${totalCharacters}, Assigned=${assignedCount}, Unassigned (home_realm_id IS NULL)=${unassignedCount}, Realms=${rows.length}:`);
            for (const r of rows) {
                lines.push(`- #${r.realm_id} ${r.realm_name} [${r.realm_slug}]${r.is_system ? ' (SYSTEM)' : ''}: Chars=${Number(r.char_count || 0)}, ActiveLore=${Number(r.active_lore || 0)}, Props=${Number(r.prop_count || 0)}`);
            }
        } else {
            throw new Error(`Unsupported director-query action: ${act}`);
        }

        const formattedText = lines.join('\n').slice(0, 3000);
        return { ok: true, action: act, rowCount: rows.length, formattedText, rows };
    }

    function detectPreTurnDirectorQuery(recentMessages, { isHollyActive = false } = {}) {
        if (!Array.isArray(recentMessages) || recentMessages.length === 0) return null;
        const lastUser = [...recentMessages].reverse().find(m => m && m.is_user && String(m.text || '').trim());
        if (!lastUser) return null;
        const text = String(lastUser.text || '').trim();

        const fragIdMatch = text.match(/(?:fragment(?:\s+id)?\s*#?\s*|#)(\d{1,7})\b/i);
        if (fragIdMatch) {
            return { action: 'fragment', query: fragIdMatch[1], realm: 'all', allow_cross_realm: true };
        }

        let m = text.match(/(?:show|get|list|check|pull)?\s*(?:the\s+)?roster\s+(?:for|of|in)\s+([A-Za-z0-9' _&-]{2,50})/i);
        if (m) return { action: 'roster', realm: m[1].trim() };

        m = text.match(/who\s+is\s+(?:currently\s+)?(?:in|at)\s+([A-Za-z0-9' _&-]{2,50})/i);
        if (m) return { action: 'roster', realm: m[1].trim() };

        m = text.match(/what\s+is\s+([A-Za-z0-9' -]{2,40}?)\s+wearing/i);
        if (m) return { action: 'wardrobe', name: m[1].trim() };

        m = text.match(/where\s+is\s+([A-Za-z0-9' -]{2,40}?)(?:\?|$|\s+right now)/i);
        if (m) return { action: 'character', name: m[1].trim() };

        m = text.match(/(?:lodge\s+)?state\s+(?:for|of|in)\s+([A-Za-z0-9' _&-]{2,50})/i);
        if (m) return { action: 'state', realm: m[1].trim() };

        m = text.match(/(?:check|search|query)\s+(?:lore|canon|db|database)\s+(?:on|for|about)\s+([A-Za-z0-9' _&-]{2,60})/i);
        if (m) return { action: 'lore', query: m[1].trim() };

        m = text.match(/(?:diagnose|troubleshoot|debug|check)\s+(?:the\s+)?(?:wardrobe|outfit|attire)(?:\s+(?:for|of)\s+([A-Za-z0-9' _-]{2,40}))?/i)
            || text.match(/why\s+(?:isn't|isnt|is not|won't|wont)\s+([A-Za-z0-9' -]{2,40}?)(?:'s)?\s+(?:wardrobe|outfit|attire)/i);
        if (m) return { action: 'diagnose_wardrobe', name: (m[1] || '').trim() };

        m = text.match(/(?:diagnose|check)\s+(?:the\s+)?(?:spatial|map|props)(?:\s+(?:for|of|in)\s+([A-Za-z0-9' _&-]{2,50}))?/i);
        if (m) return { action: 'diagnose_spatial', realm: (m[1] || '').trim() };

        m = text.match(/(?:walk\s+me\s+through|tutorial(?:\s+on|\s+for)?|step\s+by\s+step(?:\s+on|\s+for)?)\s+([A-Za-z0-9' _&-]{2,50})/i);
        if (m) return { action: 'tutorial', query: m[1].trim() };

        m = text.match(/(?:diagnose|check|status|telemetry)\s+(?:the\s+)?(?:system|nexcore|engine|database|db)\b/i);
        if (m) return { action: 'diagnose_system' };

        m = text.match(/(?:how\s+many\s+characters(?:\s+are)?|character\s+counts?|characters\s+(?:per|by|in\s+each)\s+realm|realm\s+(?:breakdown|counts?|totals?)|count\s+(?:of\s+)?characters)(?:\s+(?:in|for|of|across)\s+([A-Za-z0-9' _&-]{2,50}))?/i);
        if (m) {
            const targetRealm = (m[1] || '').trim();
            return {
                action: 'diagnose_realm',
                realm: (!targetRealm || /^(?:each|all|every|the)\s+realm/i.test(targetRealm)) ? 'all' : targetRealm,
                include_meta: true,
            };
        }

        m = text.match(/(?:diagnose|health\s*check)\s+(?:the\s+)?realm(?:s)?(?:\s+(?:for|of)\s+([A-Za-z0-9' _&-]{2,50}))?/i);
        if (m) return { action: 'diagnose_realm', realm: (m[1] || '').trim() };

        if (isHollyActive) {
            const hm = text.match(/(?:tell\s+me\s+about|history\s+of|what\s+happened\s+(?:to|with|at)|look\s+up|find\s+lore\s+(?:on|for|about))\s+(.{3,80})/i);
            if (hm) return { action: 'lore', query: hm[1].trim(), realm: 'all', allow_cross_realm: true };
        }

        return null;
    }

    router.post('/director-query', async (req, res) => {
        const startedAt = Date.now();
        try {
            const db = getPool();
            const allowDirectorBooth = resolveActivePort(req) === 8012;
            const result = await executeDirectorQuery(db, req.body || {}, { allowDirectorBooth });
            const elapsedMs = Date.now() - startedAt;
            if (consoleDebugLoggingEnabled) {
                console.log(`[nexcore] DirectorQuery -> action=${result.action} rows=${result.rowCount} elapsed=${elapsedMs}ms`);
            }
            res.json({ ...result, elapsedMs });
        } catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });

    router.get('/concierge/tutorials', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint83Schema(db);
            const guideRealmId = await ensureNexCoreGuideRealm(db);
            const hollyEntityId = await ensureHollyConciergeEntity(db, guideRealmId);
            const topic = String(req.query.topic || '').trim().toLowerCase();

            const [rows] = await db.query(
                `SELECT f.fragment_id, f.title, f.content, f.trigger_keys, fem.relation_role
                 FROM lore_fragments f
                 INNER JOIN fragment_entity_map fem ON fem.fragment_id = f.fragment_id AND fem.entity_id = ?
                 WHERE f.realm_id = ? AND f.is_active = 1 AND f.title LIKE 'Tutorial %'
                 ORDER BY f.fragment_id ASC`,
                [hollyEntityId || 0, guideRealmId || 0],
            );
            const lessons = rows.map(r => {
                const keys = parseJsonArray(r.trigger_keys);
                const topicTag = keys.find(k => String(k).startsWith('topic:'));
                const parsedTopic = topicTag ? String(topicTag).slice(6) : '';
                return {
                    fragment_id: Number(r.fragment_id),
                    topic: parsedTopic,
                    title: r.title,
                    relation_role: r.relation_role,
                    steps: String(r.content || '').split(/\n\n+/).map(s => s.trim()).filter(Boolean),
                    content: r.content || '',
                    trigger_keys: keys,
                };
            }).filter(l => !topic || l.topic === topic || l.title.toLowerCase().includes(topic)).sort((a, b) => (a.topic === topic ? -1 : b.topic === topic ? 1 : a.fragment_id - b.fragment_id));

            const [[linkStats]] = await db.query(
                `SELECT COUNT(*) AS bound_count FROM fragment_entity_map WHERE entity_id = ?`,
                [hollyEntityId || 0],
            );
            res.json({
                ok: true,
                guide_realm_id: guideRealmId,
                concierge_entity_id: hollyEntityId,
                bound_fragment_count: Number(linkStats?.bound_count || 0),
                lessons,
            });
        } catch (err) {
            console.error('[nexcore] GET /concierge/tutorials error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

        router.post('/concierge/install-card', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint83Schema(db);
            const charsDir = req?.user?.directories?.characters
                || path.join(process.cwd(), 'data', 'default-user', 'characters');
            fs.mkdirSync(charsDir, { recursive: true });
            const cardFilename = 'Holly (NexCore Concierge).png';
            const targetPath = path.join(charsDir, cardFilename);

            const spriteCandidates = [
                path.join(process.cwd(), 'public', 'scripts', 'extensions', 'third-party', 'nexcore', cardFilename),
                path.join(process.cwd(), 'public', 'scripts', 'extensions', 'third-party', 'nexcore', 'sprites', 'Holly', 'neutral.png'),
                path.join(charsDir, 'Holly.png'),
                targetPath,
            ];
            const sourcePng = spriteCandidates.find(p => fs.existsSync(p));
            if (!sourcePng) {
                return res.status(404).json({ ok: false, error: 'No Holly PNG sprite found to build Concierge card.' });
            }
            if (!fs.existsSync(targetPath) || path.resolve(sourcePng) !== path.resolve(targetPath)) {
                fs.copyFileSync(sourcePng, targetPath);
            }

            const hollyDisclaimer = 'AI Concierge (Holly) Disclaimer: Holly is an in-app assistant persona powered by the external or local LLM you configure. Her responses—including troubleshooting steps, SQL queries, and diagnostic interpretations—are AI-generated and may be inaccurate or incomplete. Always verify suggested changes and maintain backups before running destructive database or file operations (such as DELETE, DROP, or Rewind DB). Holly is strictly a NexCore helper persona and does not provide professional IT, legal, medical, or financial advice. NexCore and its authors are not liable for actions taken based on AI-generated outputs.';
            const engineLabel = getPool()?.driver === 'sqlite' ? 'SQLite' : 'MariaDB';
            const outBuf = writeCharacterCardToPng(targetPath, {
                name: 'Holly (NexCore Concierge)',
                description: `Holly is the engine-backed NexCore v2.0 AI Concierge & Live Diagnostic Troubleshooter. She answers how-to questions using the isolated NexCore Guide system realm and verifies live database state (wardrobes, attire slots, sprite links, 2D spatial nodes, props, and realms) using [[DB_QUERY: ...]] diagnostics instead of guessing.\n\n${hollyDisclaimer}`,
                personality: 'Sharp, helpful, organized, concise, technically accurate, and friendly.',
                scenario: `Inside SillyTavern with NexCore v2.0 active. Whenever the user asks about a character wardrobe, spatial map, props, or realm health, emit [[DB_QUERY: action="diagnose_wardrobe" name="..."]], [[DB_QUERY: action="diagnose_spatial" realm="..."]], or [[DB_QUERY: action="diagnose_realm"]] to inspect real ${engineLabel} rows.`,
                first_mes: `*Holly adjusts her glasses and taps the live NexCore console beside you.* "Hey! I'm Holly, your NexCore Concierge. Ask me how any NexCore feature works\u2014or ask me to diagnose a character's wardrobe, spatial floorplan, room props, or realm health and I'll inspect your live ${engineLabel} state directly."\n\n> **AI Concierge (Holly) Disclaimer:** Holly is an in-app assistant persona powered by the external or local LLM you configure. Her responses—including troubleshooting steps, SQL queries, and diagnostic interpretations—are AI-generated and may be inaccurate or incomplete. Always verify suggested changes and maintain backups before running destructive database or file operations (such as \`DELETE\`, \`DROP\`, or \`Rewind DB\`). Holly is strictly a NexCore helper persona and does not provide professional IT, legal, medical, or financial advice. NexCore and its authors are not liable for actions taken based on AI-generated outputs.`,
                tags: ['NexCore', 'Concierge', 'Diagnostics'],
            });
            if (!outBuf) {
                return res.status(500).json({ ok: false, error: 'Failed to embed v2 card metadata into Holly PNG.' });
            }
            res.json({ ok: true, filename: cardFilename, path: targetPath });
        } catch (err) {
            console.error('[nexcore] POST /concierge/install-card error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/timeline/rewind', async (req, res) => {
        const chatIdRaw = String(req.body?.chat_id || '').trim();
        const targetIdx = Number(req.body?.target_message_index);
        if (!chatIdRaw) {
            return res.status(400).json({ ok: false, error: 'chat_id is required' });
        }
        if (!Number.isInteger(targetIdx) || targetIdx < -1) {
            return res.status(400).json({ ok: false, error: 'target_message_index must be an integer >= -1' });
        }
        const cleanChat = chatIdRaw.replace(/\.jsonl$/i, '');
        const jsonlChat = `${cleanChat}.jsonl`;

        const db = getPool();
        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();

            let chatMessagesDeleted = 0;
            const [sessRows] = await conn.query(
                `SELECT session_id FROM chat_sessions WHERE is_deleted = 0 AND (chat_name = ? OR chat_name = ?)`,
                [cleanChat, jsonlChat],
            );
            const sids = [...new Set(sessRows.map(r => String(r.session_id || '').trim()).filter(Boolean))];
            if (sids.length > 0) {
                const sidPlaceholders = sids.map(() => '?').join(',');
                const [delMsgRes] = await conn.query(
                    `DELETE FROM chat_messages WHERE session_id IN (${sidPlaceholders}) AND mes_index > ?`,
                    [...sids, targetIdx],
                );
                chatMessagesDeleted = Number(delMsgRes?.affectedRows || 0);
                for (const sid of sids) {
                    const [[cntRow]] = await conn.query(
                        `SELECT COUNT(*) AS cnt FROM chat_messages WHERE session_id = ?`,
                        [sid],
                    );
                    await conn.query(
                        `UPDATE chat_sessions SET message_count = ? WHERE session_id = ?`,
                        [Number(cntRow?.cnt || 0), sid],
                    );
                }
            }

            const [delSomRes] = await conn.query(
                `DELETE FROM character_somatic_history WHERE (chat_id = ? OR chat_id = ?) AND message_index > ?`,
                [cleanChat, jsonlChat, targetIdx],
            );
            const somaticHistoryDeleted = Number(delSomRes?.affectedRows || 0);

            // Soft-delete turn-stamped lore_fragments where source_chat ends with #<turn> > targetIdx
            let loreFragmentsDeactivated = 0;
            const [fragCandidates] = await conn.query(
                `SELECT fragment_id, source_chat FROM lore_fragments WHERE is_active = 1 AND (source_chat LIKE ? OR source_chat LIKE ?)`,
                [`${cleanChat}#%`, `${jsonlChat}#%`],
            );
            const fragIdsToDeactivate = [];
            for (const f of fragCandidates) {
                const m = String(f.source_chat || '').match(/#(\d+)$/);
                if (m && Number(m[1]) > targetIdx) {
                    fragIdsToDeactivate.push(Number(f.fragment_id));
                }
            }
            const validFragIds = [...new Set(fragIdsToDeactivate.map(Number).filter(n => Number.isInteger(n) && n > 0))];
            if (validFragIds.length > 0) {
                const fragPlaceholders = validFragIds.map(() => '?').join(',');
                const [updFragRes] = await conn.query(
                    `UPDATE lore_fragments SET is_active = 0 WHERE fragment_id IN (${fragPlaceholders})`,
                    validFragIds,
                );
                loreFragmentsDeactivated = Number(updFragRes?.affectedRows || 0);
            }

            await conn.commit();
            res.json({
                ok: true,
                chat_id: cleanChat,
                target_message_index: targetIdx,
                rolledBack: {
                    chatMessages: chatMessagesDeleted,
                    somaticHistory: somaticHistoryDeleted,
                    loreFragments: loreFragmentsDeactivated,
                },
            });
        } catch (err) {
            await conn.rollback();
            console.error('[nexcore] POST /timeline/rewind error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });

    function resolveArchiveStUser(req) {
        return String(req?.user?.profile?.handle || req?.user?.handle || 'default-user').trim() || 'default-user';
    }

    function isArchiveStAdmin(req) {
        if (!req?.user?.profile) return true;
        return Boolean(req.user.profile.admin);
    }

    function getUserChatsDirs(req) {
        const dirs = [];
        if (req?.user?.directories?.chats) dirs.push(req.user.directories.chats);
        if (req?.user?.directories?.groupChats) dirs.push(req.user.directories.groupChats);
        if (req?.user?.directories?.root) {
            dirs.push(path.join(req.user.directories.root, 'chats'));
            dirs.push(path.join(req.user.directories.root, 'group chats'));
            dirs.push(path.join(req.user.directories.root, 'group_chats'));
        }
        if (dirs.length === 0) {
            const handle = resolveArchiveStUser(req);
            const userBase = path.join(process.cwd(), 'data', handle);
            dirs.push(path.join(userBase, 'chats'));
            dirs.push(path.join(userBase, 'group chats'));
            dirs.push(path.join(userBase, 'group_chats'));
        }
        return [...new Set(dirs.map(d => path.resolve(d)))].filter(d => fs.existsSync(d));
    }

    async function isChatOwnedByOtherUser(conn, cleanChat, jsonlChat, currentUser) {
        try {
            const [[sRow]] = await conn.query(
                `SELECT st_user FROM chat_sessions WHERE (chat_name = ? OR chat_name = ?) AND st_user IS NOT NULL AND st_user <> '' AND st_user <> ? LIMIT 1`,
                [cleanChat, jsonlChat, currentUser],
            );
            if (sRow) return true;
        } catch { /* ignore */ }
        try {
            const [[aRow]] = await conn.query(
                `SELECT st_user FROM chat_archive WHERE (chat_id = ? OR chat_id = ? OR source_chat_file = ? OR source_chat_file = ?) AND st_user IS NOT NULL AND st_user <> '' AND st_user <> ? LIMIT 1`,
                [cleanChat, jsonlChat, cleanChat, jsonlChat, currentUser],
            );
            if (aRow) return true;
        } catch { /* ignore */ }
        return false;
    }

    async function inspectChatScopedData(conn, cleanChat, jsonlChat, currentUser) {
        const counts = {
            chatSessions: 0,
            chatMessages: 0,
            chatArchive: 0,
            somaticHistory: 0,
            turnSnapshots: 0,
            loreFragments: 0,
        };
        let sessionIds = [];
        let fragmentIds = [];

        try {
            const [sessRows] = await conn.query(
                `SELECT session_id FROM chat_sessions WHERE (chat_name = ? OR chat_name = ?) AND st_user = ?`,
                [cleanChat, jsonlChat, currentUser],
            );
            sessionIds = [...new Set(sessRows.map(r => String(r.session_id || '').trim()).filter(Boolean))];
            counts.chatSessions = sessionIds.length;
            if (sessionIds.length > 0) {
                const ph = sessionIds.map(() => '?').join(',');
                const [[msgCnt]] = await conn.query(
                    `SELECT COUNT(*) AS cnt FROM chat_messages WHERE session_id IN (${ph})`,
                    sessionIds,
                );
                counts.chatMessages = Number(msgCnt?.cnt || 0);
            }
        } catch { /* optional table */ }

        try {
            const [[archCnt]] = await conn.query(
                `SELECT COUNT(*) AS cnt FROM chat_archive WHERE (chat_id = ? OR chat_id = ? OR source_chat_file = ? OR source_chat_file = ?) AND st_user = ?`,
                [cleanChat, jsonlChat, cleanChat, jsonlChat, currentUser],
            );
            counts.chatArchive = Number(archCnt?.cnt || 0);
        } catch { /* optional table */ }

        try {
            const [[somCnt]] = await conn.query(
                `SELECT COUNT(*) AS cnt FROM character_somatic_history WHERE chat_id = ? OR chat_id = ?`,
                [cleanChat, jsonlChat],
            );
            counts.somaticHistory = Number(somCnt?.cnt || 0);
        } catch { /* optional table */ }

        try {
            const [[snapCnt]] = await conn.query(
                `SELECT COUNT(*) AS cnt FROM turn_mutation_snapshots WHERE chat_id = ? OR chat_id = ?`,
                [cleanChat, jsonlChat],
            );
            counts.turnSnapshots = Number(snapCnt?.cnt || 0);
        } catch { /* optional table */ }

        try {
            const [fragRows] = await conn.query(
                `SELECT fragment_id FROM lore_fragments WHERE source_chat = ? OR source_chat = ? OR source_chat LIKE ? OR source_chat LIKE ?`,
                [cleanChat, jsonlChat, `${cleanChat}#%`, `${jsonlChat}#%`],
            );
            fragmentIds = [...new Set(fragRows.map(r => Number(r.fragment_id)).filter(n => Number.isInteger(n) && n > 0))];
            counts.loreFragments = fragmentIds.length;
        } catch { /* optional table */ }

        const totalCount =
            counts.chatSessions +
            counts.chatMessages +
            counts.chatArchive +
            counts.somaticHistory +
            counts.turnSnapshots +
            counts.loreFragments;

        return { counts, totalCount, sessionIds, fragmentIds };
    }

    router.post('/chat/scrub-preview', async (req, res) => {
        const chatIdRaw = String(req.body?.chat_id || '').trim();
        if (!chatIdRaw) {
            return res.status(400).json({ ok: false, error: 'chat_id is required' });
        }
        const cleanChat = chatIdRaw.replace(/\.jsonl$/i, '');
        const jsonlChat = `${cleanChat}.jsonl`;
        const currentUser = resolveArchiveStUser(req);
        const db = getPool();
        await ensureLoreSettingsTable(db);
        const conn = await db.getConnection();
        try {
            const info = await inspectChatScopedData(conn, cleanChat, jsonlChat, currentUser);
            if (info.sessionIds.length === 0 && info.counts.chatArchive === 0) {
                if (await isChatOwnedByOtherUser(conn, cleanChat, jsonlChat, currentUser)) {
                    return res.status(403).json({ ok: false, error: 'Forbidden: chat belongs to another user' });
                }
            }
            res.json({
                ok: true,
                chat_id: cleanChat,
                totalCount: info.totalCount,
                counts: info.counts,
            });
        } catch (err) {
            console.error('[nexcore] POST /chat/scrub-preview error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });

    router.post('/chat/scrub', async (req, res) => {
        const chatIdRaw = String(req.body?.chat_id || '').trim();
        if (!chatIdRaw) {
            return res.status(400).json({ ok: false, error: 'chat_id is required' });
        }
        const cleanChat = chatIdRaw.replace(/\.jsonl$/i, '');
        const jsonlChat = `${cleanChat}.jsonl`;
        const currentUser = resolveArchiveStUser(req);
        const db = getPool();
        await ensureLoreSettingsTable(db);
        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();
            const info = await inspectChatScopedData(conn, cleanChat, jsonlChat, currentUser);
            if (info.sessionIds.length === 0 && info.counts.chatArchive === 0) {
                if (await isChatOwnedByOtherUser(conn, cleanChat, jsonlChat, currentUser)) {
                    await conn.rollback();
                    return res.status(403).json({ ok: false, error: 'Forbidden: chat belongs to another user' });
                }
            }
            const deleted = {
                chatSessions: 0,
                chatMessages: 0,
                chatArchive: 0,
                somaticHistory: 0,
                turnSnapshots: 0,
                loreFragments: 0,
            };

            if (info.sessionIds.length > 0) {
                const ph = info.sessionIds.map(() => '?').join(',');
                try {
                    const [mRes] = await conn.query(`DELETE FROM chat_messages WHERE session_id IN (${ph})`, info.sessionIds);
                    deleted.chatMessages = Number(mRes?.affectedRows || 0);
                } catch { /* ignore */ }
                try {
                    const [sRes] = await conn.query(`DELETE FROM chat_sessions WHERE session_id IN (${ph}) AND st_user = ?`, [...info.sessionIds, currentUser]);
                    deleted.chatSessions = Number(sRes?.affectedRows || 0);
                } catch { /* ignore */ }
            }

            try {
                const [aRes] = await conn.query(
                    `DELETE FROM chat_archive WHERE (chat_id = ? OR chat_id = ? OR source_chat_file = ? OR source_chat_file = ?) AND st_user = ?`,
                    [cleanChat, jsonlChat, cleanChat, jsonlChat, currentUser],
                );
                deleted.chatArchive = Number(aRes?.affectedRows || 0);
            } catch { /* ignore */ }

            try {
                const [somRes] = await conn.query(
                    `DELETE FROM character_somatic_history WHERE chat_id = ? OR chat_id = ?`,
                    [cleanChat, jsonlChat],
                );
                deleted.somaticHistory = Number(somRes?.affectedRows || 0);
            } catch { /* ignore */ }

            try {
                const [snapRes] = await conn.query(
                    `DELETE FROM turn_mutation_snapshots WHERE chat_id = ? OR chat_id = ?`,
                    [cleanChat, jsonlChat],
                );
                deleted.turnSnapshots = Number(snapRes?.affectedRows || 0);
            } catch { /* ignore */ }

            if (info.fragmentIds.length > 0) {
                const ph = info.fragmentIds.map(() => '?').join(',');
                try {
                    await conn.query(`DELETE FROM fragment_entity_map WHERE fragment_id IN (${ph})`, info.fragmentIds);
                } catch { /* ignore */ }
                try {
                    const [fRes] = await conn.query(`DELETE FROM lore_fragments WHERE fragment_id IN (${ph})`, info.fragmentIds);
                    deleted.loreFragments = Number(fRes?.affectedRows || 0);
                } catch { /* ignore */ }
            }

            await conn.commit();
            const totalDeleted =
                deleted.chatSessions +
                deleted.chatMessages +
                deleted.chatArchive +
                deleted.somaticHistory +
                deleted.turnSnapshots +
                deleted.loreFragments;
            res.json({
                ok: true,
                chat_id: cleanChat,
                totalDeleted,
                deleted,
            });
        } catch (err) {
            await conn.rollback();
            console.error('[nexcore] POST /chat/scrub error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });

    const CHAT_ARCHIVE_STOPWORDS = new Set([
        'that', 'this', 'with', 'from', 'have', 'been', 'were', 'what', 'when', 'where', 'which',
        'there', 'their', 'about', 'would', 'could', 'should', 'your', 'just', 'like', 'know',
        'into', 'over', 'some', 'them', 'then', 'than', 'more', 'very', 'here', 'well', 'right',
        'look', 'looking', 'looked', 'back', 'down', 'away', 'around', 'still', 'even', 'much',
        'good', 'really', 'going', 'want', 'make', 'made', 'said', 'says', 'think', 'feeling',
    ]);

    async function buildTier3EpisodicRecall(db, { activeRealmId, chatId, activeNames, recentMessages, currentMessageCount }) {
        if (!activeRealmId || (!chatId && (!activeNames || activeNames.length === 0))) {
            return '';
        }
        const olderCutoff = Math.max(0, Number(currentMessageCount || 0) - 5);
        if (olderCutoff <= 0) return '';

        const lastTwo = (Array.isArray(recentMessages) ? recentMessages : []).slice(-2);
        const rawText = lastTwo.map(m => String(m?.text || '')).join(' ');
        const words = (rawText.match(/[A-Za-z]{5,}/g) || [])
            .map(w => w.toLowerCase())
            .filter(w => !CHAT_ARCHIVE_STOPWORDS.has(w));
        const terms = [...new Set(words)].slice(0, 4);
        if (terms.length === 0) return '';

        const boolQuery = terms.join(' ');
        const scopeConds = [];
        const scopeParams = [Number(activeRealmId), olderCutoff];

        if (chatId) {
            scopeConds.push('chat_id = ?');
            scopeParams.push(String(chatId));
        }
        if (activeNames && activeNames.length > 0) {
            scopeConds.push(`LOWER(group_or_char_name) IN (${activeNames.map(() => '?').join(',')})`);
            scopeParams.push(...activeNames.map(n => n.toLowerCase()));
        }
        scopeParams.push(boolQuery);

        let rows = [];
        try {
            const [caRows] = await db.query(
                `SELECT message_index, sender_name, content
                 FROM chat_archive
                 WHERE realm_id = ?
                   AND message_index < ?
                   AND (${scopeConds.join(' OR ')})
                   AND MATCH(content) AGAINST(? IN BOOLEAN MODE)
                 LIMIT 25`,
                scopeParams,
            );
            rows = [...(Array.isArray(caRows) ? caRows : [])]
                .sort((a, b) => Number(b.message_index || 0) - Number(a.message_index || 0))
                .slice(0, 5);
        } catch {
            rows = [];
        }

        const combinedRows = [...rows];

        // Also search migrated chat_messages strictly partitioned by realm_id (2-step lookup, no JOIN/ORDER BY)
        if (combinedRows.length < 5) {
            const sessScopeConds = [];
            const sessParams = [String(activeRealmId)];
            if (chatId) {
                sessScopeConds.push('chat_name = ?');
                sessParams.push(String(chatId));
            }
            if (activeNames && activeNames.length > 0) {
                sessScopeConds.push(`LOWER(owner_key) IN (${activeNames.map(() => '?').join(',')})`);
                sessParams.push(...activeNames.map(n => n.toLowerCase()));
            }
            try {
                const [sessRows] = await db.query(
                    `SELECT session_id
                     FROM chat_sessions
                     WHERE realm_id = ?
                       AND is_deleted = 0
                       AND (${sessScopeConds.join(' OR ')})
                     LIMIT 50`,
                    sessParams,
                );
                const sessionIds = (Array.isArray(sessRows) ? sessRows : [])
                    .map(s => s.session_id)
                    .filter(Boolean);
                if (sessionIds.length > 0) {
                    const [cmRows] = await db.query(
                        `SELECT mes_index AS message_index, name AS sender_name, mes AS content
                         FROM chat_messages
                         WHERE session_id IN (?)
                           AND is_system = 0
                           AND mes_index < ?
                           AND MATCH(mes) AGAINST(? IN BOOLEAN MODE)
                         LIMIT 25`,
                        [sessionIds, olderCutoff, boolQuery],
                    );
                    const sortedCm = [...(Array.isArray(cmRows) ? cmRows : [])]
                        .sort((a, b) => Number(b.message_index || 0) - Number(a.message_index || 0));
                    const seenSnippets = new Set(combinedRows.map(r => `${r.message_index}:${String(r.content || '').slice(0, 80)}`));
                    for (const mr of sortedCm) {
                        const sig = `${mr.message_index}:${String(mr.content || '').slice(0, 80)}`;
                        if (!seenSnippets.has(sig) && combinedRows.length < 5) {
                            seenSnippets.add(sig);
                            combinedRows.push(mr);
                        }
                    }
                }
            } catch {
                // ignore if fulltext query has no valid tokens
            }
        }

        if (combinedRows.length === 0) return '';

        const lines = [];
        let chars = 0;
        const maxTier3Chars = 2400; // ~600 tokens max
        for (const r of [...combinedRows].reverse()) {
            const snippet = String(r.content || '').replace(/\s+/g, ' ').trim().slice(0, 420);
            const line = `- [#${r.message_index}] ${r.sender_name}: ${snippet}`;
            if (chars + line.length > maxTier3Chars && lines.length > 0) break;
            lines.push(line);
            chars += line.length;
        }
        return lines.length > 0 ? `[Episodic Memory — Earlier in this Realm]\n${lines.join('\n')}` : '';
    }

    const handleQuery = async (req, res) => {
        const queryStartMs = Date.now();
        try {
            const {
                characters = [],
                sceneText = '',
                maxChars = 0,
                active_realm = 'auto',
                include_archived_arcs = false,
                active_arc = '',
                proactiveMode = 'balanced',
                characterAgenda = '',
                recentMessages = [],
                chatId = '',
                currentMessageCount = 0,
            } = req.body || {};

            const allowDirectorBooth = isDirectorBoothMode(req);
            const activeNames = (Array.isArray(characters) ? characters : [])
                .map(c => String(c || '').trim().toLowerCase())
                .filter(Boolean);
            const activeSlugs = new Set(activeNames.map(slugify));
            const sceneLower = String(sceneText || '').toLowerCase();

            const db = getPool();
            const staffActive = isStaffParticipant(activeNames);

            const tRealmStart = Date.now();
            const realmRows = await getCanonicalRealmsList(db);
            let activeRealm = null;
            const reqRealmSlug = String(active_realm || 'auto').trim().toLowerCase();
            if (reqRealmSlug && reqRealmSlug !== 'auto' && reqRealmSlug !== 'all') {
                activeRealm = realmRows.find(r => String(r.realm_slug || '').toLowerCase() === reqRealmSlug) || null;
            }
            if (!activeRealm && (activeSlugs.size > 0 || activeNames.length > 0)) {
                const nameArr = [...activeNames];
                const slugArr = [...activeSlugs];
                const [entRealmRows] = await db.query(
                    `SELECT DISTINCT home_realm_id FROM entities
                     WHERE entity_type = 'character' AND home_realm_id IS NOT NULL
                       AND (${slugArr.length ? 'slug IN (?)' : '0=1'} OR ${nameArr.length ? 'LOWER(display_name) IN (?)' : '0=1'})`,
                    [...(slugArr.length ? [slugArr] : []), ...(nameArr.length ? [nameArr] : [])],
                );
                if (entRealmRows.length === 1) {
                    const matchedId = Number(entRealmRows[0].home_realm_id);
                    activeRealm = realmRows.find(r => Number(r.realm_id) === matchedId) || null;
                }
            }
            if (!activeRealm) {
                activeRealm = detectRealmSlugFromContext(active_realm, activeNames, sceneText, realmRows);
            }
            const realmMs = Date.now() - tRealmStart;

            const recentWindowText = (Array.isArray(recentMessages) && recentMessages.length > 0)
                ? recentMessages.slice(-5).map(m => `${m?.name || ''}: ${m?.text || ''}`).join('\n')
                : String(sceneText || '').slice(-4000);

            const activeRealmIdNum = activeRealm?.realm_id ? Number(activeRealm.realm_id) : null;
            const isStoryRealmExplicit = Boolean(activeRealm?.realm_slug)
                && activeRealm.realm_slug !== 'Director_Booth'
                && activeRealm.realm_slug !== 'nexcore_guide';
            const isConciergeChatPre = activeNames.some(n => /^holly\s*\(nexcore\s*concierge\)$/i.test(String(n || '').trim()))
                || activeSlugs.has('holly_nexcore_concierge')
                || activeSlugs.has('holly-nexcore-concierge')
                || String(activeRealm?.realm_slug || '') === 'nexcore_guide';
            const directorBoothActivePre = isConciergeChatPre
                || String(activeRealm?.realm_slug || '') === 'Director_Booth'
                || String(activeRealm?.realm_name || '').includes('Director_Booth')
                || (allowDirectorBooth && !isStoryRealmExplicit);
            const isHollyActive = isConciergeChatPre || (directorBoothActivePre && activeSlugs.has('holly'));

            // Build SQL-pushed WHERE filters for lore_fragments
            const fragWhere = ['f.is_enabled = 1'];
            const fragParams = [];

            if (!allowDirectorBooth && !isHollyActive) {
                fragWhere.push(`(rm.realm_slug IS NULL OR rm.realm_slug <> 'Director_Booth')`);
            }
            if (reqRealmSlug !== 'all' && activeRealmIdNum && !isHollyActive) {
                fragWhere.push(`(f.realm_id IS NULL OR f.realm_id = ? OR f.realm_id = 6 OR UPPER(COALESCE(rm.realm_slug, '')) = 'ALL')`);
                fragParams.push(activeRealmIdNum);
            }
            if (!include_archived_arcs) {
                fragWhere.push(`(f.is_archived_arc = 0 OR f.fragment_type = 'character_growth')`);
            }
            // Recap Guard in SQL: exclude scene_recap and >1800 char dumps unless character_growth
            fragWhere.push(`((f.fragment_type <> 'scene_recap' AND LENGTH(f.content) <= 1800) OR f.fragment_type = 'character_growth')`);

            // Candidate pre-filter before GROUP_CONCAT entity join
            const candOr = [
                `f.is_constant = 1`,
                `f.fragment_type = 'toolkit'`,
                `(f.trigger_keys IS NOT NULL AND f.trigger_keys <> '' AND f.trigger_keys <> '[]')`,
            ];
            if (activeSlugs.size > 0 || activeNames.length > 0) {
                const nameArr = [...activeNames];
                const slugArr = [...activeSlugs];
                candOr.push(
                    `EXISTS (SELECT 1 FROM fragment_entity_map fem2 INNER JOIN entities e2 ON e2.entity_id = fem2.entity_id WHERE fem2.fragment_id = f.fragment_id AND (${slugArr.length ? 'e2.slug IN (?)' : '0=1'} OR ${nameArr.length ? 'LOWER(e2.display_name) IN (?)' : '0=1'}))`,
                );
                if (slugArr.length) fragParams.push(slugArr);
                if (nameArr.length) fragParams.push(nameArr);
            }
            fragWhere.push(`(${candOr.join(' OR ')})`);

            let fragsMs = 0;
            let stateMs = 0;
            let tier3Ms = 0;

            const fragsPromise = (async () => {
                const t0 = Date.now();
                const [r] = await db.query(`
                    SELECT
                        f.fragment_id,
                        f.realm_id,
                        f.fragment_type,
                        f.story_arc,
                        f.source_lorebook,
                        f.is_archived_arc,
                        f.is_active,
                        rm.realm_slug,
                        rm.realm_name,
                        f.title,
                        f.content,
                        f.trigger_keys,
                        f.is_keyword_only,
                        f.priority,
                        f.is_constant,
                        f.visibility,
                        f.origin_location_id,
                        f.source_chat,
                        f.witnessed_by_json,
                        f.known_by_json,
                        f.visibility_scope,
                        GROUP_CONCAT(DISTINCT e.slug SEPARATOR '\n') AS entity_slugs,
                        GROUP_CONCAT(DISTINCT e.display_name SEPARATOR '\n') AS entity_names,
                        GROUP_CONCAT(DISTINCT CASE WHEN e.entity_type = 'character' THEN e.slug END SEPARATOR '\n') AS char_entity_slugs,
                        GROUP_CONCAT(DISTINCT CASE WHEN e.entity_type = 'character' THEN LOWER(e.display_name) END SEPARATOR '\n') AS char_entity_names,
                        GROUP_CONCAT(DISTINCT CASE WHEN fem.relation_role = 'character_growth' THEN e.slug END SEPARATOR '\n') AS growth_slugs,
                        GROUP_CONCAT(DISTINCT CASE WHEN fem.relation_role = 'character_growth' THEN LOWER(e.display_name) END SEPARATOR '\n') AS growth_names,
                        MAX(CASE WHEN fem.relation_role = 'character_growth' THEN 1 ELSE 0 END) AS is_growth_record
                    FROM lore_fragments f
                    LEFT JOIN realms rm ON rm.realm_id = f.realm_id
                    LEFT JOIN fragment_entity_map fem ON fem.fragment_id = f.fragment_id
                    LEFT JOIN entities e ON e.entity_id = fem.entity_id
                    WHERE ${fragWhere.join(' AND ')}
                    GROUP BY f.fragment_id
                    ORDER BY f.is_constant DESC, f.priority DESC, f.fragment_id ASC
                `, fragParams);
                fragsMs = Date.now() - t0;
                return r;
            })();

            const statePromise = (async () => {
                if (activeSlugs.size === 0 && activeNames.length === 0) return [];
                const t0 = Date.now();
                const realmStateFilter = activeRealmIdNum
                    ? `AND (s.home_realm_id = ? OR s.home_realm_id = 6 OR EXISTS (SELECT 1 FROM entity_realms er WHERE er.entity_id = s.entity_id AND er.realm_id = ?))`
                    : '';
                const stateParams = activeRealmIdNum ? [activeRealmIdNum, activeRealmIdNum] : [];
                const [r] = await db.query(`
                    SELECT
                        s.entity_id AS subject_entity_id,
                        s.display_name,
                        s.slug,
                        r.predicate,
                        r.notes,
                        o.display_name AS object_name
                    FROM entity_relationships r
                    INNER JOIN entities s ON s.entity_id = r.subject_entity_id
                    LEFT JOIN entities o ON o.entity_id = r.object_entity_id
                    WHERE s.entity_type = 'character'
                      ${realmStateFilter}
                      AND r.predicate IN ('currently_located_in', 'currently_wearing', 'assigned_to', 'status')
                    ORDER BY s.display_name ASC
                `, stateParams);
                stateMs = Date.now() - t0;
                return r;
            })();

            const notesPromise = (async () => {
                try {
                    const noteRealmId = activeRealmIdNum || 6;
                    const dbNoteClause = allowDirectorBooth ? '' : 'AND realm_id <> 5';
                    const [nr] = await db.query(
                        `SELECT note_id, title, content, realm_id, injection_depth, sort_order
                         FROM lodge_authors_notes
                         WHERE is_enabled = 1 AND (realm_id = 6 OR realm_id = ?) ${dbNoteClause}
                         ORDER BY injection_depth ASC, sort_order ASC, note_id ASC`,
                        [noteRealmId],
                    );
                    return nr;
                } catch (anErr) {
                    console.warn('[nexcore] Failed loading lodge_authors_notes:', anErr.message);
                    return [];
                }
            })();

            const tier3Promise = (async () => {
                const t0 = Date.now();
                const resText = await buildTier3EpisodicRecall(db, {
                    activeRealmId: activeRealm?.realm_id || null,
                    chatId,
                    activeNames,
                    recentMessages,
                    currentMessageCount,
                });
                tier3Ms = Date.now() - t0;
                return resText;
            })();

            const rosterPromise = (async () => {
                if (!directorBoothActivePre) return [];
                try {
                    const recentHay = [
                        ...(activeNames || []),
                        ...(Array.isArray(recentMessages) ? recentMessages.slice(-3).map(m => String(m?.text || m?.mes || '')) : []),
                        String(sceneText || '').slice(-1500),
                    ].join('\n').toLowerCase();
                    const [allChars] = await db.query(
                        `SELECT
                           e.display_name,
                           e.character_key,
                           COALESCE(MAX(CASE WHEN rel.predicate = 'assigned_to' THEN rel.notes END), '') AS role_assigned,
                           COALESCE(r.realm_name, 'Global') AS realm_name
                         FROM entities e
                         LEFT JOIN realms r ON r.realm_id = e.home_realm_id
                         LEFT JOIN entity_relationships rel ON rel.subject_entity_id = e.entity_id
                           AND rel.predicate = 'assigned_to'
                         WHERE e.entity_type = 'character'
                         GROUP BY e.entity_id, e.display_name, e.character_key, r.realm_name
                         ORDER BY e.display_name ASC`,
                    );
                    const activeSet = new Set((activeNames || []).map(n => String(n || '').toLowerCase()));
                    return allChars.filter((rr) => {
                        const dn = String(rr.display_name || '').trim().toLowerCase();
                        const ck = String(rr.character_key || '').trim().toLowerCase();
                        if (!dn) return false;
                        if (activeSet.has(dn) || (ck && activeSet.has(ck))) return true;
                        return dn.length >= 3 && new RegExp(`(?:^|[^a-z0-9_])${dn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9_])`, 'i').test(recentHay);
                    }).slice(0, 15);
                } catch (rosterErr) {
                    console.warn('[nexcore] Failed loading Director_Booth roster:', rosterErr.message);
                    return [];
                }
            })();

            const [rows, stateRows, noteRows, tier3EpisodicMemory, rosterRows] = await Promise.all([
                fragsPromise,
                statePromise,
                notesPromise,
                tier3Promise,
                rosterPromise,
                loadPersistedDebugSettings(db),
            ]);

            // Build [Current World State] & [Current Attire & Wardrobe] for active characters
            let stateBlock = '';
            let attireBlock = '';
            let waterfrontActive = false;
            if (stateRows.length > 0) {

                const byChar = new Map();
                const outfitIdsNeeded = [];
                for (const sr of stateRows) {
                    const slug = String(sr.slug || '');
                    const nameLower = String(sr.display_name || '').toLowerCase();
                    if (!activeSlugs.has(slug) && !activeNames.includes(nameLower)) {
                        continue;
                    }
                    if (!byChar.has(sr.display_name)) {
                        byChar.set(sr.display_name, {});
                    }
                    const entry = byChar.get(sr.display_name);
                    if (sr.predicate === 'currently_located_in') {
                        const locBase = String(sr.object_name || '').trim();
                        const locNote = String(sr.notes || '').trim();
                        entry.location = (locBase && locNote && locNote.toLowerCase() !== locBase.toLowerCase())
                            ? `${locBase} (${locNote})`
                            : (locBase || locNote);
                        const locLower = entry.location.toLowerCase();
                        if (locLower.includes('the beach') || locLower.includes('out boating')) {
                            waterfrontActive = true;
                        }
                    } else if (sr.predicate === 'currently_wearing') {
                        const parsed = parseWearingNote(sr.notes);
                        if (parsed.outfitId) {
                            entry.outfitId = parsed.outfitId;
                            outfitIdsNeeded.push(parsed.outfitId);
                        } else {
                            entry.wearing = parsed.customText;
                        }
                    } else if (sr.predicate === 'assigned_to') {
                        entry.assigned = sr.notes || '';
                    } else if (sr.predicate === 'status') {
                        entry.status = sr.notes || '';
                    }
                }

                const entityIdsForAttire = [...new Set(stateRows.map(sr => Number(sr.subject_entity_id || 0)).filter(id => id > 0))];
                const attireStateMap = new Map();
                if (entityIdsForAttire.length > 0) {
                    try {
                        const [casRows] = await db.query(
                            `SELECT entity_id, outfit_id, slots_json FROM character_attire_state WHERE entity_id IN (${entityIdsForAttire.map(() => '?').join(',')})`,
                            entityIdsForAttire,
                        );
                        for (const cr of casRows) {
                            attireStateMap.set(Number(cr.entity_id), cr);
                        }
                    } catch { /* ignore if table not ready */ }
                }
                const charIdByName = new Map();
                for (const sr of stateRows) {
                    if (sr.display_name && sr.subject_entity_id) {
                        charIdByName.set(sr.display_name, Number(sr.subject_entity_id));
                    }
                }

                const outfitMap = await fetchOutfitMapByIds(db, outfitIdsNeeded);
                const stateLines = [];
                const attireLines = [];
                for (const [charName, st] of byChar.entries()) {
                    const parts = [];
                    const cid = charIdByName.get(charName);
                    const cas = cid ? attireStateMap.get(cid) : null;
                    if (st.location) parts.push(`Location: ${st.location}`);
                    if (st.outfitId && outfitMap.has(st.outfitId)) {
                        const o = outfitMap.get(st.outfitId);
                        parts.push(`Attire: ${o.outfit_name}`);
                        const rawSlots = (cas && Number(cas.outfit_id) === Number(o.outfit_id)) ? cas.slots_json : o.slots_json;
                        const compiled = compileSlotAttireContext(charName, o.outfit_name, o.category || 'general', o.outfit_description, rawSlots);
                        attireLines.push(`- ${charName} (${o.outfit_name} — ${o.category || 'general'}):\n  ${compiled}`);
                    } else if (cas?.slots_json) {
                        parts.push(`Attire: ${st.wearing || 'Custom'}`);
                        const compiled = compileSlotAttireContext(charName, 'Custom', 'general', st.wearing || '', cas.slots_json);
                        attireLines.push(`- ${charName}:\n  ${compiled}`);
                    } else if (st.wearing) {
                        parts.push(`Attire: ${st.wearing}`);
                        attireLines.push(`- ${charName}:\n  ${st.wearing}`);
                    }
                    if (st.assigned) parts.push(`Assigned: ${st.assigned}`);
                    if (st.status) parts.push(`Status: ${st.status}`);
                    if (parts.length > 0) {
                        stateLines.push(`- ${charName}: ${parts.join(' | ')}`);
                    }
                }
                if (stateLines.length > 0) {
                    stateBlock = stateLines.join('\n');
                }
                if (attireLines.length > 0) {
                    attireBlock = attireLines.join('\n');
                }
            }

            const candidates = [];
            for (const row of rows) {
                const realmSlug = String(row.realm_slug || '');
                const isDirectorBoothRow = realmSlug === 'Director_Booth';
                const isAllRealmRow = realmSlug.toUpperCase() === 'ALL';
                if (!allowDirectorBooth && isDirectorBoothRow) {
                    continue;
                }

                // 1. Hard Realm Gate (applies to ALL fragments including is_constant = 1)
                if (reqRealmSlug !== 'all' && row.realm_id && !isAllRealmRow && activeRealm?.realm_id && Number(row.realm_id) !== Number(activeRealm.realm_id)) {
                    continue;
                }

                const triggerKeys = parseJsonArray(row.trigger_keys);
                const entitySlugs = row.entity_slugs ? row.entity_slugs.split('\n').filter(Boolean) : [];
                const entityNames = row.entity_names ? row.entity_names.split('\n').map(n => n.toLowerCase()).filter(Boolean) : [];
                const charEntitySlugs = row.char_entity_slugs ? row.char_entity_slugs.split('\n').filter(Boolean) : [];
                const charEntityNames = row.char_entity_names ? row.char_entity_names.split('\n').map(n => n.toLowerCase()).filter(Boolean) : [];
                const growthSlugs = row.growth_slugs ? row.growth_slugs.split('\n').filter(Boolean) : [];
                const growthNames = row.growth_names ? row.growth_names.split('\n').filter(Boolean) : [];
                const isGrowthRecord = Boolean(row.is_growth_record) || row.fragment_type === 'character_growth';
                const visibility = row.visibility || 'participants_only';

                const isActiveGrowth = isGrowthRecord && (
                    growthSlugs.some(s => activeSlugs.has(s)) ||
                    growthNames.some(n => activeNames.includes(n))
                );

                // Do not leak another character's living growth record when they are not in the chat
                if (isGrowthRecord && !isActiveGrowth) {
                    continue;
                }

                // 2. Active-Cast Entity Gate: character-linked fragments only inject if a linked character is active or explicitly mentioned in recent window
                if (charEntityNames.length > 0 || charEntitySlugs.length > 0) {
                    const charActive =
                        charEntitySlugs.some(s => activeSlugs.has(s)) ||
                        charEntityNames.some(n => activeNames.includes(n));
                    const charMentioned = charEntityNames.some(n => isExactCapitalizedMention(n, recentWindowText));
                    if (!charActive && !charMentioned) {
                        continue;
                    }
                }

                const isConstant = Boolean(row.is_constant);
                const entityMatch =
                    entitySlugs.some(s => activeSlugs.has(s)) ||
                    entityNames.some(n => activeNames.includes(n));
                const keyMatch = triggerKeys.some(k => {
                    const kl = String(k || '').trim().toLowerCase();
                    if (kl.length < 4) return false;
                    return sceneLower.includes(kl) || activeNames.some(name => name.includes(kl) || kl.includes(name));
                });

                const fragmentType = row.fragment_type || 'world_lore';
                const storyArc = row.story_arc || null;
                const isArchivedArc = Boolean(row.is_archived_arc);
                const isActive = row.is_active === undefined ? true : Boolean(row.is_active);
                const isKeywordOnly = Boolean(row.is_keyword_only) || fragmentType === 'kb';

                // Recap / Heavy Explicit Guard: exclude full distilled story-beat recaps or >1800 char dumps unless exact title matched
                const isRecapOrHeavy =
                    fragmentType === 'scene_recap' ||
                    /##\s*Story Beats/i.test(row.content || '') ||
                    String(row.content || '').length > 1800;
                const exactTitleMatch = Boolean(
                    row.title &&
                    String(row.title).trim().length >= 4 &&
                    recentWindowText.toLowerCase().includes(String(row.title).trim().toLowerCase()),
                );
                if (isRecapOrHeavy && !exactTitleMatch && !isActiveGrowth) {
                    continue;
                }

                // Active-realm content prefix guard: exclude explicit [Estate Context: <Other Estate>]
                const estatePrefixMatch = String(row.content || '').trim().match(/^\[Estate Context:\s*([^\]]+)\]/i);
                if (estatePrefixMatch && activeRealm?.realm_name) {
                    const prefixEstate = estatePrefixMatch[1].trim().toLowerCase();
                    if (prefixEstate && prefixEstate !== String(activeRealm.realm_name).trim().toLowerCase()) {
                        continue;
                    }
                }

                // Director's Toolkit entries: only inject when is_active = 1 and not archived
                if (fragmentType === 'toolkit') {
                    if (!isActive || isArchivedArc) {
                        continue;
                    }
                    candidates.push({
                        fragment_id: row.fragment_id,
                        title: row.title,
                        content: sanitizeLoreContent(row.content),
                        trigger_keys: triggerKeys,
                        priority: Number(row.priority),
                        is_constant: true,
                        visibility: 'public',
                        fragment_type: 'toolkit',
                        story_arc: storyArc,
                        is_archived_arc: false,
                        source_chat: row.source_chat,
                        matched_by: 'toolkit',
                        tier: 1,
                    });
                    continue;
                }

                if (!isActiveGrowth && !isConstant) {
                    if (visibility === 'participants_only' && !entityMatch) {
                        continue;
                    }
                    if (visibility === 'staff_only' && (!staffActive || (!entityMatch && !keyMatch))) {
                        continue;
                    }
                    if ((visibility === 'public' || visibility === 'public_lodge') && !entityMatch && !keyMatch) {
                        continue;
                    }
                }

                const isCrossRealm = Boolean(
                    row.realm_id &&
                    activeRealm?.realm_id &&
                    Number(row.realm_id) !== Number(activeRealm.realm_id),
                );
                if (isCrossRealm && !isActiveGrowth && !(allowDirectorBooth && isDirectorBoothRow)) {
                    continue;
                }

                // Keyword-gated Knowledge Bases (is_keyword_only = 1 / fragment_type = 'kb')
                // only inject when trigger_keys is non-empty and sceneText matches a word/phrase boundary.
                if (isKeywordOnly) {
                    if (triggerKeys.length === 0) {
                        continue;
                    }
                    const kbKeyMatch = triggerKeys.some(k => {
                        const kl = String(k || '').trim().toLowerCase();
                        if (!kl) return false;
                        const escaped = kl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                        return new RegExp(`\\b${escaped}\\b`, 'i').test(sceneLower);
                    });
                    if (!kbKeyMatch) {
                        continue;
                    }
                }

                if (fragmentType === 'episodic_memory') {
                    if (active_arc && storyArc !== active_arc) {
                        continue;
                    }
                    const titleLower = String(row.title || '').toLowerCase();
                    const explicitSceneMatch = keyMatch || (titleLower.length >= 4 && sceneLower.includes(titleLower));
                    if (isArchivedArc && !include_archived_arcs && !explicitSceneMatch) {
                        continue;
                    }
                } else if (isArchivedArc && !include_archived_arcs) {
                    continue;
                }

                // Fog of War: if fragment is tagged with witnessed_by_json, require at least one active character/user to have witnessed it (unless Director_Booth)
                if (row.witnessed_by_json && !allowDirectorBooth && activeNames.length > 0) {
                    try {
                        const wParsed = typeof row.witnessed_by_json === 'string' ? JSON.parse(row.witnessed_by_json) : row.witnessed_by_json;
                        const wNames = Array.isArray(wParsed)
                            ? wParsed.map(x => String(x || '').toLowerCase())
                            : (Array.isArray(wParsed?.names) ? wParsed.names.map(x => String(x || '').toLowerCase()) : []);
                        if (wNames.length > 0 && !activeNames.some(an => wNames.includes(an))) {
                            continue;
                        }
                    } catch { /* ignore malformed witnessed_by_json */ }
                }

                // Tier 1: Global lodge constants & anchors; Tier 2: Active character growth; Tier 3: Entity/keyword matches
                const tier = isActiveGrowth ? 2 : ((isConstant || fragmentType === 'anchor') ? 1 : 3);
                const matchedBy = isActiveGrowth ? 'character_growth' : (isConstant ? 'constant' : (entityMatch ? 'entity' : 'keyword'));

                let cleanContent = sanitizeLoreContent(row.content);
                if (isCrossRealm && row.realm_name) {
                    cleanContent = `[Estate Context: ${row.realm_name}]\n${cleanContent}`;
                }
                candidates.push({
                    fragment_id: row.fragment_id,
                    title: row.title,
                    content: cleanContent,
                    trigger_keys: triggerKeys,
                    priority: Number(row.priority),
                    is_constant: isConstant,
                    visibility,
                    fragment_type: fragmentType,
                    visibility_scope: String(row.visibility_scope || 'public'),
                    known_by_json: row.known_by_json || null,
                    witnessed_by_json: row.witnessed_by_json || null,
                    story_arc: storyArc,
                    is_archived_arc: isArchivedArc,
                    source_chat: row.source_chat,
                    matched_by: matchedBy,
                    tier,
                });
            }

            candidates.sort((a, b) => (
                a.tier - b.tier ||
                b.priority - a.priority ||
                a.fragment_id - b.fragment_id
            ));

            const matched = [];
            const tier1Sections = [`Active Realm: ${activeRealm?.realm_name || 'Default World'}`];
            try {
                await ensureSprint73Schema(db);
                const envRid = Number(activeRealm?.realm_id || 1);
                const [envRows] = await db.query(`SELECT * FROM realm_environment WHERE realm_id = ? LIMIT 1`, [envRid]);
                if (envRows.length > 0) {
                    const envLine = formatEnvironmentLine(envRows[0], activeRealm?.realm_name || 'Default World');
                    if (envLine) tier1Sections.push(envLine);
                }
            } catch { /* non-fatal env lookup */ }
            try {
                await ensureSprint74Schema(db);
                const s74Rid = Number(activeRealm?.realm_id || 1);
                // Active locations from stateRows
                const activeLocIds = [...new Set((stateRows || []).filter(r => r.predicate === 'currently_located_in' && r.object_entity_id).map(r => Number(r.object_entity_id)))];
                if (activeLocIds.length > 0) {
                    const [objRows] = await db.query(
                        `SELECT wo.*, loc.display_name AS loc_name
                         FROM world_objects wo
                         LEFT JOIN entities loc ON loc.entity_id = wo.location_id
                         WHERE wo.realm_id = ? AND wo.location_id IN (?)
                         ORDER BY wo.object_id ASC LIMIT 25`,
                        [s74Rid, activeLocIds],
                    );
                    if (objRows.length > 0) {
                        const byLoc = new Map();
                        for (const o of objRows) {
                            const lname = o.loc_name || `Room #${o.location_id}`;
                            if (!byLoc.has(lname)) byLoc.set(lname, []);
                            let tags = [];
                            try {
                                const st = o.state_json ? JSON.parse(o.state_json) : {};
                                if (st.is_locked) tags.push('locked');
                                if (st.is_open) tags.push('open');
                                if (st.is_lit) tags.push('lit');
                                if (st.condition) tags.push(st.condition);
                            } catch { /* ignore */ }
                            byLoc.get(lname).push(`${o.name}${tags.length ? ` (${tags.join(', ')})` : ''}`);
                        }
                        for (const [lname, items] of byLoc.entries()) {
                            tier1Sections.push(`[Room Props — ${lname}: ${items.join(', ')}]`);
                        }
                    }
                }

                // Active Character Agendas for in-scene characters
                if (activeNames.length > 0) {
                    const [agRows] = await db.query(
                        `SELECT ca.goal_title, ca.phase, e.display_name
                         FROM character_agendas ca
                         JOIN entities e ON e.entity_id = ca.entity_id
                         WHERE ca.realm_id = ? AND ca.phase IN ('observing', 'maneuvering', 'executing')
                           AND LOWER(e.display_name) IN (?)
                         ORDER BY ca.agenda_id ASC LIMIT 10`,
                        [s74Rid, activeNames],
                    );
                    if (agRows.length > 0) {
                        const agList = agRows.map(a => `${a.display_name} (${a.phase}) — ${a.goal_title}`).join(' | ');
                        tier1Sections.push(`[Active Character Agendas: ${agList}]`);
                    }
                }

                // Evaluate World Triggers
                const [trigRows] = await db.query(
                    `SELECT * FROM world_triggers WHERE realm_id = ? AND is_active = 1 AND (one_shot = 0 OR has_fired = 0)`,
                    [s74Rid],
                );
                if (trigRows.length > 0) {
                    const [curEnvRows] = await db.query(`SELECT time_of_day FROM realm_environment WHERE realm_id = ? LIMIT 1`, [s74Rid]);
                    const curTod = String(curEnvRows[0]?.time_of_day || '').toLowerCase();
                    for (const tr of trigRows) {
                        let matchedTrig = false;
                        const cType = String(tr.condition_type || '');
                        const cVal = String(tr.condition_value || '').toLowerCase().trim();
                        if (cType === 'on_enter_location' && tr.location_id && activeLocIds.includes(Number(tr.location_id))) {
                            matchedTrig = true;
                        } else if (cType === 'on_time_of_day' && cVal && curTod === cVal) {
                            matchedTrig = true;
                        } else if (cType === 'on_keyword' && cVal && sceneLower.includes(cVal)) {
                            matchedTrig = true;
                        } else if (cType === 'on_object_state' && cVal && tr.location_id && activeLocIds.includes(Number(tr.location_id))) {
                            matchedTrig = true;
                        }
                        if (matchedTrig) {
                            if (tr.action_type === 'inject_director_note' && tr.action_payload) {
                                tier1Sections.push(`[Triggered Event — ${tr.trigger_name}: ${tr.action_payload}]`);
                            } else if (tr.action_type === 'unlock_edge' && tr.action_payload) {
                                const eid = Number(tr.action_payload);
                                if (Number.isInteger(eid) && eid > 0) {
                                    await db.query(`UPDATE location_edges SET is_locked = 0 WHERE edge_id = ?`, [eid]);
                                }
                            }
                            if (tr.one_shot) {
                                await db.query(`UPDATE world_triggers SET has_fired = 1 WHERE trigger_id = ?`, [tr.trigger_id]);
                            }
                        }
                    }
                }
            } catch { /* non-fatal sprint 7.4 query inject */ }
            const tier2Blocks = [];
            let tier2Chars = 0;
            const tier2Budget = Math.min(Number(maxChars) > 0 ? Number(maxChars) : 8000, 8000); // Max 2,000 tokens (~8,000 chars)
            let totalChars = 0;

            if (stateBlock) {
                totalChars += stateBlock.length;
                tier1Sections.push(`[Current World State]\n${stateBlock}`);
                matched.push({
                    fragment_id: 0,
                    title: 'Current World State',
                    content: stateBlock,
                    trigger_keys: [],
                    priority: 9999,
                    is_constant: true,
                    visibility: 'public_lodge',
                    source_chat: 'live_state_tracker',
                    matched_by: 'lodge_state',
                });
            }

            if (attireBlock) {
                totalChars += attireBlock.length;
                tier1Sections.push(`[Current Attire & Wardrobe]\n${attireBlock}`);
                matched.push({
                    fragment_id: 0,
                    title: 'Current Attire & Wardrobe',
                    content: attireBlock,
                    trigger_keys: [],
                    priority: 9998,
                    is_constant: true,
                    visibility: 'public_lodge',
                    source_chat: 'wardrobe_equipped',
                    matched_by: 'wardrobe_equipped',
                });
            }

            if (waterfrontActive) {
                const [protoRows] = await db.query(
                    `SELECT outfit_name, outfit_description FROM wardrobe_outfits WHERE category = 'protocol' AND is_active = 1 LIMIT 1`,
                );
                if (protoRows.length > 0) {
                    const protoText = protoRows[0].outfit_description;
                    const alreadyHas = candidates.some(c => String(c.title || '').toLowerCase().includes('waterfront'));
                    if (!alreadyHas && protoText) {
                        totalChars += protoText.length;
                        matched.push({
                            fragment_id: 0,
                            title: protoRows[0].outfit_name,
                            content: protoText,
                            trigger_keys: ['beach', 'boating', 'swim'],
                            priority: 9998,
                            is_constant: true,
                            visibility: 'public',
                            source_chat: 'wardrobe_protocol',
                            matched_by: 'waterfront_protocol',
                        });
                    }
                }
            }

            const seenFragmentIds = new Set();
            const seenContentHashes = new Set();
            const activeToolkitLines = [];
            let anchorCount = 0;
            let loreCount = 0;
            let kbCount = 0;

            for (const item of candidates) {
                if (seenFragmentIds.has(item.fragment_id)) continue;
                const cHash = normalizeContentHash(item.content || '');
                if (seenContentHashes.has(cHash)) continue;

                const fType = item.fragment_type || 'world_lore';
                if (fType === 'toolkit') {
                    seenFragmentIds.add(item.fragment_id);
                    seenContentHashes.add(cHash);
                    const line = item.title ? `- ${item.title}: ${item.content}` : `- ${item.content}`;
                    activeToolkitLines.push(line);
                    continue;
                }
                if (fType === 'anchor') {
                    if (anchorCount >= 2) continue;
                } else if (fType === 'kb') {
                    if (kbCount >= 1) continue;
                } else {
                    if (loreCount >= 3) continue;
                }

                const contentLen = String(item.content || '').length;
                if (tier2Chars + contentLen > tier2Budget && tier2Blocks.length > 0) {
                    continue;
                }

                seenFragmentIds.add(item.fragment_id);
                seenContentHashes.add(cHash);
                if (fType === 'anchor') anchorCount++;
                else if (fType === 'kb') kbCount++;
                else loreCount++;

                totalChars += contentLen;
                tier2Chars += contentLen;
                let formattedBlock = item.title ? `[${item.title}]\n${item.content}` : item.content;
                if (item.visibility_scope && item.visibility_scope !== 'public' && !allowDirectorBooth && activeNames.length > 0) {
                    let knownIds = [];
                    try {
                        const kp = typeof item.known_by_json === 'string' ? JSON.parse(item.known_by_json) : item.known_by_json;
                        if (Array.isArray(kp)) knownIds = kp.map(Number).filter(n => n > 0);
                    } catch { /* ignore */ }
                    let wNames = [];
                    try {
                        const wp = typeof item.witnessed_by_json === 'string' ? JSON.parse(item.witnessed_by_json) : item.witnessed_by_json;
                        if (Array.isArray(wp)) wNames = wp.map(x => String(x || '').toLowerCase());
                        else if (Array.isArray(wp?.names)) wNames = wp.names.map(x => String(x || '').toLowerCase());
                    } catch { /* ignore */ }
                    const knownSetIds = new Set(knownIds);
                    const knownCast = [];
                    const unawareCast = [];
                    const seenCastLower = new Set();
                    for (const rowS of (stateRows || [])) {
                        const nm = String(rowS.display_name || '').trim();
                        if (!nm || seenCastLower.has(nm.toLowerCase())) continue;
                        seenCastLower.add(nm.toLowerCase());
                        if (knownSetIds.has(Number(rowS.entity_id)) || wNames.includes(nm.toLowerCase())) {
                            knownCast.push(nm);
                        } else {
                            unawareCast.push(nm);
                        }
                    }
                    const boundaryHdr = `[Knowledge Boundary (${item.visibility_scope}): Known by: ${knownCast.join(', ') || 'None'} | Unaware — DO NOT ACT ON THIS: ${unawareCast.join(', ') || 'None'}]`;
                    formattedBlock = `${boundaryHdr}\n${formattedBlock}`;
                }
                tier2Blocks.push(formattedBlock);
                const { tier: _tier, ...clean } = item;
                matched.push(clean);
            }

            if (activeToolkitLines.length > 0) {
                const toolkitBlock = activeToolkitLines.join('\n');
                totalChars += toolkitBlock.length;
                tier1Sections.push(`[Director's Active Directives]\n${toolkitBlock}`);
                matched.splice(stateBlock ? 1 : 0, 0, {
                    fragment_id: 0,
                    title: "Director's Active Directives",
                    content: toolkitBlock,
                    trigger_keys: [],
                    priority: 9995,
                    is_constant: true,
                    visibility: 'public_lodge',
                    fragment_type: 'toolkit',
                    source_chat: 'directors_toolkit',
                    matched_by: 'toolkit',
                });
            }

            const directorBoothActive = directorBoothActivePre;

            const agencyDirective = directorBoothActive
                ? ''
                : buildProactiveAgencyDirective({
                    proactiveMode,
                    characterAgenda,
                    recentMessages,
                    activeNames,
                    sceneText,
                });

            // Strict grounding directive for Holly / Concierge so she never invents DB records
            if (isHollyActive) {
                tier1Sections.unshift(
                    `[STRICT GROUNDING DIRECTIVE - HOLLY]\n` +
                    `Report ONLY facts, fragment IDs, titles, realms, counts, relationships, and content explicitly present in [DIRECTOR DATABASE RESULT] or retrieved context.\n` +
                    `For counts, totals, and realm breakdowns: quote ONLY the exact SQL COUNT/GROUP BY figures provided in [DIRECTOR DATABASE RESULT]. NEVER manually sum truncated row lists, NEVER invent, estimate, or pad categories or numbers, and NEVER guess counts not explicitly returned.\n` +
                    `UI & WORKFLOW LABELS: Use ONLY exact menu paths, tab names, dropdown labels, and button names from [NexCore Guide Reference] and [Holly-Bound Interactive Tutorials] (e.g., "Wardrobe / Boutique", "Saved Outfits", "Generate Starter Wardrobes", "Add New Outfit", "Sprites", "Generate Anchor Only (Neutral)", "Resume / Generate Missing"). NEVER paraphrase or invent button names like "+ Create New Outfit" or "Sprite Studio V2".\n` +
                    `NEVER invent, guess, or extrapolate fragment contents, character histories, or relationships not shown in returned DB rows. If a requested ID or detail is missing, state explicitly that it was not found in the returned records.`
                );
            }

            // Auto-inject live system telemetry & Guide lore when chatting with Holly (NexCore Concierge)
            const isConciergeChat = activeNames.some(n => /nexcore\s*concierge/i.test(String(n || '')));
            if (isConciergeChat) {
                try {
                    const sysDiag = await executeDirectorQuery(db, { action: 'diagnose_system' }, { allowDirectorBooth: true });
                    if (sysDiag?.formattedText) {
                        tier1Sections.unshift(`[NexCore System Telemetry - Live Database]\n${sysDiag.formattedText}`);
                    }
                    const tutList = await executeDirectorQuery(db, { action: 'tutorial' }, { allowDirectorBooth: true });
                    if (tutList?.formattedText) {
                        tier1Sections.push(`[Holly-Bound Interactive Tutorials]\n${tutList.formattedText}`);
                    }
                    const guideSearch = await executeDirectorQuery(db, { action: 'lore', realm: 'nexcore_guide', query: sceneText.slice(0, 120) || 'NexCore' }, { allowDirectorBooth: true });
                    if (guideSearch?.formattedText && guideSearch.rowCount > 0) {
                        tier1Sections.push(`[NexCore Guide Reference]\n${guideSearch.formattedText}`);
                    }
                } catch { /* ignore concierge telemetry errors */ }
            }

            // Pre-turn direct MariaDB lookup intercept
            const preTurnQuery = (directorBoothActive || isHollyActive) ? detectPreTurnDirectorQuery(recentMessages, { isHollyActive }) : null;
            if (preTurnQuery) {
                try {
                    if (isHollyActive && preTurnQuery.allow_cross_realm === undefined) {
                        preTurnQuery.allow_cross_realm = true;
                    }
                    const dq = await executeDirectorQuery(db, preTurnQuery, { allowDirectorBooth: allowDirectorBooth || isHollyActive });
                    if (dq?.formattedText) {
                        const dqEngineUpper = getPool()?.driver === 'sqlite' ? 'SQLITE' : 'MARIADB';
                        tier1Sections.unshift(`[DIRECTOR DATABASE RESULT — LIVE ${dqEngineUpper}]\n${dq.formattedText}`);
                        if (consoleDebugLoggingEnabled) {
                            console.log(`[nexcore] Pre-turn DB intercept -> action=${dq.action} rows=${dq.rowCount}`);
                        }
                    }
                } catch (dqErr) {
                    console.warn('[nexcore] Pre-turn DB intercept skipped:', dqErr.message);
                }
            }

            // Authoritative Live MariaDB Roster + OOC mode guard for Director_Booth
            if (directorBoothActive) {
                if (rosterRows.length > 0) {
                    const rosterLines = rosterRows.map((rr) => {
                        const role = String(rr.role_assigned || '').trim() || 'Character';
                        const estate = String(rr.realm_name || '').trim() || 'Global';
                        return `- ${rr.display_name} | ${role} | ${estate}`;
                    });
                    tier1Sections.push(
                        `[Active Scene Cast — Live ${getPool()?.driver === 'sqlite' ? 'SQLite' : 'MariaDB'}]\n` +
                        `Scoped to active cast & recently mentioned characters (use [[DB_QUERY: roster | realm="..."]] for full realm rosters):\n` +
                        rosterLines.join('\n'),
                    );
                }

                tier1Sections.push(
                    `[OOC Co-Director Mode — Director_Booth]\n` +
                    `Respond directly in a crisp, grounded co-director / systems-architect voice without stage blocking, flirtation, or <somatic> tags unless explicitly asked to write a sample scene.`,
                );
            }

            // Autonomous [[DB_QUERY: ...]] capability block on :8012 / Director_Booth (injected at Depth 1)
            const directorCapability = directorBoothActive
                ? `[LIVE DATABASE QUERY CAPABILITY — MANDATORY ANTI-GUESSING RULE]\n` +
                  `You MUST NEVER guess, improvise, or invent estate rosters, character counts, current locations, equipped outfits, or prior story beats when brainstorming, pitching plots, or answering questions—even in-character.\n` +
                  `Whenever any character's status, attire, location, estate roster, or past scene detail is relevant or uncertain, you MUST immediately output ONE exact tag on its own line and STOP GENERATING IMMEDIATELY after the closing \`]]\` (write nothing after \`]]\`) so the system can inject the live ${getPool()?.driver === 'sqlite' ? 'SQLite' : 'MariaDB'} result before you finish your reply. If \`[DIRECTOR DATABASE RESULT — LIVE ${getPool()?.driver === 'sqlite' ? 'SQLITE' : 'MARIADB'}]\` is already injected in your prompt, do NOT emit another tag—answer directly using those live results:\n` +
                  `- [[DB_QUERY: fragment | id="11310"]]\n` +
                  `- [[DB_QUERY: roster | realm="Default World"]]\n` +
                  `- [[DB_QUERY: character | name="Dakota"]]\n` +
                  `- [[DB_QUERY: wardrobe | realm="Default World"]]\n` +
                  `- [[DB_QUERY: state | realm="Default World"]]\n` +
                  `- [[DB_QUERY: lore | query="..." | realm="all"]]\n` +
                  `- [[DB_QUERY: chats | query="..."]]`
                : '';

            // Phase 9.1: Concise [Active Cast Dynamics] in Tier 1 when 2+ active cast members present
            let pacingCue = null;
            if (!directorBoothActive && activeRealm?.realm_id) {
                try {
                    await ensurePhase9Schema(db);
                    const ridP9 = Number(activeRealm.realm_id) || 1;
                    const activeEntityIds = Array.from(new Set((stateRows || []).map(r => Number(r.entity_id)).filter(n => n > 0)));
                    if (activeEntityIds.length >= 2) {
                        const ph = activeEntityIds.map(() => '?').join(',');
                        const [gRows] = await db.query(
                            `SELECT g.trust, g.tension, g.affinity, g.dynamic_label, ea.display_name AS a_name, eb.display_name AS b_name
                             FROM character_relationship_gauges g
                             JOIN entities ea ON ea.entity_id = g.entity_a_id
                             JOIN entities eb ON eb.entity_id = g.entity_b_id
                             WHERE g.realm_id = ? AND g.entity_a_id IN (${ph}) AND g.entity_b_id IN (${ph})
                             ORDER BY g.updated_at DESC LIMIT 6`,
                            [ridP9, ...activeEntityIds, ...activeEntityIds],
                        );
                        if (gRows.length > 0) {
                            const lines = gRows.map(g => {
                                const lbl = g.dynamic_label ? ` (${g.dynamic_label})` : '';
                                return `- ${g.a_name} <-> ${g.b_name}: Trust ${g.trust}, Tension ${g.tension}, Affinity ${g.affinity}${lbl}`;
                            });
                            tier1Sections.push(`[Active Cast Dynamics]\n${lines.join('\n')}`.slice(0, 520));
                        }
                    }

                    // Phase 9.3: Ephemeral Depth 1 [SCENE PACING CUE]
                    const cfgP9 = await getNexcoreConfig(db);
                    const pState = getPacingState(ridP9);
                    const curLoc = (stateRows || []).find(r => r.predicate === 'currently_located_in')?.notes || null;
                    if (curLoc && pState.lastLocation && curLoc !== pState.lastLocation) {
                        pState.turnsInBeat = 1;
                        pState.lastLocation = curLoc;
                        pState.manualNudge = false;
                    } else {
                        pState.turnsInBeat += 1;
                        if (curLoc && !pState.lastLocation) pState.lastLocation = curLoc;
                    }
                    const pThreshold = Math.max(1, Number(cfgP9.pacingTurnThreshold) || 6);
                    if ((cfgP9.pacingNudgesEnabled && pState.turnsInBeat >= pThreshold) || pState.manualNudge) {
                        pacingCue = buildPacingCueText(String(cfgP9.pacingStyle || 'balanced'), pState.turnsInBeat, pState.lastLocation);
                        agencyDirective = [agencyDirective, pacingCue].filter(Boolean).join('\n\n');
                        pState.manualNudge = false;
                    }
                } catch { /* non-fatal Phase 9 hook */ }
            }

            // Somatic Tracking (Tier 1 default ON unless toggled off in lore_settings; suppressed in Director_Booth OOC mode)
            if (!directorBoothActive && somaticTrackingEnabled && somaticTrackingPrompt) {
                tier1Sections.push(`[Somatic Tracking]\n${somaticTrackingPrompt}`);
            }

            // Modular Author's Notes (MariaDB lodge_authors_notes, pre-fetched in parallel)
            const byDepth = new Map();
            for (const n of noteRows) {
                const d = Number(n.injection_depth ?? 1);
                if (!byDepth.has(d)) byDepth.set(d, []);
                byDepth.get(d).push(n.title ? `[${n.title}]\n${n.content}` : n.content);
            }
            const authorsNotesGroups = Array.from(byDepth.entries()).map(([depth, parts]) => ({
                depth,
                text: parts.join('\n\n'),
            }));

            const tier1Prompt = tier1Sections.join('\n\n');
            const tier2RelatedInfo = tier2Blocks.length > 0
                ? `Related Information (Scoped Canon):\n${tier2Blocks.join('\n\n')}`
                : '';
            const totalMs = Date.now() - queryStartMs;

            if (consoleDebugLoggingEnabled) {
                const t1Est = Math.ceil(tier1Prompt.length / 4);
                const t2Est = Math.ceil(tier2RelatedInfo.length / 4);
                const t3Hits = tier3EpisodicMemory
                    ? tier3EpisodicMemory.split('\n').filter(l => l.trim() && !l.startsWith('[Episodic Memory')).length
                    : 0;
                const t3Est = Math.ceil(tier3EpisodicMemory.length / 4);
                const castSummary = activeNames.slice(0, 6).join(', ') || 'none';
                console.log(
                    `[nexcore] Query -> realm=${activeRealm?.realm_id ?? 'null'}(${activeRealm?.realm_name || 'Global'}) ` +
                    `cast=[${castSummary}] | T1=~${t1Est}t | T2=${tier2Blocks.length} frags/~${t2Est}t | ` +
                    `T3=${t3Hits} hits/~${t3Est}t | total=~${t1Est + t2Est + t3Est}t`,
                );
                console.log(
                    `[nexcore] Query timing -> realm=${realmMs}ms state=${stateMs}ms frags=${fragsMs}ms tier3=${tier3Ms}ms total=${totalMs}ms`,
                );
            }

            if (Boolean(req.body?.logPromptsToConsole) || logPromptsToConsoleEnabled) {
                const anDump = authorsNotesGroups.map(g => `[D${g.depth}]\n${g.text}`).join('\n\n') || '(none)';
                const fullDump = [
                    '[nexcore] === FULL PROMPT PAYLOAD ===',
                    `--- TIER 1 (${tier1Prompt.length} chars) ---\n${tier1Prompt || '(empty)'}`,
                    `--- AGENCY + DB CAPABILITY (Depth 1) ---\n${[agencyDirective, directorCapability].filter(Boolean).join('\n\n') || '(empty)'}`,
                    `--- AUTHOR'S NOTES (${getPool()?.driver === 'sqlite' ? 'SQLite' : 'MariaDB'}) ---\n${anDump}`,
                    `--- TIER 2 RELATED INFO (${tier2RelatedInfo.length} chars) ---\n${tier2RelatedInfo || '(empty)'}`,
                    `--- TIER 3 EPISODIC MEMORY (${tier3EpisodicMemory.length} chars) ---\n${tier3EpisodicMemory || '(empty)'}`,
                    '[nexcore] === END FULL PROMPT PAYLOAD ===',
                ].join('\n');
                console.log(fullDump);
            }

            const tok = (str) => Math.ceil(String(str || '').length / 4);
            const sumPrefix = (prefix) => tier1Sections.filter(s => s.startsWith(prefix)).reduce((acc, s) => acc + tok(s), 0);
            const accountedPrefixes = [
                '[Environment', '[Room Props', '[Triggered Event', '[Somatic Tracking',
                '[Active Character Agendas', "[Director's Active Directives",
                '[STRICT GROUNDING', '[OOC Co-Director', '[DIRECTOR DATABASE RESULT',
                '[NexCore ', '[Holly-Bound', '[Active Scene Cast', '[Active Cast Dynamics',
                'Active Realm:', '[Current World State', '[Current Attire',
            ];
            const tier1Other = tier1Sections
                .filter(s => !accountedPrefixes.some(p => s.startsWith(p)))
                .reduce((acc, s) => acc + tok(s), 0);
            const authorsNotesTok = authorsNotesGroups.reduce((acc, g) => acc + tok(g.text), 0);
            const tokenBreakdown = {
                environment: sumPrefix('[Environment'),
                locationAndRoster: tok(stateBlock || '') + sumPrefix('Active Realm:'),
                activeCastAndDynamics: sumPrefix('[Active Scene Cast') + sumPrefix('[Active Cast Dynamics'),
                attire: tok(attireBlock || ''),
                somaticHud: sumPrefix('[Somatic Tracking'),
                roomProps: sumPrefix('[Room Props'),
                agendas: sumPrefix('[Active Character Agendas'),
                triggers: sumPrefix('[Triggered Event'),
                directives: sumPrefix("[Director's Active Directives"),
                directorAndDbCapability: sumPrefix('[STRICT GROUNDING') + sumPrefix('[OOC Co-Director') + sumPrefix('[DIRECTOR DATABASE RESULT') + sumPrefix('[NexCore ') + sumPrefix('[Holly-Bound') + tok(directorCapability || '') + tok(agencyDirective || ''),
                authorsNotes: authorsNotesTok,
                loreFragments: tok(tier2RelatedInfo || '') + tok(tier3EpisodicMemory || ''),
                tier1Other,
            };
            const totalBreakdownTokens = Object.values(tokenBreakdown).reduce((a, b) => a + b, 0);
            lastQueryTelemetry = {
                timestamp: new Date().toISOString(),
                realmId: Number(activeRealm?.realm_id || 1),
                budgetCap: Math.ceil(tier2Budget / 4) || 2000,
                totalTokens: totalBreakdownTokens,
                sections: tokenBreakdown,
            };

            res.json({
                ok: true,
                active_realm: activeRealm?.realm_slug || 'baker_lake_lodge',
                active_realm_name: activeRealm?.realm_name || 'Default World',
                count: matched.length,
                totalChars,
                tokenBreakdown,
                fragments: matched,
                tier1Prompt,
                tier2RelatedInfo,
                tier3EpisodicMemory,
                agencyDirective,
                directorCapability,
                authorsNotesGroups,
                somaticTrackingEnabled,
                pacingCue,
            });
        } catch (err) {
            console.error('[nexcore] /query error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    };

    router.post('/query', handleQuery);
    router.post('/inject', handleQuery);

    function isExactCapitalizedMention(name, text) {
        const clean = String(name || '').trim();
        if (clean.length < 2 || !text) return false;
        const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const isSingle = !/\s/.test(clean);
        const rx = new RegExp(`(?:^|[^A-Za-z0-9_])${escaped}(?:$|[^A-Za-z0-9_])`, isSingle ? '' : 'i');
        if (rx.test(text)) return true;
        const stripped = clean
            .replace(/^(?:madame|mistress|master|dr\.?|mr\.?|mrs\.?|ms\.?)\s+/i, '')
            .replace(/\s*\([^)]*\)/g, '')
            .split(/\s+-\s+/)[0]
            .trim();
        const firstWord = stripped.split(/\s+/)[0] || '';
        if (firstWord.length >= 4) {
            const cap = firstWord.charAt(0).toUpperCase() + firstWord.slice(1);
            const escFirst = cap.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const rxFirst = new RegExp(`(?:^|[^A-Za-z0-9_])${escFirst}(?:$|[^A-Za-z0-9_])`);
            return rxFirst.test(text);
        }
        return false;
    }

    async function shouldLinkEntityToFragment(conn, entityId, displayName, fragmentRealmId, directorBoothId, fragmentTitle, fragmentContent) {
        if (!fragmentRealmId || (directorBoothId && Number(fragmentRealmId) === Number(directorBoothId))) {
            return true;
        }
        const [entInfo] = await conn.query(
            `SELECT e.home_realm_id, GROUP_CONCAT(DISTINCT er.realm_id) AS realm_ids
             FROM entities e
             LEFT JOIN entity_realms er ON er.entity_id = e.entity_id
             WHERE e.entity_id = ?
             GROUP BY e.entity_id`,
            [entityId],
        );
        if (!entInfo[0]) return true;
        const homeId = Number(entInfo[0].home_realm_id) || 0;
        const extraIds = String(entInfo[0].realm_ids || '')
            .split(',')
            .map(Number)
            .filter(n => Number.isInteger(n) && n > 0);
        const allIds = new Set([homeId, ...extraIds].filter(Boolean));
        if (allIds.size === 0) return true;
        if (allIds.has(Number(fragmentRealmId))) return true;
        if (directorBoothId && allIds.has(Number(directorBoothId))) return true;
        return isExactCapitalizedMention(displayName, `${fragmentTitle || ''}\n${fragmentContent || ''}`);
    }

    const handleUpsert = async (req, res) => {
        const body = req.body || {};
        const content = sanitizeLoreContent(String(body.content || '').trim());
        if (!content) {
            return res.status(400).json({ ok: false, error: 'content is required' });
        }

        const db = getPool();
        const resolvedEstate = await resolveCanonicalEstate(db, {
            req,
            realm_id: body.realm_id,
            realm: body.realm,
            realm_name: body.realm_name,
            estate: body.estate,
            story_arc: body.story_arc,
            source_chat: body.source_chat,
            chat_name: body.chat_name,
            title: body.title,
            trigger_keys: body.trigger_keys,
            participants: Array.isArray(body.entities) ? body.entities.map(e => e?.display_name || e) : [],
            content,
        });
        const realmId = resolvedEstate?.realm_id ? Number(resolvedEstate.realm_id) : null;

        const title = body.title ? String(body.title).trim().slice(0, 255) : null;
        const triggerKeys = Array.isArray(body.trigger_keys) ? body.trigger_keys : [];
        const priority = Number.isFinite(Number(body.priority)) ? Number(body.priority) : 100;
        const isConstant = body.is_constant ? 1 : 0;
        const isEnabled = body.is_enabled === undefined ? 1 : (body.is_enabled ? 1 : 0);
        const visibility = ['public', 'public_lodge', 'staff_only', 'participants_only'].includes(body.visibility)
            ? body.visibility
            : 'participants_only';
        const originLocationId = Number.isInteger(Number(body.origin_location_id)) && Number(body.origin_location_id) > 0
            ? Number(body.origin_location_id)
            : null;
        const sourceChat = body.source_chat ? String(body.source_chat).trim().slice(0, 255) : null;
        const storyArc = body.story_arc
            ? String(body.story_arc).trim().slice(0, 64)
            : (sourceChat && !['manual_editor', 'character_growth_brain'].includes(sourceChat) ? sourceChat.slice(0, 64) : null);
        const fragmentType = ['world_lore', 'location', 'character_lore', 'wardrobe', 'episodic_memory', 'anchor', 'kb', 'toolkit', 'character_growth'].includes(body.fragment_type)
            ? body.fragment_type
            : 'world_lore';
        const isActive = body.is_active === undefined ? 1 : (body.is_active ? 1 : 0);
        const contentHash = normalizeContentHash(content);
        const entities = Array.isArray(body.entities) ? body.entities : [];

        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();

            const spatial = parseSpatialFields(req.body || {});
            const hierErr = await validateParentHierarchy(conn, null, spatial.parentId);
            if (hierErr) {
                await conn.rollback();
                return res.status(400).json({ ok: false, error: hierErr });
            }
            const [fragResult] = await conn.query(
                `
                INSERT INTO lore_fragments
                    (realm_id, parent_id, pos_x, pos_y, pos_z, map_scale, unit_meters, show_on_map,
                     story_arc, title, content, content_hash, trigger_keys, priority, is_constant, is_enabled, visibility, origin_location_id, source_chat, fragment_type, is_active)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON DUPLICATE KEY UPDATE
                    realm_id = COALESCE(VALUES(realm_id), realm_id),
                    parent_id = VALUES(parent_id),
                    pos_x = VALUES(pos_x),
                    pos_y = VALUES(pos_y),
                    pos_z = VALUES(pos_z),
                    map_scale = VALUES(map_scale),
                    unit_meters = VALUES(unit_meters),
                    show_on_map = VALUES(show_on_map),
                    story_arc = COALESCE(VALUES(story_arc), story_arc),
                    title = COALESCE(VALUES(title), title),
                    trigger_keys = VALUES(trigger_keys),
                    priority = VALUES(priority),
                    is_constant = VALUES(is_constant),
                    is_enabled = VALUES(is_enabled),
                    visibility = VALUES(visibility),
                    origin_location_id = COALESCE(VALUES(origin_location_id), origin_location_id),
                    source_chat = COALESCE(VALUES(source_chat), source_chat),
                    fragment_type = VALUES(fragment_type),
                    is_active = VALUES(is_active),
                    fragment_id = LAST_INSERT_ID(fragment_id)
                `,
                [
                    realmId,
                    spatial.parentId,
                    spatial.posX,
                    spatial.posY,
                    spatial.posZ,
                    spatial.mapScale,
                    spatial.unitMeters,
                    spatial.showOnMap,
                    storyArc,
                    title,
                    content,
                    contentHash,
                    JSON.stringify(triggerKeys),
                    priority,
                    isConstant,
                    isEnabled,
                    visibility,
                    originLocationId,
                    sourceChat,
                    fragmentType,
                    isActive,
                ],
            );

            const fragmentId = fragResult.insertId;

            let entRealmSlug = 'global';
            if (realmId) {
                const [rmRow] = await conn.query('SELECT realm_slug FROM realms WHERE realm_id = ? LIMIT 1', [realmId]);
                if (rmRow[0]?.realm_slug) entRealmSlug = String(rmRow[0].realm_slug).toLowerCase();
            }

            for (const ent of entities) {
                const displayName = String(ent?.display_name || '').trim();
                if (!displayName) continue;
                const slug = ent.slug ? slugify(ent.slug) : slugify(displayName);
                const characterKey = `${entRealmSlug}:${slug}`.slice(0, 191);
                const entityType = ['character', 'location', 'object', 'event'].includes(ent.entity_type)
                    ? ent.entity_type
                    : 'character';
                const role = String(ent.relation_role || 'mentioned').slice(0, 64);

                const [entResult] = await conn.query(
                    `
                    INSERT INTO entities (slug, character_key, display_name, entity_type, home_realm_id)
                    VALUES (?, ?, ?, ?, ?)
                    ON DUPLICATE KEY UPDATE
                        display_name = VALUES(display_name),
                        home_realm_id = COALESCE(home_realm_id, VALUES(home_realm_id)),
                        entity_id = LAST_INSERT_ID(entity_id)
                    `,
                    [slug, characterKey, displayName.slice(0, 255), entityType, realmId || null],
                );

                const directorBoothId = await resolveDirectorBoothRealmId(db);
                const allowLink = await shouldLinkEntityToFragment(
                    conn,
                    entResult.insertId,
                    displayName,
                    realmId,
                    directorBoothId,
                    title,
                    content,
                );
                if (allowLink) {
                    await conn.query(
                        `INSERT IGNORE INTO fragment_entity_map (fragment_id, entity_id, relation_role) VALUES (?, ?, ?)`,
                        [fragmentId, entResult.insertId, role],
                    );
                }
            }

            await conn.commit();
            res.json({ ok: true, fragment_id: fragmentId, content_hash: contentHash });
        } catch (err) {
            await conn.rollback();
            console.error('[nexcore] /upsert error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    };

    router.post('/upsert', handleUpsert);
    router.post('/fragments', handleUpsert);

    async function callVertexOrGeminiText(req, { model = 'gemini-2.5-flash', systemPrompt, userPrompt, temperature = 0.25, maxOutputTokens = 8192, responseMimeType = 'application/json', callerSource = 'lodge-lore-distill' }) {
        return vertexWireAls.run({ callerSource, instancePort: resolveActivePort(req) }, async () => {
        const isGemini25 = String(model || '').includes('2.5');
        const payload = {
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
            generationConfig: {
                temperature,
                maxOutputTokens,
                ...(responseMimeType ? { responseMimeType } : {}),
                ...(isGemini25 ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
            },
        };

        let upstream = null;
        let authSource = 'vertexai';
        const vertexCreds = await resolveVertexServiceAccount(req);
        if (vertexCreds) {
            const { accessToken, projectId } = vertexCreds;
            const callVertex = async (location) => {
                const host = location === 'global'
                    ? 'https://aiplatform.googleapis.com'
                    : `https://${location}-aiplatform.googleapis.com`;
                const endpoint = `${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
                console.log(`[nexcore] Distill -> Vertex AI (${endpoint})`);
                return fetch(endpoint, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${accessToken}`,
                    },
                    body: JSON.stringify(payload),
                });
            };

            const isFlashLite = String(model || '').includes('flash-lite');
            if (!globalThis.__ncFailedVertexModels) globalThis.__ncFailedVertexModels = new Map();
            if (!globalThis.__ncFailedVertexModelRegions) globalThis.__ncFailedVertexModelRegions = new Set();
            const modelFailUntil = globalThis.__ncFailedVertexModels.get(model) || 0;
            if (isFlashLite && modelFailUntil > Date.now()) {
                throw new Error(`Model ${model} cached as rate-limited/unavailable; falling back`);
            }

            for (let i = 0; i < VERTEX_REGION_POOL.length; i++) {
                const loc = VERTEX_REGION_POOL[i];
                const mrKey = `${model}@${loc}`;
                if (globalThis.__ncFailedVertexModelRegions.has(mrKey)) continue;

                upstream = await callVertex(loc);
                if (upstream.ok) break;
                if (upstream.status === 429) {
                    if (isFlashLite) {
                        globalThis.__ncFailedVertexModels.set(model, Date.now() + 10 * 60 * 1000);
                        console.warn(`[nexcore] Vertex AI 429 on ${mrKey}; skipping region cascade for flash-lite -> immediate fallback.`);
                        break;
                    }
                    if (i < VERTEX_REGION_POOL.length - 1) {
                        console.warn(`[nexcore] Distill Vertex AI 429 on ${loc}, waiting 2500ms and rotating to ${VERTEX_REGION_POOL[i + 1]}...`);
                        await sleepMs(2500);
                        continue;
                    }
                }
                if ((upstream.status === 404 || upstream.status === 400)) {
                    const errPreview = await upstream.clone().text().catch(() => '');
                    if (/not found|location|global|publisher model/i.test(errPreview)) {
                        globalThis.__ncFailedVertexModelRegions.add(mrKey);
                        if (isFlashLite) {
                            globalThis.__ncFailedVertexModels.set(model, Date.now() + 10 * 60 * 1000);
                            break;
                        }
                        if (i < VERTEX_REGION_POOL.length - 1) continue;
                    }
                }
                break;
            }
            if (!upstream) {
                throw new Error(`All Vertex regions skipped/unavailable for ${model}`);
            }
        } else {
            authSource = 'makersuite';
            const apiKey = await resolveGeminiApiKey(req);
            if (!apiKey) {
                throw new Error('No Vertex AI Service Account or GEMINI_API_KEY configured.');
            }
            const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
            upstream = await fetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    systemInstruction: { parts: [{ text: systemPrompt }] },
                    contents: [{ parts: [{ text: userPrompt }] }],
                    generationConfig: { temperature, maxOutputTokens, ...(responseMimeType ? { responseMimeType } : {}) },
                }),
            });
        }

        const rawBody = await upstream.text();
        let apiJson = null;
        try { apiJson = JSON.parse(rawBody); } catch { /* ignore */ }
        if (!upstream.ok) {
            const err = new Error(apiJson?.error?.message || rawBody.slice(0, 400) || `Gemini HTTP ${upstream.status}`);
            err.status = upstream.status;
            throw err;
        }
        const blockReason = apiJson?.promptFeedback?.blockReason || null;
        if (blockReason === 'PROHIBITED_CONTENT' || (blockReason && !apiJson?.candidates?.length)) {
            return { textOut: '', authSource, blocked: true, blockReason };
        }
        const textOut = (apiJson?.candidates?.[0]?.content?.parts || []).map(p => p?.text || '').join('\n').trim();
        return { textOut, authSource, blocked: false, blockReason: null };
        });
    }

    router.post('/distill', async (req, res) => {
        const body = req.body || {};
        const rawTranscript = String(body.transcript || '').trim();
        const rawMessages = Array.isArray(body.messages) ? body.messages : [];
        const messages = rawMessages.slice(-5);
        const cappedTranscript = (() => {
            if (messages.length > 0 && !rawTranscript) {
                return messages
                    .map((m, idx) => `[#${idx}] ${String(m?.speaker || m?.name || 'Unknown')}: ${String(m?.text || m?.mes || '').trim()}`)
                    .filter(Boolean)
                    .join('\n');
            }
            if (!rawTranscript) return '';
            const blocks = rawTranscript.split(/(?=\[#\d+\])/).filter(Boolean);
            return blocks.length > 5 ? blocks.slice(-5).join('') : rawTranscript;
        })();
        const transcript = cappedTranscript;

        if (!transcript) {
            return res.status(400).json({ ok: false, error: 'transcript or messages is required' });
        }

        const db = getPool();
        const directorBoothId = await resolveDirectorBoothRealmId(db);
        const isPort8012 = resolveActivePort(req) === 8012;
        const storyArc = String(body.story_arc || '').trim();
        const chatName = String(body.chat_name || '').trim();
        const sourceChat = String(body.source_chat || chatName || '').trim().slice(0, 255) || null;
        const participants = Array.isArray(body.participants) ? body.participants.filter(Boolean) : [];
        const autoCommit = body.autoCommit === true;

        const resolvedEstate = await resolveCanonicalEstate(db, {
            req,
            realm_id: body.realm_id,
            realm: body.realm,
            realm_name: body.realm_name,
            estate: body.estate,
            story_arc: storyArc,
            source_chat: sourceChat,
            chat_name: chatName,
            participants,
            content: transcript.slice(0, 1500),
        });

        const isDirectorBoothDistill =
            String(body.realm || '').trim() === 'Director_Booth' ||
            (directorBoothId && Number(resolvedEstate?.realm_id) === directorBoothId) ||
            (isPort8012 && !body.realm_id && !body.realm_name);

        const realmName = isDirectorBoothDistill
            ? 'Director_Booth (OOC / Holly)'
            : String(resolvedEstate?.realm_name || body.realm_name || 'Default World').trim();
        const targetRealmId = isDirectorBoothDistill
            ? directorBoothId
            : (resolvedEstate?.realm_id ? Number(resolvedEstate.realm_id) : (body.realm_id ? Number(body.realm_id) : null));

        const systemPrompt = isDirectorBoothDistill
            ? [
                `You are a meta-dramaturgy archivist for Director_Booth (Holly & Dave's Director's Booth).`,
                `Extract ONLY narrative beats, character psychology, cross-realm lore analysis, directorial rulings, and story arc plans into strict JSON.`,
                `STRICT EXCLUSION RULE: Strictly ignore technical infrastructure, software updates, SillyTavern UI/plugin changes, database schemas, API/port configuration, and SESSION STATE & ARCHITECTURAL HANDOFF blocks. Never extract software-dev chatter.`,
            ].join(' ')
            : [
                `You are a canonical narrative archivist for ${realmName}.`,
                `Extract EVERY distinct scene beat, psychological growth milestone, and actual state change from the transcript into strict JSON.`,
                `CRITICAL GROUNDING RULE: Ground every entry strictly in ${realmName}. Do NOT import outside setting terms (such as "The Collective" or other estates) unless explicitly spoken in the transcript.`,
            ].join(' ');

        const userPrompt = [
            `Active Estate: ${realmName}`,
            storyArc ? `Story Arc: ${storyArc}` : '',
            chatName ? `Chat: ${chatName}` : '',
            `Active Participants: ${participants.join(', ') || 'Unknown'}`,
            `Transcript:\n${transcript.slice(0, 32000)}`,
            `Return ONLY valid JSON with this exact schema:
{
  "facts": [
    {
      "title": "Descriptive beat title",
      "content": "Rich, self-contained 2-4 sentence canonical memory grounded in ${realmName}.",
      "trigger_keys": ["key1", "key2", "key3"],
      "fragment_type": "episodic_memory",
      "story_arc": ${JSON.stringify(storyArc || '')},
      "visibility": "participants_only",
      "participants": ["Name1"]
    }
  ],
  "characterGrowth": [
    {
      "target_character": "Exact character name",
      "title": "Character Growth: <Concise milestone title>",
      "content": "2-4 sentences capturing psychological shifts, emotional breakthroughs, stated desires, fears, or D/s dynamic evolution.",
      "trigger_keys": ["CharacterName", "theme"],
      "fragment_type": "character_growth",
      "visibility": "participants_only"
    }
  ],
  "stateUpdates": [
    {
      "character_name": "Exact character name (only if actually present and something changed)",
      "location_name": "Only include if location changed",
      "wearing": "Only include if attire changed",
      "assigned_to": "Only include if assignment changed",
      "status": "Only include if mood/status changed"
    }
  ]
}
Rules:
- Extract 3-8 rich episodic_memory beats for multi-turn scenes (covering every distinct topic, arrival/tour, boundary discussion, D/s milestone, or lore detail).
- Extract characterGrowth items whenever a character reveals psychological depth, contrasts past trauma/hierarchy with present freedom, or makes a symbolic commitment (such as choosing a collar).
- Omit empty fields inside stateUpdates rather than emitting empty strings.`,
        ].filter(Boolean).join('\n\n');

        const model = String(process.env.GEMINI_TEXT_MODEL || 'gemini-2.5-flash').trim();

        function parseDistillJsonServer(rawText) {
            const cleaned = String(rawText || '')
                .trim()
                .replace(/^```(?:json)?\s*/i, '')
                .replace(/\s*```$/i, '')
                .trim();

            const tryParse = (s) => {
                if (!s) return null;
                try {
                    return JSON.parse(s);
                } catch {
                    try {
                        return JSON.parse(s.replace(/,\s*([}\]])/g, '$1'));
                    } catch {
                        return null;
                    }
                }
            };

            let parsed = tryParse(cleaned);
            if (parsed && typeof parsed === 'object') return parsed;

            const startIdx = cleaned.indexOf('{');
            const endIdx = cleaned.lastIndexOf('}');
            if (startIdx >= 0 && endIdx > startIdx) {
                parsed = tryParse(cleaned.slice(startIdx, endIdx + 1));
                if (parsed && typeof parsed === 'object') return parsed;
            }

            // Salvage complete objects from truncated/malformed arrays
            const extractArrayObjects = (keys) => {
                for (const key of keys) {
                    const keyRegex = new RegExp(`"${key}"\\s*:\\s*\\[`);
                    const match = keyRegex.exec(cleaned);
                    if (!match) continue;
                    const items = [];
                    let i = match.index + match[0].length;
                    let depth = 0;
                    let objStart = -1;
                    let inStr = false;
                    let esc = false;
                    for (; i < cleaned.length; i++) {
                        const ch = cleaned[i];
                        if (inStr) {
                            if (esc) { esc = false; }
                            else if (ch === '\\') { esc = true; }
                            else if (ch === '"') { inStr = false; }
                            continue;
                        }
                        if (ch === '"') { inStr = true; continue; }
                        if (ch === '{') {
                            if (depth === 0) objStart = i;
                            depth++;
                        } else if (ch === '}') {
                            depth--;
                            if (depth === 0 && objStart >= 0) {
                                const obj = tryParse(cleaned.slice(objStart, i + 1));
                                if (obj && typeof obj === 'object') items.push(obj);
                                objStart = -1;
                            }
                        } else if (ch === ']' && depth === 0) {
                            break;
                        }
                    }
                    if (items.length > 0) return items;
                }
                return [];
            };

            const facts = extractArrayObjects(['facts', 'episodic_memories']);
            const characterGrowth = extractArrayObjects(['characterGrowth', 'character_growth']);
            const stateUpdates = extractArrayObjects(['stateUpdates', 'state_updates']);
            if (facts.length || characterGrowth.length || stateUpdates.length) {
                console.warn(`[nexcore] POST /distill salvaged partial JSON (facts=${facts.length}, growth=${characterGrowth.length}, state=${stateUpdates.length})`);
                return { facts, characterGrowth, stateUpdates };
            }
            return null;
        }

        try {
            const workerRes = await callWorkerLLM(db, 'distill', userPrompt, {
                req,
                overrideModel: req.body?.model || undefined,
                systemPrompt,
                temperature: 0.25,
                maxOutputTokens: 8192,
                responseMimeType: 'application/json',
            });
            if (!workerRes.ok && !workerRes.blocked) {
                throw new Error(workerRes.error || 'Distill worker LLM failed');
            }
            const textOut = workerRes.text;
            const authSource = workerRes.provider;
            const blocked = workerRes.blocked;
            const blockReason = workerRes.blockReason;

            if (blocked) {
                return res.json({
                    ok: true,
                    skipped: true,
                    reason: blockReason || 'PROHIBITED_CONTENT',
                    model,
                    authSource,
                    estate: isDirectorBoothDistill ? 'Director_Booth' : realmName,
                    realm: isDirectorBoothDistill ? 'Director_Booth' : realmName,
                    realm_id: targetRealmId,
                    facts: [],
                    characterGrowth: [],
                    stateUpdates: [],
                    ...(autoCommit ? { committed: { facts: 0, growth: 0, stateUpdates: 0 } } : {}),
                });
            }

            const parsed = parseDistillJsonServer(textOut);

            if (!parsed || typeof parsed !== 'object') {
                return res.status(502).json({ ok: false, error: 'Gemini returned non-JSON distillation output.', raw: textOut });
            }

            const rawFacts = Array.isArray(parsed.facts) ? parsed.facts : (Array.isArray(parsed.episodic_memories) ? parsed.episodic_memories : []);
            const rawGrowth = Array.isArray(parsed.characterGrowth) ? parsed.characterGrowth : (Array.isArray(parsed.character_growth) ? parsed.character_growth : []);
            const rawState = Array.isArray(parsed.stateUpdates) ? parsed.stateUpdates : (Array.isArray(parsed.state_updates) ? parsed.state_updates : []);
            const canonicalRealmLabel = isDirectorBoothDistill ? 'Director_Booth' : realmName;
            const stampRealm = (items) => items.map(it => (it && typeof it === 'object' ? {
                ...it,
                realm: it.realm && !/^global/i.test(String(it.realm)) ? it.realm : canonicalRealmLabel,
                ...(targetRealmId && !it.realm_id ? { realm_id: targetRealmId } : {}),
            } : it));

            const factsOut = stampRealm(rawFacts);
            const growthOut = stampRealm(rawGrowth);

            let committed = null;
            if (autoCommit) {
                let committedFacts = 0;
                let committedGrowth = 0;
                const conn = await db.getConnection();
                try {
                    const preSnapId = await captureTurnMutationSnapshot(db, {
                        realmId: targetRealmId || 1,
                        chatId: req.body?.chat_id || null,
                        summary: `Before Distill (${factsOut.length} fact(s))`,
                    });
                    await conn.beginTransaction();
                    let targetRealmSlug = 'global';
                    if (targetRealmId) {
                        const [trm] = await conn.query('SELECT realm_slug FROM realms WHERE realm_id = ? LIMIT 1', [targetRealmId]);
                        if (trm[0]?.realm_slug) targetRealmSlug = String(trm[0].realm_slug).toLowerCase();
                    }
                    const resolveScopedEntity = async (rawName) => {
                        const nm = String(rawName || '').trim();
                        const sl = slugify(nm);
                        const ck = `${targetRealmSlug}:${sl}`;
                        const [scoped] = await conn.query(
                            `SELECT entity_id, character_key FROM entities
                             WHERE character_key = ?
                                OR ((LOWER(display_name) = LOWER(?) OR slug = ?)
                                    AND (home_realm_id = ? OR home_realm_id = 6 OR EXISTS (SELECT 1 FROM entity_realms er WHERE er.entity_id = entities.entity_id AND er.realm_id = ?)))
                             LIMIT 1`,
                            [ck, nm, sl, targetRealmId || 0, targetRealmId || 0],
                        );
                        if (scoped[0]) return scoped[0];
                        const [fallback] = await conn.query(
                            'SELECT entity_id, character_key FROM entities WHERE LOWER(display_name) = LOWER(?) OR slug = ? LIMIT 1',
                            [nm, sl],
                        );
                        return fallback[0] || null;
                    };

                    for (const f of factsOut) {
                        const content = sanitizeLoreContent(String(f?.content || '').trim());
                        if (!content) continue;
                        const fTitle = String(f?.title || 'Distilled Scene Beat').trim().slice(0, 255);
                        const fKeys = JSON.stringify(Array.isArray(f?.trigger_keys) ? f.trigger_keys : participants);
                        const fType = ['world_lore', 'location', 'character_lore', 'wardrobe', 'episodic_memory', 'anchor', 'kb', 'toolkit', 'character_growth'].includes(f?.fragment_type)
                            ? f.fragment_type : 'episodic_memory';
                        const fVis = ['public_lodge', 'staff_only', 'participants_only'].includes(f?.visibility)
                            ? f.visibility : 'participants_only';
                        const fArc = String(f?.story_arc || storyArc || '').trim().slice(0, 64) || null;
                        const fHash = normalizeContentHash(content);
                        const fParts = Array.isArray(f?.participants) && f.participants.length > 0 ? f.participants : participants;
                        const primaryCharKey = fParts.length === 1 ? `${targetRealmSlug}:${slugify(fParts[0])}`.slice(0, 191) : null;

                        let witnessedJson = null;
                        try {
                            const primaryEnt = fParts.length > 0 ? await resolveScopedEntity(fParts[0]) : null;
                            let activeLocId = null;
                            if (primaryEnt?.entity_id) {
                                const [locR] = await conn.query(
                                    `SELECT object_entity_id FROM entity_relationships WHERE subject_entity_id = ? AND predicate = 'currently_located_in' LIMIT 1`,
                                    [primaryEnt.entity_id],
                                );
                                activeLocId = locR[0]?.object_entity_id ? Number(locR[0].object_entity_id) : null;
                            }
                            const tw = await computeTurnWitnesses(conn, targetRealmId, activeLocId, fParts);
                            if (tw.names.length > 0) {
                                witnessedJson = JSON.stringify({ entity_ids: tw.entityIds, names: tw.names });
                            }
                        } catch { /* non-fatal witness tagging */ }

                        const [ins] = await conn.query(
                            `INSERT INTO lore_fragments
                                (realm_id, character_key, story_arc, title, content, content_hash, trigger_keys, priority, is_constant, is_enabled, visibility, source_chat, fragment_type, witnessed_by_json, is_active)
                             VALUES (?, ?, ?, ?, ?, ?, ?, 100, 0, 1, ?, ?, ?, ?, 1)
                             ON DUPLICATE KEY UPDATE
                                realm_id = COALESCE(VALUES(realm_id), realm_id),
                                character_key = COALESCE(VALUES(character_key), character_key),
                                story_arc = COALESCE(VALUES(story_arc), story_arc),
                                title = COALESCE(VALUES(title), title),
                                trigger_keys = VALUES(trigger_keys),
                                fragment_id = LAST_INSERT_ID(fragment_id)`,
                            [targetRealmId, primaryCharKey, fArc, fTitle, content, fHash, fKeys, fVis, sourceChat, fType, witnessedJson],
                        );
                        const fragId = ins.insertId;
                        for (const pName of fParts) {
                            const matchedEnt = await resolveScopedEntity(pName);
                            if (matchedEnt?.entity_id) {
                                const allowLink = await shouldLinkEntityToFragment(
                                    conn,
                                    matchedEnt.entity_id,
                                    String(pName).trim(),
                                    targetRealmId,
                                    directorBoothId,
                                    fTitle,
                                    content,
                                );
                                if (allowLink) {
                                    await conn.query(
                                        'INSERT IGNORE INTO fragment_entity_map (fragment_id, entity_id, relation_role) VALUES (?, ?, ?)',
                                        [fragId, matchedEnt.entity_id, 'participant'],
                                    );
                                }
                            }
                        }
                        committedFacts++;
                    }
                    for (const g of growthOut) {
                        const content = sanitizeLoreContent(String(g?.content || '').trim());
                        if (!content) continue;
                        const targetChar = String(g?.target_character || '').trim() || participants[0] || '';
                        const gTitle = String(g?.title || (targetChar ? `Character Growth: ${targetChar}` : 'Character Growth')).trim().slice(0, 255);
                        const gKeys = JSON.stringify(Array.isArray(g?.trigger_keys) ? g.trigger_keys : (targetChar ? [targetChar] : participants));
                        const gHash = normalizeContentHash(content);
                        const gCharKey = targetChar ? `${targetRealmSlug}:${slugify(targetChar)}`.slice(0, 191) : null;

                        const [ins] = await conn.query(
                            `INSERT INTO lore_fragments
                                (realm_id, character_key, story_arc, title, content, content_hash, trigger_keys, priority, is_constant, is_enabled, visibility, source_chat, fragment_type, is_active)
                             VALUES (?, ?, ?, ?, ?, ?, ?, 100, 1, 1, 'participants_only', ?, 'character_growth', 1)
                             ON DUPLICATE KEY UPDATE
                                realm_id = COALESCE(VALUES(realm_id), realm_id),
                                character_key = COALESCE(VALUES(character_key), character_key),
                                is_constant = 1,
                                priority = GREATEST(COALESCE(priority, 100), 100),
                                fragment_id = LAST_INSERT_ID(fragment_id)`,
                            [targetRealmId, gCharKey, storyArc || null, gTitle, content, gHash, gKeys, sourceChat],
                        );
                        const fragId = ins.insertId;
                        if (targetChar) {
                            const matchedEnt = await resolveScopedEntity(targetChar);
                            if (matchedEnt?.entity_id) {
                                await conn.query(
                                    'INSERT IGNORE INTO fragment_entity_map (fragment_id, entity_id, relation_role) VALUES (?, ?, ?)',
                                    [fragId, matchedEnt.entity_id, 'character_growth'],
                                );
                            }
                        }
                        committedGrowth++;
                    }
                    let committedStateUpdates = 0;
                    if (!isDirectorBoothDistill && rawState.length > 0) {
                        const [locEntities] = await conn.query(
                            `SELECT entity_id, display_name, home_realm_id
                             FROM entities
                             WHERE entity_type = 'location'
                               AND (home_realm_id IS NULL OR home_realm_id = 6 OR (? IS NOT NULL AND home_realm_id = ?))
                             ORDER BY (home_realm_id = ?) DESC, entity_id ASC`,
                            [targetRealmId, targetRealmId, targetRealmId],
                        );
                        const offEstateFallback = locEntities.find(l => /in town|off-estate|off-site|in transit/i.test(l.display_name)) || null;

                        for (const su of rawState) {
                            const charName = String(su?.character_name || su?.name || '').trim();
                            if (!charName) continue;
                            const charEnt = await resolveScopedEntity(charName);
                            if (!charEnt?.entity_id) continue;
                            const eid = Number(charEnt.entity_id);
                            let lockedFields = [];
                            try {
                                await ensureSprint83Schema(conn);
                                const [lfRows] = await conn.query(`SELECT locked_fields_json FROM entities WHERE entity_id = ? LIMIT 1`, [eid]);
                                lockedFields = parseLockedFields(lfRows[0]?.locked_fields_json);
                            } catch { /* ignore */ }
                            let touchedChar = false;

                            const locNameRaw = String(su?.location_name || su?.location || '').trim();
                            if (locNameRaw && !isFieldLocked(lockedFields, 'location')) {
                                const locLower = locNameRaw.toLowerCase();
                                let matchedLoc = locEntities.find(l => String(l.display_name || '').trim().toLowerCase() === locLower) || null;
                                let transientNote = null;
                                if (!matchedLoc) {
                                    matchedLoc = locEntities.find(l => {
                                        const dn = String(l.display_name || '').trim().toLowerCase();
                                        return dn.length >= 3 && (locLower.includes(dn) || dn.includes(locLower));
                                    }) || null;
                                    if (matchedLoc && locLower !== String(matchedLoc.display_name || '').trim().toLowerCase()) {
                                        transientNote = locNameRaw.slice(0, 255);
                                    }
                                }
                                if (!matchedLoc && offEstateFallback) {
                                    matchedLoc = offEstateFallback;
                                    transientNote = locNameRaw.slice(0, 255);
                                }
                                if (matchedLoc?.entity_id) {
                                    await conn.query(
                                        `DELETE FROM entity_relationships WHERE subject_entity_id = ? AND predicate = 'currently_located_in'`,
                                        [eid],
                                    );
                                    await conn.query(
                                        `INSERT INTO entity_relationships (subject_entity_id, predicate, object_entity_id, notes) VALUES (?, 'currently_located_in', ?, ?)`,
                                        [eid, matchedLoc.entity_id, transientNote],
                                    );
                                    touchedChar = true;
                                }
                            }

                            const wearRaw = String(su?.wearing || '').trim();
                            if (wearRaw && !isFieldLocked(lockedFields, 'wearing')) {
                                await conn.query(
                                    `DELETE FROM entity_relationships WHERE subject_entity_id = ? AND predicate = 'currently_wearing'`,
                                    [eid],
                                );
                                const [wdMatch] = await conn.query(
                                    `SELECT outfit_id, outfit_description, slots_json
                                     FROM wardrobe_outfits
                                     WHERE (entity_id = ? OR entity_id IS NULL) AND LOWER(outfit_name) = LOWER(?)
                                     ORDER BY (entity_id = ?) DESC
                                     LIMIT 1`,
                                    [eid, wearRaw, eid],
                                );
                                if (wdMatch.length > 0) {
                                    const oid = Number(wdMatch[0].outfit_id);
                                    await conn.query(
                                        `INSERT INTO entity_relationships (subject_entity_id, predicate, object_entity_id, notes) VALUES (?, 'currently_wearing', ?, ?)`,
                                        [eid, eid, JSON.stringify({ outfit_id: oid })],
                                    );
                                    const slots = normalizeAttireSlots(wdMatch[0].slots_json, wdMatch[0].outfit_description);
                                    await conn.query(
                                        `INSERT INTO character_attire_state (entity_id, outfit_id, slots_json) VALUES (?, ?, ?)
                                         ON DUPLICATE KEY UPDATE outfit_id = VALUES(outfit_id), slots_json = VALUES(slots_json)`,
                                        [eid, oid, JSON.stringify(slots)],
                                    );
                                } else {
                                    await conn.query(
                                        `INSERT INTO entity_relationships (subject_entity_id, predicate, object_entity_id, notes) VALUES (?, 'currently_wearing', ?, ?)`,
                                        [eid, eid, wearRaw.slice(0, 512)],
                                    );
                                    const slots = parseLegacyOutfitTextToSlots(wearRaw);
                                    await conn.query(
                                        `INSERT INTO character_attire_state (entity_id, outfit_id, slots_json) VALUES (?, NULL, ?)
                                         ON DUPLICATE KEY UPDATE outfit_id = NULL, slots_json = VALUES(slots_json)`,
                                        [eid, JSON.stringify(slots)],
                                    );
                                }
                                touchedChar = true;
                            }

                            const assignRaw = String(su?.assigned_to || '').trim();
                            if (assignRaw && !isFieldLocked(lockedFields, 'assigned_to')) {
                                await conn.query(
                                    `DELETE FROM entity_relationships WHERE subject_entity_id = ? AND predicate = 'assigned_to'`,
                                    [eid],
                                );
                                await conn.query(
                                    `INSERT INTO entity_relationships (subject_entity_id, predicate, object_entity_id, notes) VALUES (?, 'assigned_to', ?, ?)`,
                                    [eid, eid, assignRaw.slice(0, 255)],
                                );
                                touchedChar = true;
                            }

                            const statusRaw = String(su?.status || '').trim();
                            if (statusRaw && !isFieldLocked(lockedFields, 'status')) {
                                await conn.query(
                                    `DELETE FROM entity_relationships WHERE subject_entity_id = ? AND predicate = 'status'`,
                                    [eid],
                                );
                                await conn.query(
                                    `INSERT INTO entity_relationships (subject_entity_id, predicate, object_entity_id, notes) VALUES (?, 'status', ?, ?)`,
                                    [eid, eid, statusRaw.slice(0, 255)],
                                );
                                touchedChar = true;
                            }

                            if (touchedChar) committedStateUpdates++;
                        }
                    }

                    await conn.commit();
                    committed = { facts: committedFacts, growth: committedGrowth, stateUpdates: committedStateUpdates };
                    console.log(`[nexcore] Auto-distill committed (${isDirectorBoothDistill ? 'Director_Booth' : realmName}, chat=${sourceChat || 'unknown'}) -> ${committedFacts} facts, ${committedGrowth} growth, ${committedStateUpdates} stateUpdates`);
                } catch (commitErr) {
                    await conn.rollback();
                    throw commitErr;
                } finally {
                    conn.release();
                }
            }

            res.json({
                ok: true,
                model,
                authSource,
                estate: canonicalRealmLabel,
                realm: canonicalRealmLabel,
                realm_id: targetRealmId,
                facts: factsOut,
                characterGrowth: growthOut,
                stateUpdates: rawState,
                ...(committed ? { committed } : {}),
            });
        } catch (err) {
            console.error('[nexcore] POST /distill error:', err);
            res.status(err.status || 500).json({ ok: false, error: err.message });
        }
    });

    const VALID_MAP_SCALES = new Set(['realm', 'region', 'building', 'wing', 'room']);
    function parseSpatialFields(body = {}) {
        const rawParent = body.parent_id;
        const parentId = (rawParent === null || rawParent === '' || rawParent === undefined)
            ? null
            : (Number.isInteger(Number(rawParent)) && Number(rawParent) > 0 ? Number(rawParent) : null);
        const posX = Number.isFinite(Number(body.pos_x)) ? Number(body.pos_x) : 0;
        const posY = Number.isFinite(Number(body.pos_y)) ? Number(body.pos_y) : 0;
        const posZ = Number.isFinite(Number(body.pos_z)) ? Number(body.pos_z) : 0;
        const rawScale = String(body.map_scale || 'region').trim().toLowerCase();
        const mapScale = VALID_MAP_SCALES.has(rawScale) ? rawScale : 'region';
        const rawUnit = Number(body.unit_meters);
        const unitMeters = Number.isFinite(rawUnit) && rawUnit > 0 ? rawUnit : 1.0;
        const showOnMap = body.show_on_map === undefined ? 1 : (body.show_on_map ? 1 : 0);
        return { parentId, posX, posY, posZ, mapScale, unitMeters, showOnMap };
    }

    async function validateParentHierarchy(conn, fragmentId, parentId) {
        if (parentId === null) return null;
        if (fragmentId && Number(parentId) === Number(fragmentId)) {
            return 'Circular parent hierarchy is not allowed.';
        }
        const [[parentExists]] = await conn.query(
            `SELECT fragment_id, parent_id FROM lore_fragments WHERE fragment_id = ? LIMIT 1`,
            [parentId],
        );
        if (!parentExists) {
            return `Parent fragment #${parentId} not found.`;
        }
        if (!fragmentId) return null;
        let cur = parentExists.parent_id !== null && parentExists.parent_id !== undefined ? Number(parentExists.parent_id) : null;
        const seen = new Set([Number(parentId)]);
        let hops = 0;
        while (cur !== null && hops < 64) {
            if (cur === Number(fragmentId)) {
                return 'Circular parent hierarchy is not allowed.';
            }
            if (seen.has(cur)) break;
            seen.add(cur);
            const [[anc]] = await conn.query(`SELECT parent_id FROM lore_fragments WHERE fragment_id = ? LIMIT 1`, [cur]);
            cur = anc && anc.parent_id !== null && anc.parent_id !== undefined ? Number(anc.parent_id) : null;
            hops += 1;
        }
        return null;
    }

    router.post('/spatial/auto-arrange', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint83Schema(db);
            const b = req.body || {};
            const realmId = b.realm_id && /^\d+$/.test(String(b.realm_id)) ? Number(b.realm_id) : null;
            const rawParent = b.parent_id;
            const parentId = (rawParent === null || rawParent === undefined || rawParent === '' || rawParent === 'root')
                ? null
                : (Number.isInteger(Number(rawParent)) && Number(rawParent) > 0 ? Number(rawParent) : null);
            const posZ = Number.isFinite(Number(b.pos_z)) ? Number(b.pos_z) : 0;
            const spacingX = Number.isFinite(Number(b.spacing_x)) && Number(b.spacing_x) > 0 ? Number(b.spacing_x) : 10;
            const spacingY = Number.isFinite(Number(b.spacing_y)) && Number(b.spacing_y) > 0 ? Number(b.spacing_y) : 7;

            const conds = ["fragment_type = 'location'", 'is_active = 1', 'is_archived_arc = 0', 'pos_z = ?'];
            const params = [posZ];
            if (realmId !== null) {
                conds.push('realm_id = ?');
                params.push(realmId);
            }
            if (parentId !== null) {
                conds.push('parent_id = ?');
                params.push(parentId);
            } else {
                conds.push('parent_id IS NULL');
            }

            const [rows] = await db.query(
                `SELECT fragment_id, title FROM lore_fragments WHERE ${conds.join(' AND ')} ORDER BY title ASC, fragment_id ASC`,
                params,
            );
            if (rows.length === 0) {
                return res.json({ ok: true, arranged: 0, nodes: [] });
            }

            const cols = Math.max(1, Math.ceil(Math.sqrt(rows.length)));
            const totalRows = Math.ceil(rows.length / cols);
            const arrangedNodes = [];
            for (let idx = 0; idx < rows.length; idx++) {
                const r = idx % cols;
                const c = Math.floor(idx / cols);
                const x = Number(((r - (cols - 1) / 2) * spacingX).toFixed(2));
                const y = Number(((c - (totalRows - 1) / 2) * spacingY).toFixed(2));
                const fid = Number(rows[idx].fragment_id);
                await db.query(`UPDATE lore_fragments SET pos_x = ?, pos_y = ? WHERE fragment_id = ?`, [x, y, fid]);
                arrangedNodes.push({ fragment_id: fid, title: rows[idx].title, pos_x: x, pos_y: y, pos_z: posZ });
            }
            res.json({ ok: true, arranged: arrangedNodes.length, nodes: arrangedNodes });
        } catch (err) {
            console.error('[nexcore] POST /spatial/auto-arrange error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/spatial/nodes/:id/position', async (req, res) => {
        const fragmentId = Number(req.params.id);
        if (!Number.isInteger(fragmentId) || fragmentId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid node id' });
        }
        const b = req.body || {};
        const posX = Number(b.pos_x);
        const posY = Number(b.pos_y);
        if (!Number.isFinite(posX) || !Number.isFinite(posY)) {
            return res.status(400).json({ ok: false, error: 'pos_x and pos_y must be finite numbers.' });
        }
        const db = getPool();
        const conn = await db.getConnection();
        try {
            await ensureSprint83Schema(conn);
            const [[existing]] = await conn.query(
                `SELECT fragment_id, realm_id, parent_id, title, fragment_type, pos_x, pos_y, pos_z, map_scale, unit_meters, show_on_map, map_bg_url
                 FROM lore_fragments WHERE fragment_id = ? LIMIT 1`,
                [fragmentId],
            );
            if (!existing) {
                conn.release();
                return res.status(404).json({ ok: false, error: `Node #${fragmentId} not found.` });
            }

            const updates = ['pos_x = ?', 'pos_y = ?'];
            const params = [posX, posY];

            if (b.pos_z !== undefined) {
                const posZ = Number(b.pos_z);
                if (!Number.isFinite(posZ)) {
                    conn.release();
                    return res.status(400).json({ ok: false, error: 'pos_z must be a finite number.' });
                }
                updates.push('pos_z = ?');
                params.push(posZ);
            }
            if (b.parent_id !== undefined) {
                const nextPid = (b.parent_id === null || b.parent_id === '') ? null : Number(b.parent_id);
                const hierErr = await validateParentHierarchy(conn, fragmentId, nextPid);
                if (hierErr) {
                    conn.release();
                    return res.status(400).json({ ok: false, error: hierErr });
                }
                updates.push('parent_id = ?');
                params.push(nextPid);
            }
            if (b.map_scale !== undefined) {
                const sc = String(b.map_scale || '').trim().toLowerCase();
                if (VALID_MAP_SCALES.has(sc)) {
                    updates.push('map_scale = ?');
                    params.push(sc);
                }
            }
            if (b.unit_meters !== undefined) {
                const um = Number(b.unit_meters);
                if (Number.isFinite(um) && um > 0) {
                    updates.push('unit_meters = ?');
                    params.push(um);
                }
            }
            if (b.show_on_map !== undefined) {
                updates.push('show_on_map = ?');
                params.push(b.show_on_map ? 1 : 0);
            }
            if (b.map_bg_url !== undefined) {
                const bgUrl = String(b.map_bg_url || '').trim().slice(0, 512) || null;
                updates.push('map_bg_url = ?');
                params.push(bgUrl);
            }

            params.push(fragmentId);
            await conn.query(`UPDATE lore_fragments SET ${updates.join(', ')} WHERE fragment_id = ?`, params);
            const [[updated]] = await conn.query(
                `SELECT fragment_id, realm_id, parent_id, title, fragment_type, pos_x, pos_y, pos_z, map_scale, unit_meters, show_on_map, map_bg_url
                 FROM lore_fragments WHERE fragment_id = ? LIMIT 1`,
                [fragmentId],
            );
            res.json({
                ok: true,
                node: {
                    ...updated,
                    fragment_id: Number(updated.fragment_id),
                    realm_id: updated.realm_id === null ? null : Number(updated.realm_id),
                    parent_id: updated.parent_id === null ? null : Number(updated.parent_id),
                    pos_x: Number(updated.pos_x || 0),
                    pos_y: Number(updated.pos_y || 0),
                    pos_z: Number(updated.pos_z || 0),
                    unit_meters: Number(updated.unit_meters || 1.0),
                    show_on_map: Boolean(updated.show_on_map),
                },
            });
        } catch (err) {
            console.error('[nexcore] POST /spatial/nodes/:id/position error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });

    const SHARED_SPATIAL_IMG_DIR = String(process.env.NEXCORE_SPATIAL_IMG_DIR || '').trim() || path.join(process.cwd(), 'public', 'img', 'spatial');
    const SPATIAL_IMG_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

    function scanSpatialGalleryFiles(folderFilter = '') {
        const results = [];
        if (!fs.existsSync(SHARED_SPATIAL_IMG_DIR)) return results;
        const filterLc = String(folderFilter || '').trim().toLowerCase();
        const walk = (dirPath, relParts = []) => {
            let entries = [];
            try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { return; }
            entries.sort((a, b) => a.name.localeCompare(b.name));
            for (const ent of entries) {
                if (ent.name.startsWith('.')) continue;
                const full = path.join(dirPath, ent.name);
                if (ent.isDirectory()) {
                    walk(full, [...relParts, ent.name]);
                } else if (ent.isFile()) {
                    const ext = path.extname(ent.name).toLowerCase();
                    if (!SPATIAL_IMG_EXTS.has(ext)) continue;
                    const folder = relParts.length > 0 ? relParts.join('/') : 'root';
                    if (filterLc && folder.toLowerCase() !== filterLc) continue;
                    const stem = path.basename(ent.name, ext);
                    const urlParts = [...relParts, ent.name].map(p => encodeURIComponent(p));
                    results.push({
                        folder,
                        filename: ent.name,
                        stem,
                        url: `/img/spatial/${urlParts.join('/')}`,
                    });
                }
            }
        };
        walk(SHARED_SPATIAL_IMG_DIR, []);
        return results;
    }

    router.get('/spatial/gallery', async (req, res) => {
        try {
            const folderFilter = String(req.query.folder || '').trim();
            const files = scanSpatialGalleryFiles(folderFilter);
            res.json({ ok: true, count: files.length, files });
        } catch (err) {
            console.error('[nexcore] GET /spatial/gallery error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/spatial/auto-link-visuals', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint83Schema(db);
            const b = req.body || {};
            const realmId = b.realm_id && /^\d+$/.test(String(b.realm_id)) ? Number(b.realm_id) : null;
            const folderFilter = String(b.folder_filter || '').trim();
            const dryRun = b.dry_run === undefined ? true : Boolean(b.dry_run);
            const overwrite = Boolean(b.overwrite);

            const files = scanSpatialGalleryFiles(folderFilter);
            const conds = ["fragment_type = 'location'", 'is_active = 1', 'is_archived_arc = 0'];
            const params = [];
            if (realmId !== null) {
                conds.push('realm_id = ?');
                params.push(realmId);
            }
            const [locs] = await db.query(
                `SELECT fragment_id, title, trigger_keys, map_bg_url FROM lore_fragments WHERE ${conds.join(' AND ')} ORDER BY fragment_id ASC`,
                params,
            );

            const normStr = (s) => String(s || '')
                .replace(/_\d{10,}$/g, '')
                .replace(/[_-]+/g, ' ')
                .replace(/['â€™]/g, '')
                .replace(/&/g, ' and ')
                .toLowerCase()
                .replace(/[^a-z0-9\s]/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();

            const STEM_ALIASES = {
                'black adder raceway': 'raceway',
                'wardens gauntlet': 'wardens gauntlet',
                'orchards vineyards': 'orchards and vineyards',
                'palace exterior': 'the great house',
                'sin': 's i n',
            };

            const locEntries = locs.map(l => ({
                fragment_id: Number(l.fragment_id),
                title: String(l.title || ''),
                normTitle: normStr(l.title),
                normKeys: parseJsonArray(l.trigger_keys).map(normStr).filter(Boolean),
                hasBg: Boolean(String(l.map_bg_url || '').trim()),
            }));

            const matches = [];
            const unmatched_files = [];
            const matchedFragIds = new Set();

            for (const f of files) {
                const rawNorm = normStr(f.stem);
                const stemNorm = STEM_ALIASES[rawNorm] || rawNorm;
                if (!stemNorm || stemNorm.length < 3 || /^generated image /.test(stemNorm)) {
                    unmatched_files.push({ folder: f.folder, filename: f.filename, url: f.url });
                    continue;
                }
                const stemTokens = stemNorm.split(' ').filter(Boolean);
                let found = locEntries.find(l => l.normTitle === stemNorm)
                    || locEntries.find(l => l.normKeys.includes(stemNorm))
                    || locEntries.find(l => l.normTitle.includes(stemNorm) || (l.normTitle.length >= 4 && stemNorm.includes(l.normTitle)))
                    || (stemTokens.length >= 2 ? locEntries.find(l => stemTokens.every(t => l.normTitle.includes(t))) : null);

                if (found) {
                    if (!matchedFragIds.has(found.fragment_id)) {
                        matchedFragIds.add(found.fragment_id);
                        matches.push({
                            fragment_id: found.fragment_id,
                            title: found.title,
                            url: f.url,
                            filename: f.filename,
                            already_linked: found.hasBg,
                        });
                    }
                } else {
                    unmatched_files.push({ folder: f.folder, filename: f.filename, url: f.url });
                }
            }

            if (dryRun) {
                return res.json({
                    ok: true,
                    dry_run: true,
                    matched_count: matches.length,
                    matches,
                    unmatched_files,
                });
            }

            let updated_count = 0;
            for (const m of matches) {
                if (m.already_linked && !overwrite) continue;
                const [upd] = await db.query(
                    `UPDATE lore_fragments SET map_bg_url = ? WHERE fragment_id = ?`,
                    [m.url, m.fragment_id],
                );
                if (Number(upd?.affectedRows || 0) > 0) updated_count += 1;
            }
            res.json({ ok: true, dry_run: false, updated_count, matches });
        } catch (err) {
            console.error('[nexcore] POST /spatial/auto-link-visuals error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/spatial/backdrop', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint83Schema(db);
            const b = req.body || {};
            const realmId = Number(b.realm_id) || 0;
            const parentId = (b.parent_id === null || b.parent_id === undefined || b.parent_id === '' || b.parent_id === 'root')
                ? 0
                : (Number(b.parent_id) || 0);
            const posZ = Number.isFinite(Number(b.pos_z)) ? Math.trunc(Number(b.pos_z)) : 0;
            const mapBgUrl = String(b.map_bg_url || '').trim().slice(0, 512);
            const rawOp = Number(b.opacity ?? 0.45);
            const opacity = Number.isFinite(rawOp) ? Math.min(1, Math.max(0.05, Number(rawOp.toFixed(2)))) : 0.45;

            if (!mapBgUrl) {
                await db.query(
                    `DELETE FROM spatial_backdrops WHERE realm_id = ? AND parent_id = ? AND pos_z = ?`,
                    [realmId, parentId, posZ],
                );
                if (parentId > 0) {
                    await db.query(`UPDATE lore_fragments SET map_bg_url = NULL WHERE fragment_id = ?`, [parentId]);
                }
                return res.json({ ok: true, backdrop: { realm_id: realmId, parent_id: parentId, pos_z: posZ, map_bg_url: '', opacity } });
            }

            await db.query(
                `INSERT INTO spatial_backdrops (realm_id, parent_id, pos_z, map_bg_url, opacity)
                 VALUES (?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE map_bg_url = VALUES(map_bg_url), opacity = VALUES(opacity)`,
                [realmId, parentId, posZ, mapBgUrl, opacity],
            );
            if (parentId > 0) {
                await db.query(`UPDATE lore_fragments SET map_bg_url = ? WHERE fragment_id = ?`, [mapBgUrl, parentId]);
            }
            res.json({ ok: true, backdrop: { realm_id: realmId, parent_id: parentId, pos_z: posZ, map_bg_url: mapBgUrl, opacity } });
        } catch (err) {
            console.error('[nexcore] POST /spatial/backdrop error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/spatial/tree', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint83Schema(db);
            const rawRealm = req.query.realm_id;
            const realmId = rawRealm && /^\d+$/.test(String(rawRealm)) ? Number(rawRealm) : null;
            const rawParent = String(req.query.parent_id || '').trim().toLowerCase();
            const parentIdNum = /^\d+$/.test(rawParent) ? Number(rawParent) : null;

            const conditions = ['f.is_active = 1', 'f.is_archived_arc = 0', "f.fragment_type = 'location'"];
            const params = [];
            if (realmId !== null) {
                conditions.push('f.realm_id = ?');
                params.push(realmId);
            }
            const [rows] = await db.query(
                `SELECT f.fragment_id, f.realm_id, f.parent_id, f.title, f.fragment_type, f.trigger_keys,
                        f.pos_x, f.pos_y, f.pos_z, f.map_scale, f.unit_meters, f.show_on_map, f.map_bg_url
                 FROM lore_fragments f
                 WHERE ${conditions.join(' AND ')}
                 ORDER BY f.parent_id ASC, f.pos_z ASC, f.title ASC, f.fragment_id ASC`,
                params,
            );
            const [charRows] = await db.query(
                `SELECT e.entity_id, e.display_name, e.home_realm_id,
                        COALESCE(loc.display_name, rel.notes) AS location_name,
                        rel.notes AS sub_location
                 FROM entities e
                 LEFT JOIN entity_relationships rel
                   ON rel.subject_entity_id = e.entity_id AND rel.predicate = 'currently_located_in'
                 LEFT JOIN entities loc ON loc.entity_id = rel.object_entity_id
                 WHERE e.entity_type = 'character'${realmId !== null ? ' AND (e.home_realm_id = ? OR e.home_realm_id IS NULL)' : ''}
                 ORDER BY e.display_name ASC`,
                realmId !== null ? [realmId] : [],
            );

            const byId = new Map();
            const childIdsByParent = new Map();
            for (const r of rows) {
                const id = Number(r.fragment_id);
                const pid = r.parent_id === null || r.parent_id === undefined ? null : Number(r.parent_id);
                byId.set(id, {
                    fragment_id: id,
                    realm_id: r.realm_id === null ? null : Number(r.realm_id),
                    parent_id: pid,
                    title: r.title || '(untitled)',
                    fragment_type: r.fragment_type || 'location',
                    trigger_keys: parseJsonArray(r.trigger_keys),
                    pos_x: Number(r.pos_x || 0),
                    pos_y: Number(r.pos_y || 0),
                    pos_z: Number(r.pos_z || 0),
                    map_scale: r.map_scale || 'region',
                    unit_meters: Number(r.unit_meters || 1.0),
                    show_on_map: Boolean(r.show_on_map),
                    map_bg_url: r.map_bg_url || '',
                    child_count: 0,
                    z_levels: [],
                    characters: [],
                    occupants: [],
                    children: [],
                });
                if (pid !== null) {
                    if (!childIdsByParent.has(pid)) childIdsByParent.set(pid, []);
                    childIdsByParent.get(pid).push(id);
                }
            }

            const includedIds = new Set();
            for (const [id, node] of byId.entries()) {
                node.child_count = (childIdsByParent.get(id) || []).length;
                if (node.show_on_map || node.child_count > 0) {
                    includedIds.add(id);
                }
            }

            const characters = charRows.map(c => ({
                entity_id: Number(c.entity_id),
                display_name: c.display_name,
                location_name: c.location_name || '',
                sub_location: c.sub_location || '',
                matched_fragment_id: null,
            }));
            for (const ch of characters) {
                const locLc = String(ch.location_name || '').trim().toLowerCase();
                if (!locLc) continue;
                for (const node of byId.values()) {
                    if (!includedIds.has(node.fragment_id)) continue;
                    const titleLc = node.title.toLowerCase();
                    if (titleLc === locLc || titleLc.includes(locLc) || locLc.includes(titleLc) ||
                        node.trigger_keys.some(k => String(k).toLowerCase() === locLc)) {
                        ch.matched_fragment_id = node.fragment_id;
                        const occ = { entity_id: ch.entity_id, display_name: ch.display_name, location_name: ch.location_name };
                        node.characters.push(occ);
                        node.occupants.push(occ);
                        break;
                    }
                }
            }

            const roots = [];
            for (const id of includedIds) {
                const node = byId.get(id);
                if (node.parent_id !== null && includedIds.has(node.parent_id)) {
                    byId.get(node.parent_id).children.push(node);
                } else {
                    roots.push(node);
                }
            }
            for (const node of byId.values()) {
                if (node.children.length > 0) {
                    node.z_levels = [...new Set([0, ...node.children.map(c => c.pos_z)])].sort((a, b) => a - b);
                }
            }

            const breadcrumbs = [];
            let cur = parentIdNum && byId.has(parentIdNum) ? byId.get(parentIdNum) : null;
            const seenBc = new Set();
            while (cur && !seenBc.has(cur.fragment_id)) {
                seenBc.add(cur.fragment_id);
                breadcrumbs.unshift({
                    fragment_id: cur.fragment_id,
                    title: cur.title,
                    map_scale: cur.map_scale,
                    unit_meters: cur.unit_meters,
                });
                cur = cur.parent_id && byId.has(cur.parent_id) ? byId.get(cur.parent_id) : null;
            }

            const nodes = parentIdNum
                ? (byId.get(parentIdNum)?.children || [])
                : roots;
            const z_levels = [...new Set([0, ...nodes.map(n => Number(n.pos_z || 0))])].sort((a, b) => a - b);

            // Match location_edges between visible nodes
            let edges = [];
            try {
                await ensureSprint73Schema(db);
                const edgeSql = realmId !== null
                    ? `SELECT le.edge_id, le.connection_type, le.is_locked, le.line_of_sight, le.acoustic_bleed,
                               fl.display_name AS from_name, tl.display_name AS to_name
                        FROM location_edges le
                        LEFT JOIN entities fl ON fl.entity_id = le.from_location_id
                        LEFT JOIN entities tl ON tl.entity_id = le.to_location_id
                        WHERE le.realm_id = ?`
                    : `SELECT le.edge_id, le.connection_type, le.is_locked, le.line_of_sight, le.acoustic_bleed,
                               fl.display_name AS from_name, tl.display_name AS to_name
                        FROM location_edges le
                        LEFT JOIN entities fl ON fl.entity_id = le.from_location_id
                        LEFT JOIN entities tl ON tl.entity_id = le.to_location_id`;
                const [edgeRows] = await db.query(edgeSql, realmId !== null ? [realmId] : []);
                const matchNodeByName = (nm) => {
                    const lc = String(nm || '').trim().toLowerCase();
                    if (!lc) return null;
                    return nodes.find(n => n.title.toLowerCase() === lc)
                        || nodes.find(n => n.title.toLowerCase().includes(lc) || lc.includes(n.title.toLowerCase()))
                        || null;
                };
                for (const er of edgeRows) {
                    const fn = matchNodeByName(er.from_name);
                    const tn = matchNodeByName(er.to_name);
                    if (fn && tn && fn.fragment_id !== tn.fragment_id) {
                        edges.push({
                            edge_id: Number(er.edge_id),
                            from_fragment_id: fn.fragment_id,
                            to_fragment_id: tn.fragment_id,
                            from_name: er.from_name || fn.title,
                            to_name: er.to_name || tn.title,
                            edge_type: er.connection_type || 'door',
                            is_locked: Boolean(er.is_locked),
                            has_line_of_sight: Boolean(er.line_of_sight),
                            has_acoustic_bleed: Boolean(er.acoustic_bleed),
                        });
                    }
                }
            } catch { /* ignore if location_edges not initialized */ }

            const parentNode = parentIdNum && byId.has(parentIdNum)
                ? {
                    fragment_id: byId.get(parentIdNum).fragment_id,
                    title: byId.get(parentIdNum).title,
                    parent_id: byId.get(parentIdNum).parent_id,
                    map_scale: byId.get(parentIdNum).map_scale,
                    unit_meters: byId.get(parentIdNum).unit_meters,
                    map_bg_url: byId.get(parentIdNum).map_bg_url || '',
                }
                : null;

            const reqZ = Number.isFinite(Number(req.query.pos_z)) ? Math.trunc(Number(req.query.pos_z)) : 0;
            let backdrop = { map_bg_url: parentNode?.map_bg_url || '', opacity: 0.45 };
            try {
                const [[bdRow]] = await db.query(
                    `SELECT map_bg_url, opacity FROM spatial_backdrops WHERE realm_id = ? AND parent_id = ? AND pos_z = ? LIMIT 1`,
                    [realmId || 0, parentIdNum || 0, reqZ],
                );
                if (bdRow) {
                    backdrop = { map_bg_url: bdRow.map_bg_url || '', opacity: Number(bdRow.opacity ?? 0.45) };
                }
            } catch { /* ignore */ }

            res.json({
                backdrop,
                ok: true,
                realm_id: realmId,
                parent_id: parentIdNum,
                parent: parentNode,
                breadcrumbs,
                nodes,
                z_levels,
                edges,
                count: includedIds.size,
                tree: roots,
                characters,
            });
        } catch (err) {
            console.error('[nexcore] GET /spatial/tree error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/fragments', async (req, res) => {
        try {
            const search = String(req.query.search || '').trim();
            const filter = String(req.query.filter || 'all').trim().toLowerCase();
            const rawRealmIdParam = String(req.query.realm_id || '').trim().toLowerCase();
            const fragmentType = String(req.query.fragment_type || req.query.entry_type || 'all').trim().toLowerCase();
            const storyArc = String(req.query.story_arc || 'all').trim();
            const parentFilter = String(req.query.parent_id || '').trim();
            const includeArchived = String(req.query.include_archived || '1') !== '0';
            const rawLimit = Number(req.query.limit || 500);
            const rowLimit = Number.isFinite(rawLimit) ? Math.min(2000, Math.max(1, Math.trunc(rawLimit))) : 500;

            const conditions = [];
            const params = [];

            let deletedChatNames = [];
            if (filter === 'constant') {
                conditions.push('f.is_constant = 1');
            } else if (filter === 'untriggered') {
                conditions.push('f.is_constant = 0 AND JSON_LENGTH(f.trigger_keys) = 0');
            } else if (filter === 'realm_global') {
                conditions.push('f.realm_id IS NULL');
            } else if (filter === 'orphaned') {
                try {
                    const [delSess] = await db.query(
                        `SELECT DISTINCT chat_name FROM chat_sessions WHERE is_deleted = 1 AND chat_name IS NOT NULL AND chat_name <> '' LIMIT 200`,
                    );
                    deletedChatNames = delSess.map(s => String(s.chat_name || '').trim()).filter(Boolean);
                } catch {
                    deletedChatNames = [];
                }
                const orphanParts = [
                    `((f.realm_id IS NULL OR r.realm_id IS NULL) AND COALESCE(f.fragment_type, 'world_lore') <> 'toolkit' AND f.title NOT LIKE 'NexCore Guide:%' AND f.title NOT LIKE 'Tutorial %')`,
                    `(f.parent_id IS NOT NULL AND p.fragment_id IS NULL)`,
                ];
                for (const dc of deletedChatNames) {
                    const cleanDc = dc.replace(/\.jsonl$/i, '');
                    orphanParts.push(`(f.source_chat = ? OR f.source_chat LIKE ?)`);
                    params.push(cleanDc, `${cleanDc}#%`);
                }
                conditions.push(`(${orphanParts.join(' OR ')})`);
            } else if (/^realm_(\d+)$/.test(filter)) {
                conditions.push('f.realm_id = ?');
                params.push(Number(filter.match(/^realm_(\d+)$/)[1]));
            }

            if (/^\d+$/.test(rawRealmIdParam)) {
                conditions.push('f.realm_id = ?');
                params.push(Number(rawRealmIdParam));
            } else if (rawRealmIdParam === 'null' || rawRealmIdParam === 'global') {
                conditions.push('f.realm_id IS NULL');
            }

            if (['world_lore', 'location', 'character_lore', 'wardrobe', 'episodic_memory', 'anchor', 'kb', 'toolkit', 'character_growth'].includes(fragmentType)) {
                conditions.push('f.fragment_type = ?');
                params.push(fragmentType);
            }

            if (storyArc && storyArc !== 'all') {
                conditions.push('f.story_arc = ?');
                params.push(storyArc);
            }

            if (!includeArchived) {
                conditions.push('f.is_archived_arc = 0');
            }

            if (parentFilter === 'root') {
                conditions.push('f.parent_id IS NULL');
            } else if (/^\d+$/.test(parentFilter)) {
                conditions.push('f.parent_id = ?');
                params.push(Number(parentFilter));
            }

            let kbScoreSql = '0';
            const kbScoreParams = [];
            if (search) {
                const positiveTerms = [];
                const excludeTerms = [];
                // Split into OR branches by explicit OR or commas (outside quotes)
                const orBranches = [];
                let curBranch = '';
                let inQ = false;
                for (let i = 0; i < search.length; i++) {
                    const ch = search[i];
                    if (ch === '"') { inQ = !inQ; curBranch += ch; continue; }
                    if (!inQ && ch === ',') {
                        if (curBranch.trim()) orBranches.push(curBranch.trim());
                        curBranch = '';
                        continue;
                    }
                    curBranch += ch;
                }
                if (curBranch.trim()) orBranches.push(curBranch.trim());

                const finalOrBranches = [];
                for (const br of orBranches) {
                    for (const sub of br.split(/\s+OR\s+/)) {
                        if (sub.trim()) finalOrBranches.push(sub.trim());
                    }
                }

                const branchSqls = [];
                for (const branch of finalOrBranches) {
                    const tokens = [];
                    const rx = /(-?"[^"]+"|-?\S+)/g;
                    let mTok;
                    while ((mTok = rx.exec(branch)) !== null) {
                        const rawTok = mTok[1];
                        if (/^AND$/i.test(rawTok)) continue;
                        if (/^NOT$/i.test(rawTok)) { tokens.push({ notNext: true }); continue; }
                        if (tokens.length && tokens[tokens.length - 1].notNext) {
                            tokens.pop();
                            excludeTerms.push(rawTok.replace(/^"|"$/g, ''));
                            continue;
                        }
                        if (rawTok.startsWith('-') && rawTok.length > 1) {
                            excludeTerms.push(rawTok.slice(1).replace(/^"|"$/g, ''));
                        } else {
                            const clean = rawTok.replace(/^"|"$/g, '').trim();
                            if (clean) {
                                tokens.push({ term: clean });
                                positiveTerms.push(clean);
                            }
                        }
                    }
                    const andParts = [];
                    for (const tk of tokens) {
                        if (!tk.term) continue;
                        const pat = `%${tk.term}%`;
                        andParts.push('(f.title LIKE ? OR f.content LIKE ? OR CAST(f.trigger_keys AS CHAR) LIKE ? OR f.source_lorebook LIKE ?)');
                        params.push(pat, pat, pat, pat);
                    }
                    if (andParts.length) branchSqls.push(`(${andParts.join(' AND ')})`);
                }
                if (branchSqls.length) {
                    conditions.push(`(${branchSqls.join(' OR ')})`);
                }
                for (const ex of excludeTerms) {
                    if (!ex) continue;
                    const pat = `%${ex}%`;
                    conditions.push('NOT (f.title LIKE ? OR f.content LIKE ? OR CAST(f.trigger_keys AS CHAR) LIKE ?)');
                    params.push(pat, pat, pat);
                }
                if (positiveTerms.length) {
                    const uniqPos = [...new Set(positiveTerms)].slice(0, 8);
                    kbScoreSql = uniqPos.map(() => '(CASE WHEN f.title LIKE ? THEN 5 WHEN CAST(f.trigger_keys AS CHAR) LIKE ? THEN 3 WHEN f.content LIKE ? THEN 1 ELSE 0 END)').join(' + ');
                    for (const pt of uniqPos) {
                        const pat = `%${pt}%`;
                        kbScoreParams.push(pat, pat, pat);
                    }
                }
            }

            const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
            const db = getPool();
            const [rows] = await db.query(
                `
                SELECT
                    (${kbScoreSql}) AS kb_relevance,
                    f.fragment_id,
                    f.realm_id,
                    r.realm_name,
                    f.parent_id,
                    p.title AS parent_title,
                    f.pos_x,
                    f.pos_y,
                    f.pos_z,
                    f.map_scale,
                    f.unit_meters,
                    f.show_on_map,
                    (SELECT COUNT(*) FROM lore_fragments ch WHERE ch.parent_id = f.fragment_id) AS child_count,
                    f.title,
                    f.content,
                    f.trigger_keys,
                    f.is_keyword_only,
                    f.priority,
                    f.is_constant,
                    f.is_enabled,
                    f.visibility,
                    f.fragment_type,
                    f.story_arc,
                    f.source_lorebook,
                    f.is_archived_arc,
                    f.is_active,
                    f.source_chat,
                    f.updated_at,
                    GROUP_CONCAT(DISTINCT e.display_name SEPARATOR ', ') AS entity_names
                FROM lore_fragments f
                LEFT JOIN realms r ON r.realm_id = f.realm_id
                LEFT JOIN lore_fragments p ON p.fragment_id = f.parent_id
                LEFT JOIN fragment_entity_map fem ON fem.fragment_id = f.fragment_id
                LEFT JOIN entities e ON e.entity_id = fem.entity_id
                ${whereClause}
                GROUP BY f.fragment_id
                ORDER BY ${search ? 'kb_relevance DESC, ' : ''}f.is_enabled DESC, f.is_constant DESC, f.priority DESC, f.fragment_id ASC
                LIMIT ?
                `,
                [...kbScoreParams, ...params, rowLimit],
            );

            const [arcRows] = await db.query(
                `SELECT story_arc, COUNT(*) AS cnt FROM lore_fragments WHERE story_arc IS NOT NULL AND story_arc <> '' GROUP BY story_arc ORDER BY story_arc ASC`,
            );
            const arcCounts = {};
            for (const a of arcRows) {
                arcCounts[a.story_arc] = Number(a.cnt || 0);
            }

            const deletedChatSet = new Set(deletedChatNames.map(n => n.replace(/\.jsonl$/i, '')));
            const fragments = rows.map(row => {
                const rid = row.realm_id === null || row.realm_id === undefined ? null : Number(row.realm_id);
                const pid = row.parent_id === null || row.parent_id === undefined ? null : Number(row.parent_id);
                const rName = row.realm_name || '';
                const pTitle = row.parent_title || '';
                const sChat = row.source_chat || '';
                let orphanReason = '';
                if (filter === 'orphaned') {
                    const reasons = [];
                    if (rid === null) reasons.push('No Realm');
                    else if (!rName) reasons.push('Missing Realm');
                    if (pid !== null && !pTitle) reasons.push('Missing Parent');
                    if (sChat) {
                        const baseChat = sChat.replace(/#\d+$/, '').replace(/\.jsonl$/i, '');
                        if (deletedChatSet.has(baseChat)) reasons.push('Deleted Chat');
                    }
                    orphanReason = reasons.join(', ') || 'Orphaned';
                }
                return {
                    fragment_id: row.fragment_id,
                    realm_id: rid,
                    realm_name: rName,
                    parent_id: pid,
                    parent_title: pTitle,
                    orphan_reason: orphanReason,
                pos_x: Number(row.pos_x || 0),
                pos_y: Number(row.pos_y || 0),
                pos_z: Number(row.pos_z || 0),
                map_scale: row.map_scale || 'region',
                unit_meters: Number(row.unit_meters || 1.0),
                show_on_map: row.show_on_map === undefined ? true : Boolean(row.show_on_map),
                child_count: Number(row.child_count || 0),
                title: row.title,
                content: row.content,
                trigger_keys: parseJsonArray(row.trigger_keys),
                priority: Number(row.priority),
                is_constant: Boolean(row.is_constant),
                is_enabled: Boolean(row.is_enabled),
                visibility: row.visibility || 'participants_only',
                fragment_type: row.fragment_type || 'world_lore',
                story_arc: row.story_arc || '',
                source_lorebook: row.source_lorebook || '',
                is_archived_arc: Boolean(row.is_archived_arc),
                is_active: row.is_active === undefined ? true : Boolean(row.is_active),
                is_keyword_only: Boolean(row.is_keyword_only),
                source_chat: row.source_chat,
                entity_names: row.entity_names || '',
                updated_at: row.updated_at,
                };
            });

            res.json({
                ok: true,
                count: fragments.length,
                distinctArcs: arcRows.map(a => a.story_arc),
                arcCounts,
                fragments,
            });
        } catch (err) {
            console.error('[nexcore] GET /fragments error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.patch('/fragments/:id', async (req, res) => {
        const fragmentId = Number(req.params.id);
        if (!Number.isInteger(fragmentId) || fragmentId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid fragment id' });
        }

        const body = req.body || {};
        const updates = [];
        const params = [];

        if (body.is_enabled !== undefined) {
            updates.push('is_enabled = ?');
            params.push(body.is_enabled ? 1 : 0);
        }
        if (body.is_constant !== undefined) {
            updates.push('is_constant = ?');
            params.push(body.is_constant ? 1 : 0);
        }
        if (body.visibility !== undefined) {
            if (!['public', 'public_lodge', 'staff_only', 'participants_only'].includes(body.visibility)) {
                return res.status(400).json({ ok: false, error: 'Invalid visibility value' });
            }
            updates.push('visibility = ?');
            params.push(body.visibility);
        }
        if (body.fragment_type !== undefined) {
            if (!['world_lore', 'location', 'character_lore', 'wardrobe', 'episodic_memory', 'anchor', 'kb', 'toolkit', 'character_growth'].includes(body.fragment_type)) {
                return res.status(400).json({ ok: false, error: 'Invalid fragment_type value' });
            }
            updates.push('fragment_type = ?');
            params.push(body.fragment_type);
        }
        if (body.is_active !== undefined) {
            updates.push('is_active = ?');
            params.push(body.is_active ? 1 : 0);
        }
        if (body.is_archived_arc !== undefined) {
            updates.push('is_archived_arc = ?');
            params.push(body.is_archived_arc ? 1 : 0);
        }
        if (body.title !== undefined) {
            updates.push('title = ?');
            params.push(body.title ? String(body.title).trim().slice(0, 255) : null);
        }
        if (body.content !== undefined) {
            const cleanContent = sanitizeLoreContent(String(body.content || '').trim());
            if (!cleanContent) {
                return res.status(400).json({ ok: false, error: 'content cannot be empty' });
            }
            updates.push('content = ?', 'content_hash = ?');
            params.push(cleanContent, normalizeContentHash(cleanContent));
        }
        if (body.priority !== undefined) {
            const prio = Number(body.priority);
            if (!Number.isFinite(prio)) {
                return res.status(400).json({ ok: false, error: 'priority must be a number' });
            }
            updates.push('priority = ?');
            params.push(Math.trunc(prio));
        }
        if (body.trigger_keys !== undefined) {
            const rawKeys = Array.isArray(body.trigger_keys)
                ? body.trigger_keys
                : String(body.trigger_keys).split(',');
            const cleanKeys = [...new Set(rawKeys.map(k => String(k || '').trim()).filter(Boolean))];
            updates.push('trigger_keys = ?');
            params.push(JSON.stringify(cleanKeys));
        }

        if (updates.length === 0) {
            return res.status(400).json({ ok: false, error: 'No valid fields provided to update' });
        }

        params.push(fragmentId);

        try {
            const db = getPool();
            const [result] = await db.query(
                `UPDATE lore_fragments SET ${updates.join(', ')} WHERE fragment_id = ?`,
                params,
            );

            if (result.affectedRows === 0) {
                return res.status(404).json({ ok: false, error: 'Fragment not found' });
            }

            const [rows] = await db.query(
                `SELECT fragment_id, title, trigger_keys, priority, is_constant, is_enabled, source_chat, updated_at
                 FROM lore_fragments WHERE fragment_id = ?`,
                [fragmentId],
            );

            const row = rows[0];
            res.json({
                ok: true,
                fragment: {
                    fragment_id: row.fragment_id,
                    title: row.title,
                    trigger_keys: parseJsonArray(row.trigger_keys),
                    priority: Number(row.priority),
                    is_constant: Boolean(row.is_constant),
                    is_enabled: Boolean(row.is_enabled),
                    source_chat: row.source_chat,
                    updated_at: row.updated_at,
                },
            });
        } catch (err) {
            console.error('[nexcore] PATCH /fragments/:id error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.patch('/fragments/:id/toggle', async (req, res) => {
        const fragmentId = Number(req.params.id);
        if (!Number.isInteger(fragmentId) || fragmentId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid fragment id' });
        }

        const body = req.body || {};
        const updates = [];
        const params = [];

        if (body.is_active !== undefined) {
            updates.push('is_active = ?');
            params.push(body.is_active ? 1 : 0);
        }
        if (body.is_archived_arc !== undefined) {
            updates.push('is_archived_arc = ?');
            params.push(body.is_archived_arc ? 1 : 0);
        }

        if (updates.length === 0) {
            return res.status(400).json({ ok: false, error: 'is_active or is_archived_arc is required' });
        }

        params.push(fragmentId);
        try {
            const db = getPool();
            const [result] = await db.query(
                `UPDATE lore_fragments SET ${updates.join(', ')} WHERE fragment_id = ?`,
                params,
            );
            if (result.affectedRows === 0) {
                return res.status(404).json({ ok: false, error: 'Fragment not found' });
            }
            const [[row]] = await db.query(
                'SELECT fragment_id, is_active, is_archived_arc FROM lore_fragments WHERE fragment_id = ?',
                [fragmentId],
            );
            res.json({
                ok: true,
                fragment_id: row.fragment_id,
                is_active: row.is_active ? 1 : 0,
                is_archived_arc: row.is_archived_arc ? 1 : 0,
            });
        } catch (err) {
            console.error('[nexcore] PATCH /fragments/:id/toggle error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/fragments/archive-arc', async (req, res) => {
        const storyArc = String(req.body?.story_arc || '').trim();
        if (!storyArc || storyArc === 'all') {
            return res.status(400).json({ ok: false, error: 'story_arc is required' });
        }
        const isArchived = req.body?.is_archived_arc ? 1 : 0;
        try {
            const db = getPool();
            const [result] = await db.query(
                `UPDATE lore_fragments SET is_archived_arc = ? WHERE story_arc = ?`,
                [isArchived, storyArc],
            );
            res.json({ ok: true, story_arc: storyArc, is_archived_arc: Boolean(isArchived), updated: result.affectedRows });
        } catch (err) {
            console.error('[nexcore] POST /fragments/archive-arc error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/fragments/bulk', async (req, res) => {
        const rawIds = Array.isArray(req.body?.fragment_ids) ? req.body.fragment_ids : [];
        const fragmentIds = [...new Set(rawIds.map(Number).filter(n => Number.isInteger(n) && n > 0))];
        const action = String(req.body?.action || '').trim().toLowerCase();

        if (fragmentIds.length === 0) {
            return res.status(400).json({ ok: false, error: 'fragment_ids must be a non-empty array' });
        }
        if (!['archive', 'unarchive', 'enable', 'disable', 'delete'].includes(action)) {
            return res.status(400).json({ ok: false, error: 'Invalid bulk action' });
        }

        const placeholders = fragmentIds.map(() => '?').join(',');
        const db = getPool();
        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();
            let affected = 0;
            if (action === 'delete') {
                await conn.query(`DELETE FROM fragment_entity_map WHERE fragment_id IN (${placeholders})`, fragmentIds);
                const [delRes] = await conn.query(`DELETE FROM lore_fragments WHERE fragment_id IN (${placeholders})`, fragmentIds);
                affected = Number(delRes.affectedRows || 0);
            } else if (action === 'archive' || action === 'unarchive') {
                const flag = action === 'archive' ? 1 : 0;
                const [updRes] = await conn.query(
                    `UPDATE lore_fragments SET is_archived_arc = ? WHERE fragment_id IN (${placeholders})`,
                    [flag, ...fragmentIds],
                );
                affected = Number(updRes.affectedRows || 0);
            } else {
                const flag = action === 'enable' ? 1 : 0;
                const [updRes] = await conn.query(
                    `UPDATE lore_fragments SET is_active = ?, is_enabled = ? WHERE fragment_id IN (${placeholders})`,
                    [flag, flag, ...fragmentIds],
                );
                affected = Number(updRes.affectedRows || 0);
            }
            await conn.commit();
            res.json({ ok: true, action, affected });
        } catch (err) {
            await conn.rollback();
            console.error('[nexcore] POST /fragments/bulk error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });


    router.post('/fragments/bulk-delete', async (req, res) => {
        const rawIds = Array.isArray(req.body?.ids)
            ? req.body.ids
            : (Array.isArray(req.body?.fragment_ids) ? req.body.fragment_ids : []);
        const ids = [...new Set(rawIds.map(Number).filter(n => Number.isInteger(n) && n > 0))];
        if (ids.length === 0) {
            return res.status(400).json({ ok: false, error: 'Non-empty ids array is required.' });
        }
        const placeholders = ids.map(() => '?').join(',');
        const db = getPool();
        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();
            await conn.query(`DELETE FROM fragment_entity_map WHERE fragment_id IN (${placeholders})`, ids);
            const [delRes] = await conn.query(`DELETE FROM lore_fragments WHERE fragment_id IN (${placeholders})`, ids);
            await conn.commit();
            res.json({ ok: true, deletedCount: Number(delRes.affectedRows || 0) });
        } catch (err) {
            await conn.rollback();
            console.error('[nexcore] POST /fragments/bulk-delete error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });

    function extractDeterministicTriggerKeys(rawTitle, rawContent) {
        const STOPWORDS = new Set([
            'the','and','for','with','from','that','this','these','those','into','onto','upon','over','under',
            'about','after','before','between','through','during','without','within','against','among','around',
            'their','there','where','when','which','while','whose','what','will','would','could','should',
            'have','has','had','having','been','being','were','are','was','is','be','not','but','nor','yet',
            'all','any','both','each','few','more','most','other','some','such','than','too','very','can',
            'just','only','also','even','still','well','back','then','now','here','how','why','who','whom',
            'its','his','her','hers','him','she','they','them','you','your','yours','our','ours','we','us',
            'one','two','three','four','five','first','second','new','old','high','low','long','short',
            'system','entry','note','notes','section','overview','summary','general','protocol','protocols',
            'architecture','comprehensive','integrated','holistic','phase','directive','directives','present',
            'day','world','lore','test','dummy','untitled','reminder','prefill','internal','thoughts'
        ]);
        const stripMeta = (txt) => String(txt || '')
            .replace(/\[\/[^\]]+\]/g, ' ')
            .replace(/\[[^\]]+\]\([^)]*\)/g, ' ')
            .replace(/\[[^\]]{1,60}\]/g, ' ')
            .replace(/<\/?[a-zA-Z0-9_-]+>/g, ' ')
            .replace(/\b\d{4}-\d{2}-\d{2}(?:[T@\s]\d{2}[:h]\d{2}[^\s]*)?\b/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();

        const cleanTitle = stripMeta(rawTitle);
        const cleanBody = stripMeta(rawContent);
        const combined = `${cleanTitle} ${cleanBody}`.trim();

        const candidates = new Map(); // lower -> { key, score }
        const addCandidate = (rawKey, score) => {
            const cleaned = String(rawKey || '')
                .replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, '')
                .replace(/\s+/g, ' ')
                .trim();
            if (!cleaned || cleaned.length < 3 || cleaned.length > 48) return;
            const words = cleaned.split(' ').filter(Boolean);
            if (words.length === 0 || words.length > 4) return;
            if (words.every(w => STOPWORDS.has(w.toLowerCase()) || /^\d+$/.test(w))) return;
            const norm = cleaned.toLowerCase();
            const prev = candidates.get(norm);
            if (!prev || score > prev.score) {
                candidates.set(norm, { key: cleaned, score });
            }
        };

        // 1) Title segments
        if (cleanTitle) {
            for (const part of cleanTitle.split(/[:|—–-]+/)) {
                const p = part.trim();
                if (p && p.split(/\s+/).length <= 4) addCandidate(p, 12);
            }
        }

        // 2) Capitalized multi-word proper-noun phrases from title & body
        const capPhraseRe = /\b([A-Z][a-zA-Z0-9'’-]{1,}(?:\s+(?:of|the|and|de|la|du)?\s*[A-Z][a-zA-Z0-9'’-]{1,}){1,3})\b/g;
        let m;
        while ((m = capPhraseRe.exec(cleanTitle)) !== null) addCandidate(m[1], 11);
        while ((m = capPhraseRe.exec(cleanBody)) !== null) addCandidate(m[1], 9);

        // 3) All-caps acronyms / identifiers (excluding pure stopwords)
        const acroRe = /\b([A-Z]{2,}(?:_[A-Z0-9]+)*)\b/g;
        while ((m = acroRe.exec(combined)) !== null) addCandidate(m[1], 7);

        // 4) Single capitalized proper nouns & high-frequency non-stopword nouns
        const wordFreq = new Map();
        const wordRe = /\b([a-zA-Z][a-zA-Z0-9'’-]{2,})\b/g;
        while ((m = wordRe.exec(cleanBody)) !== null) {
            const w = m[1];
            const lw = w.toLowerCase();
            if (STOPWORDS.has(lw)) continue;
            const entry = wordFreq.get(lw) || { sample: w, count: 0, isCap: /^[A-Z]/.test(w) };
            entry.count += 1;
            if (/^[A-Z]/.test(w)) entry.isCap = true;
            wordFreq.set(lw, entry);
        }
        for (const [, info] of wordFreq.entries()) {
            const bonus = (info.isCap ? 3 : 0) + Math.min(info.count, 5);
            if (info.isCap || info.count >= 2) {
                addCandidate(info.sample, bonus);
            }
        }
        // Title single-word fallback
        if (cleanTitle) {
            while ((m = wordRe.exec(cleanTitle)) !== null) {
                if (!STOPWORDS.has(m[1].toLowerCase())) addCandidate(m[1], 6);
            }
        }

        const sorted = [...candidates.values()]
            .sort((a, b) => b.score - a.score || a.key.length - b.key.length);

        const picked = [];
        for (const item of sorted) {
            const lw = item.key.toLowerCase();
            // Avoid redundant single word if a multi-word phrase containing it is already picked with higher score
            const coveredByPhrase = picked.some(p => p.toLowerCase() !== lw && p.toLowerCase().includes(lw) && p.includes(' '));
            if (coveredByPhrase && picked.length >= 3) continue;
            if (!picked.some(p => p.toLowerCase() === lw)) {
                picked.push(item.key);
            }
            if (picked.length >= 6) break;
        }
        return picked;
    }

    router.post('/fragments/classify-domains', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint83Schema(db);
            const hiddenDomObj = await loadHygieneHidden(db);
            const hiddenDomKeys = new Set(hiddenDomObj.smart_items.map(x => String(x.key)));
            const rawRealm = req.body?.realm_id;
            const realmId = (rawRealm !== null && rawRealm !== '' && rawRealm !== undefined && /^\d+$/.test(String(rawRealm)))
                ? Number(rawRealm)
                : null;
            const dryRun = req.body?.dry_run === undefined ? true : Boolean(req.body?.dry_run);

            const conds = ["f.fragment_type = 'world_lore'", 'f.is_active = 1', 'f.is_archived_arc = 0'];
            const params = [];
            if (realmId !== null) {
                conds.push('f.realm_id = ?');
                params.push(realmId);
            }
            const [rows] = await db.query(
                `SELECT f.fragment_id, f.realm_id, f.title, f.content, f.trigger_keys, f.source_lorebook, f.source_chat, f.is_constant
                 FROM lore_fragments f
                 WHERE ${conds.join(' AND ')}
                 ORDER BY f.fragment_id ASC`,
                params,
            );
            const [entRows] = await db.query(
                `SELECT entity_id, display_name, entity_type FROM entities WHERE entity_type IN ('location', 'character')`,
            );
            const locationNames = new Set();
            const charNames = new Set();
            for (const e of entRows) {
                const nm = String(e.display_name || '').trim().toLowerCase();
                if (!nm || nm.length < 3) continue;
                if (e.entity_type === 'location') locationNames.add(nm);
                else if (e.entity_type === 'character') charNames.add(nm);
            }

            const [femRows] = await db.query(
                `SELECT fem.fragment_id, e.entity_type, e.display_name
                 FROM fragment_entity_map fem
                 JOIN entities e ON e.entity_id = fem.entity_id`,
            );
            const charLinkedFrags = new Set();
            for (const r of femRows) {
                if (r.entity_type === 'character') charLinkedFrags.add(Number(r.fragment_id));
            }

            const wardrobeRe = /\b(outfit:|bikini|gown|dress|knit|attire|lingerie|swimsuit|eveningwear|wardrobe|current attire)\b/i;
            const locationRe = /\b(suite|wing|lodge|estate|mansion|house|room|hall|gallery|pavilion|sanctuary|courtyard|dock|garden|bower|kitchen|library|chamber|floor)\b/i;
            const bioTitleRe = /\b(profile|dossier|biography|character|persona)\b/i;

            const buckets = { location: [], wardrobe: [], character_lore: [], world_lore: [] };
            for (const r of rows) {
                const fid = Number(r.fragment_id);
                const title = String(r.title || '').trim();
                const titleLc = title.toLowerCase();
                const content = String(r.content || '');
                const contentLc = content.toLowerCase();
                const src = `${r.source_lorebook || ''} ${r.source_chat || ''}`.toLowerCase();
                const keys = parseJsonArray(r.trigger_keys).map(k => String(k || '').trim().toLowerCase());

                const hasCharPrefix = charLinkedFrags.has(fid) || [...charNames].some(cn => titleLc.startsWith(cn) || titleLc.includes(`(${cn})`));
                const isWardrobe = src.includes('wardrobe')
                    || contentLc.includes('current attire')
                    || contentLc.includes('wardrobe')
                    || (wardrobeRe.test(`${title} ${content.slice(0, 400)}`) && (hasCharPrefix || titleLc.includes('outfit') || titleLc.includes('bikini')));

                if (hiddenDomKeys && hiddenDomKeys.has(`domain:${fid}`)) continue;
                if (isWardrobe) {
                    buckets.wardrobe.push({ fragment_id: fid, title: title || '(untitled)' });
                    continue;
                }

                const matchesLocEntity = locationNames.has(titleLc) || keys.some(k => locationNames.has(k));
                const isLocation = matchesLocEntity || (!r.is_constant && locationRe.test(title));
                if (isLocation) {
                    buckets.location.push({ fragment_id: fid, title: title || '(untitled)' });
                    continue;
                }

                const isCharLore = charLinkedFrags.has(fid) || bioTitleRe.test(title) || charNames.has(titleLc);
                if (isCharLore) {
                    buckets.character_lore.push({ fragment_id: fid, title: title || '(untitled)' });
                    continue;
                }

                buckets.world_lore.push({ fragment_id: fid, title: title || '(untitled)' });
            }

            if (dryRun) {
                return res.json({
                    ok: true,
                    dry_run: true,
                    total_scanned: rows.length,
                    hiddenSmartCount: hiddenDomObj.smart_items.length,
                    counts: {
                        location: buckets.location.length,
                        wardrobe: buckets.wardrobe.length,
                        character_lore: buckets.character_lore.length,
                        world_lore: buckets.world_lore.length,
                    },
                    samples: {
                        location: buckets.location.slice(0, 10),
                        wardrobe: buckets.wardrobe.slice(0, 10),
                        character_lore: buckets.character_lore.slice(0, 10),
                    },
                });
            }

            const updated = { location: 0, wardrobe: 0, character_lore: 0, total: 0 };
            for (const targetType of ['location', 'wardrobe', 'character_lore']) {
                const ids = buckets[targetType].map(x => x.fragment_id);
                if (ids.length === 0) continue;
                const CHUNK = 500;
                for (let i = 0; i < ids.length; i += CHUNK) {
                    const slice = ids.slice(i, i + CHUNK);
                    const [updRes] = await db.query(
                        `UPDATE lore_fragments SET fragment_type = ? WHERE fragment_id IN (${slice.map(() => '?').join(',')})`,
                        [targetType, ...slice],
                    );
                    updated[targetType] += Number(updRes?.affectedRows || 0);
                }
                updated.total += updated[targetType];
            }

            res.json({ ok: true, dry_run: false, total_scanned: rows.length, updated });
        } catch (err) {
            console.error('[nexcore] POST /fragments/classify-domains error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/fragments/hygiene-auto-clean', async (req, res) => {
        try {
            const db = getPool();
            const rawRealm = req.body?.realm_id;
            const realmId = (rawRealm !== null && rawRealm !== '' && rawRealm !== undefined && /^\d+$/.test(String(rawRealm)))
                ? Number(rawRealm)
                : null;
            const rawThresh = Number(req.body?.similarity_threshold ?? 0.80);
            const threshold = Math.min(0.99, Math.max(0.50, Number.isFinite(rawThresh) ? rawThresh : 0.80));
            const dryRun = Boolean(req.body?.dry_run);
            const actions = Array.isArray(req.body?.actions) && req.body.actions.length > 0
                ? req.body.actions.map(a => String(a).toLowerCase())
                : ['dedupe', 'reclassify'];
            const doDedupe = actions.includes('dedupe');
            const doReclassify = actions.includes('reclassify');

            const conds = ['is_active = 1', 'is_archived_arc = 0'];
            const params = [];
            if (realmId !== null) {
                conds.push('realm_id = ?');
                params.push(realmId);
            }
            const [rows] = await db.query(
                `SELECT fragment_id, realm_id, title, content, fragment_type, story_arc, source_chat, trigger_keys, is_constant
                 FROM lore_fragments
                 WHERE ${conds.join(' AND ')}
                 ORDER BY fragment_id ASC`,
                params,
            );

            const tokenizeNorm = (title, content) => {
                const clean = `${title || ''} ${content || ''}`
                    .replace(/\[\/[^\]]+\]/g, ' ')
                    .replace(/\b\d{4}-\d{2}-\d{2}[^\s]*/g, ' ')
                    .toLowerCase()
                    .replace(/[^a-z0-9\s]/g, ' ');
                const words = clean.split(/\s+/).filter(w => w.length >= 2);
                return new Set(words);
            };
            const jaccardSim = (setA, setB) => {
                if (setA.size === 0 || setB.size === 0) return 0;
                const minSz = Math.min(setA.size, setB.size);
                const maxSz = Math.max(setA.size, setB.size);
                if (minSz / maxSz < threshold * 0.75) return 0;
                let inter = 0;
                const [small, big] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
                for (const w of small) {
                    if (big.has(w)) inter++;
                }
                const union = setA.size + setB.size - inter;
                return union > 0 ? inter / union : 0;
            };

            const duplicates = [];
            const duplicateIdsToArchive = new Set();

            if (doDedupe) {
                const byRealm = new Map();
                for (const r of rows) {
                    const rk = r.realm_id === null ? 'null' : String(r.realm_id);
                    if (!byRealm.has(rk)) byRealm.set(rk, []);
                    const keys = parseJsonArray(r.trigger_keys);
                    const rawText = `${r.title || ''} ${r.content || ''}`;
                    const doubledWordCount = (rawText.match(/\b([a-z]{2,})\s+\1\b/gi) || []).length;
                    const typoPenalty = doubledWordCount * 250;
                    const score = String(r.content || '').length + (keys.length * 40) + (r.title ? 50 : 0) + (r.story_arc ? 30 : 0) + (r.is_constant ? 20 : 0) - typoPenalty;
                    byRealm.get(rk).push({
                        row: r,
                        tokens: tokenizeNorm(r.title, r.content),
                        score,
                    });
                }

                const nonMemDomains = new Set(['location', 'character_lore', 'wardrobe', 'world_lore']);
                const visited = new Set();
                for (const items of byRealm.values()) {
                    for (let i = 0; i < items.length; i++) {
                        const a = items[i];
                        const idA = Number(a.row.fragment_id);
                        if (visited.has(idA) || a.tokens.size < 4) continue;
                        const titleA = String(a.row.title || '').trim().toLowerCase();
                        const isContactA = titleA.startsWith('contact profile -');
                        const cluster = [a];
                        for (let j = i + 1; j < items.length; j++) {
                            const b = items[j];
                            const idB = Number(b.row.fragment_id);
                            if (visited.has(idB) || b.tokens.size < 4) continue;
                            const titleB = String(b.row.title || '').trim().toLowerCase();
                            const isContactB = titleB.startsWith('contact profile -');
                            if (isContactA || isContactB) {
                                if (!(isContactA && isContactB && titleA === titleB)) continue;
                            }
                            const sim = jaccardSim(a.tokens, b.tokens);
                            const exactSameTitleDomain = titleA && titleA === titleB
                                && nonMemDomains.has(a.row.fragment_type)
                                && a.row.fragment_type === b.row.fragment_type;
                            const effThreshold = (isContactA && isContactB) ? 0.98 : (exactSameTitleDomain ? Math.min(threshold, 0.78) : threshold);
                            if (sim >= effThreshold) {
                                cluster.push({ ...b, sim });
                                visited.add(idB);
                            }
                        }
                        if (cluster.length > 1) {
                            visited.add(idA);
                            cluster.sort((x, y) => y.score - x.score || Number(x.row.fragment_id) - Number(y.row.fragment_id));
                            const winner = cluster[0];
                            const losers = cluster.slice(1);
                            for (const l of losers) duplicateIdsToArchive.add(Number(l.row.fragment_id));
                            duplicates.push({
                                winner: { fragment_id: Number(winner.row.fragment_id), title: winner.row.title || '(untitled)' },
                                archive: losers.map(l => ({
                                    fragment_id: Number(l.row.fragment_id),
                                    title: l.row.title || '(untitled)',
                                    similarity: Number((l.sim || threshold).toFixed(2)),
                                })),
                            });
                        }
                    }
                }
            }

            const reclassifications = [];
            const reclassifyIds = [];
            if (doReclassify) {
                const worldAnchorRe = /\b(system directives|governance|security|protocol|architecture|caste|oaths|rules|domain|suite|lodge|estate|commons|fortress|sanctuary)\b/i;
                const memorySceneRe = /\b(day one|scene recap|session recap|chapter \d+|walked|whispered|gazed|smiled|replied|stepped|leaned|kissed|trembled)\b/i;
                for (const r of rows) {
                    const fid = Number(r.fragment_id);
                    if (duplicateIdsToArchive.has(fid)) continue;
                    if (r.fragment_type !== 'world_lore' || r.is_constant) continue;
                    const title = String(r.title || '');
                    const content = String(r.content || '');
                    const arc = String(r.story_arc || '');
                    const srcChat = String(r.source_chat || '');
                    if (worldAnchorRe.test(title) && !arc.toLowerCase().includes('memory')) continue;
                    const quoteCount = (content.match(/["“”]/g) || []).length;
                    const isMem = arc === 'character_memory'
                        || srcChat.includes('@')
                        || srcChat.includes('scene_recap')
                        || (memorySceneRe.test(`${title} ${content}`) && quoteCount >= 2);
                    if (isMem) {
                        reclassifyIds.push(fid);
                        reclassifications.push({
                            fragment_id: fid,
                            title: title || '(untitled)',
                            from_type: 'world_lore',
                            to_type: 'episodic_memory',
                        });
                    }
                }
            }

            const hiddenAcObj = await loadHygieneHidden(db);
            const hiddenAcKeys = new Set(hiddenAcObj.smart_items.map(x => String(x.key)));
            const filteredDuplicates = duplicates.filter(cl => !hiddenAcKeys.has(`cluster:${cl.winner.fragment_id}`));
            const filteredReclass = reclassifications.filter(rc => !hiddenAcKeys.has(`reclass:${rc.fragment_id}`));
            duplicateIdsToArchive.clear();
            for (const cl of filteredDuplicates) {
                for (const a of (cl.archive || [])) duplicateIdsToArchive.add(a.fragment_id);
            }
            reclassifyIds.length = 0;
            for (const rc of filteredReclass) reclassifyIds.push(rc.fragment_id);

            if (dryRun) {
                return res.json({
                    ok: true,
                    dry_run: true,
                    similarity_threshold: threshold,
                    hiddenSmartCount: hiddenAcObj.smart_items.length,
                    summary: {
                        scanned: rows.length,
                        duplicate_clusters: filteredDuplicates.length,
                        duplicates_to_archive: duplicateIdsToArchive.size,
                        reclassified_count: reclassifyIds.length,
                    },
                    duplicates: filteredDuplicates,
                    reclassifications: filteredReclass,
                });
            }

            const archArr = [...duplicateIdsToArchive];
            let archivedCount = 0;
            if (archArr.length > 0) {
                const [archRes] = await db.query(
                    `UPDATE lore_fragments SET is_archived_arc = 1 WHERE fragment_id IN (${archArr.map(() => '?').join(',')})`,
                    archArr,
                );
                archivedCount = Number(archRes?.affectedRows || 0);
            }

            let reclassifiedCount = 0;
            if (reclassifyIds.length > 0) {
                const [recRes] = await db.query(
                    `UPDATE lore_fragments SET fragment_type = 'episodic_memory' WHERE fragment_id IN (${reclassifyIds.map(() => '?').join(',')})`,
                    reclassifyIds,
                );
                reclassifiedCount = Number(recRes?.affectedRows || 0);
            }

            res.json({
                ok: true,
                dry_run: false,
                similarity_threshold: threshold,
                archived_duplicates: archivedCount,
                reclassified: reclassifiedCount,
                duplicates,
                reclassifications,
            });
        } catch (err) {
            console.error('[nexcore] POST /fragments/hygiene-auto-clean error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/fragments/generate-keys', async (req, res) => {
        const rawIds = Array.isArray(req.body?.ids)
            ? req.body.ids
            : (Array.isArray(req.body?.fragment_ids) ? req.body.fragment_ids : []);
        const ids = [...new Set(rawIds.map(Number).filter(n => Number.isInteger(n) && n > 0))];
        const onlyUntriggered = Boolean(req.body?.only_untriggered);
        const dryRun = Boolean(req.body?.dry_run);

        if (ids.length === 0 && !onlyUntriggered) {
            return res.status(400).json({ ok: false, error: 'Provide non-empty ids array or only_untriggered: true.' });
        }

        const db = getPool();
        try {
            const conditions = [];
            const params = [];
            if (ids.length > 0) {
                conditions.push(`f.fragment_id IN (${ids.map(() => '?').join(',')})`);
                params.push(...ids);
            }
            if (onlyUntriggered) {
                conditions.push(`f.is_constant = 0 AND (f.trigger_keys IS NULL OR TRIM(CAST(f.trigger_keys AS CHAR)) = '' OR JSON_LENGTH(f.trigger_keys) = 0)`);
            }
            const [rows] = await db.query(
                `SELECT f.fragment_id, f.title, f.content FROM lore_fragments f WHERE ${conditions.join(' AND ')} ORDER BY f.fragment_id ASC`,
                params,
            );

            if (dryRun) {
                const previews = rows.map(r => ({
                    fragment_id: Number(r.fragment_id),
                    title: r.title || '',
                    generated_keys: extractDeterministicTriggerKeys(r.title, r.content),
                }));
                return res.json({ ok: true, dry_run: true, count: previews.length, previews });
            }

            let updated = 0;
            const items = [];
            for (const r of rows) {
                const keys = extractDeterministicTriggerKeys(r.title, r.content);
                if (keys.length === 0) continue;
                const [updRes] = await db.query(
                    `UPDATE lore_fragments SET trigger_keys = ? WHERE fragment_id = ?`,
                    [JSON.stringify(keys), Number(r.fragment_id)],
                );
                if (Number(updRes?.affectedRows || 0) > 0) {
                    updated += 1;
                    items.push({
                        fragment_id: Number(r.fragment_id),
                        title: r.title || '',
                        trigger_keys: keys,
                    });
                }
            }
            res.json({ ok: true, updated, items });
        } catch (err) {
            console.error('[nexcore] POST /fragments/generate-keys error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/fragments/:id/generate-keys', async (req, res) => {
        const fragmentId = Number(req.params.id);
        if (!Number.isInteger(fragmentId) || fragmentId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid fragment id' });
        }
        const dryRun = Boolean(req.body?.dry_run);
        const db = getPool();
        try {
            const [[row]] = await db.query(
                `SELECT fragment_id, title, content FROM lore_fragments WHERE fragment_id = ? LIMIT 1`,
                [fragmentId],
            );
            if (!row && !req.body?.title && !req.body?.content) {
                return res.status(404).json({ ok: false, error: `Fragment #${fragmentId} not found.` });
            }
            const title = req.body?.title !== undefined ? String(req.body.title) : (row?.title || '');
            const content = req.body?.content !== undefined ? String(req.body.content) : (row?.content || '');
            const keys = extractDeterministicTriggerKeys(title, content);
            if (dryRun) {
                return res.json({ ok: true, dry_run: true, previews: [{ fragment_id: fragmentId, title, generated_keys: keys }] });
            }
            if (keys.length > 0 && row) {
                await db.query(
                    `UPDATE lore_fragments SET trigger_keys = ? WHERE fragment_id = ?`,
                    [JSON.stringify(keys), fragmentId],
                );
            }
            res.json({ ok: true, updated: keys.length > 0 && row ? 1 : 0, item: { fragment_id: fragmentId, title, trigger_keys: keys } });
        } catch (err) {
            console.error('[nexcore] POST /fragments/:id/generate-keys error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/fragments/bulk-move-realm', async (req, res) => {
        const rawIds = Array.isArray(req.body?.ids)
            ? req.body.ids
            : (Array.isArray(req.body?.fragment_ids) ? req.body.fragment_ids : []);
        const ids = [...new Set(rawIds.map(Number).filter(n => Number.isInteger(n) && n > 0))];
        if (ids.length === 0) {
            return res.status(400).json({ ok: false, error: 'Non-empty ids array is required.' });
        }
        const rawRealm = req.body?.realm_id;
        const realmId = (rawRealm === null || rawRealm === '' || rawRealm === undefined)
            ? null
            : Number(rawRealm);
        if (realmId !== null && (!Number.isInteger(realmId) || realmId <= 0)) {
            return res.status(400).json({ ok: false, error: 'Invalid realm_id.' });
        }
        const placeholders = ids.map(() => '?').join(',');
        const db = getPool();
        try {
            if (realmId !== null) {
                const [[realmRow]] = await db.query(`SELECT realm_id FROM realms WHERE realm_id = ? LIMIT 1`, [realmId]);
                if (!realmRow) {
                    return res.status(404).json({ ok: false, error: `Realm ${realmId} not found.` });
                }
            }
            const [updRes] = await db.query(
                `UPDATE lore_fragments SET realm_id = ? WHERE fragment_id IN (${placeholders})`,
                [realmId, ...ids],
            );
            const moved = Number(updRes.affectedRows || 0);
            if (moved === 0) {
                return res.status(404).json({ ok: false, moved: 0, movedCount: 0, error: 'No matching Knowledge Base entries found to move.' });
            }
            res.json({ ok: true, moved, movedCount: moved, realm_id: realmId });
        } catch (err) {
            console.error('[nexcore] POST /fragments/bulk-move-realm error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/fragments/merge', async (req, res) => {
        const winnerId = Number(req.body?.winner_id);
        const rawSources = Array.isArray(req.body?.source_ids) ? req.body.source_ids : [];
        const sourceIds = [...new Set(rawSources.map(Number).filter(n => Number.isInteger(n) && n > 0 && n !== winnerId))];
        const disposition = req.body?.disposition === 'delete' ? 'delete' : 'archive';

        if (!Number.isInteger(winnerId) || winnerId <= 0 || sourceIds.length === 0) {
            return res.status(400).json({ ok: false, error: 'Valid winner_id and non-empty source_ids are required' });
        }

        const allIds = [winnerId, ...sourceIds];
        const allPlaceholders = allIds.map(() => '?').join(',');
        const srcPlaceholders = sourceIds.map(() => '?').join(',');

        const db = getPool();
        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();

            const [rows] = await conn.query(
                `SELECT fragment_id, title, content, trigger_keys FROM lore_fragments WHERE fragment_id IN (${allPlaceholders})`,
                allIds,
            );
            const winnerRow = rows.find(r => Number(r.fragment_id) === winnerId);
            if (!winnerRow) {
                await conn.rollback();
                return res.status(404).json({ ok: false, error: 'Winner fragment not found' });
            }

            const keySet = new Set();
            for (const r of rows) {
                for (const k of parseJsonArray(r.trigger_keys)) {
                    if (k) keySet.add(k);
                }
            }
            if (req.body?.merged_trigger_keys !== undefined) {
                const extraKeys = Array.isArray(req.body.merged_trigger_keys)
                    ? req.body.merged_trigger_keys
                    : String(req.body.merged_trigger_keys).split(',');
                for (const k of extraKeys) {
                    const clean = String(k || '').trim();
                    if (clean) keySet.add(clean);
                }
            }

            const mergedTitle = req.body?.merged_title !== undefined && String(req.body.merged_title).trim()
                ? String(req.body.merged_title).trim().slice(0, 255)
                : winnerRow.title;
            const mergedContent = req.body?.merged_content !== undefined && String(req.body.merged_content).trim()
                ? sanitizeLoreContent(String(req.body.merged_content).trim())
                : winnerRow.content;
            const contentHash = normalizeContentHash(mergedContent);

            await conn.query(
                `UPDATE lore_fragments
                 SET title = ?, content = ?, content_hash = ?, trigger_keys = ?
                 WHERE fragment_id = ?`,
                [mergedTitle, mergedContent, contentHash, JSON.stringify([...keySet]), winnerId],
            );

            await conn.query(
                `INSERT IGNORE INTO fragment_entity_map (fragment_id, entity_id, relation_role)
                 SELECT ?, entity_id, relation_role
                 FROM fragment_entity_map
                 WHERE fragment_id IN (${srcPlaceholders})`,
                [winnerId, ...sourceIds],
            );

            if (disposition === 'delete') {
                await conn.query(`DELETE FROM fragment_entity_map WHERE fragment_id IN (${srcPlaceholders})`, sourceIds);
                await conn.query(`DELETE FROM lore_fragments WHERE fragment_id IN (${srcPlaceholders})`, sourceIds);
            } else {
                await conn.query(`UPDATE lore_fragments SET is_archived_arc = 1 WHERE fragment_id IN (${srcPlaceholders})`, sourceIds);
            }

            await conn.commit();
            res.json({ ok: true, winner_id: winnerId, removed_or_archived: sourceIds.length, disposition });
        } catch (err) {
            await conn.rollback();
            console.error('[nexcore] POST /fragments/merge error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });


    router.post('/fragments/polish', async (req, res) => {
        try {
            const db = getPool();
            const b = req.body || {};
            const content = String(b.content || '').trim();
            if (!content) {
                return res.status(400).json({ ok: false, error: 'Content is required to polish.' });
            }
            const title = String(b.title || '').trim();
            const entryType = String(b.entryType || b.fragment_type || 'world_lore').trim();
            const realmName = String(b.realmName || '').trim();
            const cfg = await getNexcoreConfig(db);
            const worldLabel = realmName || cfg.defaultWorldName || 'the active world';
            const genreNote = String(cfg.worldGenreNote || '').trim();

            const systemPrompt = [
                `You are a worldbuilding & lore editor for ${worldLabel}.`,
                genreNote ? `Tone & Genre Guidance: ${genreNote}` : '',
                'Expand and polish the provided rough worldbuilding notes into crisp, atmospheric, lore-ready prose suitable for an RPG Knowledge Base.',
                'Preserve every canonical fact, name, and detail provided. Output ONLY the polished prose without markdown code fences or meta-commentary.',
            ].filter(Boolean).join(' ');

            const userPrompt = [
                title ? `Title: ${title}` : '',
                `Entry Type: ${entryType}`,
                `Realm: ${worldLabel}`,
                `Rough Notes:\n${content}`,
            ].filter(Boolean).join('\n');

            const llmRes = await callWorkerLLM(db, 'boutique_polish', userPrompt, {
                systemPrompt,
                temperature: 0.55,
                maxOutputTokens: 1200,
                req,
            });
            if (llmRes?.fallbackToClient) {
                return res.json({ ok: true, fallbackToClient: true, systemPrompt, userPrompt });
            }
            if (!llmRes?.ok) {
                return res.status(502).json({ ok: false, error: llmRes?.error || 'LLM polish failed' });
            }
            res.json({
                ok: true,
                polishedText: String(llmRes.text || '').trim(),
                model: llmRes.model,
                provider: llmRes.provider,
            });
        } catch (err) {
            console.error('[nexcore] POST /fragments/polish error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    const extractDeterministicKeywords = (title = '', content = '') => {
        const STOP = new Set([
            'the','and','for','that','with','this','from','into','onto','upon','about','there','their','they','them',
            'have','has','had','were','was','are','will','would','could','should','been','being','which','where','when',
            'what','while','after','before','under','over','above','below','between','through','during','without','within',
            'only','also','very','more','most','some','such','each','other','than','then','just','like','still','even',
            'back','down','here','much','many','well','both','made','make','does','did','said','says','entry','world',
        ]);
        const text = `${title} ${content}`;
        const out = [];
        const seen = new Set();
        const addKw = (k) => {
            const clean = String(k || '').trim().replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
            const lc = clean.toLowerCase();
            if (!clean || clean.length < 3 || STOP.has(lc) || seen.has(lc)) return;
            seen.add(lc);
            out.push(clean);
        };
        // 1. Multi-word capitalized phrases (proper nouns)
        for (const m of text.matchAll(/\b([A-Z][a-zA-Z0-9'’-]+(?:\s+[A-Z][a-zA-Z0-9'’-]+){1,2})\b/g)) {
            addKw(m[1]);
        }
        // 2. Single capitalized words
        for (const m of text.matchAll(/\b([A-Z][a-zA-Z0-9'’-]{2,})\b/g)) {
            addKw(m[1]);
        }
        // 3. Frequent significant lowercase terms
        const freq = new Map();
        for (const m of text.toLowerCase().matchAll(/\b([a-z]{4,})\b/g)) {
            const w = m[1];
            if (STOP.has(w)) continue;
            freq.set(w, (freq.get(w) || 0) + 1);
        }
        for (const [w] of [...freq.entries()].sort((a, b) => b[1] - a[1])) {
            if (out.length >= 10) break;
            addKw(w);
        }
        return out.slice(0, 10);
    };

    router.post('/fragments/generate-keywords', async (req, res) => {
        try {
            const db = getPool();
            const title = String(req.body?.title || '').trim();
            const content = String(req.body?.content || '').trim();
            if (!title && !content) {
                return res.status(400).json({ ok: false, error: 'Title or content is required.' });
            }
            let keywords = [];
            let source = 'deterministic';
            try {
                const prompt = [
                    'Extract 6 to 10 high-signal trigger keywords or short proper-noun phrases for an RPG Knowledge Base entry.',
                    'Return ONLY a comma-separated list on a single line (no numbering, no explanations).',
                    title ? `Title: ${title}` : '',
                    content ? `Content: ${content.slice(0, 2000)}` : '',
                ].filter(Boolean).join('\n');
                const llmRes = await callWorkerLLM(db, 'attire_delta', prompt, {
                    systemPrompt: 'You extract concise, high-signal RPG trigger keywords. Output only a comma-separated list.',
                    temperature: 0.2,
                    maxOutputTokens: 120,
                    req,
                });
                if (llmRes?.ok && llmRes.text) {
                    const parsed = String(llmRes.text)
                        .replace(/[`\n\r]/g, ',')
                        .split(',')
                        .map(s => s.trim().replace(/^[-*\d.)\s]+/, ''))
                        .filter(Boolean);
                    if (parsed.length > 0) {
                        keywords = [...new Set(parsed)].slice(0, 10);
                        source = 'llm';
                    }
                }
            } catch { /* fallback to deterministic */ }
            if (keywords.length === 0) {
                keywords = extractDeterministicKeywords(title, content);
            }
            res.json({ ok: true, keywords, source });
        } catch (err) {
            console.error('[nexcore] POST /fragments/generate-keywords error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/fragments/:id', async (req, res) => {
        const fragmentId = Number(req.params.id);
        if (!Number.isInteger(fragmentId) || fragmentId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid fragment id' });
        }
        try {
            const db = getPool();
            const [[row]] = await db.query(
                `SELECT fragment_id, title, content, realm_id, parent_id, pos_x, pos_y, pos_z,
                        map_scale, unit_meters, show_on_map, fragment_type, story_arc, source_lorebook,
                        trigger_keys, visibility, priority, is_active, is_enabled, is_constant,
                        is_keyword_only, is_archived_arc, source_chat, created_at, updated_at
                 FROM lore_fragments
                 WHERE fragment_id = ?`,
                [fragmentId],
            );
            if (!row) {
                return res.status(404).json({ ok: false, error: 'Fragment not found' });
            }

            const [entities] = await db.query(
                `SELECT e.entity_id, e.display_name, e.entity_type, fem.relation_role
                 FROM fragment_entity_map fem
                 JOIN entities e ON e.entity_id = fem.entity_id
                 WHERE fem.fragment_id = ?
                 ORDER BY e.entity_type ASC, e.display_name ASC`,
                [fragmentId],
            );

            let allEntities;
            if (String(req.query.include_entities || '') === '1') {
                const [entRows] = await db.query(
                    `SELECT e.entity_id, e.display_name, e.entity_type, e.home_realm_id,
                            GROUP_CONCAT(DISTINCT er.realm_id) AS realm_ids
                     FROM entities e
                     LEFT JOIN entity_realms er ON er.entity_id = e.entity_id
                     WHERE e.entity_type IN ('character', 'location')
                     GROUP BY e.entity_id
                     ORDER BY e.entity_type ASC, e.display_name ASC`,
                );
                allEntities = entRows;
            }

            res.json({
                ok: true,
                fragment: {
                    fragment_id: row.fragment_id,
                    title: row.title || '',
                    content: row.content || '',
                    realm_id: row.realm_id === null ? null : Number(row.realm_id),
                    parent_id: row.parent_id === null || row.parent_id === undefined ? null : Number(row.parent_id),
                    pos_x: Number(row.pos_x || 0),
                    pos_y: Number(row.pos_y || 0),
                    pos_z: Number(row.pos_z || 0),
                    map_scale: row.map_scale || 'region',
                    unit_meters: Number(row.unit_meters || 1.0),
                    show_on_map: row.show_on_map === undefined ? true : Boolean(row.show_on_map),
                    fragment_type: row.fragment_type || 'world_lore',
                    story_arc: row.story_arc || '',
                    source_lorebook: row.source_lorebook || '',
                    trigger_keys: parseJsonArray(row.trigger_keys),
                    visibility: row.visibility || 'participants_only',
                    priority: Number(row.priority || 100),
                    is_active: row.is_active === undefined ? true : Boolean(row.is_active),
                    is_enabled: Boolean(row.is_enabled),
                    is_constant: Boolean(row.is_constant),
                    is_keyword_only: Boolean(row.is_keyword_only),
                    is_archived_arc: Boolean(row.is_archived_arc),
                    source_chat: row.source_chat || '',
                    created_at: row.created_at,
                    updated_at: row.updated_at,
                    entities,
                },
                ...(allEntities ? { all_entities: allEntities } : {}),
            });
        } catch (err) {
            console.error('[nexcore] GET /fragments/:id error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/fragments', async (req, res) => {
        const body = req.body || {};
        const content = sanitizeLoreContent(String(body.content || '').trim());
        if (!content) {
            return res.status(400).json({ ok: false, error: 'content is required' });
        }

        const db = getPool();
        const title = body.title ? String(body.title).trim().slice(0, 255) : null;
        const storyArc = body.story_arc ? String(body.story_arc).trim().slice(0, 64) : null;
        const rawKeys = Array.isArray(body.trigger_keys) ? body.trigger_keys : String(body.trigger_keys || '').split(',');
        const cleanKeys = [...new Set(rawKeys.map(k => String(k || '').trim()).filter(Boolean))];
        const resolvedEstate = await resolveCanonicalEstate(db, {
            req,
            realm_id: body.realm_id,
            realm: body.realm,
            realm_name: body.realm_name,
            estate: body.estate,
            story_arc: storyArc,
            source_chat: body.source_chat,
            title,
            trigger_keys: cleanKeys,
            content,
        });
        const realmId = resolvedEstate?.realm_id ? Number(resolvedEstate.realm_id) : null;
        const fragmentType = ['world_lore', 'location', 'character_lore', 'wardrobe', 'episodic_memory', 'anchor', 'kb', 'toolkit', 'character_growth'].includes(body.fragment_type)
            ? body.fragment_type
            : 'world_lore';
        const visMap = { global: 'public', realm_only: 'staff_only' };
        const rawVis = visMap[body.visibility] || body.visibility;
        const visibility = ['public', 'public_lodge', 'staff_only', 'participants_only'].includes(rawVis) ? rawVis : 'participants_only';
        const priority = Number.isFinite(Number(body.priority)) ? Math.trunc(Number(body.priority)) : 100;
        const isActive = body.is_active === undefined ? 1 : (body.is_active ? 1 : 0);
        const isConstant = body.is_constant ? 1 : 0;
        const isKeywordOnly = body.is_keyword_only ? 1 : 0;
        const isArchivedArc = body.is_archived_arc ? 1 : 0;
        const contentHash = normalizeContentHash(content);
        const spatial = parseSpatialFields(body);
        const entityIds = Array.isArray(body.entity_ids)
            ? [...new Set(body.entity_ids.map(Number).filter(n => Number.isInteger(n) && n > 0))]
            : [];

        const conn = await db.getConnection();
        try {
            const hierErr = await validateParentHierarchy(conn, null, spatial.parentId);
            if (hierErr) {
                conn.release();
                return res.status(400).json({ ok: false, error: hierErr });
            }
            await conn.beginTransaction();
            const [result] = await conn.query(
                `INSERT INTO lore_fragments
                    (realm_id, parent_id, pos_x, pos_y, pos_z, map_scale, unit_meters, show_on_map,
                     fragment_type, story_arc, title, content, content_hash, trigger_keys,
                     visibility, priority, is_active, is_enabled, is_constant, is_keyword_only, is_archived_arc, source_chat)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual_editor')`,
                [
                    realmId, spatial.parentId, spatial.posX, spatial.posY, spatial.posZ,
                    spatial.mapScale, spatial.unitMeters, spatial.showOnMap,
                    fragmentType, storyArc, title, content, contentHash,
                    JSON.stringify(cleanKeys), visibility, priority,
                    isActive, isActive, isConstant, isKeywordOnly, isArchivedArc,
                ],
            );
            const fragmentId = result.insertId;
            if (Array.isArray(body.entity_ids)) {
                await conn.query('DELETE FROM fragment_entity_map WHERE fragment_id = ?', [fragmentId]);
                for (const eid of entityIds) {
                    await conn.query(
                        `INSERT IGNORE INTO fragment_entity_map (fragment_id, entity_id, relation_role) VALUES (?, ?, 'mentioned')`,
                        [fragmentId, eid],
                    );
                }
            }
            await conn.commit();
            res.json({ ok: true, fragment_id: fragmentId });
        } catch (err) {
            await conn.rollback();
            console.error('[nexcore] POST /fragments error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });


    router.put('/fragments/:id', async (req, res) => {
        const fragmentId = Number(req.params.id);
        if (!Number.isInteger(fragmentId) || fragmentId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid fragment id' });
        }

        const body = req.body || {};
        const content = sanitizeLoreContent(String(body.content || '').trim());
        if (!content) {
            return res.status(400).json({ ok: false, error: 'content is required' });
        }

        const title = body.title ? String(body.title).trim().slice(0, 255) : null;
        const realmId = body.realm_id === null || body.realm_id === '' || body.realm_id === undefined
            ? null
            : (Number.isInteger(Number(body.realm_id)) && Number(body.realm_id) > 0 ? Number(body.realm_id) : null);
        const fragmentType = ['world_lore', 'location', 'character_lore', 'wardrobe', 'episodic_memory', 'anchor', 'kb', 'toolkit', 'character_growth'].includes(body.fragment_type)
            ? body.fragment_type
            : 'world_lore';
        const storyArc = body.story_arc ? String(body.story_arc).trim().slice(0, 64) : null;
        const rawKeys = Array.isArray(body.trigger_keys) ? body.trigger_keys : String(body.trigger_keys || '').split(',');
        const cleanKeys = [...new Set(rawKeys.map(k => String(k || '').trim()).filter(Boolean))];
        const visMap = { global: 'public', realm_only: 'staff_only' };
        const rawVis = visMap[body.visibility] || body.visibility;
        const visibility = ['public', 'public_lodge', 'staff_only', 'participants_only'].includes(rawVis) ? rawVis : 'participants_only';
        const priority = Number.isFinite(Number(body.priority)) ? Math.trunc(Number(body.priority)) : 100;
        const isActive = body.is_active === undefined ? 1 : (body.is_active ? 1 : 0);
        const isConstant = body.is_constant ? 1 : 0;
        const isKeywordOnly = body.is_keyword_only ? 1 : 0;
        const isArchivedArc = body.is_archived_arc ? 1 : 0;
        const contentHash = normalizeContentHash(content);
        const entityIds = Array.isArray(body.entity_ids)
            ? [...new Set(body.entity_ids.map(Number).filter(n => Number.isInteger(n) && n > 0))]
            : null;

        const spatial = parseSpatialFields(body);
        const db = getPool();
        const conn = await db.getConnection();
        try {
            const hierErr = await validateParentHierarchy(conn, fragmentId, spatial.parentId);
            if (hierErr) {
                conn.release();
                return res.status(400).json({ ok: false, error: hierErr });
            }
            await conn.beginTransaction();
            const [result] = await conn.query(
                `UPDATE lore_fragments
                 SET title = ?,
                     content = ?,
                     content_hash = ?,
                     realm_id = ?,
                     parent_id = ?,
                     pos_x = ?,
                     pos_y = ?,
                     pos_z = ?,
                     map_scale = ?,
                     unit_meters = ?,
                     show_on_map = ?,
                     fragment_type = ?,
                     story_arc = ?,
                     trigger_keys = ?,
                     visibility = ?,
                     priority = ?,
                     is_active = ?,
                     is_enabled = ?,
                     is_constant = ?,
                     is_keyword_only = ?,
                     is_archived_arc = ?
                 WHERE fragment_id = ?`,
                [
                    title, content, contentHash, realmId,
                    spatial.parentId, spatial.posX, spatial.posY, spatial.posZ,
                    spatial.mapScale, spatial.unitMeters, spatial.showOnMap,
                    fragmentType, storyArc,
                    JSON.stringify(cleanKeys), visibility, priority,
                    isActive, isActive, isConstant, isKeywordOnly, isArchivedArc,
                    fragmentId,
                ],
            );
            if (result.affectedRows === 0) {
                await conn.rollback();
                return res.status(404).json({ ok: false, error: 'Fragment not found' });
            }

            if (entityIds !== null) {
                await conn.query('DELETE FROM fragment_entity_map WHERE fragment_id = ?', [fragmentId]);
                for (const eid of entityIds) {
                    await conn.query(
                        `INSERT IGNORE INTO fragment_entity_map (fragment_id, entity_id, relation_role) VALUES (?, ?, 'mentioned')`,
                        [fragmentId, eid],
                    );
                }
            }

            await conn.commit();
            res.json({ ok: true, fragment_id: fragmentId });
        } catch (err) {
            await conn.rollback();
            console.error('[nexcore] PUT /fragments/:id error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });


    router.delete('/fragments/:id', async (req, res) => {
        const fragmentId = Number(req.params.id);
        if (!Number.isInteger(fragmentId) || fragmentId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid fragment id' });
        }

        const db = getPool();
        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();
            await conn.query('DELETE FROM fragment_entity_map WHERE fragment_id = ?', [fragmentId]);
            const [result] = await conn.query('DELETE FROM lore_fragments WHERE fragment_id = ?', [fragmentId]);
            if (result.affectedRows === 0) {
                await conn.rollback();
                return res.status(404).json({ ok: false, error: 'Fragment not found' });
            }
            await conn.commit();
            res.json({ ok: true, deleted_id: fragmentId });
        } catch (err) {
            await conn.rollback();
            console.error('[nexcore] DELETE /fragments/:id error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });


    router.get('/toolkit/export', async (req, res) => {
        try {
            const db = getPool();
            const scope = String(req.query.scope || 'all').trim().toLowerCase();
            const activeClause = scope === 'active' ? 'AND is_active = 1' : '';
            const [rows] = await db.query(
                `SELECT title, content, is_active, is_constant, trigger_keys, realm_id
                 FROM lore_fragments
                 WHERE fragment_type = 'toolkit' AND is_archived_arc = 0 ${activeClause}
                 ORDER BY is_active DESC, priority DESC, fragment_id ASC`,
            );
            const directives = rows.map(r => ({
                title: String(r.title || ''),
                content: String(r.content || ''),
                is_active: Boolean(r.is_active),
                is_constant: Boolean(r.is_constant),
                trigger_keys: parseJsonArray(r.trigger_keys),
                realm_id: r.realm_id === null || r.realm_id === undefined ? null : Number(r.realm_id),
            }));
            res.json({
                format: 'nexcore-toolkit',
                version: 1,
                exported_at: new Date().toISOString(),
                directives,
            });
        } catch (err) {
            console.error('[nexcore] GET /toolkit/export error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/toolkit/import', async (req, res) => {
        const b = req.body || {};
        const rawList = Array.isArray(b.directives) ? b.directives : null;
        if (!rawList || rawList.length === 0) {
            return res.status(400).json({ ok: false, error: 'directives array is required and must not be empty' });
        }
        const mode = ['skip', 'overwrite', 'new'].includes(String(b.mode || 'skip').trim())
            ? String(b.mode || 'skip').trim()
            : 'skip';
        const dryRun = Boolean(b.dryRun);

        const cleaned = [];
        for (let i = 0; i < rawList.length; i++) {
            const d = rawList[i];
            if (!d || typeof d !== 'object') {
                return res.status(400).json({ ok: false, error: `Invalid directive entry at index ${i}` });
            }
            const title = String(d.title || '').trim().slice(0, 255);
            const content = String(d.content || '').trim();
            if (!content) {
                return res.status(400).json({ ok: false, error: `Directive at index ${i} is missing content` });
            }
            const triggerKeys = Array.isArray(d.trigger_keys)
                ? [...new Set(d.trigger_keys.map(k => String(k || '').trim()).filter(Boolean))]
                : [];
            const realmId = (d.realm_id !== null && d.realm_id !== undefined && Number.isInteger(Number(d.realm_id)) && Number(d.realm_id) > 0)
                ? Number(d.realm_id)
                : null;
            cleaned.push({
                title,
                content,
                is_active: d.is_active ? 1 : 0,
                is_constant: d.is_constant !== undefined ? (d.is_constant ? 1 : 0) : 1,
                trigger_keys: JSON.stringify(triggerKeys),
                realm_id: realmId,
            });
        }

        const db = getPool();
        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();
            const [existingRows] = await conn.query(
                `SELECT fragment_id, title, content FROM lore_fragments WHERE fragment_type = 'toolkit' AND is_archived_arc = 0`,
            );
            const existingByTitle = new Map();
            const existingByContent = new Map();
            for (const r of existingRows) {
                const key = String(r.title || '').trim().toLowerCase();
                if (key && !existingByTitle.has(key)) existingByTitle.set(key, Number(r.fragment_id));
                if (!key) {
                    const cKey = String(r.content || '').trim();
                    if (cKey && !existingByContent.has(cKey)) existingByContent.set(cKey, Number(r.fragment_id));
                }
            }
            const [realmRows] = await conn.query(`SELECT realm_id FROM realms`);
            const validRealms = new Set(realmRows.map(r => Number(r.realm_id)));

            let added = 0;
            let updated = 0;
            let skipped = 0;

            for (const item of cleaned) {
                const normKey = item.title.toLowerCase();
                const normContent = item.content.trim();
                const matchId = normKey
                    ? existingByTitle.get(normKey)
                    : existingByContent.get(normContent);
                const safeRealmId = (item.realm_id && validRealms.has(item.realm_id)) ? item.realm_id : null;
                const contentHash = crypto.createHash('sha256').update(`${safeRealmId ?? ''}::${item.title}::${item.content}`).digest('hex');

                if (mode !== 'new' && matchId) {
                    if (mode === 'skip') {
                        skipped++;
                        continue;
                    }
                    if (mode === 'overwrite') {
                        updated++;
                        if (!dryRun) {
                            await conn.query(
                                `UPDATE lore_fragments
                                 SET content = ?, content_hash = ?, is_active = ?, is_constant = ?, trigger_keys = ?, realm_id = ?, is_enabled = 1
                                 WHERE fragment_id = ? AND fragment_type = 'toolkit'`,
                                [item.content, contentHash, item.is_active, item.is_constant, item.trigger_keys, safeRealmId, matchId],
                            );
                        }
                        continue;
                    }
                }

                added++;
                if (!dryRun) {
                    const [insRes] = await conn.query(
                        `INSERT INTO lore_fragments
                         (realm_id, title, content, content_hash, trigger_keys, priority, is_constant, is_enabled, visibility, fragment_type, is_active, source_chat)
                         VALUES (?, ?, ?, ?, ?, 100, ?, 1, 'public', 'toolkit', ?, 'directors_toolkit')`,
                        [safeRealmId, item.title || null, item.content, contentHash, item.trigger_keys, item.is_constant, item.is_active],
                    );
                    if (insRes?.insertId) {
                        if (normKey && !existingByTitle.has(normKey)) {
                            existingByTitle.set(normKey, Number(insRes.insertId));
                        } else if (!normKey && normContent && !existingByContent.has(normContent)) {
                            existingByContent.set(normContent, Number(insRes.insertId));
                        }
                    }
                }
            }

            if (dryRun) {
                await conn.rollback();
            } else {
                await conn.commit();
            }

            res.json({
                ok: true,
                dryRun,
                mode,
                total: cleaned.length,
                added,
                updated,
                skipped,
            });
        } catch (err) {
            try { await conn.rollback(); } catch { /* ignore */ }
            console.error('[nexcore] POST /toolkit/import error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });

    router.get('/archive/search', async (req, res) => {
        try {
            const q = String(req.query.q || '').trim();
            const chatType = String(req.query.chat_type || 'all').trim().toLowerCase();
            const character = String(req.query.character || '').trim();
            const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
            const offset = Math.max(0, Number(req.query.offset) || 0);
            const currentUser = resolveArchiveStUser(req);
            const includeRemote = String(req.query.include_remote || '0') === '1' && isArchiveStAdmin(req);

            const conditions = ['st_user = ?'];
            const params = [currentUser];
            if (!includeRemote) {
                conditions.push("(source_instance IS NULL OR source_instance = '' OR source_instance = ?)");
                params.push(getNexcoreInstanceId());
            }

            if (chatType === 'individual' || chatType === 'group') {
                conditions.push('chat_type = ?');
                params.push(chatType);
            }

            if (character) {
                const charLike = `%${character}%`;
                conditions.push('(sender_name LIKE ? OR group_or_char_name LIKE ?)');
                params.push(charLike, charLike);
            }

            let scoreSelect = '0 AS relevance';
            let orderBy = 'send_date DESC, archive_id DESC';

            if (q) {
                const tokens = q.split(/\s+/).filter(Boolean);
                for (const tok of tokens) {
                    const like = `%${tok.toLowerCase()}%`;
                    conditions.push('(LOWER(content) LIKE ? OR LOWER(chat_id) LIKE ? OR LOWER(group_or_char_name) LIKE ? OR LOWER(sender_name) LIKE ?)');
                    params.push(like, like, like, like);
                }
            }

            const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
            const db = getPool();
            await ensureLoreSettingsTable(db);

            const [countRows] = await db.query(
                `SELECT COUNT(*) AS total FROM chat_archive ${whereClause}`,
                params,
            );
            const total = Number(countRows[0]?.total || 0);

            const selectParams = scoreSelect.includes('?')
                ? [params[params.length - 1], ...params, limit, offset]
                : [...params, limit, offset];

            const [rows] = await db.query(
                `
                SELECT
                    archive_id,
                    chat_type,
                    chat_id,
                    group_or_char_name,
                    source_chat_file,
                    message_index,
                    sender_name,
                    is_user,
                    send_date,
                    content,
                    ${scoreSelect}
                FROM chat_archive
                ${whereClause}
                ORDER BY ${orderBy}
                LIMIT ? OFFSET ?
                `,
                selectParams,
            );

            res.json({
                ok: true,
                total,
                count: rows.length,
                limit,
                offset,
                results: rows.map(r => ({
                    ...r,
                    group_or_char_name: resolveArchiveDisplayName(
                        r.group_or_char_name,
                        r.chat_id,
                        r.chat_type,
                        r.source_chat_file,
                        r.is_user ? '' : r.sender_name,
                    ),
                })),
            });
        } catch (err) {
            console.error('[nexcore] GET /archive/search error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.delete('/archive/:id', async (req, res) => {
        const archiveId = Number(req.params.id);
        if (!Number.isInteger(archiveId) || archiveId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid archive_id' });
        }
        try {
            const currentUser = resolveArchiveStUser(req);
            const db = getPool();
            await ensureLoreSettingsTable(db);
            const [[existing]] = await db.query('SELECT st_user FROM chat_archive WHERE archive_id = ?', [archiveId]);
            if (!existing) {
                return res.status(404).json({ ok: false, error: 'Archived message not found' });
            }
            if (String(existing.st_user || '') !== currentUser) {
                return res.status(403).json({ ok: false, error: 'Forbidden: message belongs to another user' });
            }
            const [delRes] = await db.query('DELETE FROM chat_archive WHERE archive_id = ? AND st_user = ?', [archiveId, currentUser]);
            res.json({ ok: true, archive_id: archiveId, deletedCount: Number(delRes.affectedRows || 0) });
        } catch (err) {
            console.error('[nexcore] DELETE /archive/:id error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    function collectDiskChatIds(req) {
        const found = new Set();
        const walk = (dir) => {
            if (!fs.existsSync(dir)) return;
            let entries = [];
            try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
            for (const ent of entries) {
                const full = path.join(dir, ent.name);
                if (ent.isDirectory()) {
                    walk(full);
                } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.jsonl')) {
                    const base = path.basename(ent.name, path.extname(ent.name)).trim();
                    if (base) found.add(base.toLowerCase());
                }
            }
        };
        for (const d of getUserChatsDirs(req)) {
            walk(d);
        }
        return found;
    }

    router.get('/archive/sessions', async (req, res) => {
        try {
            const q = String(req.query.q || '').trim().toLowerCase();
            const chatType = String(req.query.chat_type || 'all').trim().toLowerCase();
            const character = String(req.query.character || '').trim().toLowerCase();
            const onlyOrphaned = String(req.query.orphaned || '0') === '1';

            const db = getPool();
            await ensureLoreSettingsTable(db);
            const includeRemote = String(req.query.include_remote || '0') === '1' && isArchiveStAdmin(req);
            const currentUser = resolveArchiveStUser(req);
            const currentInstance = getNexcoreInstanceId();
            const diskChatIds = collectDiskChatIds(req);
            const dbOnlyChats = String(process.env.LORE_DB_CHATS ?? 'true').toLowerCase() !== 'false';
            const diskScanEmpty = diskChatIds.size === 0;
            const skipDiskOrphanCheck = dbOnlyChats || diskScanEmpty;
            const sessionMap = new Map();

            try {
                const [archRows] = await db.query(`
                    SELECT
                        chat_id,
                        MAX(chat_type) AS chat_type,
                        MAX(group_or_char_name) AS group_or_char_name,
                        MAX(source_chat_file) AS source_chat_file,
                        MAX(CASE WHEN is_user = 0 AND sender_name IS NOT NULL AND sender_name <> '' AND LOWER(sender_name) NOT IN ('unused','unknown','system') THEN sender_name ELSE NULL END) AS fallback_sender,
                        MAX(source_instance) AS source_instance,
                        COUNT(*) AS message_count,
                        MIN(send_date) AS first_date,
                        MAX(send_date) AS last_date,
                        MIN(created_at) AS first_created,
                        MAX(created_at) AS last_created
                    FROM chat_archive
                    WHERE chat_id IS NOT NULL AND chat_id <> '' AND st_user = ?
                    GROUP BY chat_id
                `, [currentUser]);
                for (const r of archRows) {
                    const cid = String(r.chat_id || '').trim().replace(/\.jsonl$/i, '');
                    if (!cid) continue;
                    const onDisk = diskChatIds.has(cid.toLowerCase());
                    const rowInst = String(r.source_instance || '').trim();
                    const isRemote = !onDisk && Boolean(rowInst && rowInst !== currentInstance);
                    sessionMap.set(cid.toLowerCase(), {
                        chat_id: cid,
                        chat_type: String(r.chat_type || 'individual'),
                        group_or_char_name: resolveArchiveDisplayName(r.group_or_char_name, cid, r.chat_type, r.source_chat_file, r.fallback_sender),
                        archive_count: Number(r.message_count || 0),
                        session_count: 0,
                        message_count: Number(r.message_count || 0),
                        first_date: r.first_date || r.first_created || null,
                        last_date: r.last_date || r.last_created || null,
                        source_instance: rowInst || null,
                        is_remote: isRemote,
                        remote_instance: isRemote ? rowInst : '',
                        is_deleted: false,
                        is_orphaned: (isRemote || skipDiskOrphanCheck) ? false : !onDisk,
                    });
                }
            } catch { /* optional table */ }

            try {
                const [sessRows] = await db.query(`
                    SELECT
                        chat_name,
                        owner_type,
                        owner_key,
                        source_instance,
                        message_count,
                        last_mes_at,
                        created_at,
                        is_deleted
                    FROM chat_sessions
                    WHERE chat_name IS NOT NULL AND chat_name <> '' AND st_user = ?
                `, [currentUser]);
                for (const s of sessRows) {
                    const cid = String(s.chat_name || '').trim().replace(/\.jsonl$/i, '');
                    if (!cid) continue;
                    const key = cid.toLowerCase();
                    const prev = sessionMap.get(key);
                    const sCnt = Number(s.message_count || 0);
                    const isDel = Boolean(s.is_deleted);
                    const onDisk = diskChatIds.has(key);
                    const rowInst = String(s.source_instance || prev?.source_instance || '').trim();
                    const isRemote = !onDisk && Boolean(rowInst && rowInst !== currentInstance);
                    if (prev) {
                        prev.session_count = Math.max(prev.session_count, sCnt);
                        prev.message_count = Math.max(prev.archive_count, prev.session_count);
                        if (!prev.first_date && s.created_at) prev.first_date = s.created_at;
                        if (!prev.last_date && s.last_mes_at) prev.last_date = s.last_mes_at;
                        if (rowInst) prev.source_instance = rowInst;
                        prev.is_remote = isRemote;
                        prev.remote_instance = isRemote ? rowInst : '';
                        if (isRemote) {
                            prev.is_orphaned = false;
                        } else if (isDel) {
                            prev.is_deleted = true;
                            prev.is_orphaned = true;
                        } else {
                            prev.is_orphaned = skipDiskOrphanCheck ? false : !onDisk;
                        }
                    } else {
                        sessionMap.set(key, {
                            chat_id: cid,
                            chat_type: s.owner_type === 'group' ? 'group' : 'individual',
                            group_or_char_name: resolveArchiveDisplayName(s.owner_key, cid, s.owner_type === 'group' ? 'group' : 'individual'),
                            archive_count: 0,
                            session_count: sCnt,
                            message_count: sCnt,
                            first_date: s.created_at || null,
                            last_date: s.last_mes_at || s.created_at || null,
                            source_instance: rowInst || null,
                            is_remote: isRemote,
                            remote_instance: isRemote ? rowInst : '',
                            is_deleted: isDel,
                            is_orphaned: isRemote ? false : (isDel || (!skipDiskOrphanCheck && !onDisk)),
                        });
                    }
                }
            } catch { /* optional table */ }

            const allSessions = [...sessionMap.values()];
            const visibleSessions = includeRemote ? allSessions : allSessions.filter(s => !s.is_remote);
            const orphanedCount = visibleSessions.filter(s => s.is_orphaned && !s.is_remote).length;
            let filtered = visibleSessions;
            if (chatType === 'individual' || chatType === 'group') {
                filtered = filtered.filter(s => s.chat_type === chatType);
            }
            if (character) {
                filtered = filtered.filter(s =>
                    s.group_or_char_name.toLowerCase().includes(character)
                    || s.chat_id.toLowerCase().includes(character));
            }
            if (q) {
                const tokens = q.split(/\s+/).filter(Boolean);
                const matchedChatIds = new Set();
                if (tokens.length > 0) {
                    const archConds = tokens.map(() => 'LOWER(content) LIKE ?').join(' AND ');
                    const archParams = tokens.map(t => `%${t}%`);
                    try {
                        const [mArch] = await db.query(
                            `SELECT DISTINCT chat_id FROM chat_archive WHERE chat_id IS NOT NULL AND chat_id <> '' AND st_user = ? AND ${archConds}`,
                            [currentUser, ...archParams],
                        );
                        for (const r of mArch) {
                            const cid = String(r.chat_id || '').trim().replace(/\.jsonl$/i, '').toLowerCase();
                            if (cid) matchedChatIds.add(cid);
                        }
                    } catch { /* optional table */ }
                    const msgConds = tokens.map(() => 'LOWER(cm.mes) LIKE ?').join(' AND ');
                    try {
                        const [mSess] = await db.query(
                            `SELECT DISTINCT cs.chat_name
                             FROM chat_messages cm
                             JOIN chat_sessions cs ON cs.session_id = cm.session_id
                             WHERE cs.chat_name IS NOT NULL AND cs.chat_name <> '' AND cs.st_user = ? AND ${msgConds}`,
                            [currentUser, ...archParams],
                        );
                        for (const r of mSess) {
                            const cid = String(r.chat_name || '').trim().replace(/\.jsonl$/i, '').toLowerCase();
                            if (cid) matchedChatIds.add(cid);
                        }
                    } catch { /* optional table */ }
                }
                filtered = filtered.filter(s =>
                    s.chat_id.toLowerCase().includes(q)
                    || s.group_or_char_name.toLowerCase().includes(q)
                    || matchedChatIds.has(s.chat_id.toLowerCase()));
            }
            if (onlyOrphaned) {
                filtered = filtered.filter(s => s.is_orphaned && !s.is_remote);
            }
            filtered.sort((a, b) => String(b.last_date || '').localeCompare(String(a.last_date || '')));

            res.json({
                ok: true,
                instanceId: currentInstance,
                dbOnlyChats,
                diskScanEmpty,
                skipDiskOrphanCheck,
                diskFilesCount: diskChatIds.size,
                total: filtered.length,
                orphanedCount,
                sessions: filtered,
            });
        } catch (err) {
            console.error('[nexcore] GET /archive/sessions error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/archive/bulk-delete', async (req, res) => {
        const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
        const ids = [...new Set(rawIds.map(Number).filter(n => Number.isInteger(n) && n > 0))];
        if (ids.length === 0) {
            return res.status(400).json({ ok: false, error: 'ids array is required' });
        }
        try {
            const currentUser = resolveArchiveStUser(req);
            const db = getPool();
            await ensureLoreSettingsTable(db);
            const ph = ids.map(() => '?').join(',');
            const [delRes] = await db.query(`DELETE FROM chat_archive WHERE archive_id IN (${ph}) AND st_user = ?`, [...ids, currentUser]);
            res.json({ ok: true, deletedCount: Number(delRes?.affectedRows || 0) });
        } catch (err) {
            console.error('[nexcore] POST /archive/bulk-delete error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/archive/ingest-legacy', async (req, res) => {
        try {
            const currentUser = resolveArchiveStUser(req);
            const isAdmin = isArchiveStAdmin(req);
            const db = getPool();
            await ensureLoreSettingsTable(db);
            const requestedDirs = (isAdmin && Array.isArray(req.body?.chatsDirs)) ? req.body.chatsDirs : null;
            const chatsDirs = requestedDirs || getUserChatsDirs(req);
            const stUserOpt = (isAdmin && req.body?.allUsers === true) ? null : currentUser;
            const result = await ingestLegacyChats(db, { chatsDirs, stUser: stUserOpt });
            res.json(result);
        } catch (err) {
            console.error('[nexcore] POST /archive/ingest-legacy error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/archive/context/:chat_id/:message_index', async (req, res) => {
        const chatId = String(req.params.chat_id || '').trim();
        const targetIndex = Number(req.params.message_index);
        if (!chatId || !Number.isInteger(targetIndex) || targetIndex < 0) {
            return res.status(400).json({ ok: false, error: 'Invalid chat_id or message_index' });
        }

        const minIdx = Math.max(0, targetIndex - 5);
        const maxIdx = targetIndex + 5;
        const chatType = String(req.query.chat_type || '').trim().toLowerCase();
        const currentUser = resolveArchiveStUser(req);

        try {
            const db = getPool();
            await ensureLoreSettingsTable(db);
            const params = [chatId, currentUser, minIdx, maxIdx];
            let typeClause = '';
            if (chatType === 'individual' || chatType === 'group') {
                typeClause = 'AND chat_type = ?';
                params.push(chatType);
            }

            const [rows] = await db.query(
                `
                SELECT
                    archive_id,
                    chat_type,
                    chat_id,
                    group_or_char_name,
                    message_index,
                    sender_name,
                    is_user,
                    send_date,
                    content
                FROM chat_archive
                WHERE chat_id = ?
                  AND st_user = ?
                  AND message_index BETWEEN ? AND ?
                  ${typeClause}
                ORDER BY message_index ASC
                `,
                params,
            );

            if (rows.length === 0) {
                const cleanChat = chatId.replace(/\.jsonl$/i, '');
                if (await isChatOwnedByOtherUser(db, cleanChat, `${cleanChat}.jsonl`, currentUser)) {
                    return res.status(403).json({ ok: false, error: 'Forbidden: chat belongs to another user' });
                }
            }

            res.json({
                ok: true,
                chat_id: chatId,
                target_index: targetIndex,
                messages: rows,
            });
        } catch (err) {
            console.error('[nexcore] GET /archive/context error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/growth/characters', async (_req, res) => {
        try {
            const db = getPool();
            const [rows] = await db.query(`
                SELECT
                    e.entity_id,
                    e.slug,
                    e.display_name,
                    MAX(CASE WHEN fem.relation_role = 'character_growth' THEN 1 ELSE 0 END) AS has_growth
                FROM entities e
                LEFT JOIN fragment_entity_map fem ON fem.entity_id = e.entity_id
                WHERE e.entity_type = 'character'
                GROUP BY e.entity_id
                ORDER BY e.display_name ASC
            `);
            res.json({ ok: true, characters: rows });
        } catch (err) {
            console.error('[nexcore] GET /growth/characters error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/growth/dossier/:entityId', async (req, res) => {
        const entityId = Number(req.params.entityId);
        if (!Number.isInteger(entityId) || entityId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid entityId' });
        }
        const forceFull = String(req.query.full || '') === '1';

        try {
            const db = getPool();
            const [entRows] = await db.query(
                `SELECT entity_id, slug, display_name, entity_type, summary, metadata_json
                 FROM entities WHERE entity_id = ?`,
                [entityId],
            );
            if (entRows.length === 0) {
                return res.status(404).json({ ok: false, error: 'Entity not found' });
            }

            const entity = entRows[0];
            if (typeof entity.metadata_json === 'string') {
                try {
                    entity.metadata_json = JSON.parse(entity.metadata_json);
                } catch {
                    // keep string if invalid
                }
            }

            const growthTitle = `[Character Growth] ${entity.display_name}`;
            const [growthRows] = await db.query(
                `
                SELECT f.fragment_id, f.title, f.content, f.priority, f.is_constant, f.is_enabled, f.updated_at
                FROM lore_fragments f
                LEFT JOIN fragment_entity_map fem ON fem.fragment_id = f.fragment_id AND fem.entity_id = ?
                WHERE fem.relation_role = 'character_growth' OR f.title = ?
                ORDER BY f.fragment_id ASC
                LIMIT 1
                `,
                [entityId, growthTitle],
            );
            const existingGrowth = growthRows[0] || null;
            const incremental = Boolean(existingGrowth && !forceFull);
            const sinceTimestamp = incremental ? existingGrowth.updated_at : null;

            const loreParams = [entityId];
            let loreSinceClause = '';
            if (sinceTimestamp) {
                loreSinceClause = 'AND f.created_at > ?';
                loreParams.push(sinceTimestamp);
            }

            const [loreRows] = await db.query(
                `
                SELECT DISTINCT f.fragment_id, f.title, f.content, f.priority, f.is_constant, f.source_chat, f.created_at
                FROM lore_fragments f
                INNER JOIN fragment_entity_map fem ON fem.fragment_id = f.fragment_id
                WHERE fem.entity_id = ?
                  AND fem.relation_role <> 'character_growth'
                  AND f.is_enabled = 1
                  ${loreSinceClause}
                ORDER BY f.created_at ASC, f.fragment_id ASC
                `,
                loreParams,
            );

            const displayName = String(entity.display_name || '').trim();
            const firstName = displayName.split(/\s+/)[0] || '';
            const archiveConditions = [
                'sender_name = ?',
                "(chat_type = 'individual' AND group_or_char_name = ?)",
                'content LIKE ?',
            ];
            const archiveParams = [
                displayName,
                displayName,
                `%${displayName}%`,
            ];

            if (firstName.length >= 4 && firstName.toLowerCase() !== displayName.toLowerCase()) {
                archiveConditions.push('sender_name LIKE ?');
                archiveParams.push(`${firstName}%`);
            }

            let archiveWhere = `(${archiveConditions.join(' OR ')})`;
            if (sinceTimestamp) {
                archiveWhere += ' AND created_at > ?';
                archiveParams.push(sinceTimestamp);
            }

            const [msgRows] = await db.query(
                `
                SELECT archive_id, chat_type, chat_id, group_or_char_name, message_index, sender_name, send_date, content
                FROM chat_archive
                WHERE ${archiveWhere}
                ORDER BY COALESCE(send_date, '') ASC, archive_id ASC
                `,
                archiveParams,
            );

            const MAX_BATCH_CHARS = 320000;
            const MAX_BATCH_MSGS = 350;
            const batches = [];
            let currentBatch = [];
            let currentChars = 0;

            for (const row of msgRows) {
                const estLen = String(row.content || '').length + 120;
                if (
                    currentBatch.length > 0 &&
                    (currentChars + estLen > MAX_BATCH_CHARS || currentBatch.length >= MAX_BATCH_MSGS)
                ) {
                    batches.push(currentBatch);
                    currentBatch = [];
                    currentChars = 0;
                }
                currentBatch.push(row);
                currentChars += estLen;
            }
            if (currentBatch.length > 0) {
                batches.push(currentBatch);
            }

            res.json({
                ok: true,
                entity,
                existingGrowth,
                incremental,
                since: sinceTimestamp,
                loreFragments: loreRows,
                totalMessages: msgRows.length,
                maxBatchChars: MAX_BATCH_CHARS,
                maxBatchMsgs: MAX_BATCH_MSGS,
                batches,
            });
        } catch (err) {
            console.error('[nexcore] GET /growth/dossier/:entityId error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/growth/save', async (req, res) => {
        const body = req.body || {};
        const entityId = Number(body.entityId);
        const growthContent = String(body.growthContent || '').trim();
        const isConstant = body.isConstant === undefined ? 1 : (body.isConstant ? 1 : 0);
        const priority = Number.isFinite(Number(body.priority)) ? Number(body.priority) : 100;
        const relationships = Array.isArray(body.relationships) ? body.relationships : [];

        if (!Number.isInteger(entityId) || entityId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid entityId' });
        }
        if (!growthContent) {
            return res.status(400).json({ ok: false, error: 'growthContent is required' });
        }

        const db = getPool();
        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();

            const [entRows] = await conn.query(
                'SELECT entity_id, display_name FROM entities WHERE entity_id = ?',
                [entityId],
            );
            if (entRows.length === 0) {
                await conn.rollback();
                return res.status(404).json({ ok: false, error: 'Entity not found' });
            }

            const displayName = entRows[0].display_name;
            const title = `[Character Growth] ${displayName}`.slice(0, 255);
            const contentHash = normalizeContentHash(`${title}::${growthContent}`);
            const triggerKeys = JSON.stringify([displayName]);

            const [existing] = await conn.query(
                `
                SELECT f.fragment_id
                FROM lore_fragments f
                LEFT JOIN fragment_entity_map fem ON fem.fragment_id = f.fragment_id AND fem.entity_id = ?
                WHERE fem.relation_role = 'character_growth' OR f.title = ?
                ORDER BY f.fragment_id ASC
                LIMIT 1
                `,
                [entityId, title],
            );

            let fragmentId;
            if (existing.length > 0) {
                fragmentId = existing[0].fragment_id;
                await conn.query(
                    `
                    UPDATE lore_fragments
                    SET title = ?, content = ?, content_hash = ?, trigger_keys = ?,
                        priority = ?, is_constant = ?, is_enabled = 1, fragment_type = 'character_growth', source_chat = 'character_growth_brain'
                    WHERE fragment_id = ?
                    `,
                    [title, growthContent, contentHash, triggerKeys, priority, isConstant, fragmentId],
                );
            } else {
                const [ins] = await conn.query(
                    `
                    INSERT INTO lore_fragments
                        (title, content, content_hash, trigger_keys, priority, is_constant, is_enabled, fragment_type, source_chat)
                    VALUES (?, ?, ?, ?, ?, ?, 1, 'character_growth', 'character_growth_brain')
                    ON DUPLICATE KEY UPDATE
                        content = VALUES(content),
                        priority = VALUES(priority),
                        is_constant = VALUES(is_constant),
                        is_enabled = 1,
                        fragment_type = 'character_growth',
                        fragment_id = LAST_INSERT_ID(fragment_id)
                    `,
                    [title, growthContent, contentHash, triggerKeys, priority, isConstant],
                );
                fragmentId = ins.insertId;
            }

            await conn.query(
                `INSERT IGNORE INTO fragment_entity_map (fragment_id, entity_id, relation_role) VALUES (?, ?, 'character_growth')`,
                [fragmentId, entityId],
            );

            for (const rel of relationships) {
                const predicate = String(rel?.predicate || '').trim().slice(0, 128);
                const objectId = Number(rel?.object_entity_id);
                if (!predicate || !Number.isInteger(objectId) || objectId <= 0) continue;
                const subjectId = Number.isInteger(Number(rel?.subject_entity_id)) && Number(rel.subject_entity_id) > 0
                    ? Number(rel.subject_entity_id)
                    : entityId;
                const notes = rel?.notes ? String(rel.notes) : null;

                await conn.query(
                    `
                    INSERT INTO entity_relationships (subject_entity_id, predicate, object_entity_id, notes)
                    VALUES (?, ?, ?, ?)
                    ON DUPLICATE KEY UPDATE notes = COALESCE(VALUES(notes), notes)
                    `,
                    [subjectId, predicate, objectId, notes],
                );
            }

            await conn.commit();
            res.json({ ok: true, fragment_id: fragmentId, title, entity_id: entityId });
        } catch (err) {
            await conn.rollback();
            console.error('[nexcore] POST /growth/save error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });


    router.post('/archive/append', async (req, res) => {
        const body = req.body || {};
        const rawMessages = Array.isArray(body.messages) ? body.messages : [body];
        const currentUser = resolveArchiveStUser(req);
        const valid = [];

        for (const m of rawMessages) {
            if (!m || !String(m.content || '').trim()) continue;
            const chatType = m.chat_type === 'group' ? 'group' : 'individual';
            const chatId = String(m.chat_id || '').trim().slice(0, 255);
            const groupOrChar = resolveArchiveDisplayName(m.group_or_char_name, chatId, chatType).slice(0, 255);
            const messageIndex = Number(m.message_index);
            const senderName = String(m.sender_name || (m.is_user ? 'User' : groupOrChar)).trim().slice(0, 255);
            const isUser = m.is_user ? 1 : 0;
            const sendDate = m.send_date ? String(m.send_date).trim().slice(0, 128) : null;
            const content = String(m.content);

            if (!chatId || !Number.isInteger(messageIndex) || messageIndex < 0) continue;

            const messageHash = computeArchiveMessageHash(chatType, chatId, messageIndex, senderName, content);
            valid.push([chatType, chatId, groupOrChar, messageIndex, senderName, isUser, sendDate, content, messageHash, getNexcoreInstanceId(), currentUser]);
        }

        if (valid.length === 0) {
            return res.status(400).json({ ok: false, error: 'No valid message payloads provided' });
        }

        const db = getPool();
        try {
            await ensureLoreSettingsTable(db);
            const [result] = await db.query(
                `
                INSERT INTO chat_archive (
                    chat_type, chat_id, group_or_char_name, message_index,
                    sender_name, is_user, send_date, content, message_hash, source_instance, st_user
                )
                VALUES ?
                ON DUPLICATE KEY UPDATE
                    group_or_char_name = VALUES(group_or_char_name),
                    send_date = COALESCE(VALUES(send_date), send_date),
                    source_instance = COALESCE(VALUES(source_instance), source_instance),
                    st_user = COALESCE(st_user, VALUES(st_user))
                `,
                [valid],
            );
            res.json({ ok: true, processed: valid.length, affectedRows: result.affectedRows });
        } catch (err) {
            console.error('[nexcore] POST /archive/append error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/state', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint83Schema(db);
            const requestedRealm = String(req.query.realm || 'all').trim().toLowerCase();

            const [realms] = await db.query(
                `SELECT realm_id, realm_slug, realm_name, description FROM realms WHERE is_active = 1 ORDER BY realm_id ASC`,
            );
            const realmBySlug = new Map(realms.map(r => [r.realm_slug.toLowerCase(), r]));
            const filterRealm = (requestedRealm && requestedRealm !== 'all' && requestedRealm !== 'auto')
                ? realmBySlug.get(requestedRealm) || null
                : null;

            const [chars] = await db.query(`
                SELECT
                    e.entity_id,
                    e.slug,
                    e.display_name,
                    e.home_realm_id,
                    e.locked_fields_json,
                    hr.realm_slug AS home_realm_slug,
                    GROUP_CONCAT(DISTINCT r.realm_slug SEPARATOR ',') AS linked_realms
                FROM entities e
                LEFT JOIN realms hr ON hr.realm_id = e.home_realm_id
                LEFT JOIN entity_realms er ON er.entity_id = e.entity_id
                LEFT JOIN realms r ON r.realm_id = er.realm_id
                WHERE e.entity_type = 'character'
                GROUP BY e.entity_id
                ORDER BY e.display_name ASC
            `);

            const filteredChars = requestedRealm === 'unassigned'
                ? chars.filter(c => !c.home_realm_id)
                : (filterRealm
                    ? chars.filter(c => Number(c.home_realm_id) === Number(filterRealm.realm_id))
                    : chars);

            const locParams = [];
            let locWhere = `entity_type = 'location'`;
            if (filterRealm) {
                if (filterRealm.realm_slug === 'baker_lake_lodge') {
                    locWhere += ` AND (home_realm_id = ? OR home_realm_id IS NULL)`;
                } else {
                    locWhere += ` AND home_realm_id = ?`;
                }
                locParams.push(filterRealm.realm_id);
            }
            const [locations] = await db.query(
                `SELECT entity_id, slug, display_name, summary, home_realm_id FROM entities WHERE ${locWhere} ORDER BY display_name ASC`,
                locParams,
            );

            const [outfits] = await db.query(
                `
                SELECT w.outfit_id, w.entity_id, e.display_name AS character_name, w.outfit_name, w.category, w.outfit_description, w.trigger_keys
                FROM wardrobe_outfits w
                LEFT JOIN entities e ON e.entity_id = w.entity_id
                WHERE w.is_active = 1
                ORDER BY e.display_name ASC, w.outfit_name ASC
                `,
            );
            const [rels] = await db.query(
                `
                SELECT
                    r.subject_entity_id,
                    r.predicate,
                    r.object_entity_id,
                    r.notes,
                    o.display_name AS object_name
                FROM entity_relationships r
                LEFT JOIN entities o ON o.entity_id = r.object_entity_id
                WHERE r.predicate IN ('currently_located_in', 'currently_wearing', 'assigned_to', 'status')
                `,
            );

            const outfitById = new Map(outfits.map(o => [o.outfit_id, o]));
            const byChar = new Map();
            for (const c of filteredChars) {
                byChar.set(c.entity_id, {
                    entity_id: c.entity_id,
                    slug: c.slug,
                    display_name: c.display_name,
                    home_realm_id: c.home_realm_id || null,
                    home_realm_slug: c.home_realm_slug || '',
                    location_id: null,
                    location_name: '',
                    outfit_id: null,
                    wearing: '',
                    lockedFields: parseLockedFields(c.locked_fields_json),
                    assigned_to: '',
                    status: '',
                });
            }

            for (const r of rels) {
                const entry = byChar.get(r.subject_entity_id);
                if (!entry) continue;
                if (r.predicate === 'currently_located_in') {
                    entry.location_id = r.object_entity_id;
                    entry.location_name = r.object_name || '';
                } else if (r.predicate === 'currently_wearing') {
                    const parsed = parseWearingNote(r.notes);
                    if (parsed.outfitId && outfitById.has(parsed.outfitId)) {
                        entry.outfit_id = parsed.outfitId;
                        entry.wearing = outfitById.get(parsed.outfitId).outfit_name;
                    } else {
                        entry.wearing = parsed.customText;
                    }
                } else if (r.predicate === 'assigned_to') {
                    entry.assigned_to = r.notes || '';
                } else if (r.predicate === 'status') {
                    entry.status = r.notes || '';
                }
            }

            res.json({
                ok: true,
                realm: filterRealm ? filterRealm.realm_slug : 'all',
                realms,
                characters: Array.from(byChar.values()),
                locations,
                outfits,
            });
        } catch (err) {
            console.error('[nexcore] GET /state error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/environment/:realmId', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint73Schema(db);
            const raw = String(req.params.realmId || '1').trim();
            const matched = await resolveDirectorRealm(db, raw);
            const rid = matched ? Number(matched.realm_id) : (Number(raw) || 1);
            const [rows] = await db.query(`SELECT * FROM realm_environment WHERE realm_id = ? LIMIT 1`, [rid]);
            const realmName = matched?.realm_name || `Realm #${rid}`;
            res.json({
                ok: true,
                realm_id: rid,
                realm_name: realmName,
                environment: rows[0] || null,
                formatted: rows[0] ? formatEnvironmentLine(rows[0], realmName) : '',
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/environment/:realmId', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint73Schema(db);
            const raw = String(req.params.realmId || '1').trim();
            const matched = await resolveDirectorRealm(db, raw);
            const rid = matched ? Number(matched.realm_id) : (Number(raw) || 1);
            const b = req.body || {};
            const [existing] = await db.query(`SELECT * FROM realm_environment WHERE realm_id = ? LIMIT 1`, [rid]);
            const cur = existing[0] || {};
            const dtVal = b.in_world_datetime ? String(b.in_world_datetime).replace('T', ' ').slice(0, 19) : (cur.in_world_datetime || '2026-10-18 19:30:00');
            const parsedDt = new Date(dtVal);
            const autoTod = !Number.isNaN(parsedDt.getTime()) ? classifyTimeOfDay(parsedDt) : { tod: 'evening', lighting: 'Warm indoor lamps' };
            const tod = b.time_of_day || autoTod.tod;
            const weather = b.weather_summary !== undefined ? String(b.weather_summary).trim().slice(0, 120) : (cur.weather_summary || 'Clear & Crisp');
            const temp = b.temperature_c !== undefined ? Number(b.temperature_c) : Number(cur.temperature_c ?? 14);
            const lighting = b.ambient_lighting !== undefined ? String(b.ambient_lighting).trim().slice(0, 120) : (cur.ambient_lighting || autoTod.lighting);
            const mpt = b.minutes_per_turn !== undefined ? Math.max(1, Math.min(1440, Number(b.minutes_per_turn) || 5)) : Number(cur.minutes_per_turn || 5);

            await db.query(
                `INSERT INTO realm_environment (realm_id, in_world_datetime, time_of_day, weather_summary, temperature_c, ambient_lighting, minutes_per_turn)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                    in_world_datetime = VALUES(in_world_datetime),
                    time_of_day = VALUES(time_of_day),
                    weather_summary = VALUES(weather_summary),
                    temperature_c = VALUES(temperature_c),
                    ambient_lighting = VALUES(ambient_lighting),
                    minutes_per_turn = VALUES(minutes_per_turn)`,
                [rid, dtVal, tod, weather, temp, lighting, mpt],
            );
            const [updated] = await db.query(`SELECT * FROM realm_environment WHERE realm_id = ? LIMIT 1`, [rid]);
            const realmName = matched?.realm_name || `Realm #${rid}`;
            res.json({ ok: true, environment: updated[0], formatted: formatEnvironmentLine(updated[0], realmName) });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/environment/:realmId/advance', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint73Schema(db);
            const raw = String(req.params.realmId || '1').trim();
            const matched = await resolveDirectorRealm(db, raw);
            const rid = matched ? Number(matched.realm_id) : (Number(raw) || 1);
            const [rows] = await db.query(`SELECT * FROM realm_environment WHERE realm_id = ? LIMIT 1`, [rid]);
            if (rows.length === 0) return res.status(404).json({ ok: false, error: 'Realm environment not found' });
            const cur = rows[0];
            const mins = detectTimeJumpMinutes(req.body?.turnText || '', Number(cur.minutes_per_turn || 5));
            const nextDt = new Date(new Date(cur.in_world_datetime).getTime() + mins * 60000);
            const { tod, lighting } = classifyTimeOfDay(nextDt);
            const pad = (n) => String(n).padStart(2, '0');
            const dtSql = `${nextDt.getFullYear()}-${pad(nextDt.getMonth() + 1)}-${pad(nextDt.getDate())} ${pad(nextDt.getHours())}:${pad(nextDt.getMinutes())}:${pad(nextDt.getSeconds())}`;
            await db.query(
                `UPDATE realm_environment SET in_world_datetime = ?, time_of_day = ?, ambient_lighting = ? WHERE realm_id = ?`,
                [dtSql, tod, lighting, rid],
            );
            const [updated] = await db.query(`SELECT * FROM realm_environment WHERE realm_id = ? LIMIT 1`, [rid]);
            const realmName = matched?.realm_name || `Realm #${rid}`;
            res.json({ ok: true, advancedMinutes: mins, environment: updated[0], formatted: formatEnvironmentLine(updated[0], realmName) });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/locations/edges', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint73Schema(db);
            const rawRealm = String(req.query.realm_id || '').trim();
            const matched = rawRealm && rawRealm !== 'all' ? await resolveDirectorRealm(db, rawRealm) : null;
            const rid = matched ? Number(matched.realm_id) : (Number(rawRealm) || null);
            const where = rid ? 'WHERE le.realm_id = ?' : '';
            const params = rid ? [rid] : [];
            const [edges] = await db.query(
                `SELECT le.*, f.display_name AS from_name, t.display_name AS to_name
                 FROM location_edges le
                 LEFT JOIN entities f ON f.entity_id = le.from_location_id
                 LEFT JOIN entities t ON t.entity_id = le.to_location_id
                 ${where}
                 ORDER BY le.edge_id DESC`,
                params,
            );
            res.json({ ok: true, edges });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/locations/edges', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint73Schema(db);
            const b = req.body || {};
            const matched = b.realm_id ? await resolveDirectorRealm(db, String(b.realm_id)) : null;
            const realmId = matched ? Number(matched.realm_id) : (Number(b.realm_id) || 1);
            const fromId = Number(b.from_location_id);
            const toId = Number(b.to_location_id);
            if (!Number.isInteger(fromId) || !Number.isInteger(toId) || fromId <= 0 || toId <= 0 || fromId === toId) {
                return res.status(400).json({ ok: false, error: 'Valid distinct from_location_id and to_location_id are required' });
            }
            const connType = String(b.connection_type || 'door').trim().slice(0, 48);
            const isLocked = b.is_locked ? 1 : 0;
            const los = b.line_of_sight ? 1 : 0;
            const bleed = b.acoustic_bleed ? 1 : 0;
            const bidir = b.bidirectional === false || b.bidirectional === 0 ? 0 : 1;
            const notes = b.notes ? String(b.notes).trim().slice(0, 255) : null;

            const [ins] = await db.query(
                `INSERT INTO location_edges (realm_id, from_location_id, to_location_id, connection_type, is_locked, line_of_sight, acoustic_bleed, bidirectional, notes)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [realmId, fromId, toId, connType, isLocked, los, bleed, bidir, notes],
            );
            res.json({ ok: true, edge_id: ins.insertId });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.delete('/locations/edges/:edgeId', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint73Schema(db);
            const edgeId = Number(req.params.edgeId);
            if (!Number.isInteger(edgeId) || edgeId <= 0) return res.status(400).json({ ok: false, error: 'Invalid edgeId' });
            await db.query(`DELETE FROM location_edges WHERE edge_id = ?`, [edgeId]);
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // === Sprint 7.4: World Objects, Zone Triggers, Character Agendas & Simulation Tick ===
    router.get('/objects', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint74Schema(db);
            const rawRealm = String(req.query.realm_id || '1').trim();
            const matched = rawRealm !== 'all' ? await resolveDirectorRealm(db, rawRealm) : null;
            const rid = matched ? Number(matched.realm_id) : (rawRealm === 'all' ? null : (Number(rawRealm) || 1));
            const locId = req.query.location_id ? Number(req.query.location_id) : null;
            const conds = [];
            const params = [];
            if (rid) { conds.push('wo.realm_id = ?'); params.push(rid); }
            if (locId) { conds.push('wo.location_id = ?'); params.push(locId); }
            const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
            const [objects] = await db.query(
                `SELECT wo.*, loc.display_name AS location_name
                 FROM world_objects wo
                 LEFT JOIN entities loc ON loc.entity_id = wo.location_id
                 ${where}
                 ORDER BY wo.object_id DESC`,
                params,
            );
            res.json({ ok: true, objects });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/objects', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint74Schema(db);
            const b = req.body || {};
            const matched = b.realm_id ? await resolveDirectorRealm(db, String(b.realm_id)) : null;
            const rid = matched ? Number(matched.realm_id) : (Number(b.realm_id) || 1);
            const locId = Number(b.location_id);
            const name = String(b.name || '').trim().slice(0, 128);
            if (!locId || !name) return res.status(400).json({ ok: false, error: 'location_id and name are required' });
            const objType = String(b.object_type || 'prop').trim().slice(0, 48);
            const stateJson = typeof b.state_json === 'string' ? b.state_json : JSON.stringify(b.state_json || { is_locked: false, is_open: false, is_lit: false });
            const desc = b.description ? String(b.description).trim().slice(0, 255) : null;

            if (b.object_id) {
                await db.query(
                    `UPDATE world_objects SET realm_id = ?, location_id = ?, name = ?, object_type = ?, state_json = ?, description = ? WHERE object_id = ?`,
                    [rid, locId, name, objType, stateJson, desc, Number(b.object_id)],
                );
                return res.json({ ok: true, object_id: Number(b.object_id) });
            }
            const [ins] = await db.query(
                `INSERT INTO world_objects (realm_id, location_id, name, object_type, state_json, description) VALUES (?, ?, ?, ?, ?, ?)`,
                [rid, locId, name, objType, stateJson, desc],
            );
            res.json({ ok: true, object_id: ins.insertId });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    const SPACE_CATEGORY_CATALOG = {
        living_lounge: [
            { name: 'Hearthstone Fireplace', object_type: 'fixture', state: { is_locked: false, is_open: false, is_lit: true }, description: 'Stone hearth fireplace anchoring the main lounge seating area.', requiresAny: ['hearth', 'fireplace', 'great room', 'lounge', 'lodge', 'living', 'solarium', 'deerfly', 'house'] },
            { name: 'Timber & Leather Lounge Sofa', object_type: 'furniture', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Deep-cushioned leather sofa facing the room center.' },
            { name: 'Heavy Oak Coffee Table', object_type: 'furniture', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Solid oak low table for drinks, trays, and field notes.' },
            { name: 'Brass Floor Lamp', object_type: 'fixture', state: { is_locked: false, is_open: false, is_lit: true }, description: 'Warm-toned standing brass lamp casting amber room light.' },
        ],
        dining_kitchen: [
            { name: 'Long Cedar Dining Table', object_type: 'furniture', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Hand-finished timber dining table for shared meals.' },
            { name: 'Prep Island & Butcher Block', object_type: 'furniture', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Central prep counter with utensils and serving boards.' },
            { name: 'Cast-Iron Range & Hearth', object_type: 'fixture', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Heavy range and oven station for hot meal service.' },
            { name: 'Walk-In Pantry Door', object_type: 'container', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Provisioned dry-goods and cold-storage pantry.' },
        ],
        bedroom_suite: [
            { name: 'King Four-Poster Timber Bed', object_type: 'furniture', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Heavy timber bed dressed in layered linen and wool throws.' },
            { name: 'Cedar Wardrobe & Armoire', object_type: 'container', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Tall cedar wardrobe for garments, robes, and personal effects.' },
            { name: 'Bedside Reading Lamps', object_type: 'fixture', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Paired warm bedside lamps flanking the headboard.' },
            { name: 'Writing Desk & Vanity', object_type: 'furniture', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Compact suite desk with mirror and stationery drawer.' },
        ],
        study_sanctuary: [
            { name: 'Mahogany Ledger Desk', object_type: 'furniture', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Structured desk for logs, dossiers, and quiet correspondence.' },
            { name: 'Archive Shelf & Cabinet', object_type: 'container', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Floor-to-ceiling shelving holding bound volumes and records.' },
            { name: 'Brass Task Lamp', object_type: 'fixture', state: { is_locked: false, is_open: false, is_lit: true }, description: 'Focused brass desk lamp for evening reading.' },
            { name: 'High-Back Reading Armchair', object_type: 'furniture', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Upholstered armchair angled toward the light.' },
        ],
        bath_spa: [
            { name: 'Deep Soaking Tub', object_type: 'fixture', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Oversized stone or copper soaking tub with brass fixtures.' },
            { name: 'Cedar Sauna Bench', object_type: 'furniture', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Slatted aromatic cedar bench for steam and heat recovery.' },
            { name: 'Heated Towel Rack', object_type: 'fixture', state: { is_locked: false, is_open: false, is_lit: true }, description: 'Warm brass rack stocked with heavy bath linens.' },
            { name: 'Frosted Vanity Cabinet', object_type: 'container', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Mirrored cabinet holding bath oils, salts, and toiletries.' },
        ],
        entry_billet: [
            { name: 'Heavy Timber Entry Door', object_type: 'fixture', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Reinforced timber entry door with brass deadbolt.' },
            { name: 'Coat, Boot & Gear Rack', object_type: 'furniture', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Wall-mounted hooks and boot bench for outdoor gear.' },
            { name: 'Key & Dispatch Cabinet', object_type: 'container', state: { is_locked: true, is_open: false, is_lit: false }, description: 'Locked wall cabinet storing spare keys and arrival logs.' },
            { name: 'Cast-Iron Wall Sconce', object_type: 'fixture', state: { is_locked: false, is_open: false, is_lit: true }, description: 'Entryway sconce illuminating the threshold.' },
        ],
        outdoor_grounds: [
            { name: 'Timber Dock & Mooring Cleats', object_type: 'fixture', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Weathered shoreline dock with iron mooring cleats.', requiresAny: ['lake', 'beach', 'dock', 'water', 'shore', 'peninsula', 'boathouse'] },
            { name: 'Stone Firepit Ring', object_type: 'fixture', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Circular granite firepit set into the clearing.', requiresAny: ['lake', 'beach', 'courtyard', 'garden', 'grounds', 'deck', 'patio', 'fire', 'clearing', 'lodge'] },
            { name: 'Cedar Adirondack Chairs', object_type: 'furniture', state: { is_locked: false, is_open: false, is_lit: false }, description: 'Pair of weathered cedar chairs angled toward the view.' },
            { name: 'Trailhead Lantern Post', object_type: 'fixture', state: { is_locked: false, is_open: false, is_lit: true }, description: 'Timber post lantern marking the footpath edge.' },
        ],
    };

    function classifySpaceCategory(combinedText) {
        const t = String(combinedText || '').toLowerCase();
        if (/\b(bath|spa|sauna|soak|tub|shower|steam|sensory)\b/.test(t)) return 'bath_spa';
        if (/\b(kitchen|dining|pantry|bistro|galley|larder|banquet|bar)\b/.test(t)) return 'dining_kitchen';
        if (/\b(suite|bedroom|nursery|loft|bunk|quarters|sleeping|master|bed)\b/.test(t)) return 'bedroom_suite';
        if (/\b(study|library|office|parlor|sanctuary|nook|vault|server|etiquette|observatory|solarium|lab)\b/.test(t)) return 'study_sanctuary';
        if (/\b(mudroom|entry|foyer|billet|lobby|reception|staff wing|security|garage|workshop|outfitters)\b/.test(t)) return 'entry_billet';
        if (/\b(lake|beach|dock|courtyard|garden|trail|footpath|woods|forest|deck|patio|porch|grounds|exterior|boathouse|peninsula)\b/.test(t)) return 'outdoor_grounds';
        if (/\b(great room|lounge|living|hall|salon|common|hearth|main lodge|deerfly|house)\b/.test(t)) return 'living_lounge';
        return null;
    }

    router.post('/objects/seed-by-category', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint74Schema(db);
            const b = req.body || {};
            const matchedRealm = b.realm_id ? await resolveDirectorRealm(db, String(b.realm_id)) : null;
            const rid = matchedRealm ? Number(matchedRealm.realm_id) : (Number(b.realm_id) || 1);
            const dryRun = Boolean(b.dry_run);
            const locFilterIds = Array.isArray(b.location_ids) && b.location_ids.length
                ? new Set(b.location_ids.map(Number).filter(Number.isFinite))
                : null;

            const [[realmRow]] = await db.query(`SELECT realm_id, realm_slug, realm_name FROM realms WHERE realm_id = ? LIMIT 1`, [rid]);
            const realmSlug = String(realmRow?.realm_slug || '').toLowerCase();
            const realmName = String(realmRow?.realm_name || '').toLowerCase();

            // Resolve shared spatial image folder
            const sharedBase = SHARED_SPATIAL_IMG_DIR;
            let folderName = b.folder_filter ? String(b.folder_filter).trim() : '';
            if (!folderName) {
                if (realmSlug.includes('baker') || realmName.includes('baker')) folderName = 'Baker_Lake';
                else if (realmSlug.includes('thorne') || realmName.includes('thorne')) folderName = 'Thorne_Estate';
            }
            const renderFiles = [];
            const scanDir = folderName ? path.join(sharedBase, folderName) : sharedBase;
            try {
                if (fs.existsSync(scanDir)) {
                    for (const entry of fs.readdirSync(scanDir, { withFileTypes: true })) {
                        if (entry.isFile() && /\.(jpe?g|png|webp|gif)$/i.test(entry.name)) {
                            const stem = entry.name.replace(/\.[^.]+$/, '').toLowerCase();
                            renderFiles.push({ filename: entry.name, stem });
                        }
                    }
                }
            } catch { /* ignore fs scan errors */ }

            const [locEntities] = await db.query(
                `SELECT entity_id, display_name, slug FROM entities WHERE entity_type = 'location' AND (home_realm_id = ? OR home_realm_id IS NULL) ORDER BY display_name ASC`,
                [rid],
            );
            const [loreFrags] = await db.query(
                `SELECT fragment_id, title, content, map_bg_url FROM lore_fragments WHERE realm_id = ? AND is_active = 1 AND is_archived_arc = 0 AND fragment_type IN ('location', 'world_lore')`,
                [rid],
            );
            const [existingObjs] = await db.query(
                `SELECT location_id, name FROM world_objects WHERE realm_id = ?`,
                [rid],
            );
            const existingSet = new Set(existingObjs.map(o => `${Number(o.location_id)}::${String(o.name || '').trim().toLowerCase()}`));

            const planned = [];
            const skippedDuplicates = [];
            const unclassified = [];

            for (const loc of locEntities) {
                const locId = Number(loc.entity_id);
                if (locFilterIds && !locFilterIds.has(locId)) continue;
                const locName = String(loc.display_name || '').trim();
                const locLc = locName.toLowerCase();

                const frag = loreFrags.find(f => String(f.title || '').trim().toLowerCase() === locLc)
                    || loreFrags.find(f => {
                        const t = String(f.title || '').trim().toLowerCase();
                        return t.length >= 4 && (t.includes(locLc) || locLc.includes(t));
                    })
                    || null;

                const renderMatch = renderFiles.find(rf => rf.stem === locLc || (rf.stem.length >= 4 && (rf.stem.includes(locLc) || locLc.includes(rf.stem)))) || null;
                const combinedText = [locName, frag?.title || '', frag?.content || '', renderMatch?.stem || ''].join(' ');
                const category = classifySpaceCategory(combinedText);

                if (!category || !SPACE_CATEGORY_CATALOG[category]) {
                    unclassified.push({ location_id: locId, location_name: locName });
                    continue;
                }

                const combinedLc = combinedText.toLowerCase();
                for (const tpl of SPACE_CATEGORY_CATALOG[category]) {
                    if (Array.isArray(tpl.requiresAny) && !tpl.requiresAny.some(kw => combinedLc.includes(kw))) {
                        continue;
                    }
                    const key = `${locId}::${tpl.name.toLowerCase()}`;
                    if (existingSet.has(key)) {
                        skippedDuplicates.push({ location_id: locId, location_name: locName, name: tpl.name });
                        continue;
                    }
                    existingSet.add(key);
                    planned.push({
                        realm_id: rid,
                        location_id: locId,
                        location_name: locName,
                        category,
                        matched_render: renderMatch?.filename || null,
                        matched_lore_id: frag ? Number(frag.fragment_id) : null,
                        name: tpl.name,
                        object_type: tpl.object_type,
                        state_json: JSON.stringify(tpl.state),
                        description: tpl.description.slice(0, 255),
                    });
                }
            }

            let inserted = 0;
            if (!dryRun && planned.length > 0) {
                for (const item of planned) {
                    await db.query(
                        `INSERT INTO world_objects (realm_id, location_id, name, object_type, state_json, description) VALUES (?, ?, ?, ?, ?, ?)`,
                        [item.realm_id, item.location_id, item.name, item.object_type, item.state_json, item.description],
                    );
                    inserted++;
                }
            }

            res.json({
                ok: true,
                dry_run: dryRun,
                realm_id: rid,
                folder_scanned: folderName || null,
                render_count: renderFiles.length,
                planned_count: planned.length,
                inserted,
                skipped_duplicates: skippedDuplicates.length,
                unclassified_count: unclassified.length,
                planned: dryRun ? planned : undefined,
                unclassified: dryRun ? unclassified : undefined,
            });
        } catch (err) {
            console.error('[nexcore] POST /objects/seed-by-category error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.delete('/objects/:objectId', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint74Schema(db);
            await db.query(`DELETE FROM world_objects WHERE object_id = ?`, [Number(req.params.objectId)]);
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/triggers', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint74Schema(db);
            const rawRealm = String(req.query.realm_id || '1').trim();
            const matched = rawRealm !== 'all' ? await resolveDirectorRealm(db, rawRealm) : null;
            const rid = matched ? Number(matched.realm_id) : (rawRealm === 'all' ? null : (Number(rawRealm) || 1));
            const where = rid ? 'WHERE wt.realm_id = ?' : '';
            const params = rid ? [rid] : [];
            const [triggers] = await db.query(
                `SELECT wt.*, loc.display_name AS location_name
                 FROM world_triggers wt
                 LEFT JOIN entities loc ON loc.entity_id = wt.location_id
                 ${where}
                 ORDER BY wt.trigger_id DESC`,
                params,
            );
            res.json({ ok: true, triggers });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/triggers', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint74Schema(db);
            const b = req.body || {};
            const matched = b.realm_id ? await resolveDirectorRealm(db, String(b.realm_id)) : null;
            const rid = matched ? Number(matched.realm_id) : (Number(b.realm_id) || 1);
            const name = String(b.trigger_name || '').trim().slice(0, 128);
            if (!name) return res.status(400).json({ ok: false, error: 'trigger_name is required' });
            const locId = b.location_id ? Number(b.location_id) : null;
            const cType = String(b.condition_type || 'on_enter_location').trim().slice(0, 48);
            const cVal = b.condition_value ? String(b.condition_value).trim().slice(0, 255) : null;
            const aType = String(b.action_type || 'inject_director_note').trim().slice(0, 48);
            const aPay = b.action_payload ? String(b.action_payload).trim() : null;
            const oneShot = b.one_shot === false || b.one_shot === 0 ? 0 : 1;
            const isActive = b.is_active === false || b.is_active === 0 ? 0 : 1;

            const [ins] = await db.query(
                `INSERT INTO world_triggers (realm_id, location_id, trigger_name, condition_type, condition_value, action_type, action_payload, one_shot, is_active)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [rid, locId, name, cType, cVal, aType, aPay, oneShot, isActive],
            );
            res.json({ ok: true, trigger_id: ins.insertId });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.delete('/triggers/:triggerId', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint74Schema(db);
            await db.query(`DELETE FROM world_triggers WHERE trigger_id = ?`, [Number(req.params.triggerId)]);
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/agendas', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint74Schema(db);
            const conds = [];
            const params = [];
            if (req.query.realm_id && req.query.realm_id !== 'all') {
                const matched = await resolveDirectorRealm(db, String(req.query.realm_id));
                const rid = matched ? Number(matched.realm_id) : Number(req.query.realm_id);
                if (rid) { conds.push('ca.realm_id = ?'); params.push(rid); }
            }
            if (req.query.entity_id) {
                conds.push('ca.entity_id = ?');
                params.push(Number(req.query.entity_id));
            }
            const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
            const [agendas] = await db.query(
                `SELECT ca.*, e.display_name AS character_name, loc.display_name AS target_location_name
                 FROM character_agendas ca
                 LEFT JOIN entities e ON e.entity_id = ca.entity_id
                 LEFT JOIN entities loc ON loc.entity_id = ca.target_location_id
                 ${where}
                 ORDER BY ca.agenda_id DESC`,
                params,
            );
            res.json({ ok: true, agendas });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/agendas', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint74Schema(db);
            const b = req.body || {};
            const entityId = Number(b.entity_id);
            const goal = String(b.goal_title || '').trim().slice(0, 160);
            if (!entityId || !goal) return res.status(400).json({ ok: false, error: 'entity_id and goal_title are required' });
            const matched = b.realm_id ? await resolveDirectorRealm(db, String(b.realm_id)) : null;
            const rid = matched ? Number(matched.realm_id) : (Number(b.realm_id) || 1);
            const phase = ['observing', 'maneuvering', 'executing', 'cooldown', 'completed'].includes(String(b.phase))
                ? String(b.phase) : 'observing';
            const targetLocId = b.target_location_id ? Number(b.target_location_id) : null;
            const bpm = Math.max(50, Math.min(200, Number(b.somatic_escalation_bpm) || 115));
            const stealth = b.stealth_mode ? 1 : 0;
            const notes = b.progress_notes ? String(b.progress_notes).trim().slice(0, 255) : null;

            if (b.agenda_id) {
                await db.query(
                    `UPDATE character_agendas SET goal_title = ?, phase = ?, target_location_id = ?, somatic_escalation_bpm = ?, stealth_mode = ?, progress_notes = ? WHERE agenda_id = ?`,
                    [goal, phase, targetLocId, bpm, stealth, notes, Number(b.agenda_id)],
                );
                return res.json({ ok: true, agenda_id: Number(b.agenda_id) });
            }
            const [ins] = await db.query(
                `INSERT INTO character_agendas (entity_id, realm_id, goal_title, phase, target_location_id, somatic_escalation_bpm, stealth_mode, progress_notes)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [entityId, rid, goal, phase, targetLocId, bpm, stealth, notes],
            );
            res.json({ ok: true, agenda_id: ins.insertId });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.delete('/agendas/:agendaId', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint74Schema(db);
            await db.query(`DELETE FROM character_agendas WHERE agenda_id = ?`, [Number(req.params.agendaId)]);
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/simulation/tick', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint74Schema(db);
            await ensureSprint73Schema(db);
            const rawRealm = String(req.body?.realm_id || req.body?.realm || '1').trim();
            const matched = rawRealm !== 'all' ? await resolveDirectorRealm(db, rawRealm) : null;
            const rid = matched ? Number(matched.realm_id) : (Number(rawRealm) || 1);
            const activeSet = new Set((Array.isArray(req.body?.activeCharacters) ? req.body.activeCharacters : []).map(n => String(n || '').toLowerCase().trim()));

            const [agendas] = await db.query(
                `SELECT ca.*, e.display_name, e.entity_id
                 FROM character_agendas ca
                 JOIN entities e ON e.entity_id = ca.entity_id
                 WHERE ca.realm_id = ? AND ca.phase IN ('observing', 'maneuvering', 'executing')
                 ORDER BY ca.updated_at ASC LIMIT 12`,
                [rid],
            );

            let advancedCount = 0;
            let movedCount = 0;
            const updates = [];

            await ensureSprint83Schema(db);
            for (const ag of agendas) {
                if (activeSet.has(String(ag.display_name || '').toLowerCase())) continue; // off-stage characters only
                const [lfRows] = await db.query(`SELECT locked_fields_json FROM entities WHERE entity_id = ? LIMIT 1`, [ag.entity_id]);
                const agLocks = parseLockedFields(lfRows[0]?.locked_fields_json);
                if (isFieldLocked(agLocks, 'agenda')) continue;

                let nextPhase = ag.phase;
                if (ag.phase === 'observing') nextPhase = 'maneuvering';
                else if (ag.phase === 'maneuvering') nextPhase = 'executing';

                // Check off-stage somatic threshold
                const [somRows] = await db.query(
                    `SELECT estimated_bpm FROM character_somatic_history WHERE entity_id = ? ORDER BY somatic_id DESC LIMIT 1`,
                    [ag.entity_id],
                );
                const curBpm = Number(somRows[0]?.estimated_bpm || 72);
                const escalated = curBpm >= Number(ag.somatic_escalation_bpm || 115);

                // Move along valid location_edges toward target_location_id if maneuvering
                if (ag.target_location_id && !isFieldLocked(agLocks, 'location')) {
                    const [locRows] = await db.query(
                        `SELECT object_entity_id FROM entity_relationships WHERE subject_entity_id = ? AND predicate = 'currently_located_in' LIMIT 1`,
                        [ag.entity_id],
                    );
                    const curLocId = locRows[0]?.object_entity_id ? Number(locRows[0].object_entity_id) : null;
                    if (curLocId && curLocId !== Number(ag.target_location_id)) {
                        const [edges] = await db.query(
                            `SELECT from_location_id, to_location_id FROM location_edges
                             WHERE realm_id = ? AND is_locked = 0
                               AND ((from_location_id = ? AND to_location_id = ?) OR (bidirectional = 1 AND to_location_id = ? AND from_location_id = ?)
                                    OR from_location_id = ? OR (bidirectional = 1 AND to_location_id = ?))
                             LIMIT 5`,
                            [rid, curLocId, ag.target_location_id, curLocId, ag.target_location_id, curLocId, curLocId],
                        );
                        if (edges.length > 0) {
                            const direct = edges.find(ed => Number(ed.from_location_id) === Number(ag.target_location_id) || Number(ed.to_location_id) === Number(ag.target_location_id));
                            const chosen = direct || edges[0];
                            const nextLocId = Number(chosen.from_location_id) === curLocId ? Number(chosen.to_location_id) : Number(chosen.from_location_id);
                            if (nextLocId && nextLocId !== curLocId) {
                                await db.query(`DELETE FROM entity_relationships WHERE subject_entity_id = ? AND predicate = 'currently_located_in'`, [ag.entity_id]);
                                await db.query(
                                    `INSERT INTO entity_relationships (subject_entity_id, predicate, object_entity_id, notes) VALUES (?, 'currently_located_in', ?, ?)`,
                                    [ag.entity_id, nextLocId, ag.stealth_mode ? 'Stealth movement' : null],
                                );
                                movedCount++;
                            }
                        }
                    }
                }

                await db.query(`UPDATE character_agendas SET phase = ? WHERE agenda_id = ?`, [nextPhase, ag.agenda_id]);
                advancedCount++;
                updates.push({ agenda_id: ag.agenda_id, character: ag.display_name, from: ag.phase, to: nextPhase, escalated });
            }

            let aiSummary = null;
            if (req.body?.useFlashSummary && updates.length > 0) {
                aiSummary = await callFlashLiteWithBackoff(
                    `Summarize in 1-2 sentences these off-stage NPC agenda shifts: ${JSON.stringify(updates)}`,
                    180,
                );
            }

            res.json({ ok: true, realm_id: rid, advancedCount, movedCount, updates, aiSummary });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    let lastQueryTelemetry = {
        timestamp: null,
        realmId: 1,
        budgetCap: 8000,
        totalTokens: 0,
        sections: {
            environment: 0,
            roomProps: 0,
            triggers: 0,
            somaticHud: 0,
            attire: 0,
            locationAndRoster: 0,
            agendas: 0,
            loreFragments: 0,
        },
    };

    const DEFAULT_NEXCORE_CONFIG = {
        providerPreset: 'google_gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
        apiKey: '',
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
        pacingNudgesEnabled: false,
        pacingTurnThreshold: 6,
        pacingStyle: 'balanced',
    };

    async function ensureDefaultRealm(connOrDb, requestedSlugOrId = null) {
        const [realms] = await connOrDb.query('SELECT realm_id, realm_slug, realm_name FROM realms ORDER BY realm_id ASC');
        if (realms.length === 0) {
            let worldName = 'Default World';
            try {
                const cfg = await getNexcoreConfig(connOrDb);
                if (cfg?.defaultWorldName) worldName = String(cfg.defaultWorldName).trim() || 'Default World';
            } catch { /* ignore */ }
            const [ins] = await connOrDb.query(
                `INSERT INTO realms (realm_slug, realm_name, description, is_active) VALUES ('default_world', ?, 'Primary active world realm', 1)`,
                [worldName],
            );
            const rid = Number(ins.insertId);
            try {
                await ensureSprint73Schema(connOrDb);
                await connOrDb.query(
                    `INSERT IGNORE INTO realm_environment (realm_id, in_world_datetime, time_of_day, weather_summary, temperature_c, ambient_lighting, minutes_per_turn)
                     VALUES (?, '2026-10-18 19:30:00', 'evening', 'Clear & Crisp', 16, 'Warm interior lamplight', 5)`,
                    [rid],
                );
            } catch { /* ignore */ }
            return rid;
        }
        if (requestedSlugOrId) {
            const raw = String(requestedSlugOrId).trim().toLowerCase();
            const found = realms.find(r => String(r.realm_id) === raw || String(r.realm_slug || '').toLowerCase() === raw);
            if (found) return Number(found.realm_id);
        }
        return Number(realms[0].realm_id);
    }
    let cachedNexcoreConfig = null;
    let cachedNexcoreConfigAt = 0;

    async function getNexcoreConfig(db) {
        if (cachedNexcoreConfig && (Date.now() - cachedNexcoreConfigAt) < 30000) {
            return cachedNexcoreConfig;
        }
        await ensureLoreSettingsTable(db);
        const [rows] = await db.query(
            `SELECT setting_value FROM lore_settings WHERE setting_key = 'nexcore_general_config' LIMIT 1`,
        );
        let parsed = {};
        if (rows.length > 0) {
            try { parsed = JSON.parse(rows[0].setting_value || '{}'); } catch { parsed = {}; }
        }
        cachedNexcoreConfig = { ...DEFAULT_NEXCORE_CONFIG, ...parsed };
        cachedNexcoreConfigAt = Date.now();
        return cachedNexcoreConfig;
    }

    function maskNexcoreConfig(cfg) {
        const key = String(cfg?.apiKey || '');
        return {
            ...cfg,
            apiKey: '',
            hasApiKey: Boolean(key),
            apiKeyMasked: key ? `••••${key.slice(-4)}` : '',
        };
    }

    async function callWorkerLLM(db, taskType, prompt, options = {}) {
        const startedAt = Date.now();
        const cfg = await getNexcoreConfig(db);
        const providerRaw = String(options.overrideProvider || cfg.providerPreset || 'google_gemini').toLowerCase();
        const provider = (providerRaw === 'openai' || providerRaw === 'openai_compatible')
            ? 'openai_compatible'
            : (providerRaw === 'st_active' ? 'st_active' : 'google_gemini');

        const modelMap = {
            distill: cfg.distillModel || 'gemini-2.5-flash',
            attire_delta: cfg.attireSimModel || 'gemini-2.5-flash-lite',
            simulation_tick: cfg.attireSimModel || 'gemini-2.5-flash-lite',
            boutique_polish: cfg.polishModel || cfg.distillModel || 'gemini-2.5-flash',
            config_test: cfg.attireSimModel || cfg.distillModel || 'gemini-2.5-flash-lite',
        };
        const model = String(options.overrideModel || modelMap[taskType] || cfg.distillModel || 'gemini-2.5-flash').trim();
        const baseUrl = String(options.overrideBaseUrl || cfg.baseUrl || (provider === 'openai_compatible' ? 'http://127.0.0.1:8080/v1' : 'https://generativelanguage.googleapis.com')).replace(/\/+$/, '');
        const apiKey = String(options.overrideApiKey || cfg.apiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.OPENAI_API_KEY || '').trim();
        const sysPrompt = String(options.systemPrompt || 'You are a concise RPG assistant.');
        const temperature = options.temperature ?? 0.2;
        const maxTokens = Math.max(8, Math.min(8192, Number(options.maxOutputTokens || 512)));
        const responseMimeType = options.responseMimeType || null;
        const req = options.req || null;

        const doFetchWithBackoff = async (url, init) => {
            let lastResp = null;
            for (let attempt = 0; attempt < 2; attempt++) {
                lastResp = await fetch(url, init);
                if (lastResp.ok) return lastResp;
                if ((lastResp.status === 429 || lastResp.status === 503) && attempt === 0) {
                    const jitterMs = 1500 + Math.floor(Math.random() * 1500);
                    await new Promise(r => setTimeout(r, jitterMs));
                    continue;
                }
                return lastResp;
            }
            return lastResp;
        };

        const logTelemetry = (ok, status, textOut, errMsg = null) => {
            try {
                if (vertexWireDebugEnabled) {
                    writeVertexWireLogEntry({
                        timestamp: new Date().toISOString(),
                        callerSource: `nexcore-worker:${taskType}`,
                        provider,
                        model,
                        status,
                        ok,
                        latencyMs: Date.now() - startedAt,
                        responsePreview: String(textOut || errMsg || '').slice(0, 240),
                    });
                }
            } catch { /* non-fatal */ }
        };

        try {
            if (provider === 'openai_compatible') {
                const headers = { 'Content-Type': 'application/json' };
                if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
                const resp = await doFetchWithBackoff(`${baseUrl}/chat/completions`, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({
                        model,
                        messages: [
                            { role: 'system', content: sysPrompt },
                            { role: 'user', content: String(prompt || '') },
                        ],
                        temperature,
                        max_tokens: maxTokens,
                    }),
                });
                const rawBody = await resp.text();
                let parsed = null;
                try { parsed = JSON.parse(rawBody); } catch { /* ignore */ }
                const text = String(parsed?.choices?.[0]?.message?.content || '').trim();
                if (!resp.ok) {
                    const errMsg = parsed?.error?.message || rawBody.slice(0, 200) || `HTTP ${resp.status}`;
                    logTelemetry(false, resp.status, '', errMsg);
                    return { ok: false, provider, model, latencyMs: Date.now() - startedAt, text: '', error: errMsg };
                }
                logTelemetry(true, resp.status, text);
                return { ok: true, provider, model, latencyMs: Date.now() - startedAt, text };
            }

            // Google Gemini REST (if API key provided) or Vertex AI fallback
            if (provider === 'google_gemini' && apiKey) {
                const isGemini25 = model.includes('2.5');
                const payload = {
                    systemInstruction: { parts: [{ text: sysPrompt }] },
                    contents: [{ role: 'user', parts: [{ text: String(prompt || '') }] }],
                    generationConfig: {
                        temperature,
                        maxOutputTokens: maxTokens,
                        ...(responseMimeType ? { responseMimeType } : {}),
                        ...(isGemini25 ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
                    },
                };
                const resp = await doFetchWithBackoff(`${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                });
                const rawBody = await resp.text();
                let parsed = null;
                try { parsed = JSON.parse(rawBody); } catch { /* ignore */ }
                const blockReason = parsed?.promptFeedback?.blockReason || parsed?.candidates?.[0]?.finishReason || '';
                if (!resp.ok) {
                    const errMsg = parsed?.error?.message || rawBody.slice(0, 200) || `HTTP ${resp.status}`;
                    logTelemetry(false, resp.status, '', errMsg);
                    return { ok: false, provider: 'google_gemini', model, latencyMs: Date.now() - startedAt, text: '', error: errMsg };
                }
                const text = String(parsed?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
                const blocked = !text && /PROHIBITED|SAFETY|BLOCK/i.test(String(blockReason));
                logTelemetry(true, resp.status, text);
                return { ok: true, provider: 'google_gemini', model, latencyMs: Date.now() - startedAt, text, blocked, blockReason };
            }

            // Vertex AI service account fallback (for google_gemini without AI Studio key, or st_active)
            let usedModel = model;
            let vx;
            try {
                vx = await callVertexOrGeminiText(req, {
                    model: usedModel,
                    systemPrompt: sysPrompt,
                    userPrompt: String(prompt || ''),
                    temperature,
                    maxOutputTokens: maxTokens,
                    responseMimeType,
                    callerSource: `nexcore-worker:${taskType}`,
                });
            } catch (vxErr) {
                if (/404|429|not found|rate-limited|unavailable|resource_exhausted/i.test(String(vxErr?.message || '')) && usedModel !== 'gemini-2.5-flash') {
                    usedModel = 'gemini-2.5-flash';
                    vx = await callVertexOrGeminiText(req, {
                        model: usedModel,
                        systemPrompt: sysPrompt,
                        userPrompt: String(prompt || ''),
                        temperature,
                        maxOutputTokens: maxTokens,
                        responseMimeType,
                        callerSource: `nexcore-worker:${taskType}`,
                    });
                } else {
                    throw vxErr;
                }
            }
            return {
                ok: true,
                provider: vx.authSource || 'vertexai',
                model: usedModel,
                latencyMs: Date.now() - startedAt,
                text: String(vx.textOut || '').trim(),
                blocked: Boolean(vx.blocked),
                blockReason: vx.blockReason || null,
            };
        } catch (err) {
            logTelemetry(false, 0, '', err.message);
            return { ok: false, provider, model, latencyMs: Date.now() - startedAt, text: '', error: err.message };
        }
    }

    // === Sprint 8.1: Centralized General Config Hub ===
    router.get('/config', async (_req, res) => {
        try {
            const db = getPool();
            const cfg = await getNexcoreConfig(db);
            res.json({ ok: true, config: maskNexcoreConfig(cfg) });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/config', async (req, res) => {
        try {
            const db = getPool();
            const prev = await getNexcoreConfig(db);
            const b = req.body || {};
            const incomingKey = typeof b.apiKey === 'string' ? b.apiKey.trim() : '';
            const nextKey = (incomingKey && !incomingKey.startsWith('••••')) ? incomingKey : prev.apiKey;
            const nextCfg = {
                providerPreset: ['google_gemini', 'openai_compatible', 'st_active'].includes(b.providerPreset) ? b.providerPreset : prev.providerPreset,
                baseUrl: String(b.baseUrl ?? prev.baseUrl).trim().slice(0, 255),
                apiKey: nextKey,
                distillModel: String(b.distillModel ?? prev.distillModel).trim().slice(0, 120) || 'gemini-2.5-flash',
                attireSimModel: String(b.attireSimModel ?? prev.attireSimModel).trim().slice(0, 120) || 'gemini-2.5-flash-lite',
                spriteModel: String(b.spriteModel ?? prev.spriteModel).trim().slice(0, 120) || 'gemini-2.5-flash-image',
                autoCommitDistill: b.autoCommitDistill !== undefined ? Boolean(b.autoCommitDistill) : prev.autoCommitDistill,
                attireDeltaEnabled: b.attireDeltaEnabled !== undefined ? Boolean(b.attireDeltaEnabled) : prev.attireDeltaEnabled,
                simTickCadence: Math.max(1, Math.min(50, Number(b.simTickCadence ?? prev.simTickCadence) || 5)),
                reviewGateMode: ['auto_commit', 'stage_for_approval', 'stage_approval'].includes(b.reviewGateMode) ? b.reviewGateMode : prev.reviewGateMode,
                defaultWorldName: String(b.defaultWorldName ?? prev.defaultWorldName ?? 'Default World').trim().slice(0, 120) || 'Default World',
                spriteStyleDefault: String(b.spriteStyleDefault ?? prev.spriteStyleDefault ?? 'Photorealistic (Candid Cinematic Portrait, natural daylight)').trim().slice(0, 240) || 'Photorealistic (Candid Cinematic Portrait, natural daylight)',
                offSiteZoneLabel: String(b.offSiteZoneLabel ?? prev.offSiteZoneLabel ?? 'Off-Site / In Transit').trim().slice(0, 120) || 'Off-Site / In Transit',
                worldGenreNote: String(b.worldGenreNote ?? prev.worldGenreNote ?? 'Grounded contemporary realism').trim().slice(0, 200),
            };
            await db.query(
                `INSERT INTO lore_settings (setting_key, setting_value) VALUES ('nexcore_general_config', ?)
                 ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
                [JSON.stringify(nextCfg)],
            );
            cachedNexcoreConfig = nextCfg;
            cachedNexcoreConfigAt = Date.now();

            // Sync defaultWorldName to MariaDB realms table
            if (nextCfg.defaultWorldName) {
                const [upd] = await db.query(
                    `UPDATE realms SET realm_name = ? WHERE realm_slug = 'default_world' OR realm_name = ?`,
                    [nextCfg.defaultWorldName, prev.defaultWorldName || 'Default World'],
                );
                if (Number(upd?.affectedRows || 0) === 0) {
                    const [storyRealms] = await db.query(
                        `SELECT realm_id FROM realms WHERE is_active = 1 AND realm_slug NOT IN ('Director_Booth', 'ALL')`,
                    );
                    if (storyRealms.length === 1) {
                        await db.query(`UPDATE realms SET realm_name = ? WHERE realm_id = ?`, [nextCfg.defaultWorldName, storyRealms[0].realm_id]);
                    }
                }
                cachedRealmsList = null;
                cachedRealmsAt = 0;
            }

            res.json({ ok: true, config: maskNexcoreConfig(nextCfg) });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/config/test', async (req, res) => {
        try {
            const db = getPool();
            const saved = await getNexcoreConfig(db);
            const b = req.body || {};
            const incomingKey = typeof b.apiKey === 'string' ? b.apiKey.trim() : '';
            const resolvedKey = (incomingKey && !incomingKey.startsWith('••••')) ? incomingKey : saved.apiKey;
            const ping = await callWorkerLLM(db, 'config_test', 'Reply with OK', {
                req,
                overrideProvider: b.providerPreset || saved.providerPreset,
                overrideBaseUrl: b.baseUrl || saved.baseUrl,
                overrideApiKey: resolvedKey,
                overrideModel: b.model || saved.attireSimModel || saved.distillModel,
                systemPrompt: 'Reply with OK.',
                temperature: 0,
                maxOutputTokens: 8,
            });
            res.json({
                ok: ping.ok,
                provider: ping.provider,
                model: ping.model,
                latencyMs: ping.latencyMs,
                replyPreview: String(ping.text || '').slice(0, 60),
                error: ping.error || null,
                message: ping.ok
                    ? `${ping.provider} • ${ping.model} • ${ping.latencyMs}ms — "${String(ping.text || 'OK').slice(0, 40)}"`
                    : (ping.error || 'Connection test failed'),
            });
        } catch (err) {
            res.json({ ok: false, status: 0, message: err.message, error: err.message });
        }
    });

    router.post('/boutique/polish', async (req, res) => {
        try {
            const db = getPool();
            const b = req.body || {};
            const prompt = String(b.prompt || '').trim();
            if (!prompt) return res.status(400).json({ ok: false, error: 'prompt is required' });
            const workerRes = await callWorkerLLM(db, 'boutique_polish', prompt, {
                req,
                systemPrompt: String(b.systemPrompt || 'Polish outfit drafts into sensory-rich RPG attire blocks (~90-140 words).'),
                overrideModel: b.overrideModel && b.overrideModel !== 'default' ? b.overrideModel : undefined,
                overrideProvider: b.overrideProvider || undefined,
                overrideBaseUrl: b.overrideBaseUrl || undefined,
                temperature: 0.4,
                maxOutputTokens: 420,
            });
            if (!workerRes.ok) {
                return res.status(502).json({ ok: false, error: workerRes.error || 'Polish worker failed' });
            }
            res.json({
                ok: true,
                polished: workerRes.text,
                provider: workerRes.provider,
                model: workerRes.model,
                latencyMs: workerRes.latencyMs,
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    async function runSchemaBootstrap(db) {
        const driver = detectDbDriver();
        let tablesVerified = 0;
        if (driver === 'mariadb') {
            const schemaPath = path.join(__dirname, 'schema.sql');
            if (fs.existsSync(schemaPath)) {
                const rawSql = fs.readFileSync(schemaPath, 'utf8');
                const statements = rawSql
                    .split(/;\s*\r?\n/)
                    .map(s => s.replace(/^--.*$/gm, '').trim())
                    .filter(Boolean);
                const conn = await db.getConnection();
                try {
                    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
                    for (const stmt of statements) {
                        await conn.query(stmt);
                    }
                    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
                } finally {
                    conn.release();
                }
            }
            const [tbls] = await db.query('SHOW TABLES');
            tablesVerified = tbls.length;
        } else {
            const [tbls] = await db.query("SELECT name FROM sqlite_master WHERE type='table'");
            tablesVerified = tbls.length;
        }
        await ensureLoreSettingsTable(db);
        await ensureSprint73Schema(db);
        await ensureSprint74Schema(db);
        await ensureSprint83Schema(db);
        await ensureDefaultRealm(db);
        return { driver, tablesVerified };
    }

    // Cold-boot auto-bootstrap when database has 0 tables
    (async () => {
        try {
            const db = getPool();
            const driver = detectDbDriver();
            const [tbls] = driver === 'mariadb'
                ? await db.query('SHOW TABLES')
                : await db.query("SELECT name FROM sqlite_master WHERE type='table'");
            if (!Array.isArray(tbls) || tbls.length === 0) {
                const info = await runSchemaBootstrap(db);
                console.log(`[nexcore] Cold-booted empty database (${info.driver}, ${info.tablesVerified} tables)`);
            } else {
                await ensureDefaultRealm(db);
            }
        } catch (err) {
            console.error('[nexcore] Startup auto-bootstrap error:', err.message);
        }
    })();

    router.post('/config/repair-schema', async (_req, res) => {
        try {
            const db = getPool();
            const info = await runSchemaBootstrap(db);
            res.json({
                ok: true,
                driver: info.driver,
                tablesVerified: info.tablesVerified,
                message: `NexCore schema verified (${info.driver}, ${info.tablesVerified} tables).`,
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/telemetry/tokens', (_req, res) => {
        res.json({ ok: true, ...lastQueryTelemetry });
    });

    const handleExportLorebook = async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint74Schema(db);
            const rawRealm = String(req.params.realmId || req.query.realm_id || '1').trim();
            const matched = rawRealm !== 'all' ? await resolveDirectorRealm(db, rawRealm) : null;
            const rid = matched ? Number(matched.realm_id) : (rawRealm === 'all' ? null : (Number(rawRealm) || 1));
            const realmSlug = matched?.realm_slug || (rid ? `realm_${rid}` : 'all_realms');

            const entries = {};
            let uid = 0;
            const pushEntry = ({ key = [], comment = '', content = '', constant = false, order = 100, disable = false, extensions = undefined }) => {
                const entryObj = {
                    uid,
                    key: Array.isArray(key) ? key : [String(key)].filter(Boolean),
                    keysecondary: [],
                    comment: String(comment || ''),
                    content: String(content || ''),
                    constant: Boolean(constant),
                    selective: true,
                    order: Number(order || 100),
                    position: 0,
                    disable: Boolean(disable),
                };
                if (extensions && typeof extensions === 'object') {
                    entryObj.extensions = extensions;
                }
                entries[String(uid)] = entryObj;
                uid++;
            };

            // 1. Canonical Locations
            const [locRows] = await db.query(
                `SELECT display_name, summary FROM entities WHERE entity_type = 'location' ${rid ? 'AND (home_realm_id = ? OR home_realm_id IS NULL)' : ''} ORDER BY display_name ASC`,
                rid ? [rid] : [],
            );
            for (const l of locRows) {
                pushEntry({
                    key: [l.display_name],
                    comment: `Location: ${l.display_name}`,
                    content: `[Location: ${l.display_name}]${l.summary ? `
${l.summary}` : ''}`,
                    constant: false,
                    order: 200,
                });
            }

            // 2. Characters
            const [charRows] = await db.query(
                `SELECT display_name, summary, card_description, card_personality FROM entities WHERE entity_type = 'character' ${rid ? 'AND home_realm_id = ?' : ''} ORDER BY display_name ASC`,
                rid ? [rid] : [],
            );
            for (const c of charRows) {
                const desc = c.card_description || c.summary || '';
                const pers = c.card_personality ? `
Personality: ${c.card_personality}` : '';
                pushEntry({
                    key: [c.display_name],
                    comment: `Character: ${c.display_name}`,
                    content: `${desc}${pers}`.trim() || c.display_name,
                    constant: false,
                    order: 150,
                });
            }

            // 3. Persistent Room Objects
            const [objRows] = await db.query(
                `SELECT wo.name, wo.object_type, wo.description, wo.state_json, loc.display_name AS loc_name
                 FROM world_objects wo
                 LEFT JOIN entities loc ON loc.entity_id = wo.location_id
                 ${rid ? 'WHERE wo.realm_id = ?' : ''}
                 ORDER BY wo.object_id ASC`,
                rid ? [rid] : [],
            );
            for (const o of objRows) {
                pushEntry({
                    key: [o.name, o.loc_name].filter(Boolean),
                    comment: `Prop: ${o.name}${o.loc_name ? ` (${o.loc_name})` : ''}`,
                    content: `[Room Prop — ${o.loc_name || 'Room'}: ${o.name} (${o.object_type})]${o.description ? ` ${o.description}` : ''}`,
                    constant: false,
                    order: 120,
                });
            }

            // 4. Active Lore Fragments (with lossless spatial extensions.world_info)
            await ensureSprint83Schema(db);
            const whereFrag = rid ? 'WHERE is_active = 1 AND is_archived_arc = 0 AND realm_id = ?' : 'WHERE is_active = 1 AND is_archived_arc = 0';
            const [fragRows] = await db.query(
                `SELECT fragment_id, parent_id, title, content, trigger_keys, priority, is_constant, is_enabled,
                        pos_x, pos_y, pos_z, map_scale, show_on_map, fragment_type
                 FROM lore_fragments ${whereFrag} ORDER BY fragment_id ASC`,
                rid ? [rid] : [],
            );
            const fragIdToUid = new Map();
            let nextFragUid = uid;
            for (const r of fragRows) {
                fragIdToUid.set(Number(r.fragment_id), nextFragUid++);
            }
            for (const r of fragRows) {
                let keys = [];
                try { keys = r.trigger_keys ? JSON.parse(r.trigger_keys) : []; } catch { keys = []; }
                const pUid = (r.parent_id && fragIdToUid.has(Number(r.parent_id)))
                    ? fragIdToUid.get(Number(r.parent_id))
                    : null;
                pushEntry({
                    key: Array.isArray(keys) ? keys : [],
                    comment: r.title || `Fragment #${r.fragment_id}`,
                    content: r.content || '',
                    constant: Boolean(r.is_constant),
                    order: Number(r.priority || 100),
                    disable: !Boolean(r.is_enabled),
                    extensions: {
                        world_info: {
                            pos_x: Number(r.pos_x || 0),
                            pos_y: Number(r.pos_y || 0),
                            pos_z: Number(r.pos_z || 0),
                            parent_uid: pUid,
                            map_scale: r.map_scale || 'region',
                            show_on_map: Number(r.show_on_map ?? 1),
                            fragment_type: r.fragment_type || 'world_lore',
                        },
                    },
                });
            }

            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Content-Disposition', `attachment; filename="${realmSlug}_nexcore_lorebook.json"`);
            res.send(JSON.stringify({ entries }, null, 2));
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    };

    router.get('/config/export-lorebook', handleExportLorebook);
    router.get('/realm/:realmId/export-lorebook', handleExportLorebook);
    router.get('/lorebook/export', handleExportLorebook);

    const NON_SPATIAL_PATTERNS = [
        /\bstyle\s*guide\b/i,
        /\bweather\b/i,
        /\broutine\b/i,
        /\bcensus\b/i,
        /\bsecurity\s*matrix\b/i,
        /\bruleset\b/i,
        /\bdirective\b/i,
        /\bglossary\b/i,
    ];
    function isNonSpatialLoreEntry(title, keys = []) {
        const hay = [title, ...(Array.isArray(keys) ? keys : [])].join(' ');
        return NON_SPATIAL_PATTERNS.some(rx => rx.test(hay));
    }

    router.post('/fragments/import-card-book', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint83Schema(db);
            const b = req.body || {};
            const charName = String(b.character_name || '').trim();
            const rawEntries = Array.isArray(b.entries)
                ? b.entries
                : (b.entries && typeof b.entries === 'object' ? Object.values(b.entries) : []);
            if (!charName) return res.status(400).json({ ok: false, error: 'character_name is required' });
            if (!rawEntries.length) return res.status(400).json({ ok: false, error: 'entries array is required' });

            const dryRun = b.dry_run === true;

            // Resolve character entity (exact display_name match) -> realm_id & character_key
            const [entRows] = await db.query(
                `SELECT entity_id, home_realm_id, character_key, display_name
                 FROM entities
                 WHERE entity_type = 'character' AND LOWER(display_name) = LOWER(?)
                 ORDER BY entity_id ASC LIMIT 1`,
                [charName],
            );
            const ent = entRows[0] || null;
            let rid = b.realm_id ? Number(b.realm_id) : (ent?.home_realm_id ? Number(ent.home_realm_id) : 1);
            if (!rid || rid <= 0) rid = 1;
            const charKey = ent?.character_key ? String(ent.character_key) : slugify(charName);

            const [existingFrags] = await db.query(
                `SELECT fragment_id, title, content, content_hash, character_key
                 FROM lore_fragments
                 WHERE realm_id = ? AND is_active = 1 AND is_archived_arc = 0`,
                [rid],
            );

            const hashSet = new Set();
            const titleSet = new Set();
            const normTexts = [];
            for (const ef of existingFrags) {
                if (ef.content_hash) hashSet.add(String(ef.content_hash));
                const tNorm = String(ef.title || '').trim().toLowerCase();
                if (tNorm) {
                    const efCk = String(ef.character_key || '').trim().toLowerCase();
                    if (!efCk || efCk === charKey.toLowerCase() || tNorm.includes(charName.toLowerCase())) {
                        titleSet.add(tNorm);
                    }
                }
                const cNorm = String(ef.content || '').trim().toLowerCase().replace(/\s+/g, ' ');
                if (cNorm) normTexts.push(cNorm);
            }

            let newCount = 0;
            let dupCount = 0;
            let emptyCount = 0;
            const importedIds = [];
            const duplicateTitles = [];
            const newTitles = [];

            for (let i = 0; i < rawEntries.length; i++) {
                const entry = rawEntries[i];
                if (!entry || typeof entry !== 'object') continue;
                const content = String(entry.content || '').trim();
                if (!content) {
                    emptyCount++;
                    continue;
                }
                const title = String(entry.comment || entry.name || '').trim().slice(0, 191) || `${charName} — Entry ${i + 1}`;
                const cHash = normalizeContentHash(content);
                const tNorm = title.toLowerCase();
                const cNorm = content.toLowerCase().replace(/\s+/g, ' ');

                const isDup = hashSet.has(cHash)
                    || titleSet.has(tNorm)
                    || normTexts.some(ex => ex === cNorm || (cNorm.length > 60 && ex.length > 60 && (ex.includes(cNorm) || cNorm.includes(ex))));

                if (isDup) {
                    dupCount++;
                    duplicateTitles.push(title);
                    continue;
                }

                const primaryKeys = Array.isArray(entry.keys) ? entry.keys : (Array.isArray(entry.key) ? entry.key : []);
                const secKeys = Array.isArray(entry.secondary_keys) ? entry.secondary_keys : (Array.isArray(entry.keysecondary) ? entry.keysecondary : []);
                const mergedKeys = Array.from(new Set([...primaryKeys, ...secKeys].map(k => String(k || '').trim()).filter(Boolean)));
                if (mergedKeys.length === 0) mergedKeys.push(charName);

                const isConst = entry.constant ? 1 : 0;
                const isEnabled = (entry.enabled === false || entry.disable === true) ? 0 : 1;
                const priority = Number.isFinite(Number(entry.insertion_order ?? entry.order)) ? Number(entry.insertion_order ?? entry.order) : 100;

                newCount++;
                newTitles.push(title);
                hashSet.add(cHash);
                titleSet.add(tNorm);
                normTexts.push(cNorm);

                if (!dryRun) {
                    const [ins] = await db.query(
                        `INSERT INTO lore_fragments
                         (realm_id, character_key, title, content, content_hash, trigger_keys, priority, is_constant, is_enabled, fragment_type, source_lorebook, is_active)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'character_lore', ?, 1)`,
                        [rid, charKey, title, content, cHash, JSON.stringify(mergedKeys), priority, isConst, isEnabled, `card_book:${charName}`.slice(0, 191)],
                    );
                    const newFragId = Number(ins.insertId);
                    importedIds.push(newFragId);
                    if (ent?.entity_id && newFragId) {
                        await db.query(
                            `INSERT IGNORE INTO fragment_entity_map (fragment_id, entity_id, relation_role) VALUES (?, ?, 'character_lore')`,
                            [newFragId, Number(ent.entity_id)],
                        ).catch(() => {});
                    }
                }
            }

            let activeDbName = db?.driver === 'sqlite' ? 'nexcore.sqlite' : 'sillytavern';
            try {
                const [dbRows] = await db.query('SELECT DATABASE() AS db_name');
                if (dbRows?.[0]?.db_name) activeDbName = String(dbRows[0].db_name);
            } catch { /* ignore */ }

            res.json({
                ok: true,
                dry_run: dryRun,
                db_name: activeDbName,
                character_name: charName,
                realm_id: rid,
                total_entries: rawEntries.length,
                new_count: newCount,
                duplicate_count: dupCount,
                empty_count: emptyCount,
                imported: dryRun ? 0 : newCount,
                skipped: dupCount + emptyCount,
                imported_ids: importedIds,
                new_titles: newTitles,
                duplicate_titles: duplicateTitles,
            });
        } catch (err) {
            console.error('[nexcore] POST /fragments/import-card-book error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/lorebook/import', async (req, res) => {
        try {
            const db = getPool();
            await ensureSprint83Schema(db);
            const b = req.body || {};
            const matched = b.realm_id ? await resolveDirectorRealm(db, String(b.realm_id)) : null;
            const rid = matched ? Number(matched.realm_id) : (Number(b.realm_id) || 1);
            const sourceLorebook = String(b.source_lorebook || 'imported_lorebook.json').trim().slice(0, 191);
            const rawEntries = b.entries && typeof b.entries === 'object'
                ? (Array.isArray(b.entries) ? b.entries : Object.values(b.entries))
                : [];
            if (!rawEntries.length) {
                return res.status(400).json({ ok: false, error: 'entries array/map is required' });
            }

            const validScales = new Set(['realm', 'region', 'building', 'wing', 'room']);
            const [existingFrags] = await db.query(
                `SELECT fragment_id, title, content_hash FROM lore_fragments WHERE realm_id = ? AND is_active = 1 AND is_archived_arc = 0`,
                [rid],
            );
            const hashToFragId = new Map();
            const titleToFragId = new Map();
            for (const ef of existingFrags) {
                if (ef.content_hash) hashToFragId.set(String(ef.content_hash), Number(ef.fragment_id));
                if (ef.title) titleToFragId.set(String(ef.title).trim().toLowerCase(), Number(ef.fragment_id));
            }

            const uidToFragId = new Map();
            const importedRecords = [];
            let imported = 0;
            let skipped = 0;
            let nonSpatialHidden = 0;
            const skipReasons = { already_exists: 0, empty_content: 0, invalid_entry: 0 };

            for (let idx = 0; idx < rawEntries.length; idx++) {
                const entry = rawEntries[idx];
                if (!entry || typeof entry !== 'object') {
                    skipped++;
                    skipReasons.invalid_entry++;
                    continue;
                }
                const entryUid = entry.uid !== undefined && entry.uid !== null ? String(entry.uid) : String(idx);
                const keys = Array.isArray(entry.key) ? entry.key.map(k => String(k || '').trim()).filter(Boolean) : [];
                const title = String(entry.comment || keys[0] || `Imported Entry #${entryUid}`).trim().slice(0, 255);
                const content = String(entry.content || '').trim();
                if (!content) {
                    skipped++;
                    skipReasons.empty_content++;
                    continue;
                }

                const wi = entry.extensions?.world_info && typeof entry.extensions.world_info === 'object'
                    ? entry.extensions.world_info
                    : {};
                const posX = Number.isFinite(Number(wi.pos_x)) ? Number(wi.pos_x) : 0;
                const posY = Number.isFinite(Number(wi.pos_y)) ? Number(wi.pos_y) : 0;
                const posZ = Number.isFinite(Number(wi.pos_z)) ? Number(wi.pos_z) : 0;
                const mapScale = validScales.has(String(wi.map_scale || '').toLowerCase())
                    ? String(wi.map_scale).toLowerCase()
                    : 'region';
                const nonSpatial = isNonSpatialLoreEntry(title, keys);
                const showOnMap = nonSpatial
                    ? 0
                    : (wi.show_on_map !== undefined ? (Number(wi.show_on_map) ? 1 : 0) : 1);
                if (showOnMap === 0) nonSpatialHidden++;

                const hasSpatialHints = wi.pos_x !== undefined || wi.pos_y !== undefined || wi.pos_z !== undefined
                    || wi.parent_uid !== undefined || wi.map_scale !== undefined;
                const fragType = wi.fragment_type
                    ? String(wi.fragment_type).trim().slice(0, 64)
                    : (!nonSpatial && hasSpatialHints ? 'location' : 'world_lore');

                const contentHash = crypto.createHash('sha256').update(`${rid}::${title}::${content}`).digest('hex');
                let fragId = hashToFragId.get(contentHash) || null;
                if (fragId) {
                    if (hasSpatialHints || nonSpatial) {
                        await db.query(
                            `UPDATE lore_fragments SET pos_x = ?, pos_y = ?, pos_z = ?, map_scale = ?, show_on_map = ? WHERE fragment_id = ?`,
                            [posX, posY, posZ, mapScale, showOnMap, fragId],
                        );
                    }
                    skipped++;
                    skipReasons.already_exists++;
                } else {
                    const [ins] = await db.query(
                        `INSERT INTO lore_fragments (realm_id, title, content, content_hash, fragment_type, trigger_keys, priority, is_active, is_constant, is_enabled, is_archived_arc, pos_x, pos_y, pos_z, map_scale, show_on_map, source_lorebook)
                         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
                        [
                            rid,
                            title,
                            content,
                            contentHash,
                            fragType,
                            JSON.stringify(keys),
                            Number(entry.order || 100),
                            entry.constant ? 1 : 0,
                            entry.disable ? 0 : 1,
                            posX,
                            posY,
                            posZ,
                            mapScale,
                            showOnMap,
                            sourceLorebook,
                        ],
                    );
                    fragId = Number(ins.insertId);
                    hashToFragId.set(contentHash, fragId);
                    imported++;
                }

                uidToFragId.set(entryUid, fragId);
                if (title) titleToFragId.set(title.toLowerCase(), fragId);
                importedRecords.push({
                    fragId,
                    entryUid,
                    title,
                    rawParentUid: wi.parent_uid !== undefined && wi.parent_uid !== null ? String(wi.parent_uid) : null,
                    hasExplicitScale: Boolean(wi.map_scale),
                    nonSpatial,
                });
            }

            // Pass 2: Resolve parent_uid or smart hierarchy prefix separator (>, /, -, :)
            let linkedParents = 0;
            for (const rec of importedRecords) {
                let targetParentId = null;
                if (rec.rawParentUid && uidToFragId.has(rec.rawParentUid)) {
                    const cand = uidToFragId.get(rec.rawParentUid);
                    if (cand !== rec.fragId) targetParentId = cand;
                } else if (!rec.nonSpatial) {
                    const seps = [' > ', ' / ', ' - ', ': '];
                    for (const sep of seps) {
                        const pos = rec.title.lastIndexOf(sep);
                        if (pos > 1) {
                            const prefix = rec.title.slice(0, pos).trim().toLowerCase();
                            if (titleToFragId.has(prefix)) {
                                const cand = titleToFragId.get(prefix);
                                if (cand !== rec.fragId) {
                                    targetParentId = cand;
                                    break;
                                }
                            }
                        }
                    }
                }
                if (targetParentId) {
                    if (!rec.hasExplicitScale) {
                        await db.query(`UPDATE lore_fragments SET parent_id = ?, map_scale = 'room' WHERE fragment_id = ?`, [targetParentId, rec.fragId]);
                    } else {
                        await db.query(`UPDATE lore_fragments SET parent_id = ? WHERE fragment_id = ?`, [targetParentId, rec.fragId]);
                    }
                    linkedParents++;
                }
            }

            res.json({
                ok: true,
                realm_id: rid,
                realm_name: matched?.realm_name || null,
                database: process.env.DB_NAME || 'sillytavern_dev',
                imported,
                skipped,
                skip_reasons: skipReasons,
                linked_parents: linkedParents,
                non_spatial_hidden: nonSpatialHidden,
            });
        } catch (err) {
            console.error('[nexcore] POST /lorebook/import error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // === Sprint 8.3: Per-Field Locks & Optional Delta Review Gate ===
    const pendingDeltaQueue = [];
    let nextDeltaId = 1;

    router.post('/entities/:entityId/lock-field', async (req, res) => {
        const entityId = Number(req.params.entityId);
        const field = String(req.body?.field || '').trim();
        const locked = Boolean(req.body?.locked);
        if (!Number.isInteger(entityId) || entityId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid entityId' });
        }
        if (!VALID_LOCK_FIELDS.has(field)) {
            return res.status(400).json({ ok: false, error: `Invalid lock field: ${field}` });
        }
        try {
            const db = getPool();
            await ensureSprint83Schema(db);
            const [rows] = await db.query(`SELECT locked_fields_json FROM entities WHERE entity_id = ? LIMIT 1`, [entityId]);
            if (rows.length === 0) return res.status(404).json({ ok: false, error: 'Entity not found' });
            const cur = new Set(parseLockedFields(rows[0].locked_fields_json));
            if (locked) cur.add(field);
            else cur.delete(field);
            const nextArr = [...cur];
            await db.query(`UPDATE entities SET locked_fields_json = ? WHERE entity_id = ?`, [JSON.stringify(nextArr), entityId]);
            res.json({ ok: true, entityId, lockedFields: nextArr });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/deltas/pending', (_req, res) => {
        res.json({ ok: true, pending: pendingDeltaQueue });
    });

    router.post('/deltas/commit', async (req, res) => {
        try {
            const db = getPool();
            const targetId = req.body?.deltaId ? Number(req.body.deltaId) : null;
            const toApply = targetId
                ? pendingDeltaQueue.filter(d => d.deltaId === targetId)
                : [...pendingDeltaQueue];
            let committed = 0;
            for (const d of toApply) {
                if (d.kind === 'attire_delta' && d.entityId && d.slots) {
                    const evaluated = evaluateAttireVisibility(d.slots);
                    await db.query(
                        `INSERT INTO character_attire_state (entity_id, outfit_id, slots_json) VALUES (?, ?, ?)
                         ON DUPLICATE KEY UPDATE outfit_id = VALUES(outfit_id), slots_json = VALUES(slots_json)`,
                        [d.entityId, d.equippedId || null, JSON.stringify(evaluated)],
                    );
                    committed++;
                }
                const idx = pendingDeltaQueue.findIndex(x => x.deltaId === d.deltaId);
                if (idx !== -1) pendingDeltaQueue.splice(idx, 1);
            }
            res.json({ ok: true, committed, remaining: pendingDeltaQueue.length });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/deltas/dismiss', (req, res) => {
        const targetId = req.body?.deltaId ? Number(req.body.deltaId) : null;
        if (targetId) {
            const idx = pendingDeltaQueue.findIndex(x => x.deltaId === targetId);
            if (idx !== -1) pendingDeltaQueue.splice(idx, 1);
        } else {
            pendingDeltaQueue.length = 0;
        }
        res.json({ ok: true, remaining: pendingDeltaQueue.length });
    });

    // === Sprint 9.4: Realm Create / Rename / Delete ===
    router.post('/realms', async (req, res) => {
        try {
            const db = getPool();
            const b = req.body || {};
            const name = String(b.name || b.realm_name || '').trim().slice(0, 120);
            if (!name) return res.status(400).json({ ok: false, error: 'Realm name is required' });
            const desc = b.description !== undefined ? String(b.description || '').trim().slice(0, 255) : null;
            const editId = b.realm_id ? Number(b.realm_id) : null;

            if (editId && Number.isInteger(editId) && editId > 0) {
                const [[existing]] = await db.query(`SELECT realm_id, realm_slug, realm_name FROM realms WHERE realm_id = ? LIMIT 1`, [editId]);
                if (!existing) return res.status(404).json({ ok: false, error: 'Realm not found' });
                if (desc !== null) {
                    await db.query(`UPDATE realms SET realm_name = ?, description = ? WHERE realm_id = ?`, [name, desc, editId]);
                } else {
                    await db.query(`UPDATE realms SET realm_name = ? WHERE realm_id = ?`, [name, editId]);
                }
                if (existing.realm_slug === 'default_world') {
                    const cfg = await getNexcoreConfig(db);
                    const nextCfg = { ...cfg, defaultWorldName: name };
                    await db.query(
                        `INSERT INTO lore_settings (setting_key, setting_value) VALUES ('nexcore_general_config', ?)
                         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
                        [JSON.stringify(nextCfg)],
                    );
                    cachedNexcoreConfig = nextCfg;
                    cachedNexcoreConfigAt = Date.now();
                }
                cachedRealmsList = null;
                cachedRealmsAt = 0;
                const [[updated]] = await db.query(`SELECT realm_id, realm_slug, realm_name, description FROM realms WHERE realm_id = ?`, [editId]);
                return res.json({ ok: true, realm: updated });
            }

            let baseSlug = slugify(name).replace(/-/g, '_') || 'realm';
            let candidateSlug = baseSlug.slice(0, 60);
            const [dupRows] = await db.query(`SELECT realm_id FROM realms WHERE realm_slug = ? LIMIT 1`, [candidateSlug]);
            if (dupRows.length > 0) {
                candidateSlug = `${candidateSlug.slice(0, 50)}_${Date.now().toString(36).slice(-4)}`;
            }
            const [ins] = await db.query(
                `INSERT INTO realms (realm_slug, realm_name, description, is_active) VALUES (?, ?, ?, 1)`,
                [candidateSlug, name, desc || `${name} world realm`],
            );
            const newId = Number(ins.insertId);
            await ensureSprint73Schema(db);
            await db.query(
                `INSERT IGNORE INTO realm_environment (realm_id, in_world_datetime, time_of_day, weather_summary, temperature_c, ambient_lighting, minutes_per_turn)
                 VALUES (?, '2026-10-18 19:30:00', 'evening', 'Clear & Crisp', 16, 'Natural ambient light', 5)`,
                [newId],
            );
            cachedRealmsList = null;
            cachedRealmsAt = 0;
            const [[created]] = await db.query(`SELECT realm_id, realm_slug, realm_name, description FROM realms WHERE realm_id = ?`, [newId]);
            res.json({ ok: true, realm: created });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.delete('/realms/:realmId', async (req, res) => {
        try {
            const db = getPool();
            const rid = Number(req.params.realmId);
            if (!Number.isInteger(rid) || rid <= 0) return res.status(400).json({ ok: false, error: 'Invalid realmId' });
            const [[row]] = await db.query(`SELECT realm_id, realm_slug, realm_name FROM realms WHERE realm_id = ? LIMIT 1`, [rid]);
            if (!row) return res.status(404).json({ ok: false, error: 'Realm not found' });
            if (row.realm_slug === 'default_world' || row.realm_slug === 'ALL' || row.realm_slug === 'Director_Booth') {
                return res.status(400).json({ ok: false, error: `Protected realm "${row.realm_name}" cannot be deleted.` });
            }
            const [[entCnt]] = await db.query(`SELECT COUNT(*) AS cnt FROM entities WHERE home_realm_id = ?`, [rid]);
            if (Number(entCnt?.cnt || 0) > 0 && req.query.force !== 'true') {
                return res.status(400).json({ ok: false, error: `Realm still holds ${entCnt.cnt} entities. Pass ?force=true to delete.`, entityCount: Number(entCnt.cnt) });
            }
            if (req.query.force === 'true') {
                await db.query(`UPDATE entities SET home_realm_id = NULL WHERE home_realm_id = ?`, [rid]);
                await db.query(`DELETE FROM entity_realms WHERE realm_id = ?`, [rid]);
            }
            await db.query(`DELETE FROM realms WHERE realm_id = ?`, [rid]);
            cachedRealmsList = null;
            cachedRealmsAt = 0;
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // === Sprint 9.5: Dynamic Per-Realm & User-Creatable Story Arcs ===
    router.get('/story-arcs', async (req, res) => {
        try {
            const db = getPool();
            const filterRealmId = req.query.realm_id && req.query.realm_id !== 'all'
                ? Number(req.query.realm_id)
                : null;

            const [realms] = await db.query(
                `SELECT realm_id, realm_slug, realm_name FROM realms WHERE is_active = 1 ORDER BY realm_id ASC`,
            );
            const realmMap = new Map(realms.map(r => [Number(r.realm_id), r]));

            const [arcRows] = await db.query(
                `SELECT realm_id, story_arc, COUNT(*) AS cnt
                 FROM lore_fragments
                 WHERE story_arc IS NOT NULL AND story_arc <> ''
                 GROUP BY realm_id, story_arc
                 ORDER BY story_arc ASC`,
            );

            let customArcs = [];
            try {
                const [[cfgRow]] = await db.query(
                    `SELECT setting_value FROM lore_settings WHERE setting_key = 'nexcore_story_arcs' LIMIT 1`,
                );
                if (cfgRow?.setting_value) {
                    const parsed = JSON.parse(cfgRow.setting_value);
                    if (Array.isArray(parsed)) customArcs = parsed;
                }
            } catch { /* ignore */ }

            const SYSTEM_LOGS = new Set(['character_memory', 'ltm_archive']);
            const arcCounts = {};
            const groupedByRealm = new Map();
            const distinctSet = new Set();

            const ensureGroup = (key, label) => {
                if (!groupedByRealm.has(key)) groupedByRealm.set(key, { key, label, items: new Map() });
                return groupedByRealm.get(key);
            };

            for (const row of arcRows) {
                const arc = String(row.story_arc || '').trim();
                if (!arc) continue;
                arcCounts[arc] = (arcCounts[arc] || 0) + Number(row.cnt || 0);
                distinctSet.add(arc);
                if (SYSTEM_LOGS.has(arc)) continue;
                const rid = row.realm_id !== null && row.realm_id !== undefined ? Number(row.realm_id) : null;
                if (filterRealmId && rid !== null && rid !== filterRealmId) continue;
                const rInfo = rid ? realmMap.get(rid) : null;
                const gKey = rid ? `realm_${rid}` : 'global';
                const gLabel = rInfo ? rInfo.realm_name : 'Global / Unassigned';
                const grp = ensureGroup(gKey, gLabel);
                if (!grp.items.has(arc)) grp.items.set(arc, { value: arc, label: arc });
            }

            for (const c of customArcs) {
                const arc = String(c?.name || '').trim();
                if (!arc || SYSTEM_LOGS.has(arc)) continue;
                distinctSet.add(arc);
                const rid = c?.realm_id !== null && c?.realm_id !== undefined && c?.realm_id !== '' ? Number(c.realm_id) : null;
                if (filterRealmId && rid !== null && rid !== filterRealmId) continue;
                const rInfo = rid ? realmMap.get(rid) : null;
                const gKey = rid ? `realm_${rid}` : 'global';
                const gLabel = rInfo ? rInfo.realm_name : 'Global / Unassigned';
                const grp = ensureGroup(gKey, gLabel);
                if (!grp.items.has(arc)) grp.items.set(arc, { value: arc, label: arc });
            }

            const groups = [];
            for (const grp of groupedByRealm.values()) {
                if (grp.items.size > 0) {
                    groups.push({
                        label: grp.label,
                        items: [...grp.items.values()].sort((a, b) => a.label.localeCompare(b.label)),
                    });
                }
            }

            groups.push({
                label: 'General / Logs',
                items: [
                    { value: 'character_memory', label: 'character_memory \u2014 Personal & Pair Memories' },
                    { value: 'ltm_archive', label: 'ltm_archive \u2014 LTM Session Logs' },
                ],
            });
            distinctSet.add('character_memory');
            distinctSet.add('ltm_archive');

            res.json({
                ok: true,
                groups,
                distinctArcs: [...distinctSet].sort((a, b) => a.localeCompare(b)),
                arcCounts,
                customArcs,
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/story-arcs', async (req, res) => {
        try {
            const db = getPool();
            const b = req.body || {};
            const name = String(b.name || b.story_arc || '').trim().slice(0, 120);
            if (!name) return res.status(400).json({ ok: false, error: 'Story arc name is required' });
            const rid = b.realm_id !== null && b.realm_id !== undefined && b.realm_id !== '' ? Number(b.realm_id) : null;

            let customArcs = [];
            try {
                const [[cfgRow]] = await db.query(
                    `SELECT setting_value FROM lore_settings WHERE setting_key = 'nexcore_story_arcs' LIMIT 1`,
                );
                if (cfgRow?.setting_value) {
                    const parsed = JSON.parse(cfgRow.setting_value);
                    if (Array.isArray(parsed)) customArcs = parsed;
                }
            } catch { /* ignore */ }

            const exists = customArcs.some(
                c => String(c?.name || '').trim().toLowerCase() === name.toLowerCase() && (c?.realm_id ?? null) === rid,
            );
            if (!exists) {
                customArcs.push({ name, realm_id: rid });
                await db.query(
                    `INSERT INTO lore_settings (setting_key, setting_value) VALUES ('nexcore_story_arcs', ?)
                     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
                    [JSON.stringify(customArcs)],
                );
            }

            res.json({ ok: true, arc: { name, realm_id: rid }, customArcs });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/state/update', async (req, res) => {
        const body = req.body || {};
        const updates = Array.isArray(body.updates) ? body.updates : [body];

        const db = getPool();
        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();

            let updatedCount = 0;
            for (const item of updates) {
                const entityId = Number(item?.entityId);
                if (!Number.isInteger(entityId) || entityId <= 0) continue;

                if (item.homeRealmId !== undefined) {
                    const nextRealmId = item.homeRealmId === null || item.homeRealmId === '' ? null : Number(item.homeRealmId);
                    if (nextRealmId === null || (Number.isInteger(nextRealmId) && nextRealmId > 0)) {
                        await conn.query(`UPDATE entities SET home_realm_id = ? WHERE entity_id = ?`, [nextRealmId, entityId]);
                        await conn.query(`UPDATE entity_realms SET is_primary_realm = 0 WHERE entity_id = ?`, [entityId]);
                        if (nextRealmId) {
                            await conn.query(
                                `INSERT INTO entity_realms (entity_id, realm_id, is_primary_realm) VALUES (?, ?, 1)
                                 ON DUPLICATE KEY UPDATE is_primary_realm = 1`,
                                [entityId, nextRealmId],
                            );
                        }
                    }
                }

                if (item.locationId !== undefined) {
                    await conn.query(
                        `DELETE FROM entity_relationships WHERE subject_entity_id = ? AND predicate = 'currently_located_in'`,
                        [entityId],
                    );
                    const locId = Number(item.locationId);
                    if (Number.isInteger(locId) && locId > 0) {
                        const locNotes = item.locationNotes ? String(item.locationNotes).trim().slice(0, 255) : null;
                        await conn.query(
                            `INSERT INTO entity_relationships (subject_entity_id, predicate, object_entity_id, notes) VALUES (?, 'currently_located_in', ?, ?)`,
                            [entityId, locId, locNotes || null],
                        );
                    }
                }

                if (item.outfitId !== undefined || item.wearing !== undefined) {
                    await conn.query(
                        `DELETE FROM entity_relationships WHERE subject_entity_id = ? AND predicate = 'currently_wearing'`,
                        [entityId],
                    );
                    const oid = Number(item.outfitId);
                    const cleanWear = String(item.wearing || '').trim();
                    if (Number.isInteger(oid) && oid > 0) {
                        await conn.query(
                            `INSERT INTO entity_relationships (subject_entity_id, predicate, object_entity_id, notes) VALUES (?, 'currently_wearing', ?, ?)`,
                            [entityId, entityId, JSON.stringify({ outfit_id: oid })],
                        );
                        const [oRows] = await conn.query(`SELECT outfit_description, slots_json FROM wardrobe_outfits WHERE outfit_id = ? LIMIT 1`, [oid]);
                        if (oRows.length > 0) {
                            const initSlots = normalizeAttireSlots(oRows[0].slots_json, oRows[0].outfit_description);
                            const initJson = JSON.stringify(initSlots);
                            if (!oRows[0].slots_json) {
                                await conn.query(`UPDATE wardrobe_outfits SET slots_json = ? WHERE outfit_id = ?`, [initJson, oid]);
                            }
                            await conn.query(
                                `INSERT INTO character_attire_state (entity_id, outfit_id, slots_json) VALUES (?, ?, ?)
                                 ON DUPLICATE KEY UPDATE outfit_id = VALUES(outfit_id), slots_json = VALUES(slots_json)`,
                                [entityId, oid, initJson],
                            );
                        }
                        // Auto-activate any sprite set linked to this wardrobe_id
                        const [linkedSets] = await conn.query(
                            `SELECT set_id, set_slug, set_name FROM character_sprite_sets WHERE entity_id = ? AND wardrobe_id = ? LIMIT 1`,
                            [entityId, oid],
                        );
                        if (linkedSets.length > 0) {
                            const linked = linkedSets[0];
                            await conn.query(`UPDATE character_sprite_sets SET is_active = 0 WHERE entity_id = ?`, [entityId]);
                            await conn.query(`UPDATE character_sprite_sets SET is_active = 1 WHERE set_id = ?`, [linked.set_id]);
                            const ctx = await fetchSpriteEntityContext(db, entityId, req);
                            if (ctx) {
                                const { userCharDir, exprSubDir, extSpriteDir, setsRootDir } = resolveSpriteDirs(req, ctx.folderName);
                                const emotions = await getEntitySpriteEmotions(db, entityId);
                                syncActiveSetFilesToDirs(
                                    path.join(setsRootDir, linked.set_slug),
                                    [userCharDir, exprSubDir, extSpriteDir, getSiblingExtSpriteDir(ctx.folderName), getSiblingUserCharDir(req, ctx.folderName)],
                                    emotions.map(e => e.key),
                                );
                            }
                        }
                    } else if (cleanWear) {
                        await conn.query(
                            `INSERT INTO entity_relationships (subject_entity_id, predicate, object_entity_id, notes) VALUES (?, 'currently_wearing', ?, ?)`,
                            [entityId, entityId, cleanWear],
                        );
                    }
                }

                const textPredicates = [
                    ['assigned_to', item.assignedTo],
                    ['status', item.status],
                ];
                for (const [pred, val] of textPredicates) {
                    if (val === undefined) continue;
                    await conn.query(
                        `DELETE FROM entity_relationships WHERE subject_entity_id = ? AND predicate = ?`,
                        [entityId, pred],
                    );
                    const clean = String(val || '').trim();
                    if (clean) {
                        await conn.query(
                            `INSERT INTO entity_relationships (subject_entity_id, predicate, object_entity_id, notes) VALUES (?, ?, ?, ?)`,
                            [entityId, pred, entityId, clean],
                        );
                    }
                }
                updatedCount++;
            }

            await conn.commit();
            res.json({ ok: true, updatedCount });
        } catch (err) {
            await conn.rollback();
            console.error('[nexcore] POST /state/update error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });


    router.post('/visual-context', async (req, res) => {
        try {
            const characters = Array.isArray(req.body?.characters) ? req.body.characters : [];
            const userName = String(req.body?.userName || '').trim();
            const sceneText = String(req.body?.sceneText || '');
            const realmId = req.body?.realmId ? Number(req.body.realmId) : null;

            const rawNames = [...characters];
            if (userName) rawNames.push(userName);

            const activeNames = [...new Set(rawNames.map(c => String(c || '').trim().toLowerCase()).filter(Boolean))];
            const activeSlugs = activeNames.map(slugify);
            const userLower = userName.toLowerCase();
            const userSlug = userName ? slugify(userName) : '';

            const db = getPool();
            const [entRows] = await db.query(
                `SELECT entity_id, slug, display_name, summary, metadata_json FROM entities WHERE entity_type = 'character'`,
            );

            const matchesSceneWord = (haystack, term) => {
                const t = String(term || '').trim();
                if (t.length < 3 || !haystack) return false;
                const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                return new RegExp(`\\b${escaped}\\b`, 'i').test(haystack);
            };

            const matchedEntities = [];
            for (const e of entRows) {
                let meta = e.metadata_json;
                if (typeof meta === 'string') {
                    try { meta = JSON.parse(meta); } catch { meta = {}; }
                }
                meta = meta || {};
                const aliases = Array.isArray(meta.aliases) ? meta.aliases.map(a => String(a || '').trim()).filter(Boolean) : [];
                const displayLower = String(e.display_name || '').toLowerCase();
                const aliasLowers = aliases.map(a => a.toLowerCase());

                const matchedByActive =
                    activeSlugs.includes(e.slug) ||
                    activeNames.includes(displayLower) ||
                    aliasLowers.some(a => activeNames.includes(a));

                const matchedByScene =
                    matchesSceneWord(sceneText, e.display_name) ||
                    aliases.some(a => matchesSceneWord(sceneText, a));

                if (matchedByActive || matchedByScene) {
                    const isUser = Boolean(
                        userLower &&
                        (e.slug === userSlug || displayLower === userLower || aliasLowers.includes(userLower))
                    );
                    matchedEntities.push({ row: e, meta, isUser });
                }
            }

            if (matchedEntities.length === 0) {
                return res.json({ ok: true, profiles: [], triggeredLore: [] });
            }

            const ids = matchedEntities.map(m => m.row.entity_id);
            const [stateRows] = await db.query(
                `
                SELECT r.subject_entity_id, r.predicate, r.notes, o.display_name AS object_name
                FROM entity_relationships r
                LEFT JOIN entities o ON o.entity_id = r.object_entity_id
                WHERE r.subject_entity_id IN (?)
                  AND r.predicate IN ('currently_located_in', 'currently_wearing', 'assigned_to', 'status')
                `,
                [ids],
            );

            const stateById = new Map();
            const outfitIdsNeeded = [];
            let waterfrontActive = false;
            for (const sr of stateRows) {
                if (!stateById.has(sr.subject_entity_id)) stateById.set(sr.subject_entity_id, {});
                const st = stateById.get(sr.subject_entity_id);
                if (sr.predicate === 'currently_located_in') {
                    st.location = sr.object_name || '';
                    const locLower = st.location.toLowerCase();
                    if (locLower === 'the beach' || locLower === 'out boating') waterfrontActive = true;
                }
                if (sr.predicate === 'currently_wearing') {
                    const parsed = parseWearingNote(sr.notes);
                    if (parsed.outfitId) {
                        st.outfitId = parsed.outfitId;
                        outfitIdsNeeded.push(parsed.outfitId);
                    } else {
                        st.wearing = parsed.customText;
                    }
                }
                if (sr.predicate === 'assigned_to') st.assigned = sr.notes || '';
                if (sr.predicate === 'status') st.status = sr.notes || '';
            }

            const outfitMap = await fetchOutfitMapByIds(db, outfitIdsNeeded);
            let waterfrontProtocol = '';
            if (waterfrontActive) {
                const [protoRows] = await db.query(
                    `SELECT outfit_description FROM wardrobe_outfits WHERE category = 'protocol' AND is_active = 1 LIMIT 1`,
                );
                waterfrontProtocol = protoRows[0]?.outfit_description || '';
            }

            const profiles = matchedEntities.map(({ row: e, meta, isUser }) => {
                const st = stateById.get(e.entity_id) || {};
                if (st.outfitId && outfitMap.has(st.outfitId)) {
                    const o = outfitMap.get(st.outfitId);
                    st.wearing = `${o.outfit_name}: ${o.outfit_description}`;
                }
                return {
                    entity_id: e.entity_id,
                    display_name: e.display_name,
                    is_user: isUser,
                    summary: e.summary || '',
                    metadata_json: meta,
                    state: st,
                };
            });

            // Collect triggered world_lore fragments mentioned in sceneText (e.g. animals, locations)
            let triggeredLore = [];
            if (sceneText.trim()) {
                const realmFilter = realmId ? 'AND (realm_id = ? OR realm_id IS NULL)' : '';
                const params = realmId ? [realmId] : [];
                const [fragRows] = await db.query(
                    `SELECT fragment_id, title, content, trigger_keys
                     FROM lore_fragments
                     WHERE is_active = 1 AND is_enabled = 1 AND fragment_type = 'world_lore' ${realmFilter}
                     ORDER BY priority DESC, fragment_id ASC`,
                    params,
                );
                for (const fr of fragRows) {
                    const keys = parseJsonArray(fr.trigger_keys);
                    if (keys.some(k => matchesSceneWord(sceneText, k))) {
                        triggeredLore.push({
                            fragment_id: fr.fragment_id,
                            title: fr.title || '',
                            content: String(fr.content || '').slice(0, 450),
                        });
                        if (triggeredLore.length >= 6) break;
                    }
                }
            }

            res.json({ ok: true, profiles, waterfrontProtocol, triggeredLore });
        } catch (err) {
            console.error('[nexcore] POST /visual-context error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/generate-image', async (req, res) => {
        const prompt = String(req.body?.prompt || '').trim();
        if (!prompt) {
            return res.status(400).json({ ok: false, error: 'prompt is required' });
        }

        const model = String(req.body?.model || process.env.GEMINI_IMAGE_MODEL || 'gemini-3.1-flash-image').trim();
        const aspectRatio = String(req.body?.aspectRatio || '').trim();

        const generationConfig = {
            responseModalities: ['IMAGE', 'TEXT'],
        };
        if (aspectRatio) {
            generationConfig.imageConfig = { aspectRatio };
        }

        const payload = {
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig,
        };

        try {
            let upstream = null;
            let authSource = 'vertexai';

            const vertexCreds = await resolveVertexServiceAccount(req);
            if (vertexCreds) {
                const { accessToken, projectId } = vertexCreds;
                const callVertex = async (location) => {
                    const host = location === 'global'
                        ? 'https://aiplatform.googleapis.com'
                        : `https://${location}-aiplatform.googleapis.com`;
                    const endpoint = `${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
                    console.log(`[nexcore] POST /generate-image -> Vertex AI (${endpoint})`);
                    return fetch(endpoint, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            Authorization: `Bearer ${accessToken}`,
                        },
                        body: JSON.stringify(payload),
                    });
                };

                upstream = await callVertex('global');
                if (!upstream.ok && (upstream.status === 404 || upstream.status === 400)) {
                    const previewErr = await upstream.clone().text().catch(() => '');
                    if (/not found|location|global|publisher model/i.test(previewErr)) {
                        console.warn(`[nexcore] Vertex AI global returned ${upstream.status}, retrying in us-central1...`);
                        upstream = await callVertex('us-central1');
                    }
                }
            } else {
                authSource = 'makersuite';
                const apiKey = await resolveGeminiApiKey(req);
                if (!apiKey) {
                    return res.status(400).json({
                        ok: false,
                        error: 'No Vertex AI Service Account (vertexai_service_account_json) or GEMINI_API_KEY configured in secrets.json / .env.',
                    });
                }
                const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
                console.log(`[nexcore] POST /generate-image -> AI Studio fallback (model=${model})`);
                upstream = await fetch(endpoint, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        contents: [{ parts: [{ text: prompt }] }],
                        generationConfig: {
                            responseModalities: ['IMAGE'],
                            ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}),
                        },
                    }),
                });
            }

            const rawText = await upstream.text();
            let data = null;
            try {
                data = JSON.parse(rawText);
            } catch {
                // keep rawText for error reporting
            }

            if (!upstream.ok) {
                return res.status(upstream.status).json({
                    ok: false,
                    model,
                    authSource,
                    status: upstream.status,
                    error: data?.error?.message || rawText.slice(0, 500) || `Upstream HTTP ${upstream.status}`,
                    details: data?.error || null,
                });
            }

            const parts = data?.candidates?.[0]?.content?.parts || [];
            const imgPart = parts.find(p => p?.inlineData?.data || p?.inline_data?.data);
            const inline = imgPart?.inlineData || imgPart?.inline_data;

            if (!inline?.data) {
                return res.status(502).json({
                    ok: false,
                    model,
                    error: 'Gemini response did not contain an inlineData image part.',
                    finishReason: data?.candidates?.[0]?.finishReason || null,
                });
            }

            const mimeType = inline.mimeType || inline.mime_type || 'image/png';
            const ext = mimeType.includes('jpeg') || mimeType.includes('jpg') ? 'jpg' : 'png';
            const filename = `snapshot_${Date.now()}.${ext}`;
            const snapshotsDir = path.resolve(__dirname, '../../public/scripts/extensions/third-party/nexcore/snapshots');
            fs.mkdirSync(snapshotsDir, { recursive: true });
            fs.writeFileSync(path.join(snapshotsDir, filename), Buffer.from(inline.data, 'base64'));

            res.json({
                ok: true,
                mimeType,
                base64: inline.data,
                model,
                snapshotUrl: `/scripts/extensions/third-party/nexcore/snapshots/${filename}`,
            });
        } catch (err) {
            console.error('[nexcore] POST /generate-image error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    const SPRITE_EMOTIONS = [
        { key: 'neutral', label: 'Neutral', instruction: 'neutral relaxed facial expression, soft direct gaze into the camera, shoulders natural' },
        { key: 'joy', label: 'Joy', instruction: 'warm, genuine smile, eyes crinkling softly with natural warmth and happiness' },
        { key: 'amusement', label: 'Amusement', instruction: 'wry, knowing smirk, playful slight head tilt, eyes bright with amusement' },
        { key: 'desire', label: 'Desire', instruction: 'soft, lingering, intimate gaze, slightly parted relaxed mouth, warm flushed expression' },
        { key: 'admiration', label: 'Admiration', instruction: 'warm, appreciative gaze, soft admiring smile, subtly lifted chin' },
        { key: 'approval', label: 'Approval', instruction: 'confident approving nod posture, warm assured half-smile, steady gaze' },
        { key: 'caring', label: 'Caring', instruction: 'gentle compassionate expression, softened eyes, empathetic slight head tilt' },
        { key: 'excitement', label: 'Excitement', instruction: 'bright energized expression, wide sparkling eyes, eager radiant smile' },
        { key: 'gratitude', label: 'Gratitude', instruction: 'sincere thankful smile, softened eyes, gracious relaxed posture' },
        { key: 'love', label: 'Love', instruction: 'deeply affectionate tender gaze, soft radiant smile, warm expression' },
        { key: 'optimism', label: 'Optimism', instruction: 'hopeful bright expression, lifted gaze, confident gentle smile' },
        { key: 'pride', label: 'Pride', instruction: 'poised self-assured expression, chin slightly raised, proud knowing smile' },
        { key: 'relief', label: 'Relief', instruction: 'exhaling relaxed expression, softened brow, calm eased smile' },
        { key: 'anger', label: 'Anger', instruction: 'stern, intensely focused glare, sharp lowered brow, set jaw, commanding posture' },
        { key: 'annoyance', label: 'Annoyance', instruction: 'subtle irritated glance, slightly furrowed brow, tight lips, mild exasperation' },
        { key: 'disappointment', label: 'Disappointment', instruction: 'let-down expression, lowered eyelids, faint downturned mouth' },
        { key: 'disapproval', label: 'Disapproval', instruction: 'cool skeptical stare, arched brow, pursed lips' },
        { key: 'disgust', label: 'Disgust', instruction: 'subtle recoiling expression, crinkled nose, narrowed eyes' },
        { key: 'embarrassment', label: 'Embarrassment', instruction: 'shy averted glance, warm rosy blush across cheeks, self-conscious smile' },
        { key: 'fear', label: 'Fear', instruction: 'tense apprehensive gaze, widened eyes, slightly drawn-back shoulders' },
        { key: 'grief', label: 'Grief', instruction: 'deeply sorrowful expression, glistening downcast eyes, heavy brow' },
        { key: 'nervousness', label: 'Nervousness', instruction: 'uncertain fidgeting expression, bitten lower lip, tense shoulders' },
        { key: 'remorse', label: 'Remorse', instruction: 'apologetic regretful gaze, furrowed inner brow, subdued posture' },
        { key: 'sadness', label: 'Sadness', instruction: 'pensive, downward or vulnerable gaze, softened brow, muted quiet expression' },
        { key: 'confusion', label: 'Confusion', instruction: 'puzzled expression, one eyebrow slightly raised, head tilted thoughtfully' },
        { key: 'curiosity', label: 'Curiosity', instruction: 'intrigued alert gaze, slightly parted lips, attentive forward lean' },
        { key: 'realization', label: 'Realization', instruction: 'sudden dawning comprehension, widened eyes, slightly parted lips' },
        { key: 'surprise', label: 'Surprise', instruction: 'alert, widened eyes, slightly parted lips, subtle startled recoil' },
    ];

    const ST_28_EMOTIONS = [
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
        { key: 'relief', label: 'Relief', instruction: 'exhaling relaxed expression, softened brow, calm eased smile' },
        { key: 'remorse', label: 'Remorse', instruction: 'apologetic regretful gaze, furrowed inner brow, subdued posture' },
        { key: 'sadness', label: 'Sadness', instruction: 'pensive, downward or vulnerable gaze, softened brow, muted quiet expression' },
        { key: 'surprise', label: 'Surprise', instruction: 'alert, widened eyes, slightly parted lips, subtle startled recoil' },
        { key: 'neutral', label: 'Neutral', instruction: 'neutral relaxed facial expression, soft direct gaze into the camera, shoulders natural' },
    ];

    const SPRITE_IMAGE_MODELS = [
        { key: 'gemini-2.5-flash-image', label: 'gemini-2.5-flash-image (Public Gemini API - Recommended)' },
        { key: 'gemini-3.1-flash-image-preview', label: 'gemini-3.1-flash-image-preview (Preview)' },
        { key: 'imagen-3.0-generate-002', label: 'imagen-3.0-generate-002 (Imagen 3 Predict)' },
    ];

    function sanitizePromptForFraming(text, presetKey) {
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
    }

    async function getFramingPresetsFromDb(db) {
        await ensureLoreSettingsTable(db);
        const [rows] = await db.query(
            `SELECT preset_key AS \`key\`, label, prompt, boundary_lock AS boundaryLock, allow_props AS allowProps, is_builtin AS isBuiltin
             FROM sprite_framing_presets
             ORDER BY is_builtin DESC, sort_order ASC, label ASC`,
        );
        return rows.map(r => ({ ...r, isBuiltin: Number(r.isBuiltin) === 1 }));
    }

    function getFramingPreset(key, presetsList = SPRITE_FRAMING_PRESETS) {
        return presetsList.find(p => p.key === key) || presetsList.find(p => p.key === 'waist_up') || SPRITE_FRAMING_PRESETS[3];
    }

    function slugifySpriteSetName(name) {
        return String(name || '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 64) || 'custom_set';
    }

    function sanitizeCharacterFolderName(name) {
        return String(name || '')
            .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
            .replace(/\s+/g, ' ')
            .trim() || 'Unknown_Character';
    }

    function readCharacterCardFromPng(pngPath) {
        try {
            if (!pngPath || !fs.existsSync(pngPath)) return null;
            const buf = fs.readFileSync(pngPath);
            if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return null;
            let pos = 8;
            let charaData = null;
            while (pos + 12 <= buf.length) {
                const len = buf.readUInt32BE(pos);
                const type = buf.toString('ascii', pos + 4, pos + 8);
                if ((type === 'tEXt' || type === 'zTXt') && pos + 8 + len <= buf.length) {
                    const chunk = buf.subarray(pos + 8, pos + 8 + len);
                    const nul = chunk.indexOf(0);
                    if (nul > 0) {
                        const key = chunk.toString('ascii', 0, nul);
                        if (key === 'ccv3' || key === 'chara') {
                            let b64Str = '';
                            if (type === 'tEXt') {
                                b64Str = chunk.toString('ascii', nul + 1);
                            } else {
                                b64Str = zlib.inflateSync(chunk.subarray(nul + 2)).toString('ascii');
                            }
                            const jsonStr = Buffer.from(b64Str, 'base64').toString('utf8');
                            const parsed = JSON.parse(jsonStr);
                            charaData = parsed?.data || parsed;
                            if (key === 'ccv3') break;
                        }
                    }
                }
                pos += 12 + len;
            }
            return charaData;
        } catch (err) {
            console.warn('[nexcore] readCharacterCardFromPng error:', err?.message || err);
            return null;
        }
    }

    const ignorePngWatchMap = new Map();
    function markPngWatchIgnored(filePath) {
        if (!filePath) return;
        ignorePngWatchMap.set(path.basename(filePath).toLowerCase(), Date.now() + 3000);
    }
    function isPngWatchIgnored(filePath) {
        const norm = path.basename(filePath).toLowerCase();
        const exp = ignorePngWatchMap.get(norm);
        if (!exp) return false;
        if (Date.now() > exp) {
            ignorePngWatchMap.delete(norm);
            return false;
        }
        return true;
    }

    function buildPngChunk(type, dataBuf) {
        const typeBuf = Buffer.from(type, 'ascii');
        const lenBuf = Buffer.alloc(4);
        lenBuf.writeUInt32BE(dataBuf.length, 0);
        const crcVal = zlib.crc32(Buffer.concat([typeBuf, dataBuf])) >>> 0;
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(crcVal, 0);
        return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
    }

    function writeCharacterCardToPng(pngPath, updates = {}) {
        if (!pngPath || !fs.existsSync(pngPath)) return null;
        const buf = fs.readFileSync(pngPath);
        if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return null;

        let existingRoot = null;
        const keptChunks = [buf.subarray(0, 8)];
        let pos = 8;
        while (pos + 12 <= buf.length) {
            const len = buf.readUInt32BE(pos);
            const type = buf.toString('ascii', pos + 4, pos + 8);
            const fullChunk = buf.subarray(pos, pos + 12 + len);
            let skip = false;
            if ((type === 'tEXt' || type === 'zTXt') && pos + 8 + len <= buf.length) {
                const chunkData = buf.subarray(pos + 8, pos + 8 + len);
                const nul = chunkData.indexOf(0);
                if (nul > 0) {
                    const key = chunkData.toString('ascii', 0, nul);
                    if (key === 'chara' || key === 'ccv3') {
                        skip = true;
                        try {
                            const b64 = type === 'tEXt'
                                ? chunkData.toString('ascii', nul + 1)
                                : zlib.inflateSync(chunkData.subarray(nul + 2)).toString('ascii');
                            const parsed = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
                            if (!existingRoot || key === 'ccv3') existingRoot = parsed;
                        } catch { /* ignore */ }
                    }
                }
            }
            if (type === 'IEND') break;
            if (!skip) keptChunks.push(fullChunk);
            pos += 12 + len;
        }

        const root = existingRoot && typeof existingRoot === 'object' ? existingRoot : { spec: 'chara_card_v2', spec_version: '2.0', data: {} };
        const dataObj = root.data && typeof root.data === 'object' ? root.data : root;
        const applyField = (k, v) => {
            if (v === undefined) return;
            dataObj[k] = v;
            if (root !== dataObj && k in root) root[k] = v;
        };
        applyField('name', updates.name);
        applyField('description', updates.description);
        applyField('personality', updates.personality);
        applyField('scenario', updates.scenario);
        applyField('first_mes', updates.first_mes);
        if (updates.tags !== undefined) {
            const tagsArr = Array.isArray(updates.tags)
                ? updates.tags
                : String(updates.tags || '').split(',').map(t => t.trim()).filter(Boolean);
            applyField('tags', tagsArr);
        }

        const charaB64 = Buffer.from(JSON.stringify(root), 'utf8').toString('base64');
        const charaTextChunk = buildPngChunk('tEXt', Buffer.concat([Buffer.from('chara\0', 'ascii'), Buffer.from(charaB64, 'ascii')]));
        const iendChunk = buildPngChunk('IEND', Buffer.alloc(0));
        const outBuf = Buffer.concat([...keptChunks, charaTextChunk, iendChunk]);

        markPngWatchIgnored(pngPath);
        fs.writeFileSync(pngPath, outBuf);
        return outBuf;
    }

    function getSiblingInstallRoot() {
        const envSibling = String(process.env.NEXCORE_SIBLING_ROOT || '').trim();
        if (!envSibling) return '';
        return fs.existsSync(envSibling) ? path.resolve(envSibling) : '';
    }

    function mirrorCharacterPngToSibling(pngPath, outBuf = null) {
        if (!pngPath || !fs.existsSync(pngPath)) return;
        const siblingRoot = getSiblingInstallRoot();
        if (!siblingRoot) return;
        const activeRoot = path.resolve(process.cwd());
        const rel = path.relative(activeRoot, pngPath);
        if (!rel || rel.startsWith('..')) return;
        const siblingPath = path.join(siblingRoot, rel);
        fs.mkdirSync(path.dirname(siblingPath), { recursive: true });
        markPngWatchIgnored(siblingPath);
        fs.writeFileSync(siblingPath, outBuf || fs.readFileSync(pngPath));
    }

    let cachedDataCharDirs = null;
    let cachedDataCharDirsAt = 0;

    function getDataCharacterSearchDirs() {
        const now = Date.now();
        if (cachedDataCharDirs && (now - cachedDataCharDirsAt) < 60000) {
            return cachedDataCharDirs;
        }
        const dirs = [];
        const siblingRoot = getSiblingInstallRoot();
        const dataRoots = [
            path.join(process.cwd(), 'data'),
            ...(siblingRoot ? [path.join(siblingRoot, 'data')] : []),
        ];
        const seenRoots = new Set();
        for (const dataRoot of dataRoots) {
            const resolvedRoot = path.resolve(dataRoot);
            if (seenRoots.has(resolvedRoot) || !fs.existsSync(resolvedRoot)) continue;
            seenRoots.add(resolvedRoot);
            try {
                const userDirs = fs.readdirSync(resolvedRoot, { withFileTypes: true })
                    .filter(d => d.isDirectory())
                    .map(d => d.name);
                for (const u of userDirs) {
                    dirs.push(path.join(resolvedRoot, u, 'characters'));
                }
            } catch { /* ignore */ }
        }
        cachedDataCharDirs = dirs;
        cachedDataCharDirsAt = now;
        return dirs;
    }

    function findCharacterCardAsset(entity, meta = {}, req = null, { pathOnly = false } = {}) {
        const candidateNames = [...new Set([
            meta.avatar_file,
            meta.avatar,
            entity?.display_name ? `${entity.display_name}.png` : '',
        ].map(v => String(v || '').trim()).filter(Boolean))];

        const rawDirs = [];
        if (req?.user?.directories?.characters) {
            rawDirs.push(req.user.directories.characters);
        }
        rawDirs.push(path.join(process.cwd(), 'public', 'characters'));
        rawDirs.push(...getDataCharacterSearchDirs());

        const seenDirs = new Set();
        let foundPngPath = '';
        let foundDesc = '';
        for (const dir of rawDirs) {
            const resolvedDir = path.resolve(dir);
            if (seenDirs.has(resolvedDir)) continue;
            seenDirs.add(resolvedDir);
            for (const fname of candidateNames) {
                const p = path.join(resolvedDir, fname);
                if (!fs.existsSync(p)) continue;
                if (pathOnly) {
                    return { pngPath: p, description: '' };
                }
                if (!foundPngPath) foundPngPath = p;
                const card = readCharacterCardFromPng(p);
                if (card?.description) {
                    foundDesc = String(card.description).trim();
                    return { pngPath: p, description: foundDesc };
                }
            }
        }
        return { pngPath: foundPngPath, description: foundDesc };
    }

    function extractVisualProfile(rawText, meta = {}) {
        const text = String(rawText || '').replace(/\r\n/g, '\n').trim();
        const visualKeys = new Set([
            'physical attributes',
            'appearance',
            'visuals',
            'visual profile',
            'hair',
            'eyes',
            'face',
            'skin',
            'height',
            'build',
            'bust',
            'waist',
            'hips',
            'distinguishing features',
            'attire',
            'clothing',
            'outfit',
        ]);
        const nonVisualKeys = new Set([
            'name',
            'species',
            'role',
            'residence',
            'description',
            'background',
            'personality',
            'scenario',
            'first message',
            'first_mes',
            'addendum',
            'scent',
            'shoe size',
            'voice',
            'notes',
        ]);

        const sections = [];
        const labelRegex = /^([A-Za-z][A-Za-z0-9 _/-]{1,35}):\s*(.*)$/;
        let currentLabel = null;
        let currentLines = [];

        for (const line of text.split('\n')) {
            const m = line.match(labelRegex);
            if (m && (visualKeys.has(m[1].trim().toLowerCase()) || nonVisualKeys.has(m[1].trim().toLowerCase()))) {
                if (currentLabel !== null) {
                    sections.push({ label: currentLabel, value: currentLines.join(' ').replace(/\s+/g, ' ').trim() });
                }
                currentLabel = m[1].trim();
                currentLines = m[2] ? [m[2].trim()] : [];
            } else if (currentLabel !== null) {
                if (line.trim()) currentLines.push(line.trim());
            }
        }
        if (currentLabel !== null) {
            sections.push({ label: currentLabel, value: currentLines.join(' ').replace(/\s+/g, ' ').trim() });
        }

        const visualParts = [];
        for (const sec of sections) {
            if (visualKeys.has(sec.label.toLowerCase()) && sec.value) {
                visualParts.push(`${sec.label}: ${sec.value}`);
            }
        }

        const metaVisualFields = [
            ['Appearance', meta.appearance],
            ['Physical Attributes', meta.physical_attributes],
            ['Hair', meta.hair],
            ['Eyes', meta.eyes],
            ['Height', meta.height],
            ['Build', meta.build],
            ['Distinguishing Features', meta.distinguishing_features],
        ];
        const joinedLower = visualParts.join(' ').toLowerCase();
        for (const [label, val] of metaVisualFields) {
            const s = String(val || '').replace(/\s+/g, ' ').trim();
            if (s && !joinedLower.includes(s.toLowerCase())) {
                visualParts.push(`${label}: ${s}`);
            }
        }

        if (visualParts.length > 0) {
            return visualParts.join(' | ');
        }

        // Prose fallback: strip any inline Role:/Residence:/Background:/First Message: lines without truncating
        const cleanedLines = text
            .split('\n')
            .filter(l => !/^(name|species|role|residence|background|first message|first_mes|addendum)\s*:/i.test(l.trim()));
        return cleanedLines.join(' ').replace(/\s+/g, ' ').trim();
    }

    async function fetchSpriteEntityContext(db, entityId, req = null) {
        const [entRows] = await db.query(
            'SELECT entity_id, slug, display_name, home_realm_id, summary, metadata_json FROM entities WHERE entity_id = ? LIMIT 1',
            [entityId],
        );
        if (entRows.length === 0) return null;
        const entity = entRows[0];
        let meta = entity.metadata_json;
        if (typeof meta === 'string') {
            try { meta = JSON.parse(meta); } catch { meta = {}; }
        }
        meta = meta || {};

        const [stateRows] = await db.query(
            `SELECT r.predicate, r.notes, o.display_name AS object_name
             FROM entity_relationships r
             LEFT JOIN entities o ON o.entity_id = r.object_entity_id
             WHERE r.subject_entity_id = ?
               AND r.predicate IN ('currently_located_in', 'currently_wearing')`,
            [entityId],
        );

        let activeAttire = '';
        let location = '';
        for (const sr of stateRows) {
            if (sr.predicate === 'currently_located_in') {
                location = sr.object_name || '';
            }
            if (sr.predicate === 'currently_wearing') {
                const parsed = parseWearingNote(sr.notes);
                if (parsed.outfitId) {
                    const oMap = await fetchOutfitMapByIds(db, [parsed.outfitId]);
                    const o = oMap.get(parsed.outfitId);
                    if (o) activeAttire = `${o.outfit_name}: ${o.outfit_description}`;
                } else if (parsed.customText) {
                    activeAttire = parsed.customText;
                }
            }
        }

        const [defaultOutfitRows] = await db.query(
            `SELECT outfit_name, outfit_description FROM wardrobe_outfits
             WHERE entity_id = ? AND category <> 'protocol'
             ORDER BY is_active DESC, outfit_id ASC LIMIT 1`,
            [entityId],
        );
        const defaultAttire = defaultOutfitRows[0]
            ? `${defaultOutfitRows[0].outfit_name}: ${defaultOutfitRows[0].outfit_description}`
            : '';

        const cardAsset = findCharacterCardAsset(entity, meta, req);
        const cardDesc = cardAsset.description;
        const rawDesc = (cardDesc && cardDesc.length > String(entity.summary || '').length)
            ? cardDesc
            : String(entity.summary || '');
        const physicalProfile = extractVisualProfile(rawDesc, meta);

        const folderName = sanitizeCharacterFolderName(entity.display_name);
        return {
            entity,
            meta,
            physicalProfile,
            avatarPath: cardAsset.pngPath || '',
            folderName,
            location,
            activeAttire,
            defaultAttire,
        };
    }

    function resolveSpriteDirs(req, folderName) {
        const userCharRoot = req?.user?.directories?.characters
            || path.resolve(__dirname, '../../data/just-dave/characters');
        const userCharDir = path.join(userCharRoot, folderName);
        const exprSubDir = path.join(userCharDir, 'expressions');
        const extSpriteDir = path.resolve(__dirname, '../../public/scripts/extensions/third-party/nexcore/sprites', folderName);
        const legacyExtSpriteDir = path.resolve(__dirname, '../../public/scripts/extensions/third-party/lodge-lore/sprites', folderName);
        const setsRootDir = path.join(userCharDir, '_sets');
        const relTarget = req?.user?.directories?.characters
            ? `characters/${folderName}/`
            : `data/just-dave/characters/${folderName}/`;
        return { userCharDir, exprSubDir, extSpriteDir, legacyExtSpriteDir, setsRootDir, relTarget };
    }

    function getPngConstructor() {
        const reqPng = createRequire(import.meta.url);
        return reqPng(path.resolve(__dirname, '../../node_modules/pngjs')).PNG;
    }

    function analyzeSpriteSilhouette(filePathOrBuf) {
        try {
            const buf = Buffer.isBuffer(filePathOrBuf) ? filePathOrBuf : fs.readFileSync(filePathOrBuf);
            if (!buf || buf.length < 8 || buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return null;
            const PNG = getPngConstructor();
            const png = PNG.sync.read(buf);
            const { width, height, data } = png;
            if (!width || !height) return null;

            let minX = width, maxX = -1, minY = height, maxY = -1;
            let sumX = 0, sumY = 0, opaque = 0;
            const step = width * height > 1200000 ? 2 : 1;
            for (let y = 0; y < height; y += step) {
                for (let x = 0; x < width; x += step) {
                    const a = data[(y * width + x) * 4 + 3];
                    if (a > 24) {
                        opaque++;
                        sumX += x;
                        sumY += y;
                        if (x < minX) minX = x;
                        if (x > maxX) maxX = x;
                        if (y < minY) minY = y;
                        if (y > maxY) maxY = y;
                    }
                }
            }
            if (opaque === 0 || maxX < minX || maxY < minY) return null;
            return {
                width,
                height,
                comX: Number((sumX / opaque / width).toFixed(4)),
                comY: Number((sumY / opaque / height).toFixed(4)),
                heightRatio: Number(((maxY - minY + 1) / height).toFixed(4)),
                widthRatio: Number(((maxX - minX + 1) / width).toFixed(4)),
                bottomAnchorY: Number((maxY / height).toFixed(4)),
                topAnchorY: Number((minY / height).toFixed(4)),
            };
        } catch (err) {
            console.warn('[nexcore] analyzeSpriteSilhouette error:', err?.message || err);
            return null;
        }
    }

    function compareSilhouetteToAnchor(anchorMetrics, variantMetrics, isAnchor = false) {
        if (isAnchor) {
            return { status: 'anchor', label: 'Anchor', reasons: [] };
        }
        if (!anchorMetrics || !variantMetrics) {
            return { status: 'unknown', label: 'Unchecked', reasons: [] };
        }
        const deltaComX = Math.abs(variantMetrics.comX - anchorMetrics.comX);
        const deltaComY = Math.abs(variantMetrics.comY - anchorMetrics.comY);
        const deltaHeight = Math.abs(variantMetrics.heightRatio - anchorMetrics.heightRatio);
        const deltaBottom = Math.abs(variantMetrics.bottomAnchorY - anchorMetrics.bottomAnchorY);

        const reasons = [];
        if (deltaComX > 0.06 || deltaComY > 0.06) reasons.push('pose/center shift');
        if (deltaHeight > 0.08) reasons.push('zoom/scale drift');
        if (deltaBottom > 0.07) reasons.push('bottom crop/foot anchor shift');

        const consistent = reasons.length === 0;
        return {
            status: consistent ? 'consistent' : 'drift',
            label: consistent ? 'Consistent' : 'Drift Detected',
            reasons,
            deltas: {
                comX: Number(deltaComX.toFixed(3)),
                comY: Number(deltaComY.toFixed(3)),
                heightRatio: Number(deltaHeight.toFixed(3)),
                bottomAnchorY: Number(deltaBottom.toFixed(3)),
            },
        };
    }

    function readSetManifest(setDir) {
        const manifestPath = path.join(setDir, 'manifest.json');
        if (!fs.existsSync(manifestPath)) return { sprites: {} };
        try {
            const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            return parsed && typeof parsed === 'object' ? parsed : { sprites: {} };
        } catch {
            return { sprites: {} };
        }
    }

    function writeSetManifest(setDir, manifest) {
        fs.mkdirSync(setDir, { recursive: true });
        fs.writeFileSync(path.join(setDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    }

    function getSiblingExtSpriteDir(folderName) {
        const siblingRoot = getSiblingInstallRoot();
        if (!siblingRoot) return '';
        return path.join(siblingRoot, 'public', 'scripts', 'extensions', 'third-party', 'nexcore', 'sprites', folderName);
    }

    function getSiblingUserCharDir(req, folderName) {
        const siblingRoot = getSiblingInstallRoot();
        if (!siblingRoot) return '';
        const handle = req?.user?.profile?.handle || 'default-user';
        return path.join(siblingRoot, 'data', handle, 'characters', folderName);
    }

    function mirrorSetDirToSibling(req, folderName, setSlug) {
        const siblingUser = getSiblingUserCharDir(req, folderName);
        if (!siblingUser) return;
        const { setsRootDir } = resolveSpriteDirs(req, folderName);
        const srcSetDir = path.join(setsRootDir, setSlug);
        const dstSetDir = path.join(siblingUser, '_sets', setSlug);
        if (!fs.existsSync(srcSetDir)) return;
        fs.mkdirSync(dstSetDir, { recursive: true });
        for (const f of fs.readdirSync(srcSetDir)) {
            const srcFile = path.join(srcSetDir, f);
            if (fs.statSync(srcFile).isFile()) {
                fs.copyFileSync(srcFile, path.join(dstSetDir, f));
            }
        }
    }

    function removeSiblingSetDir(req, folderName, setSlug) {
        const siblingUser = getSiblingUserCharDir(req, folderName);
        if (!siblingUser) return;
        const dstSetDir = path.join(siblingUser, '_sets', setSlug);
        if (fs.existsSync(dstSetDir)) {
            fs.rmSync(dstSetDir, { recursive: true, force: true });
        }
    }

    function syncActiveSetFilesToDirs(setDir, dirs, validEmotionKeys = []) {
        if (!fs.existsSync(setDir)) return;
        const allowedSet = new Set(validEmotionKeys.map(k => `${k.toLowerCase()}.png`));
        const setFiles = fs.readdirSync(setDir).filter(f => f.toLowerCase().endsWith('.png'));

        for (const dir of dirs.filter(Boolean)) {
            fs.mkdirSync(dir, { recursive: true });
            if (allowedSet.size > 0) {
                for (const existing of fs.readdirSync(dir)) {
                    if (existing.toLowerCase().endsWith('.png') && !allowedSet.has(existing.toLowerCase())) {
                        // Keep only emotions belonging to active sprite set
                        try { fs.unlinkSync(path.join(dir, existing)); } catch { /* ignore */ }
                    }
                }
            }
            for (const f of setFiles) {
                fs.copyFileSync(path.join(setDir, f), path.join(dir, f));
            }
        }
    }

    async function getEntitySpriteEmotions(db, entityId) {
        let activeKeySet = null;
        try {
            const [[cfgRow]] = await db.query(
                `SELECT setting_value FROM lore_settings WHERE setting_key = ? LIMIT 1`,
                [`sprite_active_keys_${entityId}`],
            );
            if (cfgRow?.setting_value) {
                const parsed = JSON.parse(cfgRow.setting_value);
                if (Array.isArray(parsed) && parsed.length > 0) {
                    activeKeySet = new Set(parsed.map(k => String(k).toLowerCase()));
                }
            }
        } catch { /* ignore */ }
        const [customRows] = await db.query(
            `SELECT emotion_key, label, instruction FROM character_custom_emotions WHERE entity_id = ? ORDER BY id ASC`,
            [entityId],
        );
        const custom = customRows.map(r => ({
            key: String(r.emotion_key).toLowerCase(),
            label: r.label,
            instruction: r.instruction,
            isCustom: true,
        }));
        const baseList = activeKeySet
            ? SPRITE_EMOTIONS.filter(e => activeKeySet.has(e.key.toLowerCase()))
            : SPRITE_EMOTIONS;
        return [...baseList.map(e => ({ ...e, isCustom: false })), ...custom];
    }

    async function ensureDefaultSpriteSet(db, req, entityId, folderName, defaultAttireText = '') {
        await ensureLoreSettingsTable(db);
        const [existingSets] = await db.query(
            `SELECT * FROM character_sprite_sets WHERE entity_id = ? ORDER BY is_active DESC, set_id ASC`,
            [entityId],
        );
        const { userCharDir, extSpriteDir, setsRootDir } = resolveSpriteDirs(req, folderName);
        if (existingSets.length > 0) {
            return existingSets;
        }

        const defaultSetDir = path.join(setsRootDir, 'default');
        fs.mkdirSync(defaultSetDir, { recursive: true });
        let importedCount = 0;
        const emotions = await getEntitySpriteEmotions(db, entityId);
        for (const em of emotions) {
            const src = findFileCaseInsensitive(userCharDir, `${em.key}.png`) || findFileCaseInsensitive(extSpriteDir, `${em.key}.png`);
            if (src) {
                fs.copyFileSync(src, path.join(defaultSetDir, `${em.key}.png`));
                importedCount++;
            }
        }
        writeSetManifest(defaultSetDir, {
            set_slug: 'default',
            set_name: 'Default Set',
            framing_preset: 'waist_up',
            updated_at: new Date().toISOString(),
            sprites: {},
        });

        await db.query(
            `INSERT IGNORE INTO character_sprite_sets
                (entity_id, set_slug, set_name, framing_preset, attire_text, is_active, sprite_count)
             VALUES (?, 'default', 'Default Set', 'waist_up', ?, 1, ?)`,
            [entityId, defaultAttireText || null, importedCount],
        );
        const [seeded] = await db.query(
            `SELECT * FROM character_sprite_sets WHERE entity_id = ? ORDER BY is_active DESC, set_id ASC`,
            [entityId],
        );
        return seeded;
    }

    function findFileCaseInsensitive(dirPath, targetFileName) {
        if (!dirPath || !fs.existsSync(dirPath)) return '';
        const exact = path.join(dirPath, targetFileName);
        if (fs.existsSync(exact) && fs.statSync(exact).size > 0) return exact;
        const lower = targetFileName.toLowerCase();
        try {
            const entries = fs.readdirSync(dirPath);
            const hit = entries.find(n => n.toLowerCase() === lower);
            if (hit) {
                const p = path.join(dirPath, hit);
                if (fs.statSync(p).size > 0) return p;
            }
        } catch { /* ignore */ }
        return '';
    }

    function findDirCaseInsensitive(parentDir, folderName) {
        if (!parentDir || !folderName || !fs.existsSync(parentDir)) return '';
        const exact = path.join(parentDir, folderName);
        if (fs.existsSync(exact) && fs.statSync(exact).isDirectory()) return folderName;
        const lower = folderName.toLowerCase();
        try {
            const entries = fs.readdirSync(parentDir, { withFileTypes: true });
            const hit = entries.find(d => d.isDirectory() && d.name.toLowerCase() === lower);
            if (hit) return hit.name;
        } catch { /* ignore */ }
        return '';
    }

    function buildSpriteInventory(req, folderName, options = {}) {
        const userCharRoot = req?.user?.directories?.characters
            || path.resolve(__dirname, '../../data/just-dave/characters');
        const resolvedFolder = findDirCaseInsensitive(userCharRoot, folderName) || folderName;
        const { userCharDir, extSpriteDir, legacyExtSpriteDir, setsRootDir, relTarget } = resolveSpriteDirs(req, resolvedFolder);
        const setSlug = options.setSlug ? String(options.setSlug).trim() : '';
        const emotionsList = Array.isArray(options.emotions) && options.emotions.length > 0
            ? options.emotions
            : SPRITE_EMOTIONS.map(e => ({ ...e, isCustom: false }));
        const setDir = setSlug ? path.join(setsRootDir, setSlug) : '';
        const manifest = setDir ? readSetManifest(setDir) : { sprites: {} };

        // Also discover any custom PNGs in active folder when called without explicit emotionsList (stage switcher)
        const emotionKeysSeen = new Set(emotionsList.map(e => e.key.toLowerCase()));
        const fullEmotionList = [...emotionsList];
        if (!options.emotions) {
            const scanDir = setDir && fs.existsSync(setDir) ? setDir : (fs.existsSync(userCharDir) ? userCharDir : extSpriteDir);
            if (scanDir && fs.existsSync(scanDir)) {
                for (const fname of fs.readdirSync(scanDir)) {
                    if (!fname.toLowerCase().endsWith('.png')) continue;
                    const key = fname.slice(0, -4).toLowerCase();
                    if (!emotionKeysSeen.has(key)) {
                        emotionKeysSeen.add(key);
                        fullEmotionList.push({
                            key,
                            label: key.charAt(0).toUpperCase() + key.slice(1),
                            instruction: `${key} facial expression`,
                            isCustom: true,
                        });
                    }
                }
            }
        }

        // Compute/load anchor silhouette metrics from neutral.png
        let anchorMetrics = manifest?.sprites?.neutral?.metrics || null;
        if (!anchorMetrics) {
            const neutralFile = setDir
                ? findFileCaseInsensitive(setDir, 'neutral.png')
                : (findFileCaseInsensitive(userCharDir, 'neutral.png') || findFileCaseInsensitive(extSpriteDir, 'neutral.png'));
            if (neutralFile) {
                anchorMetrics = analyzeSpriteSilhouette(neutralFile);
            }
        }

        const sprites = {};
        let existingCount = 0;
        let manifestDirty = false;

        for (const em of fullEmotionList) {
            const setFile = setDir ? findFileCaseInsensitive(setDir, `${em.key}.png`) : '';
            const userFile = setDir ? '' : findFileCaseInsensitive(userCharDir, `${em.key}.png`);
            const extFile = setDir ? '' : findFileCaseInsensitive(extSpriteDir, `${em.key}.png`);
            const legacyExtFile = (!setDir && !userFile && !extFile) ? findFileCaseInsensitive(legacyExtSpriteDir, `${em.key}.png`) : '';
            if (!setDir && userFile && !extFile) {
                fs.mkdirSync(extSpriteDir, { recursive: true });
                fs.copyFileSync(userFile, path.join(extSpriteDir, `${em.key}.png`));
            }
            const activeFile = setDir ? setFile : (userFile || extFile || legacyExtFile);
            const exists = Boolean(activeFile);
            if (exists) existingCount++;
            const mtime = exists ? Math.floor(fs.statSync(activeFile).mtimeMs) : 0;
            const actualName = activeFile ? path.basename(activeFile) : `${em.key}.png`;

            let metrics = manifest?.sprites?.[em.key]?.metrics || null;
            if (exists && (!metrics || manifest?.sprites?.[em.key]?.mtime !== mtime)) {
                metrics = analyzeSpriteSilhouette(activeFile);
                if (setDir && metrics) {
                    manifest.sprites = manifest.sprites || {};
                    manifest.sprites[em.key] = { mtime, metrics };
                    manifestDirty = true;
                }
            }
            const consistency = exists
                ? compareSilhouetteToAnchor(anchorMetrics, metrics, em.key === 'neutral')
                : null;

            let url = null;
            let publicUrl = null;
            if (exists) {
                if (setDir) {
                    url = `/api/plugins/nexcore/sprites/set-file/${encodeURIComponent(resolvedFolder)}/${encodeURIComponent(setSlug)}/${encodeURIComponent(actualName)}?t=${mtime}`;
                    publicUrl = url;
                } else if (legacyExtFile && !userFile && !extFile) {
                    url = `/scripts/extensions/third-party/lodge-lore/sprites/${encodeURIComponent(resolvedFolder)}/${encodeURIComponent(actualName)}?t=${mtime}`;
                    publicUrl = url;
                } else {
                    url = `/scripts/extensions/third-party/nexcore/sprites/${encodeURIComponent(resolvedFolder)}/${encodeURIComponent(actualName)}?t=${mtime}`;
                    publicUrl = userFile
                        ? `/characters/${encodeURIComponent(resolvedFolder)}/${encodeURIComponent(actualName)}?t=${mtime}`
                        : url;
                }
            }

            sprites[em.key] = {
                emotion: em.key,
                label: em.label,
                isCustom: Boolean(em.isCustom),
                exists,
                url,
                publicUrl,
                mtime,
                consistency,
            };
        }

        if (manifestDirty && setDir) {
            writeSetManifest(setDir, manifest);
        }

        return { userCharDir, extSpriteDir, setsRootDir, relTarget, folderName: resolvedFolder, sprites, existingCount };
    }

    let cachedRemoveBackgroundFn = null;
    async function getNeuralRemoveBackground() {
        if (cachedRemoveBackgroundFn) return cachedRemoveBackgroundFn;
        const { pathToFileURL } = await import('node:url');
        const modUrl = pathToFileURL(path.join(__dirname, 'node_modules/@imgly/background-removal-node/dist/index.mjs')).href;
        const mod = await import(modUrl);
        cachedRemoveBackgroundFn = mod.removeBackground || mod.default;
        return cachedRemoveBackgroundFn;
    }

    function stripBackdropBorderFallback(rawBuffer, PNG) {
        if (rawBuffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
            return rawBuffer;
        }
        const png = PNG.sync.read(rawBuffer);
        const { width, height, data } = png;

        const corners = [
            0,
            (width - 1) * 4,
            ((height - 1) * width) * 4,
            ((height - 1) * width + (width - 1)) * 4,
        ];
        let bgR = 0, bgG = 0, bgB = 0;
        for (const idx of corners) {
            bgR += data[idx];
            bgG += data[idx + 1];
            bgB += data[idx + 2];
        }
        bgR /= 4;
        bgG /= 4;
        bgB /= 4;

        const colorDist = (pIdx) => {
            const dr = data[pIdx] - bgR;
            const dg = data[pIdx + 1] - bgG;
            const db = data[pIdx + 2] - bgB;
            return Math.sqrt(dr * dr + dg * dg + db * db);
        };

        const tol = 34;
        const softTol = 58;
        const visited = new Uint8Array(width * height);
        const queue = new Int32Array(width * height);
        let qHead = 0;
        let qTail = 0;

        const enqueue = (x, y) => {
            if (x < 0 || x >= width || y < 0 || y >= height) return;
            const pos = y * width + x;
            if (visited[pos]) return;
            const d = colorDist(pos * 4);
            if (d <= softTol) {
                visited[pos] = 1;
                queue[qTail++] = pos;
            }
        };

        for (let x = 0; x < width; x++) {
            enqueue(x, 0);
            enqueue(x, height - 1);
        }
        for (let y = 0; y < height; y++) {
            enqueue(0, y);
            enqueue(width - 1, y);
        }

        while (qHead < qTail) {
            const pos = queue[qHead++];
            const pIdx = pos * 4;
            const d = colorDist(pIdx);
            if (d <= tol) {
                data[pIdx + 3] = 0;
            } else {
                const alpha = Math.round(((d - tol) / (softTol - tol)) * data[pIdx + 3]);
                data[pIdx + 3] = Math.max(0, Math.min(255, alpha));
            }
            const x = pos % width;
            const y = (pos - x) / width;
            if (d <= tol + 8) {
                enqueue(x + 1, y);
                enqueue(x - 1, y);
                enqueue(x, y + 1);
                enqueue(x, y - 1);
            }
        }

        return PNG.sync.write(png, { colorType: 6 });
    }

    async function stripBackdropToTransparentPng(rawBuffer, edgeFeatherPx = 1) {
        const { createRequire } = await import('node:module');
        const { pathToFileURL } = await import('node:url');
        const reqPng = createRequire(import.meta.url);
        const { PNG } = reqPng(path.resolve(__dirname, '../../node_modules/pngjs'));
        const feather = Math.max(0, Math.min(3, Math.round(Number(edgeFeatherPx) || 0)));

        const isPng = rawBuffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
        if (isPng) {
            const prePng = PNG.sync.read(rawBuffer);
            const { width, height, data } = prePng;
            let transparentBorder = 0;
            const borderSampleCount = (width + height) * 2;
            for (let x = 0; x < width; x++) {
                if (data[x * 4 + 3] < 20) transparentBorder++;
                if (data[((height - 1) * width + x) * 4 + 3] < 20) transparentBorder++;
            }
            for (let y = 0; y < height; y++) {
                if (data[(y * width) * 4 + 3] < 20) transparentBorder++;
                if (data[(y * width + (width - 1)) * 4 + 3] < 20) transparentBorder++;
            }
            if (transparentBorder > borderSampleCount * 0.15) {
                return PNG.sync.write(prePng, { colorType: 6 });
            }
        }

        try {
            const t0 = Date.now();
            const removeBackground = await getNeuralRemoveBackground();
            const distUrl = pathToFileURL(path.join(__dirname, 'node_modules/@imgly/background-removal-node/dist/')).href;
            const blob = new Blob([rawBuffer], { type: isPng ? 'image/png' : 'image/jpeg' });
            const outBlob = await removeBackground(blob, {
                publicPath: distUrl,
                model: 'medium',
                output: { format: 'image/png' },
            });
            const segBuf = Buffer.from(await outBlob.arrayBuffer());
            const png = PNG.sync.read(segBuf);
            const { width, height, data } = png;

            // Subtle alpha edge cleanup to eliminate dark/light fringe haloing
            for (let i = 0; i < data.length; i += 4) {
                const a = data[i + 3];
                if (a < 14) {
                    data[i + 3] = 0;
                } else if (a > 246) {
                    data[i + 3] = 255;
                } else if (data[i] > 235 && data[i + 1] > 235 && data[i + 2] > 235 && a < 140) {
                    data[i + 3] = Math.round(a * 0.45);
                }
            }

            if (feather > 0 && width > 4 && height > 4) {
                for (let pass = 0; pass < feather; pass++) {
                    const alphaCopy = new Uint8Array(width * height);
                    for (let p = 0; p < width * height; p++) alphaCopy[p] = data[p * 4 + 3];
                    for (let y = 1; y < height - 1; y++) {
                        for (let x = 1; x < width - 1; x++) {
                            const pos = y * width + x;
                            const a = alphaCopy[pos];
                            if (a === 0) continue;
                            const minNeighbor = Math.min(
                                alphaCopy[pos - 1],
                                alphaCopy[pos + 1],
                                alphaCopy[pos - width],
                                alphaCopy[pos + width],
                            );
                            if (minNeighbor < 30 && a < 220) {
                                data[pos * 4 + 3] = Math.round(a * 0.45);
                            } else if (minNeighbor === 0 && data[pos * 4] > 205 && data[pos * 4 + 1] > 205 && data[pos * 4 + 2] > 205) {
                                data[pos * 4 + 3] = Math.round(a * 0.55);
                            }
                        }
                    }
                }
            }

            const outBuf = PNG.sync.write(png, { colorType: 6 });
            console.log(`[nexcore] Sprite masked via @imgly/background-removal-node (medium, feather=${feather}px, ${Date.now() - t0}ms, ${width}x${height})`);
            return outBuf;
        } catch (segErr) {
            console.warn(`[nexcore] Neural segmentation failed (${segErr.message}); falling back to border flood-fill.`);
            return stripBackdropBorderFallback(rawBuffer, PNG);
        }
    }

    const VERTEX_REGION_POOL = [
        'australia-southeast1',
        'asia-northeast1',
        'asia-northeast3',
        'global',
        'us-central1',
        'us-east4',
        'us-west1',
        'europe-west1',
    ];
    const sleepMs = (ms) => new Promise(resolve => setTimeout(resolve, ms));

    async function callVertexOrGeminiImage(req, { model, parts, aspectRatio = '3:4', region = 'auto' }) {
        const payload = {
            contents: [{ role: 'user', parts }],
            generationConfig: {
                responseModalities: ['IMAGE', 'TEXT'],
                ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}),
            },
        };

        let upstream = null;
        let authSource = 'vertexai';
        let regionUsed = region || 'australia-southeast1';
        const vertexCreds = await resolveVertexServiceAccount(req);
        if (vertexCreds) {
            const { accessToken, projectId } = vertexCreds;
            const callVertex = async (location) => {
                const host = location === 'global'
                    ? 'https://aiplatform.googleapis.com'
                    : `https://${location}-aiplatform.googleapis.com`;
                const endpoint = `${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
                console.log(`[nexcore] Sprite/Image -> Vertex AI (${endpoint})`);
                return fetch(endpoint, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${accessToken}`,
                    },
                    body: JSON.stringify(payload),
                });
            };

            const reqRegion = String(region || 'auto').trim();
            if (reqRegion === 'auto') {
                const attempts = VERTEX_REGION_POOL;
                for (let i = 0; i < attempts.length; i++) {
                    const loc = attempts[i];
                    regionUsed = loc;
                    upstream = await callVertex(loc);
                    if (upstream.ok) break;
                    if (upstream.status === 429 && i < attempts.length - 1) {
                        console.warn(`[nexcore] Vertex AI 429 on ${loc}, waiting 2500ms and rotating to ${attempts[i + 1]}...`);
                        await sleepMs(2500);
                        continue;
                    }
                    if ((upstream.status === 404 || upstream.status === 400) && i < attempts.length - 1) {
                        const errPreview = await upstream.clone().text().catch(() => '');
                        if (/not found|location|global|publisher model/i.test(errPreview)) {
                            console.warn(`[nexcore] Vertex AI ${upstream.status} on ${loc}, trying ${attempts[i + 1]}...`);
                            continue;
                        }
                    }
                    break;
                }
            } else {
                regionUsed = reqRegion;
                upstream = await callVertex(reqRegion);
            }
        } else {
            authSource = 'makersuite';
            regionUsed = 'makersuite';
            const apiKey = await resolveGeminiApiKey(req);
            if (!apiKey) {
                throw new Error('No Vertex AI Service Account or GEMINI_API_KEY configured.');
            }
            const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
            upstream = await fetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{ parts }],
                    generationConfig: {
                        responseModalities: ['IMAGE'],
                        ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}),
                    },
                }),
            });
        }

        const rawText = await upstream.text();
        let data = null;
        try { data = JSON.parse(rawText); } catch { /* keep */ }
        if (!upstream.ok) {
            throw new Error(data?.error?.message || rawText.slice(0, 400) || `Upstream HTTP ${upstream.status}`);
        }
        const outParts = data?.candidates?.[0]?.content?.parts || [];
        const imgPart = outParts.find(p => p?.inlineData?.data || p?.inline_data?.data);
        const inline = imgPart?.inlineData || imgPart?.inline_data;
        if (!inline?.data) {
            throw new Error(`Model ${model} returned no inlineData image (${data?.candidates?.[0]?.finishReason || 'unknown'}).`);
        }
        return {
            base64: inline.data,
            mimeType: inline.mimeType || inline.mime_type || 'image/png',
            authSource,
            regionUsed,
        };
    }

    const SPRITE_ENDPOINTS_FILE = path.join(__dirname, 'sprite-endpoints.json');
    const VALID_SPRITE_PROVIDERS = new Set(['vertex_gemini', 'vertex_imagen', 'aistudio_gemini', 'pixellab', 'custom_rest']);

    function buildDefaultSpriteEndpointsConfig() {
        return {
            activeEndpointId: 'aistudio-gemini-default',
            endpoints: [
                {
                    id: 'aistudio-gemini-default',
                    name: 'Google AI Studio (Gemini 2.5 Flash Image)',
                    providerType: 'aistudio_gemini',
                    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
                    model: 'gemini-2.5-flash-image',
                    projectId: '',
                    location: '',
                    authType: 'api_key',
                    secretRef: 'api_key_makersuite',
                    apiKey: '',
                    extraOptions: {},
                },
                {
                    id: 'openrouter-image-default',
                    name: 'OpenRouter (Image)',
                    providerType: 'custom_rest',
                    baseUrl: 'https://openrouter.ai/api/v1/chat/completions',
                    model: 'google/gemini-2.5-flash-image',
                    projectId: '',
                    location: '',
                    authType: 'bearer',
                    secretRef: 'api_key_openrouter',
                    apiKey: '',
                    extraOptions: {
                        responsePath: 'choices[0].message.images[0].image_url.url',
                        payloadTemplate: '{"model":"{{model}}","messages":[{"role":"user","content":"{{prompt}}"}],"modalities":["image","text"]}',
                    },
                },
            ],
        };
    }

    function loadSpriteEndpointsConfig() {
        const defaults = buildDefaultSpriteEndpointsConfig();
        try {
            if (!fs.existsSync(SPRITE_ENDPOINTS_FILE)) {
                const seeded = { ...defaults, _seededOpenRouterPreset: true };
                fs.writeFileSync(SPRITE_ENDPOINTS_FILE, JSON.stringify(seeded, null, 2), { mode: 0o600 });
                return seeded;
            }
            const raw = fs.readFileSync(SPRITE_ENDPOINTS_FILE, 'utf8');
            const parsed = JSON.parse(raw);
            const list = Array.isArray(parsed?.endpoints) ? parsed.endpoints.filter(e => e && e.id && VALID_SPRITE_PROVIDERS.has(e.providerType)) : [];
            if (list.length === 0) {
                const seeded = { ...defaults, _seededOpenRouterPreset: true };
                fs.writeFileSync(SPRITE_ENDPOINTS_FILE, JSON.stringify(seeded, null, 2), { mode: 0o600 });
                return seeded;
            }
            let mutated = false;
            if (!parsed?._seededOpenRouterPreset && !list.some(e => e.id === 'openrouter-image-default')) {
                const openRouterPreset = defaults.endpoints.find(e => e.id === 'openrouter-image-default');
                if (openRouterPreset) {
                    list.push(openRouterPreset);
                    mutated = true;
                }
            } else if (!parsed?._seededOpenRouterPreset) {
                mutated = true;
            }
            const activeId = list.some(e => e.id === parsed?.activeEndpointId) ? parsed.activeEndpointId : list[0].id;
            const result = { activeEndpointId: activeId, endpoints: list, _seededOpenRouterPreset: true };
            if (mutated) {
                fs.writeFileSync(SPRITE_ENDPOINTS_FILE, JSON.stringify(result, null, 2), { mode: 0o600 });
            }
            return result;
        } catch (err) {
            console.warn('[nexcore] Failed reading sprite-endpoints.json, using defaults:', err.message);
            return defaults;
        }
    }

    function saveSpriteEndpointsConfig(cfg) {
        const clean = {
            activeEndpointId: String(cfg?.activeEndpointId || '').trim(),
            endpoints: Array.isArray(cfg?.endpoints) ? cfg.endpoints : [],
            _seededOpenRouterPreset: true,
        };
        if (clean.endpoints.length > 0 && !clean.endpoints.some(e => e.id === clean.activeEndpointId)) {
            clean.activeEndpointId = clean.endpoints[0].id;
        }
        fs.writeFileSync(SPRITE_ENDPOINTS_FILE, JSON.stringify(clean, null, 2), { mode: 0o600 });
        return clean;
    }

    function maskSpriteEndpoint(ep, { vertexConnected = false, geminiKeyReady = false, openrouterKeyReady = false } = {}) {
        const rawKey = String(ep.apiKey || '').trim();
        let authReady = false;
        let authLabel = 'Not Configured';
        if (ep.providerType === 'vertex_gemini' || ep.providerType === 'vertex_imagen') {
            authReady = vertexConnected;
            authLabel = vertexConnected ? 'Vertex: Connected' : 'Vertex: Not Configured';
        } else if (ep.providerType === 'aistudio_gemini') {
            authReady = Boolean(rawKey) || geminiKeyReady;
            authLabel = authReady ? 'Key: Ready' : 'Needs API Key';
        } else if (ep.providerType === 'pixellab') {
            authReady = Boolean(rawKey);
            authLabel = authReady ? 'Key: Ready' : 'Needs API Key';
        } else if (ep.providerType === 'custom_rest') {
            const authType = String(ep.authType || 'bearer').toLowerCase();
            const usesOpenRouterSecret = ep.secretRef === 'api_key_openrouter';
            authReady = authType === 'none' || Boolean(rawKey) || (usesOpenRouterSecret && openrouterKeyReady);
            authLabel = authType === 'none' ? 'No Auth' : (authReady ? 'Key: Ready' : 'Needs API Key');
        }
        return {
            id: ep.id,
            name: ep.name,
            providerType: ep.providerType,
            baseUrl: ep.baseUrl || '',
            model: ep.model || '',
            projectId: ep.projectId || '',
            location: ep.location || '',
            authType: ep.authType || '',
            secretRef: ep.secretRef || '',
            hasSecret: Boolean(rawKey),
            secretPreview: rawKey ? `\u2022\u2022\u2022\u2022${rawKey.slice(-4)}` : '',
            extraOptions: ep.extraOptions || {},
            authReady,
            authLabel,
        };
    }

    function extractByJsonPath(obj, dotPath) {
        if (!obj || !dotPath) return undefined;
        const normalized = String(dotPath).replace(/\[(\d+)\]/g, '.$1');
        const tokens = normalized.split('.').map(t => t.trim()).filter(Boolean);
        let cur = obj;
        for (const tok of tokens) {
            if (cur === null || cur === undefined) return undefined;
            cur = cur[tok];
        }
        return cur;
    }

    function mapAspectToDimensions(aspectRatio, extraOptions = {}) {
        const customW = Number(extraOptions?.width);
        const customH = Number(extraOptions?.height);
        if (Number.isInteger(customW) && customW > 0 && Number.isInteger(customH) && customH > 0) {
            return { width: customW, height: customH };
        }
        if (aspectRatio === '2:3') return { width: 192, height: 288 };
        if (aspectRatio === '9:16') return { width: 144, height: 256 };
        return { width: 192, height: 256 };
    }

    async function callSpriteEndpointAdapter(req, { endpointId = '', model = '', parts = [], aspectRatio = '3:4', seed = null, apiKeyOverride = '' }) {
        const cfg = loadSpriteEndpointsConfig();
        let profile = (endpointId && cfg.endpoints.find(e => e.id === endpointId))
            || cfg.endpoints.find(e => e.id === cfg.activeEndpointId)
            || cfg.endpoints[0];

        if (!profile) {
            throw new Error('No sprite endpoint profile configured.');
        }

        const activeModel = String(model || profile.model || 'gemini-2.5-flash-image').trim() || 'gemini-2.5-flash-image';
        const provider = profile.providerType;
        const textPrompt = parts.map(p => p?.text || '').filter(Boolean).join(' ');
        const inlineParts = parts.filter(p => p?.inlineData?.data || p?.inline_data?.data);
        const firstAnchorB64 = inlineParts[0]?.inlineData?.data || inlineParts[0]?.inline_data?.data || '';
        if (inlineParts.length > 0) {
            const mimes = inlineParts.map(p => p?.inlineData?.mimeType || p?.inline_data?.mime_type || 'image/png').join(', ');
            console.log(`[nexcore] Sprite/Image -> attaching ${inlineParts.length} inlineData reference image(s) (${mimes}) for ${provider}/${activeModel}`);
        }

        if (provider === 'vertex_gemini') {
            const vertexCreds = await resolveVertexServiceAccount(req);
            if (!vertexCreds) {
                throw new Error('GCP Vertex AI Service Account (vertexai_service_account_json) is not configured.');
            }
            const projectId = String(vertexCreds.projectId || profile.projectId || '').trim();
            const loc = String(profile.location || 'australia-southeast1').trim() || 'australia-southeast1';
            const locationsToTry = loc === 'auto' ? VERTEX_REGION_POOL : [loc];
            const payload = {
                contents: [{ role: 'user', parts }],
                generationConfig: {
                    responseModalities: ['IMAGE', 'TEXT'],
                    ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}),
                    ...(Number.isInteger(seed) && seed > 0 ? { seed } : {}),
                },
            };

            let lastErr = null;
            for (let i = 0; i < locationsToTry.length; i++) {
                const region = locationsToTry[i];
                const host = region === 'global'
                    ? 'https://aiplatform.googleapis.com'
                    : `https://${region}-aiplatform.googleapis.com`;
                const endpoint = `${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/publishers/google/models/${encodeURIComponent(activeModel)}:generateContent`;
                console.log(`[nexcore] Sprite/Image -> Vertex Gemini (${region}/${activeModel})`);
                const upstream = await fetch(endpoint, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${vertexCreds.accessToken}`,
                    },
                    body: JSON.stringify(payload),
                });
                const rawText = await upstream.text();
                let data = null;
                try { data = JSON.parse(rawText); } catch { /* keep */ }
                if (upstream.ok) {
                    const outParts = data?.candidates?.[0]?.content?.parts || [];
                    const imgPart = outParts.find(p => p?.inlineData?.data || p?.inline_data?.data);
                    const inline = imgPart?.inlineData || imgPart?.inline_data;
                    if (!inline?.data) {
                        throw new Error(`Vertex Gemini (${activeModel}) returned no inlineData image (${data?.candidates?.[0]?.finishReason || 'unknown'}).`);
                    }
                    return {
                        base64: inline.data,
                        mimeType: inline.mimeType || inline.mime_type || 'image/png',
                        authSource: 'vertex_gemini',
                        regionUsed: region,
                        modelUsed: activeModel,
                        endpointId: profile.id,
                    };
                }
                const errMsg = data?.error?.message || rawText.slice(0, 400) || `Upstream HTTP ${upstream.status}`;
                lastErr = new Error(`[${profile.name}] HTTP ${upstream.status}: ${errMsg}`);
                if (upstream.status === 429 && i < locationsToTry.length - 1) {
                    await sleepMs(2000);
                    continue;
                }
                if ((upstream.status === 404 || upstream.status === 400) && i < locationsToTry.length - 1) {
                    continue;
                }
                throw lastErr;
            }
            throw lastErr || new Error('Vertex Gemini image generation failed.');
        }

        if (provider === 'vertex_imagen') {
            const vertexCreds = await resolveVertexServiceAccount(req);
            if (!vertexCreds) {
                throw new Error('GCP Vertex AI Service Account (vertexai_service_account_json) is not configured.');
            }
            const projectId = String(vertexCreds.projectId || profile.projectId || '').trim();
            const region = String(profile.location || 'us-central1').trim() || 'us-central1';
            const host = region === 'global'
                ? 'https://aiplatform.googleapis.com'
                : `https://${region}-aiplatform.googleapis.com`;
            const endpoint = `${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/publishers/google/models/${encodeURIComponent(activeModel)}:predict`;
            console.log(`[nexcore] Sprite/Image -> Vertex Imagen (${region}/${activeModel})`);
            const upstream = await fetch(endpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${vertexCreds.accessToken}`,
                },
                body: JSON.stringify({
                    instances: [{ prompt: textPrompt }],
                    parameters: {
                        sampleCount: 1,
                        aspectRatio: aspectRatio || '3:4',
                        ...(Number.isInteger(seed) && seed > 0 ? { seed } : {}),
                    },
                }),
            });
            const rawText = await upstream.text();
            let data = null;
            try { data = JSON.parse(rawText); } catch { /* keep */ }
            if (!upstream.ok) {
                const errMsg = data?.error?.message || rawText.slice(0, 400) || `Upstream HTTP ${upstream.status}`;
                throw new Error(`[${profile.name}] HTTP ${upstream.status}: ${errMsg}`);
            }
            const b64 = data?.predictions?.[0]?.bytesBase64Encoded;
            if (!b64) {
                throw new Error(`Vertex Imagen (${activeModel}) returned no prediction image.`);
            }
            return {
                base64: b64,
                mimeType: data?.predictions?.[0]?.mimeType || 'image/png',
                authSource: 'vertex_imagen',
                regionUsed: region,
                modelUsed: activeModel,
                endpointId: profile.id,
                warning: inlineParts.length > 0 ? `Model ${activeModel} (Vertex Imagen) is text-to-image only and does not support visual reference conditioning.` : null,
            };
        }

        if (provider === 'aistudio_gemini') {
            const apiKey = String(apiKeyOverride || profile.apiKey || '').trim() || await resolveGeminiApiKey(req);
            if (!apiKey) {
                throw new Error('No Google AI Studio API key configured in endpoint profile, secrets.json, or GEMINI_API_KEY.');
            }
            const base = String(profile.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
            const isImagenPredict = activeModel.startsWith('imagen-');
            const backoffs = [2000, 5000];
            for (let attempt = 0; attempt <= backoffs.length; attempt++) {
                const endpoint = isImagenPredict
                    ? `${base}/models/${encodeURIComponent(activeModel)}:predict`
                    : `${base}/models/${encodeURIComponent(activeModel)}:generateContent`;
                const bodyObj = isImagenPredict
                    ? {
                        instances: [{ prompt: textPrompt }],
                        parameters: { sampleCount: 1, aspectRatio: aspectRatio || '3:4' },
                    }
                    : {
                        contents: [{ parts }],
                        generationConfig: {
                            responseModalities: ['IMAGE'],
                            ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}),
                            ...(Number.isInteger(seed) && seed > 0 ? { seed } : {}),
                        },
                    };
                console.log(`[nexcore] Sprite/Image -> Google AI Studio (${activeModel}, attempt ${attempt + 1})`);
                const upstream = await fetch(endpoint, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'x-goog-api-key': apiKey,
                    },
                    body: JSON.stringify(bodyObj),
                });
                const rawText = await upstream.text();
                let data = null;
                try { data = JSON.parse(rawText); } catch { /* keep */ }
                if (upstream.ok) {
                    if (isImagenPredict) {
                        const b64 = data?.predictions?.[0]?.bytesBase64Encoded;
                        if (!b64) throw new Error(`Model ${activeModel} returned no prediction image.`);
                        return {
                            base64: b64,
                            mimeType: data?.predictions?.[0]?.mimeType || 'image/png',
                            authSource: 'aistudio_gemini',
                            regionUsed: 'public-api',
                            modelUsed: activeModel,
                            endpointId: profile.id,
                            warning: inlineParts.length > 0 ? `Model ${activeModel} (Imagen) is text-to-image only and does not support visual reference conditioning.` : null,
                        };
                    }
                    const outParts = data?.candidates?.[0]?.content?.parts || [];
                    const imgPart = outParts.find(p => p?.inlineData?.data || p?.inline_data?.data);
                    const inline = imgPart?.inlineData || imgPart?.inline_data;
                    if (!inline?.data) {
                        throw new Error(`Model ${activeModel} returned no inlineData image (${data?.candidates?.[0]?.finishReason || 'unknown'}).`);
                    }
                    return {
                        base64: inline.data,
                        mimeType: inline.mimeType || inline.mime_type || 'image/png',
                        authSource: 'aistudio_gemini',
                        regionUsed: 'public-api',
                        modelUsed: activeModel,
                        endpointId: profile.id,
                    };
                }
                const errMsg = data?.error?.message || rawText.slice(0, 400) || `Upstream HTTP ${upstream.status}`;
                if (upstream.status === 429 && attempt < backoffs.length) {
                    await sleepMs(backoffs[attempt]);
                    continue;
                }
                throw new Error(`[${profile.name}] HTTP ${upstream.status}: ${errMsg}`);
            }
        }

        if (provider === 'pixellab') {
            const token = String(apiKeyOverride || profile.apiKey || '').trim();
            if (!token) {
                throw new Error(`[${profile.name}] Missing PixelLab Bearer token.`);
            }
            const endpoint = String(profile.baseUrl || 'https://api.pixellab.ai/v2/generate-image-v2').trim();
            const dims = mapAspectToDimensions(aspectRatio, profile.extraOptions || {});
            const bodyObj = {
                description: textPrompt,
                image_size: { width: dims.width, height: dims.height },
                transparent_background: true,
                ...(Number.isInteger(seed) && seed > 0 ? { seed } : {}),
                ...(firstAnchorB64 ? {
                    init_image: { type: 'base64', base64: firstAnchorB64 },
                    init_image_strength: Number(profile.extraOptions?.init_image_strength || 450),
                } : {}),
            };
            console.log(`[nexcore] Sprite/Image -> PixelLab (${endpoint})`);
            const upstream = await fetch(endpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                },
                body: JSON.stringify(bodyObj),
            });
            const rawText = await upstream.text();
            let data = null;
            try { data = JSON.parse(rawText); } catch { /* keep */ }
            if (!upstream.ok) {
                const errMsg = data?.detail || data?.error?.message || data?.message || rawText.slice(0, 400) || `Upstream HTTP ${upstream.status}`;
                throw new Error(`[${profile.name}] HTTP ${upstream.status}: ${errMsg}`);
            }

            let b64 = data?.image?.base64 || data?.data?.image?.base64 || data?.images?.[0]?.base64 || data?.base64;
            const jobId = data?.background_job_id || data?.job_id;
            if (!b64 && jobId) {
                const pollBase = endpoint.replace(/\/generate-image.*$/, '');
                const pollUrl = `${pollBase}/background-jobs/${encodeURIComponent(jobId)}`;
                for (let p = 0; p < 45; p++) {
                    await sleepMs(2000);
                    const pRes = await fetch(pollUrl, {
                        headers: { Authorization: `Bearer ${token}` },
                    });
                    const pJson = await pRes.json().catch(() => null);
                    if (!pRes.ok) {
                        throw new Error(`[${profile.name}] Job poll HTTP ${pRes.status}: ${pJson?.detail || pJson?.message || 'Unknown error'}`);
                    }
                    const status = String(pJson?.status || '').toLowerCase();
                    if (status === 'failed' || status === 'error') {
                        throw new Error(`[${profile.name}] PixelLab job failed: ${pJson?.error || pJson?.message || 'unknown'}`);
                    }
                    b64 = pJson?.last_response?.image?.base64
                        || pJson?.last_response?.images?.[0]?.base64
                        || pJson?.image?.base64
                        || pJson?.result?.image?.base64;
                    if (b64 || status === 'completed') break;
                }
            }
            if (!b64) {
                throw new Error(`[${profile.name}] PixelLab returned no image payload.`);
            }
            return {
                base64: String(b64).replace(/^data:image\/\w+;base64,/, ''),
                mimeType: 'image/png',
                authSource: 'pixellab',
                regionUsed: 'pixellab-v2',
                modelUsed: activeModel || 'pixellab-v2',
                endpointId: profile.id,
            };
        }

        if (provider === 'custom_rest') {
            const endpoint = String(profile.baseUrl || '').trim();
            if (!endpoint) {
                throw new Error(`[${profile.name}] Custom REST endpoint URL is empty.`);
            }
            const authType = String(profile.authType || 'bearer').toLowerCase();
            let token = String(apiKeyOverride || profile.apiKey || '').trim();
            if (!token && profile.secretRef === 'api_key_openrouter') {
                token = await resolveOpenRouterApiKey(req).catch(() => '');
            }
            const headers = { 'Content-Type': 'application/json' };
            if (authType === 'bearer' && token) {
                headers.Authorization = `Bearer ${token}`;
            } else if (authType === 'header' && token) {
                const hName = String(profile.extraOptions?.authHeaderName || 'x-api-key').trim() || 'x-api-key';
                headers[hName] = token;
            }
            const tplStr = String(profile.extraOptions?.payloadTemplate || '').trim();
            let bodyObj;
            if (tplStr) {
                const replaced = tplStr
                    .replace(/\{\{prompt\}\}/g, JSON.stringify(textPrompt).slice(1, -1))
                    .replace(/\{\{anchor_base64\}\}/g, firstAnchorB64)
                    .replace(/\{\{aspect_ratio\}\}/g, aspectRatio || '3:4')
                    .replace(/\{\{model\}\}/g, JSON.stringify(activeModel).slice(1, -1))
                    .replace(/\{\{seed\}\}/g, String(seed || 0));
                bodyObj = JSON.parse(replaced);
                if (!firstAnchorB64) {
                    if (Array.isArray(bodyObj?.input_references)) {
                        bodyObj.input_references = bodyObj.input_references.filter(ref => {
                            const u = String(ref?.image_url?.url || ref?.url || '').trim();
                            return u && !u.endsWith('base64,');
                        });
                        if (bodyObj.input_references.length === 0) delete bodyObj.input_references;
                    }
                    if (bodyObj?.init_image === '') delete bodyObj.init_image;
                } else if (!tplStr.includes('{{anchor_base64}}')) {
                    if (Array.isArray(bodyObj?.messages) && bodyObj.messages[0] && typeof bodyObj.messages[0].content === 'string') {
                        bodyObj.messages[0].content = [
                            { type: 'text', text: bodyObj.messages[0].content },
                            { type: 'image_url', image_url: { url: `data:image/png;base64,${firstAnchorB64}` } },
                        ];
                    } else if (endpoint.includes('openrouter.ai/api/v1/images') && !bodyObj?.input_references) {
                        bodyObj.input_references = [
                            { type: 'image_url', image_url: { url: `data:image/png;base64,${firstAnchorB64}` } },
                        ];
                    }
                }
                if ((bodyObj?.seed === 0 || bodyObj?.seed === '0') && (!Number.isInteger(seed) || seed <= 0)) {
                    delete bodyObj.seed;
                }
                if (aspectRatio && endpoint.includes('openrouter.ai/api/v1/chat/completions') && !bodyObj.image_config) {
                    bodyObj.image_config = { aspect_ratio: aspectRatio };
                }
            } else {
                bodyObj = {
                    model: activeModel,
                    prompt: textPrompt,
                    aspect_ratio: aspectRatio || '3:4',
                    response_format: 'b64_json',
                    ...(firstAnchorB64 ? { init_image: firstAnchorB64 } : {}),
                    ...(Number.isInteger(seed) && seed > 0 ? { seed } : {}),
                };
            }
            console.log(`[nexcore] Sprite/Image -> Custom REST (${endpoint})`);
            const upstream = await fetch(endpoint, {
                method: 'POST',
                headers,
                body: JSON.stringify(bodyObj),
            });
            const rawText = await upstream.text();
            let data = null;
            try { data = JSON.parse(rawText); } catch { /* keep */ }
            if (!upstream.ok) {
                const errMsg = data?.error?.message || data?.message || rawText.slice(0, 400) || `Upstream HTTP ${upstream.status}`;
                throw new Error(`[${profile.name}] HTTP ${upstream.status}: ${errMsg}`);
            }
            const respPath = String(profile.extraOptions?.responsePath || '').trim();
            let b64 = respPath ? extractByJsonPath(data, respPath) : undefined;
            if (!b64) {
                b64 = data?.data?.[0]?.b64_json
                    || data?.choices?.[0]?.message?.images?.[0]?.image_url?.url
                    || data?.choices?.[0]?.message?.images?.[0]?.url
                    || data?.image
                    || data?.images?.[0]
                    || data?.base64;
            }
            if (!b64 || typeof b64 !== 'string') {
                throw new Error(`[${profile.name}] Custom REST response did not contain a base64 image at "${respPath || 'data[0].b64_json'}".`);
            }
            return {
                base64: b64.replace(/^data:image\/\w+;base64,/, ''),
                mimeType: 'image/png',
                authSource: 'custom_rest',
                regionUsed: 'custom',
                modelUsed: activeModel,
                endpointId: profile.id,
            };
        }

        throw new Error(`Unsupported sprite providerType: ${provider}`);
    }

    router.get('/sprite-endpoints', async (req, res) => {
        try {
            const cfg = loadSpriteEndpointsConfig();
            const [vertexCreds, geminiKey, openrouterKey] = await Promise.all([
                resolveVertexServiceAccount(req).catch(() => null),
                resolveGeminiApiKey(req).catch(() => ''),
                resolveOpenRouterApiKey(req).catch(() => ''),
            ]);
            const authFlags = {
                vertexConnected: Boolean(vertexCreds),
                geminiKeyReady: Boolean(geminiKey),
                openrouterKeyReady: Boolean(openrouterKey),
            };
            res.json({
                ok: true,
                activeEndpointId: cfg.activeEndpointId,
                endpoints: cfg.endpoints.map(ep => maskSpriteEndpoint(ep, authFlags)),
                authStatus: {
                    vertexConnected: authFlags.vertexConnected,
                    vertexProject: vertexCreds?.projectId || '',
                    geminiKeyReady: authFlags.geminiKeyReady,
                    openrouterKeyReady: authFlags.openrouterKeyReady,
                },
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/sprite-endpoints', async (req, res) => {
        try {
            const body = req.body || {};
            const action = String(body.action || 'upsert').trim().toLowerCase();
            const cfg = loadSpriteEndpointsConfig();

            if (action === 'set_active') {
                const targetId = String(body.id || body.activeEndpointId || '').trim();
                if (!cfg.endpoints.some(e => e.id === targetId)) {
                    return res.status(404).json({ ok: false, error: 'Endpoint profile not found' });
                }
                cfg.activeEndpointId = targetId;
                saveSpriteEndpointsConfig(cfg);
            } else if (action === 'delete') {
                const targetId = String(body.id || '').trim();
                if (cfg.endpoints.length <= 1) {
                    return res.status(400).json({ ok: false, error: 'Cannot delete the last remaining sprite endpoint profile.' });
                }
                cfg.endpoints = cfg.endpoints.filter(e => e.id !== targetId);
                saveSpriteEndpointsConfig(cfg);
            } else {
                const epInput = body.endpoint || body;
                const providerType = String(epInput.providerType || '').trim();
                if (!VALID_SPRITE_PROVIDERS.has(providerType)) {
                    return res.status(400).json({ ok: false, error: `Invalid providerType: ${providerType}` });
                }
                const id = String(epInput.id || '').trim() || slugify(epInput.name || `${providerType}-${Date.now()}`);
                const existingIdx = cfg.endpoints.findIndex(e => e.id === id);
                const existing = existingIdx >= 0 ? cfg.endpoints[existingIdx] : null;
                const rawKeyInput = String(epInput.apiKey ?? '').trim();
                const keepExistingKey = !rawKeyInput || rawKeyInput.startsWith('\u2022\u2022\u2022\u2022');
                const reuseKeyFromId = String(epInput.reuseKeyFromProfileId || epInput.copyKeyFromProfileId || '').trim();
                const keySource = reuseKeyFromId ? cfg.endpoints.find(e => e.id === reuseKeyFromId) : null;
                const resolvedApiKey = !keepExistingKey
                    ? rawKeyInput
                    : (keySource?.apiKey || existing?.apiKey || '');
                const resolvedSecretRef = String(epInput.secretRef || (keepExistingKey ? (keySource?.secretRef || existing?.secretRef) : '') || '').trim();
                const nextProfile = {
                    id,
                    name: String(epInput.name || id).trim(),
                    providerType,
                    baseUrl: String(epInput.baseUrl || '').trim(),
                    model: String(epInput.model || '').trim(),
                    projectId: String(epInput.projectId || '').trim(),
                    location: String(epInput.location || '').trim(),
                    authType: String(epInput.authType || '').trim(),
                    secretRef: resolvedSecretRef,
                    apiKey: resolvedApiKey,
                    extraOptions: (epInput.extraOptions && typeof epInput.extraOptions === 'object') ? epInput.extraOptions : (existing?.extraOptions || {}),
                };
                if (existingIdx >= 0) {
                    cfg.endpoints[existingIdx] = nextProfile;
                } else {
                    cfg.endpoints.push(nextProfile);
                }
                if (body.setActive || !cfg.activeEndpointId) {
                    cfg.activeEndpointId = id;
                }
                saveSpriteEndpointsConfig(cfg);
            }

            const [vertexCreds, geminiKey, openrouterKey] = await Promise.all([
                resolveVertexServiceAccount(req).catch(() => null),
                resolveGeminiApiKey(req).catch(() => ''),
                resolveOpenRouterApiKey(req).catch(() => ''),
            ]);
            const authFlags = {
                vertexConnected: Boolean(vertexCreds),
                geminiKeyReady: Boolean(geminiKey),
                openrouterKeyReady: Boolean(openrouterKey),
            };
            const updated = loadSpriteEndpointsConfig();
            res.json({
                ok: true,
                activeEndpointId: updated.activeEndpointId,
                endpoints: updated.endpoints.map(ep => maskSpriteEndpoint(ep, authFlags)),
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/sprite-endpoints/test', async (req, res) => {
        try {
            const body = req.body || {};
            const cfg = loadSpriteEndpointsConfig();
            const targetId = String(body.endpointId || body.id || cfg.activeEndpointId || '').trim();
            const stored = cfg.endpoints.find(e => e.id === targetId);
            const inline = (body.endpoint && typeof body.endpoint === 'object') ? body.endpoint : null;
            const rawKeyInput = String(inline?.apiKey ?? '').trim();
            const reuseKeyFromId = String(inline?.reuseKeyFromProfileId || inline?.copyKeyFromProfileId || '').trim();
            const keySource = reuseKeyFromId ? cfg.endpoints.find(e => e.id === reuseKeyFromId) : null;
            const keepKey = !rawKeyInput || rawKeyInput.startsWith('\u2022\u2022\u2022\u2022');
            const profile = inline
                ? {
                    ...(stored || {}),
                    ...inline,
                    secretRef: String(inline?.secretRef || (keepKey ? (keySource?.secretRef || stored?.secretRef) : '') || '').trim(),
                    apiKey: keepKey ? (keySource?.apiKey || stored?.apiKey || '') : rawKeyInput,
                }
                : stored;

            if (!profile) {
                return res.status(404).json({ ok: false, error: 'Endpoint profile not found' });
            }

            if (profile.providerType === 'vertex_gemini' || profile.providerType === 'vertex_imagen') {
                const vertexCreds = await resolveVertexServiceAccount(req);
                if (!vertexCreds) {
                    return res.status(400).json({ ok: false, status: 401, error: 'No Vertex AI Service Account (vertexai_service_account_json) found.' });
                }
                const projectId = String(vertexCreds.projectId || profile.projectId || '').trim();
                const region = String(profile.location || 'australia-southeast1').trim();
                const host = region === 'global' ? 'https://aiplatform.googleapis.com' : `https://${region}-aiplatform.googleapis.com`;
                const testUrl = `${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/publishers/google/models/${encodeURIComponent(profile.model || 'gemini-2.5-flash-image')}`;
                const up = await fetch(testUrl, {
                    headers: { Authorization: `Bearer ${vertexCreds.accessToken}` },
                });
                const txt = await up.text();
                let parsed = null;
                try { parsed = JSON.parse(txt); } catch { /* ignore */ }
                if (up.ok) {
                    return res.json({ ok: true, status: up.status, message: `Vertex: Connected (${projectId} / ${region})` });
                }
                if (up.status === 401 || up.status === 403) {
                    return res.status(up.status).json({ ok: false, status: up.status, error: parsed?.error?.message || txt.slice(0, 300) });
                }
                return res.json({ ok: true, status: up.status, message: `Vertex OAuth Ready (${projectId} / ${region}; probe HTTP ${up.status})` });
            }

            if (profile.providerType === 'aistudio_gemini') {
                const apiKey = String(profile.apiKey || '').trim() || await resolveGeminiApiKey(req);
                if (!apiKey) {
                    return res.status(400).json({ ok: false, status: 401, error: 'No Google AI Studio API key configured.' });
                }
                const base = String(profile.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
                const up = await fetch(`${base}/models/${encodeURIComponent(profile.model || 'gemini-2.5-flash-image')}`, {
                    headers: { 'x-goog-api-key': apiKey },
                });
                const txt = await up.text();
                let parsed = null;
                try { parsed = JSON.parse(txt); } catch { /* ignore */ }
                if (!up.ok) {
                    return res.status(up.status).json({ ok: false, status: up.status, error: parsed?.error?.message || txt.slice(0, 300) });
                }
                return res.json({ ok: true, status: up.status, message: `AI Studio Key: Ready (${profile.model})` });
            }

            if (profile.providerType === 'pixellab') {
                const token = String(profile.apiKey || '').trim();
                if (!token) {
                    return res.status(400).json({ ok: false, status: 401, error: 'PixelLab Bearer token is required.' });
                }
                const up = await fetch('https://api.pixellab.ai/v2/balance', {
                    headers: { Authorization: `Bearer ${token}` },
                });
                const txt = await up.text();
                let parsed = null;
                try { parsed = JSON.parse(txt); } catch { /* ignore */ }
                if (!up.ok) {
                    return res.status(up.status).json({ ok: false, status: up.status, error: parsed?.detail || parsed?.message || txt.slice(0, 300) });
                }
                return res.json({ ok: true, status: up.status, message: `PixelLab Connected (balance: ${JSON.stringify(parsed)})` });
            }

            if (profile.providerType === 'custom_rest') {
                const url = String(profile.baseUrl || '').trim();
                if (!url) {
                    return res.status(400).json({ ok: false, status: 400, error: 'Custom REST URL is required.' });
                }
                const authType = String(profile.authType || 'bearer').toLowerCase();
                let token = String(profile.apiKey || '').trim();
                if (!token && profile.secretRef === 'api_key_openrouter') {
                    token = await resolveOpenRouterApiKey(req).catch(() => '');
                }
                if (authType !== 'none' && !token) {
                    return res.status(400).json({ ok: false, status: 401, error: 'API key is required (Needs API Key).' });
                }
                const parsedUrl = new URL(url);
                if (parsedUrl.hostname.includes('openrouter.ai') || profile.secretRef === 'api_key_openrouter') {
                    const keyRes = await fetch('https://openrouter.ai/api/v1/auth/key', {
                        headers: { Authorization: `Bearer ${token}` },
                    });
                    if (!keyRes.ok) {
                        const kTxt = await keyRes.text().catch(() => '');
                        return res.status(keyRes.status).json({
                            ok: false,
                            status: keyRes.status,
                            error: `OpenRouter API key rejected (HTTP ${keyRes.status}): ${kTxt.slice(0, 200)}`,
                        });
                    }
                    const modelId = String(profile.model || '').trim();
                    if (!modelId) {
                        return res.status(400).json({ ok: false, status: 400, error: 'OpenRouter Model ID is required.' });
                    }
                    const modelsRes = await fetch('https://openrouter.ai/api/v1/models');
                    if (!modelsRes.ok) {
                        return res.status(modelsRes.status).json({
                            ok: false,
                            status: modelsRes.status,
                            error: `Failed to verify OpenRouter models list (HTTP ${modelsRes.status}).`,
                        });
                    }
                    const modelsData = await modelsRes.json().catch(() => null);
                    let matched = Array.isArray(modelsData?.data) ? modelsData.data.find(m => m?.id === modelId) : null;
                    if (!matched) {
                        const imgModelsRes = await fetch('https://openrouter.ai/api/v1/models?output_modalities=image');
                        if (imgModelsRes.ok) {
                            const imgModelsData = await imgModelsRes.json().catch(() => null);
                            matched = Array.isArray(imgModelsData?.data) ? imgModelsData.data.find(m => m?.id === modelId) : null;
                        }
                    }
                    if (!matched) {
                        return res.status(404).json({
                            ok: false,
                            status: 404,
                            error: `Model "${modelId}" was not found on OpenRouter's live models list.`,
                        });
                    }
                    const outMods = matched?.architecture?.output_modalities;
                    if (Array.isArray(outMods) && !outMods.includes('image')) {
                        return res.status(400).json({
                            ok: false,
                            status: 400,
                            error: `Model "${modelId}" does not support image output (output_modalities: ${outMods.join(', ')}).`,
                        });
                    }
                    return res.json({
                        ok: true,
                        status: 200,
                        message: `OpenRouter Key & Image Model Ready (${modelId})`,
                    });
                }
                const up = await fetch(parsedUrl.origin, { method: 'HEAD' }).catch(() => null);
                return res.json({
                    ok: true,
                    status: up?.status || 200,
                    message: `Endpoint reachable (${parsedUrl.host}, HTTP ${up?.status || 'OK'})`,
                });
            }

            return res.status(400).json({ ok: false, error: `Unknown providerType: ${profile.providerType}` });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/sprites/inventory', (req, res) => {
        const rawFolder = String(req.query.folder || '').trim();
        if (!rawFolder) {
            return res.status(400).json({ ok: false, error: 'folder query param is required' });
        }
        const folderName = sanitizeCharacterFolderName(rawFolder);
        const inv = buildSpriteInventory(req, folderName);
        res.json({
            ok: true,
            folderName: inv.folderName,
            existingCount: inv.existingCount,
            sprites: inv.sprites,
        });
    });

    router.get('/sprites/avatar/:entityId', async (req, res) => {
        const entityId = Number(req.params.entityId);
        if (!Number.isInteger(entityId) || entityId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid entityId' });
        }
        try {
            const db = getPool();
            const [entRows] = await db.query(
                'SELECT entity_id, display_name, metadata_json FROM entities WHERE entity_id = ? LIMIT 1',
                [entityId],
            );
            if (entRows.length === 0) {
                return res.status(404).json({ ok: false, error: 'Character not found' });
            }
            const entity = entRows[0];
            let meta = entity.metadata_json;
            if (typeof meta === 'string') {
                try { meta = JSON.parse(meta); } catch { meta = {}; }
            }
            const asset = findCharacterCardAsset(entity, meta || {}, req, { pathOnly: true });
            if (!asset?.pngPath || !fs.existsSync(asset.pngPath)) {
                return res.status(404).json({ ok: false, error: 'Character card avatar PNG not found' });
            }
            res.set('Cache-Control', 'private, max-age=300');
            res.type('image/png');
            res.sendFile(path.resolve(asset.pngPath));
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/sprites/set-file/:folderName/:setSlug/:fileName', (req, res) => {
        const folderName = sanitizeCharacterFolderName(req.params.folderName);
        const setSlug = slugifySpriteSetName(req.params.setSlug);
        const fileName = path.basename(String(req.params.fileName || ''));
        if (!fileName.toLowerCase().endsWith('.png')) {
            return res.status(400).json({ ok: false, error: 'Invalid file' });
        }
        const { setsRootDir } = resolveSpriteDirs(req, folderName);
        const setDir = path.join(setsRootDir, setSlug);
        const resolved = findFileCaseInsensitive(setDir, fileName);
        if (!resolved || !fs.existsSync(resolved)) {
            return res.status(404).json({ ok: false, error: 'Sprite not found in set' });
        }
        res.type('image/png');
        res.sendFile(path.resolve(resolved));
    });

    router.get('/sprites/status/:entityId', async (req, res) => {
        const entityId = Number(req.params.entityId);
        if (!Number.isInteger(entityId) || entityId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid entityId' });
        }
        try {
            const db = getPool();
            const ctx = await fetchSpriteEntityContext(db, entityId, req);
            if (!ctx) {
                return res.status(404).json({ ok: false, error: 'Character entity not found' });
            }

            const sets = await ensureDefaultSpriteSet(db, req, entityId, ctx.folderName, ctx.activeAttire || ctx.defaultAttire || '');
            const requestedSetSlug = req.query.setSlug ? slugifySpriteSetName(req.query.setSlug) : '';
            const selectedSet = (requestedSetSlug && sets.find(s => s.set_slug === requestedSetSlug))
                || sets.find(s => Number(s.is_active) === 1)
                || sets[0];

            const emotions = await getEntitySpriteEmotions(db, entityId);
            const inv = buildSpriteInventory(req, ctx.folderName, {
                setSlug: selectedSet?.set_slug || 'default',
                emotions,
            });

            if (selectedSet && Number(selectedSet.sprite_count) !== inv.existingCount) {
                await db.query(
                    `UPDATE character_sprite_sets SET sprite_count = ? WHERE set_id = ?`,
                    [inv.existingCount, selectedSet.set_id],
                );
                selectedSet.sprite_count = inv.existingCount;
            }

            const [wardrobeRows] = await db.query(
                `SELECT outfit_id, outfit_name, outfit_description, category, is_active
                 FROM wardrobe_outfits
                 WHERE entity_id = ? AND category <> 'protocol'
                 ORDER BY is_active DESC, outfit_id ASC`,
                [entityId],
            );
            const [wearingRows] = await db.query(
                `SELECT notes FROM entity_relationships WHERE subject_entity_id = ? AND predicate = 'currently_wearing' LIMIT 1`,
                [entityId],
            );
            const equippedOutfitId = wearingRows[0]?.notes ? (parseWearingNote(wearingRows[0].notes).outfitId || null) : null;

            const dbPresets = await getFramingPresetsFromDb(db);
            const geminiKey = await resolveGeminiApiKey(req);
            const { setsRootDir } = resolveSpriteDirs(req, ctx.folderName);
            const activeSetSlug = selectedSet?.set_slug || 'default';
            const activeSetDir = path.join(setsRootDir, activeSetSlug);
            const setManifest = readSetManifest(activeSetDir);
            const customAnchorFile = findFileCaseInsensitive(activeSetDir, '_anchor_ref.png');
            const customAnchorUrl = customAnchorFile
                ? `/api/plugins/nexcore/sprites/set-file/${encodeURIComponent(ctx.folderName)}/${encodeURIComponent(activeSetSlug)}/_anchor_ref.png?t=${Math.floor(fs.statSync(customAnchorFile).mtimeMs)}`
                : null;

            const [vertexCreds, openrouterKey] = await Promise.all([
                resolveVertexServiceAccount(req).catch(() => null),
                resolveOpenRouterApiKey(req).catch(() => ''),
            ]);
            const epCfg = loadSpriteEndpointsConfig();
            const authFlags = {
                vertexConnected: Boolean(vertexCreds),
                geminiKeyReady: Boolean(geminiKey),
                openrouterKeyReady: Boolean(openrouterKey),
            };
            res.json({
                ok: true,
                entity: {
                    entity_id: ctx.entity.entity_id,
                    display_name: ctx.entity.display_name,
                    summary: ctx.entity.summary || '',
                    physical_profile: ctx.physicalProfile || '',
                    folder_name: ctx.folderName,
                    target_dir: inv.relTarget,
                },
                physicalProfile: ctx.physicalProfile || '',
                avatarExists: Boolean(ctx.avatarPath),
                avatarUrl: ctx.avatarPath ? `/api/plugins/nexcore/sprites/avatar/${entityId}?t=${Date.now()}` : null,
                activeAttire: ctx.activeAttire,
                defaultAttire: ctx.defaultAttire,
                equippedOutfitId,
                wardrobeOptions: wardrobeRows,
                framingPresets: dbPresets,
                spriteImageModels: SPRITE_IMAGE_MODELS,
                geminiKeyConfigured: Boolean(geminiKey),
                vertexConfigured: Boolean(vertexCreds),
                activeEndpointId: epCfg.activeEndpointId,
                spriteEndpoints: epCfg.endpoints.map(ep => maskSpriteEndpoint(ep, authFlags)),
                sets,
                selectedSet,
                setConfig: {
                    seed: Number.isInteger(setManifest?.seed) ? setManifest.seed : null,
                    lockSeed: Boolean(setManifest?.lockSeed),
                    aspectRatio: setManifest?.aspectRatio || '3:4',
                    framingPreset: setManifest?.framing_preset || setManifest?.framingPreset || selectedSet?.framing_preset || 'waist_up',
                    emotionPrompts: setManifest?.emotionPrompts || {},
                    hasCustomAnchor: Boolean(customAnchorFile),
                    customAnchorUrl,
                },
                sprites: inv.sprites,
                existingCount: inv.existingCount,
                totalEmotions: emotions.length,
                emotions,
            });
        } catch (err) {
            console.error('[nexcore] GET /sprites/status error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/sprites/framing-presets', async (_req, res) => {
        try {
            const db = getPool();
            const presets = await getFramingPresetsFromDb(db);
            res.json({ ok: true, presets });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/sprites/framing-presets', async (req, res) => {
        const body = req.body || {};
        const label = String(body.label || '').trim().slice(0, 120);
        const prompt = String(body.prompt || '').trim();
        const saveAsNew = Boolean(body.saveAsNew);
        const requestedKey = body.key ? slugifySpriteSetName(body.key) : '';
        if (!label || !prompt) {
            return res.status(400).json({ ok: false, error: 'Preset label and prompt are required' });
        }
        try {
            const db = getPool();
            await ensureLoreSettingsTable(db);
            let key = requestedKey || slugifySpriteSetName(label);
            if (saveAsNew || !requestedKey) {
                const [existing] = await db.query(`SELECT preset_key FROM sprite_framing_presets WHERE preset_key LIKE ?`, [`${key}%`]);
                const used = new Set(existing.map(r => r.preset_key));
                if (used.has(key)) {
                    let n = 2;
                    while (used.has(`${key}_${n}`)) n++;
                    key = `${key}_${n}`;
                }
            } else {
                const [found] = await db.query(`SELECT is_builtin FROM sprite_framing_presets WHERE preset_key = ? LIMIT 1`, [key]);
                if (found.length > 0 && Number(found[0].is_builtin) === 1) {
                    return res.status(400).json({ ok: false, error: 'Built-in presets cannot be overwritten. Use Save As New Preset instead.' });
                }
            }
            const boundaryLock = String(body.boundaryLock || `Keep the exact same framing, posture, and camera distance as the neutral anchor: ${prompt}`).trim();
            const allowProps = String(body.allowProps || 'NO unrequested furniture, chairs, drinks, or handheld props.').trim();

            await db.query(
                `INSERT INTO sprite_framing_presets (preset_key, label, prompt, boundary_lock, allow_props, is_builtin, sort_order)
                 VALUES (?, ?, ?, ?, ?, 0, 200)
                 ON DUPLICATE KEY UPDATE label = VALUES(label), prompt = VALUES(prompt), boundary_lock = VALUES(boundary_lock), allow_props = VALUES(allow_props)`,
                [key, label, prompt, boundaryLock, allowProps],
            );
            const presets = await getFramingPresetsFromDb(db);
            res.json({ ok: true, key, presets });
        } catch (err) {
            console.error('[nexcore] POST /sprites/framing-presets error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.delete('/sprites/framing-presets/:key', async (req, res) => {
        const key = slugifySpriteSetName(req.params.key);
        if (!key) return res.status(400).json({ ok: false, error: 'Invalid preset key' });
        try {
            const db = getPool();
            const [found] = await db.query(`SELECT is_builtin FROM sprite_framing_presets WHERE preset_key = ? LIMIT 1`, [key]);
            if (found.length === 0) return res.status(404).json({ ok: false, error: 'Preset not found' });
            if (Number(found[0].is_builtin) === 1) {
                return res.status(400).json({ ok: false, error: 'Built-in framing presets cannot be deleted.' });
            }
            await db.query(`DELETE FROM sprite_framing_presets WHERE preset_key = ?`, [key]);
            const presets = await getFramingPresetsFromDb(db);
            res.json({ ok: true, presets });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/sprites/sets/create', async (req, res) => {
        const body = req.body || {};
        const entityId = Number(body.entityId);
        if (!Number.isInteger(entityId) || entityId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid entityId' });
        }
        try {
            const db = getPool();
            const ctx = await fetchSpriteEntityContext(db, entityId, req);
            if (!ctx) return res.status(404).json({ ok: false, error: 'Character entity not found' });
            await ensureDefaultSpriteSet(db, req, entityId, ctx.folderName, ctx.activeAttire || ctx.defaultAttire || '');

            const { setsRootDir } = resolveSpriteDirs(req, ctx.folderName);
            const rawName = String(body.setName || 'New Sprite Set').trim().slice(0, 120) || 'New Sprite Set';
            let slug = slugifySpriteSetName(body.setSlug || rawName);
            const [existing] = await db.query(
                `SELECT set_slug FROM character_sprite_sets WHERE entity_id = ? AND set_slug LIKE ?`,
                [entityId, `${slug}%`],
            );
            const existingSet = new Set(existing.map(r => r.set_slug));
            if (existingSet.has(slug)) {
                let n = 2;
                while (existingSet.has(`${slug}_${n}`)) n++;
                slug = `${slug}_${n}`;
            }

            const dbPresets = await getFramingPresetsFromDb(db);
            const framingPreset = getFramingPreset(body.framingPreset, dbPresets).key;
            const stylePreset = body.stylePreset ? String(body.stylePreset).trim().slice(0, 255) : null;
            const wardrobeId = body.wardrobeId ? Number(body.wardrobeId) : null;
            const attireText = body.attireText !== undefined ? String(body.attireText || '').trim() : null;
            const targetDir = path.join(setsRootDir, slug);
            fs.mkdirSync(targetDir, { recursive: true });

            let spriteCount = 0;
            const cloneSlug = body.cloneFromSlug ? slugifySpriteSetName(body.cloneFromSlug) : '';
            const manifest = {
                set_slug: slug,
                set_name: rawName,
                framing_preset: framingPreset,
                updated_at: new Date().toISOString(),
                sprites: {},
            };

            if (cloneSlug) {
                const srcDir = path.join(setsRootDir, cloneSlug);
                if (fs.existsSync(srcDir)) {
                    const srcManifest = readSetManifest(srcDir);
                    if (srcManifest?.sprites) manifest.sprites = srcManifest.sprites;
                    for (const f of fs.readdirSync(srcDir)) {
                        if (f.toLowerCase().endsWith('.png')) {
                            fs.copyFileSync(path.join(srcDir, f), path.join(targetDir, f));
                            spriteCount++;
                        }
                    }
                }
            }
            writeSetManifest(targetDir, manifest);
            mirrorSetDirToSibling(req, ctx.folderName, slug);

            await db.query(
                `INSERT INTO character_sprite_sets
                    (entity_id, set_slug, set_name, framing_preset, style_preset, wardrobe_id, attire_text, is_active, sprite_count)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
                 ON DUPLICATE KEY UPDATE set_name = VALUES(set_name), framing_preset = VALUES(framing_preset), style_preset = VALUES(style_preset), wardrobe_id = VALUES(wardrobe_id), attire_text = VALUES(attire_text), sprite_count = VALUES(sprite_count)`,
                [entityId, slug, rawName, framingPreset, stylePreset, wardrobeId, attireText, spriteCount],
            );
            const [rows] = await db.query(
                `SELECT * FROM character_sprite_sets WHERE entity_id = ? AND set_slug = ? LIMIT 1`,
                [entityId, slug],
            );
            res.json({ ok: true, set: rows[0] });
        } catch (err) {
            console.error('[nexcore] POST /sprites/sets/create error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/sprites/sets/rename', async (req, res) => {
        const body = req.body || {};
        const entityId = Number(body.entityId);
        const setSlug = slugifySpriteSetName(body.setSlug || 'default');
        const newSetName = String(body.newSetName || body.setName || '').trim().slice(0, 120);
        if (!Number.isInteger(entityId) || entityId <= 0 || !setSlug || !newSetName) {
            return res.status(400).json({ ok: false, error: 'entityId, setSlug, and newSetName are required' });
        }
        try {
            const db = getPool();
            const ctx = await fetchSpriteEntityContext(db, entityId, req);
            if (!ctx) return res.status(404).json({ ok: false, error: 'Character entity not found' });

            const [found] = await db.query(
                `SELECT * FROM character_sprite_sets WHERE entity_id = ? AND set_slug = ? LIMIT 1`,
                [entityId, setSlug],
            );
            if (found.length === 0) return res.status(404).json({ ok: false, error: 'Sprite set not found' });

            await db.query(
                `UPDATE character_sprite_sets SET set_name = ? WHERE set_id = ?`,
                [newSetName, found[0].set_id],
            );

            const { setsRootDir } = resolveSpriteDirs(req, ctx.folderName);
            const setDir = path.join(setsRootDir, setSlug);
            const manifest = readSetManifest(setDir);
            manifest.set_slug = setSlug;
            manifest.set_name = newSetName;
            manifest.updated_at = new Date().toISOString();
            writeSetManifest(setDir, manifest);
            mirrorSetDirToSibling(req, ctx.folderName, setSlug);

            const [updated] = await db.query(`SELECT * FROM character_sprite_sets WHERE set_id = ?`, [found[0].set_id]);
            res.json({ ok: true, set: updated[0] });
        } catch (err) {
            console.error('[nexcore] POST /sprites/sets/rename error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/sprites/sets/delete', async (req, res) => {
        const body = req.body || {};
        const setId = body.setId ? Number(body.setId) : null;
        const entityId = body.entityId ? Number(body.entityId) : null;
        const setSlug = body.setSlug ? slugifySpriteSetName(body.setSlug) : '';
        try {
            const db = getPool();
            let rows;
            if (setId) {
                [rows] = await db.query(`SELECT * FROM character_sprite_sets WHERE set_id = ? LIMIT 1`, [setId]);
            } else if (entityId && setSlug) {
                [rows] = await db.query(`SELECT * FROM character_sprite_sets WHERE entity_id = ? AND set_slug = ? LIMIT 1`, [entityId, setSlug]);
            } else {
                return res.status(400).json({ ok: false, error: 'setId or (entityId + setSlug) is required' });
            }
            if (!rows || rows.length === 0) return res.status(404).json({ ok: false, error: 'Sprite set not found' });

            const target = rows[0];
            const [allSets] = await db.query(`SELECT * FROM character_sprite_sets WHERE entity_id = ? ORDER BY set_id ASC`, [target.entity_id]);
            if (allSets.length <= 1) {
                return res.status(400).json({ ok: false, error: 'Cannot delete the only sprite set for a character.' });
            }

            const ctx = await fetchSpriteEntityContext(db, target.entity_id, req);
            if (ctx) {
                const { setsRootDir } = resolveSpriteDirs(req, ctx.folderName);
                const setDir = path.join(setsRootDir, target.set_slug);
                if (fs.existsSync(setDir)) {
                    fs.rmSync(setDir, { recursive: true, force: true });
                }
                removeSiblingSetDir(req, ctx.folderName, target.set_slug);
            }
            await db.query(`DELETE FROM character_sprite_sets WHERE set_id = ?`, [target.set_id]);

            if (Number(target.is_active) === 1) {
                const fallback = allSets.find(s => s.set_id !== target.set_id);
                if (fallback) {
                    await db.query(`UPDATE character_sprite_sets SET is_active = 1 WHERE set_id = ?`, [fallback.set_id]);
                    if (ctx) {
                        const { userCharDir, exprSubDir, extSpriteDir, setsRootDir } = resolveSpriteDirs(req, ctx.folderName);
                        const emotions = await getEntitySpriteEmotions(db, target.entity_id);
                        syncActiveSetFilesToDirs(
                            path.join(setsRootDir, fallback.set_slug),
                            [userCharDir, exprSubDir, extSpriteDir, getSiblingExtSpriteDir(ctx.folderName), getSiblingUserCharDir(req, ctx.folderName)],
                            emotions.map(e => e.key),
                        );
                    }
                }
            }
            res.json({ ok: true });
        } catch (err) {
            console.error('[nexcore] POST /sprites/sets/delete error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/sprites/sets', async (req, res) => {
        const body = req.body || {};
        const entityId = Number(body.entityId);
        const action = String(body.action || 'upsert').trim().toLowerCase();
        if (!Number.isInteger(entityId) || entityId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid entityId' });
        }
        try {
            const db = getPool();
            const ctx = await fetchSpriteEntityContext(db, entityId, req);
            if (!ctx) return res.status(404).json({ ok: false, error: 'Character entity not found' });
            await ensureDefaultSpriteSet(db, req, entityId, ctx.folderName, ctx.activeAttire || ctx.defaultAttire || '');

            const { setsRootDir } = resolveSpriteDirs(req, ctx.folderName);

            if (action === 'create' || action === 'duplicate') {
                const rawName = String(body.setName || 'New Sprite Set').trim().slice(0, 120) || 'New Sprite Set';
                let slug = slugifySpriteSetName(body.setSlug || rawName);
                const [existing] = await db.query(
                    `SELECT set_slug FROM character_sprite_sets WHERE entity_id = ? AND set_slug LIKE ?`,
                    [entityId, `${slug}%`],
                );
                const existingSet = new Set(existing.map(r => r.set_slug));
                if (existingSet.has(slug)) {
                    let n = 2;
                    while (existingSet.has(`${slug}_${n}`)) n++;
                    slug = `${slug}_${n}`;
                }

                const framingPreset = getFramingPreset(body.framingPreset).key;
                const stylePreset = body.stylePreset ? String(body.stylePreset).trim().slice(0, 255) : null;
                const wardrobeId = body.wardrobeId ? Number(body.wardrobeId) : null;
                const attireText = body.attireText !== undefined ? String(body.attireText || '').trim() : null;
                const targetDir = path.join(setsRootDir, slug);
                fs.mkdirSync(targetDir, { recursive: true });

                let spriteCount = 0;
                if (action === 'duplicate' && body.sourceSetSlug) {
                    const srcDir = path.join(setsRootDir, slugifySpriteSetName(body.sourceSetSlug));
                    if (fs.existsSync(srcDir)) {
                        for (const f of fs.readdirSync(srcDir)) {
                            if (f.toLowerCase().endsWith('.png')) {
                                fs.copyFileSync(path.join(srcDir, f), path.join(targetDir, f));
                                spriteCount++;
                            } else if (f === 'manifest.json') {
                                fs.copyFileSync(path.join(srcDir, f), path.join(targetDir, f));
                            }
                        }
                    }
                }

                await db.query(
                    `INSERT INTO character_sprite_sets
                        (entity_id, set_slug, set_name, framing_preset, style_preset, wardrobe_id, attire_text, is_active, sprite_count)
                     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
                    [entityId, slug, rawName, framingPreset, stylePreset, wardrobeId, attireText, spriteCount],
                );
                const [rows] = await db.query(
                    `SELECT * FROM character_sprite_sets WHERE entity_id = ? AND set_slug = ? LIMIT 1`,
                    [entityId, slug],
                );
                return res.json({ ok: true, set: rows[0] });
            }

            // Update metadata or rename existing set
            const setSlug = slugifySpriteSetName(body.setSlug || 'default');
            const [found] = await db.query(
                `SELECT * FROM character_sprite_sets WHERE entity_id = ? AND set_slug = ? LIMIT 1`,
                [entityId, setSlug],
            );
            if (found.length === 0) {
                return res.status(404).json({ ok: false, error: 'Sprite set not found' });
            }
            const cur = found[0];
            const nextName = body.setName !== undefined ? (String(body.setName).trim().slice(0, 120) || cur.set_name) : cur.set_name;
            const nextFraming = body.framingPreset !== undefined ? getFramingPreset(body.framingPreset).key : cur.framing_preset;
            const nextStyle = body.stylePreset !== undefined ? (String(body.stylePreset || '').trim().slice(0, 255) || null) : cur.style_preset;
            const nextWardrobeId = body.wardrobeId !== undefined ? (body.wardrobeId ? Number(body.wardrobeId) : null) : cur.wardrobe_id;
            const nextAttire = body.attireText !== undefined ? (String(body.attireText || '').trim() || null) : cur.attire_text;

            await db.query(
                `UPDATE character_sprite_sets
                 SET set_name = ?, framing_preset = ?, style_preset = ?, wardrobe_id = ?, attire_text = ?
                 WHERE set_id = ?`,
                [nextName, nextFraming, nextStyle, nextWardrobeId, nextAttire, cur.set_id],
            );
            const [updated] = await db.query(`SELECT * FROM character_sprite_sets WHERE set_id = ?`, [cur.set_id]);
            res.json({ ok: true, set: updated[0] });
        } catch (err) {
            console.error('[nexcore] POST /sprites/sets error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/sprites/sets/activate', async (req, res) => {
        const entityId = Number(req.body?.entityId);
        const setSlug = slugifySpriteSetName(req.body?.setSlug || 'default');
        if (!Number.isInteger(entityId) || entityId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid entityId' });
        }
        try {
            const db = getPool();
            const ctx = await fetchSpriteEntityContext(db, entityId, req);
            if (!ctx) return res.status(404).json({ ok: false, error: 'Character entity not found' });

            const [rows] = await db.query(
                `SELECT * FROM character_sprite_sets WHERE entity_id = ? AND set_slug = ? LIMIT 1`,
                [entityId, setSlug],
            );
            if (rows.length === 0) return res.status(404).json({ ok: false, error: 'Sprite set not found' });

            await db.query(`UPDATE character_sprite_sets SET is_active = 0 WHERE entity_id = ?`, [entityId]);
            await db.query(`UPDATE character_sprite_sets SET is_active = 1 WHERE set_id = ?`, [rows[0].set_id]);

            const { userCharDir, exprSubDir, extSpriteDir, setsRootDir } = resolveSpriteDirs(req, ctx.folderName);
            const setDir = path.join(setsRootDir, setSlug);
            const emotions = await getEntitySpriteEmotions(db, entityId);
            const siblingExt = getSiblingExtSpriteDir(ctx.folderName);
            const siblingUser = getSiblingUserCharDir(req, ctx.folderName);

            syncActiveSetFilesToDirs(
                setDir,
                [userCharDir, exprSubDir, extSpriteDir, siblingExt, siblingUser],
                emotions.map(e => e.key),
            );

            res.json({ ok: true, activeSetSlug: setSlug, folderName: ctx.folderName });
        } catch (err) {
            console.error('[nexcore] POST /sprites/sets/activate error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/sprites/import-st-folder', async (req, res) => {
        try {
            const db = getPool();
            const b = req.body || {};
            let entityId = b.entityId ? Number(b.entityId) : null;
            const charName = String(b.characterName || '').trim();
            const setSlug = slugifySpriteSetName(b.setSlug || 'default');

            if (!entityId && charName) {
                const [[ent]] = await db.query(
                    `SELECT entity_id FROM entities WHERE LOWER(display_name) = LOWER(?) LIMIT 1`,
                    [charName],
                );
                if (ent) entityId = Number(ent.entity_id);
            }
            if (!Number.isInteger(entityId) || entityId <= 0) {
                return res.status(400).json({ ok: false, error: 'Valid entityId or characterName is required.' });
            }

            const ctx = await fetchSpriteEntityContext(db, entityId, req);
            if (!ctx) return res.status(404).json({ ok: false, error: 'Character entity not found' });

            await ensureDefaultSpriteSet(db, req, entityId, ctx.folderName, ctx.defaultAttire || '');
            const [[setRow]] = await db.query(
                `SELECT * FROM character_sprite_sets WHERE entity_id = ? AND set_slug = ? LIMIT 1`,
                [entityId, setSlug],
            );
            const targetSetSlug = setRow ? setRow.set_slug : 'default';
            const isActiveSet = setRow ? Boolean(setRow.is_active) : true;

            const { userCharDir, exprSubDir, extSpriteDir, setsRootDir } = resolveSpriteDirs(req, ctx.folderName);
            const fallbackStDir = path.join(process.cwd(), 'data', 'default-user', 'characters', ctx.folderName);
            const scanDirs = [...new Set([userCharDir, exprSubDir, extSpriteDir, fallbackStDir].filter(Boolean))];

            const setDir = path.join(setsRootDir, targetSetSlug);
            fs.mkdirSync(setDir, { recursive: true });
            const manifest = readSetManifest(setDir);
            manifest.sprites = manifest.sprites || {};

            const standardKeys = new Set(SPRITE_EMOTIONS.map(e => e.key.toLowerCase()));
            const importedEmotions = [];
            const seenKeys = new Set();

            for (const dir of scanDirs) {
                if (!fs.existsSync(dir)) continue;
                let entries = [];
                try { entries = fs.readdirSync(dir); } catch { continue; }
                for (const fname of entries) {
                    const lower = fname.toLowerCase();
                    if (!lower.endsWith('.png') && !lower.endsWith('.webp')) continue;
                    if (lower.startsWith('.')) continue;
                    const srcPath = path.join(dir, fname);
                    try {
                        const st = fs.statSync(srcPath);
                        if (!st.isFile() || st.size <= 0) continue;
                    } catch { continue; }
                    const ext = path.extname(fname).toLowerCase();
                    const key = path.basename(fname, path.extname(fname)).toLowerCase().replace(/[^a-z0-9_-]/g, '_');
                    if (!key || seenKeys.has(key)) continue;
                    seenKeys.add(key);

                    const dstPath = path.join(setDir, `${key}${ext}`);
                    fs.copyFileSync(srcPath, dstPath);

                    if (isActiveSet && userCharDir && dir !== userCharDir) {
                        fs.mkdirSync(userCharDir, { recursive: true });
                        const activeDst = path.join(userCharDir, `${key}${ext}`);
                        if (!fs.existsSync(activeDst)) {
                            fs.copyFileSync(srcPath, activeDst);
                        }
                    }

                    if (!standardKeys.has(key)) {
                        const niceLabel = key.replace(/[_-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
                        await db.query(
                            `INSERT IGNORE INTO character_custom_emotions (entity_id, emotion_key, label, instruction)
                             VALUES (?, ?, ?, ?)`,
                            [entityId, key, niceLabel, `${niceLabel} facial expression`],
                        );
                    }

                    manifest.sprites[key] = {
                        ...(manifest.sprites[key] || {}),
                        status: 'completed',
                        importedFromSt: true,
                        updatedAt: new Date().toISOString(),
                    };
                    importedEmotions.push(key);
                }
            }

            manifest.updated_at = new Date().toISOString();
            writeSetManifest(setDir, manifest);
            mirrorSetDirToSibling(req, ctx.folderName, targetSetSlug);

            const allEmotions = await getEntitySpriteEmotions(db, entityId);
            await db.query(
                `UPDATE character_sprite_sets SET sprite_count = ? WHERE entity_id = ? AND set_slug = ?`,
                [importedEmotions.length, entityId, targetSetSlug],
            );

            res.json({
                ok: true,
                importedCount: importedEmotions.length,
                importedEmotions,
                totalSlots: allEmotions.length,
                setSlug: targetSetSlug,
            });
        } catch (err) {
            console.error('[nexcore] POST /sprites/import-st-folder error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.delete('/sprites/sets/:setId', async (req, res) => {
        const setId = Number(req.params.setId);
        if (!Number.isInteger(setId) || setId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid setId' });
        }
        try {
            const db = getPool();
            const [rows] = await db.query(`SELECT * FROM character_sprite_sets WHERE set_id = ? LIMIT 1`, [setId]);
            if (rows.length === 0) return res.status(404).json({ ok: false, error: 'Sprite set not found' });
            const target = rows[0];
            const [allSets] = await db.query(`SELECT * FROM character_sprite_sets WHERE entity_id = ? ORDER BY set_id ASC`, [target.entity_id]);
            if (allSets.length <= 1) {
                return res.status(400).json({ ok: false, error: 'Cannot delete the only sprite set for a character.' });
            }

            const ctx = await fetchSpriteEntityContext(db, target.entity_id, req);
            if (ctx) {
                const { setsRootDir } = resolveSpriteDirs(req, ctx.folderName);
                const setDir = path.join(setsRootDir, target.set_slug);
                if (fs.existsSync(setDir)) {
                    fs.rmSync(setDir, { recursive: true, force: true });
                }
            }
            await db.query(`DELETE FROM character_sprite_sets WHERE set_id = ?`, [setId]);

            if (Number(target.is_active) === 1) {
                const fallback = allSets.find(s => s.set_id !== setId);
                if (fallback) {
                    await db.query(`UPDATE character_sprite_sets SET is_active = 1 WHERE set_id = ?`, [fallback.set_id]);
                    if (ctx) {
                        const { userCharDir, exprSubDir, extSpriteDir, setsRootDir } = resolveSpriteDirs(req, ctx.folderName);
                        const emotions = await getEntitySpriteEmotions(db, target.entity_id);
                        syncActiveSetFilesToDirs(
                            path.join(setsRootDir, fallback.set_slug),
                            [userCharDir, exprSubDir, extSpriteDir, getSiblingExtSpriteDir(ctx.folderName), getSiblingUserCharDir(req, ctx.folderName)],
                            emotions.map(e => e.key),
                        );
                    }
                }
            }
            res.json({ ok: true });
        } catch (err) {
            console.error('[nexcore] DELETE /sprites/sets error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/sprites/emotions/load-standard', async (req, res) => {
        const entityId = Number(req.body?.entityId);
        const mode = String(req.body?.mode || 'add_missing').trim().toLowerCase();
        const requestedEmotions = Array.isArray(req.body?.emotions)
            ? req.body.emotions.map(k => String(k).trim().toLowerCase()).filter(Boolean)
            : null;
        if (!Number.isInteger(entityId) || entityId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid entityId' });
        }
        try {
            const db = getPool();
            await ensureLoreSettingsTable(db);
            const coreKeys = new Set(SPRITE_EMOTIONS.map(e => e.key));
            let added = 0;

            const targetEmotions = requestedEmotions && requestedEmotions.length > 0
                ? ST_28_EMOTIONS.filter(e => requestedEmotions.includes(e.key.toLowerCase()))
                : ST_28_EMOTIONS;
            const settingKey = `sprite_active_keys_${entityId}`;
            let pruned = 0;

            if (mode === 'replace_defaults') {
                const targetKeySet = new Set(targetEmotions.map(e => e.key.toLowerCase()));
                const completedKeys = new Set();
                try {
                    const [setRows] = await db.query(
                        `SELECT folder_name, set_slug FROM character_sprite_sets WHERE entity_id = ?`,
                        [entityId],
                    );
                    for (const s of (setRows || [])) {
                        const setDir = getSpriteSetDir(s.folder_name, s.set_slug);
                        if (!fs.existsSync(setDir)) continue;
                        for (const em of SPRITE_EMOTIONS) {
                            if (fs.existsSync(path.join(setDir, `${em.key}.png`))) {
                                completedKeys.add(em.key.toLowerCase());
                            }
                        }
                    }
                } catch { /* ignore */ }

                const finalKeys = [];
                for (const em of SPRITE_EMOTIONS) {
                    const k = em.key.toLowerCase();
                    if (targetKeySet.has(k) || completedKeys.has(k)) {
                        finalKeys.push(k);
                    }
                }
                const beforeList = await getEntitySpriteEmotions(db, entityId);
                const finalSet = new Set(finalKeys);
                pruned = beforeList.filter(e => !e.isCustom && !finalSet.has(e.key.toLowerCase())).length;

                await db.query(
                    `INSERT INTO lore_settings (setting_key, setting_value) VALUES (?, ?)
                     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
                    [settingKey, JSON.stringify(finalKeys)],
                );
            } else {
                // add_missing: if sprite_active_keys_<id> is active, append newly requested standard keys
                try {
                    const [[cfgRow]] = await db.query(
                        `SELECT setting_value FROM lore_settings WHERE setting_key = ? LIMIT 1`,
                        [settingKey],
                    );
                    if (cfgRow?.setting_value) {
                        const existing = JSON.parse(cfgRow.setting_value);
                        if (Array.isArray(existing)) {
                            const mergedSet = new Set(existing.map(k => String(k).toLowerCase()));
                            for (const em of targetEmotions) {
                                const k = em.key.toLowerCase();
                                if (!mergedSet.has(k)) {
                                    mergedSet.add(k);
                                    added++;
                                }
                            }
                            await db.query(
                                `INSERT INTO lore_settings (setting_key, setting_value) VALUES (?, ?)
                                 ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
                                [settingKey, JSON.stringify([...mergedSet])],
                            );
                        }
                    }
                } catch { /* ignore */ }
            }

            for (const em of targetEmotions) {
                if (coreKeys.has(em.key)) continue;
                const [ins] = await db.query(
                    mode === 'replace_defaults'
                        ? `INSERT INTO character_custom_emotions (entity_id, emotion_key, label, instruction)
                           VALUES (?, ?, ?, ?)
                           ON DUPLICATE KEY UPDATE label = VALUES(label), instruction = VALUES(instruction)`
                        : `INSERT IGNORE INTO character_custom_emotions (entity_id, emotion_key, label, instruction)
                           VALUES (?, ?, ?, ?)`,
                    [entityId, em.key, em.label, em.instruction],
                );
                if (ins.affectedRows > 0) added++;
            }
            const emotions = await getEntitySpriteEmotions(db, entityId);
            res.json({ ok: true, added, pruned, totalEmotions: emotions.length, emotions });
        } catch (err) {
            console.error('[nexcore] POST /sprites/emotions/load-standard error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/sprites/sets/emotion-prompt', async (req, res) => {
        const entityId = Number(req.body?.entityId);
        const setSlug = slugifySpriteSetName(req.body?.setSlug || 'default');
        const emotionKey = String(req.body?.emotionKey || '').trim().toLowerCase();
        const promptText = String(req.body?.prompt || '').trim();
        if (!Number.isInteger(entityId) || entityId <= 0 || !emotionKey) {
            return res.status(400).json({ ok: false, error: 'entityId and emotionKey are required' });
        }
        try {
            const db = getPool();
            const ctx = await fetchSpriteEntityContext(db, entityId, req);
            if (!ctx) return res.status(404).json({ ok: false, error: 'Character entity not found' });
            const { setsRootDir } = resolveSpriteDirs(req, ctx.folderName);
            const setDir = path.join(setsRootDir, setSlug);
            const manifest = readSetManifest(setDir);
            manifest.emotionPrompts = manifest.emotionPrompts || {};
            if (promptText) {
                manifest.emotionPrompts[emotionKey] = promptText;
            } else {
                delete manifest.emotionPrompts[emotionKey];
            }
            manifest.updated_at = new Date().toISOString();
            writeSetManifest(setDir, manifest);
            mirrorSetDirToSibling(req, ctx.folderName, setSlug);
            res.json({ ok: true, emotionPrompts: manifest.emotionPrompts });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/sprites/sets/upload-anchor', async (req, res) => {
        const entityId = Number(req.body?.entityId);
        const setSlug = slugifySpriteSetName(req.body?.setSlug || 'default');
        const rawB64 = String(req.body?.imageBase64 || '').replace(/^data:image\/[^;]+;base64,/, '').trim();
        const setAsNeutral = Boolean(req.body?.setAsNeutral);
        const transparentBackdrop = req.body?.transparentBackdrop !== false;
        const edgeFeatherPx = req.body?.edgeFeatherPx !== undefined ? Number(req.body.edgeFeatherPx) : 1;
        if (!Number.isInteger(entityId) || entityId <= 0 || !rawB64) {
            return res.status(400).json({ ok: false, error: 'entityId and imageBase64 are required' });
        }
        try {
            const db = getPool();
            const ctx = await fetchSpriteEntityContext(db, entityId, req);
            if (!ctx) return res.status(404).json({ ok: false, error: 'Character entity not found' });
            const { userCharDir, exprSubDir, extSpriteDir, setsRootDir } = resolveSpriteDirs(req, ctx.folderName);
            const setDir = path.join(setsRootDir, setSlug);
            fs.mkdirSync(setDir, { recursive: true });

            const rawBuf = Buffer.from(rawB64, 'base64');
            const anchorBuf = transparentBackdrop ? await stripBackdropToTransparentPng(rawBuf, edgeFeatherPx) : rawBuf;
            const anchorPath = path.join(setDir, '_anchor_ref.png');
            fs.writeFileSync(anchorPath, anchorBuf);

            if (setAsNeutral) {
                fs.writeFileSync(path.join(setDir, 'neutral.png'), anchorBuf);
                const manifest = readSetManifest(setDir);
                const metrics = analyzeSpriteSilhouette(anchorBuf);
                if (metrics) {
                    manifest.sprites = manifest.sprites || {};
                    manifest.sprites.neutral = { mtime: Math.floor(Date.now()), metrics };
                }
                manifest.updated_at = new Date().toISOString();
                writeSetManifest(setDir, manifest);

                const [setRows] = await db.query(
                    `SELECT is_active FROM character_sprite_sets WHERE entity_id = ? AND set_slug = ? LIMIT 1`,
                    [entityId, setSlug],
                );
                if (setRows[0] && Number(setRows[0].is_active) === 1) {
                    const activeTargets = [
                        path.join(userCharDir, 'neutral.png'),
                        path.join(exprSubDir, 'neutral.png'),
                        path.join(extSpriteDir, 'neutral.png'),
                    ];
                    const siblingExt = getSiblingExtSpriteDir(ctx.folderName);
                    const siblingUser = getSiblingUserCharDir(req, ctx.folderName);
                    if (siblingExt) { fs.mkdirSync(siblingExt, { recursive: true }); activeTargets.push(path.join(siblingExt, 'neutral.png')); }
                    if (siblingUser) { fs.mkdirSync(siblingUser, { recursive: true }); activeTargets.push(path.join(siblingUser, 'neutral.png')); }
                    for (const p of activeTargets) fs.writeFileSync(p, anchorBuf);
                }
            }
            mirrorSetDirToSibling(req, ctx.folderName, setSlug);
            res.json({
                ok: true,
                setAsNeutral,
                customAnchorUrl: `/api/plugins/nexcore/sprites/set-file/${encodeURIComponent(ctx.folderName)}/${encodeURIComponent(setSlug)}/_anchor_ref.png?t=${Date.now()}`,
            });
        } catch (err) {
            console.error('[nexcore] POST /sprites/sets/upload-anchor error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/sprites/sets/delete-sprite', async (req, res) => {
        const entityId = Number(req.body?.entityId);
        const setSlug = slugifySpriteSetName(req.body?.setSlug || 'default');
        const emotionKey = String(req.body?.emotionKey || '').trim().toLowerCase();
        if (!Number.isInteger(entityId) || entityId <= 0 || !emotionKey) {
            return res.status(400).json({ ok: false, error: 'entityId and emotionKey are required' });
        }
        try {
            const db = getPool();
            const ctx = await fetchSpriteEntityContext(db, entityId, req);
            if (!ctx) return res.status(404).json({ ok: false, error: 'Character entity not found' });
            const { userCharDir, exprSubDir, extSpriteDir, setsRootDir } = resolveSpriteDirs(req, ctx.folderName);
            const setDir = path.join(setsRootDir, setSlug);
            const setFile = findFileCaseInsensitive(setDir, `${emotionKey}.png`);
            if (setFile && fs.existsSync(setFile)) fs.unlinkSync(setFile);

            const manifest = readSetManifest(setDir);
            if (manifest?.sprites?.[emotionKey]) {
                delete manifest.sprites[emotionKey];
                manifest.updated_at = new Date().toISOString();
                writeSetManifest(setDir, manifest);
            }

            const siblingUser = getSiblingUserCharDir(req, ctx.folderName);
            if (siblingUser) {
                const sibSetFile = findFileCaseInsensitive(path.join(siblingUser, '_sets', setSlug), `${emotionKey}.png`);
                if (sibSetFile && fs.existsSync(sibSetFile)) {
                    try { fs.unlinkSync(sibSetFile); } catch { /* ignore */ }
                }
            }

            const [setRows] = await db.query(
                `SELECT set_id, is_active FROM character_sprite_sets WHERE entity_id = ? AND set_slug = ? LIMIT 1`,
                [entityId, setSlug],
            );
            if (setRows[0] && Number(setRows[0].is_active) === 1) {
                for (const d of [userCharDir, exprSubDir, extSpriteDir, getSiblingExtSpriteDir(ctx.folderName), siblingUser]) {
                    const f = findFileCaseInsensitive(d, `${emotionKey}.png`);
                    if (f && fs.existsSync(f)) {
                        try { fs.unlinkSync(f); } catch { /* ignore */ }
                    }
                }
            }
            const emotions = await getEntitySpriteEmotions(db, entityId);
            const inv = buildSpriteInventory(req, ctx.folderName, { setSlug, emotions });
            if (setRows[0]) {
                await db.query(`UPDATE character_sprite_sets SET sprite_count = ? WHERE set_id = ?`, [inv.existingCount, setRows[0].set_id]);
            }
            res.json({ ok: true, sprites: inv.sprites, existingCount: inv.existingCount });
        } catch (err) {
            console.error('[nexcore] POST /sprites/sets/delete-sprite error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/sprites/sets/export', async (req, res) => {
        const entityId = Number(req.query.entityId);
        const setSlug = slugifySpriteSetName(req.query.setSlug || 'default');
        if (!Number.isInteger(entityId) || entityId <= 0) {
            return res.status(400).json({ ok: false, error: 'entityId query param is required' });
        }
        try {
            const db = getPool();
            const ctx = await fetchSpriteEntityContext(db, entityId, req);
            if (!ctx) return res.status(404).json({ ok: false, error: 'Character entity not found' });
            const { setsRootDir } = resolveSpriteDirs(req, ctx.folderName);
            const setDir = path.join(setsRootDir, setSlug);
            if (!fs.existsSync(setDir)) {
                return res.status(404).json({ ok: false, error: 'Sprite set directory not found' });
            }

            const { createRequire } = await import('node:module');
            const reqArch = createRequire(import.meta.url);
            const archiver = reqArch(path.resolve(__dirname, '../../node_modules/archiver'));

            const safeChar = ctx.folderName.replace(/[^a-zA-Z0-9_-]+/g, '_');
            const zipName = `${safeChar}_${setSlug}_sprites.zip`;
            res.setHeader('Content-Type', 'application/zip');
            res.setHeader('Content-Disposition', `attachment; filename="${zipName}"`);

            const archive = archiver('zip', { zlib: { level: 6 } });
            archive.on('error', (err) => {
                console.error('[nexcore] zip export error:', err);
                if (!res.headersSent) res.status(500).json({ ok: false, error: err.message });
            });
            archive.pipe(res);
            for (const f of fs.readdirSync(setDir)) {
                const full = path.join(setDir, f);
                if (fs.statSync(full).isFile() && (f.toLowerCase().endsWith('.png') || f === 'manifest.json')) {
                    archive.file(full, { name: f });
                }
            }
            await archive.finalize();
        } catch (err) {
            console.error('[nexcore] GET /sprites/sets/export error:', err);
            if (!res.headersSent) res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/sprites/emotions', async (req, res) => {
        const entityId = Number(req.body?.entityId);
        const rawKey = String(req.body?.key || '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
        const label = String(req.body?.label || rawKey).trim().slice(0, 80);
        const instruction = String(req.body?.instruction || '').trim();
        if (!Number.isInteger(entityId) || entityId <= 0 || !rawKey || !instruction) {
            return res.status(400).json({ ok: false, error: 'entityId, key, and instruction are required' });
        }
        if (SPRITE_EMOTIONS.some(e => e.key === rawKey)) {
            return res.status(400).json({ ok: false, error: `"${rawKey}" is a built-in core emotion.` });
        }
        try {
            const db = getPool();
            await ensureLoreSettingsTable(db);
            await db.query(
                `INSERT INTO character_custom_emotions (entity_id, emotion_key, label, instruction)
                 VALUES (?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE label = VALUES(label), instruction = VALUES(instruction)`,
                [entityId, rawKey, label || rawKey, instruction],
            );
            const emotions = await getEntitySpriteEmotions(db, entityId);
            res.json({ ok: true, emotion: { key: rawKey, label: label || rawKey, instruction, isCustom: true }, emotions });
        } catch (err) {
            console.error('[nexcore] POST /sprites/emotions error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.delete('/sprites/emotions/:entityId/:key', async (req, res) => {
        const entityId = Number(req.params.entityId);
        const key = String(req.params.key || '').trim().toLowerCase();
        if (!Number.isInteger(entityId) || entityId <= 0 || !key) {
            return res.status(400).json({ ok: false, error: 'Invalid entityId or key' });
        }
        if (SPRITE_EMOTIONS.some(e => e.key === key)) {
            return res.status(400).json({ ok: false, error: 'Cannot delete built-in core emotion.' });
        }
        try {
            const db = getPool();
            await db.query(`DELETE FROM character_custom_emotions WHERE entity_id = ? AND emotion_key = ?`, [entityId, key]);
            const ctx = await fetchSpriteEntityContext(db, entityId, req);
            if (ctx) {
                const { userCharDir, exprSubDir, extSpriteDir, setsRootDir } = resolveSpriteDirs(req, ctx.folderName);
                const setSlug = req.query.setSlug ? slugifySpriteSetName(req.query.setSlug) : '';
                const dirsToClean = setSlug
                    ? [path.join(setsRootDir, setSlug)]
                    : [userCharDir, exprSubDir, extSpriteDir];
                for (const d of dirsToClean) {
                    const p = findFileCaseInsensitive(d, `${key}.png`);
                    if (p && fs.existsSync(p)) {
                        try { fs.unlinkSync(p); } catch { /* ignore */ }
                    }
                }
            }
            const emotions = await getEntitySpriteEmotions(db, entityId);
            res.json({ ok: true, emotions });
        } catch (err) {
            console.error('[nexcore] DELETE /sprites/emotions error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/sprites/generate', async (req, res) => {
        const body = req.body || {};
        const entityId = Number(body.entityId);
        const requestedEmotion = String(body.emotion || 'neutral').trim().toLowerCase();
        const mode = String(body.mode || 'resume').trim().toLowerCase() === 'overwrite' ? 'overwrite' : 'resume';
        const region = String(body.region || 'auto').trim();
        const forceAttire = body.forceAttire !== undefined ? String(body.forceAttire).trim() : null;
        const useActiveWardrobe = body.useActiveWardrobe !== false;
        const useAvatarReference = body.useAvatarReference !== false;
        const transparentBackdrop = body.transparentBackdrop !== false;
        const cfgForSprite = await getNexcoreConfig(getPool()).catch(() => DEFAULT_NEXCORE_CONFIG);
            const styleText = String(body.style || cfgForSprite.spriteStyleDefault || 'Photorealistic (Candid Cinematic Portrait, natural daylight)').trim();
        const customPhysicalProfile = body.customPhysicalProfile ? String(body.customPhysicalProfile).trim() : '';
        const customBasePrompt = body.customBasePrompt ? String(body.customBasePrompt).trim() : '';
        const endpointId = String(body.endpointId || '').trim();
        const model = String(body.model || '').trim();
        const apiKeyOverride = body.apiKeyOverride ? String(body.apiKeyOverride).trim() : '';
        const aspectRatio = ['2:3', '3:4', '9:16'].includes(String(body.aspectRatio || '3:4')) ? String(body.aspectRatio) : '3:4';
        const edgeFeatherPx = body.edgeFeatherPx !== undefined ? Math.max(0, Math.min(3, Number(body.edgeFeatherPx))) : 1;
        const lockSeed = Boolean(body.lockSeed);
        const requestedSeed = Number.isInteger(Number(body.seed)) && Number(body.seed) > 0 ? Number(body.seed) : null;
        const emotionPromptOverride = body.emotionPromptOverride ? String(body.emotionPromptOverride).trim() : '';

        if (!Number.isInteger(entityId) || entityId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid entityId' });
        }

        try {
            const db = getPool();
            const ctx = await fetchSpriteEntityContext(db, entityId, req);
            if (!ctx) {
                return res.status(404).json({ ok: false, error: 'Character entity not found' });
            }

            const dbPresets = await getFramingPresetsFromDb(db);
            const framingPresetObj = getFramingPreset(body.framingPreset, dbPresets);
            const framingText = String(body.framing || framingPresetObj.prompt).trim();
            const requestedSetSlug = body.setSlug ? slugifySpriteSetName(body.setSlug) : '';
            const wardrobeId = body.wardrobeId !== undefined && body.wardrobeId !== null && body.wardrobeId !== '' ? Number(body.wardrobeId) : null;

            const allEmotions = await getEntitySpriteEmotions(db, entityId);
            const targetEmotions = requestedEmotion === 'all'
                ? allEmotions
                : allEmotions.filter(e => e.key === requestedEmotion);

            if (targetEmotions.length === 0) {
                return res.status(400).json({ ok: false, error: `Unknown emotion: ${requestedEmotion}` });
            }

            const { entity, folderName, activeAttire, defaultAttire, physicalProfile, avatarPath } = ctx;
            const sets = await ensureDefaultSpriteSet(db, req, entityId, folderName, activeAttire || defaultAttire || '');
            const selectedSet = (requestedSetSlug && sets.find(s => s.set_slug === requestedSetSlug))
                || sets.find(s => Number(s.is_active) === 1)
                || sets[0];
            const setSlug = selectedSet.set_slug;

            const detectImageMimeFromBase64 = (b64, fallback = 'image/png') => {
                if (!b64) return fallback;
                try {
                    const head = Buffer.from(String(b64).slice(0, 24), 'base64');
                    if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4E && head[3] === 0x47) return 'image/png';
                    if (head[0] === 0xFF && head[1] === 0xD8 && head[2] === 0xFF) return 'image/jpeg';
                    if (head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46) return 'image/webp';
                } catch { /* ignore */ }
                return fallback;
            };
            const reqAvatarB64 = (useAvatarReference && body.avatarReferenceBase64)
                ? String(body.avatarReferenceBase64).replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '').trim()
                : '';
            const diskAvatarB64 = (useAvatarReference && avatarPath && fs.existsSync(avatarPath))
                ? fs.readFileSync(avatarPath).toString('base64')
                : '';
            const avatarB64 = diskAvatarB64 || reqAvatarB64;
            const avatarMime = detectImageMimeFromBase64(avatarB64, String(body.avatarReferenceMime || 'image/png'));
            const reqNeutralB64 = body.neutralReferenceBase64
                ? String(body.neutralReferenceBase64).replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '').trim()
                : '';
            const rawWardrobe = forceAttire !== null
                ? forceAttire
                : (useActiveWardrobe ? (activeAttire || defaultAttire) : (defaultAttire || activeAttire));
            const resolvedWardrobe = sanitizePromptForFraming(rawWardrobe, framingPresetObj.key);
            const attireText = resolvedWardrobe || 'Signature attire as described in Physical Profile';
            const appearanceSnippet = sanitizePromptForFraming(
                customPhysicalProfile || physicalProfile || String(entity.summary || '').replace(/\s+/g, ' ').trim(),
                framingPresetObj.key,
            );
            const wardrobeGuard = 'Strict Wardrobe Compliance: For female characters, forbid utilitarian, frumpy, or bulky work boots—use sleek, stylish, tailored equestrian or designer footwear if boots are visible.';

            const { userCharDir, exprSubDir, extSpriteDir, setsRootDir, relTarget } = resolveSpriteDirs(req, folderName);
            const setDir = path.join(setsRootDir, setSlug);
            fs.mkdirSync(setDir, { recursive: true });
            if (Number(selectedSet.is_active) === 1) {
                fs.mkdirSync(userCharDir, { recursive: true });
                fs.mkdirSync(exprSubDir, { recursive: true });
                fs.mkdirSync(extSpriteDir, { recursive: true });
            }

            const manifest = readSetManifest(setDir);
            manifest.set_slug = setSlug;
            manifest.set_name = selectedSet.set_name;
            manifest.framing_preset = framingPresetObj.key;
            manifest.aspectRatio = aspectRatio;
            manifest.lockSeed = lockSeed;
            let activeSeed = requestedSeed || (Number.isInteger(manifest.seed) ? manifest.seed : null);
            if (!activeSeed && lockSeed) {
                activeSeed = Math.floor(Math.random() * 2147483646) + 1;
            }
            if (activeSeed) manifest.seed = activeSeed;

            const customAnchorPath = findFileCaseInsensitive(setDir, '_anchor_ref.png');
            const customAnchorB64 = (customAnchorPath && fs.existsSync(customAnchorPath))
                ? fs.readFileSync(customAnchorPath).toString('base64')
                : '';

            const generated = [];
            let vertexCalls = 0;
            for (const em of targetEmotions) {
                const setTargetFile = path.join(setDir, `${em.key}.png`);
                const existingFile = (fs.existsSync(setTargetFile) && fs.statSync(setTargetFile).size > 0) ? setTargetFile : '';
                if (mode === 'resume' && existingFile) {
                    const mtime = Math.floor(fs.statSync(existingFile).mtimeMs);
                    generated.push({
                        emotion: em.key,
                        skipped: true,
                        url: `/api/plugins/nexcore/sprites/set-file/${encodeURIComponent(folderName)}/${encodeURIComponent(setSlug)}/${em.key}.png?t=${mtime}`,
                    });
                    continue;
                }

                if (vertexCalls > 0) {
                    await sleepMs(1500);
                }

                const neutralSetPath = findFileCaseInsensitive(setDir, 'neutral.png');
                const neutralPath = neutralSetPath || findFileCaseInsensitive(userCharDir, 'neutral.png') || findFileCaseInsensitive(extSpriteDir, 'neutral.png');
                const neutralDiskB64 = (neutralPath && fs.existsSync(neutralPath)) ? fs.readFileSync(neutralPath).toString('base64') : '';
                const neutralB64 = neutralDiskB64 || reqNeutralB64;
                const hasNeutralAnchor = Boolean(neutralB64);
                let parts;
                let fallbackParts = null;

                const emInstruction = emotionPromptOverride || manifest?.emotionPrompts?.[em.key] || em.instruction;
                if (em.key === 'neutral' || !hasNeutralAnchor) {
                    const effectiveRefB64 = customAnchorB64 || avatarB64;
                    const effectiveRefMime = detectImageMimeFromBase64(effectiveRefB64, avatarMime);
                    const hasLikenessLock = customBasePrompt && /IMAGE-OVER-TEXT AUTHORITY|IDENTITY\s*(?:&\s*LIKENESS\s*)?LOCK/i.test(customBasePrompt);
                    const identityLock = (effectiveRefB64 && !hasLikenessLock)
                        ? `IDENTITY & LIKENESS LOCK (IMAGE-OVER-TEXT AUTHORITY): The attached reference image is the SOLE AUTHORITATIVE SOURCE for ${entity.display_name}'s face, facial structure, hair color, hair texture/style, eye color, apparent age, skin tone, and build. Strictly match the person in the attached image; IGNORE any conflicting physical appearance details in the text profile below.`
                        : '';
                    const profileLine = effectiveRefB64
                        ? (appearanceSnippet ? `Secondary Context Only (never override anything visible in the attached reference image): ${appearanceSnippet}` : '')
                        : (appearanceSnippet ? `Physical Profile: ${appearanceSnippet}` : '');
                    const attireLine = resolvedWardrobe
                        ? `Wearing: ${resolvedWardrobe}.`
                        : (effectiveRefB64
                            ? `Attire: Preserve the clothing and visual styling visible in the attached reference image.`
                            : `Attire: Strictly follow the exact clothing and styling described in Physical Profile above.`);
                    const anchorPrompt = customBasePrompt
                        ? [
                            identityLock,
                            customBasePrompt,
                            `Expression & Pose Cue: ${emInstruction}, no motion blur or dynamic action.`,
                            `Prop & Set Rules: ${framingPresetObj.allowProps}`,
                            `Isolated character portrait on a clean plain neutral studio background, even studio lighting, sharp edges.`,
                        ].filter(Boolean).join(' ')
                        : [
                            identityLock,
                            `A natural, candid studio character sprite portrait of ${entity.display_name}.`,
                            profileLine,
                            attireLine,
                            wardrobeGuard,
                            `Style & Framing: ${styleText}. ${framingText}.`,
                            `Prop & Set Rules: ${framingPresetObj.allowProps}`,
                            `Shot on 35mm lens, f/2.8, natural eye-level framing, ${emInstruction}, no motion blur or dynamic action.`,
                            `Isolated character portrait on a clean plain neutral studio background, even studio lighting, sharp edges.`,
                        ].filter(Boolean).join(' ');
                    if (effectiveRefB64) {
                        parts = [
                            { inlineData: { mimeType: effectiveRefMime, data: effectiveRefB64 } },
                            { text: anchorPrompt },
                        ];
                    } else {
                        parts = [{ text: anchorPrompt }];
                    }
                } else {
                    const neutralMime = detectImageMimeFromBase64(neutralB64, String(body.neutralReferenceMime || 'image/png'));
                    const effectiveRefB64 = customAnchorB64 || avatarB64;
                    const effectiveRefMime = detectImageMimeFromBase64(effectiveRefB64, avatarMime);
                    const variantPrompt = [
                        effectiveRefB64
                            ? `IDENTITY & LIKENESS LOCK (IMAGE-OVER-TEXT AUTHORITY): Generate an exact expression variation where the attached reference images are the sole authoritative source. Match the exact face, age, skin tone, eye color, hair color, and likeness of the first reference portrait (character reference) and the exact body pose, outfit, footwear, camera distance, and framing of the second reference portrait (neutral anchor). Ignore any conflicting card text.`
                            : `IDENTITY & LIKENESS LOCK (IMAGE-OVER-TEXT AUTHORITY): Generate an exact expression variation where the attached neutral anchor portrait is the sole authoritative source for face, hair color, eye color, age, skin tone, and outfit.`,
                        `ANCHOR LOCK: Maintain identical body pose, seating/standing posture, hand placement, camera distance, lighting, footwear, and attire (${attireText}) 100% identical to the neutral anchor.`,
                        wardrobeGuard,
                        `Change ONLY the facial expression and subtle head tilt to convey ${em.label}: ${emInstruction}.`,
                        `CRITICAL FRAMING & PROP LOCK: ${framingPresetObj.boundaryLock} ${framingPresetObj.allowProps}`,
                        `Exact same clean plain neutral studio background with even studio lighting.`,
                    ].join(' ');
                    if (effectiveRefB64) {
                        parts = [
                            { inlineData: { mimeType: effectiveRefMime, data: effectiveRefB64 } },
                            { inlineData: { mimeType: neutralMime, data: neutralB64 } },
                            { text: variantPrompt },
                        ];
                        fallbackParts = [
                            { inlineData: { mimeType: neutralMime, data: neutralB64 } },
                            { text: variantPrompt },
                        ];
                    } else {
                        parts = [
                            { inlineData: { mimeType: neutralMime, data: neutralB64 } },
                            { text: variantPrompt },
                        ];
                    }
                }

                let result;
                try {
                    result = await callSpriteEndpointAdapter(req, { endpointId, model, parts, aspectRatio, seed: lockSeed ? activeSeed : null, apiKeyOverride });
                } catch (imgErr) {
                    if (fallbackParts) {
                        console.warn(`[nexcore] Multi-image/reference conditioning failed (${imgErr.message}); retrying with single/text fallback.`);
                        result = await callSpriteEndpointAdapter(req, { endpointId, model, parts: fallbackParts, aspectRatio, seed: lockSeed ? activeSeed : null, apiKeyOverride });
                    } else {
                        throw imgErr;
                    }
                }
                vertexCalls++;
                const rawBuf = Buffer.from(result.base64, 'base64');
                const finalBuf = transparentBackdrop ? await stripBackdropToTransparentPng(rawBuf, edgeFeatherPx) : rawBuf;

                fs.writeFileSync(setTargetFile, finalBuf);
                const mtime = Math.floor(fs.statSync(setTargetFile).mtimeMs);
                const metrics = analyzeSpriteSilhouette(finalBuf);
                if (metrics) {
                    manifest.sprites = manifest.sprites || {};
                    manifest.sprites[em.key] = { mtime, metrics };
                }

                if (Number(selectedSet.is_active) === 1) {
                    const activeTargets = [
                        path.join(userCharDir, `${em.key}.png`),
                        path.join(exprSubDir, `${em.key}.png`),
                        path.join(extSpriteDir, `${em.key}.png`),
                    ];
                    const siblingExt = getSiblingExtSpriteDir(folderName);
                    const siblingUser = getSiblingUserCharDir(req, folderName);
                    if (siblingExt) {
                        fs.mkdirSync(siblingExt, { recursive: true });
                        activeTargets.push(path.join(siblingExt, `${em.key}.png`));
                    }
                    if (siblingUser) {
                        fs.mkdirSync(siblingUser, { recursive: true });
                        activeTargets.push(path.join(siblingUser, `${em.key}.png`));
                    }
                    for (const p of activeTargets) {
                        fs.writeFileSync(p, finalBuf);
                    }
                }

                const anchorMetrics = manifest?.sprites?.neutral?.metrics || (neutralPath ? analyzeSpriteSilhouette(neutralPath) : null);
                const consistency = compareSilhouetteToAnchor(anchorMetrics, metrics, em.key === 'neutral');

                generated.push({
                    emotion: em.key,
                    skipped: false,
                    url: `/api/plugins/nexcore/sprites/set-file/${encodeURIComponent(folderName)}/${encodeURIComponent(setSlug)}/${em.key}.png?t=${mtime}`,
                    consistency,
                    authSource: result.authSource,
                    regionUsed: result.regionUsed,
                    modelUsed: result.modelUsed || model,
                    warning: result.warning || null,
                });
            }

            manifest.updated_at = new Date().toISOString();
            writeSetManifest(setDir, manifest);

            const inv = buildSpriteInventory(req, folderName, { setSlug, emotions: allEmotions });
            await db.query(
                `UPDATE character_sprite_sets
                 SET framing_preset = ?, style_preset = ?, wardrobe_id = ?, attire_text = ?, sprite_count = ?
                 WHERE set_id = ?`,
                [framingPresetObj.key, styleText.slice(0, 255), wardrobeId, resolvedWardrobe || null, inv.existingCount, selectedSet.set_id],
            );

            res.json({
                ok: true,
                entity_id: entityId,
                folder_name: folderName,
                set_slug: setSlug,
                target_dir: relTarget,
                seed: activeSeed,
                lockSeed,
                aspectRatio,
                generated,
                sprites: inv.sprites,
                existingCount: inv.existingCount,
                totalEmotions: allEmotions.length,
            });
        } catch (err) {
            console.error('[nexcore] POST /sprites/generate error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/locations', async (req, res) => {
        const displayName = String(req.body?.display_name || '').trim().slice(0, 255);
        if (!displayName) {
            return res.status(400).json({ ok: false, error: 'display_name is required' });
        }
        const summary = req.body?.summary !== undefined ? (String(req.body.summary).trim() || null) : null;
        const realmSlug = String(req.body?.realm_slug || '').trim().toLowerCase();
        const slug = slugify(displayName).slice(0, 191);

        const db = getPool();
        try {
            const [existing] = await db.query('SELECT entity_id FROM entities WHERE slug = ?', [slug]);
            if (existing.length > 0) {
                return res.status(409).json({ ok: false, error: `Location "${displayName}" (slug: ${slug}) already exists.` });
            }

            let homeRealmId = null;
            if (realmSlug && realmSlug !== 'all' && realmSlug !== 'auto') {
                const [rRows] = await db.query('SELECT realm_id FROM realms WHERE realm_slug = ? LIMIT 1', [realmSlug]);
                homeRealmId = rRows[0]?.realm_id || null;
            }

            const [ins] = await db.query(
                `INSERT INTO entities (slug, display_name, entity_type, home_realm_id, summary) VALUES (?, ?, 'location', ?, ?)`,
                [slug, displayName, homeRealmId, summary],
            );
            res.status(201).json({
                ok: true,
                location: {
                    entity_id: ins.insertId,
                    slug,
                    display_name: displayName,
                    home_realm_id: homeRealmId,
                    summary,
                },
            });
        } catch (err) {
            if (err?.code === 'ER_DUP_ENTRY') {
                return res.status(409).json({ ok: false, error: `Location "${displayName}" already exists.` });
            }
            console.error('[nexcore] POST /locations error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    const handleUpdateLocation = async (req, res) => {
        const entityId = Number(req.params.entityId);
        if (!Number.isInteger(entityId) || entityId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid entityId' });
        }

        const body = req.body || {};
        const db = getPool();
        try {
            const [curRows] = await db.query(
                `SELECT entity_id, slug, display_name, summary, home_realm_id FROM entities WHERE entity_id = ? AND entity_type = 'location'`,
                [entityId],
            );
            if (curRows.length === 0) {
                return res.status(404).json({ ok: false, error: 'Location not found' });
            }
            const prevName = String(curRows[0].display_name || '').trim();
            const homeRealmId = curRows[0].home_realm_id === null || curRows[0].home_realm_id === undefined
                ? null
                : Number(curRows[0].home_realm_id);

            const updates = [];
            const params = [];
            let nextDisplayName = null;

            if (body.display_name !== undefined) {
                const displayName = String(body.display_name || '').trim().slice(0, 255);
                if (!displayName) {
                    return res.status(400).json({ ok: false, error: 'display_name cannot be empty' });
                }
                const newSlug = slugify(displayName).slice(0, 191);
                const [dup] = await db.query(
                    'SELECT entity_id FROM entities WHERE slug = ? AND entity_id <> ?',
                    [newSlug, entityId],
                );
                if (dup.length > 0) {
                    return res.status(409).json({ ok: false, error: `Another entity already uses slug "${newSlug}".` });
                }
                nextDisplayName = displayName;
                updates.push('display_name = ?', 'slug = ?');
                params.push(displayName, newSlug);
            }

            if (body.summary !== undefined) {
                updates.push('summary = ?');
                params.push(String(body.summary || '').trim() || null);
            }

            if (updates.length === 0) {
                return res.status(400).json({ ok: false, error: 'No fields provided to update' });
            }

            params.push(entityId);
            await db.query(
                `UPDATE entities SET ${updates.join(', ')} WHERE entity_id = ? AND entity_type = 'location'`,
                params,
            );

            if (nextDisplayName && prevName && nextDisplayName.toLowerCase() !== prevName.toLowerCase()) {
                const realmCond = homeRealmId !== null ? 'realm_id = ?' : 'realm_id IS NULL';
                const realmParam = homeRealmId !== null ? [homeRealmId] : [];
                await db.query(
                    `UPDATE lore_fragments
                     SET title = ?
                     WHERE fragment_type IN ('location', 'world_lore')
                       AND is_archived_arc = 0
                       AND ${realmCond}
                       AND LOWER(TRIM(title)) = LOWER(TRIM(?))`,
                    [nextDisplayName, ...realmParam, prevName],
                );
            }

            const [updated] = await db.query(
                `SELECT entity_id, slug, display_name, summary FROM entities WHERE entity_id = ?`,
                [entityId],
            );
            res.json({ ok: true, location: updated[0] });
        } catch (err) {
            if (err?.code === 'ER_DUP_ENTRY') {
                return res.status(409).json({ ok: false, error: 'Duplicate location name or slug.' });
            }
            console.error('[nexcore] PATCH /locations/:entityId error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    };
    router.patch('/locations/:entityId', handleUpdateLocation);
    router.put('/locations/:entityId', handleUpdateLocation);

    function extractUmbrellaSection(content, targetName, parentTitle = '') {
    const raw = String(content || '').replace(/\r\n/g, '\n').trim();
    if (!raw) return '';
    const targetLc = String(targetName || '').trim().toLowerCase();
    const lines = raw.split('\n');

    if (targetLc) {
        // 1. Markdown heading section (# Heading ... until next heading of <= level)
        for (let i = 0; i < lines.length; i++) {
            const hm = lines[i].match(/^(#{1,6})\s+(.+)$/);
            if (hm && hm[2].toLowerCase().includes(targetLc)) {
                const level = hm[1].length;
                const block = [lines[i]];
                for (let j = i + 1; j < lines.length; j++) {
                    const nhm = lines[j].match(/^(#{1,6})\s+/);
                    if (nhm && nhm[1].length <= level) break;
                    block.push(lines[j]);
                }
                const out = block.join('\n').trim();
                if (out) return out;
            }
        }

        // 2. Paragraph / list-item match
        const paras = raw.split(/\n\s*\n+/);
        for (const p of paras) {
            if (!p.toLowerCase().includes(targetLc)) continue;
            const pLines = p.split('\n');
            const listLikeCount = pLines.filter(l => /^\s*(?:[-*\u2022]|\d+[.)]|\*\*[^*]+\*\*)/.test(l)).length;
            if (listLikeCount >= 2) {
                // Multi-item list paragraph: extract only the matching item + indented continuations
                for (let i = 0; i < pLines.length; i++) {
                    if (pLines[i].toLowerCase().includes(targetLc)) {
                        const itemLines = [pLines[i]];
                        for (let j = i + 1; j < pLines.length; j++) {
                            if (/^\s*(?:[-*\u2022]|\d+[.)]|\*\*[^*]+\*\*|#{1,6}\s)/.test(pLines[j])) break;
                            itemLines.push(pLines[j]);
                        }
                        const out = itemLines.join('\n').trim();
                        if (out) return out;
                    }
                }
            }
            return p.trim();
        }

        // 3. Single line + continuation lines
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().includes(targetLc)) {
                const block = [lines[i]];
                for (let j = i + 1; j < lines.length; j++) {
                    if (!lines[j].trim() || /^\s*(?:[-*\u2022]|\d+[.)]|#{1,6}\s)/.test(lines[j])) break;
                    block.push(lines[j]);
                }
                const out = block.join('\n').trim();
                if (out) return out;
            }
        }
    }

    // 4. Clean fallback excerpt from parent lore block
    const excerpt = raw.length > 600 ? `${raw.slice(0, 597).trimEnd()}...` : raw;
    return parentTitle ? `[From ${parentTitle}]\n${excerpt}` : excerpt;
}

router.get('/locations/:id/fragment', async (req, res) => {
        const locId = Number(req.params.id);
        if (!Number.isInteger(locId) || locId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid location id' });
        }
        try {
            const db = getPool();
            await ensureSprint83Schema(db);
            const [[loc]] = await db.query(
                `SELECT entity_id, display_name, summary, home_realm_id
                 FROM entities
                 WHERE entity_id = ? AND entity_type = 'location' LIMIT 1`,
                [locId],
            );
            if (!loc) {
                return res.status(404).json({ ok: false, error: 'Location not found' });
            }
            const locName = String(loc.display_name || '').trim();
            const realmId = loc.home_realm_id === null || loc.home_realm_id === undefined ? null : Number(loc.home_realm_id);
            const realmCond = realmId !== null ? 'f.realm_id = ?' : 'f.realm_id IS NULL';
            const realmParams = realmId !== null ? [realmId] : [];

            const [candidates] = await db.query(
                `SELECT f.fragment_id, f.realm_id, f.parent_id, f.pos_x, f.pos_y, f.pos_z,
                        f.map_scale, f.unit_meters, f.show_on_map, f.fragment_type, f.story_arc,
                        f.title, f.content, f.trigger_keys, f.priority, f.is_constant, f.is_enabled
                 FROM lore_fragments f
                 WHERE f.fragment_type IN ('location', 'world_lore')
                   AND f.is_archived_arc = 0
                   AND f.is_active = 1
                   AND ${realmCond}
                 ORDER BY (f.fragment_type = 'location') DESC, f.fragment_id ASC`,
                realmParams,
            );

            const locLc = locName.toLowerCase();
            const exact = candidates.find(c => String(c.title || '').trim().toLowerCase() === locLc);
            if (exact) {
                return res.json({
                    ok: true,
                    match_type: 'exact',
                    location: { entity_id: Number(loc.entity_id), display_name: locName, realm_id: realmId },
                    fragment: {
                        ...exact,
                        fragment_id: Number(exact.fragment_id),
                        trigger_keys: parseJsonArray(exact.trigger_keys),
                    },
                });
            }

            const umbrella = candidates.find(c => {
                const keys = parseJsonArray(c.trigger_keys).map(k => String(k || '').trim().toLowerCase());
                if (keys.some(k => k === locLc || (locLc.length >= 4 && k.includes(locLc)))) return true;
                return String(c.content || '').toLowerCase().includes(locLc);
            });
            if (umbrella) {
                const extractedContent = extractUmbrellaSection(umbrella.content, locName, umbrella.title || '');
                return res.json({
                    ok: true,
                    match_type: 'umbrella',
                    location: { entity_id: Number(loc.entity_id), display_name: locName, realm_id: realmId },
                    umbrella_fragment: {
                        ...umbrella,
                        fragment_id: Number(umbrella.fragment_id),
                        trigger_keys: parseJsonArray(umbrella.trigger_keys),
                    },
                    prefill: {
                        title: locName,
                        realm_id: realmId,
                        entry_type: 'location',
                        fragment_type: 'location',
                        parent_id: Number(umbrella.fragment_id),
                        map_scale: 'room',
                        content: extractedContent,
                    },
                });
            }

            return res.json({
                ok: true,
                match_type: 'none',
                location: { entity_id: Number(loc.entity_id), display_name: locName, realm_id: realmId },
                prefill: {
                    title: locName,
                    realm_id: realmId,
                    entry_type: 'location',
                    fragment_type: 'location',
                    parent_id: null,
                    map_scale: 'room',
                    content: String(loc.summary || '').trim(),
                },
            });
        } catch (err) {
            console.error('[nexcore] GET /locations/:id/fragment error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.delete('/locations/:entityId', async (req, res) => {
        const entityId = Number(req.params.entityId);
        if (!Number.isInteger(entityId) || entityId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid entityId' });
        }

        const db = getPool();
        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();

            const [curRows] = await conn.query(
                `SELECT entity_id FROM entities WHERE entity_id = ? AND entity_type = 'location'`,
                [entityId],
            );
            if (curRows.length === 0) {
                await conn.rollback();
                return res.status(404).json({ ok: false, error: 'Location not found' });
            }

            await conn.query(
                `DELETE FROM entity_relationships WHERE object_entity_id = ? AND predicate = 'currently_located_in'`,
                [entityId],
            );

            await conn.query(
                `DELETE FROM entities WHERE entity_id = ? AND entity_type = 'location'`,
                [entityId],
            );

            await conn.commit();
            res.json({ ok: true, deleted_entity_id: entityId });
        } catch (err) {
            await conn.rollback();
            console.error('[nexcore] DELETE /locations/:entityId error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });


    router.get('/wardrobe', async (_req, res) => {
        try {
            const db = getPool();
            const [rows] = await db.query(`
                SELECT
                    w.outfit_id,
                    w.entity_id,
                    e.display_name AS character_name,
                    w.outfit_name,
                    w.category,
                    w.outfit_description,
                    w.trigger_keys,
                    w.is_active,
                    w.created_at,
                    w.updated_at
                FROM wardrobe_outfits w
                LEFT JOIN entities e ON e.entity_id = w.entity_id
                WHERE w.is_active = 1
                ORDER BY COALESCE(e.display_name, 'ZZZ_Shared') ASC, w.outfit_name ASC
            `);
            let catalogTotal = 0;
            try {
                const [[catRow]] = await db.query(`SELECT COUNT(*) AS cnt FROM boutique_catalog WHERE is_active = 1`);
                catalogTotal = Number(catRow?.cnt || 0);
            } catch { /* optional table */ }
            res.json({ ok: true, count: rows.length, catalog_total: catalogTotal, outfits: rows });
        } catch (err) {
            console.error('[nexcore] GET /wardrobe error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.put('/wardrobe/:outfitId', async (req, res) => {
        const outfitId = Number(req.params.outfitId);
        const outfitDescription = String(req.body?.outfit_description || '').trim();
        const outfitName = req.body?.outfit_name !== undefined ? String(req.body.outfit_name).trim().slice(0, 160) : null;
        if (!Number.isInteger(outfitId) || outfitId <= 0 || !outfitDescription) {
            return res.status(400).json({ ok: false, error: 'Valid outfitId and outfit_description are required' });
        }
        try {
            const db = getPool();
            if (outfitName) {
                await db.query(
                    `UPDATE wardrobe_outfits SET outfit_name = ?, outfit_description = ? WHERE outfit_id = ?`,
                    [outfitName, outfitDescription, outfitId],
                );
            } else {
                await db.query(
                    `UPDATE wardrobe_outfits SET outfit_description = ? WHERE outfit_id = ?`,
                    [outfitDescription, outfitId],
                );
            }
            const [rows] = await db.query(`SELECT * FROM wardrobe_outfits WHERE outfit_id = ? LIMIT 1`, [outfitId]);
            if (rows.length === 0) return res.status(404).json({ ok: false, error: 'Outfit not found' });
            res.json({ ok: true, outfit: rows[0] });
        } catch (err) {
            console.error('[nexcore] PUT /wardrobe/:outfitId error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/wardrobe', async (req, res) => {
        const body = req.body || {};
        const outfitName = String(body.outfit_name || '').trim().slice(0, 160);
        const outfitDescription = String(body.outfit_description || '').trim();
        const category = String(body.category || 'general').trim().slice(0, 64) || 'general';
        const triggerKeys = body.trigger_keys !== undefined ? (String(body.trigger_keys).trim().slice(0, 512) || null) : null;
        const entityId = body.entity_id !== undefined && body.entity_id !== null && body.entity_id !== ''
            ? Number(body.entity_id)
            : null;

        if (!outfitName || !outfitDescription) {
            return res.status(400).json({ ok: false, error: 'outfit_name and outfit_description are required' });
        }
        if (entityId !== null && (!Number.isInteger(entityId) || entityId <= 0)) {
            return res.status(400).json({ ok: false, error: 'Invalid entity_id' });
        }

        const db = getPool();
        try {
            if (entityId === null) {
                const [dup] = await db.query(
                    'SELECT outfit_id FROM wardrobe_outfits WHERE entity_id IS NULL AND outfit_name = ?',
                    [outfitName],
                );
                if (dup.length > 0) {
                    return res.status(409).json({ ok: false, error: `Shared outfit "${outfitName}" already exists.` });
                }
            }

            const slotsJsonStr = body.slots_json
                ? JSON.stringify(normalizeAttireSlots(body.slots_json, outfitDescription))
                : JSON.stringify(parseDescriptionIntoSlots(outfitDescription));
            const [ins] = await db.query(
                `
                INSERT INTO wardrobe_outfits (entity_id, outfit_name, category, outfit_description, trigger_keys, slots_json, is_active)
                VALUES (?, ?, ?, ?, ?, ?, 1)
                `,
                [entityId, outfitName, category, outfitDescription, triggerKeys, slotsJsonStr],
            );

            const [rows] = await db.query(
                `
                SELECT w.*, e.display_name AS character_name
                FROM wardrobe_outfits w
                LEFT JOIN entities e ON e.entity_id = w.entity_id
                WHERE w.outfit_id = ?
                `,
                [ins.insertId],
            );
            res.status(201).json({ ok: true, outfit: rows[0] });
        } catch (err) {
            if (err?.code === 'ER_DUP_ENTRY') {
                return res.status(409).json({ ok: false, error: `Outfit "${outfitName}" already exists for that character.` });
            }
            console.error('[nexcore] POST /wardrobe error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.patch('/wardrobe/:outfitId', async (req, res) => {
        const outfitId = Number(req.params.outfitId);
        if (!Number.isInteger(outfitId) || outfitId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid outfitId' });
        }

        const body = req.body || {};
        const updates = [];
        const params = [];

        if (body.entity_id !== undefined) {
            const eid = (body.entity_id === null || body.entity_id === '') ? null : Number(body.entity_id);
            if (eid !== null && (!Number.isInteger(eid) || eid <= 0)) {
                return res.status(400).json({ ok: false, error: 'Invalid entity_id' });
            }
            updates.push('entity_id = ?');
            params.push(eid);
        }
        if (body.outfit_name !== undefined) {
            const name = String(body.outfit_name || '').trim().slice(0, 160);
            if (!name) return res.status(400).json({ ok: false, error: 'outfit_name cannot be empty' });
            updates.push('outfit_name = ?');
            params.push(name);
        }
        if (body.category !== undefined) {
            updates.push('category = ?');
            params.push(String(body.category || 'general').trim().slice(0, 64) || 'general');
        }
        if (body.outfit_description !== undefined) {
            const desc = String(body.outfit_description || '').trim();
            if (!desc) return res.status(400).json({ ok: false, error: 'outfit_description cannot be empty' });
            updates.push('outfit_description = ?');
            params.push(desc);
        }
        if (body.trigger_keys !== undefined) {
            updates.push('trigger_keys = ?');
            params.push(String(body.trigger_keys || '').trim().slice(0, 512) || null);
        }
        if (body.is_active !== undefined) {
            updates.push('is_active = ?');
            params.push(body.is_active ? 1 : 0);
        }

        if (updates.length === 0) {
            return res.status(400).json({ ok: false, error: 'No fields provided to update' });
        }

        params.push(outfitId);
        const db = getPool();
        try {
            const [result] = await db.query(
                `UPDATE wardrobe_outfits SET ${updates.join(', ')} WHERE outfit_id = ?`,
                params,
            );
            if (result.affectedRows === 0) {
                return res.status(404).json({ ok: false, error: 'Outfit not found' });
            }
            const [rows] = await db.query(
                `
                SELECT w.*, e.display_name AS character_name
                FROM wardrobe_outfits w
                LEFT JOIN entities e ON e.entity_id = w.entity_id
                WHERE w.outfit_id = ?
                `,
                [outfitId],
            );
            res.json({ ok: true, outfit: rows[0] });
        } catch (err) {
            if (err?.code === 'ER_DUP_ENTRY') {
                return res.status(409).json({ ok: false, error: 'Duplicate outfit name for that character.' });
            }
            console.error('[nexcore] PATCH /wardrobe/:outfitId error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.delete('/wardrobe/:outfitId', async (req, res) => {
        const outfitId = Number(req.params.outfitId);
        if (!Number.isInteger(outfitId) || outfitId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid outfitId' });
        }

        const db = getPool();
        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();
            const [del] = await conn.query('DELETE FROM wardrobe_outfits WHERE outfit_id = ?', [outfitId]);
            if (del.affectedRows === 0) {
                await conn.rollback();
                return res.status(404).json({ ok: false, error: 'Outfit not found' });
            }
            await conn.query(
                `DELETE FROM entity_relationships WHERE predicate = 'currently_wearing' AND notes LIKE ?`,
                [`%"outfit_id":${outfitId}%`],
            );
            await conn.commit();
            res.json({ ok: true, deleted_outfit_id: outfitId });
        } catch (err) {
            await conn.rollback();
            console.error('[nexcore] DELETE /wardrobe/:outfitId error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });

    async function callVertexGeminiJson(req, promptText) {
        const vertexCreds = await resolveVertexServiceAccount(req);
        if (!vertexCreds) {
            throw new Error('Vertex AI service account not configured');
        }
        const { accessToken, projectId } = vertexCreds;
        const payload = {
            contents: [{ role: 'user', parts: [{ text: promptText }] }],
            generationConfig: {
                temperature: 0.7,
                responseMimeType: 'application/json',
            },
        };
        const regions = ['australia-southeast1', 'asia-northeast1', 'us-central1', 'global'];
        let lastErr = 'Vertex AI call failed';
        for (let i = 0; i < regions.length; i++) {
            const loc = regions[i];
            const host = loc === 'global' ? 'https://aiplatform.googleapis.com' : `https://${loc}-aiplatform.googleapis.com`;
            const endpoint = `${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(loc)}/publishers/google/models/gemini-2.5-flash:generateContent`;
            const resp = await fetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
                body: JSON.stringify(payload),
            });
            if (resp.status === 429 && i < regions.length - 1) {
                await sleepMs(1500);
                continue;
            }
            const txt = await resp.text();
            if (!resp.ok) {
                lastErr = `HTTP ${resp.status}: ${txt.slice(0, 200)}`;
                continue;
            }
            const parsed = JSON.parse(txt);
            const rawOut = (parsed?.candidates?.[0]?.content?.parts || []).map(p => p?.text || '').join('').trim();
            if (!rawOut) {
                lastErr = parsed?.promptFeedback?.blockReason ? `BLOCKED:${parsed.promptFeedback.blockReason}` : 'Empty model output';
                continue;
            }
            const cleaned = rawOut.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
            return JSON.parse(cleaned);
        }
        throw new Error(lastErr);
    }

    async function generateStarterWardrobesForMissing(db, { req = null, realmId = null, characterKey = null, force = false } = {}) {
        await ensureLoreSettingsTable(db);
        const conds = [`e.entity_type = 'character'`];
        const params = [];

        if (characterKey) {
            const ck = String(characterKey).trim();
            if (/^\d+$/.test(ck)) {
                conds.push('(e.entity_id = ? OR e.character_key = ? OR e.slug = ?)');
                params.push(Number(ck), ck, ck);
            } else {
                conds.push('(e.character_key = ? OR e.slug = ? OR LOWER(e.display_name) = LOWER(?))');
                params.push(ck, ck, ck);
            }
        } else {
            if (realmId && Number.isFinite(Number(realmId))) {
                const rid = Number(realmId);
                conds.push('(e.home_realm_id = ? OR EXISTS (SELECT 1 FROM entity_realms er WHERE er.entity_id = e.entity_id AND er.realm_id = ?))');
                params.push(rid, rid);
            }
            // Skip Director_Booth OOC entities and non-human/animal entities in bulk runs
            conds.push(`LOWER(COALESCE(r.realm_slug, '')) <> 'director_booth'`);
            conds.push(`LOWER(COALESCE(r.realm_name, '')) <> 'director_booth'`);
            conds.push(`LOWER(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(e.metadata_json, '$.category')), '')) <> 'animal'`);
            conds.push(`LOWER(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(e.metadata_json, '$.species')), '')) NOT IN ('animal', 'dog', 'horse', 'canine', 'equine')`);
            if (!force) {
                conds.push(`(SELECT COUNT(*) FROM wardrobe_outfits w WHERE w.entity_id = e.entity_id AND w.is_active = 1 AND w.category <> 'protocol') < 3`);
            }
        }

        const [targets] = await db.query(
            `SELECT e.entity_id, e.character_key, e.slug, e.display_name, e.home_realm_id,
                    COALESCE(r.realm_name, 'Default World') AS realm_name,
                    SUBSTR(COALESCE(e.summary, ''), 1, 400) AS bio
             FROM entities e
             LEFT JOIN realms r ON r.realm_id = e.home_realm_id
             WHERE ${conds.join(' AND ')}
             ORDER BY e.entity_id ASC
             LIMIT 25`,
            params,
        );

        if (targets.length === 0) {
            return {
                checked: 0,
                toppedUp: 0,
                seededCharacters: 0,
                generatedCount: 0,
                outfitsCreated: 0,
                skippedAlreadyComplete: 0,
                results: [],
            };
        }

        let checked = 0;
        let toppedUp = 0;
        let generatedCount = 0;
        let skippedAlreadyComplete = 0;
        const results = [];
        const workItems = [];

        const STANDARD_SLOTS = ['day', 'evening', 'intimate'];
        for (const c of targets) {
            checked++;
            const [existingOutfits] = await db.query(
                `SELECT outfit_id, outfit_name, category, outfit_description, is_default
                 FROM wardrobe_outfits
                 WHERE entity_id = ? AND is_active = 1 AND category <> 'protocol'
                 ORDER BY outfit_id ASC`,
                [c.entity_id],
            );

            if (!force && existingOutfits.length >= 3) {
                skippedAlreadyComplete++;
                results.push({
                    entity_id: c.entity_id,
                    character_key: c.character_key || c.slug,
                    display_name: c.display_name,
                    status: 'already_complete',
                    existing_count: existingOutfits.length,
                    outfits_created: 0,
                });
                continue;
            }

            const deficit = force && existingOutfits.length >= 3 ? 3 : Math.max(0, 3 - existingOutfits.length);
            const coveredCats = new Set(existingOutfits.map(o => String(o.category || '').toLowerCase()));
            // Treat 'general' / 'everyday' / 'duty' as covering 'day' if 'day' isn't explicitly set
            if (coveredCats.has('general') || coveredCats.has('everyday') || coveredCats.has('duty')) {
                coveredCats.add('day');
            }
            const missingSlots = STANDARD_SLOTS.filter(s => !coveredCats.has(s));
            while (missingSlots.length < deficit) {
                missingSlots.push(['lounge', 'casual', 'formal'][missingSlots.length % 3]);
            }

            workItems.push({
                char: c,
                existingOutfits,
                deficit,
                missingSlots: missingSlots.slice(0, deficit),
            });
        }

        const BATCH_SIZE = 4;
        for (let i = 0; i < workItems.length; i += BATCH_SIZE) {
            const batch = workItems.slice(i, i + BATCH_SIZE);
            const charListText = batch.map(item => ({
                character_key: item.char.character_key || item.char.slug,
                name: item.char.display_name,
                realm: item.char.realm_name,
                bio: item.char.bio || 'Estate character',
                deficit: item.deficit,
                missing_slots: item.missingSlots,
                existing_outfits: item.existingOutfits.map(o => ({
                    outfit_name: o.outfit_name,
                    category: o.category,
                    summary: String(o.outfit_description || '').slice(0, 180),
                })),
            }));

            const prompt = [
                'Top up each character\'s wardrobe to at least 3 distinct, lore-accurate outfits.',
                'For EACH character, create EXACTLY `deficit` NEW, distinct outfit(s) covering their `missing_slots` that complement—and do NOT duplicate—their `existing_outfits`.',
                'Style Rules: Tailor each outfit to the character\'s estate role, personality, and realm aesthetic.',
                'For female characters, strictly forbid utilitarian, combat, hiking, or bulky work boots—use sophisticated heels, statement boots, flats, or stylish equestrian/designer footwear only.',
                'Return ONLY a valid JSON array where each element has:',
                '{ "character_key": string, "outfits": [ { "outfit_name": string, "category": string (one of missing_slots), "description": string (2-3 vivid sentences covering garments, fabrics, footwear, accessories) } ] }',
                `Characters:\n${JSON.stringify(charListText, null, 2)}`,
            ].join('\n\n');

            let generatedBatch = [];
            try {
                const parsed = await callVertexGeminiJson(req, prompt);
                generatedBatch = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.characters) ? parsed.characters : []);
            } catch (err) {
                console.warn('[nexcore] Starter wardrobe batch generation failed:', err.message);
                continue;
            }

            for (const item of batch) {
                const c = item.char;
                const cKey = c.character_key || c.slug;
                const match = generatedBatch.find(g =>
                    String(g?.character_key || '').toLowerCase() === String(cKey).toLowerCase()
                    || String(g?.name || '').toLowerCase() === String(c.display_name).toLowerCase(),
                );
                const outfits = Array.isArray(match?.outfits) ? match.outfits.slice(0, item.deficit) : [];
                if (outfits.length === 0) continue;

                const existingNamesLower = new Set(item.existingOutfits.map(o => String(o.outfit_name || '').toLowerCase()));
                let firstNewOutfitId = null;
                let firstNewOutfitName = '';
                let createdForChar = 0;

                for (let idx = 0; idx < outfits.length; idx++) {
                    const o = outfits[idx];
                    let oName = String(o?.outfit_name || `Outfit ${item.existingOutfits.length + idx + 1}`).trim().slice(0, 160);
                    if (existingNamesLower.has(oName.toLowerCase())) {
                        oName = `${oName} (${item.missingSlots[idx] || idx + 1})`.slice(0, 160);
                    }
                    existingNamesLower.add(oName.toLowerCase());
                    const oCat = String(o?.category || item.missingSlots[idx] || 'day').trim().slice(0, 64);
                    const oDesc = String(o?.description || '').trim();
                    const isDef = (item.existingOutfits.length === 0 && idx === 0) ? 1 : 0;
                    if (!oDesc) continue;

                    const [ins] = await db.query(
                        `INSERT INTO wardrobe_outfits
                         (entity_id, character_key, realm_id, outfit_name, category, outfit_description, is_active, is_default)
                         VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
                        [c.entity_id, cKey, c.home_realm_id || null, oName, oCat, oDesc, isDef],
                    );
                    if (idx === 0) {
                        firstNewOutfitId = ins.insertId;
                        firstNewOutfitName = oName;
                    }
                    createdForChar++;
                    generatedCount++;
                }

                // Only auto-equip if character does not already have an active equipped outfit
                if (firstNewOutfitId) {
                    const [existingWear] = await db.query(
                        `SELECT 1 FROM entity_relationships WHERE subject_entity_id = ? AND predicate = 'currently_wearing' LIMIT 1`,
                        [c.entity_id],
                    );
                    if (existingWear.length === 0) {
                        await db.query(
                            `INSERT INTO entity_relationships (subject_entity_id, predicate, object_entity_id, notes)
                             VALUES (?, 'currently_wearing', ?, ?)`,
                            [c.entity_id, c.entity_id, JSON.stringify({ outfit_id: firstNewOutfitId, outfit_name: firstNewOutfitName })],
                        );
                    }
                }

                if (createdForChar > 0) {
                    toppedUp++;
                    results.push({
                        entity_id: c.entity_id,
                        character_key: cKey,
                        display_name: c.display_name,
                        status: 'topped_up',
                        previous_count: item.existingOutfits.length,
                        outfits_created: createdForChar,
                        total_count: item.existingOutfits.length + createdForChar,
                    });
                }
            }
        }

        if (toppedUp > 0) {
            console.log(`[nexcore] Wardrobe top-up: ${generatedCount} new outfits across ${toppedUp} character(s) (${skippedAlreadyComplete} already >= 3)`);
        }
        return {
            checked,
            toppedUp,
            seededCharacters: toppedUp,
            generatedCount,
            outfitsCreated: generatedCount,
            skippedAlreadyComplete,
            results,
        };
    }

    router.post('/wardrobe/backfill-slots', async (_req, res) => {
        try {
            const db = getPool();
            await ensureLoreSettingsTable(db);
            const [rows] = await db.query(
                `SELECT outfit_id, outfit_description FROM wardrobe_outfits WHERE slots_json IS NULL OR slots_json = ''`,
            );
            let updated = 0;
            for (const row of rows) {
                const slots = parseLegacyOutfitTextToSlots(row.outfit_description);
                await db.query(`UPDATE wardrobe_outfits SET slots_json = ? WHERE outfit_id = ?`, [JSON.stringify(slots), row.outfit_id]);
                updated++;
            }
            const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total FROM wardrobe_outfits`);
            res.json({ ok: true, updated, total: Number(total || 0) });
        } catch (err) {
            console.error('[nexcore] POST /wardrobe/backfill-slots error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/wardrobe/seed-starters', async (req, res) => {
        try {
            const db = getPool();
            const realmId = req.body?.realmId ? Number(req.body.realmId) : null;
            const characterKey = req.body?.characterKey ? String(req.body.characterKey).trim() : null;
            const force = Boolean(req.body?.force);
            const summary = await generateStarterWardrobesForMissing(db, { req, realmId, characterKey, force });
            res.json({ ok: true, ...summary });
        } catch (err) {
            console.error('[nexcore] POST /wardrobe/seed-starters error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });


    const BOUTIQUE_ALLOWED_SLOTS = new Set(['outerwear', 'dress', 'top', 'bottom', 'footwear', 'accessory', 'accessories', 'intimate', 'intimates', 'other']);
    const BOUTIQUE_OUTERWEAR_TYPES = ['Jackets', 'Coats', 'Blazers', 'Sweaters', 'Cardigans', 'Shrug', 'Waistcoat', 'Nehru Jackets', 'Rain Jacket', 'Sweatshirts'];
    const BOUTIQUE_BRAND_EXPR = "SUBSTRING_INDEX(TRIM(product_display_name), ' ', 1)";

    function parseBoutiqueSlots(raw) {
        const out = new Set();
        for (const token of String(raw || '').trim().toLowerCase().split(',').map(s => s.trim()).filter(Boolean)) {
            if (!BOUTIQUE_ALLOWED_SLOTS.has(token)) continue;
            if (token === 'intimate' || token === 'intimates') {
                out.add('intimates');
                out.add('intimate');
            } else if (token === 'accessory' || token === 'accessories') {
                out.add('accessories');
                out.add('accessory');
            } else {
                out.add(token);
            }
        }
        return [...out];
    }

    router.get('/boutique/brands', async (req, res) => {
        try {
            const slots = parseBoutiqueSlots(req.query.slot || req.query.category);
            const colour = String(req.query.colour || '').trim();
            const articleType = String(req.query.articleType || req.query.sub_category || '').trim();

            const conds = ["product_display_name IS NOT NULL", "TRIM(product_display_name) <> ''"];
            const params = [];
            if (slots.length > 0) {
                conds.push(`slot_group IN (${slots.map(() => '?').join(',')})`);
                params.push(...slots);
            }
            if (articleType) {
                conds.push('(article_type = ? OR sub_category = ?)');
                params.push(articleType, articleType);
            }
            if (colour) {
                conds.push('base_colour = ?');
                params.push(colour);
            }

            const db = getPool();
            const [brands] = await db.query(
                `SELECT ${BOUTIQUE_BRAND_EXPR} AS brand, COUNT(*) AS count
                 FROM boutique_catalog
                 WHERE ${conds.join(' AND ')}
                 GROUP BY brand
                 HAVING brand <> '' AND count >= 1
                 ORDER BY count DESC, brand ASC
                 LIMIT 200`,
                params,
            );
            res.json({ ok: true, brands });
        } catch (err) {
            console.error('[nexcore] GET /boutique/brands error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    const handleBoutiqueItemsQuery = async (req, res) => {
        try {
            const slots = parseBoutiqueSlots(req.query.slot || req.query.category);
            const articleType = String(req.query.articleType || '').trim();
            const subCategory = String(req.query.sub_category || '').trim();
            const brand = String(req.query.brand || '').trim();
            const colour = String(req.query.colour || '').trim();
            const q = String(req.query.q || '').trim();
            const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 250));
            const requestedOffset = Math.max(0, Number(req.query.offset) || 0);
            const shuffle = String(req.query.shuffle || '0') === '1' || String(req.query.shuffle || '').toLowerCase() === 'true';

            const slotConditions = [];
            const slotParams = [];
            if (slots.length === 1 && slots[0] === 'outerwear') {
                slotConditions.push(`(slot_group = 'outerwear' OR article_type IN (${BOUTIQUE_OUTERWEAR_TYPES.map(() => '?').join(',')}))`);
                slotParams.push(...BOUTIQUE_OUTERWEAR_TYPES);
            } else if (slots.length > 0) {
                slotConditions.push(`slot_group IN (${slots.map(() => '?').join(',')})`);
                slotParams.push(...slots);
            }

            const itemConditions = [...slotConditions];
            const itemParams = [...slotParams];

            if (articleType) {
                itemConditions.push('article_type = ?');
                itemParams.push(articleType);
            }
            if (subCategory) {
                itemConditions.push('(sub_category = ? OR article_type = ?)');
                itemParams.push(subCategory, subCategory);
            }
            if (brand) {
                itemConditions.push(`${BOUTIQUE_BRAND_EXPR} = ?`);
                itemParams.push(brand);
            }
            if (colour) {
                itemConditions.push('base_colour = ?');
                itemParams.push(colour);
            }
            if (q) {
                const tokens = q.replace(/[+\-><()~*@"%]/g, ' ').trim().split(/\s+/).filter(Boolean);
                const hasLong = tokens.some(t => t.length >= 3);
                if (q.length >= 3 && hasLong) {
                    const boolQ = tokens.map(t => (t.length >= 3 ? `+${t}*` : t)).join(' ');
                    itemConditions.push('(MATCH(product_display_name) AGAINST(? IN BOOLEAN MODE) OR article_type LIKE ? OR sub_category LIKE ? OR usage_type LIKE ?)');
                    itemParams.push(boolQ, `%${q}%`, `%${q}%`, `%${q}%`);
                } else {
                    itemConditions.push('(product_display_name LIKE ? OR article_type LIKE ? OR sub_category LIKE ? OR usage_type LIKE ?)');
                    itemParams.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
                }
            }

            const slotWhere = slotConditions.length > 0 ? `WHERE ${slotConditions.join(' AND ')}` : '';
            const itemWhere = itemConditions.length > 0 ? `WHERE ${itemConditions.join(' AND ')}` : '';
            const db = getPool();

            const [[{ total_items: totalItems }]] = await db.query(
                'SELECT COUNT(*) AS total_items FROM boutique_catalog',
            );

            const [[{ total_matches: totalMatchesRaw }]] = await db.query(
                `SELECT COUNT(*) AS total_matches FROM boutique_catalog ${itemWhere}`,
                itemParams,
            );
            const totalMatches = Number(totalMatchesRaw || 0);

            let effectiveOffset = requestedOffset;
            if (shuffle && requestedOffset === 0 && totalMatches > limit) {
                effectiveOffset = Math.floor(Math.random() * Math.max(0, totalMatches - limit));
            } else if (effectiveOffset >= totalMatches && totalMatches > 0) {
                effectiveOffset = Math.max(0, totalMatches - limit);
            }

            const [items] = await db.query(
                `
                SELECT DISTINCT item_id, slot_group, article_type, base_colour, season, usage_type, product_display_name
                FROM boutique_catalog
                ${itemWhere}
                ORDER BY item_id DESC
                LIMIT ? OFFSET ?
                `,
                [...itemParams, limit, effectiveOffset],
            );

            const includeFacets = String(req.query.facets || '1') !== '0';
            let articleTypes = [];
            let colours = [];
            let brands = [];
            if (includeFacets) {
                const brandWhere = slotWhere
                    ? `${slotWhere} AND product_display_name IS NOT NULL AND TRIM(product_display_name) <> ''`
                    : "WHERE product_display_name IS NOT NULL AND TRIM(product_display_name) <> ''";
                const [[atRows], [colRows], [brRows]] = await Promise.all([
                    db.query(
                        `SELECT DISTINCT article_type, COUNT(*) AS count
                         FROM boutique_catalog
                         ${slotWhere}
                         GROUP BY article_type
                         ORDER BY count DESC, article_type ASC`,
                        slotParams,
                    ),
                    db.query(
                        `SELECT DISTINCT base_colour, COUNT(*) AS count
                         FROM boutique_catalog
                         ${slotWhere ? `${slotWhere} AND base_colour IS NOT NULL` : 'WHERE base_colour IS NOT NULL'}
                         GROUP BY base_colour
                         ORDER BY count DESC, base_colour ASC`,
                        slotParams,
                    ),
                    db.query(
                        `SELECT ${BOUTIQUE_BRAND_EXPR} AS brand, COUNT(*) AS count
                         FROM boutique_catalog
                         ${brandWhere}
                         GROUP BY brand
                         HAVING brand <> ''
                         ORDER BY count DESC, brand ASC
                         LIMIT 200`,
                        slotParams,
                    ),
                ]);
                articleTypes = atRows;
                colours = colRows;
                brands = brRows;
            }

            res.json({
                ok: true,
                catalog_total: Number(totalItems || 0),
                total_items: Number(totalItems || 0),
                total: totalMatches,
                total_matches: totalMatches,
                offset: effectiveOffset,
                limit,
                count: items.length,
                items,
                articleTypes,
                colours,
                brands,
            });
        } catch (err) {
            console.error('[nexcore] GET /boutique/items error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    };

    router.get('/boutique/search', handleBoutiqueItemsQuery);
    router.get('/boutique/items', handleBoutiqueItemsQuery);

    const BOUTIQUE_SLOT_META = {
        outerwear: { master: 'Apparel', sub: 'Outerwear', defType: 'Jacket' },
        dress: { master: 'Apparel', sub: 'Dress', defType: 'Dress' },
        top: { master: 'Apparel', sub: 'Topwear', defType: 'Top' },
        bottom: { master: 'Apparel', sub: 'Bottomwear', defType: 'Trousers' },
        footwear: { master: 'Footwear', sub: 'Shoes', defType: 'Boots' },
        accessories: { master: 'Accessories', sub: 'Accessories', defType: 'Accessory' },
        intimates: { master: 'Apparel', sub: 'Innerwear', defType: 'Intimates' },
    };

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

    const normalizeBoutiqueInputRow = (raw = {}) => {
        const itemName = String(raw.item_name || raw.name || raw.title || raw.productName || raw.product_display_name || '').trim();
        if (!itemName) return null;
        const brand = String(raw.brand || raw.family || raw.designer || raw.vendor || '').trim();
        const color = String(raw.color || raw.base_colour || raw.colour || '').trim().slice(0, 32) || null;
        const styleTag = String(raw.style_tag || raw.genericLabel || raw.article_type || raw.category || raw.type || '').trim().slice(0, 64);
        const descRaw = raw.description || raw.collectionShortDescription || (raw.price ? `${itemName} (${raw.price})` : '');
        const desc = String(descRaw || '').trim();
        const rawSlot = String(raw.slot || raw.slot_group || '').trim().toLowerCase();
        const slotMap = {
            outerwear: 'outerwear', coat: 'outerwear', jacket: 'outerwear', cloak: 'outerwear',
            dress: 'dress', full_set: 'dress', gown: 'dress',
            top: 'top', topwear: 'top', shirt: 'top', blouse: 'top',
            bottom: 'bottom', bottomwear: 'bottom', pants: 'bottom', trousers: 'bottom', skirt: 'bottom',
            footwear: 'footwear', shoes: 'footwear', boots: 'footwear',
            accessories: 'accessories', accessory: 'accessories',
            intimates: 'intimates', intimate: 'intimates', lingerie: 'intimates', innerwear: 'intimates',
        };
        const slot = slotMap[rawSlot] || inferBoutiqueSlot(itemName, styleTag, desc, raw.url || '');
        const meta = BOUTIQUE_SLOT_META[slot];
        let displayName = itemName;
        if (brand && !displayName.toLowerCase().startsWith(brand.toLowerCase())) {
            displayName = `${brand} ${displayName}`;
        }
        if (desc) {
            displayName = `${displayName} — ${desc}`;
        }
        displayName = displayName.slice(0, 255);
        return [
            slot,
            meta.master,
            meta.sub,
            styleTag || meta.defType,
            color,
            null,
            styleTag ? styleTag.slice(0, 32) : null,
            displayName,
        ];
    };

    router.post('/boutique/items', async (req, res) => {
        try {
            const db = getPool();
            const row = normalizeBoutiqueInputRow(req.body || {});
            if (!row) {
                return res.status(400).json({ ok: false, error: 'item_name is required.' });
            }
            const [ins] = await db.query(
                `INSERT IGNORE INTO boutique_catalog
                 (slot_group, master_category, sub_category, article_type, base_colour, season, usage_type, product_display_name)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                row,
            );
            const [[{ total_items: totalItems }]] = await db.query('SELECT COUNT(*) AS total_items FROM boutique_catalog');
            res.json({
                ok: true,
                inserted: Number(ins.affectedRows || 0),
                skipped: Number(ins.affectedRows || 0) ? 0 : 1,
                item_id: ins.insertId || null,
                catalog_total: Number(totalItems || 0),
            });
        } catch (err) {
            console.error('[nexcore] POST /boutique/items error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/boutique/items/import', async (req, res) => {
        try {
            const db = getPool();
            const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
            if (rawItems.length === 0) {
                return res.status(400).json({ ok: false, error: 'items array is required.' });
            }
            const rows = rawItems.map(normalizeBoutiqueInputRow).filter(Boolean);
            if (rows.length === 0) {
                return res.status(400).json({ ok: false, error: 'No valid boutique items found in payload.' });
            }
            let inserted = 0;
            const CHUNK = 200;
            for (let i = 0; i < rows.length; i += CHUNK) {
                const slice = rows.slice(i, i + CHUNK);
                const placeholders = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
                const flat = slice.flat();
                const [ins] = await db.query(
                    `INSERT IGNORE INTO boutique_catalog
                     (slot_group, master_category, sub_category, article_type, base_colour, season, usage_type, product_display_name)
                     VALUES ${placeholders}`,
                    flat,
                );
                inserted += Number(ins.affectedRows || 0);
            }
            const [[{ total_items: totalItems }]] = await db.query('SELECT COUNT(*) AS total_items FROM boutique_catalog');
            res.json({
                ok: true,
                received: rows.length,
                inserted,
                skipped: Math.max(0, rows.length - inserted),
                catalog_total: Number(totalItems || 0),
            });
        } catch (err) {
            console.error('[nexcore] POST /boutique/items/import error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/active-realm', async (req, res) => {
        try {
            const db = getPool();
            await ensureLoreSettingsTable(db);
            const port = resolveActivePort(req);
            const settingKey = `nexcore_active_realm_${port}`;
            const activeRealm = String(req.body?.activeRealm || 'auto').trim() || 'auto';
            await db.query(
                `INSERT INTO lore_settings (setting_key, setting_value) VALUES (?, ?)
                 ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
                [settingKey, activeRealm],
            );
            res.json({ ok: true, activeRealm, port });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/realms', async (req, res) => {
        try {
            const db = getPool();
            await ensureDefaultRealm(db);
            const includeSystem = String(req.query.include_system || '') === '1';
            const [realms] = await db.query(`
                SELECT
                    r.realm_id,
                    r.realm_slug,
                    r.realm_name,
                    r.description,
                    COALESCE(r.is_system, 0) AS is_system,
                    COUNT(DISTINCT CASE WHEN e.entity_type = 'character' THEN e.entity_id END) AS character_count
                FROM realms r
                LEFT JOIN entities e ON e.home_realm_id = r.realm_id AND e.entity_type = 'character'
                WHERE r.is_active = 1 ${includeSystem ? '' : 'AND COALESCE(r.is_system, 0) = 0'}
                GROUP BY r.realm_id
                ORDER BY r.realm_id ASC
            `);
            const [totalRows] = await db.query(`SELECT COUNT(*) AS total, SUM(CASE WHEN home_realm_id IS NULL THEN 1 ELSE 0 END) AS unassigned FROM entities WHERE entity_type = 'character'`);
            const port = resolveActivePort(req);
            let activeRealm = port === 8012 ? 'Director_Booth' : 'auto';
            try {
                const [[scopedRow]] = await db.query(`SELECT setting_value FROM lore_settings WHERE setting_key = ? LIMIT 1`, [`nexcore_active_realm_${port}`]);
                if (scopedRow?.setting_value) {
                    activeRealm = String(scopedRow.setting_value).trim() || activeRealm;
                } else if (port !== 8012) {
                    const [[legacyRow]] = await db.query(`SELECT setting_value FROM lore_settings WHERE setting_key = 'nexcore_active_realm' LIMIT 1`);
                    if (legacyRow?.setting_value) activeRealm = String(legacyRow.setting_value).trim() || activeRealm;
                }
            } catch { /* ignore */ }
            res.json({
                ok: true,
                total_characters: Number(totalRows[0]?.total || 0),
                unassigned_characters: Number(totalRows[0]?.unassigned || 0),
                activeRealm,
                realms,
            });
        } catch (err) {
            console.error('[nexcore] GET /realms error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/entity-realm', async (req, res) => {
        const entityId = Number(req.body?.entity_id);
        const realmSlug = String(req.body?.realm_slug || '').trim().toLowerCase();
        const isPrimary = req.body?.is_primary_realm === undefined ? 1 : (req.body.is_primary_realm ? 1 : 0);
        const realmRole = req.body?.realm_role !== undefined ? (String(req.body.realm_role).trim().slice(0, 128) || null) : null;

        if (!Number.isInteger(entityId) || entityId <= 0 || !realmSlug) {
            return res.status(400).json({ ok: false, error: 'entity_id and realm_slug are required' });
        }

        const db = getPool();
        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();
            const [rRows] = await conn.query(
                'SELECT realm_id, realm_slug, realm_name FROM realms WHERE realm_slug = ? LIMIT 1',
                [realmSlug],
            );
            if (rRows.length === 0) {
                await conn.rollback();
                return res.status(404).json({ ok: false, error: `Realm "${realmSlug}" not found` });
            }
            const realm = rRows[0];

            if (isPrimary) {
                await conn.query('UPDATE entity_realms SET is_primary_realm = 0 WHERE entity_id = ?', [entityId]);
                await conn.query('UPDATE entities SET home_realm_id = ? WHERE entity_id = ?', [realm.realm_id, entityId]);
            }

            await conn.query(
                `
                INSERT INTO entity_realms (entity_id, realm_id, is_primary_realm, realm_role)
                VALUES (?, ?, ?, ?)
                ON DUPLICATE KEY UPDATE
                    is_primary_realm = VALUES(is_primary_realm),
                    realm_role = COALESCE(VALUES(realm_role), realm_role)
                `,
                [entityId, realm.realm_id, isPrimary, realmRole],
            );

            await conn.commit();
            res.json({
                ok: true,
                entity_id: entityId,
                realm_id: realm.realm_id,
                realm_slug: realm.realm_slug,
                realm_name: realm.realm_name,
                is_primary_realm: Boolean(isPrimary),
            });
        } catch (err) {
            await conn.rollback();
            console.error('[nexcore] POST /entity-realm error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });


    async function syncSingleCharacter(conn, payload, req = null) {
        const displayName = String(payload?.name || '').trim().slice(0, 255);
        if (!displayName) return { skipped: true, reason: 'empty_name' };

        const rawTags = Array.isArray(payload?.tags)
            ? payload.tags
            : String(payload?.tags || '').split(',').map(t => t.trim()).filter(Boolean);
        const tagSet = new Set(rawTags.map(t => String(t).trim().toLowerCase()));
        if (tagSet.has('system') || tagSet.has('utility')) {
            return { skipped: true, reason: 'utility_tag' };
        }

        let explicitRealmId = null;
        if (Number.isInteger(Number(payload?.realm_id)) && Number(payload.realm_id) > 0) {
            explicitRealmId = Number(payload.realm_id);
        } else if (payload?.realm_slug && !['auto', 'all'].includes(String(payload.realm_slug).toLowerCase())) {
            const [[rRow]] = await conn.query(
                'SELECT realm_id FROM realms WHERE realm_slug = ? LIMIT 1',
                [String(payload.realm_slug).trim().toLowerCase()],
            );
            if (rRow) explicitRealmId = Number(rRow.realm_id);
        }
        const realmId = explicitRealmId || await ensureDefaultRealm(conn, payload?.realm_slug);
        const charSlug = slugify(displayName);

        // Try reading full unclipped metadata from PNG on disk if available
        let pngCard = null;
        const avatarFile = payload?.avatar ? String(payload.avatar).trim() : `${displayName}.png`;
        const cardAsset = findCharacterCardAsset({ display_name: displayName }, { avatar_file: avatarFile, avatar: avatarFile }, req);
        if (cardAsset?.pngPath) {
            pngCard = readCharacterCardFromPng(cardAsset.pngPath);
        }

        const fullDesc = String(payload?.description || pngCard?.description || '').trim() || null;
        const fullPers = String(payload?.personality || pngCard?.personality || '').trim() || null;
        const fullScen = String(payload?.scenario || pngCard?.scenario || '').trim() || null;
        const fullFirst = String(payload?.first_mes || pngCard?.first_mes || '').trim() || null;
        const tagsArr = rawTags.length > 0 ? rawTags : (Array.isArray(pngCard?.tags) ? pngCard.tags : []);
        const tagsStr = tagsArr.map(t => String(t).trim()).filter(Boolean).join(', ') || null;
        const summary = fullDesc || fullPers || null;
        const isAnimal = tagSet.has('animal') || tagSet.has('mount') || tagSet.has('horse') || tagSet.has('dog')
            || /\b(species:\s*(?:horse|dog|canine|equine|animal))\b/i.test(summary || '');
        const entityCategory = payload?.entity_category || (isAnimal ? 'animal' : 'human');

        const [existingRows] = await conn.query(
            `SELECT entity_id, display_name, entity_category FROM entities WHERE LOWER(display_name) = LOWER(?) OR slug = ? LIMIT 1`,
            [displayName, charSlug],
        );

        if (existingRows.length > 0) {
            const existing = existingRows[0];
            await conn.query(
                `UPDATE entities
                 SET summary = COALESCE(?, summary),
                     card_description = COALESCE(?, card_description),
                     card_personality = COALESCE(?, card_personality),
                     card_scenario = COALESCE(?, card_scenario),
                     card_first_mes = COALESCE(?, card_first_mes),
                     card_tags = COALESCE(?, card_tags),
                     avatar_file = COALESCE(?, avatar_file),
                     entity_category = COALESCE(NULLIF(entity_category, ''), ?)
                 WHERE entity_id = ?`,
                [summary, fullDesc, fullPers, fullScen, fullFirst, tagsStr, avatarFile || null, entityCategory, existing.entity_id],
            );
            if (explicitRealmId) {
                await conn.query(
                    `INSERT IGNORE INTO entity_realms (entity_id, realm_id, is_primary_realm) VALUES (?, ?, 0)`,
                    [existing.entity_id, explicitRealmId],
                );
            }
            return { created: false, updated: true, entity_id: existing.entity_id, display_name: existing.display_name };
        }

        const metadataJson = avatarFile ? JSON.stringify({ avatar: avatarFile }) : null;

        const [ins] = await conn.query(
            `INSERT INTO entities (slug, display_name, entity_type, home_realm_id, summary, card_description, card_personality, card_scenario, card_first_mes, card_tags, avatar_file, entity_category, metadata_json)
             VALUES (?, ?, 'character', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [charSlug, displayName, realmId, summary, fullDesc, fullPers, fullScen, fullFirst, tagsStr, avatarFile || null, entityCategory, metadataJson],
        );
        const newId = ins.insertId;

        await conn.query(
            `INSERT IGNORE INTO entity_realms (entity_id, realm_id, is_primary_realm) VALUES (?, ?, 1)`,
            [newId, realmId],
        );
        await conn.query(
            `INSERT INTO entity_relationships (subject_entity_id, predicate, object_entity_id, notes)
             VALUES (?, 'status', ?, 'Newly Arrived')`,
            [newId, newId],
        );

        return { created: true, entity_id: newId, display_name: displayName };
    }

    router.post('/entities/sync-character', async (req, res) => {
        const db = getPool();
        const conn = await db.getConnection();
        try {
            await ensureLoreSettingsTable(db);
            await conn.beginTransaction();
            const result = await syncSingleCharacter(conn, req.body || {}, req);
            await conn.commit();
            if (result?.created && result?.character_key) {
                setImmediate(() => {
                    generateStarterWardrobesForMissing(getPool(), { req, characterKey: result.character_key }).catch(() => {});
                });
            }
            res.json({ ok: true, ...result });
        } catch (err) {
            await conn.rollback();
            console.error('[nexcore] POST /entities/sync-character error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });


    router.post('/entities/sync-batch', async (req, res) => {
        const list = Array.isArray(req.body?.characters) ? req.body.characters : [];
        const defaultRealmId = req.body?.realm_id;
        const defaultRealmSlug = req.body?.realm_slug;

        const db = getPool();
        const conn = await db.getConnection();
        try {
            await ensureLoreSettingsTable(db);
            await conn.beginTransaction();
            let created = 0;
            let existing = 0;
            let skipped = 0;
            const createdNames = [];

            for (const ch of list) {
                const r = await syncSingleCharacter(conn, {
                    ...ch,
                    realm_id: ch?.realm_id ?? defaultRealmId,
                    realm_slug: ch?.realm_slug ?? defaultRealmSlug,
                }, req);
                if (r.skipped) skipped++;
                else if (r.created) {
                    created++;
                    createdNames.push(r.display_name);
                } else {
                    existing++;
                }
            }
            await conn.commit();
            if (created > 0) {
                setImmediate(() => {
                    generateStarterWardrobesForMissing(getPool(), { req, realmId: defaultRealmId || null }).catch(() => {});
                });
            }
            res.json({ ok: true, total: list.length, created, existing, skipped, created_names: createdNames });
        } catch (err) {
            await conn.rollback();
            console.error('[nexcore] POST /entities/sync-batch error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });

    function normalizeEntityStem(name, entityType = 'character') {
        let s = String(name || '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '');
        if (entityType === 'character') {
            s = s
                .replace(/\([^)]*\)/g, ' ')
                .replace(/^(?:madame|mistress|master|dr\.?|mr\.?|mrs\.?|ms\.?)\s+/i, '');
        }
        return s
            .replace(/[^\w\s]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
    }

    async function createHygieneBackupTables(conn) {
        const now = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
        const femBackup = `fragment_entity_map_backup_${ts}`;
        const entBackup = `entities_backup_${ts}`;
        await conn.query(`CREATE TABLE \`${femBackup}\` AS SELECT * FROM fragment_entity_map`);
        await conn.query(`CREATE TABLE \`${entBackup}\` AS SELECT * FROM entities`);
        return { fragmentEntityMapBackup: femBackup, entitiesBackup: entBackup };
    }

    const IGNORED_DUP_ENTITIES_KEY = 'nexcore_ignored_duplicate_entities';

    async function loadIgnoredDuplicateEntities(db) {
        await ensureLoreSettingsTable(db);
        const [rows] = await db.query('SELECT setting_value FROM lore_settings WHERE setting_key = ? LIMIT 1', [IGNORED_DUP_ENTITIES_KEY]);
        if (!rows[0]?.setting_value) return [];
        try {
            const parsed = JSON.parse(rows[0].setting_value);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }

    async function saveIgnoredDuplicateEntities(db, list) {
        await ensureLoreSettingsTable(db);
        await db.query(
            `INSERT INTO lore_settings (setting_key, setting_value) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
            [IGNORED_DUP_ENTITIES_KEY, JSON.stringify(list || [])],
        );
    }

    router.post('/entities/ignore-duplicate', async (req, res) => {
        try {
            const db = getPool();
            const stem = String(req.body?.stem || '').trim();
            if (!stem) return res.status(400).json({ ok: false, error: 'stem is required' });
            const list = await loadIgnoredDuplicateEntities(db);
            const next = list.filter(item => item && item.stem !== stem);
            next.push({
                stem,
                canonical_id: Number(req.body?.canonical_id || 0),
                canonical_name: String(req.body?.canonical_name || ''),
                ignored_ids: Array.isArray(req.body?.ignored_ids) ? req.body.ignored_ids.map(Number) : [],
                ignored_names: String(req.body?.ignored_names || ''),
                ignored_at: new Date().toISOString(),
            });
            await saveIgnoredDuplicateEntities(db, next);
            res.json({ ok: true, ignoredCount: next.length, ignoredGroups: next });
        } catch (err) {
            console.error('[nexcore] POST /entities/ignore-duplicate error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/entities/unignore-duplicate', async (req, res) => {
        try {
            const db = getPool();
            const stem = String(req.body?.stem || '').trim();
            const unignoreAll = req.body?.all === true;
            if (!unignoreAll && !stem) return res.status(400).json({ ok: false, error: 'stem or all: true is required' });
            const list = await loadIgnoredDuplicateEntities(db);
            const next = unignoreAll ? [] : list.filter(item => item && item.stem !== stem);
            await saveIgnoredDuplicateEntities(db, next);
            res.json({ ok: true, ignoredCount: next.length, ignoredGroups: next });
        } catch (err) {
            console.error('[nexcore] POST /entities/unignore-duplicate error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    const HYGIENE_HIDDEN_KEY = 'nexcore_hygiene_hidden';

    async function loadHygieneHidden(db) {
        await ensureLoreSettingsTable(db);
        const [rows] = await db.query('SELECT setting_value FROM lore_settings WHERE setting_key = ? LIMIT 1', [HYGIENE_HIDDEN_KEY]);
        const empty = { bleed_entities: [], bleed_links: [], smart_items: [] };
        if (!rows[0]?.setting_value) return empty;
        try {
            const p = JSON.parse(rows[0].setting_value);
            return {
                bleed_entities: Array.isArray(p?.bleed_entities) ? p.bleed_entities : [],
                bleed_links: Array.isArray(p?.bleed_links) ? p.bleed_links : [],
                smart_items: Array.isArray(p?.smart_items) ? p.smart_items : [],
            };
        } catch {
            return empty;
        }
    }

    async function saveHygieneHidden(db, data) {
        await ensureLoreSettingsTable(db);
        const norm = {
            bleed_entities: Array.isArray(data?.bleed_entities) ? data.bleed_entities : [],
            bleed_links: Array.isArray(data?.bleed_links) ? data.bleed_links : [],
            smart_items: Array.isArray(data?.smart_items) ? data.smart_items : [],
        };
        await db.query(
            `INSERT INTO lore_settings (setting_key, setting_value) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
            [HYGIENE_HIDDEN_KEY, JSON.stringify(norm)],
        );
        return norm;
    }

    router.get('/hygiene/hidden', async (_req, res) => {
        try {
            const hidden = await loadHygieneHidden(getPool());
            res.json({
                ok: true,
                hidden,
                counts: {
                    bleed_entities: hidden.bleed_entities.length,
                    bleed_links: hidden.bleed_links.length,
                    smart_items: hidden.smart_items.length,
                },
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/hygiene/hide', async (req, res) => {
        try {
            const db = getPool();
            const scope = String(req.body?.scope || '').trim();
            const item = req.body?.item || {};
            const hidden = await loadHygieneHidden(db);
            const now = new Date().toISOString();

            if (scope === 'bleed_entity') {
                const eid = Number(item.entity_id);
                if (!eid) return res.status(400).json({ ok: false, error: 'entity_id required' });
                hidden.bleed_entities = hidden.bleed_entities.filter(x => Number(x.entity_id) !== eid);
                hidden.bleed_entities.push({ entity_id: eid, entity_name: String(item.entity_name || `#${eid}`), hidden_at: now });
            } else if (scope === 'bleed_link') {
                const fid = Number(item.fragment_id);
                const eid = Number(item.entity_id);
                const role = String(item.relation_role || 'mentioned');
                if (!fid || !eid) return res.status(400).json({ ok: false, error: 'fragment_id and entity_id required' });
                const key = `${fid}:${eid}:${role}`;
                hidden.bleed_links = hidden.bleed_links.filter(x => x.key !== key);
                hidden.bleed_links.push({
                    key,
                    fragment_id: fid,
                    entity_id: eid,
                    relation_role: role,
                    frag_title: String(item.frag_title || ''),
                    entity_name: String(item.entity_name || `#${eid}`),
                    frag_realm_name: String(item.frag_realm_name || ''),
                    entity_home_realm_name: String(item.entity_home_realm_name || ''),
                    hidden_at: now,
                });
            } else if (scope === 'smart_item') {
                const key = String(item.key || '').trim();
                if (!key) return res.status(400).json({ ok: false, error: 'key required' });
                hidden.smart_items = hidden.smart_items.filter(x => x.key !== key);
                hidden.smart_items.push({ key, label: String(item.label || key), hidden_at: now });
            } else {
                return res.status(400).json({ ok: false, error: 'Invalid scope' });
            }

            const saved = await saveHygieneHidden(db, hidden);
            res.json({
                ok: true,
                hidden: saved,
                counts: {
                    bleed_entities: saved.bleed_entities.length,
                    bleed_links: saved.bleed_links.length,
                    smart_items: saved.smart_items.length,
                },
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/hygiene/unhide', async (req, res) => {
        try {
            const db = getPool();
            const scope = String(req.body?.scope || '').trim();
            const unhideAll = req.body?.all === true;
            const key = req.body?.key;
            const hidden = await loadHygieneHidden(db);

            if (scope === 'bleed_entity') {
                hidden.bleed_entities = unhideAll ? [] : hidden.bleed_entities.filter(x => Number(x.entity_id) !== Number(key));
            } else if (scope === 'bleed_link') {
                hidden.bleed_links = unhideAll ? [] : hidden.bleed_links.filter(x => String(x.key) !== String(key));
            } else if (scope === 'bleed_all') {
                hidden.bleed_entities = [];
                hidden.bleed_links = [];
            } else if (scope === 'smart_item') {
                hidden.smart_items = unhideAll ? [] : hidden.smart_items.filter(x => String(x.key) !== String(key));
            } else {
                return res.status(400).json({ ok: false, error: 'Invalid scope' });
            }

            const saved = await saveHygieneHidden(db, hidden);
            res.json({
                ok: true,
                hidden: saved,
                counts: {
                    bleed_entities: saved.bleed_entities.length,
                    bleed_links: saved.bleed_links.length,
                    smart_items: saved.smart_items.length,
                },
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/entities/merge-duplicates', async (req, res) => {
        const dryRun = req.body?.dryRun !== false;
        const selectedCanonicalIds = Array.isArray(req.body?.canonicalIds)
            ? new Set(req.body.canonicalIds.map(Number).filter(n => Number.isInteger(n) && n > 0))
            : null;
        const db = getPool();
        const conn = await db.getConnection();
        try {
            const [rows] = await conn.query(`
                SELECT
                    e.entity_id,
                    e.slug,
                    e.display_name,
                    e.entity_type,
                    e.home_realm_id,
                    e.summary,
                    e.metadata_json,
                    (SELECT COUNT(*) FROM wardrobe_outfits wo WHERE wo.entity_id = e.entity_id) AS outfit_count,
                    (SELECT COUNT(*) FROM fragment_entity_map fem WHERE fem.entity_id = e.entity_id) AS fragment_count
                FROM entities e
                ORDER BY e.entity_id ASC
            `);

            const groupsMap = new Map();
            for (const row of rows) {
                const stem = normalizeEntityStem(row.display_name, row.entity_type);
                if (!stem) continue;
                const key = `${row.entity_type}:${stem}`;
                if (!groupsMap.has(key)) groupsMap.set(key, []);
                groupsMap.get(key).push(row);
            }

            const ignoredGroups = await loadIgnoredDuplicateEntities(db);
            const ignoredStems = new Set(ignoredGroups.map(g => String(g?.stem || '')).filter(Boolean));
            const includeIgnored = req.body?.includeIgnored === true;

            const duplicateGroups = [];
            for (const [key, grpRows] of groupsMap.entries()) {
                if (grpRows.length < 2) continue;
                if (!includeIgnored && ignoredStems.has(key)) continue;
                const scored = grpRows.map(r => {
                    let meta = r.metadata_json;
                    if (typeof meta === 'string') {
                        try { meta = JSON.parse(meta); } catch { meta = {}; }
                    }
                    const hasAvatar = Boolean(meta?.avatar || meta?.avatar_file);
                    const hasSummary = String(r.summary || '').trim().length > 0;
                    const score = (Number(r.outfit_count) * 10)
                        + (Number(r.fragment_count) * 5)
                        + (hasSummary ? 3 : 0)
                        + (hasAvatar ? 2 : 0);
                    return { ...r, score };
                }).sort((a, b) => (b.score - a.score) || (Number(a.entity_id) - Number(b.entity_id)));

                const canonical = scored[0];
                const duplicates = scored.slice(1);
                if (selectedCanonicalIds && !selectedCanonicalIds.has(Number(canonical.entity_id))) {
                    continue;
                }
                duplicateGroups.push({
                    stem: key,
                    canonical: {
                        entity_id: Number(canonical.entity_id),
                        display_name: canonical.display_name,
                        entity_type: canonical.entity_type,
                        outfit_count: Number(canonical.outfit_count),
                        fragment_count: Number(canonical.fragment_count),
                    },
                    duplicates: duplicates.map(d => ({
                        entity_id: Number(d.entity_id),
                        display_name: d.display_name,
                        entity_type: d.entity_type,
                        outfit_count: Number(d.outfit_count),
                        fragment_count: Number(d.fragment_count),
                    })),
                    outfitsToMove: duplicates.reduce((s, d) => s + Number(d.outfit_count), 0),
                    fragmentLinksToMove: duplicates.reduce((s, d) => s + Number(d.fragment_count), 0),
                });
            }

            const totalDuplicateRows = duplicateGroups.reduce((s, g) => s + g.duplicates.length, 0);
            if (dryRun) {
                return res.json({
                    ok: true,
                    dryRun: true,
                    duplicateGroups,
                    totalDuplicateRows,
                    ignoredCount: ignoredGroups.length,
                    ignoredGroups,
                });
            }

            const backups = await createHygieneBackupTables(conn);
            await conn.beginTransaction();
            let mergedGroups = 0;
            let deletedEntities = 0;

            for (const g of duplicateGroups) {
                const canonId = g.canonical.entity_id;
                for (const dup of g.duplicates) {
                    const dupId = dup.entity_id;
                    await conn.query('UPDATE IGNORE wardrobe_outfits SET entity_id = ? WHERE entity_id = ?', [canonId, dupId]);
                    await conn.query('DELETE FROM wardrobe_outfits WHERE entity_id = ?', [dupId]);

                    await conn.query(
                        `INSERT IGNORE INTO entity_realms (entity_id, realm_id, is_primary_realm, realm_role)
                         SELECT ?, realm_id, is_primary_realm, realm_role FROM entity_realms WHERE entity_id = ?`,
                        [canonId, dupId],
                    );
                    await conn.query('DELETE FROM entity_realms WHERE entity_id = ?', [dupId]);

                    await conn.query(
                        `INSERT IGNORE INTO fragment_entity_map (fragment_id, entity_id, relation_role)
                         SELECT fragment_id, ?, relation_role FROM fragment_entity_map WHERE entity_id = ?`,
                        [canonId, dupId],
                    );
                    await conn.query('DELETE FROM fragment_entity_map WHERE entity_id = ?', [dupId]);

                    await conn.query('UPDATE IGNORE entity_relationships SET subject_entity_id = ? WHERE subject_entity_id = ?', [canonId, dupId]);
                    await conn.query('UPDATE IGNORE entity_relationships SET object_entity_id = ? WHERE object_entity_id = ?', [canonId, dupId]);
                    await conn.query('DELETE FROM entity_relationships WHERE subject_entity_id = ? OR object_entity_id = ?', [dupId, dupId]);

                    const [delRes] = await conn.query('DELETE FROM entities WHERE entity_id = ?', [dupId]);
                    deletedEntities += Number(delRes.affectedRows || 0);
                }
                mergedGroups++;
            }

            await conn.commit();
            console.log(`[nexcore] Merged ${mergedGroups} duplicate entity group(s), deleted ${deletedEntities} row(s). Backups: ${backups.entitiesBackup}, ${backups.fragmentEntityMapBackup}`);
            res.json({ ok: true, dryRun: false, backups, mergedGroups, deletedEntities });
        } catch (err) {
            try { await conn.rollback(); } catch { /* ignore */ }
            console.error('[nexcore] POST /entities/merge-duplicates error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });

    async function ensureFragmentEntityArchiveTable(db) {
        await db.query(`
            CREATE TABLE IF NOT EXISTS fragment_entity_map_archived (
                fragment_id BIGINT UNSIGNED NOT NULL,
                entity_id BIGINT UNSIGNED NOT NULL,
                relation_role VARCHAR(64) NOT NULL DEFAULT 'mentioned',
                frag_realm_id INT NULL,
                entity_home_realm_id INT NULL,
                archived_reason VARCHAR(64) NOT NULL DEFAULT 'unmentioned_cross_realm',
                archived_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (fragment_id, entity_id, relation_role),
                KEY idx_fema_entity (entity_id),
                KEY idx_fema_archived_at (archived_at)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
    }

    router.get('/fragments/audit-estates/archived', async (req, res) => {
        try {
            const db = getPool();
            await ensureFragmentEntityArchiveTable(db);
            const limit = Math.min(200, Math.max(10, Number(req.query?.limit) || 60));
            const entityId = req.query?.entity_id ? Number(req.query.entity_id) : null;
            const [[cntRow]] = await db.query('SELECT COUNT(*) AS cnt FROM fragment_entity_map_archived');
            const whereSql = entityId ? 'WHERE a.entity_id = ?' : '';
            const params = entityId ? [entityId, limit] : [limit];
            const [rows] = await db.query(`
                SELECT
                    a.fragment_id,
                    a.entity_id,
                    a.relation_role,
                    a.frag_realm_id,
                    a.entity_home_realm_id,
                    a.archived_reason,
                    a.archived_at,
                    lf.title AS frag_title,
                    SUBSTR(COALESCE(lf.content, ''), 1, 180) AS frag_snippet,
                    r.realm_name AS frag_realm_name,
                    e.display_name AS entity_name,
                    er_home.realm_name AS entity_home_realm_name
                FROM fragment_entity_map_archived a
                LEFT JOIN lore_fragments lf ON lf.fragment_id = a.fragment_id
                LEFT JOIN realms r ON r.realm_id = COALESCE(lf.realm_id, a.frag_realm_id)
                LEFT JOIN entities e ON e.entity_id = a.entity_id
                LEFT JOIN realms er_home ON er_home.realm_id = COALESCE(e.home_realm_id, a.entity_home_realm_id)
                ${whereSql}
                ORDER BY a.archived_at DESC, a.fragment_id ASC
                LIMIT ?
            `, params);
            res.json({ ok: true, archivedCount: Number(cntRow?.cnt || 0), rows });
        } catch (err) {
            console.error('[nexcore] GET /fragments/audit-estates/archived error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/fragments/audit-estates/restore', async (req, res) => {
        const db = getPool();
        const conn = await db.getConnection();
        try {
            await ensureFragmentEntityArchiveTable(db);
            const entityId = req.body?.entity_id ? Number(req.body.entity_id) : null;
            const fragmentId = req.body?.fragment_id ? Number(req.body.fragment_id) : null;
            const restoreAll = req.body?.all === true;
            if (!restoreAll && !entityId && !fragmentId) {
                return res.status(400).json({ ok: false, error: 'Specify all: true, entity_id, or fragment_id' });
            }
            const conds = [];
            const params = [];
            if (entityId) { conds.push('entity_id = ?'); params.push(entityId); }
            if (fragmentId) { conds.push('fragment_id = ?'); params.push(fragmentId); }
            const whereSql = conds.length ? `WHERE ${conds.join(' AND ')}` : '';

            await conn.beginTransaction();
            const [ins] = await conn.query(
                `INSERT IGNORE INTO fragment_entity_map (fragment_id, entity_id, relation_role)
                 SELECT fragment_id, entity_id, relation_role FROM fragment_entity_map_archived ${whereSql}`,
                params,
            );
            const [del] = await conn.query(`DELETE FROM fragment_entity_map_archived ${whereSql}`, params);
            await conn.commit();
            const [[rem]] = await db.query('SELECT COUNT(*) AS cnt FROM fragment_entity_map_archived');
            res.json({
                ok: true,
                restoredLinks: Number(ins.affectedRows || 0),
                removedFromArchive: Number(del.affectedRows || 0),
                remainingArchived: Number(rem?.cnt || 0),
            });
        } catch (err) {
            await conn.rollback();
            console.error('[nexcore] POST /fragments/audit-estates/restore error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });

    router.post('/fragments/audit-estates/purge-archived', async (req, res) => {
        const db = getPool();
        try {
            await ensureFragmentEntityArchiveTable(db);
            if (req.body?.confirm !== true) {
                return res.status(400).json({ ok: false, error: 'confirm: true required to permanently purge archived links' });
            }
            const entityId = req.body?.entity_id ? Number(req.body.entity_id) : null;
            const whereSql = entityId ? 'WHERE entity_id = ?' : '';
            const params = entityId ? [entityId] : [];
            const [del] = await db.query(`DELETE FROM fragment_entity_map_archived ${whereSql}`, params);
            const [[rem]] = await db.query('SELECT COUNT(*) AS cnt FROM fragment_entity_map_archived');
            res.json({ ok: true, purgedArchivedLinks: Number(del.affectedRows || 0), remainingArchived: Number(rem?.cnt || 0) });
        } catch (err) {
            console.error('[nexcore] POST /fragments/audit-estates/purge-archived error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/fragments/audit-estates', async (req, res) => {
        const dryRun = req.body?.dryRun !== false;
        const rawMode = String(req.body?.mode || 'unmentioned_only');
        const mode = (rawMode === 'all_cross_estate' || rawMode === 'archive_unmentioned') ? rawMode : 'unmentioned_only';
        const filterEntityId = req.body?.entity_id ? Number(req.body.entity_id) : null;
        const mentionFilter = String(req.body?.mention_filter || 'all').trim().toLowerCase();
        const db = getPool();
        const conn = await db.getConnection();
        try {
            const directorBoothId = await resolveDirectorBoothRealmId(db);
            const [links] = await conn.query(`
                SELECT
                    fem.fragment_id,
                    fem.entity_id,
                    fem.relation_role,
                    lf.realm_id AS frag_realm_id,
                    r.realm_slug AS frag_realm_slug,
                    r.realm_name AS frag_realm_name,
                    lf.title AS frag_title,
                    lf.fragment_type AS frag_type,
                    lf.content AS frag_content,
                    e.display_name AS entity_name,
                    e.entity_type AS entity_type,
                    e.home_realm_id AS entity_home_realm_id,
                    er_home.realm_name AS entity_home_realm_name,
                    GROUP_CONCAT(DISTINCT er.realm_id) AS entity_realm_ids
                FROM fragment_entity_map fem
                INNER JOIN lore_fragments lf ON lf.fragment_id = fem.fragment_id
                INNER JOIN realms r ON r.realm_id = lf.realm_id
                INNER JOIN entities e ON e.entity_id = fem.entity_id
                LEFT JOIN realms er_home ON er_home.realm_id = e.home_realm_id
                LEFT JOIN entity_realms er ON er.entity_id = e.entity_id
                WHERE lf.realm_id IS NOT NULL
                  AND r.realm_slug <> 'Director_Booth'
                GROUP BY fem.fragment_id, fem.entity_id, fem.relation_role
            `);

            const hiddenHyg = await loadHygieneHidden(db);
            const includeHidden = req.body?.includeHidden === true;
            const hiddenBleedEntIds = new Set(hiddenHyg.bleed_entities.map(x => Number(x.entity_id)));
            const hiddenBleedLinkKeys = new Set(hiddenHyg.bleed_links.map(x => String(x.key)));

            const mismatches = [];
            const affectedFragments = new Set();
            const offenderCounts = new Map();

            for (const row of links) {
                if (!includeHidden) {
                    if (hiddenBleedEntIds.has(Number(row.entity_id))) continue;
                    const lKey = `${row.fragment_id}:${row.entity_id}:${row.relation_role}`;
                    if (hiddenBleedLinkKeys.has(lKey)) continue;
                }
                const fragRealmId = Number(row.frag_realm_id);
                const entHomeId = Number(row.entity_home_realm_id) || 0;
                const entExtraIds = String(row.entity_realm_ids || '')
                    .split(',')
                    .map(Number)
                    .filter(n => Number.isInteger(n) && n > 0);
                const entAllRealms = new Set([entHomeId, ...entExtraIds].filter(Boolean));

                if (entAllRealms.size === 0) continue;
                if (directorBoothId && entAllRealms.has(Number(directorBoothId))) continue;
                if (entAllRealms.has(fragRealmId)) continue;

                const isMentioned = isExactCapitalizedMention(row.entity_name, `${row.frag_title || ''}\n${row.frag_content || ''}`);
                mismatches.push({
                    fragment_id: Number(row.fragment_id),
                    entity_id: Number(row.entity_id),
                    relation_role: row.relation_role,
                    frag_title: row.frag_title || '',
                    frag_type: row.frag_type || 'world_lore',
                    frag_snippet: String(row.frag_content || '').replace(/\s+/g, ' ').trim().slice(0, 180),
                    frag_realm_name: row.frag_realm_name,
                    entity_name: row.entity_name,
                    entity_type: row.entity_type,
                    entity_home_realm_name: row.entity_home_realm_name || (entHomeId ? `#${entHomeId}` : 'Unassigned'),
                    is_mentioned: isMentioned,
                });
                affectedFragments.add(Number(row.fragment_id));
                const oKey = `${row.entity_id}:${row.entity_name}`;
                const prev = offenderCounts.get(oKey) || { entity_id: Number(row.entity_id), entity_name: row.entity_name, total: 0, unmentioned: 0 };
                prev.total++;
                if (!isMentioned) prev.unmentioned++;
                offenderCounts.set(oKey, prev);
            }

            const unmentionedMismatches = mismatches.filter(m => !m.is_mentioned);
            const mentionedCrossovers = mismatches.length - unmentionedMismatches.length;
            const topOffendersByEntity = [...offenderCounts.values()]
                .sort((a, b) => b.total - a.total)
                .slice(0, 30);
            const unmentionedOffenders = [...offenderCounts.values()]
                .filter(o => o.unmentioned > 0)
                .sort((a, b) => (b.unmentioned - a.unmentioned) || (b.total - a.total))
                .slice(0, 50);

            if (dryRun) {
                let scopedSamples = filterEntityId
                    ? mismatches.filter(m => m.entity_id === filterEntityId)
                    : mismatches;
                if (mentionFilter === 'unmentioned') {
                    scopedSamples = scopedSamples.filter(m => !m.is_mentioned);
                } else if (mentionFilter === 'mentioned') {
                    scopedSamples = scopedSamples.filter(m => m.is_mentioned);
                }
                await ensureFragmentEntityArchiveTable(db);
                const [[archRow]] = await db.query('SELECT COUNT(*) AS cnt FROM fragment_entity_map_archived');
                return res.json({
                    ok: true,
                    dryRun: true,
                    totalMismatches: mismatches.length,
                    unmentionedMismatches: unmentionedMismatches.length,
                    mentionedCrossovers,
                    archivedCount: Number(archRow?.cnt || 0),
                    hiddenBleedCount: hiddenHyg.bleed_entities.length + hiddenHyg.bleed_links.length,
                    hiddenBleed: { entities: hiddenHyg.bleed_entities, links: hiddenHyg.bleed_links },
                    affectedFragmentsCount: affectedFragments.size,
                    topOffendersByEntity,
                    unmentionedOffenders,
                    filteredCount: scopedSamples.length,
                    sampleRows: scopedSamples.slice(0, 60),
                });
            }

            let targetRows = mode === 'all_cross_estate' ? mismatches : unmentionedMismatches;
            if (filterEntityId) {
                targetRows = targetRows.filter(m => m.entity_id === filterEntityId);
            }
            if (mode === 'archive_unmentioned') {
                await ensureFragmentEntityArchiveTable(db);
                await conn.beginTransaction();
                let archivedLinks = 0;
                for (const m of targetRows) {
                    const [ins] = await conn.query(
                        `INSERT IGNORE INTO fragment_entity_map_archived
                         (fragment_id, entity_id, relation_role, frag_realm_id, entity_home_realm_id, archived_reason)
                         SELECT lf.fragment_id, fem.entity_id, fem.relation_role, lf.realm_id, e.home_realm_id, 'unmentioned_cross_realm'
                         FROM fragment_entity_map fem
                         INNER JOIN lore_fragments lf ON lf.fragment_id = fem.fragment_id
                         INNER JOIN entities e ON e.entity_id = fem.entity_id
                         WHERE fem.fragment_id = ? AND fem.entity_id = ? AND fem.relation_role = ?`,
                        [m.fragment_id, m.entity_id, m.relation_role],
                    );
                    const [del] = await conn.query(
                        'DELETE FROM fragment_entity_map WHERE fragment_id = ? AND entity_id = ? AND relation_role = ?',
                        [m.fragment_id, m.entity_id, m.relation_role],
                    );
                    archivedLinks += Number(del.affectedRows || ins.affectedRows || 0);
                }
                await conn.commit();
                const [[archRow]] = await db.query('SELECT COUNT(*) AS cnt FROM fragment_entity_map_archived');
                return res.json({
                    ok: true,
                    dryRun: false,
                    mode,
                    archivedLinks,
                    archivedCount: Number(archRow?.cnt || 0),
                });
            }

            const toDelete = targetRows;
            const backups = await createHygieneBackupTables(conn);
            await conn.beginTransaction();
            let deletedLinks = 0;

            for (const m of toDelete) {
                const [del] = await conn.query(
                    'DELETE FROM fragment_entity_map WHERE fragment_id = ? AND entity_id = ? AND relation_role = ?',
                    [m.fragment_id, m.entity_id, m.relation_role],
                );
                deletedLinks += Number(del.affectedRows || 0);
            }
            await conn.commit();

            const ensureIdx = async (table, idxName, colsSql) => {
                const [existing] = await conn.query(`SHOW INDEX FROM \`${table}\` WHERE Key_name = ?`, [idxName]);
                if (existing.length === 0) {
                    await conn.query(`CREATE INDEX \`${idxName}\` ON \`${table}\` (${colsSql})`);
                }
            };
            await ensureIdx('fragment_entity_map', 'idx_fem_frag_ent', 'fragment_id, entity_id');
            await ensureIdx('lore_fragments', 'idx_lf_realm_active', 'realm_id, is_active');

            console.log(`[nexcore] Estate audit cleanup (${mode}) deleted ${deletedLinks} cross-realm link(s). Backups: ${backups.fragmentEntityMapBackup}`);
            res.json({
                ok: true,
                dryRun: false,
                mode,
                deletedLinks,
                backups,
                indexesVerified: true,
            });
        } catch (err) {
            try { await conn.rollback(); } catch { /* ignore */ }
            console.error('[nexcore] POST /fragments/audit-estates error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });

    function parseSomaticBlockToTelemetry(rawSomaticText = '') {
        const text = String(rawSomaticText || '').trim();
        const modeMatch = text.match(/Nervous System Mode\s*:\s*([^\n\r]+)/i);
        const tellMatch = text.match(/Somatic Tell(?:\s*&\s*Posture)?\s*:\s*([^\n\r]+)/i);
        const contactMatch = text.match(/Contact(?:\s*&\s*Sensory)?\s*Reaction\s*:\s*([^\n\r]+)/i);
        const inertiaMatch = text.match(/Lingering Inertia\s*:\s*([^\n\r]+)/i);

        const rawMode = (modeMatch?.[1] || text).trim();
        let normalizedMode = 'Baseline';
        let baseArousal = 22;
        let baseBpm = 72;

        if (/adrenaline|spike|fight|flight|panic|shock/i.test(rawMode)) {
            normalizedMode = 'Adrenaline Spike';
            baseArousal = 90;
            baseBpm = 148;
        } else if (/heightened|arousal|desire|heated|breathless|flushed/i.test(rawMode)) {
            normalizedMode = 'Heightened Arousal';
            baseArousal = 74;
            baseBpm = 122;
        } else if (/guarded|tension|tense|alert|wary|braced/i.test(rawMode)) {
            normalizedMode = 'Guarded Tension';
            baseArousal = 48;
            baseBpm = 95;
        }

        // Fine-tune BPM and arousal from textual intensity cues
        let delta = 0;
        if (/\b(racing|pounding|hammering|trembling|shivering|gasping|ragged)\b/i.test(text)) delta += 8;
        if (/\b(warm|flush|flushed|quickened|tight|clenched|sharp)\b/i.test(text)) delta += 4;
        if (/\b(calm|steady|slow|even|relaxed|settled)\b/i.test(text)) delta -= 4;

        const arousalScore = Math.max(5, Math.min(100, baseArousal + delta));
        const estimatedBpm = Math.max(56, Math.min(175, baseBpm + delta));

        return {
            nervous_system_mode: normalizedMode,
            arousal_score: arousalScore,
            estimated_bpm: estimatedBpm,
            somatic_tell: tellMatch?.[1]?.trim() || null,
            contact_reaction: contactMatch?.[1]?.trim() || null,
            lingering_inertia: inertiaMatch?.[1]?.trim() || null,
        };
    }

    router.post('/sync-st-chars', async (req, res) => {
        const db = getPool();
        const conn = await db.getConnection();
        try {
            await ensureLoreSettingsTable(db);
            const list = Array.isArray(req.body?.characters) ? req.body.characters : [];
            const defaultRealmId = req.body?.realm_id;
            const defaultRealmSlug = req.body?.realm_slug;

            await conn.beginTransaction();
            let created = 0;
            let updated = 0;
            let skipped = 0;

            if (list.length > 0) {
                for (const ch of list) {
                    const r = await syncSingleCharacter(conn, {
                        ...ch,
                        realm_id: ch?.realm_id ?? defaultRealmId,
                        realm_slug: ch?.realm_slug ?? defaultRealmSlug,
                    }, req);
                    if (r.skipped) skipped++;
                    else if (r.created) created++;
                    else updated++;
                }
            } else {
                // Direct disk scan fallback across public/characters and user character directories
                const scanDirs = [
                    req?.user?.directories?.characters,
                    path.join(process.cwd(), 'public', 'characters'),
                    path.resolve(__dirname, '../../data/default-user/characters'),
                    path.resolve(__dirname, '../../data/just-dave/characters'),
                ].filter(d => d && fs.existsSync(d));
                const seenFiles = new Set();
                for (const dir of scanDirs) {
                    for (const fname of fs.readdirSync(dir)) {
                        if (!fname.toLowerCase().endsWith('.png') || seenFiles.has(fname.toLowerCase())) continue;
                        seenFiles.add(fname.toLowerCase());
                        const fullPath = path.join(dir, fname);
                        if (!fs.statSync(fullPath).isFile()) continue;
                        const card = readCharacterCardFromPng(fullPath);
                        if (!card?.name) continue;
                        const r = await syncSingleCharacter(conn, {
                            name: card.name,
                            avatar: fname,
                            description: card.description || '',
                            personality: card.personality || '',
                            scenario: card.scenario || '',
                            first_mes: card.first_mes || '',
                            tags: card.tags || [],
                            realm_id: defaultRealmId,
                            realm_slug: defaultRealmSlug,
                        }, req);
                        if (r.skipped) skipped++;
                        else if (r.created) created++;
                        else updated++;
                    }
                }
            }
            await conn.commit();
            res.json({ ok: true, created, updated, skipped });
        } catch (err) {
            try { await conn.rollback(); } catch { /* ignore */ }
            console.error('[nexcore] POST /sync-st-chars error:', err);
            res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }
    });

    router.post('/somatic/log', async (req, res) => {
        const body = req.body || {};
        const rawText = String(body.rawSomaticText || '').trim();
        if (!rawText) return res.status(400).json({ ok: false, error: 'rawSomaticText is required' });
        try {
            const db = getPool();
            await ensureLoreSettingsTable(db);

            let entityId = Number(body.entityId) || null;
            let realmId = Number(body.realmId) || null;
            if (!entityId && body.characterName) {
                const name = String(body.characterName).trim();
                const [rows] = await db.query(
                    `SELECT entity_id, home_realm_id FROM entities WHERE entity_type = 'character' AND LOWER(display_name) = LOWER(?) LIMIT 1`,
                    [name],
                );
                if (rows[0]) {
                    entityId = Number(rows[0].entity_id);
                    if (!realmId) realmId = rows[0].home_realm_id ? Number(rows[0].home_realm_id) : null;
                }
            }
            if (!entityId) {
                return res.status(404).json({ ok: false, error: 'Character entity not found for somatic log' });
            }

            const chatId = body.chatId ? String(body.chatId).slice(0, 255) : null;
            const messageIndex = Number.isInteger(Number(body.messageIndex)) ? Number(body.messageIndex) : null;
            const parsed = parseSomaticBlockToTelemetry(rawText);

            if (chatId && messageIndex !== null) {
                const [dup] = await db.query(
                    `SELECT somatic_id FROM character_somatic_history WHERE entity_id = ? AND chat_id = ? AND message_index = ? LIMIT 1`,
                    [entityId, chatId, messageIndex],
                );
                if (dup.length > 0) {
                    return res.json({ ok: true, deduplicated: true, somatic_id: dup[0].somatic_id, ...parsed });
                }
            }

            const [ins] = await db.query(
                `INSERT INTO character_somatic_history
                 (entity_id, realm_id, chat_id, message_index, nervous_system_mode, arousal_score, estimated_bpm, somatic_tell, contact_reaction, lingering_inertia)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    entityId,
                    realmId,
                    chatId,
                    messageIndex,
                    parsed.nervous_system_mode,
                    parsed.arousal_score,
                    parsed.estimated_bpm,
                    parsed.somatic_tell,
                    parsed.contact_reaction,
                    parsed.lingering_inertia,
                ],
            );
            res.json({ ok: true, somatic_id: ins.insertId, entity_id: entityId, ...parsed });
        } catch (err) {
            console.error('[nexcore] POST /somatic/log error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/somatic/batch-latest', async (req, res) => {
        const rawNames = Array.isArray(req.body?.names) ? req.body.names : [];
        const rawIds = Array.isArray(req.body?.entityIds) ? req.body.entityIds : [];
        const names = rawNames.map(n => String(n || '').trim().toLowerCase()).filter(Boolean);
        const entityIds = rawIds.map(id => Number(id)).filter(id => Number.isInteger(id) && id > 0);
        if (names.length === 0 && entityIds.length === 0) {
            return res.json({ ok: true, characters: [] });
        }
        try {
            const db = getPool();
            await ensureLoreSettingsTable(db);
            const conds = [];
            const params = [];
            if (names.length > 0) {
                conds.push(`LOWER(display_name) IN (${names.map(() => '?').join(',')})`);
                params.push(...names);
            }
            if (entityIds.length > 0) {
                conds.push(`entity_id IN (${entityIds.map(() => '?').join(',')})`);
                params.push(...entityIds);
            }
            const [entRows] = await db.query(
                `SELECT entity_id, display_name, home_realm_id
                 FROM entities
                 WHERE entity_type = 'character' AND (${conds.join(' OR ')})`,
                params,
            );
            if (entRows.length === 0) {
                return res.json({ ok: true, characters: [] });
            }
            const foundIds = entRows.map(e => Number(e.entity_id));
            const [somRows] = await db.query(
                `SELECT sh.somatic_id, sh.entity_id, sh.nervous_system_mode, sh.arousal_score, sh.estimated_bpm,
                        sh.somatic_tell, sh.contact_reaction, sh.lingering_inertia, sh.recorded_at
                 FROM character_somatic_history sh
                 INNER JOIN (
                     SELECT entity_id, MAX(somatic_id) AS max_id
                     FROM character_somatic_history
                     WHERE entity_id IN (${foundIds.map(() => '?').join(',')})
                     GROUP BY entity_id
                 ) latest ON latest.max_id = sh.somatic_id`,
                foundIds,
            );
            const somMap = new Map(somRows.map(r => [Number(r.entity_id), r]));
            const characters = entRows.map(e => ({
                entity_id: Number(e.entity_id),
                display_name: e.display_name,
                home_realm_id: e.home_realm_id ? Number(e.home_realm_id) : null,
                latest_somatic: somMap.get(Number(e.entity_id)) || null,
            }));
            res.json({ ok: true, characters });
        } catch (err) {
            console.error('[nexcore] POST /somatic/batch-latest error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/characters/dossier-list', async (req, res) => {
        try {
            const db = getPool();
            await ensureLoreSettingsTable(db);
            const [realms] = await db.query(`SELECT realm_id, realm_slug, realm_name FROM realms ORDER BY realm_id ASC`);
            const [chars] = await db.query(
                `SELECT e.entity_id, e.slug, e.display_name, e.home_realm_id, e.avatar_file, e.entity_category, e.metadata_json,
                        r.realm_slug, r.realm_name
                 FROM entities e
                 LEFT JOIN realms r ON r.realm_id = e.home_realm_id
                 WHERE e.entity_type = 'character'
                 ORDER BY e.display_name ASC`,
            );
            const [rels] = await db.query(
                `SELECT rel.subject_entity_id, rel.predicate, rel.notes, o.display_name AS object_name
                 FROM entity_relationships rel
                 LEFT JOIN entities o ON o.entity_id = rel.object_entity_id
                 WHERE rel.predicate IN ('currently_located_in', 'currently_wearing')`,
            );
            const [latestSomatic] = await db.query(
                `SELECT sh.entity_id, sh.nervous_system_mode, sh.arousal_score, sh.estimated_bpm, sh.recorded_at
                 FROM character_somatic_history sh
                 INNER JOIN (
                     SELECT entity_id, MAX(somatic_id) AS max_id
                     FROM character_somatic_history
                     GROUP BY entity_id
                 ) latest ON latest.max_id = sh.somatic_id`,
            );

            const locMap = new Map();
            const wearMap = new Map();
            for (const r of rels) {
                if (r.predicate === 'currently_located_in') locMap.set(Number(r.subject_entity_id), r.object_name || '');
                if (r.predicate === 'currently_wearing') {
                    const parsed = parseWearingNote(r.notes);
                    wearMap.set(Number(r.subject_entity_id), parsed.customText || (parsed.outfitId ? `Outfit #${parsed.outfitId}` : ''));
                }
            }
            const somMap = new Map();
            for (const s of latestSomatic) {
                somMap.set(Number(s.entity_id), s);
            }

            const items = chars.map(c => {
                const som = somMap.get(Number(c.entity_id)) || null;
                return {
                    entity_id: Number(c.entity_id),
                    display_name: c.display_name,
                    home_realm_id: c.home_realm_id ? Number(c.home_realm_id) : null,
                    realm_slug: c.realm_slug || '',
                    realm_name: c.realm_name || 'Unassigned',
                    entity_category: c.entity_category || 'human',
                    avatar_file: c.avatar_file || '',
                    avatar_url: `/api/plugins/nexcore/sprites/avatar/${c.entity_id}`,
                    location_name: locMap.get(Number(c.entity_id)) || '',
                    wearing: wearMap.get(Number(c.entity_id)) || '',
                    latest_somatic: som,
                };
            });

            res.json({ ok: true, realms, characters: items });
        } catch (err) {
            console.error('[nexcore] GET /characters/dossier-list error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/characters/:entityId/dossier', async (req, res) => {
        const entityId = Number(req.params.entityId);
        if (!Number.isInteger(entityId) || entityId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid entityId' });
        }
        try {
            const db = getPool();
            await ensureLoreSettingsTable(db);
            await ensureSprint83Schema(db);
            const [entRows] = await db.query(
                `SELECT e.*, r.realm_name, r.realm_slug
                 FROM entities e
                 LEFT JOIN realms r ON r.realm_id = e.home_realm_id
                 WHERE e.entity_id = ? LIMIT 1`,
                [entityId],
            );
            if (entRows.length === 0) return res.status(404).json({ ok: false, error: 'Character not found' });
            const entity = entRows[0];

            let meta = {};
            try { meta = typeof entity.metadata_json === 'string' ? JSON.parse(entity.metadata_json) : (entity.metadata_json || {}); } catch { /* ignore */ }
            const cardAsset = findCharacterCardAsset(entity, meta, req);
            const pngCard = cardAsset?.pngPath ? readCharacterCardFromPng(cardAsset.pngPath) : null;

            const [allRealms] = await db.query(`SELECT realm_id, realm_slug, realm_name FROM realms ORDER BY realm_id ASC`);
            const [entityRealms] = await db.query(
                `SELECT er.*, r.realm_name, r.realm_slug
                 FROM entity_realms er
                 JOIN realms r ON r.realm_id = er.realm_id
                 WHERE er.entity_id = ?
                 ORDER BY er.is_primary_realm DESC, r.realm_id ASC`,
                [entityId],
            );
            const [wardrobeOutfits] = await db.query(
                `SELECT * FROM wardrobe_outfits WHERE entity_id = ? ORDER BY is_default DESC, outfit_id ASC`,
                [entityId],
            );
            const [rels] = await db.query(
                `SELECT rel.*, o.display_name AS object_name
                 FROM entity_relationships rel
                 LEFT JOIN entities o ON o.entity_id = rel.object_entity_id
                 WHERE rel.subject_entity_id = ?
                 ORDER BY rel.predicate ASC`,
                [entityId],
            );
            const [fragments] = await db.query(
                `SELECT lf.fragment_id, lf.title, lf.content, lf.fragment_type AS category, lf.priority AS importance, lf.updated_at
                 FROM fragment_entity_map fem
                 JOIN lore_fragments lf ON lf.fragment_id = fem.fragment_id
                 WHERE fem.entity_id = ? AND lf.is_active = 1
                 ORDER BY lf.updated_at DESC
                 LIMIT 30`,
                [entityId],
            );
            const [somaticRows] = await db.query(
                `SELECT * FROM character_somatic_history
                 WHERE entity_id = ?
                 ORDER BY somatic_id DESC
                 LIMIT 100`,
                [entityId],
            );

            let locationId = null;
            let locationName = '';
            let locationNotes = '';
            let equippedOutfitId = null;
            let wearingText = '';
            let assignedTo = '';
            let status = '';
            for (const r of rels) {
                if (r.predicate === 'currently_located_in') {
                    locationId = r.object_entity_id ? Number(r.object_entity_id) : null;
                    locationName = r.object_name || '';
                    locationNotes = r.notes || '';
                }
                if (r.predicate === 'currently_wearing') {
                    const p = parseWearingNote(r.notes);
                    equippedOutfitId = p.outfitId || null;
                    wearingText = p.customText || '';
                }
                if (r.predicate === 'assigned_to') {
                    assignedTo = r.notes || '';
                }
                if (r.predicate === 'status') {
                    status = r.notes || '';
                }
            }

            res.json({
                ok: true,
                entity: {
                    entity_id: Number(entity.entity_id),
                    display_name: entity.display_name,
                    slug: entity.slug,
                    home_realm_id: entity.home_realm_id ? Number(entity.home_realm_id) : null,
                    lockedFields: parseLockedFields(entity.locked_fields_json),
                    realm_name: entity.realm_name || '',
                    entity_category: entity.entity_category || 'human',
                    avatar_file: entity.avatar_file || cardAsset?.avatarFile || '',
                    avatar_url: cardAsset?.pngPath ? `/api/plugins/nexcore/sprites/avatar/${entityId}?t=${Date.now()}` : null,
                    has_png: Boolean(cardAsset?.pngPath),
                    summary: entity.summary || pngCard?.description || '',
                    card_description: entity.card_description || pngCard?.description || entity.summary || '',
                    card_personality: entity.card_personality || pngCard?.personality || '',
                    card_scenario: entity.card_scenario || pngCard?.scenario || '',
                    card_first_mes: entity.card_first_mes || pngCard?.first_mes || '',
                    card_tags: entity.card_tags || (Array.isArray(pngCard?.tags) ? pngCard.tags.join(', ') : ''),
                },
                allRealms,
                entityRealms,
                locationId,
                locationName,
                locationNotes,
                assignedTo,
                status,
                rosterLocations: (await db.query(
                    `SELECT entity_id, display_name, home_realm_id
                     FROM entities
                     WHERE entity_type = 'location'
                     ORDER BY display_name ASC`
                ))[0],
                allLocations: (await db.query(
                    `SELECT entity_id, display_name, home_realm_id
                     FROM entities
                     WHERE entity_type = 'location'
                       AND (home_realm_id IS NULL OR home_realm_id = 6 OR (? IS NOT NULL AND home_realm_id = ?))
                     ORDER BY (home_realm_id = ?) DESC, display_name ASC`,
                    [entity.home_realm_id || null, entity.home_realm_id || null, entity.home_realm_id || null],
                ))[0],
                equippedOutfitId,
                wearingText,
                wardrobeOutfits,
                attireState: await (async () => {
                    try {
                        const [casRows] = await db.query(`SELECT outfit_id, slots_json FROM character_attire_state WHERE entity_id = ? LIMIT 1`, [entityId]);
                        const eqOutfit = wardrobeOutfits.find(w => Number(w.outfit_id) === Number(equippedOutfitId));
                        let resolved = null;
                        if (casRows.length > 0 && (!equippedOutfitId || !casRows[0].outfit_id || Number(casRows[0].outfit_id) === Number(equippedOutfitId))) {
                            resolved = normalizeAttireSlots(casRows[0].slots_json, eqOutfit?.outfit_description || wearingText);
                            if (isMonolithicTopBlob(resolved)) {
                                resolved = parseLegacyOutfitTextToSlots(eqOutfit?.outfit_description || resolved.top.item);
                                await db.query(
                                    `INSERT INTO character_attire_state (entity_id, outfit_id, slots_json) VALUES (?, ?, ?)
                                     ON DUPLICATE KEY UPDATE outfit_id = VALUES(outfit_id), slots_json = VALUES(slots_json)`,
                                    [entityId, equippedOutfitId || null, JSON.stringify(resolved)],
                                );
                            }
                            return resolved;
                        }
                        if (eqOutfit) {
                            resolved = normalizeAttireSlots(eqOutfit.slots_json, eqOutfit.outfit_description);
                            if (!eqOutfit.slots_json || isMonolithicTopBlob(resolved)) {
                                resolved = parseLegacyOutfitTextToSlots(eqOutfit.outfit_description);
                                await db.query(`UPDATE wardrobe_outfits SET slots_json = ? WHERE outfit_id = ?`, [JSON.stringify(resolved), eqOutfit.outfit_id]);
                            }
                            return resolved;
                        }
                    } catch { /* ignore */ }
                    return normalizeAttireSlots(null, wearingText);
                })(),
                relationships: rels,
                fragments,
                somaticHistory: somaticRows.reverse(),
            });
        } catch (err) {
            console.error('[nexcore] GET /characters/:entityId/dossier error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/attire/state', async (req, res) => {
        const body = req.body || {};
        const entityId = Number(body.entityId);
        if (!Number.isInteger(entityId) || entityId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid entityId' });
        }
        try {
            const db = getPool();
            await ensureLoreSettingsTable(db);
            const [casRows] = await db.query(`SELECT outfit_id, slots_json FROM character_attire_state WHERE entity_id = ? LIMIT 1`, [entityId]);
            const [wearRel] = await db.query(`SELECT notes FROM entity_relationships WHERE subject_entity_id = ? AND predicate = 'currently_wearing' LIMIT 1`, [entityId]);
            const parsedWear = parseWearingNote(wearRel[0]?.notes || '');
            const equippedId = parsedWear.outfitId || casRows[0]?.outfit_id || null;
            let eqOutfit = null;
            if (equippedId) {
                const [oRows] = await db.query(`SELECT * FROM wardrobe_outfits WHERE outfit_id = ? LIMIT 1`, [equippedId]);
                eqOutfit = oRows[0] || null;
            }
            const slots = normalizeAttireSlots(casRows[0]?.slots_json || eqOutfit?.slots_json, eqOutfit?.outfit_description || parsedWear.customText || '');

            const slotKey = String(body.slot || '').trim().toLowerCase();
            if (slotKey && slots[slotKey]) {
                if (body.item !== undefined) slots[slotKey].item = String(body.item || '').trim();
                if (body.closure !== undefined && slots[slotKey].closure !== undefined) {
                    slots[slotKey].closure = String(body.closure || 'closed').toLowerCase();
                }
                if (body.state !== undefined) {
                    slots[slotKey].state = String(body.state || 'normal').toLowerCase();
                }
            } else if (body.slots && typeof body.slots === 'object') {
                for (const k of ATTIRE_SLOT_KEYS) {
                    if (body.slots[k]) {
                        slots[k] = { ...slots[k], ...body.slots[k] };
                    }
                }
            }

            const evaluated = evaluateAttireVisibility(slots);
            await db.query(
                `INSERT INTO character_attire_state (entity_id, outfit_id, slots_json) VALUES (?, ?, ?)
                 ON DUPLICATE KEY UPDATE outfit_id = VALUES(outfit_id), slots_json = VALUES(slots_json)`,
                [entityId, equippedId, JSON.stringify(evaluated)],
            );
            const compiledText = compileSlotAttireContext('', eqOutfit?.outfit_name || 'Outfit', eqOutfit?.category || 'general', eqOutfit?.outfit_description || '', evaluated);
            res.json({ ok: true, attireState: evaluated, compiledText });
        } catch (err) {
            console.error('[nexcore] POST /attire/state error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/attire/delta', async (req, res) => {
        const body = req.body || {};
        const messageText = String(body.messageText || '').trim();
        const characterName = String(body.characterName || body.speakerName || '').trim();
        let entityId = body.entityId ? Number(body.entityId) : null;
        if (!messageText) return res.json({ ok: true, changed: false });

        // Fast keyword gate before spending tokens
        if (!/\b(zip|unzip|button|unbutton|jacket|coat|sweater|blazer|shirt|top|blouse|skirt|pants|jeans|dress|gown|heels|boots|shoes|bra|panties|lingerie|collar|glasses|hat|take off|took off|strip|undress|pull down|open|damp|wet|soaked|disheveled|tousled|unfasten|remove|put on)\b/i.test(messageText)) {
            return res.json({ ok: true, changed: false, skipped: 'no_garment_cue' });
        }

        try {
            const db = getPool();
            await ensureLoreSettingsTable(db);
            if (!entityId && characterName) {
                const [ents] = await db.query(
                    `SELECT entity_id FROM entities WHERE entity_type = 'character' AND LOWER(display_name) = LOWER(?) LIMIT 1`,
                    [characterName],
                );
                entityId = ents[0]?.entity_id ? Number(ents[0].entity_id) : null;
            }
            if (!entityId) return res.json({ ok: true, changed: false, skipped: 'no_entity' });

            const [casRows] = await db.query(`SELECT outfit_id, slots_json FROM character_attire_state WHERE entity_id = ? LIMIT 1`, [entityId]);
            const [wearRel] = await db.query(`SELECT notes FROM entity_relationships WHERE subject_entity_id = ? AND predicate = 'currently_wearing' LIMIT 1`, [entityId]);
            const parsedWear = parseWearingNote(wearRel[0]?.notes || '');
            const equippedId = parsedWear.outfitId || casRows[0]?.outfit_id || null;
            let eqOutfit = null;
            if (equippedId) {
                const [oRows] = await db.query(`SELECT * FROM wardrobe_outfits WHERE outfit_id = ? LIMIT 1`, [equippedId]);
                eqOutfit = oRows[0] || null;
            }
            const currentSlots = normalizeAttireSlots(casRows[0]?.slots_json || eqOutfit?.slots_json, eqOutfit?.outfit_description || parsedWear.customText || '');

            const prompt = [
                `Analyze this RP turn for ${characterName || 'the character'} and output ONLY compact JSON of garment state changes.`,
                `Current slots: ${JSON.stringify(currentSlots)}`,
                `Turn text: ${messageText.slice(0, 1200)}`,
                `Allowed closure values: "closed", "unzipped", "open", "removed".`,
                `Allowed state values: "normal", "partially_undone", "unfastened", "disheveled", "damp", "removed".`,
                `Return ONLY JSON: {"changed": boolean, "updates": {"outerwear"?: {"closure"?: "...", "state"?: "..."}, "top"?: {...}, "bottom"?: {...}, "dress"?: {...}, "footwear"?: {"state"?: "..."}, "accessories"?: {"state"?: "..."}, "intimates"?: {"state"?: "..."}}}`,
            ].join('\n');

            const cfg = await getNexcoreConfig(db);
            if (cfg.attireDeltaEnabled === false) {
                return res.json({ ok: true, changed: false, skipped: 'disabled_in_config' });
            }
            const workerDelta = await callWorkerLLM(db, 'attire_delta', prompt, {
                req,
                systemPrompt: 'Output ONLY compact JSON of garment state changes.',
                temperature: 0.1,
                maxOutputTokens: 160,
                responseMimeType: 'application/json',
            });
            const rawReply = workerDelta.ok ? workerDelta.text : '';

            let parsedDelta = null;
            try {
                const cleaned = rawReply.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
                parsedDelta = JSON.parse(cleaned);
            } catch { parsedDelta = null; }

            if (!parsedDelta?.changed || !parsedDelta?.updates) {
                return res.json({ ok: true, changed: false });
            }

            await ensureSprint83Schema(db);
            const [lfRows] = await db.query(`SELECT locked_fields_json FROM entities WHERE entity_id = ? LIMIT 1`, [entityId]);
            const charLocks = parseLockedFields(lfRows[0]?.locked_fields_json);
            if (isFieldLocked(charLocks, 'wearing')) {
                return res.json({ ok: true, changed: false, skipped: 'locked_wearing' });
            }

            let anyUpdated = false;
            const summaryParts = [];
            for (const k of ATTIRE_SLOT_KEYS) {
                if (isFieldLocked(charLocks, `wearing.${k}`)) continue;
                const u = parsedDelta.updates[k];
                if (!u || typeof u !== 'object' || !currentSlots[k]) continue;
                if (u.closure && currentSlots[k].closure !== undefined) {
                    currentSlots[k].closure = String(u.closure).toLowerCase();
                    anyUpdated = true;
                    summaryParts.push(`${k} -> ${currentSlots[k].closure}`);
                }
                if (u.state) {
                    currentSlots[k].state = String(u.state).toLowerCase();
                    anyUpdated = true;
                    summaryParts.push(`${k} (${currentSlots[k].state})`);
                }
            }
            if (!anyUpdated) return res.json({ ok: true, changed: false });

            const evaluated = evaluateAttireVisibility(currentSlots);
            if (cfg.reviewGateMode === 'stage_approval' || cfg.reviewGateMode === 'stage_for_approval') {
                const deltaItem = {
                    deltaId: nextDeltaId++,
                    kind: 'attire_delta',
                    entityId,
                    characterName: characterName || `Entity #${entityId}`,
                    equippedId,
                    slots: evaluated,
                    summary: summaryParts.join(', '),
                    createdAt: new Date().toISOString(),
                };
                pendingDeltaQueue.push(deltaItem);
                return res.json({ ok: true, changed: true, staged: true, delta: deltaItem, pendingCount: pendingDeltaQueue.length });
            }

            await db.query(
                `INSERT INTO character_attire_state (entity_id, outfit_id, slots_json) VALUES (?, ?, ?)
                 ON DUPLICATE KEY UPDATE outfit_id = VALUES(outfit_id), slots_json = VALUES(slots_json)`,
                [entityId, equippedId, JSON.stringify(evaluated)],
            );
            const compiledText = compileSlotAttireContext(characterName, eqOutfit?.outfit_name || 'Outfit', eqOutfit?.category || 'general', eqOutfit?.outfit_description || '', evaluated);
            res.json({ ok: true, changed: true, attireState: evaluated, compiledText });
        } catch (err) {
            console.warn('[nexcore] POST /attire/delta error:', err.message);
            res.json({ ok: true, changed: false, error: err.message });
        }
    });

    router.post('/characters/:entityId/save', async (req, res) => {
        const entityId = Number(req.params.entityId);
        if (!Number.isInteger(entityId) || entityId <= 0) {
            return res.status(400).json({ ok: false, error: 'Invalid entityId' });
        }
        const body = req.body || {};
        try {
            const db = getPool();
            await ensureLoreSettingsTable(db);
            const [[existing]] = await db.query(`SELECT * FROM entities WHERE entity_id = ? LIMIT 1`, [entityId]);
            if (!existing) return res.status(404).json({ ok: false, error: 'Character not found' });

            const displayName = String(body.display_name || '').trim().slice(0, 255) || existing.display_name;
            const entityCategory = String(body.entity_category ?? existing.entity_category ?? 'human').trim() || 'human';
            const homeRealmId = body.home_realm_id !== undefined ? (Number(body.home_realm_id) || null) : existing.home_realm_id;
            const cardDescription = body.card_description !== undefined ? String(body.card_description) : existing.card_description;
            const cardPersonality = body.card_personality !== undefined ? String(body.card_personality) : existing.card_personality;
            const cardScenario = body.card_scenario !== undefined ? String(body.card_scenario) : existing.card_scenario;
            const cardFirstMes = body.card_first_mes !== undefined ? String(body.card_first_mes) : existing.card_first_mes;
            const cardTags = body.card_tags !== undefined ? String(body.card_tags) : existing.card_tags;
            const summary = cardDescription || existing.summary || null;

            await db.query(
                `UPDATE entities
                 SET display_name = ?, home_realm_id = ?, entity_category = ?, summary = ?,
                     card_description = ?, card_personality = ?, card_scenario = ?, card_first_mes = ?, card_tags = ?
                 WHERE entity_id = ?`,
                [displayName, homeRealmId, entityCategory, summary, cardDescription, cardPersonality, cardScenario, cardFirstMes, cardTags, entityId],
            );

            if (Array.isArray(body.entityRealms)) {
                await db.query(`DELETE FROM entity_realms WHERE entity_id = ?`, [entityId]);
                for (const er of body.entityRealms) {
                    const rid = Number(er.realm_id);
                    if (!rid) continue;
                    await db.query(
                        `INSERT INTO entity_realms (entity_id, realm_id, realm_role, is_primary_realm)
                         VALUES (?, ?, ?, ?)`,
                        [entityId, rid, er.realm_role ? String(er.realm_role).slice(0, 120) : null, er.is_primary_realm ? 1 : 0],
                    );
                }
            } else if (homeRealmId) {
                await db.query(
                    `INSERT IGNORE INTO entity_realms (entity_id, realm_id, is_primary_realm) VALUES (?, ?, 1)`,
                    [entityId, homeRealmId],
                );
            }

            let pngSynced = false;
            let meta = {};
            try { meta = typeof existing.metadata_json === 'string' ? JSON.parse(existing.metadata_json) : (existing.metadata_json || {}); } catch { /* ignore */ }
            const cardAsset = findCharacterCardAsset({ display_name: displayName }, { ...meta, avatar_file: existing.avatar_file }, req);
            if (cardAsset?.pngPath) {
                const outBuf = writeCharacterCardToPng(cardAsset.pngPath, {
                    name: displayName,
                    description: cardDescription || '',
                    personality: cardPersonality || '',
                    scenario: cardScenario || '',
                    first_mes: cardFirstMes || '',
                    tags: cardTags || '',
                });
                if (outBuf) {
                    mirrorCharacterPngToSibling(cardAsset.pngPath, outBuf);
                    pngSynced = true;
                }
            }

            res.json({ ok: true, entity_id: entityId, pngSynced });
        } catch (err) {
            console.error('[nexcore] POST /characters/:entityId/save error:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // Debounced .png watcher for bidirectional PNG -> MariaDB + sibling mirror
    const pngWatchTimers = new Map();
    const watchTargets = [
        path.join(process.cwd(), 'public', 'characters'),
        path.resolve(__dirname, '../../data/default-user/characters'),
        path.resolve(__dirname, '../../data/just-dave/characters'),
    ];
    for (const wDir of watchTargets) {
        if (!fs.existsSync(wDir)) continue;
        try {
            fs.watch(wDir, (eventType, filename) => {
                if (!filename || !String(filename).toLowerCase().endsWith('.png')) return;
                const fullPath = path.join(wDir, String(filename));
                if (isPngWatchIgnored(fullPath)) return;
                if (pngWatchTimers.has(fullPath)) clearTimeout(pngWatchTimers.get(fullPath));
                pngWatchTimers.set(fullPath, setTimeout(async () => {
                    pngWatchTimers.delete(fullPath);
                    if (!fs.existsSync(fullPath) || isPngWatchIgnored(fullPath)) return;
                    const card = readCharacterCardFromPng(fullPath);
                    if (!card?.name) return;
                    try {
                        const db = getPool();
                        const conn = await db.getConnection();
                        try {
                            await ensureLoreSettingsTable(db);
                            await conn.beginTransaction();
                            await syncSingleCharacter(conn, {
                                name: card.name,
                                avatar: path.basename(fullPath),
                                description: card.description || '',
                                personality: card.personality || '',
                                scenario: card.scenario || '',
                                first_mes: card.first_mes || '',
                                tags: card.tags || [],
                            });
                            await conn.commit();
                        } finally {
                            conn.release();
                        }
                        mirrorCharacterPngToSibling(fullPath);
                        console.log(`[nexcore] PNG watcher synced "${card.name}" (${path.basename(fullPath)}) -> database & sibling instance.`);
                    } catch (watchErr) {
                        console.warn('[nexcore] PNG watcher sync error:', watchErr.message);
                    }
                }, 500));
            });
        } catch { /* ignore watcher unsupported */ }
    }

    registerAdminTransferRoutes(router, getPool);

}

const vertexTokenCache = new Map();

async function resolveVertexServiceAccount(req) {
    let rawJson = '';
    try {
        if (req?.user?.directories) {
            const { readSecret, SECRET_KEYS } = await import('../../src/endpoints/secrets.js');
            const stSa = readSecret(req.user.directories, SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT);
            if (typeof stSa === 'string' && stSa.trim()) {
                rawJson = stSa.trim();
            }
        }
    } catch (err) {
        console.warn('[nexcore] readSecret(VERTEXAI_SERVICE_ACCOUNT) failed:', err.message);
    }

    if (!rawJson) {
        try {
            const candidatePaths = [
                req?.user?.directories?.root ? path.join(req.user.directories.root, 'secrets.json') : '',
                path.resolve(__dirname, '../../data/just-dave/secrets.json'),
                path.resolve(__dirname, '../../data/default-user/secrets.json'),
                path.resolve(__dirname, '../../../sillytavern/data/just-dave/secrets.json'),
                path.resolve(__dirname, '../../../sillytavern/data/default-user/secrets.json'),
            ].filter(Boolean);

            for (const secretsPath of candidatePaths) {
                if (!fs.existsSync(secretsPath)) continue;
                const secrets = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
                const entry = secrets?.vertexai_service_account_json;
                if (Array.isArray(entry) && entry.length > 0) {
                    const active = entry.find(item => item?.active && item?.value) || entry[entry.length - 1];
                    if (active?.value && String(active.value).trim()) {
                        rawJson = String(active.value).trim();
                        break;
                    }
                } else if (typeof entry === 'string' && entry.trim()) {
                    rawJson = entry.trim();
                    break;
                }
            }
        } catch (err) {
            console.warn('[nexcore] Failed reading vertexai_service_account_json from secrets.json:', err.message);
        }
    }

    if (!rawJson) return null;

    let serviceAccount;
    try {
        serviceAccount = JSON.parse(rawJson);
    } catch (err) {
        console.warn('[nexcore] Invalid vertexai_service_account_json:', err.message);
        return null;
    }

    const projectId = String(serviceAccount?.project_id || '').trim();
    if (!projectId || !serviceAccount?.client_email || !serviceAccount?.private_key) {
        return null;
    }

    const cacheKey = `${projectId}:${serviceAccount.client_email}`;
    const cached = vertexTokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + 60_000) {
        return { accessToken: cached.accessToken, projectId };
    }

    const { generateJWTToken, getAccessToken } = await import('../../src/endpoints/google.js');
    const jwtToken = await generateJWTToken(serviceAccount);
    const accessToken = await getAccessToken(jwtToken);
    vertexTokenCache.set(cacheKey, {
        accessToken,
        expiresAt: Date.now() + 50 * 60_000,
    });
    return { accessToken, projectId };
}

async function resolveGeminiApiKey(req) {
    // 1. Official SillyTavern user secrets helper (handles multi-key arrays & per-user directories)
    try {
        if (req?.user?.directories) {
            const { readSecret, SECRET_KEYS } = await import('../../src/endpoints/secrets.js');
            const stKey = readSecret(req.user.directories, SECRET_KEYS.MAKERSUITE);
            if (typeof stKey === 'string' && stKey.trim()) {
                return stKey.trim();
            }
        }
    } catch (err) {
        console.warn('[nexcore] readSecret failed:', err.message);
    }

    // 2. Direct fallback to user's secrets.json or data/just-dave/secrets.json (supports multi-key array & flat string)
    try {
        const candidatePaths = [
            req?.user?.directories?.root ? path.join(req.user.directories.root, 'secrets.json') : '',
            path.resolve(__dirname, '../../data/just-dave/secrets.json'),
            path.resolve(__dirname, '../../data/default-user/secrets.json'),
        ].filter(Boolean);

        for (const secretsPath of candidatePaths) {
            if (!fs.existsSync(secretsPath)) continue;
            const secrets = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
            const entry = secrets?.api_key_makersuite;
            if (Array.isArray(entry) && entry.length > 0) {
                const active = entry.find(item => item?.active && item?.value) || entry[entry.length - 1];
                if (active?.value && String(active.value).trim()) {
                    return String(active.value).trim();
                }
            } else if (typeof entry === 'string' && entry.trim()) {
                return entry.trim();
            }
        }
    } catch (err) {
        console.warn('[nexcore] Failed reading secrets.json:', err.message);
    }

    // 3. Optional .env override/fallback
    const envKey = String(process.env.GEMINI_API_KEY || '').trim();
    return envKey || '';
}

async function resolveOpenRouterApiKey(req) {
    try {
        if (req?.user?.directories) {
            const { readSecret, SECRET_KEYS } = await import('../../src/endpoints/secrets.js');
            const stKey = readSecret(req.user.directories, SECRET_KEYS?.OPENROUTER || 'api_key_openrouter');
            if (typeof stKey === 'string' && stKey.trim()) {
                return stKey.trim();
            }
        }
    } catch (err) {
        console.warn('[nexcore] readSecret(OPENROUTER) failed:', err.message);
    }

    try {
        const candidatePaths = [
            req?.user?.directories?.root ? path.join(req.user.directories.root, 'secrets.json') : '',
            path.resolve(__dirname, '../../data/just-dave/secrets.json'),
            path.resolve(__dirname, '../../data/default-user/secrets.json'),
        ].filter(Boolean);

        for (const secretsPath of candidatePaths) {
            if (!fs.existsSync(secretsPath)) continue;
            const secrets = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
            const entry = secrets?.api_key_openrouter;
            if (Array.isArray(entry) && entry.length > 0) {
                const active = entry.find(item => item?.active && item?.value) || entry[entry.length - 1];
                if (active?.value && String(active.value).trim()) {
                    return String(active.value).trim();
                }
            } else if (typeof entry === 'string' && entry.trim()) {
                return entry.trim();
            }
        }
    } catch (err) {
        console.warn('[nexcore] Failed reading OpenRouter key from secrets.json:', err.message);
    }

    const envKey = String(process.env.OPENROUTER_API_KEY || '').trim();
    return envKey || '';
}

export async function exit() {
    if (pool) {
        await pool.end();
        pool = null;
    }
}
