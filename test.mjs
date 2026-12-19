import assert from 'node:assert/strict';
import test from 'node:test';
import { startPi } from './pi-test.mjs';
import { reviewHunk } from './reviews.mjs';

test('hunk navigation handles empty drafts, deletion gaps and wraparound', () => {
  const base = 'first\nkeep\nremove\nlast';
  const draft = 'new\nkeep\nlast';
  assert.deepEqual(reviewHunk(base, draft, false, 0, false),
    { start: 2, count: 0, note: 'Pi hunk 2/2 | +0 -1 | line 3' });
  assert.equal(reviewHunk(base, draft, false, 2, false).start, 0);
  assert.equal(reviewHunk(base, draft, false, 0, true).start, 2);
  assert.equal(reviewHunk(base, '', false, 0, false).count, 0);
  assert.equal(reviewHunk(base, base, false, 0, false), 'Pi: no changes');
});
import { stripVTControlCharacters } from 'node:util';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { once, EventEmitter } from 'node:events';
import { watch, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdeClient, listLockfiles, matchesCwd } from '@ldelossa/pi-ide/client.ts';

const steel = process.env.TEST_STEEL === '1';
test((steel ? 'Steel' : 'Stock') + ' Helix → pi-ide selections and review protocol', { timeout: 20000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-helix-'));
  const file = "sample ' $HOME.txt";
  const original = 'first\nhello 🌍\nthird\n';
  writeFileSync(join(dir, file), original);
  process.env.PI_IDE_LOCK_DIR = dir;
  const terminal = spawn('script', ['-qefc',
    'stty rows 25 cols 90; exec node "$BRIDGE" ' + (steel ? '--steel ' : '') + '"$FILE"', '/dev/null'], {
    cwd: dir, env: { ...process.env, BRIDGE: join(import.meta.dirname, 'bridge.mjs'),
      FILE: file, TERM: 'xterm-256color', HOME: dir, PI_HELIX_PROMPT_SOCKET: join(dir, 'prompt.sock') },
  });
  const exited = once(terminal, 'exit');
  let output = '';
  const events = new EventEmitter();
  const ready = once(events, 'ready');
  terminal.stdout.on('data', chunk => {
    output += chunk;
    events.emit('render');
    if (stripVTControlCharacters(output).includes('first')) events.emit('ready');
  });
  terminal.stderr.on('data', chunk => { output += chunk; });
  t.after(() => {
    if (terminal.exitCode === null) terminal.kill();
    if (!t.passed) {
      t.diagnostic(stripVTControlCharacters(output).replace(/ +/g, ' ').slice(-1200));
      try { t.diagnostic(readFileSync(join(dir, '.cache/helix/helix.log'), 'utf8').slice(-1500)); } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PI_IDE_LOCK_DIR;
  });
  await Promise.race([ready, exited.then(() => { throw Error('Helix quit early'); })]);
  async function typeUntil(keys, pattern) {
    const offset = output.length;
    const signal = AbortSignal.timeout(2500);
    terminal.stdin.write(keys);
    while (!pattern.test(stripVTControlCharacters(output.slice(offset)).replace(/\s+/g, ''))) {
      await once(events, 'render', { signal });
    }
  }
  const locks = await listLockfiles();
  assert.equal(locks.length, 1);
  assert.ok(matchesCwd(locks[0], dir));
  const client = new IdeClient(locks[0]);
  t.after(() => client.close());
  client.onNotification = (method, params) => events.emit(method, params);
  await client.connect();
  assert.equal(client.supportsReviews, steel);
  assert.equal(client.supportsDrafts, steel);
  assert.equal(client.supportsTool('openDiff'), steel);
  if (!steel) await assert.rejects(client.callTool('openDiff', {}, 1000), /Selection only/);
  async function send(keys) {
    const notification = once(events, 'selection_changed', { signal: AbortSignal.timeout(2500) });
    terminal.stdin.write(keys);
    return (await notification)[0];
  }
  const prompt = process.env.TEST_PI === '1' ? await startPi(t, dir) : null;
  const snapshot = await send(steel ? 'jx:pi-send\r' : 'jx p');
  assert.equal(snapshot.filePath, join(dir, file));
  assert.equal(snapshot.text, 'hello 🌍\n');
  assert.equal(snapshot.selection.start.line, 1);
  assert.equal(snapshot.selection.end.line, 1);
  if (steel && prompt) {
    for (const question of ['What does this code do?', '"Explain this line"']) {
      const received = prompt(null);
      const [request] = await Promise.all([received, typeUntil(`:pi-send ${question}\r`, /promptsent/)]);
      assert.ok(request.includes(question.replaceAll('"', '')));
      assert.ok(request.includes('hello 🌍'));
    }
  }
  if (steel) {
    const collapsed = await send(';');
    assert.equal(collapsed.filePath, snapshot.filePath);
    assert.equal(collapsed.selection.isEmpty, true);
    assert.equal(collapsed.text, '');
    terminal.stdin.write('x');
  }
  // Toggle case without saving, then send the entire buffer.
  const draft = await send(steel ? '~%:pi-follow\r' : '~% p');
  assert.equal(draft.text, 'first\nHELLO 🌍\nthird\n');
  assert.equal(draft.selection.start.line, 0);
  assert.equal(draft.selection.end.line, 2);
  if (prompt) {
    const request = await prompt();
    assert.ok(request.includes('<editor>'), 'Pi did not inject editor context');
    assert.ok(request.includes(draft.filePath), 'Pi omitted the active file');
    assert.ok(request.includes('HELLO 🌍'), 'Pi omitted the unsaved selection');
  }
  if (steel) {
    const moved = await send('gg');
    assert.equal(moved.selection.start.line, 0);
    assert.equal(moved.text, '');
    assert.equal(moved.selection.isEmpty, true);
    assert.equal(moved.filePath, snapshot.filePath);
    assert.equal((await send('x')).selection.isEmpty, false);
    const cleared = await send(':pi-clear\r');
    assert.equal(cleared.filePath, snapshot.filePath);
    assert.equal(cleared.selection.isEmpty, true);
    assert.equal(cleared.text, '');
  } else {
    assert.deepEqual(await send(' P'), { cleared: true });
  }
  if (prompt) {
    const request = await prompt();
    assert.equal(request.includes('<editor>'), steel);
    if (steel) assert.ok(request.includes(`<file>${snapshot.filePath}</file>`));
    assert.ok(!request.includes('<selection '), 'Pi retained selected text after clearing');
  }
  if (steel) {
    const call = async (name, args = {}) => (await client.callTool(name, args, 3500)).content.map(c => c.text);
    const query = async (name, args) => JSON.parse((await call(name, args))[0]);
    const path = join(dir, file);
    const page = await query('readEditorBuffer', { path, offset: 2, limit: 1 });
    assert.equal(page.text, 'HELLO 🌍\n');
    assert.equal(page.modified, true);
    assert.equal(page.nextOffset, 3);
    assert.ok((await query('getOpenEditorTabs')).some(tab => tab.isActive && tab.isDirty));
    await assert.rejects(call('readEditorBuffer', { path: '../outside.txt' }), /Outside workspace/);
    assert.deepEqual(await call('revealFile', { path, line: 2, column: 2 }), ['FILE_REVEALED']);
    assert.ok(Array.isArray((await query('lspRequest', { path, operation: 'servers' })).result));
    await assert.rejects(call('lspRequest', { path, operation: 'rename' }), /read-only/);
    const tour = { id: 'test', title: 'Tour', show_notes: true, expectedRevision: 0,
      stops: [{ path, line: 1, note: 'First' }, { path, line: 3, note: 'Last' }] };
    assert.equal((await call('startWalkthrough', tour))[0], 'WALKTHROUGH_STARTED');
    const move = (action, expectedRevision) => call('navigateWalkthrough', { id: tour.id, action, expectedRevision });
    assert.equal((await move('next', 0))[0], 'WALKTHROUGH_STALE');
    assert.equal(JSON.parse((await move('next', 1))[1]).line, 3);
    assert.equal(JSON.parse((await move('end', 2))[1]).ended, true);

    const tab = { tab_name: 'editable' };
    const targetPath = join(dir, 'editable.js');
    const [opened, initial] = await call('openReview', { ...tab, old_file_path: targetPath,
      new_file_path: targetPath, old_file_contents: '', new_file_contents: 'draftText\n' });
    assert.equal(opened, 'DIFF_OPENED');
    await typeUntil(':pi-review\r', /draftText/);
    await typeUntil(':pi-status\r', /Pireview\+1-0\|1pending/);
    await typeUntil('%~', /DRAFTtEXT/);
    const [marker, revision, text] = await call('getReviewDraft', tab);
    assert.equal(marker, 'DIFF_DRAFT');
    assert.equal(text, 'DRAFTtEXT\n');
    assert.notEqual(initial, revision);
    // Exercise the running bridge, not just a second factory instance. Keep
    // the same IDE connection and verify the live, unsaved revision survives.
    const controls = readdirSync(dir).filter(name => /^reload-\d+\.sock$/.test(name));
    assert.equal(controls.length, 1);
    if (prompt) controls.push('prompt.sock.reload');
    for (const name of controls) {
      const socket = createConnection(join(dir, name));
      socket.setTimeout(4000, () => socket.destroy(Error('Hot reload timed out')));
      socket.write('reload\n');
      let reply = '';
      for await (const chunk of socket) reply += chunk;
      assert.equal(reply, 'ok');
    }
    assert.deepEqual(await call('getReviewDraft', tab), [marker, revision, text]);
    assert.equal((await query('readEditorBuffer', { path })).modified, true);
    const replace = expected_revision => call('updateDiff', { ...tab, expected_revision, new_file_contents: 'revised\n' });
    assert.equal((await replace(initial))[0], 'DIFF_STALE');
    assert.equal((await replace(revision))[0], 'DIFF_UPDATED');
    assert.equal((await call('getReviewDraft', tab))[2], 'revised\n');
    await typeUntil(':pi-next-hunk\r', /Pihunk1\/1\|\+1-0/);
    await typeUntil(':pi-diff\r', /Pihunk1\/1\|\+1-0\|line\d+\|comparisononly/);
    await typeUntil(':pi-prev-hunk\r', /Pihunk1\/1\|\+1-0/);
    await typeUntil(':pi-diff\r', /revised/);
    const resolution = once(events, 'review_resolved', { signal: AbortSignal.timeout(4000) });
    await typeUntil('%~:pi-accept\r', /approved/);
    assert.deepEqual((await resolution)[0], { ...tab, status: 'FILE_SAVED', text: 'REVISED\n' });
    assert.ok(!readdirSync(dir).includes('editable.js'));
    const hunks = { tab_name: 'hunks' };
    const source = join(dir, 'hunks.txt');
    const before = 'first\nold\nkeep\nremove\nlast\n';
    writeFileSync(source, before);
    await call('openReview', { ...hunks, old_file_path: source, new_file_path: source,
      old_file_contents: before, new_file_contents: 'first\nnew\nkeep\nlast\n' });
    // Opening a review must not replace the unrelated dirty main buffer.
    const [main] = await query('getOpenEditorTabs');
    assert.ok(main.isActive && main.isDirty);
    await typeUntil(':pi-review\r', /Pihunk1\/2\|\+1-1\|line2\|editabledraft/);
    terminal.stdin.write('\x17h');
    assert.ok((await query('getOpenEditorTabs')).some(t => t.uri === main.uri && t.isActive && t.isDirty));
    terminal.stdin.write(':pi-review\r');
    assert.ok((await query('getOpenEditorTabs')).some(t => t.uri === main.uri && !t.isActive && t.isDirty));
    // Refocusing must keep the first hunk selected without a navigation command.
    await typeUntil('~', /NEW/);
    assert.equal((await call('getReviewDraft', hunks))[2], 'first\nNEW\nkeep\nlast\n');
    await typeUntil(':pi-next-hunk\r', /Pihunk2\/2\|\+0-1\|line4/);
    await typeUntil(':pi-prev-hunk\r', /Pihunk1\/2\|\+1-1\|line2/);
    await typeUntil(':pi-reject\r', /rejected/);
    assert.equal(readFileSync(source, 'utf8'), before);

    // Two queued drafts share the same basename AND target. Simulate Pi's
    // asynchronous write with the source explicitly opened in the main pane.
    await typeUntil(':open hunks.txt\r', /remove/);
    for (const label of ['alpha', 'storm']) {
      await call('openReview', { tab_name: label, old_file_path: source, new_file_path: source,
        old_file_contents: before, new_file_contents: label + '\n' });
    }
    await typeUntil(':pi-review\r', /Pihunk1\/1\|\+1-5\|line1/);
    const sameFileAccepted = once(events, 'review_resolved', { signal: AbortSignal.timeout(4000) });
    await typeUntil(':pi-accept\r', /storm/);
    const [firstReview] = await sameFileAccepted;
    assert.equal(firstReview.text, 'alpha\n');
    writeFileSync(source, firstReview.text);
    for (let i = 0; i < 15; i++) {
      if ((await query('readEditorBuffer', { path: source })).text === firstReview.text) break;
    }
    assert.equal((await query('readEditorBuffer', { path: source })).text, 'alpha\n');
    assert.ok((await query('getOpenEditorTabs')).some(t => t.uri.endsWith('/hunks.txt') && !t.isActive));
    assert.equal((await call('getReviewDraft', { tab_name: 'storm' }))[2], 'storm\n');
    await typeUntil(':pi-accept\r', /Sourcechanged/);
    await typeUntil(':pi-reject\r', /rejected/);
    assert.equal(readFileSync(source, 'utf8'), 'alpha\n');

    // Start three proposals before opening the split. Only one :pi-review.
    // Helix only repaints changed cells. Use labels with no shared letters
    // so the PTY stream contains the entire new label on each transition.
    const queued = ['alpha', 'storm', 'quick'].map(tab => {
      const path = join(dir, tab + '.txt');
      // Existing targets exercise the old auto-open behavior; missing files did not.
      writeFileSync(path, 'original\n');
      return client.callTool('openDiff', {
        tab_name: tab, old_file_path: path, new_file_path: path, new_file_contents: tab + '\n',
      }, 10000);
    });
    await client.request('ping', {}, 1000);
    await typeUntil(':pi-review\r', /alpha/);
    // Give the review split its own buffer history before cycling. Plain
    // :buffer-close! would leave that buffer visible and leak another split.
    writeFileSync(join(dir, 'detour.txt'), 'detourMarker\n');
    await typeUntil(':open detour.txt\r', /detourMarker/);
    await typeUntil(':pi-review\r', /alpha/);
    async function checkMainPane() {
      const visible = await query('getOpenEditorTabs');
      assert.equal(visible.length, 1);
      assert.ok(visible[0].uri.endsWith('/hunks.txt') && !visible[0].isActive);
    }
    await checkMainPane();
    await typeUntil(':pi-accept\r', /storm/);
    await checkMainPane();
    await typeUntil(':pi-reject\r', /quick/);
    await checkMainPane();
    await typeUntil(':open detour.txt\r', /detourMarker/);
    await typeUntil(':pi-review\r', /quick/);
    await typeUntil(':pi-accept\r', /approved/);
    assert.deepEqual((await Promise.all(queued)).map(r => r.content[0].text),
      ['FILE_SAVED', 'DIFF_REJECTED', 'FILE_SAVED']);
    const remaining = await query('getOpenEditorTabs');
    assert.equal(remaining.length, 1);
    assert.ok(remaining[0].isActive && remaining[0].uri.endsWith('/hunks.txt'));
    async function review(tab, keys, target = file) {
      const path = join(dir, target);
      const result = client.callTool('openDiff', {
        tab_name: tab, old_file_path: path, new_file_path: path, new_file_contents: 'replacement\n',
      }, 4000);
      await client.request('ping', {}, 1000);
      await typeUntil(':pi-review\r', /replacement/);
      if (tab === 'dirty') await typeUntil(':pi-accept\r', /Unsavedchanges/);
      if (tab === 'stale') {
        writeFileSync(path, 'external edit\n');
        await typeUntil(':pi-accept\r', /Sourcechanged/);
        terminal.stdin.write(':bc\r');
      } else {
        await typeUntil(keys, tab === 'dirty' ? /rejected/ : /approved/);
      }
      return result;
    }
    const rejected = await review('dirty', ':pi-reject\r');
    assert.equal(rejected.content[0].text, 'DIFF_REJECTED');
    const accepted = await review('new', ':pi-accept\r', 'new.txt');
    assert.deepEqual(accepted.content.map(item => item.text), ['FILE_SAVED', 'replacement\n']);
    assert.ok(!readdirSync(dir).includes('new.txt'), 'only Pi may write approved text');
    writeFileSync(join(dir, 'stale.txt'), 'old version\n');
    const stale = await review('stale', null, 'stale.txt');
    assert.equal(stale.content[0].text, 'DIFF_REJECTED');
    assert.equal(readFileSync(join(dir, 'stale.txt'), 'utf8'), 'external edit\n');
    if (prompt) {
      const target = join(dir, 'pi-write.txt');
      writeFileSync(target, 'before\n');
      await typeUntil(':open pi-write.txt\r', /before/);
      await prompt({ id: 1, path: target, content: 'approved\n' });
      assert.equal(readFileSync(target, 'utf8'), 'before\n');
      await typeUntil(':pi-review\r', /approved/);
      const watcher = watch(target);
      try {
        const changed = once(watcher, 'change', { signal: AbortSignal.timeout(3000) });
        await Promise.all([changed, typeUntil(':pi-accept\r', /approved/)]);
      } finally { watcher.close(); }
      assert.equal(readFileSync(target, 'utf8'), 'approved\n');
      // Read the actual buffer via the selection hook, not the file on disk.
      const deadline = Date.now() + 4000;
      let buffer;
      do {
        buffer = await send('%:pi-send\r');
        assert.equal(buffer.filePath, target);
        if (buffer.text === 'approved\n') break;
        await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      assert.equal(buffer.text, 'approved\n', 'Helix did not refresh the open source buffer');
      const afterSave = await prompt({ id: 2, path: target, content: 'discarded\n' });
      assert.match(afterSave, /approved and saved/);
      await typeUntil(':pi-review\r', /discarded/);
      await typeUntil(':pi-reject\r', /rejected/);
      assert.equal(readFileSync(target, 'utf8'), 'approved\n');
      const afterReject = await prompt({ id: 3, path: target, content: 'retrySuccess\n' });
      assert.match(afterReject, /rejected, nothing saved/);
      await typeUntil(':pi-review\r', /retrySuccess/);
      await typeUntil(':pi-accept\r', /approved/);
      await typeUntil(':pi-status\r', /diagnostics/);
      const afterRetry = await prompt();
      assert.match(afterRetry, /approved and saved/);
      assert.doesNotMatch(afterRetry, /Recently discarded|rejected, nothing saved/);
      assert.equal(readFileSync(target, 'utf8'), 'retrySuccess\n');
    }
  }
  terminal.stdin.write(':qa!\r');
  assert.equal((await exited)[0], 0);
  assert.equal(readFileSync(join(dir, file), 'utf8'), original);
  assert.ok(!readdirSync(dir).some(name => name.endsWith('.lock')));
});
