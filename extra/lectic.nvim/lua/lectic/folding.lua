local M = { option = "v:lua.require'lectic.folding'.expr()" }
local api = vim.api
local pending = {}

local function uses_local_folds(win)
    return vim.wo[win].foldmethod == 'expr' and vim.wo[win].foldexpr == M.option
end

local function refresh(buf)
    for _, win in ipairs(vim.fn.win_findbuf(buf)) do
        if uses_local_folds(win) then
            vim._foldupdate(win, 0, api.nvim_buf_line_count(buf))
        end
    end
end

function M.enabled(buf)
    if not vim._foldupdate then
        return false
    end
    for _, win in ipairs(vim.fn.win_findbuf(buf)) do
        if vim.wo[win].foldenable and uses_local_folds(win) then
            return true
        end
    end
    return false
end

-- Keep an entire run provisional until the LSP has the same tree. Using
-- a level-one child next to a stale level-two range lets Neovim merge
-- folds and inherit the open state of the wrong block.
local function lsp_has_run(run)
    local depth = run.group and '2' or '1'
    -- In an edited buffer the native expression can still report -1 here,
    -- which would extend the fold beyond the end of the provisional range.
    if vim.lsp.foldexpr(run.last + 1) ~= '0' then
        return false
    end
    if run.group and vim.lsp.foldexpr(run.group) ~= '>1' then
        return false
    end
    for _, block in ipairs(run.blocks) do
        if vim.lsp.foldexpr(block.first) ~= '>' .. depth
            or vim.lsp.foldexpr(block.last) ~= '<' .. depth then
            return false
        end
    end
    return true
end

local function handoff(buf)
    local state = pending[buf]
    if not state or not next(state.runs) then
        return
    end
    -- LspRequest can fire before the native response handler. Check after
    -- it has updated the cache, and only retire ranges that actually match.
    vim.schedule(function()
        if pending[buf] ~= state or not api.nvim_buf_is_loaded(buf) then
            return
        end
        local changed = api.nvim_buf_call(buf, function()
            local retired = false
            for first, run in pairs(state.runs) do
                if lsp_has_run(run) then
                    for row = run.group or first, run.last + 1 do
                        state.rows[row] = nil
                    end
                    state.runs[first] = nil
                    retired = true
                end
            end
            return retired
        end)
        -- The geometry is already right, but the rendered label may be cached.
        if changed and api.nvim__redraw then
            api.nvim__redraw({ buf = buf, valid = false })
        end
    end)
end

if vim._foldupdate then
    api.nvim_create_autocmd('LspRequest', {
        callback = function(ev)
            local request = ev.data.request
            if request.type == 'complete' and request.method == 'textDocument/foldingRange' then
                handoff(ev.buf)
            end
        end,
    })
    -- Neovim 0.11 can defer updating its folding cache until InsertLeave.
    api.nvim_create_autocmd('InsertLeave', {
        callback = function(ev)
            handoff(ev.buf)
        end,
    })
end

function M.expr()
    local row = vim.v.lnum
    -- Calling the native expression also initializes Neovim's LSP folding.
    local native = vim.lsp.foldexpr(row)
    local state = pending[api.nvim_get_current_buf()]
    local entry = state and state.rows[row]
    return entry and entry.level or native
end

function M.text()
    local state = pending[api.nvim_get_current_buf()]
    local entry = state and state.rows[vim.v.foldstart]
    return entry and entry.label or vim.lsp.foldtext()
end

