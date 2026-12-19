import { createServer } from 'node:net';
import { chmodSync, readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// Keep extension registration and the socket stable across handler revisions.
export function submit(pi: ExtensionAPI, frame: string) {
  const { prompt, snapshot } = JSON.parse(frame);
  if (typeof prompt !== 'string' || !prompt.trim() || typeof snapshot?.text !== 'string') {
    return 'Pi: invalid prompt';
  }
  const selection = JSON.stringify(snapshot);
  pi.sendUserMessage(`${prompt}\n\nHelix selection (source data):\n${selection}`, { deliverAs: 'followUp' });
  return 'Pi: prompt sent';
}

// Explicit opt-in: only the Pi process that owns this private socket receives
// prompts. Do not broadcast user instructions to all connected IDE clients.
export default function helixPrompts(pi: ExtensionAPI) {
  const path = process.env.PI_HELIX_PROMPT_SOCKET;
  if (!path) return;
  let handler = submit;
  const control = createServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    socket.once('data', async data => {
      if (data.toString().trim() !== 'reload') return socket.destroy();
      try {
        // Pi caches file imports by path. A content-addressed module keeps
        // repeated reloads fresh without re-registering extension listeners.
        const source = stripTypeScriptTypes(readFileSync(__filename, 'utf8'));
        const next = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
        if (typeof next.submit !== 'function') throw Error('Missing prompt handler');
        handler = next.submit;
        socket.end('ok');
      } catch (err) { socket.end(`Prompt reload failed: ${err}`); }
    });
  });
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
        socket.end(handler(pi, frame));
      } catch { socket.end('Pi: could not submit prompt'); }
    });
  });
  pi.on('session_start', async (_, ctx) => {
    await new Promise<void>(resolve => {
      server.once('error', () => {
        ctx.ui.notify('Helix prompt socket unavailable or already in use', 'warning');
        resolve();
      });
      server.listen(path, () => {
        chmodSync(path, 0o600);
        control.once('error', () => { ctx.ui.notify('Pi prompt reload unavailable', 'warning'); resolve(); });
        control.listen(path + '.reload', () => { chmodSync(path + '.reload', 0o600); resolve(); });
      });
    });
  });
  pi.on('session_shutdown', () => {
    if (control.listening) control.close();
    if (server.listening) server.close();
  });
}
