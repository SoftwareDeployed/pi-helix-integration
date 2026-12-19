import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const schemas = JSON.parse(readFileSync(new URL('./node_modules/@ldelossa/pi-ide/protocol/inputs.schema.json', import.meta.url))).definitions;
const methods = { document_symbols: 'documentSymbol', hover: 'hover', definition: 'definition',
  references: 'references', declaration: 'declaration', implementation: 'implementation',
  type_definition: 'typeDefinition', document_highlights: 'documentHighlight', signature_help: 'signatureHelp' };
export const editorTools = ['getOpenEditorTabs', 'getDiagnostics', 'readEditorBuffer', 'revealFile',
  'startWalkthrough', 'navigateWalkthrough', 'lspRequest'].map(name => ({ name, inputSchema: structuredClone(schemas[name]) }));
editorTools.at(-1).inputSchema.properties.operation.enum = ['servers', ...Object.keys(methods)];
const result = (...items) => ({ content: items.map(text => ({ type: 'text', text })) });
const json = value => result(JSON.stringify(value));
const uri = path => pathToFileURL(path).href;
function workspace(file) {
  if (!file || typeof file !== 'string' || /[\x00-\x1f]/.test(file)) throw Error('Invalid editor path');
  const path = resolve(file);
  const rel = relative(process.cwd(), path);
  if (!rel || rel === '..' || rel.startsWith('..' + sep)) throw Error('Outside workspace');
  return path;
}
function location(stop) {
  const path = workspace(stop.path);
  if (realpathSync(path) !== path || !statSync(path).isFile() || /:\d+(:\d+)?$/.test(path))
    throw Error('Navigation requires an existing workspace file without symlinks');
  const { line, column = 1 } = stop;
  if (![line, column].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('Invalid editor position');
  return { path, line, column };
}
function page(path, { text, modified }, { offset = 1, limit = 200, continuation }) {
  const revision = createHash('sha256').update(path).update('\0').update(text).digest('hex');
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [''];
  let skip = 0;
  if (continuation !== undefined) {
    const [rev, row, col] = String(continuation).split(':');
    if (rev !== revision) throw Error('Buffer changed; restart reading');
    offset = Number(row); skip = Number(col);
  }
  if (![offset, limit, skip].every(Number.isSafeInteger) || offset < 1 || offset > lines.length || limit < 1 ||
      skip < 0 || skip > lines[offset - 1].length) throw Error('Invalid page');
  const out = { path, modified, revision, offset, totalLines: lines.length, text: '' };
  for (let row = offset; row <= lines.length; row++) {
    const line = lines[row - 1].slice(skip);
    if (row - offset >= limit || (out.text && out.text.length + line.length > 32000)) {
      out.nextOffset = row; break;
    }
    if (line.length > 32000) {
      const count = /[\uD800-\uDBFF]/.test(line[31999]) ? 31999 : 32000;
      out.text = line.slice(0, count); out.clippedLine = true;
      out.continuation = `${revision}:${row}:${skip + count}`; break;
    }
    out.text += line; skip = 0;
  }
  return out;
}

// Steel polls a private marker, not a TCP connection on each idle tick.
// The marker contains no request data. Payloads use the authenticated channel.
export function createEditorRPC(state = {}) {
  if (!state.signal) {
    const folder = mkdtempSync(join(tmpdir(), 'pi-editor-'));
    state.signal = join(folder, 'ready');
    state.requests = new Map();
    state.tours = new Map();
    process.once('exit', () => rmSync(folder, { recursive: true, force: true }));
  }
  const { signal, requests, tours } = state;
  function settle(id, data, error) {
    const req = requests.get(id);
    if (!req) return;
    clearTimeout(req.timer);
    requests.delete(id);
    if (!requests.size) rmSync(signal, { force: true });
    if (error) req.reject(Error(error)); else req.resolve(data);
  }
  function dispatch(owner, op, args = {}) {
    if (requests.size >= 32 || owner.readyState !== 1) throw Error('Editor busy or disconnected');
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      writeFileSync(signal, '', { mode: 0o600 });
      const timer = setTimeout(() => settle(id, null, 'Helix request timed out'), op === 'lsp' ? 4500 : 1800);
      requests.set(id, { owner, resolve, reject, timer, frame: { id, op, ...args } });
    });
  }
  function exchange(msg) {
    if (msg.action === 'reply') { settle(msg.id, msg.data, msg.error); return 'ok'; }
    const frames = [];
    for (const req of requests.values()) {
      if (!req.sent) { req.sent = true; frames.push(req.frame); }
    }
    rmSync(signal, { force: true });
    return JSON.stringify(frames);
  }
  async function walk(owner, name, a) {
    const old = tours.get(owner) ?? { revision: 0, snapshot: { id: '', ended: true } };
    const start = name === 'startWalkthrough';
    const reply = marker => result(marker, JSON.stringify(old.snapshot));
    if (!start && a.action === 'status') return reply('WALKTHROUGH_STATUS');
    if (old.busy || (a.expectedRevision !== undefined && a.expectedRevision !== old.revision) ||
        (!start && (old.snapshot.ended || (a.id && a.id !== old.snapshot.id)))) return reply('WALKTHROUGH_STALE');
    if (start && (!Array.isArray(a.stops) || !a.stops.length || a.stops.length > 100)) throw Error('Invalid stops');
    const tour = start ? a : old.tour;
    const action = start ? 'start' : a.action;
    const index = start ? 1 : action === 'jump' ? a.index : old.snapshot.index + (action === 'next' ? 1 : action === 'back' ? -1 : 0);
    if (!Number.isInteger(index) || index < 1 || index > tour.stops.length) return reply('WALKTHROUGH_BOUNDARY');
    if (!['start','next','back','jump','peek','dismiss','end'].includes(action)) throw Error('Unsupported walkthrough action');
    old.busy = true; tours.set(owner, old);
    try {
      const stop = tour.stops[index - 1];
      const state = { id: tour.id, revision: old.revision + 1, origin: 'pi' };
      if (action === 'end') Object.assign(state, { ended: true, change: 'end' });
      else {
        const point = location(stop);
        const visible = action === 'peek' || (action !== 'dismiss' && !!tour.show_notes);
        const visibility = ['peek', 'dismiss'].includes(action);
        const note = visible ? `[${index}/${tour.stops.length}] ${stop.note}`.replace(/[\x00-\x1f]/g, ' ').slice(0, 300) : '';
        await dispatch(owner, visibility ? 'note' : 'reveal', { ...point, note });
        Object.assign(state, point, { index, total: tour.stops.length, title: tour.title, note: stop.note,
          noteShown: visible, peekVisible: visible, change: visibility ? 'visibility' : 'visit' });
      }
      if (owner.readyState !== 1) throw Error('Editor disconnected');
      tours.set(owner, { tour, revision: state.revision, snapshot: state });
      owner.send(JSON.stringify({ jsonrpc: '2.0', method: 'walkthrough_changed', params: state }));
      return result(start ? 'WALKTHROUGH_STARTED' : 'WALKTHROUGH_MOVED', JSON.stringify(state));
    } finally { old.busy = false; }
  }
  async function call(owner, { name, arguments: a = {} }) {
    const send = (op, args) => dispatch(owner, op, args);
    if (name === 'startWalkthrough' || name === 'navigateWalkthrough') return walk(owner, name, a);
    if (name === 'revealFile') {
      await send('reveal', { ...location(a), note: '' });
      return result('FILE_REVEALED');
    }
    if (name === 'getOpenEditorTabs' || name === 'getDiagnostics') {
      const docs = (await send('documents')).filter(doc => {
        try { return workspace(doc.path) === doc.path; } catch { return false; }
      });
      if (name === 'getOpenEditorTabs') return json(docs.filter(d => d.visible).map(d => ({
        uri: uri(d.path), isActive: d.active, isDirty: d.dirty, languageId: d.language || 'plaintext',
      })));
      // Steel exposes counts, not diagnostic locations. Do not invent a range.
      return json(Object.fromEntries(docs.filter(d => !a.uri || uri(d.path) === a.uri).map(d => [uri(d.path), d.counts])));
    }
    const path = workspace(a.path);
    if (name === 'readEditorBuffer') return json(page(path, await send('buffer', { path }), a));
    if (name !== 'lspRequest') throw Error('Unsupported editor operation');
    const clients = await send('servers', { path });
    const servers = clients.map((c, i) => ({ id: i + 1, name: c.name, readiness: c.ready ? 'ready' : 'initializing',
      operations: c.ready ? Object.keys(methods) : [] }));
    if (a.operation === 'servers') return json({ result: servers });
    if (!Object.hasOwn(methods, a.operation)) throw Error('Only supported read-only LSP methods are allowed');
    const server = servers.find(s => s.id === (a.server_id ?? (servers.length === 1 ? 1 : 0)));
    if (!server || server.readiness !== 'ready') throw Error('Select an initialized server on the active file');
    const positionEncoding = clients[server.id - 1].encoding;
    const params = { textDocument: { uri: uri(path) } };
    if (a.operation !== 'document_symbols') {
      const { text } = await send('buffer', { path });
      const line = text.split(/\r?\n/)[a.line - 1];
      if (!Number.isSafeInteger(a.line) || a.line < 1 || line === undefined || !Number.isSafeInteger(a.column) ||
          a.column < 1 || a.column > Buffer.byteLength(line) + 1) throw Error('Invalid UTF-8 position');
      const prefix = new TextDecoder('utf8', { fatal: true }).decode(Buffer.from(line).subarray(0, a.column - 1));
      params.position = { line: a.line - 1, character: positionEncoding === 'utf-8' ? a.column - 1 :
        positionEncoding === 'utf-32' ? [...prefix].length : prefix.length };
    }
    if (a.operation === 'references') params.context = { includeDeclaration: a.include_declaration ?? true };
    const value = await send('lsp', { path, server: server.name, method: 'textDocument/' + methods[a.operation], params });
    return json({ server, positionEncoding, result: value });
  }
  function disconnect(owner) {
    tours.delete(owner);
    for (const [id, req] of requests) if (req.owner === owner) settle(id, null, 'Disconnected');
  }
  return { call, exchange, signal, disconnect };
}
