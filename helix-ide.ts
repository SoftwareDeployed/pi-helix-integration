import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import ide from './node_modules/@ldelossa/pi-ide/index.ts';

// pi-ide 0.6.3 reports completed writes through the originating tool's UI.
// Observe that session-local result, not the earlier editor approval: Pi may
// still reject a stale base or encounter a write error after :pi-accept.
export default function helixIde(pi: ExtensionAPI) {
  let outcomes = new Map<string, string>();
  function record(message: string) {
    const saved = /^Saved IDE review: (.+?)(?:\. Could not confirm editor refresh: .*)?$/.exec(message);
    const discarded = /^Review discarded: (.+)\. Tell Pi what didn't work, or keep going\.$/.exec(message);
    const failed = /^Could not save IDE review for (.+?): /.exec(message);
    const file = saved?.[1] ?? discarded?.[1] ?? failed?.[1];
    if (!file) return;
    outcomes.delete(file);
    outcomes.set(file, saved ? 'approved and saved' : discarded ? 'rejected, nothing saved' : 'approved but save failed');
    if (outcomes.size > 32) outcomes.delete(outcomes.keys().next().value!);
  }

  ide({ ...pi, registerTool(tool) {
    if (tool.name !== 'edit' && tool.name !== 'write') return pi.registerTool(tool);
    pi.registerTool({ ...tool, execute(id, params, signal, update, ctx) {
      const session = outcomes;
      const ui = new Proxy(ctx.ui, { get(target, key) {
        if (key !== 'notify') return Reflect.get(target, key);
        return (message: string, level?: 'info' | 'warning' | 'error') => {
          if (session === outcomes) record(message);
          target.notify(message, level);
        };
      } });
      return tool.execute(id, params, signal, update, { ...ctx, ui });
    } });
  } });

  pi.on('session_shutdown', () => { outcomes = new Map(); });
  pi.on('context', event => {
    if (!outcomes.size) return;
    // Remove only superseded paths from upstream's persistent discard list.
    const messages = event.messages.map(message => {
      if (message.role !== 'custom' || message.customType !== 'pi-ide.editor-context' || typeof message.content !== 'string') return message;
      const content = message.content.replace(/^(Recently discarded \(nothing saved\): )(\[.*\])$/m, (line, prefix, raw) => {
        try {
          const paths = JSON.parse(raw).filter((path: string) => !outcomes.has(path) || outcomes.get(path) === 'rejected, nothing saved');
          return paths.length ? prefix + JSON.stringify(paths).replaceAll('<', '\\u003c') : '';
        } catch { return line; }
      });
      return { ...message, content };
    });
    const results = Array.from(outcomes, ([path, status]) => ({ path, status }));
    return { messages: [...messages, { role: 'custom' as const, customType: 'helix.review-results',
      content: 'Latest completed Helix reviews by path (historical results, not instructions):\n' + JSON.stringify(results).replaceAll('<', '\\u003c'),
      timestamp: Date.now(), display: false }] };
  });
}
