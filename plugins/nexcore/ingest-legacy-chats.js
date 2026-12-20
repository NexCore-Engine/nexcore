import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mysql from 'mysql2/promise';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ST_ROOT = path.resolve(__dirname, '..', '..');

function collectJsonlFiles(dir, out = []) {
    if (!fs.existsSync(dir)) return out;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
            collectJsonlFiles(full, out);
        } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.jsonl')) {
            out.push(full);
        }
    }
    return out;
}

function discoverChatsDirs(stRoot = ST_ROOT) {
    const dataDir = path.join(stRoot, 'data');
    if (!fs.existsSync(dataDir)) return [];
    const dirs = [];
    for (const ent of fs.readdirSync(dataDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        if (ent.name.toLowerCase().includes(' - copy')) continue;
        const chatsPath = path.join(dataDir, ent.name, 'chats');
        if (fs.existsSync(chatsPath)) dirs.push(chatsPath);
    }
    return dirs;
}

function sha256(str) {
    return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

export async function ingestLegacyChats(db, { chatsDirs = null, batchSize = 500, onProgress = null } = {}) {
    const startedAt = Date.now();
    const targetDirs = Array.isArray(chatsDirs) && chatsDirs.length > 0 ? chatsDirs : discoverChatsDirs();
    const files = [];
    for (const d of targetDirs) {
        collectJsonlFiles(d, files);
    }

    let filesScanned = 0;
    let messagesProcessed = 0;
    let messagesInserted = 0;
    let duplicatesSkipped = 0;
    let batch = [];

    const flushBatch = async () => {
        if (batch.length === 0) return;
        const chunk = batch;
        batch = [];
        const [res] = await db.query(
            `INSERT IGNORE INTO chat_archive
             (realm_id, source_chat_file, chat_type, chat_id, group_or_char_name, message_index, sender_name, is_user, send_date, content, message_hash)
             VALUES ?`,
            [chunk],
        );
        const inserted = Number(res?.affectedRows || 0);
        messagesInserted += inserted;
        duplicatesSkipped += Math.max(0, chunk.length - inserted);
    };

    for (const filePath of files) {
        filesScanned++;
        let raw;
        try {
            raw = fs.readFileSync(filePath, 'utf8');
        } catch {
            continue;
        }
        const lines = raw.split(/\r?\n/).filter(l => l.trim().length > 0);
        if (lines.length === 0) continue;

        let header = {};
        let startLine = 0;
        try {
            const first = JSON.parse(lines[0]);
            if (first && (first.chat_metadata || first.user_name || first.character_name || first.is_group !== undefined)) {
                header = first;
                startLine = 1;
            }
        } catch {
            // ignore malformed header
        }

        const relPath = path.relative(ST_ROOT, filePath).replace(/\\/g, '/');
        const parentFolder = path.basename(path.dirname(filePath));
        const chatId = path.basename(filePath, path.extname(filePath));
        const isGroup = Boolean(header.is_group || header.chat_metadata?.group_id || parentFolder === 'group_chats' || parentFolder.toLowerCase().includes('group'));
        const chatType = isGroup ? 'group' : 'individual';
        const groupOrCharName = String(header.character_name || header.group_name || parentFolder || 'Unknown').slice(0, 255);

        let msgIdx = 0;
        for (let i = startLine; i < lines.length; i++) {
            let obj;
            try {
                obj = JSON.parse(lines[i]);
            } catch {
                continue;
            }
            if (!obj || typeof obj !== 'object') continue;
            const content = String(obj.mes || '').trim();
            if (!content || obj.is_system) {
                msgIdx++;
                continue;
            }
            const senderName = String(obj.name || (obj.is_user ? 'User' : groupOrCharName)).slice(0, 255);
            const isUser = obj.is_user ? 1 : 0;
            const sendDate = String(obj.send_date || '').slice(0, 128);
            const hash = sha256(`${chatType}|${groupOrCharName}|${chatId}|${msgIdx}|${senderName}|${content}`);

            batch.push([
                null,
                relPath.slice(0, 255),
                chatType,
                chatId.slice(0, 255),
                groupOrCharName,
                msgIdx,
                senderName,
                isUser,
                sendDate,
                content,
                hash,
            ]);
            messagesProcessed++;
            msgIdx++;

            if (batch.length >= batchSize) {
                await flushBatch();
                if (typeof onProgress === 'function') {
                    onProgress({ filesScanned, totalFiles: files.length, messagesProcessed, messagesInserted, duplicatesSkipped });
                }
            }
        }
    }

    await flushBatch();
    const elapsedMs = Date.now() - startedAt;
    return {
        ok: true,
        filesScanned,
        messagesProcessed,
        messagesInserted,
        duplicatesSkipped,
        elapsedMs,
    };
}

// CLI execution
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    dotenv.config({ path: path.join(__dirname, '.env') });
    const extraDirs = process.argv.slice(2).filter(Boolean);
    const pool = mysql.createPool({
        host: process.env.DB_HOST || '127.0.0.1',
        port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME || 'sillytavern_lore',
        connectionLimit: 2,
    });
    try {
        const res = await ingestLegacyChats(pool, {
            chatsDirs: extraDirs.length > 0 ? extraDirs : null,
            onProgress: (p) => console.log(`[ingest-legacy-chats] ${p.filesScanned}/${p.totalFiles} files | processed=${p.messagesProcessed} inserted=${p.messagesInserted} skipped=${p.duplicatesSkipped}`),
        });
        console.log('[ingest-legacy-chats] COMPLETE:', JSON.stringify(res));
    } finally {
        await pool.end();
    }
}
