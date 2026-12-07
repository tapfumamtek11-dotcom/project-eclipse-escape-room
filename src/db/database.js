import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

let dbInstance = null;

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  topic_id TEXT NOT NULL,
  player_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active', 'completed', 'paused')),
  current_room_id TEXT NOT NULL,
  state_version INTEGER NOT NULL DEFAULT 1,
  move_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session_state (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  unlocked_rooms_json TEXT NOT NULL,
  completed_rooms_json TEXT NOT NULL,
  visited_rooms_json TEXT NOT NULL,
  inspected_objects_json TEXT NOT NULL,
  story_flags_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS player_inventory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('available', 'consumed')),
  acquired_at_move INTEGER NOT NULL,
  consumed_at_move INTEGER,
  UNIQUE(session_id, item_id)
);

CREATE TABLE IF NOT EXISTS discovered_clues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  clue_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  source_object_id TEXT NOT NULL,
  discovered_at_move INTEGER NOT NULL,
  UNIQUE(session_id, clue_id)
);

CREATE TABLE IF NOT EXISTS puzzle_states (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  puzzle_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('locked', 'active', 'solved')),
  question_state TEXT NOT NULL DEFAULT 'LOCKED',
  attempts_count INTEGER NOT NULL DEFAULT 0,
  hint_level INTEGER NOT NULL DEFAULT 0,
  solved_independently INTEGER NOT NULL DEFAULT 0,
  solved_at_move INTEGER,
  UNIQUE(session_id, puzzle_id)
);

CREATE TABLE IF NOT EXISTS puzzle_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  puzzle_id TEXT NOT NULL,
  move_number INTEGER NOT NULL,
  raw_input TEXT NOT NULL,
  classification TEXT NOT NULL CHECK(classification IN ('correct', 'partial', 'incorrect', 'ambiguous')),
  feedback TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS educational_memory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  concept_id TEXT NOT NULL,
  objective_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('introduced', 'practiced', 'mastered')),
  misconception_note TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(session_id, concept_id)
);

CREATE TABLE IF NOT EXISTS narrative_memory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  move_number INTEGER NOT NULL,
  room_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('player', 'narrator', 'system', 'educator')),
  intent TEXT,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS game_events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  state_version INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  result_status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(session_id, sequence)
);

CREATE TABLE IF NOT EXISTS state_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  state_version INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(session_id, idempotency_key)
);
`;

export function initDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA_SQL);
  // Safe migration for existing local DBs
  try {
    db.exec(`ALTER TABLE puzzle_states ADD COLUMN question_state TEXT NOT NULL DEFAULT 'LOCKED'`);
  } catch {
    // Column already exists
  }
  dbInstance = db;
  return db;
}

export function getDb() {
  if (!dbInstance) {
    throw new Error('Database not initialized. Call initDatabase(dbPath) first.');
  }
  return dbInstance;
}

export function runInTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback failure if already rolled back
    }
    throw err;
  }
}
