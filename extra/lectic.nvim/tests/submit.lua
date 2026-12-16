-- From the repo root:
-- nvim --headless -u NONE -i NONE -l extra/lectic.nvim/tests/submit.lua
vim.opt.rtp:prepend('extra/lectic.nvim')
vim.o.swapfile = false
vim.o.hidden = true
local api = vim.api
local submit = require('lectic.submit')
local ns = require('lectic.highlight').ns_id

-- Control delivery, including output already in flight when a buffer unloads.
-- Replace the editor's process and notification APIs for this test only.
---@diagnostic disable: duplicate-set-field
local processes = {}
local notices = {}
vim.notify = function(message)
    table.insert(notices, message)
end
vim.fn.executable = function(cmd)
    assert(cmd == 'lectic')
    return 1
end
vim.system = function(args, opts, on_exit)
    assert(args[1] == 'lectic')
    local process = { stdin = opts.stdin }
    function process:kill(signal)
        assert(signal == 'sigterm')
        self.killed = true
    end
    function process:is_closing()
        return self.exited
    end
    function process:write(text)
        assert(not self.exited)
        opts.stdout(nil, text)
    end
    function process:exit()
        self.exited = true
        opts.stdout(nil, nil)
        on_exit({ code = 0, signal = 0 })
    end
    table.insert(processes, process)
    return process
end

local function drain()
    local done = false
    vim.schedule(function() done = true end)
    assert(vim.wait(1000, function() return done end))
end

local function text(buf)
    return table.concat(api.nvim_buf_get_lines(buf, 0, -1, false), '\n')
end

local function spinning(buf)
    local opts = { details = true }
    local marks = api.nvim_buf_get_extmarks(buf, ns, 0, -1, opts)
    for _, mark in ipairs(marks) do
        if mark[4].virt_text then
            return true
        end
    end
    return false
end

local function open(prompt)
    local path = vim.fn.tempname() .. '.lec'
    vim.fn.writefile({ prompt }, path)
    vim.cmd.edit(path)
    vim.cmd('runtime ftplugin/lectic.lua')
    return api.nvim_get_current_buf()
end

local a = open('first')
vim.cmd.Lectic()
local first = processes[1]
local b = open('second')
submit.cancel_submit() -- Idle here, even though A is busy.
assert(not first.killed)
vim.cmd.Lectic()
local second = processes[2]
assert(first.stdin == 'first\n' and second.stdin == 'second\n')
first:write('one')
second:write('two')
drain()
assert(api.nvim_get_current_buf() == b)
assert(text(a) == 'first\n\none' and text(b) == 'second\n\ntwo')
assert(spinning(a) and spinning(b))
assert(not vim.bo[a].modifiable and not vim.bo[b].modifiable)

-- Another view of the same buffer cannot submit it again.
vim.cmd.split()
vim.cmd.Lectic()
assert(#processes == 2 and #notices == 1 and notices[1]:match('already'))
assert(text(b) == 'second\n\ntwo')
vim.cmd.close()
api.nvim_set_current_buf(a)
submit.cancel_submit()
assert(first.killed and not second.killed)
first:write('\n:::')
second:write(' more')
first:exit()
drain()
assert(text(a) == 'first\n\none\n:::')
assert(vim.bo[a].modifiable and not spinning(a))
assert(not vim.bo[b].modifiable and spinning(b))

-- Unload B with callbacks queued, then reuse its number before they run.
second:write(' stale')
vim.cmd('noautocmd bunload! ' .. b)
assert(second.killed)
api.nvim_set_current_buf(b)
assert(vim.bo[b].modifiable)
assert(#api.nvim_buf_get_extmarks(b, ns, 0, -1, {}) == 0)
submit.submit_lectic()
local third = processes[3]
third:write('fresh')
second:exit()
drain()
assert(text(b) == 'second\n\nfresh')
assert(not vim.bo[b].modifiable and spinning(b))

-- A wiped buffer's callbacks must not affect a hidden, still-live run.
api.nvim_set_current_buf(a)
vim.cmd.Lectic()
local fourth = processes[4]
vim.cmd('bwipeout! ' .. a)
assert(fourth.killed and not third.killed)
fourth:write('discard')
fourth:exit()
third:write(' reply')
third:exit()
drain()
assert(text(b) == 'second\n\nfresh reply')
assert(vim.bo[b].modifiable and not spinning(b))
vim.cmd('silent undo')
assert(text(b) == 'second', text(b))

-- A failed launch must leave the conversation untouched and retryable.
local system = vim.system
vim.system = function() error('failed to launch') end
submit.submit_lectic()
assert(notices[2]:match('failed to launch'))
assert(vim.bo[b].modifiable and text(b) == 'second')
vim.system = system
submit.submit_lectic()
processes[5]:exit()
drain()
assert(#notices == 2 and vim.bo[b].modifiable)

-- Process exit alone doesn't free a buffer while folded output is deferred.
local c = open('third')
local function waiters()
    return #api.nvim_get_autocmds({ event = 'ModeChanged' })
end
local before = waiters()
vim.cmd.Lectic()
local pending = processes[6]
local mode = api.nvim_get_mode
api.nvim_get_mode = function() return { mode = 'i' } end
pending:write('<tool-call>\nbody\n</tool-call>\n')
pending:exit()
drain()
api.nvim_get_mode = mode
assert(not vim.bo[c].modifiable and waiters() == before + 1)
vim.cmd.Lectic()
assert(#processes == 6 and notices[3]:match('already'))
vim.cmd('edit!')
assert(vim.bo[c].modifiable and waiters() == before)
drain()
assert(text(c) == 'third' and not spinning(c))
print('Neovim concurrent submission tests passed')
