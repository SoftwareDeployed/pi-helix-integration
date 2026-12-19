import assert from 'node:assert/strict';
import test from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdeClient, listLockfiles, matchesCwd } from '@ldelossa/pi-ide/client.ts';

test('Helix → pi-ide selection, clear and review refusal', { timeout: 10000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-helix-'));
  const file = "sample ' $HOME.txt";
  const original = 'first\nhello 🌍\nthird\n';
  writeFileSync(join(dir, file), original);
  process.env.PI_IDE_LOCK_DIR = dir;
  const terminal = spawn('script', ['-qefc',
    'stty rows 25 cols 90; exec node "$BRIDGE" "$FILE"', '/dev/null'], {
    cwd: dir, env: { ...process.env, BRIDGE: join(import.meta.dirname, 'bridge.mjs'),
      FILE: file, TERM: 'xterm-256color', HOME: dir },
  });
  const exited = once(terminal, 'exit');
  let output = '';
  const events = new EventEmitter();
  const ready = once(events, 'ready');
  terminal.stdout.on('data', chunk => {
    output += chunk;
    if (stripVTControlCharacters(output).includes('first')) events.emit('ready');
  });
  terminal.stderr.on('data', chunk => { output += chunk; });
  t.after(() => {
    if (terminal.exitCode === null) terminal.kill();
    if (!t.passed) t.diagnostic(stripVTControlCharacters(output).slice(-800));
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PI_IDE_LOCK_DIR;
  });
  await Promise.race([ready, exited.then(() => { throw Error('Helix quit early'); })]);
  const locks = await listLockfiles();
  assert.equal(locks.length, 1);
  assert.ok(matchesCwd(locks[0], dir));
  const client = new IdeClient(locks[0]);
  t.after(() => client.close());
  client.onNotification = (method, params) => events.emit(method, params);
  await client.connect();
  assert.equal(client.supportsReviews, false);
  await assert.rejects(client.callTool('openDiff', {}, 1000), /Selection only/);
  async function send(keys) {
    const notification = once(events, 'selection_changed', { signal: AbortSignal.timeout(2500) });
    terminal.stdin.write(keys);
    return (await notification)[0];
  }
  const snapshot = await send('jx p');
  assert.equal(snapshot.filePath, join(dir, file));
  assert.equal(snapshot.text, 'hello 🌍\n');
  assert.equal(snapshot.selection.start.line, 1);
  assert.equal(snapshot.selection.end.line, 1);
  // Toggle case without saving, then send the entire buffer.
  const draft = await send('~% p');
  assert.equal(draft.text, 'first\nHELLO 🌍\nthird\n');
  assert.equal(draft.selection.start.line, 0);
  assert.equal(draft.selection.end.line, 2);
  assert.deepEqual(await send(' P'), { cleared: true });
  terminal.stdin.write(':q!\r');
  assert.equal((await exited)[0], 0);
  assert.equal(readFileSync(join(dir, file), 'utf8'), original);
  assert.ok(!readdirSync(dir).some(name => name.endsWith('.lock')));
});
