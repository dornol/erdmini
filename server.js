import { createServer } from 'http';
import Database from 'better-sqlite3';
import { initCollabServer } from './collab-server.js';
import { createLogger, isBenignSocketError } from './logger.js';
import { allowSameOriginWithoutBody } from './request-origin.js';

// adapter-node reads this when its handler loads, so set it before importing.
// Its own default (512K) rejects large schemas and database restores.
process.env.BODY_SIZE_LIMIT ||= '50M';
const { handler } = await import('./build/handler.js');

const log = createLogger('server');
const collabLog = createLogger('collab');

const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || 'data/erdmini.db';

const server = createServer((req, res) => {
  allowSameOriginWithoutBody(req);
  handler(req, res);
});

let collabDb = null;
let wss = null;

// Initialize WebSocket collaboration server with its own DB connection
try {
  collabDb = new Database(DB_PATH, { readonly: false });
  collabDb.pragma('journal_mode = WAL');
  collabDb.pragma('foreign_keys = ON');
  const collab = initCollabServer(server, collabDb);
  wss = collab.wss;
  globalThis.__erdmini_notifySchemaChange = collab.notifySchemaChange;
  globalThis.__erdmini_collabDatabase = collab;
  collabLog.info('WebSocket server initialized');
} catch (e) {
  collabLog.warn('Could not initialize WebSocket server', { error: e.message });
  collabLog.warn('Real-time collaboration will be disabled');
}

// Prevent unhandled socket errors from crashing the server
process.on('uncaughtException', (err) => {
  if (isBenignSocketError(err)) {
    log.warn('Connection reset', { error: err.message });
  } else {
    log.error('Uncaught exception', { error: err.message, stack: err.stack });
    process.exit(1);
  }
});

// Graceful shutdown
function shutdown(signal) {
  log.info(`Received ${signal}, shutting down...`);

  // Close WebSocket server and all connections
  if (wss) {
    for (const client of wss.clients) {
      client.terminate();
    }
    wss.close();
  }

  // Close the HTTP server
  server.close(() => {
    // Close DB connection
    if (collabDb) {
      try { collabDb.close(); } catch { /* ignore */ }
    }
    log.info('Shutdown complete');
    process.exit(0);
  });

  // Force exit after 5 seconds if graceful shutdown stalls
  setTimeout(() => {
    log.warn('Forcing exit after timeout');
    process.exit(1);
  }, 5000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(PORT, () => {
  log.info(`Listening on port ${PORT}`, { port: Number(PORT) });
});
