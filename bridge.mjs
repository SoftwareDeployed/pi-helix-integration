import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, delimiter } from 'node:path';
import { spawn } from 'node:child_process';
import { WebSocketServer, WebSocket } from 'ws';

import { listenForSteel } from './steel.mjs';

const args = process.argv.slice(2);
const steel = args[0] === '--steel';
if (steel) args.shift();
const reviewModule = steel ? await import('./reviews.mjs') : null;
const reviews = reviewModule?.createReviews();
const authToken = randomUUID();
const server = new WebSocketServer({
  host: '127.0.0.1', port: 0, maxPayload: 512 * 1024,
  verifyClient: ({ req }) => req.headers['x-pi-ide-authorization'] === authToken,
});
await once(server, 'listening');
const { port } = server.address();
const directory = resolve(process.env.PI_IDE_LOCK_DIR ?? join(homedir(), '.pi', 'ide'));
mkdirSync(directory, { recursive: true, mode: 0o700 });
const lock = join(directory, port + '.lock');
writeFileSync(lock, JSON.stringify({
  pid: process.pid, port, authToken, ideName: 'Helix', workspaceFolders: [process.cwd()],
}), { flag: 'wx', mode: 0o600 });
process.on('exit', () => rmSync(lock, { force: true }));

const clients = new Set();
function publish(params) {
  const notification = JSON.stringify({ jsonrpc: '2.0', method: 'selection_changed', params });
  let delivered = false;
  for (const client of clients) {
    if (client.readyState !== WebSocket.OPEN) continue;
    client.send(notification);
    delivered = true;
  }
  return delivered;
}

server.on('connection', (socket, request) => {
  const sender = request.headers['x-helix-send'] === '1';
  socket.on('error', () => socket.terminate());
  socket.on('close', () => {
    clients.delete(socket);
    reviews?.disconnect(socket);
  });
  socket.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); }
    catch { return socket.close(1007); }
    if (sender) {
      return socket.send(publish(msg) ? 'ok' : 'Connect Pi with /ide first');
    }
    if (msg?.id == null) return;
    const reply = { jsonrpc: '2.0', id: msg.id };
    switch (msg.method) {
      case 'initialize':
        reply.result = {
          protocolVersion: '2024-11-05', capabilities: { tools: {} },
          serverInfo: { name: 'Helix', version: '0.1.0' },
        };
        break;
      case 'tools/list':
        clients.add(socket);
        reply.result = { tools: reviewModule?.reviewTools ?? [] };
        break;
      case 'tools/call':
        if (reviews && clients.has(socket) && ['openDiff', 'close_tab'].includes(msg.params?.name)) {
          try {
            return reviews.call(socket, msg.params, result => socket.send(JSON.stringify({ ...reply, result })));
          } catch (err) {
            reply.error = { code: -32602, message: err.message };
            break;
          }
        }
        reply.error = { code: -32601, message: 'Selection only or unsupported editor tool' };
        break;
      case 'ping':
        reply.result = {};
        break;
      default:
        reply.error = { code: -32601, message: 'Selection only: no editor tools or diff review' };
    }
    socket.send(JSON.stringify(reply));
  });
});

const root = import.meta.dirname;
const token = randomUUID();
const ingress = steel ? await listenForSteel(token, publish, reviews.decide) : null;
const adapter = steel ? {
  HELIX_STEEL_CONFIG: join(root, 'steel'),
  PI_HELIX_ADDRESS: '127.0.0.1:' + ingress.address().port,
  PI_HELIX_TOKEN: token,
} : {
  PATH: join(root, 'bin') + delimiter + process.env.PATH,
  PI_HELIX_LOCK: lock,
};
if (!steel) args.unshift('-c', join(root, 'helix.toml'));
const hx = spawn('hx', args, { stdio: 'inherit', env: { ...process.env, ...adapter } });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => hx.kill(signal));
}
try {
  const [code] = await once(hx, 'exit');
  process.exitCode = code ?? 1;
} finally {
  for (const socket of server.clients) socket.terminate();
  ingress?.close();
  server.close();
}