local function overlay(state, run)
    local function entry(level, label)
        return { level = level, label = label }
    end
    state.runs[run.blocks[1].first] = run
    local depth = run.group and '2' or '1'
    local gap, body, finish = entry('1'), entry(depth), entry('<' .. depth)
    local next_row = run.blocks[1].first
    if run.group then
        local last = run.blocks[#run.blocks]
        state.rows[run.group] = entry('>1', ('[%s] (%d blocks)'):format(last.tag, #run.blocks))
    end
    for _, block in ipairs(run.blocks) do
        for row = next_row, block.first - 1 do
            state.rows[row] = gap
        end
        state.rows[block.first] = entry('>' .. depth, '[' .. block.tag .. ']')
        for row = block.first + 1, block.last - 1 do
            state.rows[row] = body
        end
        state.rows[block.last] = finish
        next_row = block.last + 1
    end
    -- Don't let an LSP placeholder (-1) extend the provisional group.
    state.rows[next_row] = entry('0')
end

local function fold_command(row, cmd)
    vim.cmd({ cmd = cmd, range = { row }, mods = { silent = true } })
end

local function in_fold_windows(buf, callback)
    for _, win in ipairs(vim.fn.win_findbuf(buf)) do
        if uses_local_folds(win) and vim.wo[win].foldenable then
            api.nvim_win_call(win, function()
                local view = vim.fn.winsaveview()
                callback(win)
                vim.fn.winrestview(view)
            end)
        end
    end
end

-- Neovim stores openness per window, and can discard it when a fold is
-- reparented. Record the existing siblings before replacing the ranges.
local function snapshot(buf, run)
    local windows = {}
    in_fold_windows(buf, function(win)
        local closed = run.group and vim.fn.foldclosed(run.group) == run.group
        local saved = { group_closed = closed, children = {} }
        windows[win] = saved
        if closed then
            fold_command(run.group, 'foldopen')
        end
        for i, block in ipairs(run.blocks) do
            saved.children[i] = vim.fn.foldclosed(block.first) == -1
        end
        if closed then
            fold_command(run.group, 'foldclose')
        end
    end)
    return windows
end

local function restore(buf, changed, previous)
    in_fold_windows(buf, function(win)
        for _, run in ipairs(changed) do
            local saved = run == changed[1] and previous[win] or nil
            local depth = run.group and 2 or 1
            local level = vim.wo[win].foldlevel
            local group_closed = level == 0
            if saved then
                if saved.group_closed ~= nil then
                    group_closed = saved.group_closed
                elseif saved.children[1] then
                    -- A new parent must not hide the child the user opened.
                    group_closed = false
                end
            end
            if run.group and vim.fn.foldclosed(run.group) == run.group then
                fold_command(run.group, 'foldopen')
            end
            for i, block in ipairs(run.blocks) do
                local open = saved and saved.children[i]
                if open == nil then
                    open = level >= depth
                end
                local closed = vim.fn.foldclosed(block.first) == block.first
                if open and closed then
                    fold_command(block.first, 'foldopen')
                elseif not open and not closed and vim.fn.foldlevel(block.first) >= depth then
                    fold_command(block.first, 'foldclose')
                end
            end
            if run.group and group_closed then
                fold_command(run.group, 'foldclose')
            end
        end
    end)
end

-- Plan the replacement runs without touching the buffer or the old tail.
-- Only the first incoming run can extend an existing one.
local function plan_runs(tail, folds, stdout_lnum, line_at)
    local function adjacent(left, right)
        for row = left + 1, right - 1 do
            local line = line_at(row)
            if not line or not line:match('^%s*$') then
                return false
            end
        end
        return right > left + 1
    end

    local runs, extends_tail = {}, false
    local run = tail
    for _, fold in ipairs(folds) do
        local block = { first = fold.first + stdout_lnum,
            last = fold.last + stdout_lnum, tag = fold.tag }
        if not run or not adjacent(run.last, block.first) then
            run = { blocks = {} }
            runs[#runs + 1] = run
        elseif run == tail then
            -- Leave the old ranges intact for the window-state snapshot.
            run = { blocks = vim.list_extend({}, tail.blocks) }
            runs[1] = run
            extends_tail = true
        end
        run.blocks[#run.blocks + 1] = block
        run.last = block.last
        if #run.blocks > 1 then
            run.group = run.blocks[1].first - 1
        end
    end
    return runs, extends_tail
end

function M.append(buf, lines, stdout_lnum, folds)
    local state = pending[buf]
    if not state and #folds > 0 then
        state = { rows = {}, runs = {} }
        pending[buf] = state
        api.nvim_buf_attach(buf, false, {
            on_lines = function()
                if pending[buf] ~= state then
                    return true
                end
                if not state.writing then
                    -- Rows are stable across our own appends, not edits.
                    pending[buf] = nil
                    vim.schedule(function()
                        if api.nvim_buf_is_loaded(buf) then
                            refresh(buf)
                        end
                    end)
                    return true
                end
            end,
            on_reload = function()
                if pending[buf] == state then
                    pending[buf] = nil
                end
            end,
            on_detach = function()
                if pending[buf] == state then
                    pending[buf] = nil
                end
            end,
        })
    end
    local changed, previous = {}, {}
    if state then
        if #folds > 0 then
            local old_last = api.nvim_buf_line_count(buf)
            local extends_tail
            changed, extends_tail = plan_runs(state.tail, folds, stdout_lnum, function(row)
                if row >= old_last then
                    return lines[row - old_last + 1]
                end
                return api.nvim_buf_get_lines(buf, row - 1, row, false)[1]
            end)
            if extends_tail then
                previous = snapshot(buf, state.tail)
            end
            for _, run in ipairs(changed) do
                overlay(state, run)
            end
            state.tail = changed[#changed]
        end
        state.writing = true
    end
    api.nvim_buf_set_lines(buf, -2, -1, false, lines)
    if state then
        state.writing = false
    end
    if #changed > 0 then
        -- Do both operations before returning to the UI loop.
        refresh(buf)
        restore(buf, changed, previous)
    end
end

return M
