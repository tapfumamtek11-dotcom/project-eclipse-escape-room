import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { config, ROOT_DIR } from './config.js';
import { initDatabase } from './db/database.js';
import {
  createSessionRecord,
  loadAuthoritativeState,
  replayAndVerifySession,
  toPublicState,
} from './db/repository.js';
import { getTopic, listTopicsSummary } from './content/topics.js';
import { executeTurn } from './engine/turnPipeline.js';
import { buildAssessmentReport } from './engine/assessment.js';
import { buildQuestList, getQuestDetails, startOrResumeQuest } from './engine/questService.js';
import { getAiMode } from './ai/provider.js';
import {
  ValidationError,
  validateActionRequest,
  validateCreateSession,
  validateResetRequest,
} from './utils/validate.js';

const PUBLIC_DIR = fs.existsSync(path.join(ROOT_DIR, 'public'))
  ? path.join(ROOT_DIR, 'public')
  : path.join(process.cwd(), 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 32 * 1024) {
        reject(new ValidationError('Payload too large', 413));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new ValidationError('Invalid JSON body', 400));
      }
    });
    req.on('error', reject);
  });
}

function serveFile(res, filePath) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

export function createAppServer(db) {
  const startedAt = Date.now();

  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    try {
      // API Routes
      if (pathname === '/api/health' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          db: 'connected',
          aiMode: getAiMode(),
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        });
      }

      if (pathname === '/api/topics' && method === 'GET') {
        return sendJson(res, 200, { topics: listTopicsSummary() });
      }

      if (pathname === '/api/sessions' && method === 'POST') {
        const body = await readJsonBody(req);
        const { topicId, playerName } = validateCreateSession(body);
        const topic = getTopic(topicId);
        if (!topic) {
          return sendJson(res, 404, { error: `Unknown topic: ${topicId}` });
        }
        const state = createSessionRecord(db, { topic, playerName });
        return sendJson(res, 201, { state: toPublicState(state, topic) });
      }

      // Match /api/sessions/:id
      const sessionMatch = pathname.match(/^\/api\/sessions\/([a-zA-Z0-9-]+)$/);
      if (sessionMatch && method === 'GET') {
        const sessionId = sessionMatch[1];
        const state = loadAuthoritativeState(db, sessionId);
        if (!state) return sendJson(res, 404, { error: 'Session not found' });
        const topic = getTopic(state.topicId);
        return sendJson(res, 200, { state: toPublicState(state, topic) });
      }

      // Match /api/sessions/:id/action
      const actionMatch = pathname.match(/^\/api\/sessions\/([a-zA-Z0-9-]+)\/action$/);
      if (actionMatch && method === 'POST') {
        const sessionId = actionMatch[1];
        const body = await readJsonBody(req);
        const { input, idempotencyKey } = validateActionRequest(body);
        const result = await executeTurn(db, { sessionId, input, idempotencyKey });
        if (result.error) return sendJson(res, result.status || 400, { error: result.error });
        return sendJson(res, 200, result);
      }

      // Match /api/sessions/:id/hint
      const hintMatch = pathname.match(/^\/api\/sessions\/([a-zA-Z0-9-]+)\/hint$/);
      if (hintMatch && method === 'POST') {
        const sessionId = hintMatch[1];
        const result = await executeTurn(db, { sessionId, input: 'hint', idempotencyKey: null });
        if (result.error) return sendJson(res, result.status || 400, { error: result.error });
        return sendJson(res, 200, result);
      }

      // Match /api/sessions/:id/reset
      const resetMatch = pathname.match(/^\/api\/sessions\/([a-zA-Z0-9-]+)\/reset$/);
      if (resetMatch && method === 'POST') {
        const sessionId = resetMatch[1];
        const existing = loadAuthoritativeState(db, sessionId);
        if (!existing) return sendJson(res, 404, { error: 'Session not found' });
        const body = await readJsonBody(req);
        const { topicId } = validateResetRequest(body);
        const topic = getTopic(topicId || existing.topicId);
        if (!topic) return sendJson(res, 404, { error: 'Topic not found' });
        const fresh = createSessionRecord(db, { topic, playerName: existing.playerName });
        return sendJson(res, 200, { state: toPublicState(fresh, topic) });
      }

      // Match /api/sessions/:id/assessment
      const assessMatch = pathname.match(/^\/api\/sessions\/([a-zA-Z0-9-]+)\/assessment$/);
      if (assessMatch && method === 'GET') {
        const report = buildAssessmentReport(db, assessMatch[1]);
        if (!report) return sendJson(res, 404, { error: 'Session not found' });
        return sendJson(res, 200, { assessment: report });
      }

      // Match /api/sessions/:id/quests
      const questsListMatch = pathname.match(/^\/api\/sessions\/([a-zA-Z0-9-]+)\/quests$/);
      if (questsListMatch && method === 'GET') {
        const state = loadAuthoritativeState(db, questsListMatch[1]);
        if (!state) return sendJson(res, 404, { error: 'Session not found' });
        const topic = getTopic(state.topicId);
        return sendJson(res, 200, { quests: buildQuestList(state, topic) });
      }

      // Match /api/sessions/:id/quests/:questId/start
      const questStartMatch = pathname.match(/^\/api\/sessions\/([a-zA-Z0-9-]+)\/quests\/([a-zA-Z0-9-]+)\/start$/);
      if (questStartMatch && method === 'POST') {
        const result = startOrResumeQuest(db, questStartMatch[1], questStartMatch[2]);
        if (result.error) return sendJson(res, result.status || 400, { error: result.error });
        return sendJson(res, 200, result);
      }

      // Match /api/sessions/:id/quests/:questId
      const questDetailMatch = pathname.match(/^\/api\/sessions\/([a-zA-Z0-9-]+)\/quests\/([a-zA-Z0-9-]+)$/);
      if (questDetailMatch && method === 'GET') {
        const result = getQuestDetails(db, questDetailMatch[1], questDetailMatch[2]);
        if (result.error) return sendJson(res, result.status || 400, { error: result.error });
        return sendJson(res, 200, result);
      }

      // Protected Developer Inspector Routes
      const devInspectMatch = pathname.match(/^\/api\/dev\/sessions\/([a-zA-Z0-9-]+)\/inspect$/);
      if (devInspectMatch && method === 'GET') {
        const token = req.headers['x-dev-token'];
        if (token !== config.devInspectorToken) {
          return sendJson(res, 403, { error: 'Forbidden: invalid developer token' });
        }
        const sessionId = devInspectMatch[1];
        const state = loadAuthoritativeState(db, sessionId);
        if (!state) return sendJson(res, 404, { error: 'Session not found' });

        const recentEvents = db
          .prepare(`SELECT id, sequence, state_version, event_type, payload_json, result_status, created_at FROM game_events WHERE session_id = ? ORDER BY sequence DESC LIMIT 15`)
          .all(sessionId);
        const latestSnapshot = db
          .prepare(`SELECT sequence, state_version, created_at FROM state_snapshots WHERE session_id = ? ORDER BY sequence DESC LIMIT 1`)
          .get(sessionId);
        const replayCheck = replayAndVerifySession(db, sessionId);

        return sendJson(res, 200, {
          inspector: {
            sessionId: state.sessionId,
            topicId: state.topicId,
            status: state.status,
            currentRoomId: state.currentRoomId,
            stateVersion: state.stateVersion,
            moveCount: state.moveCount,
            unlockedRooms: state.unlockedRooms,
            completedRooms: state.completedRooms,
            inventory: state.inventory,
            discoveredCluesCount: state.discoveredClues.length,
            puzzles: state.puzzles,
            latestSnapshot,
            replayCheck,
            recentEvents: recentEvents.map((e) => ({
              ...e,
              payload: JSON.parse(e.payload_json),
            })),
          },
        });
      }

      // Static frontend files from public/
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const safePath = path.normalize(path.join(PUBLIC_DIR, rel));
        if (!safePath.startsWith(PUBLIC_DIR)) {
          return sendJson(res, 403, { error: 'Forbidden' });
        }
        if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
          return serveFile(res, safePath);
        }
        // SPA fallback to index.html
        return serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
      }

      return sendJson(res, 404, { error: 'Endpoint not found' });
    } catch (err) {
      if (err instanceof ValidationError) {
        return sendJson(res, err.status, { error: err.message });
      }
      console.error('Unhandled server error:', err);
      return sendJson(res, 500, { error: 'Internal server error' });
    }
  });
}

// Export default handler for Vercel Node.js runtime
let cachedVercelServer = null;
export default function handler(req, res) {
  if (!cachedVercelServer) {
    const db = initDatabase(config.dbPath);
    cachedVercelServer = createAppServer(db);
  }
  cachedVercelServer.emit('request', req, res);
}

// Start server if run directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/i, '$1'));
if (isMain) {
  const db = initDatabase(config.dbPath);
  const server = createAppServer(db);
  server.listen(config.port, () => {
    console.log(`Project Eclipse running at http://localhost:${config.port}`);
  });
}
