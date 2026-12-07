import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');

// Load local .env if present (Node v24 built-in)
const envPath = path.join(ROOT_DIR, '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(envPath);
  } catch {
    // Ignore if already loaded or unreadable
  }
}

const defaultDbPath = process.env.VERCEL
  ? '/tmp/eclipse.db'
  : path.join(ROOT_DIR, 'data', 'eclipse.db');

export const config = {
  port: Number(process.env.PORT || 3000),
  dbPath: process.env.DB_PATH || defaultDbPath,
  devInspectorToken: process.env.DEV_INSPECTOR_TOKEN || 'eclipse-dev-local',
  snapshotInterval: 5,
  maxInputLength: 400,
  ai: {
    provider: process.env.AI_PROVIDER || 'auto',
    apiUrl: process.env.AI_API_URL || process.env.CAIMEX_API_URL || '',
    apiKey: process.env.AI_API_KEY || process.env.CAIMEX_API_KEY || '',
    model: process.env.AI_MODEL || process.env.CAIMEX_MODEL || 'caimex/auto',
    timeoutMs: Number(process.env.AI_TIMEOUT_MS || 8000),
  },
};
