import { createServer } from 'node:net';
import { chmodSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// Explicit opt-in: only the Pi process that owns this private socket receives
// prompts. Do not broadcast user instructions to all connected IDE clients.
export default function helixPrompts(pi: ExtensionAPI) {
  const path = process.env.PI_HELIX_PROMPT_SOCKET;
  if (!path) return;
  const server = createServer(socket => {
    let frame = '';
    socket.setEncoding('utf8');
    socket.setTimeout(2000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('data', chunk => {
      frame += chunk;
      if (frame.length > 512 * 1024) return socket.destroy();
      if (!frame.includes('\n')) return;
      socket.pause();
      try {
        const { prompt, snapshot } = JSON.parse(frame);
        if (typeof prompt !== 'string' || !prompt.trim() || typeof snapshot?.text !== 'string') {
          return socket.end('Pi: invalid prompt');
        }
        // Keep the original selection with its question even if the user moves
        // the cursor while this message is queued behind an active turn.
        const selection = JSON.stringify(snapshot);
        pi.sendUserMessage(`${prompt}\n\nHelix selection (source data):\n${selection}`, { deliverAs: 'followUp' });
        socket.end('Pi: prompt sent');
      } catch { socket.end('Pi: could not submit prompt'); }
    });
  });
  pi.on('session_start', async (_, ctx) => {
    await new Promise<void>(resolve => {
      server.once('error', () => {
        ctx.ui.notify('Helix prompt socket unavailable or already in use', 'warning');
        resolve();
      });
      server.listen(path, () => { chmodSync(path, 0o600); resolve(); });
    });
  });
  pi.on('session_shutdown', () => { if (server.listening) server.close(); });
}
