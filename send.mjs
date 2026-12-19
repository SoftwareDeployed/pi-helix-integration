import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import WebSocket from 'ws';
import { once } from 'node:events';

const command = process.argv[2];
let params = { cleared: true };
if (command !== 'pi-clear') {
  const match = /^pi-selection (\d+) (\d+) ([\s\S]+)$/.exec(command);
  if (!match || match[3] === '[scratch]') throw Error('Select text in a named buffer');
  const [, row, column, file] = match;
  const text = readFileSync(0, 'utf8');
  if (Buffer.byteLength(text) > 65536) throw Error('Selection exceeds 64 KiB');
  const start = { line: Number(row) - 1, character: Number(column) - 1 };
  // pi-ide displays inclusive line numbers. Ignore a final line terminator.
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const end = {
    line: start.line + lines.length - 1,
    character: (lines.length === 1 ? start.character : 0) + [...graphemes.segment(lines.at(-1))].length,
  };
  params = { filePath: resolve(file), text, selection: { start, end, isEmpty: !text } };
}

const { port, authToken } = JSON.parse(readFileSync(process.env.PI_HELIX_LOCK, 'utf8'));
const socket = new WebSocket('ws://127.0.0.1:' + port, {
  headers: { 'x-pi-ide-authorization': authToken, 'x-helix-send': '1' },
});
const timeout = setTimeout(() => process.exit(1), 2500);
await once(socket, 'open');
socket.send(JSON.stringify(params));
const [reply] = await once(socket, 'message');
socket.close();
clearTimeout(timeout);
if (String(reply) !== 'ok') throw Error(String(reply));
