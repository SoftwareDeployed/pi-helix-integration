import { execFileSync } from 'node:child_process';
import { readFileSync, readlinkSync, watch } from 'node:fs';
import { basename, join } from 'node:path';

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
      matches.push(Number(child));
    }
  }
  if (matches.length !== 1) throw Error('Expected one ready Steel Helix pane. Start pi-hx first.');
  return matches[0];
}

function reload(scheme, config) {
  const pid = editor();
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
  const pid = editor();
  const changed = new Set();
  let timer;
  function schedule(file) {
    changed.add(file);
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        if (editor() !== pid) throw Error('Helix restarted; start a new watcher.');
        reload(changed.has('scheme'), changed.has('tmux'));
      } catch (err) { console.error(err.message); }
      changed.clear();
    }, 500);
  }
  // Watch directories so temporary-file + rename saves work too.
  const watchers = [
    watch(join(root, 'steel'), (_, file) => {
      if (file === 'helix.scm' || file === 'init.scm') schedule('scheme');
    }),
    watch(root, (_, file) => { if (file === 'tmux.conf') schedule('tmux'); }),
  ];
  const life = setInterval(() => {
    try { process.kill(pid, 0); } catch {
      clearInterval(life);
      clearTimeout(timer);
      for (const watcher of watchers) watcher.close();
    }
  }, 2000);
  console.log('Watching steel/{helix,init}.scm and tmux.conf. Ctrl-C stops watching.');
}

try {
  if (mode === 'watch') watchWorkspace();
  else reload(true, true);
} catch (err) {
  console.error('pi-hx:', err.message);
  process.exitCode = 1;
}
