import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import pg from 'pg';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const { Pool, types } = pg;
types.setTypeParser(20, (value) => Number(value));

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootEnvFile = path.resolve(__dirname, '../../.env');
dotenv.config({ path: rootEnvFile });

const sqliteDbPath = path.resolve(__dirname, '../handall.db');

function isLikelyLocalPostgres(url) {
  return /localhost|127\.0\.0\.1/i.test(url);
}

function stripSslMode(url) {
  return url
    .replace(/([?&])sslmode=[^&]*&?/i, (match, prefix) => (prefix === '?' ? '?' : ''))
    .replace(/[?&]$/g, '');
}

function convertPlaceholders(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

function normalizeRuntimeSql(sql) {
  let text = sql;
  text = text.replace(/\bBEGIN\s+IMMEDIATE\s+TRANSACTION\b/gi, 'BEGIN');
  text = text.replace(/datetime\('now'\)/gi, 'CURRENT_TIMESTAMP');
  return text;
}

function splitSqlStatements(sql) {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((stmt) => stmt.trim())
    .filter(Boolean);
}

class PgCompatDb {
  constructor(pool, client = null) {
    this.pool = pool;
    this.client = client;
  }

  async _query(sql, params = [], options = {}) {
    let text = normalizeRuntimeSql(sql);
    const values = params;
    const isInsert = /^\s*insert\b/i.test(text);
    const hasReturning = /\breturning\b/i.test(text);

    if (isInsert && options.returnInsertedId && !hasReturning) {
      text = `${text.trim()} RETURNING id`;
    }

    text = convertPlaceholders(text);

    if (this.client) {
      return this.client.query(text, values);
    }
    return this.pool.query(text, values);
  }

  async exec(sql) {
    const statements = splitSqlStatements(sql);
    for (const stmt of statements) {
      await this._query(stmt);
    }
  }

  async get(sql, ...params) {
    const result = await this._query(sql, params);
    return result.rows[0];
  }

  async all(sql, ...params) {
    const result = await this._query(sql, params);
    return result.rows;
  }

  async run(sql, ...params) {
    const result = await this._query(sql, params, { returnInsertedId: true });
    const lastID = result.rows?.[0]?.id != null ? Number(result.rows[0].id) : undefined;
    return {
      lastID,
      lastInsertRowid: lastID,
      changes: Number(result.rowCount || 0),
    };
  }

  async withTransaction(fn) {
    if (this.client) {
      return fn(this);
    }

    const client = await this.pool.connect();
    const tx = new PgCompatDb(this.pool, client);
    try {
      await client.query('BEGIN');
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async close() {
    if (!this.client) {
      await this.pool.end();
    }
  }
}

async function initPostgres() {
  const databaseUrl = process.env.DATABASE_URL || '';
  const sanitizedUrl = stripSslMode(databaseUrl);
  const pool = new Pool({
    connectionString: sanitizedUrl,
    ssl: databaseUrl && !isLikelyLocalPostgres(databaseUrl)
      ? { rejectUnauthorized: false }
      : false,
  });

  const db = new PgCompatDb(pool);

  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      auth_user_id TEXT UNIQUE,
      username TEXT DEFAULT 'Student',
      sleep_time TEXT DEFAULT '23:00',
      wake_time TEXT DEFAULT '07:00',
      side_goal TEXT DEFAULT '',
      google_calendar_url TEXT DEFAULT '',
      google_calendar_connected INTEGER DEFAULT 0,
      google_calendar_calendar_id TEXT DEFAULT '',
      google_calendar_access_token TEXT DEFAULT '',
      google_calendar_refresh_token TEXT DEFAULT '',
      google_calendar_token_expiry TEXT DEFAULT '',
      setup_completed INTEGER DEFAULT 0,
      level INTEGER DEFAULT 0,
      xp INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT REFERENCES users(id),
      external_id TEXT,
      title TEXT,
      description TEXT,
      type TEXT,
      start_time TEXT,
      end_time TEXT,
      source_url TEXT,
      planner_source_url TEXT,
      status TEXT DEFAULT 'Pending'
    );

    CREATE TABLE IF NOT EXISTS calendar_sources (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT REFERENCES users(id),
      url TEXT
    );

    CREATE TABLE IF NOT EXISTS calendar_imports (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id),
      source_url TEXT NOT NULL,
      import_type TEXT DEFAULT 'ical',
      event_count INTEGER DEFAULT 0,
      file_path TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS goal_event_searches (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id),
      location TEXT NOT NULL,
      country TEXT DEFAULT 'US',
      goals_json TEXT NOT NULL,
      file_path TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS ai_planning_items (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id),
      item_type TEXT NOT NULL,
      assignment_external_id TEXT,
      assignment_title TEXT,
      side_goal TEXT,
      title TEXT NOT NULL,
      description TEXT,
      estimated_minutes INTEGER NOT NULL DEFAULT 45,
      sort_order INTEGER NOT NULL DEFAULT 0,
      due_iso TEXT,
      rationale TEXT
    );

    CREATE TABLE IF NOT EXISTS ai_cache_event_class (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id),
      external_key TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      classification TEXT NOT NULL,
      confidence DOUBLE PRECISION,
      subtype TEXT,
      reason TEXT,
      raw_json TEXT,
      updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, external_key)
    );

    CREATE TABLE IF NOT EXISTS ai_cache_assignment (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id),
      assignment_key TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      subtasks_json TEXT NOT NULL,
      meta_json TEXT,
      updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, assignment_key)
    );

    CREATE TABLE IF NOT EXISTS ai_cache_goals (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id),
      goals_hash TEXT NOT NULL,
      tasks_json TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id)
    );
  `);

  await db.exec(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS side_goals_json TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS motivation INTEGER DEFAULT 50;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS active_calendar_source_url TEXT DEFAULT '';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS scheduling_prefs_json TEXT DEFAULT '{}';

    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS ai_meta TEXT;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_auth_user_id ON users(auth_user_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_sources_user_url ON calendar_sources(user_id, url);
    CREATE INDEX IF NOT EXISTS idx_ai_planning_user ON ai_planning_items(user_id);
    CREATE INDEX IF NOT EXISTS idx_ai_planning_assignment ON ai_planning_items(assignment_external_id);
    CREATE INDEX IF NOT EXISTS idx_ai_cache_event_user_hash ON ai_cache_event_class(user_id, content_hash);
    CREATE INDEX IF NOT EXISTS idx_goal_event_searches_user_created ON goal_event_searches(user_id, created_at DESC);
  `);

  const user = await db.get('SELECT * FROM users LIMIT 1');
  if (!user) {
    await db.run('INSERT INTO users (username) VALUES (?)', 'Student');
  }

  console.log('Database initialized using PostgreSQL');
  return db;
}

