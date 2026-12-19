import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

export function getNexcoreInstanceId() {
    const envVal = String(process.env.NEXCORE_INSTANCE_ID || '').trim();
    if (envVal) return envVal.slice(0, 64);
    try {
        const host = os.hostname();
        if (host && String(host).trim()) return String(host).trim().slice(0, 64);
    } catch { /* ignore */ }
    return 'default';
}

function sha1(input) {
    return crypto.createHash('sha1').update(input).digest('hex');
}

function makeSessionId(stUser, ownerType, ownerKey, chatName) {
    return sha1(`${stUser}\0${ownerType}\0${ownerKey}\0${chatName}`);
}

function stripPng(val) {
    return String(val || '').replace(/\.png$/i, '').trim();
}

function stripJsonl(val) {
    return String(val || '').replace(/\.jsonl$/i, '').trim();
}

function resolveStUser(req) {
    return String(req?.user?.profile?.handle || req?.user?.handle || 'default-user').trim() || 'default-user';
}

function parseSqlDateTime(raw) {
    if (!raw) return null;
    const str = String(raw).trim();
    if (!str) return null;
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str)) return str;
    const ms = Date.parse(str);
    if (Number.isNaN(ms)) return null;
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatBytesApprox(msgCount) {
    const kb = Math.max(1, Math.round(Number(msgCount || 0) * 0.6));
    return kb >= 1024 ? `${(kb / 1024).toFixed(2)} MB` : `${kb} KB`;
}

function reconstructMessage(row) {
    let extraEnvelope = {};
    if (row.extra_json) {
        try {
            extraEnvelope = JSON.parse(row.extra_json) || {};
        } catch {
            extraEnvelope = {};
        }
    }
    const msg = {
        ...extraEnvelope,
        name: row.name ?? '',
        is_user: Boolean(row.is_user),
        is_system: Boolean(row.is_system),
        send_date: row.send_date ?? '',
        mes: String(row.mes ?? ''),
    };
    if (row.swipes_json) {
        try {
            const swipes = JSON.parse(row.swipes_json);
            if (Array.isArray(swipes)) {
                msg.swipes = swipes;
                msg.swipe_id = Number(row.swipe_id || 0);
            }
        } catch {
            // ignore malformed swipes_json
        }
    }
    return msg;
}

function reconstructChatArray(sessionRow, messageRows) {
    let header = {
        user_name: 'User',
        character_name: sessionRow.owner_key,
        chat_metadata: {},
    };
    if (sessionRow.chat_metadata_json) {
        try {
            header = JSON.parse(sessionRow.chat_metadata_json) || header;
        } catch {
            // keep fallback header
        }
    }
    return [header, ...messageRows.map(reconstructMessage)];
}

function getPreviewMessage(lastMessage) {
    const strlen = 400;
    if (!lastMessage) {
        return '';
    }
    const str = String(lastMessage);
    return str.length > strlen
        ? '...' + str.substring(str.length - strlen)
        : str;
}

async function syncGroupChatsMetadata(db, stUser, groupId) {
    if (!groupId) return;
    const [grpRows] = await db.query(
        `SELECT group_id, active_chat_id, raw_group_json
         FROM chat_groups
         WHERE group_id = ? AND st_user = ? AND is_deleted = 0
         LIMIT 1`,
        [groupId, stUser],
    );
    if (grpRows.length === 0) return;

    const [sessionRows] = await db.query(
        `SELECT chat_name
         FROM chat_sessions
         WHERE owner_type = 'group' AND owner_key = ? AND st_user = ? AND is_deleted = 0
         ORDER BY last_mes_at DESC, updated_at DESC`,
        [groupId, stUser],
    );
    const liveChats = [...new Set(sessionRows.map(r => String(r.chat_name || '').trim()).filter(Boolean))];

    let raw = {};
    if (grpRows[0].raw_group_json) {
        try { raw = JSON.parse(grpRows[0].raw_group_json) || {}; } catch { raw = {}; }
    }
    raw.chats = liveChats;

    let activeChatId = grpRows[0].active_chat_id || raw.chat_id || null;
    if (liveChats.length > 0 && (!activeChatId || !liveChats.includes(activeChatId))) {
        activeChatId = liveChats[0];
    } else if (liveChats.length === 0) {
        activeChatId = null;
    }
    raw.chat_id = activeChatId;

    await db.query(
        `UPDATE chat_groups
         SET active_chat_id = ?, raw_group_json = ?
         WHERE group_id = ? AND st_user = ?`,
        [activeChatId, JSON.stringify(raw), groupId, stUser],
    );
}

function formatChatListItem(sessionRow, extraFields = {}, includeMetadata = false) {
    const item = {
        file_name: `${sessionRow.chat_name}.jsonl`,
        file_id: sessionRow.chat_name,
        chat_items: Number(sessionRow.message_count || 0),
        mes: sessionRow.last_message_preview || '[The message is empty]',
        last_mes: sessionRow.last_mes_at ? new Date(sessionRow.last_mes_at).toISOString() : new Date().toISOString(),
        file_size: formatBytesApprox(sessionRow.message_count),
        ...extraFields,
    };
    if (includeMetadata && sessionRow.chat_metadata_json) {
        try {
            const metaObj = JSON.parse(sessionRow.chat_metadata_json);
            item.metadata = metaObj?.chat_metadata || {};
        } catch {
            item.metadata = {};
        }
    }
    return item;
}

function serializeMessageForDb(obj, mesIndex) {
    const name = obj?.name !== undefined && obj?.name !== null ? String(obj.name).slice(0, 255) : null;
    const isUser = obj?.is_user ? 1 : 0;
    const isSystem = obj?.is_system ? 1 : 0;
    const sendDate = obj?.send_date !== undefined && obj?.send_date !== null ? String(obj.send_date).slice(0, 128) : null;
    const mes = String(obj?.mes ?? '');
    const swipesJson = Array.isArray(obj?.swipes) ? JSON.stringify(obj.swipes) : null;
    const swipeId = Number.isFinite(Number(obj?.swipe_id)) ? Number(obj.swipe_id) : 0;

    const extraEnvelope = {};
    if (obj && typeof obj === 'object') {
        for (const [k, v] of Object.entries(obj)) {
            if (k === 'name' || k === 'is_user' || k === 'is_system' || k === 'send_date' || k === 'mes' || k === 'swipes' || k === 'swipe_id') {
                continue;
            }
            extraEnvelope[k] = v;
        }
    }
    const extraJson = Object.keys(extraEnvelope).length > 0 ? JSON.stringify(extraEnvelope) : null;
    const msgHash = sha1(`${name ?? ''}|${isUser}|${isSystem}|${sendDate ?? ''}|${mes}|${swipesJson ?? ''}|${swipeId}|${extraJson ?? ''}`);

    return {
        mes_index: mesIndex,
        name,
        is_user: isUser,
        is_system: isSystem,
        send_date: sendDate,
        mes,
        swipes_json: swipesJson,
        swipe_id: swipeId,
        extra_json: extraJson,
        msg_hash: msgHash,
    };
}

