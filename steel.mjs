import { createServer } from 'node:net';
import { once } from 'node:events';

// Steel has a built-in TCP writer. Keep this ingress separate from the
// WebSocket endpoint used by pi-ide and the stock Helix helper.
export async function listenForSteel(token, publish, decide) {
  const server = createServer(socket => {
    let frame = '';
    socket.setTimeout(2000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      frame += chunk;
      if (frame.length > 512 * 1024) return socket.destroy();
      if (!frame.includes('\n')) return;
      let message;
      try { message = JSON.parse(frame); } catch { return socket.destroy(); }
      if (message?.token !== token) return socket.destroy();
      const { payload } = message;
      if (payload?.action) {
        socket.pause();
        let reply;
        try { reply = decide(payload); } catch { reply = 'Review unavailable; reject and retry'; }
        return socket.end(reply + '\n');
      }
      socket.destroy();
      if (payload?.cleared === true) return publish({ cleared: true });
      if (typeof payload?.text !== 'string' || !payload.filePath || !payload.selection) return;
      publish(Buffer.byteLength(payload.text) > 65536 ? { cleared: true } : payload);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}
