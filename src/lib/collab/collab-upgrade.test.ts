// @vitest-environment node
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { runMigrations } from '../server/migrate';

// Through a variable: collab-server.js is plain JS outside the type-checked sources.
const modulePath = '../../../collab-server.js';

let server: Server;
let collab: { wss: { close(): void; clients: Set<{ terminate(): void }> } };
let port: number;

beforeEach(async () => {
  const db = new Database(':memory:');
  runMigrations(db);
  db.prepare("INSERT INTO users (id, username, display_name) VALUES ('u', 'u', 'u')").run();
  db.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES ('valid', 'u', '2999-01-01T00:00:00Z')").run();
  server = createServer((_req, res) => res.end('ok'));
  const { initCollabServer } = await import(/* @vite-ignore */ modulePath);
  collab = initCollabServer(server, db);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  for (const client of collab.wss.clients) client.terminate();
  collab.wss.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

function rawUpgrade(target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let data = '';
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('close', () => resolve(data));
    socket.on('error', reject);
    socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  });
}

it.each(['//', '///', 'http://[', '/other'])('answers an unauthenticated upgrade for %s and keeps serving', async (target) => {
  expect(await rawUpgrade(target)).toMatch(/^HTTP\/1\.1 4\d\d/);
  expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('ok');
});

it.each(['/collab', '/erdmini/collab'])('requires a session on %s', async (path) => {
  expect(await rawUpgrade(path)).toMatch(/^HTTP\/1\.1 401/);
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { cookie: 'erdmini_session=valid' } });
  await new Promise<void>((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  ws.terminate();
});