async function upsertChatToDb(db, { ownerType, ownerKey, chatName, chatData, realmId = null, stUser = 'default-user' }) {
    let chatMetadataJson = null;
    let rawMessages = chatData;
    if (chatData.length > 0 && chatData[0] && typeof chatData[0] === 'object' && !('mes' in chatData[0])) {
        chatMetadataJson = JSON.stringify(chatData[0]);
        rawMessages = chatData.slice(1);
    }

    const serialized = rawMessages.map((m, idx) => serializeMessageForDb(m, idx));
    const lastNonSys = [...serialized].reverse().find(m => !m.is_system && m.mes) || serialized[serialized.length - 1];
    const lastPreview = lastNonSys ? String(lastNonSys.mes).replace(/[\r\n\t]+/g, ' ').trim().slice(0, 512) : null;
    const nowSql = parseSqlDateTime(new Date().toISOString());

    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();

        let sessionId = null;
        if (ownerType === 'group') {
            const [existing] = await conn.query(
                `SELECT session_id FROM chat_sessions WHERE st_user = ? AND owner_type = 'group' AND chat_name = ? LIMIT 1`,
                [stUser, chatName],
            );
            if (existing.length > 0) sessionId = existing[0].session_id;
        } else {
            const [existing] = await conn.query(
                `SELECT session_id FROM chat_sessions WHERE st_user = ? AND owner_type = 'character' AND owner_key = ? AND chat_name = ? LIMIT 1`,
                [stUser, ownerKey, chatName],
            );
            if (existing.length > 0) sessionId = existing[0].session_id;
        }
        if (!sessionId) {
            sessionId = makeSessionId(stUser, ownerType, ownerKey, chatName);
        }

        const sourceInstance = getNexcoreInstanceId();
        await conn.query(
            `INSERT INTO chat_sessions
             (session_id, st_user, source_instance, realm_id, owner_type, owner_key, chat_name, chat_metadata_json, message_count, last_message_preview, last_mes_at, is_deleted)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
             ON DUPLICATE KEY UPDATE
               st_user = VALUES(st_user),
               source_instance = COALESCE(VALUES(source_instance), source_instance),
               realm_id = COALESCE(VALUES(realm_id), realm_id),
               chat_metadata_json = COALESCE(VALUES(chat_metadata_json), chat_metadata_json),
               message_count = VALUES(message_count),
               last_message_preview = VALUES(last_message_preview),
               last_mes_at = VALUES(last_mes_at),
               is_deleted = 0`,
            [
                sessionId,
                stUser,
                sourceInstance,
                realmId,
                ownerType,
                ownerKey.slice(0, 255),
                chatName.slice(0, 255),
                chatMetadataJson,
                serialized.length,
                lastPreview,
                nowSql,
            ],
        );

        const [existingHashes] = await conn.query(
            `SELECT mes_index, msg_hash FROM chat_messages WHERE session_id = ?`,
            [sessionId],
        );
        const hashMap = new Map(existingHashes.map(r => [Number(r.mes_index), r.msg_hash]));
        const toUpsert = serialized.filter(m => hashMap.get(m.mes_index) !== m.msg_hash);

        const BATCH_SIZE = 200;
        for (let i = 0; i < toUpsert.length; i += BATCH_SIZE) {
            const chunk = toUpsert.slice(i, i + BATCH_SIZE);
            const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
            const params = [];
            for (const m of chunk) {
                params.push(
                    sessionId,
                    m.mes_index,
                    m.name,
                    m.is_user,
                    m.is_system,
                    m.send_date,
                    m.mes,
                    m.swipes_json,
                    m.swipe_id,
                    m.extra_json,
                    m.msg_hash,
                );
            }
            await conn.query(
                `INSERT INTO chat_messages
                 (session_id, mes_index, name, is_user, is_system, send_date, mes, swipes_json, swipe_id, extra_json, msg_hash)
                 VALUES ${placeholders}
                 ON DUPLICATE KEY UPDATE
                   name = VALUES(name),
                   is_user = VALUES(is_user),
                   is_system = VALUES(is_system),
                   send_date = VALUES(send_date),
                   mes = VALUES(mes),
                   swipes_json = VALUES(swipes_json),
                   swipe_id = VALUES(swipe_id),
                   extra_json = VALUES(extra_json),
                   msg_hash = VALUES(msg_hash)`,
                params,
            );
        }

        await conn.query('DELETE FROM chat_messages WHERE session_id = ? AND mes_index >= ?', [sessionId, serialized.length]);
        await conn.commit();
        return sessionId;
    } catch (err) {
        await conn.rollback();
        throw err;
    } finally {
        conn.release();
    }
}

