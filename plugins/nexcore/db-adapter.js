import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function detectDbDriver() {
    const explicit = String(process.env.NEXCORE_DB_DRIVER || '').trim().toLowerCase();
    if (explicit === 'sqlite') return 'sqlite';
    if (explicit === 'mariadb' || explicit === 'mysql') return 'mariadb';
    if (process.env.DB_HOST || process.env.DB_NAME || process.env.DB_USER) return 'mariadb';
    return 'sqlite';
}

function expandBulkValues(sql, params) {
    if (!/\bVALUES\s+\?/i.test(sql) || !Array.isArray(params) || !Array.isArray(params[0])) {
        return { sql, params };
    }
    const rows = params[0];
    if (rows.length === 0) return { sql, params: [] };
    const flat = [];
    const tuples = rows.map(row => {
        const cols = Array.isArray(row) ? row : [row];
        for (const c of cols) flat.push(c === undefined ? null : c);
        return `(${cols.map(() => '?').join(', ')})`;
    });
    const nextSql = sql.replace(/\bVALUES\s+\?/i, `VALUES ${tuples.join(', ')}`);
    return { sql: nextSql, params: flat };
}

function translateMysqlCreateTable(sql) {
    let out = sql
        .replace(/`([A-Za-z0-9_]+)`/g, '$1')
        .replace(/\bGENERATED\s+ALWAYS\s+AS\s*\([^;]*?\)\s*(?:STORED|VIRTUAL)?/gi, '')
        .replace(/\bENUM\s*\([^)]*\)/gi, 'TEXT')
        .replace(/\bSET\s*\([^)]*\)/gi, 'TEXT')
        .replace(/\bCHARACTER\s+SET\s+\S+/gi, '')
        .replace(/\bCOLLATE\s+\S+/gi, '')
        .replace(/\bcurrent_timestamp\(\)/gi, 'CURRENT_TIMESTAMP')
        .replace(/\bINT\s+(?:UNSIGNED\s+)?AUTO_INCREMENT\s+PRIMARY\s+KEY\b/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT')
        .replace(/\bBIGINT(?:\(\d+\))?\s+(?:UNSIGNED\s+)?AUTO_INCREMENT\s+PRIMARY\s+KEY\b/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT')
        .replace(/\b(?:BIG)?INT(?:\(\d+\))?\s+(?:UNSIGNED\s+)?NOT\s+NULL\s+AUTO_INCREMENT\b/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT')
        .replace(/\bTINYINT\(\d+\)/gi, 'INTEGER')
        .replace(/\bINT\(\d+\)/gi, 'INTEGER')
        .replace(/\bBIGINT\(\d+\)/gi, 'INTEGER')
        .replace(/\bUNSIGNED\b/gi, '')
        .replace(/\bLONGTEXT\b|\bMEDIUMTEXT\b/gi, 'TEXT')
        .replace(/\bDATETIME\b|\bTIMESTAMP\b/gi, 'TEXT')
        .replace(/\bDECIMAL\([^)]+\)/gi, 'REAL')
        .replace(/\bON\s+UPDATE\s+CURRENT_TIMESTAMP\b/gi, '')
        .replace(/,\s*CONSTRAINT\s+[A-Za-z0-9_]+\s+FOREIGN\s+KEY\s*\([^)]+\)\s*REFERENCES\s+[^\n,)]+\([^)]+\)(?:\s+ON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|SET\s+NULL|RESTRICT|NO\s+ACTION))*/gi, '')
        .replace(/,\s*(?:UNIQUE\s+|FULLTEXT\s+)?(?:KEY|INDEX)\s+[A-Za-z0-9_]+\s*\([^)]+\)/gi, '')
        .replace(/\)\s*ENGINE=[\s\S]*$/i, ')')
        .replace(/,\s*\)/g, '\n)');

    if (/\bINTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT\b/i.test(out)) {
        out = out.replace(/,\s*PRIMARY\s+KEY\s*\([^)]+\)/gi, '');
        out = out.replace(/,\s*\)/g, '\n)');
    }
    return out;
}

