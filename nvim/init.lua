-- Isolated profile for pi-nvim. Keep normal Vim modes and motion keys.
local base = vim.fs.dirname(vim.env.PI_NVIM_PLUGIN)
local reason = base .. '/reason'
vim.opt.runtimepath:prepend(base .. '/navigator')
vim.g.tmux_navigator_disable_when_zoomed = 1
vim.opt.runtimepath:prepend(reason)
vim.opt.runtimepath:append(reason .. '/after')
vim.opt.runtimepath:prepend(vim.env.PI_NVIM_PLUGIN)
vim.filetype.add({ extension = { re = 'reason', rei = 'reason', ml = 'ocaml', mli = 'ocaml' },
  filename = { dune = 'dune', ['dune-project'] = 'dune', ['dune-workspace'] = 'dune' } })
vim.g.mapleader = ' '
vim.opt.number = true
vim.opt.cursorline = true
vim.opt.signcolumn = 'yes'
vim.opt.scrolloff = 5
vim.opt.splitright = true
vim.opt.splitbelow = true
vim.opt.ignorecase = true
vim.opt.smartcase = true
vim.opt.undofile = true
vim.opt.mouse = 'a'
vim.opt.termguicolors = true
vim.cmd.colorscheme('habamax')
vim.diagnostic.config({ severity_sort = true, virtual_text = true })
vim.opt.path:append('**')
vim.opt.wildignore:append({ '*/node_modules/*', '*/.git/*', '*/target/*' })
vim.keymap.set('n', '<leader>f', ':find ', { desc = 'Find file (Tab to complete)' })
vim.keymap.set('n', '<leader>b', '<cmd>ls<CR>:buffer ', { desc = 'Switch buffer' })
vim.keymap.set('n', '<leader>p', '<cmd>PiStatus<CR>', { desc = 'Pi status' })
vim.keymap.set('n', '<leader>d', vim.diagnostic.open_float, { desc = 'Line diagnostics' })
vim.keymap.set('n', 'gd', vim.lsp.buf.definition, { desc = 'Go to definition' })
vim.lsp.config('pi_typescript', {
  cmd = { 'typescript-language-server', '--stdio' },
  filetypes = { 'typescript', 'typescriptreact', 'javascript', 'javascriptreact', 'vue' },
  root_markers = { 'tsconfig.json', 'jsconfig.json', 'package.json', '.git' },
  init_options = { plugins = { {
    name = '@vue/typescript-plugin', languages = { 'vue' },
    location = vim.fs.dirname(vim.env.PI_NVIM_PLUGIN) .. '/lsp/node_modules/@vue/language-server',
  } } },
})
-- Vue 3 language tools delegate script and template type queries to tsserver.
vim.lsp.config('vue_ls', {
  cmd = { 'vue-language-server', '--stdio' },
  filetypes = { 'vue' },
  root_markers = { 'tsconfig.json', 'jsconfig.json', 'package.json', '.git' },
  handlers = {
    ['tsserver/request'] = function(_, requests, ctx)
      local vue = vim.lsp.get_client_by_id(ctx.client_id)
      if not vue then return end
      local function forward(req, retries)
        if vue:is_stopped() then return end
        local id, command, payload = unpack(req)
        local function respond(_, result)
          if not vue:is_stopped() then vue:notify('tsserver/response', { { id, result and result.body or vim.NIL } }) end
        end
        for _, ts in ipairs(vim.lsp.get_clients({ name = 'pi_typescript' })) do
          if ts.root_dir == vue.root_dir then
            ts:exec_cmd({ title = 'Vue', command = 'typescript.tsserverRequest',
              arguments = { command, payload } }, { bufnr = ctx.bufnr }, respond)
            return
          end
        end
        if retries > 0 then vim.defer_fn(function() forward(req, retries - 1) end, 100)
        else respond() end
      end
      for _, req in ipairs(requests) do forward(req, 30) end
    end,
  },
})
vim.lsp.config('ocamllsp', {
  cmd = { 'ocamllsp' },
  filetypes = { 'ocaml', 'reason', 'dune' },
  root_markers = { 'dune-workspace', 'dune-project', '.merlin', '.git' },
  get_language_id = function(buf, ft)
    local ext = vim.fn.fnamemodify(vim.api.nvim_buf_get_name(buf), ':e')
    return ({ mli = 'ocaml.interface', mll = 'ocaml.ocamllex', mly = 'ocaml.menhir' })[ext] or ft
  end,
})
vim.lsp.config('intelephense', {
  cmd = { 'intelephense', '--stdio' },
  filetypes = { 'php' },
  root_markers = { 'composer.json', '.git' },
  settings = { intelephense = { telemetry = { enabled = false } } },
})
vim.api.nvim_create_autocmd('FileType', {
  pattern = { 'ocaml', 'reason', 'dune', 'php', 'vue' },
  callback = function(ev)
    local width = ev.match == 'php' and 4 or 2
    vim.bo[ev.buf].expandtab = true
    vim.bo[ev.buf].shiftwidth = width
    vim.bo[ev.buf].softtabstop = width
  end,
})
vim.api.nvim_create_autocmd('LspAttach', {
  callback = function(ev)
    local client = vim.lsp.get_client_by_id(ev.data.client_id)
    if client and client:supports_method('textDocument/completion', ev.buf) then
      vim.lsp.completion.enable(true, client.id, ev.buf, { autotrigger = true })
    end
  end,
})
vim.keymap.set('n', '<leader>=', function() vim.lsp.buf.format({ timeout_ms = 5000 }) end,
  { desc = 'Format current buffer (no automatic save)' })
vim.lsp.enable({ 'pi_typescript', 'vue_ls', 'ocamllsp', 'intelephense' })
require('pi-ide').setup({ auto_start = true })