export function attachDbChatInterceptors(app, getPool) {
    if (!app || globalThis.__lodgeLoreDbChatsAttached) return;
    globalThis.__lodgeLoreDbChatsAttached = true;

    const isEnabled = () => String(process.env.LORE_DB_CHATS ?? 'true').toLowerCase() !== 'false';

    const middleware = async (req, res, next) => {
        if (!isEnabled() || req.method !== 'POST') {
            return next();
        }
        const url = String(req.originalUrl || req.url || '').split('?')[0];
        if (!url.startsWith('/api/chats/') && url !== '/api/characters/chats' && !url.startsWith('/api/groups/')) {
            return next();
        }

        const db = getPool();
        const stUser = resolveStUser(req);
        try {
            // 1. Character chat listing (/api/characters/chats)
            if (url === '/api/characters/chats') {
                const ownerKey = stripPng(req.body?.avatar_url);
                if (!ownerKey) return res.status(400).send({ error: true });
                const [rows] = await db.query(
                    `SELECT session_id, owner_key, chat_name, chat_metadata_json, message_count, last_message_preview, last_mes_at
                     FROM chat_sessions
                     WHERE owner_type = 'character' AND owner_key = ? AND st_user = ? AND is_deleted = 0
                     ORDER BY last_mes_at DESC, updated_at DESC`,
                    [ownerKey, stUser],
                );
                if (req.body?.simple) {
                    return res.send(rows.map(r => ({ file_name: `${r.chat_name}.jsonl`, file_id: r.chat_name })));
                }
                return res.send(rows.map(r => formatChatListItem(r, {}, Boolean(req.body?.metadata))));
            }

            // 2. Character chat get / list (/api/chats/get)
            if (url === '/api/chats/get') {
                const ownerKey = stripPng(req.body?.avatar_url);
                if (!ownerKey) return res.status(400).send({ error: true });

                if (!req.body?.file_name) {
                    const [rows] = await db.query(
                        `SELECT session_id, owner_key, chat_name, chat_metadata_json, message_count, last_message_preview, last_mes_at
                         FROM chat_sessions
                         WHERE owner_type = 'character' AND owner_key = ? AND st_user = ? AND is_deleted = 0
                         ORDER BY last_mes_at DESC, updated_at DESC`,
                        [ownerKey, stUser],
                    );
                    return res.send(rows.map(r => formatChatListItem(r, {}, Boolean(req.body?.metadata))));
                }

                const chatName = stripJsonl(req.body.file_name);
                const [sessions] = await db.query(
                    `SELECT session_id, owner_key, chat_name, chat_metadata_json
                     FROM chat_sessions
                     WHERE owner_type = 'character' AND owner_key = ? AND chat_name = ? AND st_user = ? AND is_deleted = 0
                     LIMIT 1`,
                    [ownerKey, chatName, stUser],
                );
                if (sessions.length === 0) {
                    return next();
                }
                const session = sessions[0];
                const [msgs] = await db.query(
                    `SELECT mes_index, name, is_user, is_system, send_date, mes, swipes_json, swipe_id, extra_json
                     FROM chat_messages
                     WHERE session_id = ?
                     ORDER BY mes_index ASC`,
                    [session.session_id],
                );
                return res.send(reconstructChatArray(session, msgs));
            }

            // 3. Character chat save (/api/chats/save) - zero .jsonl disk writes
            if (url === '/api/chats/save') {
                const ownerKey = stripPng(req.body?.avatar_url);
                const chatName = stripJsonl(req.body?.file_name);
                const chatData = req.body?.chat;
                if (!ownerKey || !chatName || !Array.isArray(chatData)) {
                    return res.status(400).send({ error: 'Invalid chat save payload' });
                }
                await upsertChatToDb(db, { ownerType: 'character', ownerKey, chatName, chatData, stUser });
                return res.send({ ok: true, result: 'ok' });
            }

            // 4. Character chat delete (/api/chats/delete)
            if (url === '/api/chats/delete') {
                const ownerKey = stripPng(req.body?.avatar_url);
                const chatName = stripJsonl(req.body?.chatfile);
                if (!ownerKey || !chatName) return res.sendStatus(400);
                await db.query(
                    `UPDATE chat_sessions SET is_deleted = 1
                     WHERE owner_type = 'character' AND owner_key = ? AND chat_name = ? AND st_user = ?`,
                    [ownerKey, chatName, stUser],
                );
                return res.send({ ok: true });
            }

            // 5. Chat rename (/api/chats/rename)
            if (url === '/api/chats/rename') {
                const origName = stripJsonl(req.body?.original_file);
                const newName = stripJsonl(req.body?.renamed_file);
                if (!origName || !newName) return res.sendStatus(400);
                if (req.body?.is_group) {
                    await db.query(
                        `UPDATE chat_sessions SET chat_name = ? WHERE owner_type = 'group' AND chat_name = ? AND st_user = ? AND is_deleted = 0`,
                        [newName, origName, stUser],
                    );
                } else {
                    const ownerKey = stripPng(req.body?.avatar_url);
                    await db.query(
                        `UPDATE chat_sessions SET chat_name = ? WHERE owner_type = 'character' AND owner_key = ? AND chat_name = ? AND st_user = ? AND is_deleted = 0`,
                        [newName, ownerKey, origName, stUser],
                    );
                }
                return res.send({ ok: true, sanitizedFileName: path.parse(newName).name });
            }

            // 6. Recent chats (/api/chats/recent)
            if (url === '/api/chats/recent') {
                const max = Math.min(200, Math.max(1, parseInt(req.body?.max ?? 25, 10) || 25));
                const [rows] = await db.query(
                    `SELECT session_id, owner_type, owner_key, chat_name, chat_metadata_json, message_count, last_message_preview, last_mes_at
                     FROM chat_sessions
                     WHERE st_user = ? AND is_deleted = 0
                     ORDER BY last_mes_at DESC, updated_at DESC
                     LIMIT ?`,
                    [stUser, max],
                );
                const out = rows.map(r => formatChatListItem(
                    r,
                    r.owner_type === 'group' ? { group: r.owner_key } : { avatar: `${r.owner_key}.png` },
                    Boolean(req.body?.metadata),
                ));
                return res.send(out);
            }

            // 7. Group definitions (/api/groups/all, /create, /edit, /delete)
            if (url === '/api/groups/all') {
                const [rows] = await db.query(
                    `SELECT group_id, name, avatar_url, members_json, allow_self_responses, activation_strategy, active_chat_id, raw_group_json, updated_at
                     FROM chat_groups
                     WHERE st_user = ? AND is_deleted = 0
                     ORDER BY updated_at DESC`,
                    [stUser],
                );
                const [groupSessions] = await db.query(
                    `SELECT owner_key, chat_name
                     FROM chat_sessions
                     WHERE owner_type = 'group' AND st_user = ? AND is_deleted = 0
                     ORDER BY last_mes_at DESC, updated_at DESC`,
                    [stUser],
                );
                const chatsByGroup = new Map();
                for (const sr of groupSessions) {
                    const key = String(sr.owner_key || '').trim();
                    const cName = String(sr.chat_name || '').trim();
                    if (!key || !cName) continue;
                    if (!chatsByGroup.has(key)) chatsByGroup.set(key, []);
                    const list = chatsByGroup.get(key);
                    if (!list.includes(cName)) list.push(cName);
                }

                const groups = rows.map((r) => {
                    let g = {};
                    if (r.raw_group_json) {
                        try { g = JSON.parse(r.raw_group_json) || {}; } catch { g = {}; }
                    }
                    let members = [];
                    try { members = JSON.parse(r.members_json || '[]'); } catch { members = []; }
                    const ts = r.updated_at ? new Date(r.updated_at).getTime() : Date.now();
                    const dbChats = chatsByGroup.get(r.group_id) || [];
                    const rawChats = Array.isArray(g.chats) ? g.chats : [];
                    const mergedChats = dbChats.length > 0 ? dbChats : rawChats;
                    const resolvedChatId = (r.active_chat_id && (mergedChats.length === 0 || mergedChats.includes(r.active_chat_id)))
                        ? r.active_chat_id
                        : (g.chat_id && mergedChats.includes(g.chat_id) ? g.chat_id : (mergedChats[0] || r.active_chat_id || g.chat_id));
                    return {
                        ...g,
                        id: r.group_id,
                        name: r.name,
                        avatar_url: r.avatar_url ?? g.avatar_url ?? 'img/ai4.png',
                        members,
                        allow_self_responses: Boolean(r.allow_self_responses),
                        activation_strategy: Number(r.activation_strategy ?? 0),
                        chats: mergedChats,
                        chat_id: resolvedChatId,
                        date_last_chat: g.date_last_chat || ts,
                    };
                });
                return res.send(groups);
            }

            if (url === '/api/groups/create') {
                const id = String(req.body?.id || Date.now());
                const groupMetadata = {
                    id,
                    name: req.body?.name ?? 'New Group',
                    members: req.body?.members ?? [],
                    avatar_url: req.body?.avatar_url,
                    allow_self_responses: !!req.body?.allow_self_responses,
                    activation_strategy: req.body?.activation_strategy ?? 0,
                    generation_mode: req.body?.generation_mode ?? 0,
                    disabled_members: req.body?.disabled_members ?? [],
                    fav: req.body?.fav,
                    chat_id: req.body?.chat_id ?? id,
                    chats: req.body?.chats ?? [id],
                    auto_mode_delay: req.body?.auto_mode_delay ?? 5,
                    generation_mode_join_prefix: req.body?.generation_mode_join_prefix ?? '',
                    generation_mode_join_suffix: req.body?.generation_mode_join_suffix ?? '',
                };
                await db.query(
                    `INSERT INTO chat_groups
                     (group_id, st_user, name, avatar_url, members_json, allow_self_responses, activation_strategy, active_chat_id, raw_group_json, is_deleted)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
                     ON DUPLICATE KEY UPDATE
                       st_user = VALUES(st_user),
                       name = VALUES(name),
                       avatar_url = VALUES(avatar_url),
                       members_json = VALUES(members_json),
                       allow_self_responses = VALUES(allow_self_responses),
                       activation_strategy = VALUES(activation_strategy),
                       active_chat_id = VALUES(active_chat_id),
                       raw_group_json = VALUES(raw_group_json),
                       is_deleted = 0`,
                    [
                        id,
                        stUser,
                        String(groupMetadata.name).slice(0, 255),
                        groupMetadata.avatar_url ? String(groupMetadata.avatar_url).slice(0, 512) : null,
                        JSON.stringify(groupMetadata.members),
                        groupMetadata.allow_self_responses ? 1 : 0,
                        Number(groupMetadata.activation_strategy || 0),
                        groupMetadata.chat_id ? String(groupMetadata.chat_id).slice(0, 255) : null,
                        JSON.stringify(groupMetadata),
                    ],
                );
                return res.send(groupMetadata);
            }

            if (url === '/api/groups/edit') {
                const id = String(req.body?.id || '').trim();
                if (!id) return res.sendStatus(400);
                await db.query(
                    `INSERT INTO chat_groups
                     (group_id, st_user, name, avatar_url, members_json, allow_self_responses, activation_strategy, active_chat_id, raw_group_json, is_deleted)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
                     ON DUPLICATE KEY UPDATE
                       st_user = VALUES(st_user),
                       name = VALUES(name),
                       avatar_url = VALUES(avatar_url),
                       members_json = VALUES(members_json),
                       allow_self_responses = VALUES(allow_self_responses),
                       activation_strategy = VALUES(activation_strategy),
                       active_chat_id = VALUES(active_chat_id),
                       raw_group_json = VALUES(raw_group_json),
                       is_deleted = 0`,
                    [
                        id,
                        stUser,
                        String(req.body?.name || id).slice(0, 255),
                        req.body?.avatar_url ? String(req.body.avatar_url).slice(0, 512) : null,
                        JSON.stringify(Array.isArray(req.body?.members) ? req.body.members : []),
                        req.body?.allow_self_responses ? 1 : 0,
                        Number(req.body?.activation_strategy || 0),
                        req.body?.chat_id ? String(req.body.chat_id).slice(0, 255) : null,
                        JSON.stringify(req.body),
                    ],
                );
                return res.send({ ok: true });
            }

            if (url === '/api/groups/delete') {
                const id = String(req.body?.id || '').trim();
                if (!id) return res.sendStatus(400);
                await db.query(`UPDATE chat_groups SET is_deleted = 1 WHERE group_id = ? AND st_user = ?`, [id, stUser]);
                await db.query(`UPDATE chat_sessions SET is_deleted = 1 WHERE owner_type = 'group' AND owner_key = ? AND st_user = ?`, [id, stUser]);
                return res.send({ ok: true });
            }

            // 8. Group chat get / info / save / delete
            if (url === '/api/chats/group/get') {
                const chatName = stripJsonl(req.body?.id);
                if (!chatName) return res.sendStatus(400);
                const [sessions] = await db.query(
                    `SELECT session_id, owner_key, chat_name, chat_metadata_json
                     FROM chat_sessions
                     WHERE owner_type = 'group' AND chat_name = ? AND st_user = ? AND is_deleted = 0
                     LIMIT 1`,
                    [chatName, stUser],
                );
                if (sessions.length === 0) {
                    return next();
                }
                const session = sessions[0];
                const [msgs] = await db.query(
                    `SELECT mes_index, name, is_user, is_system, send_date, mes, swipes_json, swipe_id, extra_json
                     FROM chat_messages
                     WHERE session_id = ?
                     ORDER BY mes_index ASC`,
                    [session.session_id],
                );
                return res.send(reconstructChatArray(session, msgs));
            }

            if (url === '/api/chats/group/info') {
                const chatName = stripJsonl(req.body?.id);
                if (!chatName) return res.sendStatus(400);
                const [sessions] = await db.query(
                    `SELECT session_id, owner_key, chat_name, chat_metadata_json, message_count, last_message_preview, last_mes_at
                     FROM chat_sessions
                     WHERE owner_type = 'group' AND chat_name = ? AND st_user = ? AND is_deleted = 0
                     LIMIT 1`,
                    [chatName, stUser],
                );
                if (sessions.length === 0) {
                    return next();
                }
                return res.send(formatChatListItem(sessions[0]));
            }

            if (url === '/api/chats/search') {
                const queryStr = String(req.body?.query || '').trim();
                const groupId = String(req.body?.group_id || '').trim();
                const avatarUrl = String(req.body?.avatar_url || '').trim();
                const fragments = queryStr ? queryStr.toLowerCase().split(/\s+/).filter(Boolean) : [];
                const hasTextMatch = (textArray) => {
                    if (fragments.length === 0) return true;
                    return fragments.every(fragment => textArray.some(t => String(t ?? '').toLowerCase().includes(fragment)));
                };

                let sessions = [];
                if (groupId) {
                    let rawChats = [];
                    const [grpRows] = await db.query(
                        `SELECT raw_group_json FROM chat_groups WHERE group_id = ? AND st_user = ? AND is_deleted = 0 LIMIT 1`,
                        [groupId, stUser],
                    );
                    if (grpRows.length > 0 && grpRows[0].raw_group_json) {
                        try {
                            const parsed = JSON.parse(grpRows[0].raw_group_json);
                            if (Array.isArray(parsed?.chats)) {
                                rawChats = parsed.chats.map(c => stripJsonl(c)).filter(Boolean);
                            }
                        } catch { /* ignore */ }
                    }

                    if (rawChats.length > 0) {
                        const placeholders = rawChats.map(() => '?').join(', ');
                        const [rows] = await db.query(
                            `SELECT session_id, owner_key, chat_name, chat_metadata_json, message_count, last_message_preview, last_mes_at
                             FROM chat_sessions
                             WHERE owner_type = 'group' AND st_user = ? AND is_deleted = 0
                               AND (owner_key = ? OR chat_name IN (${placeholders}))
                             ORDER BY last_mes_at DESC, updated_at DESC`,
                            [stUser, groupId, ...rawChats],
                        );
                        sessions = rows;
                    } else {
                        const [rows] = await db.query(
                            `SELECT session_id, owner_key, chat_name, chat_metadata_json, message_count, last_message_preview, last_mes_at
                             FROM chat_sessions
                             WHERE owner_type = 'group' AND owner_key = ? AND st_user = ? AND is_deleted = 0
                             ORDER BY last_mes_at DESC, updated_at DESC`,
                            [groupId, stUser],
                        );
                        sessions = rows;
                    }
                } else if (avatarUrl) {
                    const ownerKey = stripPng(avatarUrl);
                    const [rows] = await db.query(
                        `SELECT session_id, owner_key, chat_name, chat_metadata_json, message_count, last_message_preview, last_mes_at
                         FROM chat_sessions
                         WHERE owner_type = 'character' AND owner_key = ? AND st_user = ? AND is_deleted = 0
                         ORDER BY last_mes_at DESC, updated_at DESC`,
                        [ownerKey, stUser],
                    );
                    sessions = rows;
                } else {
                    return res.send([]);
                }

                const results = [];
                for (const s of sessions) {
                    let matched = fragments.length === 0 || hasTextMatch([s.chat_name, s.last_message_preview]);
                    if (!matched && Number(s.message_count || 0) > 0) {
                        const [msgRows] = await db.query(
                            `SELECT mes FROM chat_messages WHERE session_id = ?`,
                            [s.session_id],
                        );
                        matched = hasTextMatch([s.chat_name, ...msgRows.map(m => m.mes)]);
                    }
                    if (!matched) continue;
                    const msgCount = Number(s.message_count || 0);
                    results.push({
                        file_name: s.chat_name,
                        file_size: formatBytesApprox(msgCount),
                        message_count: msgCount,
                        last_mes: s.last_mes_at ? new Date(s.last_mes_at).toISOString() : new Date().toISOString(),
                        preview_message: getPreviewMessage(s.last_message_preview || '[The message is empty]'),
                    });
                }
                return res.send(results);
            }

            if (url === '/api/chats/export') {
                const rawFile = req.body?.file || req.body?.file_name;
                const isGroup = Boolean(req.body?.is_group);
                const ownerKey = stripPng(req.body?.avatar_url);
                const chatName = stripJsonl(rawFile);
                if (!chatName || (!ownerKey && !isGroup)) {
                    return res.sendStatus(400);
                }

                let sessions = [];
                if (isGroup) {
                    const [rows] = await db.query(
                        `SELECT session_id, owner_key, chat_name, chat_metadata_json
                         FROM chat_sessions
                         WHERE owner_type = 'group' AND chat_name = ? AND st_user = ? AND is_deleted = 0
                         LIMIT 1`,
                        [chatName, stUser],
                    );
                    sessions = rows;
                } else {
                    const [rows] = await db.query(
                        `SELECT session_id, owner_key, chat_name, chat_metadata_json
                         FROM chat_sessions
                         WHERE owner_type = 'character' AND owner_key = ? AND chat_name = ? AND st_user = ? AND is_deleted = 0
                         LIMIT 1`,
                        [ownerKey, chatName, stUser],
                    );
                    sessions = rows;
                }

                if (sessions.length === 0) {
                    return next();
                }

                const session = sessions[0];
                const [msgs] = await db.query(
                    `SELECT mes_index, name, is_user, is_system, send_date, mes, swipes_json, swipe_id, extra_json
                     FROM chat_messages
                     WHERE session_id = ?
                     ORDER BY mes_index ASC`,
                    [session.session_id],
                );

                const chatArray = reconstructChatArray(session, msgs);
                const format = String(req.body?.format || req.body?.export_format || 'jsonl').toLowerCase();
                const exportfilename = req.body?.exportfilename || `${chatName}.${format === 'txt' ? 'txt' : 'jsonl'}`;

                if (format === 'jsonl') {
                    const rawJsonl = chatArray.map(obj => JSON.stringify(obj)).join('\n');
                    return res.status(200).json({
                        message: `Chat saved to ${exportfilename}`,
                        result: rawJsonl,
                    });
                }

                let buffer = '';
                for (let i = 1; i < chatArray.length; i++) {
                    const data = chatArray[i];
                    if (!data || data.is_system) continue;
                    if (data.mes || data?.extra?.display_text) {
                        const name = data.name ?? '';
                        const message = String(data?.extra?.display_text || data?.mes || '').replace(/\r?\n/g, '\n');
                        buffer += `${name}: ${message}\n\n`;
                    }
                }
                return res.status(200).json({
                    message: `Chat saved to ${exportfilename}`,
                    result: buffer,
                });
            }

            if (url === '/api/chats/group/save') {
                const chatName = stripJsonl(req.body?.id);
                const chatData = req.body?.chat;
                if (!chatName || !Array.isArray(chatData)) {
                    return res.status(400).send({ error: 'Invalid group chat save payload' });
                }
                let ownerKey = chatName;
                const [grpRows] = await db.query(
                    `SELECT group_id FROM chat_groups
                     WHERE st_user = ? AND is_deleted = 0 AND (active_chat_id = ? OR JSON_CONTAINS(raw_group_json, JSON_QUOTE(?), '$.chats'))
                     LIMIT 1`,
                    [stUser, chatName, chatName],
                );
                if (grpRows.length > 0) {
                    ownerKey = grpRows[0].group_id;
                } else {
                    const [existingSession] = await db.query(
                        `SELECT owner_key FROM chat_sessions
                         WHERE owner_type = 'group' AND chat_name = ? AND st_user = ? AND is_deleted = 0
                         LIMIT 1`,
                        [chatName, stUser],
                    );
                    if (existingSession.length > 0 && existingSession[0].owner_key) {
                        ownerKey = existingSession[0].owner_key;
                    }
                }
                await upsertChatToDb(db, { ownerType: 'group', ownerKey, chatName, chatData, stUser });
                if (ownerKey !== chatName) {
                    await syncGroupChatsMetadata(db, stUser, ownerKey);
                }
                return res.send({ ok: true, result: 'ok' });
            }

            if (url === '/api/chats/group/delete') {
                const chatName = stripJsonl(req.body?.id);
                if (!chatName) return res.sendStatus(400);
                const [affected] = await db.query(
                    `SELECT DISTINCT owner_key FROM chat_sessions WHERE owner_type = 'group' AND chat_name = ? AND st_user = ? AND is_deleted = 0`,
                    [chatName, stUser],
                );
                await db.query(
                    `UPDATE chat_sessions SET is_deleted = 1 WHERE owner_type = 'group' AND chat_name = ? AND st_user = ?`,
                    [chatName, stUser],
                );
                for (const row of affected) {
                    if (row.owner_key && row.owner_key !== chatName) {
                        await syncGroupChatsMetadata(db, stUser, row.owner_key);
                    }
                }
                return res.send({ ok: true });
            }

            return next();
        } catch (err) {
            console.error(`[nexcore] DB chat interceptor error (${url}):`, err);
            return res.status(500).send({ error: err.message });
        }
    };

    app.use(middleware);
    const stack = app._router?.stack;
    if (Array.isArray(stack) && stack.length > 1) {
        const newLayer = stack[stack.length - 1];
        const targetIdx = stack.findIndex((l) => {
            const s = l?.regexp ? String(l.regexp) : '';
            return s.includes('chats') || s.includes('characters') || s.includes('groups');
        });
        if (targetIdx >= 0 && targetIdx < stack.length - 1) {
            stack.pop();
            stack.splice(targetIdx, 0, newLayer);
        }
    }
    console.log('[nexcore] MariaDB chat & group Express interceptors armed (LORE_DB_CHATS=' + (isEnabled() ? 'true' : 'false') + ')');
}