function translateGroupConcat(sql) {
    const rx = /\bGROUP_CONCAT\s*\(/gi;
    let out = '';
    let last = 0;
    let m;
    while ((m = rx.exec(sql)) !== null) {
        out += sql.slice(last, m.index);
        let pos = rx.lastIndex;
        let depth = 1;
        let inSq = false;
        while (pos < sql.length && depth > 0) {
            const ch = sql[pos];
            if (ch === '\\' && inSq && pos + 1 < sql.length) {
                pos += 2;
                continue;
            }
            if (ch === "'") {
                inSq = !inSq;
            } else if (!inSq) {
                if (ch === '(') depth++;
                else if (ch === ')') depth--;
            }
            pos++;
        }
        const inner = sql.slice(rx.lastIndex, pos - 1);
        const sepMatch = inner.match(/^([\s\S]*?)\bSEPARATOR\s+('(?:[^'\\]|\\.)*')\s*$/i);
        if (sepMatch) {
            let expr = sepMatch[1].trim();
            const sep = sepMatch[2].trim();
            expr = expr.replace(/\s+\bORDER\s+BY\s+[\s\S]*$/i, '').trim();
            if (sep === "','") {
                out += `GROUP_CONCAT(${expr})`;
            } else {
                expr = expr.replace(/^\bDISTINCT\s+/i, '').trim();
                out += `GROUP_CONCAT(${expr}, ${sep})`;
            }
        } else {
            const cleaned = inner.replace(/\s+\bORDER\s+BY\s+[\s\S]*$/i, '').trim();
            out += `GROUP_CONCAT(${cleaned})`;
        }
        last = pos;
        rx.lastIndex = pos;
    }
    out += sql.slice(last);
    return out;
}

function translateMysqlToSqlite(rawSql, rawParams = []) {
    let { sql, params } = expandBulkValues(String(rawSql || ''), Array.isArray(rawParams) ? rawParams : []);

    // Expand array parameters for IN (?)
    if (sql.includes('IN (?)') || sql.includes('IN(?)')) {
        const flat = [];
        let pIdx = 0;
        sql = sql.replace(/\?/g, (m, offset) => {
            const val = params[pIdx++];
            const before = sql.slice(Math.max(0, offset - 6), offset).toUpperCase();
            if (Array.isArray(val) && before.includes('IN')) {
                for (const item of val) flat.push(item);
                return val.length > 0 ? val.map(() => '?').join(', ') : 'NULL';
            }
            flat.push(val);
            return '?';
        });
        params = flat;
    }

    if (/^\s*CREATE\s+TABLE\b/i.test(sql)) {
        sql = translateMysqlCreateTable(sql);
    }

    if (/\bON\s+DUPLICATE\s+KEY\s+UPDATE\b/i.test(sql)) {
        sql = sql.replace(/\bINSERT\s+INTO\b/i, 'INSERT OR REPLACE INTO');
        sql = sql.replace(/\bON\s+DUPLICATE\s+KEY\s+UPDATE\b[\s\S]*$/i, '');
    }

    sql = translateGroupConcat(sql);
    sql = sql.replace(/\bINSERT\s+IGNORE\s+INTO\b/gi, 'INSERT OR IGNORE INTO');
    sql = sql.replace(/\bMATCH\s*\(([^)]+)\)\s+AGAINST\s*\(\s*\?\s+IN\s+(?:BOOLEAN|NATURAL LANGUAGE)\s+MODE\s*\)/gi, "($1 LIKE '%' || ? || '%')");
    sql = sql.replace(/\bCAST\s*\((.+?)\s+AS\s+CHAR\s*\)/gi, 'CAST($1 AS TEXT)');
    sql = sql.replace(/\bCAST\s*\((.+?)\s+AS\s+UNSIGNED\s*\)/gi, 'CAST($1 AS INTEGER)');
    sql = sql.replace(/\bCHAR_LENGTH\s*\(/gi, 'LENGTH(');
    sql = sql.replace(/\bGREATEST\s*\(/gi, 'MAX(');
    sql = sql.replace(/\bDATABASE\s*\(\s*\)/gi, "'nexcore_sqlite'");

    const cleanParams = params.map(p => (typeof p === 'boolean' ? (p ? 1 : 0) : (p === undefined ? null : p)));
    return { sql, params: cleanParams };
}

async function createSqlitePool(sqlitePath) {
    const { DatabaseSync } = await import('node:sqlite');
    fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
    const db = new DatabaseSync(sqlitePath);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;');

    // Register MySQL-compatible scalar helpers for seamless SQLite execution
    db.function('CONCAT', (...args) => args.map(a => (a === null || a === undefined ? '' : String(a))).join(''));
    db.function('NOW', () => new Date().toISOString().slice(0, 19).replace('T', ' '));
    db.function('CHAR_LENGTH', (s) => (s === null || s === undefined ? 0 : String(s).length));
    db.function('LEFT', (s, n) => (s === null || s === undefined ? '' : String(s).slice(0, Math.max(0, Number(n) || 0))));
    db.function('JSON_UNQUOTE', (s) => {
        if (s === null || s === undefined) return null;
        const str = String(s);
        if (str.startsWith('"') && str.endsWith('"')) {
            try { return JSON.parse(str); } catch { return str.slice(1, -1); }
        }
        return str;
    });
    const resolveJsonPath = (root, pathExpr) => {
        const p = String(pathExpr || '').trim();
        if (!p.startsWith('$')) return undefined;
        if (p === '$') return root;
        let cur = root;
        let i = 1;
        while (i < p.length) {
            if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
            if (p[i] === '.') {
                i++;
                const start = i;
                while (i < p.length && p[i] !== '.' && p[i] !== '[') i++;
                const key = p.slice(start, i);
                if (!key || Array.isArray(cur) || !Object.prototype.hasOwnProperty.call(cur, key)) return undefined;
                cur = cur[key];
            } else if (p[i] === '[') {
                const close = p.indexOf(']', i + 1);
                if (close === -1) return undefined;
                const rawIdx = p.slice(i + 1, close).trim();
                i = close + 1;
                if ((rawIdx.startsWith('"') && rawIdx.endsWith('"')) || (rawIdx.startsWith("'") && rawIdx.endsWith("'"))) {
                    const key = rawIdx.slice(1, -1);
                    if (Array.isArray(cur) || !Object.prototype.hasOwnProperty.call(cur, key)) return undefined;
                    cur = cur[key];
                } else {
                    const idx = Number(rawIdx);
                    if (!Array.isArray(cur) || !Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
                    cur = cur[idx];
                }
            } else {
                return undefined;
            }
        }
        return cur;
    };
    const jsonContainsValue = (target, candidate) => {
        if (Array.isArray(target)) {
            if (Array.isArray(candidate)) {
                return candidate.every(cItem => target.some(tItem => jsonContainsValue(tItem, cItem)));
            }
            return target.some(tItem => jsonContainsValue(tItem, candidate));
        }
        if (target !== null && typeof target === 'object' && candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)) {
            return Object.entries(candidate).every(([k, v]) => (
                Object.prototype.hasOwnProperty.call(target, k) && jsonContainsValue(target[k], v)
            ));
        }
        return target === candidate;
    };
    db.function('JSON_CONTAINS', { varargs: true }, (...args) => {
        if (args.length < 2 || args.length > 3) return null;
        const [targetJson, candidateJson, pathExpr] = args;
        if (targetJson === null || targetJson === undefined || candidateJson === null || candidateJson === undefined) {
            return null;
        }
        let targetVal;
        let candidateVal;
        try {
            targetVal = typeof targetJson === 'string' ? JSON.parse(targetJson) : targetJson;
            candidateVal = typeof candidateJson === 'string' ? JSON.parse(candidateJson) : candidateJson;
        } catch {
            return null;
        }
        if (args.length === 3) {
            if (pathExpr === null || pathExpr === undefined) return null;
            targetVal = resolveJsonPath(targetVal, pathExpr);
            if (targetVal === undefined) return null;
        }
        return jsonContainsValue(targetVal, candidateVal) ? 1 : 0;
    });
    db.function('IF', (cond, a, b) => (cond ? a : b));
    db.function('SUBSTRING_INDEX', (str, delim, count) => {
        if (str === null || str === undefined) return '';
        const s = String(str);
        const d = String(delim || '');
        const c = Number(count || 0);
        if (!d || c === 0) return '';
        const parts = s.split(d);
        return c > 0 ? parts.slice(0, c).join(d) : parts.slice(c).join(d);
    });

    // Full schema bootstrap from schema.sql (plus core fallback)
    const schemaPath = path.join(__dirname, 'schema.sql');
    if (fs.existsSync(schemaPath)) {
        const rawSchema = fs.readFileSync(schemaPath, 'utf8');
        const createBlocks = rawSchema.match(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+[\s\S]*?;/gi) || [];
        for (const blk of createBlocks) {
            try {
                db.exec(translateMysqlCreateTable(blk));
            } catch (err) {
                console.warn('[nexcore/sqlite] schema.sql table init note:', err.message);
            }
        }
    }

    // Minimal core bootstrap + default realms for zero-config SQLite mode
    db.exec(`
        CREATE TABLE IF NOT EXISTS realms (
            realm_id INTEGER PRIMARY KEY AUTOINCREMENT,
            realm_slug TEXT UNIQUE,
            realm_name TEXT,
            description TEXT,
            is_active INTEGER DEFAULT 1,
            is_system INTEGER DEFAULT 0
        );
        INSERT OR IGNORE INTO realms (realm_id, realm_slug, realm_name, description, is_active) VALUES
            (1, 'default_world', 'Default World', 'Primary persistent storyworld realm', 1),
            (5, 'Director_Booth', 'Director_Booth (OOC)', 'Out-of-character co-director meta-realm', 1),
            (6, 'ALL', 'All Realms (Global)', 'Global cross-realm scope', 1);

        CREATE TABLE IF NOT EXISTS lore_settings (
            setting_key TEXT PRIMARY KEY,
            setting_value TEXT NOT NULL,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS entities (
            entity_id INTEGER PRIMARY KEY AUTOINCREMENT,
            home_realm_id INTEGER,
            character_key TEXT UNIQUE,
            slug TEXT,
            display_name TEXT,
            entity_type TEXT DEFAULT 'character',
            entity_category TEXT DEFAULT 'human',
            summary TEXT,
            card_description TEXT,
            card_personality TEXT,
            card_scenario TEXT,
            card_first_mes TEXT,
            card_tags TEXT,
            avatar_file TEXT,
            metadata_json TEXT,
            locked_fields_json TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS entity_realms (
            entity_id INTEGER NOT NULL,
            realm_id INTEGER NOT NULL,
            is_primary_realm INTEGER DEFAULT 0,
            realm_role TEXT,
            PRIMARY KEY (entity_id, realm_id)
        );

        CREATE TABLE IF NOT EXISTS entity_relationships (
            rel_id INTEGER PRIMARY KEY AUTOINCREMENT,
            subject_entity_id INTEGER NOT NULL,
            predicate TEXT NOT NULL,
            object_entity_id INTEGER,
            notes TEXT,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS lore_fragments (
            fragment_id INTEGER PRIMARY KEY AUTOINCREMENT,
            realm_id INTEGER,
            character_key TEXT,
            story_arc TEXT,
            title TEXT,
            content TEXT,
            content_hash TEXT UNIQUE,
            trigger_keys TEXT,
            priority INTEGER DEFAULT 100,
            is_constant INTEGER DEFAULT 0,
            is_enabled INTEGER DEFAULT 1,
            is_keyword_only INTEGER DEFAULT 0,
            is_archived_arc INTEGER DEFAULT 0,
            visibility TEXT DEFAULT 'public_lodge',
            source_chat TEXT,
            fragment_type TEXT DEFAULT 'lore',
            witnessed_by_json TEXT,
            is_active INTEGER DEFAULT 1,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS realm_environment (
            realm_id INTEGER PRIMARY KEY,
            in_world_datetime TEXT NOT NULL,
            time_of_day TEXT DEFAULT 'evening',
            weather_summary TEXT DEFAULT 'Clear & Crisp',
            temperature_c INTEGER DEFAULT 16,
            ambient_lighting TEXT DEFAULT 'Warm interior lamplight',
            minutes_per_turn INTEGER DEFAULT 5,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        INSERT OR IGNORE INTO realm_environment (realm_id, in_world_datetime, time_of_day, weather_summary, temperature_c, ambient_lighting, minutes_per_turn)
        VALUES (1, '2026-10-18 19:30:00', 'evening', 'Clear & Crisp', 16, 'Warm interior lamplight', 5);
    `);

    // Ensure Phase 9 lore_fragments columns exist on both fresh and pre-existing SQLite DBs
    try {
        const lfCols = new Set(db.prepare('PRAGMA table_info(lore_fragments)').all().map(c => c.name));
        if (!lfCols.has('known_by_json')) {
            db.exec('ALTER TABLE lore_fragments ADD COLUMN known_by_json TEXT NULL;');
        }
        if (!lfCols.has('visibility_scope')) {
            db.exec("ALTER TABLE lore_fragments ADD COLUMN visibility_scope TEXT NOT NULL DEFAULT 'public';");
        }
    } catch (err) {
        console.warn('[nexcore/sqlite] lore_fragments migration note:', err.message);
    }

    const runQuery = async (rawSql, rawParams = []) => {
        const rawTrim = String(rawSql || '').trim();

        // Intercept MySQL introspection / DDL statements safely on SQLite
        if (/^SHOW\s+INDEX\s+FROM\b/i.test(rawTrim)) {
            return [[]];
        }
        if (/^SHOW\s+COLUMNS\s+FROM\s+`?([A-Za-z0-9_]+)`?/i.test(rawTrim)) {
            const tbl = rawTrim.match(/^SHOW\s+COLUMNS\s+FROM\s+`?([A-Za-z0-9_]+)`?/i)[1];
            const cols = db.prepare(`PRAGMA table_info("${tbl}")`).all();
            return [cols.map(c => ({ Field: c.name, Type: c.type, Null: c.notnull ? 'NO' : 'YES', Key: c.pk ? 'PRI' : '', Default: c.dflt_value }))];
        }
        if (/INFORMATION_SCHEMA\.COLUMNS/i.test(rawTrim)) {
            const tblMatch = rawTrim.match(/TABLE_NAME\s*=\s*'([^']+)'/i);
            const tbl = tblMatch ? tblMatch[1] : '';
            if (!tbl) return [[]];
            const cols = db.prepare(`PRAGMA table_info("${tbl}")`).all();
            const colMatch = rawTrim.match(/COLUMN_NAME\s*=\s*'([^']+)'/i);
            const filtered = colMatch ? cols.filter(c => c.name === colMatch[1]) : cols;
            return [filtered.map(c => ({ COLUMN_NAME: c.name, DATA_TYPE: String(c.type || 'TEXT').toLowerCase() }))];
        }
        if (/INFORMATION_SCHEMA\.TABLE_CONSTRAINTS/i.test(rawTrim)) {
            return [[{ CONSTRAINT_NAME: 'sqlite_compat' }]];
        }
        if (/^\s*ALTER\s+TABLE\b/i.test(rawTrim)) {
            if (/\b(MODIFY|DROP\s+INDEX|ADD\s+KEY|ADD\s+CONSTRAINT)\b/i.test(rawTrim)) {
                return [{ affectedRows: 0, insertId: 0 }];
            }
            const alterAdd = rawTrim.match(/^\s*ALTER\s+TABLE\s+`?([A-Za-z0-9_]+)`?\s+ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?`?([A-Za-z0-9_]+)`?\s+([^\s,]+)(.*)$/i);
            if (alterAdd) {
                const [, tbl, col, ctype] = alterAdd;
                const existing = db.prepare(`PRAGMA table_info("${tbl}")`).all().map(c => c.name);
                if (!existing.includes(col)) {
                    const sqType = /int/i.test(ctype) ? 'INTEGER' : (/double|float|real|decimal/i.test(ctype) ? 'REAL' : 'TEXT');
                    db.exec(`ALTER TABLE "${tbl}" ADD COLUMN "${col}" ${sqType}`);
                }
                return [{ affectedRows: 0, insertId: 0 }];
            }
        }

        const { sql, params } = translateMysqlToSqlite(rawSql, rawParams);
        const trimmed = sql.trim();
        if (/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
            const stmt = db.prepare(trimmed);
            const rows = stmt.all(...params);
            return [rows];
        }
        const stmt = db.prepare(trimmed);
        const info = stmt.run(...params);
        return [{ affectedRows: Number(info?.changes || 0), insertId: Number(info?.lastInsertRowid || 0) }];
    };

    const connObj = {
        query: runQuery,
        beginTransaction: async () => { db.exec('BEGIN'); },
        commit: async () => { db.exec('COMMIT'); },
        rollback: async () => { try { db.exec('ROLLBACK'); } catch { /* ignore */ } },
        release: () => {},
    };

    return {
        driver: 'sqlite',
        sqlitePath,
        query: runQuery,
        getConnection: async () => connObj,
        end: async () => db.close(),
    };
}

