import { config } from '../src/config.js';
import { initDatabase } from '../src/db/database.js';
import { createAppServer } from '../src/server.js';

let cachedServer = null;

function getServer() {
  if (!cachedServer) {
    const db = initDatabase(config.dbPath);
    cachedServer = createAppServer(db);
  }
  return cachedServer;
}

export default function handler(req, res) {
  const server = getServer();
  server.emit('request', req, res);
}