async function initSqlite() {
  const db = await open({
    filename: sqliteDbPath,
    driver: sqlite3.Database,
  });

  await db.exec('PRAGMA busy_timeout = 5000');

  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      auth_user_id TEXT UNIQUE,
      username TEXT DEFAULT 'Student',
      sleep_time TEXT DEFAULT '23:00',
      wake_time TEXT DEFAULT '07:00',
      side_goal TEXT DEFAULT '',
      google_calendar_url TEXT DEFAULT '',
      google_calendar_connected INTEGER DEFAULT 0,
      google_calendar_calendar_id TEXT DEFAULT '',
      google_calendar_access_token TEXT DEFAULT '',
      google_calendar_refresh_token TEXT DEFAULT '',
      google_calendar_token_expiry TEXT DEFAULT '',
      setup_completed INTEGER DEFAULT 0,
      level INTEGER DEFAULT 0,
      xp INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      external_id TEXT,
      title TEXT,
      description TEXT,
      type TEXT,
      start_time DATETIME,
      end_time DATETIME,
      source_url TEXT,
      planner_source_url TEXT,
      status TEXT DEFAULT 'Pending',
      FOREIGN KEY(user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS calendar_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      url TEXT,
      FOREIGN KEY(user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS calendar_imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      source_url TEXT NOT NULL,
      import_type TEXT DEFAULT 'ical',
      event_count INTEGER DEFAULT 0,
      file_path TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS goal_event_searches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      location TEXT NOT NULL,
      country TEXT DEFAULT 'US',
      goals_json TEXT NOT NULL,
      file_path TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id)
    );
  `);

  await db.exec('ALTER TABLE users ADD COLUMN auth_user_id TEXT').catch(() => {});
  await db.exec('ALTER TABLE users ADD COLUMN google_calendar_connected INTEGER DEFAULT 0').catch(() => {});
  await db.exec("ALTER TABLE users ADD COLUMN google_calendar_calendar_id TEXT DEFAULT ''").catch(() => {});
  await db.exec("ALTER TABLE users ADD COLUMN google_calendar_access_token TEXT DEFAULT ''").catch(() => {});
  await db.exec("ALTER TABLE users ADD COLUMN google_calendar_refresh_token TEXT DEFAULT ''").catch(() => {});
  await db.exec("ALTER TABLE users ADD COLUMN google_calendar_token_expiry TEXT DEFAULT ''").catch(() => {});
  await db.exec('ALTER TABLE users ADD COLUMN setup_completed INTEGER DEFAULT 0').catch(() => {});
  await db.exec('ALTER TABLE tasks ADD COLUMN external_id TEXT').catch(() => {});
  await db.exec('ALTER TABLE tasks ADD COLUMN description TEXT').catch(() => {});
  await db.exec('ALTER TABLE tasks ADD COLUMN source_url TEXT').catch(() => {});
  await db.exec('ALTER TABLE tasks ADD COLUMN planner_source_url TEXT').catch(() => {});
  await db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_sources_user_url ON calendar_sources(user_id, url)').catch(() => {});
  await db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_auth_user_id ON users(auth_user_id)');
  await db.exec('CREATE INDEX IF NOT EXISTS idx_goal_event_searches_user_created ON goal_event_searches(user_id, created_at DESC)').catch(() => {});
  await db.exec('ALTER TABLE users ADD COLUMN side_goals_json TEXT').catch(() => {});
  await db.exec('ALTER TABLE users ADD COLUMN motivation INTEGER DEFAULT 50').catch(() => {});
  await db.exec("ALTER TABLE users ADD COLUMN active_calendar_source_url TEXT DEFAULT ''").catch(() => {});

  await db.exec(`
    CREATE TABLE IF NOT EXISTS ai_planning_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      item_type TEXT NOT NULL,
      assignment_external_id TEXT,
      assignment_title TEXT,
      side_goal TEXT,
      title TEXT NOT NULL,
      description TEXT,
      estimated_minutes INTEGER NOT NULL DEFAULT 45,
      sort_order INTEGER NOT NULL DEFAULT 0,
      due_iso TEXT,
      FOREIGN KEY(user_id) REFERENCES users(id)
    );
  `);
  await db.exec('CREATE INDEX IF NOT EXISTS idx_ai_planning_user ON ai_planning_items(user_id)').catch(() => {});
  await db.exec('CREATE INDEX IF NOT EXISTS idx_ai_planning_assignment ON ai_planning_items(assignment_external_id)').catch(() => {});
  await db.exec('ALTER TABLE tasks ADD COLUMN ai_meta TEXT').catch(() => {});

  await db.exec(`
    CREATE TABLE IF NOT EXISTS ai_cache_event_class (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      external_key TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      classification TEXT NOT NULL,
      confidence REAL,
      subtype TEXT,
      reason TEXT,
      raw_json TEXT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, external_key),
      FOREIGN KEY(user_id) REFERENCES users(id)
    );
  `);
  await db.exec('CREATE INDEX IF NOT EXISTS idx_ai_cache_event_user_hash ON ai_cache_event_class(user_id, content_hash)').catch(() => {});

  await db.exec(`
    CREATE TABLE IF NOT EXISTS ai_cache_assignment (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      assignment_key TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      subtasks_json TEXT NOT NULL,
      meta_json TEXT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, assignment_key),
      FOREIGN KEY(user_id) REFERENCES users(id)
    );
  `);

  await db.exec(`
    CREATE TABLE IF NOT EXISTS ai_cache_goals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      goals_hash TEXT NOT NULL,
      tasks_json TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id),
      FOREIGN KEY(user_id) REFERENCES users(id)
    );
  `);

  await db.exec('ALTER TABLE ai_planning_items ADD COLUMN rationale TEXT').catch(() => {});
  await db.exec("ALTER TABLE users ADD COLUMN scheduling_prefs_json TEXT DEFAULT '{}'").catch(() => {});

  const user = await db.get('SELECT * FROM users LIMIT 1');
  if (!user) {
    await db.run('INSERT INTO users (username) VALUES (?)', 'Student');
  }

  console.log('Database initialized at:', sqliteDbPath);
  return db;
}

export async function initDB() {
  const databaseUrl = process.env.DATABASE_URL || '';
  if (databaseUrl) {
    return initPostgres();
  }
  return initSqlite();
}

export const dbPromise = initDB();
