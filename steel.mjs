import { createServer, createConnection } from 'node:net';
import { once } from 'node:events';

function ask({ prompt, snapshot }, editor, publish) {
  const path = process.env.PI_HELIX_PROMPT_SOCKET;
  if (!path) return editor.end('Pi: enable helix-prompts.ts in the launcher\n');
  if (typeof prompt !== 'string' || !prompt.trim() || typeof snapshot?.text !== 'string' ||
      Buffer.byteLength(snapshot.text) > 65536) return editor.end('Pi: invalid or oversized selection\n');
  if (!publish(snapshot)) return editor.end('Pi: connect with /ide first\n');
  const pi = createConnection(path);
  let response = '';
  pi.setEncoding('utf8');
  pi.setTimeout(1000, () => pi.destroy(new Error('timeout')));
  pi.once('connect', () => pi.write(JSON.stringify({ prompt, snapshot }) + '\n'));
  pi.on('data', chunk => { response += chunk; });
  pi.once('error', () => editor.end('Pi: prompt receiver unavailable\n'));
  pi.once('end', () => editor.end((response || 'Pi: no confirmation') + '\n'));
}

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
      // Draft and buffer replies can contain JSON-escaped Unicode and controls.
      if (frame.length > 4 * 1024 * 1024) return socket.destroy();
      if (!frame.includes('\n')) return;
      let message;
      try { message = JSON.parse(frame); } catch { return socket.destroy(); }
      if (message?.token !== token) return socket.destroy();
      const { payload } = message;
      if (payload?.action) {
        socket.pause();
        if (payload.action === 'ask') return ask(payload, socket, publish);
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