export function registerAdminTransferRoutes(router, getPool) {
    const envRoots = String(process.env.NEXCORE_TRANSFER_DATA_ROOTS || '')
        .split(path.delimiter)
        .map(s => s.trim())
        .filter(Boolean);
    const DATA_ROOTS = [...new Set([path.resolve(process.cwd(), 'data'), ...envRoots])];
    const SKIP_DIRS = new Set(['Backups', 'world-data']);

    const listDiskUsers = () => {
        const set = new Set();
        for (const root of DATA_ROOTS) {
            if (!fs.existsSync(root)) continue;
            for (const d of fs.readdirSync(root, { withFileTypes: true })) {
                if (!d.isDirectory() || d.name.startsWith('_') || SKIP_DIRS.has(d.name)) continue;
                set.add(d.name);
            }
        }
        return set;
    };

    router.get('/admin/users', async (req, res) => {
        try {
            const db = getPool();
            const currentUser = resolveStUser(req);
            const allUsers = listDiskUsers();

            const [grpCounts] = await db.query(
                `SELECT st_user, COUNT(*) AS group_count FROM chat_groups WHERE is_deleted = 0 GROUP BY st_user`,
            );
            const [sessCounts] = await db.query(
                `SELECT st_user, COUNT(*) AS session_count, COALESCE(SUM(message_count), 0) AS message_count
                 FROM chat_sessions WHERE is_deleted = 0 GROUP BY st_user`,
            );

            const statsMap = new Map();
            const ensure = (u) => {
                if (!statsMap.has(u)) {
                    statsMap.set(u, { handle: u, group_count: 0, session_count: 0, message_count: 0 });
                }
                return statsMap.get(u);
            };
            for (const u of allUsers) ensure(u);
            for (const r of grpCounts) ensure(r.st_user).group_count = Number(r.group_count || 0);
            for (const r of sessCounts) {
                const entry = ensure(r.st_user);
                entry.session_count = Number(r.session_count || 0);
                entry.message_count = Number(r.message_count || 0);
            }

            const users = Array.from(statsMap.values()).sort((a, b) => a.handle.localeCompare(b.handle));
            res.json({ ok: true, currentUser, users });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/admin/groups', async (req, res) => {
        try {
            const db = getPool();
            const stUser = String(req.query.st_user || '').trim();
            const params = [];
            const whereUser = stUser ? 'AND cg.st_user = ?' : '';
            if (stUser) params.push(stUser);

            const [rows] = await db.query(
                `SELECT
                   cg.group_id,
                   cg.st_user,
                   cg.realm_id,
                   COALESCE(r.realm_name COLLATE utf8mb4_unicode_ci, cg.realm_id, 'Unassigned') AS realm_name,
                   cg.name,
                   cg.members_json,
                   cg.active_chat_id,
                   COUNT(cs.session_id) AS session_count,
                   COALESCE(SUM(cs.message_count), 0) AS total_messages,
                   MAX(cs.last_mes_at) AS last_mes_at
                 FROM chat_groups cg
                 LEFT JOIN realms r ON CAST(r.realm_id AS CHAR) COLLATE utf8mb4_unicode_ci = cg.realm_id
                 LEFT JOIN chat_sessions cs
                   ON cs.owner_type = 'group'
                  AND cs.is_deleted = 0
                  AND (cs.owner_key = cg.group_id OR cs.chat_name = cg.active_chat_id)
                 WHERE cg.is_deleted = 0 ${whereUser}
                 GROUP BY cg.group_id, cg.st_user, cg.realm_id, realm_name, cg.name, cg.members_json, cg.active_chat_id
                 ORDER BY last_mes_at DESC, cg.name ASC`,
                params,
            );

            res.json({ ok: true, groups: rows });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/admin/transfer-audit', async (_req, res) => {
        try {
            const db = getPool();
            const [rows] = await db.query(
                `SELECT id, transferred_at, group_id, group_name, from_user, to_user, sessions_moved, messages_moved
                 FROM chat_transfer_audit
                 ORDER BY transferred_at DESC, id DESC
                 LIMIT 25`,
            );
            res.json({ ok: true, audit: rows });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/admin/transfer-groups', async (req, res) => {
        const db = getPool();
        const groupIds = Array.isArray(req.body?.groupIds)
            ? req.body.groupIds.map(x => String(x).trim()).filter(Boolean)
            : [];
        const fromUser = String(req.body?.fromUser || '').trim();
        const toUser = String(req.body?.toUser || '').trim();
        const newRealmId = req.body?.newRealmId !== undefined && req.body?.newRealmId !== null && String(req.body.newRealmId).trim() !== ''
            ? String(req.body.newRealmId).trim()
            : null;
        const removeFromSourceDisk = Boolean(req.body?.removeFromSourceDisk);

        if (groupIds.length === 0 || !toUser) {
            return res.status(400).json({ ok: false, error: 'groupIds and toUser are required.' });
        }

        const conn = await db.getConnection();
        const results = [];
        try {
            await conn.beginTransaction();

            for (const gid of groupIds) {
                const [grpRows] = await conn.query(
                    `SELECT group_id, name, st_user, avatar_url, active_chat_id, raw_group_json
                     FROM chat_groups
                     WHERE group_id = ? AND is_deleted = 0
                     LIMIT 1`,
                    [gid],
                );
                if (grpRows.length === 0) continue;
                const grp = grpRows[0];
                const actualFrom = fromUser || grp.st_user;

                if (newRealmId !== null) {
                    await conn.query(
                        `UPDATE chat_groups SET st_user = ?, realm_id = ? WHERE group_id = ?`,
                        [toUser, newRealmId, gid],
                    );
                } else {
                    await conn.query(
                        `UPDATE chat_groups SET st_user = ? WHERE group_id = ?`,
                        [toUser, gid],
                    );
                }

                // Collect all linked chat IDs from raw_group_json
                const chatNames = new Set();
                if (grp.active_chat_id) chatNames.add(String(grp.active_chat_id));
                if (grp.raw_group_json) {
                    try {
                        const raw = JSON.parse(grp.raw_group_json);
                        if (Array.isArray(raw?.chats)) raw.chats.forEach(c => chatNames.add(String(c)));
                    } catch { /* ignore */ }
                }

                const chatNameList = Array.from(chatNames);
                const whereOr = chatNameList.length > 0
                    ? `(owner_key = ? OR chat_name IN (${chatNameList.map(() => '?').join(',')}))`
                    : `owner_key = ?`;
                const matchParams = chatNameList.length > 0 ? [gid, ...chatNameList] : [gid];

                const [[sessStats]] = await conn.query(
                    `SELECT COUNT(*) AS sessions_moved, COALESCE(SUM(message_count), 0) AS messages_moved
                     FROM chat_sessions
                     WHERE owner_type = 'group' AND is_deleted = 0 AND ${whereOr}`,
                    matchParams,
                );

                if (newRealmId !== null) {
                    await conn.query(
                        `UPDATE chat_sessions SET st_user = ?, realm_id = ?
                         WHERE owner_type = 'group' AND ${whereOr}`,
                        [toUser, newRealmId, ...matchParams],
                    );
                } else {
                    await conn.query(
                        `UPDATE chat_sessions SET st_user = ?
                         WHERE owner_type = 'group' AND ${whereOr}`,
                        [toUser, ...matchParams],
                    );
                }

                const sessionsMoved = Number(sessStats?.sessions_moved || 0);
                const messagesMoved = Number(sessStats?.messages_moved || 0);

                await conn.query(
                    `INSERT INTO chat_transfer_audit (group_id, group_name, from_user, to_user, sessions_moved, messages_moved)
                     VALUES (?, ?, ?, ?, ?, ?)`,
                    [gid, grp.name, actualFrom, toUser, sessionsMoved, messagesMoved],
                );

                results.push({
                    group_id: gid,
                    name: grp.name,
                    from_user: actualFrom,
                    to_user: toUser,
                    sessions_moved: sessionsMoved,
                    messages_moved: messagesMoved,
                    avatar_url: grp.avatar_url || '',
                });
            }

            await conn.commit();
        } catch (err) {
            await conn.rollback();
            return res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }

        // Disk definition & custom avatar sync across :8011 and :8012 data dirs
        let diskFilesCopied = 0;
        let diskFilesRemoved = 0;
        for (const r of results) {
            for (const root of DATA_ROOTS) {
                const srcGroupJson = path.join(root, r.from_user, 'groups', `${r.group_id}.json`);
                const dstGroupsDir = path.join(root, r.to_user, 'groups');
                const dstGroupJson = path.join(dstGroupsDir, `${r.group_id}.json`);
                if (fs.existsSync(srcGroupJson) && path.resolve(srcGroupJson) !== path.resolve(dstGroupJson)) {
                    try {
                        fs.mkdirSync(dstGroupsDir, { recursive: true });
                        fs.copyFileSync(srcGroupJson, dstGroupJson);
                        diskFilesCopied++;
                        if (removeFromSourceDisk) {
                            fs.unlinkSync(srcGroupJson);
                            diskFilesRemoved++;
                        }
                    } catch (e) {
                        console.warn(`[nexcore] Disk group JSON sync warn (${r.group_id}):`, e.message);
                    }
                }

                // Copy custom User Avatar if referenced
                if (r.avatar_url && r.avatar_url.includes('User Avatars')) {
                    const fileName = path.basename(r.avatar_url.split('?')[0]);
                    const srcAvatar = path.join(root, r.from_user, 'User Avatars', fileName);
                    const dstAvatarDir = path.join(root, r.to_user, 'User Avatars');
                    const dstAvatar = path.join(dstAvatarDir, fileName);
                    if (fs.existsSync(srcAvatar) && !fs.existsSync(dstAvatar)) {
                        try {
                            fs.mkdirSync(dstAvatarDir, { recursive: true });
                            fs.copyFileSync(srcAvatar, dstAvatar);
                        } catch { /* ignore */ }
                    }
                }
            }
        }

        const totalSessions = results.reduce((acc, r) => acc + r.sessions_moved, 0);
        const totalMessages = results.reduce((acc, r) => acc + r.messages_moved, 0);
        console.log(`[nexcore] Transferred ${results.length} group(s) (${totalSessions} sessions, ${totalMessages} msgs) -> ${toUser} (disk copied=${diskFilesCopied}, removed=${diskFilesRemoved})`);

        res.json({
            ok: true,
            transferredCount: results.length,
            totalSessions,
            totalMessages,
            diskFilesCopied,
            diskFilesRemoved,
            results,
        });
    });

    router.get('/admin/chats', async (req, res) => {
        try {
            const db = getPool();
            const stUser = String(req.query.st_user || '').trim();
            const typeFilter = String(req.query.type || 'all').trim().toLowerCase();
            const items = [];

            if (typeFilter === 'all' || typeFilter === 'group') {
                const params = [];
                const whereUser = stUser ? 'AND cg.st_user = ?' : '';
                if (stUser) params.push(stUser);

                const [grpRows] = await db.query(
                    `SELECT
                       cg.group_id,
                       cg.st_user,
                       cg.realm_id,
                       COALESCE(r.realm_name COLLATE utf8mb4_unicode_ci, cg.realm_id, 'Unassigned') AS realm_name,
                       cg.name,
                       cg.members_json,
                       cg.active_chat_id,
                       COUNT(cs.session_id) AS session_count,
                       COALESCE(SUM(cs.message_count), 0) AS message_count,
                       MAX(cs.last_message_preview) AS last_message_preview,
                       MAX(cs.last_mes_at) AS last_mes_at
                     FROM chat_groups cg
                     LEFT JOIN realms r ON CAST(r.realm_id AS CHAR) COLLATE utf8mb4_unicode_ci = cg.realm_id
                     LEFT JOIN chat_sessions cs
                       ON cs.owner_type = 'group'
                      AND cs.is_deleted = 0
                      AND (cs.owner_key = cg.group_id OR cs.chat_name = cg.active_chat_id)
                     WHERE cg.is_deleted = 0 ${whereUser}
                     GROUP BY cg.group_id, cg.st_user, cg.realm_id, realm_name, cg.name, cg.members_json, cg.active_chat_id`,
                    params,
                );
                for (const g of grpRows) {
                    items.push({
                        id: g.group_id,
                        group_id: g.group_id,
                        session_id: null,
                        owner_type: 'group',
                        owner_key: g.group_id,
                        chat_name: g.name,
                        st_user: g.st_user,
                        realm_id: g.realm_id,
                        realm_name: g.realm_name,
                        members_json: g.members_json,
                        session_count: Number(g.session_count || 0),
                        message_count: Number(g.message_count || 0),
                        last_message_preview: g.last_message_preview || '',
                        last_mes_at: g.last_mes_at,
                    });
                }
            }

            if (typeFilter === 'all' || typeFilter === 'character') {
                const params = [];
                const whereUser = stUser ? 'AND cs.st_user = ?' : '';
                if (stUser) params.push(stUser);

                const [charRows] = await db.query(
                    `SELECT
                       cs.session_id,
                       cs.st_user,
                       cs.realm_id,
                       COALESCE(r.realm_name COLLATE utf8mb4_unicode_ci, cs.realm_id, 'Unassigned') AS realm_name,
                       cs.owner_key,
                       cs.chat_name,
                       cs.message_count,
                       cs.last_message_preview,
                       cs.last_mes_at
                     FROM chat_sessions cs
                     LEFT JOIN realms r ON CAST(r.realm_id AS CHAR) COLLATE utf8mb4_unicode_ci = cs.realm_id
                     WHERE cs.owner_type = 'character' AND cs.is_deleted = 0 ${whereUser}`,
                    params,
                );
                for (const c of charRows) {
                    items.push({
                        id: c.session_id,
                        group_id: null,
                        session_id: c.session_id,
                        owner_type: 'character',
                        owner_key: c.owner_key,
                        chat_name: c.chat_name,
                        st_user: c.st_user,
                        realm_id: c.realm_id,
                        realm_name: c.realm_name,
                        members_json: JSON.stringify([c.owner_key]),
                        session_count: 1,
                        message_count: Number(c.message_count || 0),
                        last_message_preview: c.last_message_preview || '',
                        last_mes_at: c.last_mes_at,
                    });
                }
            }

            items.sort((a, b) => {
                const ta = a.last_mes_at ? new Date(a.last_mes_at).getTime() : 0;
                const tb = b.last_mes_at ? new Date(b.last_mes_at).getTime() : 0;
                return tb - ta;
            });

            res.json({ ok: true, chats: items });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/admin/transfer-chats', async (req, res) => {
        const db = getPool();
        const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
        const items = rawItems
            .map(it => ({ type: String(it?.type || '').trim().toLowerCase(), id: String(it?.id || '').trim() }))
            .filter(it => (it.type === 'group' || it.type === 'character') && it.id);
        const fromUser = String(req.body?.fromUser || '').trim();
        const toUser = String(req.body?.toUser || '').trim();
        const newRealmId = req.body?.newRealmId !== undefined && req.body?.newRealmId !== null && String(req.body.newRealmId).trim() !== ''
            ? String(req.body.newRealmId).trim()
            : null;
        const copyCharacterCard = Boolean(req.body?.copyCharacterCard);
        const removeFromSourceDisk = Boolean(req.body?.removeFromSourceDisk);

        if (items.length === 0 || !toUser) {
            return res.status(400).json({ ok: false, error: 'items and toUser are required.' });
        }

        const conn = await db.getConnection();
        const results = [];
        try {
            await conn.beginTransaction();

            for (const item of items) {
                if (item.type === 'group') {
                    const [grpRows] = await conn.query(
                        `SELECT group_id, name, st_user, avatar_url, active_chat_id, raw_group_json
                         FROM chat_groups
                         WHERE group_id = ? AND is_deleted = 0
                         LIMIT 1`,
                        [item.id],
                    );
                    if (grpRows.length === 0) continue;
                    const grp = grpRows[0];
                    const actualFrom = fromUser || grp.st_user;

                    if (newRealmId !== null) {
                        await conn.query(`UPDATE chat_groups SET st_user = ?, realm_id = ? WHERE group_id = ?`, [toUser, newRealmId, item.id]);
                    } else {
                        await conn.query(`UPDATE chat_groups SET st_user = ? WHERE group_id = ?`, [toUser, item.id]);
                    }

                    const chatNames = new Set();
                    if (grp.active_chat_id) chatNames.add(String(grp.active_chat_id));
                    if (grp.raw_group_json) {
                        try {
                            const raw = JSON.parse(grp.raw_group_json);
                            if (Array.isArray(raw?.chats)) raw.chats.forEach(c => chatNames.add(String(c)));
                        } catch { /* ignore */ }
                    }
                    const chatNameList = Array.from(chatNames);
                    const whereOr = chatNameList.length > 0
                        ? `(owner_key = ? OR chat_name IN (${chatNameList.map(() => '?').join(',')}))`
                        : `owner_key = ?`;
                    const matchParams = chatNameList.length > 0 ? [item.id, ...chatNameList] : [item.id];

                    const [[sessStats]] = await conn.query(
                        `SELECT COUNT(*) AS sessions_moved, COALESCE(SUM(message_count), 0) AS messages_moved
                         FROM chat_sessions
                         WHERE owner_type = 'group' AND is_deleted = 0 AND ${whereOr}`,
                        matchParams,
                    );

                    if (newRealmId !== null) {
                        await conn.query(
                            `UPDATE chat_sessions SET st_user = ?, realm_id = ? WHERE owner_type = 'group' AND ${whereOr}`,
                            [toUser, newRealmId, ...matchParams],
                        );
                    } else {
                        await conn.query(
                            `UPDATE chat_sessions SET st_user = ? WHERE owner_type = 'group' AND ${whereOr}`,
                            [toUser, ...matchParams],
                        );
                    }

                    const sessionsMoved = Number(sessStats?.sessions_moved || 0);
                    const messagesMoved = Number(sessStats?.messages_moved || 0);
                    await conn.query(
                        `INSERT INTO chat_transfer_audit (group_id, group_name, from_user, to_user, sessions_moved, messages_moved)
                         VALUES (?, ?, ?, ?, ?, ?)`,
                        [item.id, grp.name, actualFrom, toUser, sessionsMoved, messagesMoved],
                    );

                    results.push({
                        type: 'group',
                        id: item.id,
                        name: grp.name,
                        from_user: actualFrom,
                        to_user: toUser,
                        sessions_moved: sessionsMoved,
                        messages_moved: messagesMoved,
                        avatar_url: grp.avatar_url || '',
                    });
                } else {
                    const [sessRows] = await conn.query(
                        `SELECT session_id, owner_key, chat_name, st_user, message_count
                         FROM chat_sessions
                         WHERE session_id = ? AND owner_type = 'character' AND is_deleted = 0
                         LIMIT 1`,
                        [item.id],
                    );
                    if (sessRows.length === 0) continue;
                    const sess = sessRows[0];
                    const actualFrom = fromUser || sess.st_user;

                    if (newRealmId !== null) {
                        await conn.query(`UPDATE chat_sessions SET st_user = ?, realm_id = ? WHERE session_id = ?`, [toUser, newRealmId, item.id]);
                    } else {
                        await conn.query(`UPDATE chat_sessions SET st_user = ? WHERE session_id = ?`, [toUser, item.id]);
                    }

                    const msgCount = Number(sess.message_count || 0);
                    const displayLabel = `${sess.owner_key} / ${sess.chat_name}`.slice(0, 255);
                    await conn.query(
                        `INSERT INTO chat_transfer_audit (group_id, group_name, from_user, to_user, sessions_moved, messages_moved)
                         VALUES (?, ?, ?, ?, 1, ?)`,
                        [item.id, displayLabel, actualFrom, toUser, msgCount],
                    );

                    results.push({
                        type: 'character',
                        id: item.id,
                        owner_key: sess.owner_key,
                        name: displayLabel,
                        from_user: actualFrom,
                        to_user: toUser,
                        sessions_moved: 1,
                        messages_moved: msgCount,
                    });
                }
            }

            await conn.commit();
        } catch (err) {
            await conn.rollback();
            return res.status(500).json({ ok: false, error: err.message });
        } finally {
            conn.release();
        }

        let diskFilesCopied = 0;
        let diskFilesRemoved = 0;
        let cardsCopied = 0;
        const copiedCardKeys = new Set();

        for (const r of results) {
            if (r.type === 'group') {
                for (const root of DATA_ROOTS) {
                    const srcGroupJson = path.join(root, r.from_user, 'groups', `${r.id}.json`);
                    const dstGroupsDir = path.join(root, r.to_user, 'groups');
                    const dstGroupJson = path.join(dstGroupsDir, `${r.id}.json`);
                    if (fs.existsSync(srcGroupJson) && path.resolve(srcGroupJson) !== path.resolve(dstGroupJson)) {
                        try {
                            fs.mkdirSync(dstGroupsDir, { recursive: true });
                            fs.copyFileSync(srcGroupJson, dstGroupJson);
                            diskFilesCopied++;
                            if (removeFromSourceDisk) {
                                fs.unlinkSync(srcGroupJson);
                                diskFilesRemoved++;
                            }
                        } catch { /* ignore */ }
                    }
                    if (r.avatar_url && r.avatar_url.includes('User Avatars')) {
                        const fileName = path.basename(r.avatar_url.split('?')[0]);
                        const srcAvatar = path.join(root, r.from_user, 'User Avatars', fileName);
                        const dstAvatarDir = path.join(root, r.to_user, 'User Avatars');
                        const dstAvatar = path.join(dstAvatarDir, fileName);
                        if (fs.existsSync(srcAvatar) && !fs.existsSync(dstAvatar)) {
                            try {
                                fs.mkdirSync(dstAvatarDir, { recursive: true });
                                fs.copyFileSync(srcAvatar, dstAvatar);
                            } catch { /* ignore */ }
                        }
                    }
                }
            } else if (copyCharacterCard && r.owner_key && !copiedCardKeys.has(r.owner_key)) {
                copiedCardKeys.add(r.owner_key);
                const cardFile = `${r.owner_key}.png`;
                for (const root of DATA_ROOTS) {
                    const dstCharsDir = path.join(root, r.to_user, 'characters');
                    const dstCard = path.join(dstCharsDir, cardFile);
                    if (fs.existsSync(dstCard)) continue;
                    const candidates = [
                        path.join(root, r.from_user, 'characters', cardFile),
                        path.join(root, 'default-user', 'characters', cardFile),
                    ];
                    const srcCard = candidates.find(p => fs.existsSync(p));
                    if (srcCard) {
                        try {
                            fs.mkdirSync(dstCharsDir, { recursive: true });
                            fs.copyFileSync(srcCard, dstCard);
                            cardsCopied++;
                        } catch { /* ignore */ }
                    }
                }
            }
        }

        const totalSessions = results.reduce((acc, r) => acc + r.sessions_moved, 0);
        const totalMessages = results.reduce((acc, r) => acc + r.messages_moved, 0);
        console.log(`[nexcore] Transferred ${results.length} item(s) (${totalSessions} sessions, ${totalMessages} msgs, cardsCopied=${cardsCopied}) -> ${toUser}`);

        res.json({
            ok: true,
            transferredCount: results.length,
            totalSessions,
            totalMessages,
            diskFilesCopied,
            diskFilesRemoved,
            cardsCopied,
            results,
        });
    });

    router.post('/admin/import-user-disk-chats', async (req, res) => {
        const db = getPool();
        const stUser = String(req.body?.st_user || resolveStUser(req)).trim() || 'default-user';
        let scannedFiles = 0;
        let importedSessions = 0;
        let importedMessages = 0;
        let skippedExisting = 0;
        let skippedEmpty = 0;

        try {
            for (const root of DATA_ROOTS) {
                const chatsRoot = path.join(root, stUser, 'chats');
                if (!fs.existsSync(chatsRoot)) continue;

                const charDirs = fs.readdirSync(chatsRoot, { withFileTypes: true }).filter(d => d.isDirectory());
                for (const cd of charDirs) {
                    const charDirPath = path.join(chatsRoot, cd.name);
                    const files = fs.readdirSync(charDirPath, { withFileTypes: true })
                        .filter(f => f.isFile() && f.name.toLowerCase().endsWith('.jsonl'));

                    for (const f of files) {
                        scannedFiles++;
                        const chatName = stripJsonl(f.name);
                        const [existing] = await db.query(
                            `SELECT session_id, message_count FROM chat_sessions
                             WHERE owner_type = 'character' AND owner_key = ? AND chat_name = ? AND st_user = ? AND is_deleted = 0
                             LIMIT 1`,
                            [cd.name, chatName, stUser],
                        );
                        if (existing.length > 0 && Number(existing[0].message_count || 0) > 0) {
                            skippedExisting++;
                            continue;
                        }

                        const fullPath = path.join(charDirPath, f.name);
                        const chatData = [];
                        const rl = readline.createInterface({
                            input: fs.createReadStream(fullPath, { encoding: 'utf8' }),
                            crlfDelay: Infinity,
                        });
                        for await (const line of rl) {
                            if (!line || !line.trim()) continue;
                            try { chatData.push(JSON.parse(line)); } catch { /* ignore bad line */ }
                        }

                        const msgCount = chatData.length > 0 && !('mes' in chatData[0]) ? chatData.length - 1 : chatData.length;
                        if (msgCount <= 0) {
                            skippedEmpty++;
                            continue;
                        }

                        await upsertChatToDb(db, {
                            ownerType: 'character',
                            ownerKey: cd.name,
                            chatName,
                            chatData,
                            stUser,
                        });
                        importedSessions++;
                        importedMessages += msgCount;
                    }
                }
            }

            console.log(`[nexcore] Disk scan for ${stUser}: scanned=${scannedFiles}, imported=${importedSessions} (${importedMessages} msgs), skippedExisting=${skippedExisting}, skippedEmpty=${skippedEmpty}`);
            res.json({ ok: true, st_user: stUser, scannedFiles, importedSessions, importedMessages, skippedExisting, skippedEmpty });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });
}
