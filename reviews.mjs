import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createTwoFilesPatch, structuredPatch } from 'diff';

function tool(name, required, optional = []) {
  return { name, inputSchema: { type: 'object', required,
    properties: Object.fromEntries([...required, ...optional].map(key => [key, { type: 'string' }])) } };
}
const fields = ['old_file_path', 'new_file_path', 'new_file_contents', 'tab_name'];
export const reviewTools = [
  tool('openDiff', fields), tool('openReview', [...fields, 'old_file_contents']),
  tool('getReviewDraft', ['tab_name']),
  tool('updateDiff', ['tab_name', 'new_file_contents'], ['expected_revision']),
  tool('close_tab', ['tab_name']),
];
const result = (...items) => ({ content: items.map(text => ({ type: 'text', text })) });
const valid = text => typeof text === 'string' && !text.includes('\0') && Buffer.byteLength(text) <= 256 * 1024;

function snapshot(path) {
  const rel = relative(process.cwd(), path);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || /[\x00-\x1f]/.test(path))
    throw Error('Review must target a workspace file');
  for (let p = path; p !== process.cwd(); p = dirname(p)) {
    if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink())
      throw Error('Reviews through symlinks are not supported');
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > 256 * 1024) throw Error('Expected a small regular file');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
  if (!valid(text)) throw Error('Binary review not supported');
  return text;
}

// One stop per contiguous change. In the comparison, use the actual displayed
// snapshot (including context) rather than coordinates from a newer draft.
export function reviewHunk(base, text, comparison, row, backwards) {
  let stops;
  if (comparison) {
    stops = [];
    let inside = false, active;
    for (const [i, line] of text.split('\n').entries()) {
      if (line.startsWith('@@ ')) inside = true;
      if (inside && /^[+-]/.test(line)) {
        if (!active) {
          active = { start: i, count: 0, added: 0, removed: 0 };
          stops.push(active);
        }
        active.count = i - active.start + 1;
        if (line[0] === '+') active.added++; else active.removed++;
      } else if (!line.startsWith('\\')) active = undefined;
    }
  } else {
    const patch = structuredPatch('', '', base, text, '', '', { context: 0, timeout: 300 });
    if (!patch) return 'Diff too large to navigate';
    const last = text.split('\n').length - 1;
    stops = patch.hunks.map(h => ({ start: Math.min(last, h.newStart - 1),
      count: h.newLines, added: h.newLines, removed: h.oldLines }));
  }
  if (!stops.length) return 'Pi: no changes';
  const found = backwards ? stops.findLastIndex(h => h.start < row) : stops.findIndex(h => h.start > row);
  const index = found >= 0 ? found : backwards ? stops.length - 1 : 0;
  const { start, count, added, removed } = stops[index];
  return { start, count, note: `Pi hunk ${index + 1}/${stops.length} | +${added} -${removed} | line ${start + 1}` };
}

function remember(review, text) {
  if (review.proposal !== text) {
    review.proposal = text;
    review.revision = randomUUID();
  }
}

