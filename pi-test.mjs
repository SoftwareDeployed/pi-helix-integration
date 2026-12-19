import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

// Exercise the installed Pi runtime, not just the extension's WebSocket client.
// A local OpenAI-compatible endpoint captures requests without a model or key.
export async function startPi(t, dir) {
  const events = new EventEmitter();
  let proposal;
  const server = createServer(async (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    events.emit('request', JSON.parse(body).messages);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const delta = proposal ? {
      role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + proposal.id, type: 'function',
        function: { name: 'write', arguments: JSON.stringify({ path: proposal.path, content: proposal.content }) } }],
    } : { role: 'assistant', content: 'ok' };
    const chunk = { id: 'test', object: 'chat.completion.chunk', model: 'fixture',
      choices: [{ index: 0, delta, finish_reason: proposal ? 'tool_calls' : 'stop' }] };
    proposal = undefined;
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  writeFileSync(join(dir, 'models.json'), JSON.stringify({
    providers: { fixture: {
      baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
      api: 'openai-completions', apiKey: 'local-test', models: [{ id: 'fixture' }],
    } },
  }));
  const pi = spawn('pi', ['--mode', 'rpc', '--offline', '--no-session', '--tools', 'write',
    '--no-extensions', '--no-skills', '--no-mcp', '--no-context-files',
    '-e', join(import.meta.dirname, 'node_modules/@ldelossa/pi-ide/index.ts'),
    '-e', join(import.meta.dirname, 'helix-prompts.ts'),
    '--provider', 'fixture', '--model', 'fixture'], {
    cwd: dir, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir, PI_IDE_LOCK_DIR: dir,
      PI_HELIX_PROMPT_SOCKET: join(dir, 'prompt.sock') },
  });
  let diagnostics = '';
  pi.stderr.on('data', data => { diagnostics += data; });
  createInterface({ input: pi.stdout }).on('line', line => {
    diagnostics += line + '\n';
    if (!line.startsWith('{')) return;
    const msg = JSON.parse(line);
    events.emit(msg.command ?? msg.type, msg);
  });
  t.after(() => {
    pi.kill();
    server.close();
    server.closeAllConnections();
    if (!t.passed) t.diagnostic(diagnostics.slice(-1200));
  });
  const wait = name => once(events, name, { signal: AbortSignal.timeout(6000) });
  const command = data => pi.stdin.write(JSON.stringify(data) + '\n');
  const ready = wait('get_state');
  command({ type: 'get_state' });
  await ready;
  return async change => {
    proposal = change;
    const result = Promise.all([wait('request'), wait('agent_end')]);
    // null waits for a message sent from Helix rather than injecting an RPC prompt.
    if (change !== null) command({ type: 'prompt', message: change ? 'Propose the test change.' : 'Describe the editor context.' });
    const [[messages]] = await result;
    return JSON.stringify(messages);
  };
}
