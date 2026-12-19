import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createTwoFilesPatch } from 'diff';

function tool(name, fields) {
  return { name, inputSchema: { type: 'object', required: fields,
    properties: Object.fromEntries(fields.map(key => [key, { type: 'string' }])) } };
}

export const reviewTools = [
  tool('openDiff', ['old_file_path', 'new_file_path', 'new_file_contents', 'tab_name']),
  tool('close_tab', ['tab_name']),
];

function snapshot(path) {
  const rel = relative(process.cwd(), path);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || /[\x00-\x1f]/.test(path))
    throw Error('Review must target a workspace file');
  // Check existing ancestors too, including when proposing a new file.
  for (let p = path; p !== process.cwd(); p = dirname(p)) {
    if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink())
      throw Error('Reviews through symlinks are not supported');
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > 256 * 1024) throw Error('Expected a small regular file');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
  if (text.includes('\0')) throw Error('Binary review not supported');
  return text;
}

// Only Pi writes the target. This process owns disposable unified diffs.
export function createReviews() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'pi-review-'));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  const pending = new Map();
  // Legacy openDiff resolves before Pi performs its asynchronous disk write.
  const awaitingSave = new Map();

  function finish(review, accept) {
    pending.delete(review.preview);
    rmSync(review.preview, { force: true });
    const content = [{ type: 'text', text: accept ? 'FILE_SAVED' : 'DIFF_REJECTED' }];
    if (accept) content.push({ type: 'text', text: review.proposal });
    review.reply({ content });
  }

  function call(owner, { name, arguments: args }, reply) {
    const tab = args?.tab_name;
    if (!tab || typeof tab !== 'string') throw Error('Missing tab_name');
    const existing = [...pending.values()].find(r => r.owner === owner && r.tab === tab);
    if (name === 'close_tab') {
      if (existing) finish(existing, false);
      return reply({ content: [] });
    }
    if (name !== 'openDiff' || existing || pending.size >= 8) throw Error('Unsupported or duplicate review');
    const { old_file_path: file, new_file_path: target, new_file_contents: proposal } = args;
    if (!file || file !== target || typeof proposal !== 'string' || proposal.includes('\0')
        || Buffer.byteLength(proposal) > 256 * 1024) throw Error('Expected a single text file up to 256 KiB');
    const path = resolve(file);
    const base = snapshot(path);
    const diff = createTwoFilesPatch(base === null ? '/dev/null' : path, path, base ?? '', proposal,
      '', '', { timeout: 300 });
    if (!diff) throw Error('Diff too large to review');
    const preview = join(dir, randomUUID() + '.diff');
    const body = 'Pi review: :pi-accept or :pi-reject (preview only)\n' + diff;
    writeFileSync(preview, body, { mode: 0o600, flag: 'wx' });
    pending.set(preview, { owner, tab, reply, path, base, proposal, preview, body });
    // The legacy openDiff request stays pending until the editor decides.
  }

  function decide({ action, preview, dirty }) {
    if (action === 'review') return pending.keys().next().value ?? 'No pending Pi review';
    if (action === 'saved') {
      const accepted = awaitingSave.get(preview);
      if (!accepted) return 'expired';
      if (snapshot(accepted.path) !== accepted.proposal) return 'waiting';
      awaitingSave.delete(preview);
      return accepted.path;
    }
    const review = pending.get(preview);
    if (!review) return 'No pending review for this buffer';
    if (action === 'accept') {
      if (!Array.isArray(dirty) || dirty.includes(review.path) || dirty.includes(preview))
        return 'Unsaved changes: resolve them before accepting';
      if (readFileSync(preview, 'utf8') !== review.body) return 'Preview changed; reject and retry';
      if (snapshot(review.path) !== review.base) return 'Source changed; reject and retry';
      awaitingSave.set(preview, { path: review.path, proposal: review.proposal });
      setTimeout(() => awaitingSave.delete(preview), 10000).unref();
    } else if (action !== 'reject') return 'Unknown review action';
    finish(review, action === 'accept');
    return 'ok';
  }

  function disconnect(owner) {
    for (const [path, review] of pending) {
      if (review.owner !== owner) continue;
      pending.delete(path);
      rmSync(path, { force: true });
    }
  }

  return { call, decide, disconnect };
}
