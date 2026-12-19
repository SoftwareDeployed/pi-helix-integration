import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, delimiter } from 'node:path';
import { spawn } from 'node:child_process';
import { WebSocketServer, WebSocket } from 'ws';

import { createServer } from 'node:net';
import { chmodSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
const steel = args[0] === '--steel';
if (steel) args.shift();
// Connections, temporary directories and outstanding requests belong to this
// host. Only replace handlers once the whole candidate generation is ready.
const reviewState = {}, editorState = {};
let reviews, editor, reviewModule, steelConnection, tools = [];
let loading;
async function loadHandlers() {
  const modules = ['reviews.mjs', 'editor-rpc.mjs', 'steel.mjs'];
  const [review, rpc, ingress] = await Promise.all(modules.map(file => {
    const url = new URL(file, import.meta.url);
    url.search = createHash('sha256').update(readFileSync(url)).digest('hex');
    return import(url.href);
  }));
  const nextReviews = review.createReviews(reviewState);
  const nextEditor = rpc.createEditorRPC(editorState);
  const nextTools = [...review.reviewTools, ...rpc.editorTools];
  if (![nextReviews.call, nextReviews.disconnect, nextReviews.decide, nextEditor.call,
    nextEditor.disconnect, nextEditor.exchange, ingress.steelConnection].every(fn => typeof fn === 'function') ||
    nextEditor.signal !== editorState.signal) throw Error('Incompatible bridge handlers');
  reviews = nextReviews;
  editor = nextEditor;
  reviewModule = review;
  steelConnection = ingress.steelConnection;
  tools = nextTools;
}
if (steel) await loadHandlers();
const authToken = randomUUID();
const server = new WebSocketServer({
  host: '127.0.0.1', port: 0, maxPayload: 4 * 1024 * 1024,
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
    editor?.disconnect(socket);
  });
  socket.on('message', async raw => {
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
        reply.result = { tools };
        break;
      case 'tools/call':
        if (steel && clients.has(socket) && tools.some(tool => tool.name === msg.params?.name)) {
          try {
            if (reviewModule.reviewTools.some(tool => tool.name === msg.params.name)) {
              return await reviews.call(socket, msg.params, result => {
                if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ ...reply, result }));
              });
            }
            reply.result = await editor.call(socket, msg.params);
            break;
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
const ingress = steel ? createServer(socket => steelConnection(socket, token, publish, payload =>
  ['poll', 'reply'].includes(payload.action) ? editor.exchange(payload) : reviews.decide(payload))) : null;
if (ingress) {
  ingress.listen(0, '127.0.0.1');
  await once(ingress, 'listening');
}
// A private per-process socket, never a WebSocket method available to IDE clients.
const control = steel && process.env.PI_IDE_LOCK_DIR ? createServer(socket => {
  socket.on('error', () => socket.destroy());
  socket.setTimeout(5000, () => socket.destroy());
  socket.once('data', async data => {
    if (data.toString().trim() !== 'reload') return socket.destroy();
    if (loading) return socket.end('Reload in progress');
    try {
      loading = loadHandlers();
      await loading;
      socket.end('ok');
    } catch (err) { socket.end(`Bridge reload failed: ${err.message}`); }
    finally { loading = undefined; }
  });
}) : null;
if (control) {
  const path = join(directory, `reload-${process.pid}.sock`);
  control.listen(path);
  await once(control, 'listening');
  chmodSync(path, 0o600);
}
const adapter = steel ? {
  PI_HELIX_RPC_SIGNAL: editor.signal,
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
  control?.close();
  ingress?.close();
  server.close();
}
