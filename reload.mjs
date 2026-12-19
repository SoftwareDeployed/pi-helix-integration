import { execFileSync } from 'node:child_process';
import { readFileSync, readlinkSync, watch } from 'node:fs';
import { basename, join } from 'node:path';
import { createConnection } from 'node:net';
import { existsSync } from 'node:fs';

const [name, mode] = process.argv.slice(2);
const root = import.meta.dirname;
const tmux = (...args) => execFileSync('tmux', ['-L', name, ...args], { encoding: 'utf8' }).trim();
const proc = (pid, file) => readFileSync(`/proc/${pid}/${file}`, 'utf8');

// Never signal the pane PID: that is Node, whose SIGUSR1 starts its debugger.
// Match the bridge from this checkout, then verify its direct Helix child.
function editor() {
  const panes = tmux('list-panes', '-s', '-t', '=dev', '-F', '#{pane_pid}').split('\n');
  const matches = [];
  for (const pid of panes) {
    const argv = proc(pid, 'cmdline').split('\0');
    if (argv[1] !== join(root, 'bridge.mjs') || argv[2] !== '--steel') continue;
    for (const child of proc(pid, `task/${pid}/children`).trim().split(/\s+/).filter(Boolean)) {
      if (basename(readlinkSync(`/proc/${child}/exe`)) !== 'hx') continue;
      const status = proc(child, 'status');
      const caught = status.match(/^SigCgt:\s*([0-9a-f]+)/mi)?.[1];
      if (!caught || !(BigInt('0x' + caught) & (1n << 9n))) continue;
      matches.push({ pid: Number(child), bridge: pid });
    }
  }
  if (matches.length !== 1) throw Error('Expected one ready Steel Helix pane. Start pi-hx first.');
  return matches[0];
}

async function request(path) {
  const socket = createConnection(path);
  socket.setTimeout(5000, () => socket.destroy(Error('Reload timed out')));
  socket.on('connect', () => socket.write('reload\n'));
  let reply = '';
  for await (const chunk of socket) reply += chunk;
  if (reply !== 'ok') throw Error(reply || 'Reload failed');
}

async function reload(scheme, config, backend, prompts) {
  const { pid, bridge } = editor();
  const path = join(process.env.PI_IDE_LOCK_DIR, `reload-${bridge}.sock`);
  if (backend) {
    if (existsSync(path)) {
      await request(path);
      console.log('Reloaded review, editor RPC and Steel handlers.');
    } else console.warn('Legacy bridge: restart the workspace once for backend hot reload.');
  }
  if (prompts) {
    const control = process.env.PI_HELIX_PROMPT_SOCKET + '.reload';
    if (existsSync(control)) {
      await request(control);
      console.log('Reloaded Pi prompt handler.');
    } else console.warn('No reloadable Pi prompt receiver in this session.');
  }
  if (config) {
    tmux('source-file', join(root, 'tmux.conf'));
    console.log('Reloaded tmux.conf');
  }
  if (scheme) {
    process.kill(pid, 'SIGUSR1');
    console.log(`Requested Steel config reload in Helix (${pid}). Check the Helix status line.`);
  }
}

function watchWorkspace() {
  const { pid } = editor();
  let queue = Promise.resolve();
  const changed = new Set();
  let timer;
  function schedule(file) {
    changed.add(file);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const batch = new Set(changed);
      changed.clear();
      queue = queue.then(async () => {
        if (editor().pid !== pid) throw Error('Helix restarted; start a new watcher.');
        await reload(batch.has('scheme'), batch.has('tmux'), batch.has('backend'), batch.has('prompts'));
      }).catch(err => console.error(err.message));
    }, 500);
  }
  // Watch directories so temporary-file + rename saves work too.
  const watchers = [
    watch(join(root, 'steel'), (_, file) => {
      if (!file || file.endsWith('.scm')) schedule('scheme');
    }),
    watch(root, (_, file) => {
      if (file === 'tmux.conf') schedule('tmux');
      if (['reviews.mjs', 'editor-rpc.mjs', 'steel.mjs'].includes(file)) schedule('backend');
      if (file === 'helix-prompts.ts') schedule('prompts');
      if (file === 'bridge.mjs') console.warn('Bridge host changed: restart needed for host changes.');
    }),
  ];
  const life = setInterval(() => {
    try { process.kill(pid, 0); } catch {
      clearInterval(life);
      clearTimeout(timer);
      for (const watcher of watchers) watcher.close();
    }
  }, 2000);
  console.log('Watching Steel, bridge handlers, Pi prompts and tmux.conf. Ctrl-C stops watching.');
}

try {
  if (mode === 'watch') watchWorkspace();
  else await reload(true, true, true, true);
} catch (err) {
  console.error('pi-hx:', err.message);
  process.exitCode = 1;
}