// The target is never written here. A private directory per review preserves
// the original filename for language detection and isolates same-name files.
export function createReviews(state = {}) {
  if (!state.dir) {
    state.dir = mkdtempSync(join(realpathSync(tmpdir()), 'pi-review-'));
    state.pending = new Map();
    state.awaitingSave = new Map();
    process.once('exit', () => rmSync(state.dir, { recursive: true, force: true }));
  }
  const { dir, pending, awaitingSave } = state;

  function settle(r, value) {
    const request = r.request;
    if (!request) return;
    clearTimeout(request.timer);
    r.request = null;
    rmSync(r.signal, { force: true });
    request.resolve(value);
  }

  function finish(r, accept, disconnected = false) {
    pending.delete(r.preview);
    settle(r, result('DIFF_CLOSED'));
    rmSync(r.folder, { recursive: true, force: true });
    if (disconnected) return;
    const status = accept ? 'FILE_SAVED' : 'DIFF_REJECTED';
    if (!r.staged) return r.reply(result(status, accept ? r.proposal : ''));
    r.owner.send(JSON.stringify({ jsonrpc: '2.0', method: 'review_resolved', params: {
      tab_name: r.tab, status, ...(accept ? { text: r.proposal } : {}),
    } }));
  }

  function handleDraft(r, request) {
    if (request.name === 'getReviewDraft') return result('DIFF_DRAFT', r.revision, r.proposal);
    if (request.args.expected_revision !== r.revision) return result('DIFF_STALE', r.revision);
    const text = request.args.new_file_contents;
    writeFileSync(r.preview, text, { mode: 0o600 });
    remember(r, text);
    return result('DIFF_UPDATED', r.revision);
  }

  function call(owner, { name, arguments: args }, reply) {
    const tab = args?.tab_name;
    if (!tab || typeof tab !== 'string') throw Error('Missing tab_name');
    const existing = [...pending.values()].find(r => r.owner === owner && r.tab === tab);
    if (name === 'close_tab') {
      if (existing) finish(existing, false);
      return reply(result('TAB_CLOSED'));
    }
    if (name === 'getReviewDraft' || name === 'updateDiff') {
      if (!existing?.staged) throw Error('No active staged review for this client');
      if (name === 'updateDiff' && !valid(args.new_file_contents)) throw Error('Invalid draft');
      if (existing.request) throw Error('Draft request already pending');
      const request = { name, args };
      if (!existing.open) return reply(handleDraft(existing, request));
      // Ask Steel for the live rope, not the possibly stale temporary file.
      // A marker avoids sending buffer contents on every keystroke.
      writeFileSync(existing.signal, '', { mode: 0o600 });
      return new Promise(resolve => {
        existing.request = { ...request, resolve, timer: setTimeout(() => {
          settle(existing, result('DIFF_UNAVAILABLE'));
        }, 2000) };
      }).then(reply);
    }
    if (!['openDiff', 'openReview'].includes(name) || existing || pending.size >= 8)
      throw Error('Unsupported, duplicate or excessive review');
    const { old_file_path: file, new_file_path: target, new_file_contents: proposal } = args;
    if (!file || file !== target || !valid(proposal)) throw Error('Expected a single text file up to 256 KiB');
    const path = resolve(file);
    const base = snapshot(path);
    const staged = name === 'openReview';
    if (staged && (base ?? '') !== args.old_file_contents) throw Error('Source changed before review');
    const folder = mkdtempSync(join(dir, 'draft-'));
    mkdirSync(join(folder, 'source'));
    const preview = join(folder, 'source', basename(path));
    writeFileSync(preview, proposal, { mode: 0o600, flag: 'wx' });
    const revision = randomUUID();
    pending.set(preview, { owner, tab, reply, path, base, proposal, preview, folder, staged,
      revision, signal: preview + '.pi-request', open: false });
    if (staged) reply(result('DIFF_OPENED', revision));
  }

  function decide({ action, preview, dirty, text, row, comparison, backwards, enabled }) {
    if (action === 'follow') {
      state.following = !!enabled;
      return 'ok';
    }
    if (action === 'restore') {
      const active = [...pending.values()].find(r => r.open);
      return JSON.stringify({ following: !!state.following, preview: active?.preview ?? false,
        source: active?.path ?? false, comparison: active ? join(active.folder, 'comparison.diff') : false });
    }
    if (action === 'review') {
      const next = pending.values().next().value;
      if (!next) return 'No pending Pi review';
      next.open = true;
      return next.preview;
    }
    if (action === 'saved') {
      const accepted = awaitingSave.get(preview);
      if (!accepted) return 'expired';
      if (snapshot(accepted.path) !== accepted.proposal) return 'waiting';
      awaitingSave.delete(preview);
      return accepted.path;
    }
    const r = pending.get(preview);
    if (!r) return 'No pending review for this buffer';
    if (action === 'reject') { finish(r, false); return 'ok'; }
    if (action === 'target') return r.path;
    if (action === 'label') return `${relative(process.cwd(), r.path)} | ${pending.size} pending`;
    if (!valid(text)) return 'Draft must be UTF-8 text up to 256 KiB';
    if (action === 'hunk') {
      const stop = reviewHunk(r.base ?? '', text, comparison, row, backwards);
      return typeof stop === 'string' ? stop : JSON.stringify(stop);
    }
    if (action === 'draft') {
      if (!r.request) return 'idle';
      remember(r, text);
      const response = handleDraft(r, r.request);
      if (response.content[0].text === 'DIFF_UPDATED') {
        r.request.applied = response;
        return 'reload';
      }
      settle(r, response);
      return 'ok';
    }
    if (action === 'applied') {
      if (!r.request?.applied || text !== r.proposal) return 'Update not confirmed';
      settle(r, r.request.applied);
      return 'ok';
    }
    if (action === 'diff' || action === 'summary') {
      const patch = createTwoFilesPatch(r.base === null ? '/dev/null' : r.path, r.path,
        r.base ?? '', text, '', '', { timeout: 300 });
      if (!patch) return 'Diff too large to display';
      if (action === 'summary') {
        const body = patch.slice(patch.indexOf('\n@@ '));
        const added = body.match(/^\+/gm)?.length ?? 0;
        const removed = body.match(/^-/gm)?.length ?? 0;
        return `Pi review +${added} -${removed} | ${pending.size} pending`;
      }
      const comparison = join(r.folder, 'comparison.diff');
      writeFileSync(comparison, patch, { mode: 0o600 });
      return comparison;
    }
    if (action !== 'accept') return 'Unknown review action';
    if (!Array.isArray(dirty) || dirty.includes(r.path)) return 'Unsaved changes: resolve them before accepting';
    if (snapshot(r.path) !== r.base) return 'Source changed; reject and retry';
    remember(r, text);
    awaitingSave.set(preview, { path: r.path, proposal: text });
    setTimeout(() => awaitingSave.delete(preview), 10000).unref();
    finish(r, true);
    return 'ok';
  }

  function disconnect(owner) {
    for (const review of pending.values()) {
      if (review.owner === owner) finish(review, false, true);
    }
  }
  return { call, decide, disconnect };
}