export function createNexcorePool(options = {}) {
    const driver = options.driver || detectDbDriver();
    if (driver === 'sqlite') {
        const sqlitePath = options.sqlitePath || process.env.NEXCORE_SQLITE_PATH || path.join(__dirname, 'data', 'nexcore.sqlite');
        let sqlitePoolPromise = null;
        const getSqlite = () => {
            if (!sqlitePoolPromise) sqlitePoolPromise = createSqlitePool(sqlitePath);
            return sqlitePoolPromise;
        };
        return {
            driver: 'sqlite',
            sqlitePath,
            query: async (sql, params) => (await getSqlite()).query(sql, params),
            getConnection: async () => (await getSqlite()).getConnection(),
            end: async () => (await getSqlite()).end(),
        };
    }

    const pool = mysql.createPool({
        host: process.env.DB_HOST || '127.0.0.1',
        port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER || 'sillytavern',
        password: process.env.DB_PASSWORD || '',
        database: process.env.DB_NAME || 'sillytavern_lore',
        waitForConnections: true,
        connectionLimit: Math.max(10, Number(process.env.DB_POOL_LIMIT || 10)),
        maxIdle: 6,
        idleTimeout: 60000,
        connectTimeout: 10000,
        enableKeepAlive: true,
        keepAliveInitialDelay: 10000,
        charset: 'utf8mb4',
    });
    pool.driver = 'mariadb';
    return pool;
}
