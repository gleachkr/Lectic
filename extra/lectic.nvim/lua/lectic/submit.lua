local M = {}

local spinner = require('lectic.spinner')
local highlight = require('lectic.highlight')
local bridge = require('lectic.bridge')
local folding = require('lectic.folding')
local stream = require('lectic.stream')
local api = vim.api
local buffers = {}
local ns_id = highlight.ns_id

local function stop(process)
    if process and not process:is_closing() then
        process:kill('sigterm')
    end
end

-- Watch the buffer, not its windows. A detach also catches :noautocmd
-- unloads. Keep just one attachment across successive submissions.
local function watch(buf)
    if buffers[buf] then
        return buffers[buf]
    end
    local state = {}
    local function reset()
        if state.abort then
            state.abort()
        end
    end
    api.nvim_buf_attach(buf, false, {
        on_reload = reset,
        on_detach = function()
            reset()
            buffers[buf] = nil
        end,
    })
    buffers[buf] = state
    return state
end

-- Neovim doesn't detach buffers when quitting the editor.
api.nvim_create_autocmd('VimLeavePre', {
    callback = function()
        for _, state in pairs(buffers) do
            stop(state.process)
        end
    end,
})

function M.cancel_submit()
    -- Keep receiving the interrupted block's footer until the process exits.
    local state = buffers[api.nvim_get_current_buf()]
    stop(state and state.process)
end

function M.submit_lectic()
    local buf = api.nvim_get_current_buf()
    local state = watch(buf)
    if state.process then
        vim.notify('Lectic is already running in this buffer.',
            vim.log.levels.WARN)
        return
    end
    if not vim.bo[buf].modifiable then
        vim.notify('This buffer is not modifiable.', vim.log.levels.ERROR)
        return
    end
    if vim.fn.executable('lectic') ~= 1 then
        vim.notify('Error: `lectic` binary is not found in the PATH.',
            vim.log.levels.ERROR)
        return
    end

    local env, bridge_error = bridge.environment(buf)
    if bridge_error then
        vim.notify(bridge_error, vim.log.levels.ERROR)
        return
    end

    -- Prepare stdin without changing the buffer until the process starts.
    local lines = api.nvim_buf_get_lines(buf, 0, -1, false)
    local padding = { '' }
    if not lines[#lines]:match('^%s*$') then
        lines[#lines + 1] = ''
        padding[2] = ''
    end
    local total_lines = #lines
    local feed = folding.enabled(buf) and stream.new()
    local process, the_spinner, extmark_id
    local waiting_to_fold

    local function finish()
        state.process, state.abort = nil, nil
        if waiting_to_fold then
            api.nvim_del_autocmd(waiting_to_fold)
        end
        the_spinner:done()
        if api.nvim_buf_is_valid(buf) then
            vim.bo[buf].modifiable = true
        end
    end

    local function abort()
        stop(process)
        -- Early 0.11 releases can retain extmarks on unloaded buffers.
        if extmark_id and api.nvim_buf_is_valid(buf) then
            api.nvim_buf_del_extmark(buf, ns_id, extmark_id)
            highlight.untrack_extmark(buf, extmark_id)
        end
        finish()
    end

    local function append(data, folds)
        -- Keep the response one undo step even in a hidden buffer.
        api.nvim_buf_call(buf, function()
            pcall(vim.cmd.undojoin)
        end)
        vim.bo[buf].modifiable = true

        local line_count_before = api.nvim_buf_line_count(buf)
        local window_states = {}
        for _, win in ipairs(vim.fn.win_findbuf(buf)) do
            if api.nvim_win_is_valid(win) then
                local cursor = api.nvim_win_get_cursor(win)
                window_states[win] = {
                    cursor = cursor,
                    follow_progress = cursor[1] == line_count_before,
                }
            end
        end

        local cur_lines = api.nvim_buf_get_lines(buf, -2, -1, true)
        local new_lines = vim.split(data, '\n')
        new_lines[1] = cur_lines[1] .. new_lines[1]
        folding.append(buf, new_lines, total_lines + 1, folds)

        local line_count_after = api.nvim_buf_line_count(buf)
        for win, view in pairs(window_states) do
            if api.nvim_win_is_valid(win)
                and api.nvim_win_get_buf(win) == buf then
                local row = view.follow_progress and line_count_after
                    or view.cursor[1]
                row = math.max(1, math.min(row, line_count_after))
                local line_text = api.nvim_buf_get_lines(
                    buf,
                    row - 1,
                    row,
                    false
                )[1] or ""
                local col = math.max(0, math.min(view.cursor[2], #line_text))
                api.nvim_win_set_cursor(win, { row, col })
            end
        end

        local prev_id = extmark_id
        extmark_id = api.nvim_buf_set_extmark(buf, ns_id, total_lines, 0, {
            end_row = line_count_after - 1,
            line_hl_group = 'LecticBlock',
            id = extmark_id,
            strict = false
        })

        -- Register the streaming extmark on first chunk
        if not prev_id then
            highlight.track_extmark(buf, extmark_id)
        end

        the_spinner:move(line_count_after - 1)
        vim.bo[buf].modifiable = false
    end

    local queued, queued_folds = {}, {}
    local exited = false

    local function in_insert_mode()
        return api.nvim_get_mode().mode:match('^[iR]') ~= nil
    end

    local function flush()
        -- An unload may have retired this run and reused the same bufnr.
        if state.process ~= process then
            return
        end
        -- Neovim defers expression-fold updates in Insert and Replace mode,
        -- even when the user is typing in a different buffer. Keep the first
        -- fold and any text after it queued until we can paint it closed.
        if #queued_folds > 0 and in_insert_mode() then
            if not waiting_to_fold then
                waiting_to_fold = api.nvim_create_autocmd('ModeChanged', {
                    callback = function()
                        if not in_insert_mode() then
                            waiting_to_fold = nil
                            vim.schedule(flush)
                            return true
                        end
                    end,
                })
            end
            return
        end
        if #queued > 0 then
            local ok, err = pcall(append, table.concat(queued), queued_folds)
            if not ok then
                abort()
                vim.notify(tostring(err), vim.log.levels.ERROR)
                return
            end
            queued, queued_folds = {}, {}
        end
        if exited then
            finish()
        end
    end

    local function on_stdout(err, data)
        if state.process ~= process then
            return
        end
        if err then
            vim.notify(err, vim.log.levels.ERROR)
        end
        local text, folds = data, {}
        if feed then
            -- nil is EOF; release any unfinished block before on_exit.
            text, folds = feed(data or '', data == nil)
        end
        if text and text ~= '' then
            queued[#queued + 1] = text
            vim.list_extend(queued_folds, folds)
            flush()
        end
    end

    local function on_exit()
        exited = true
        flush()
    end

    local args = { 'lectic', '--format', 'block' }
    local path = api.nvim_buf_get_name(buf)
    local cwd
    if path ~= '' and vim.bo[buf].buftype == ''
        and not path:match('^%a[%w+.-]*://') then
        vim.list_extend(args, { '--stdin-file', path })
        cwd = vim.fs.dirname(path)
    end

    local ok, result = pcall(vim.system, args, {
        stdin = table.concat(lines, '\n'),
        stdout = vim.schedule_wrap(on_stdout),
        env = env,
        clear_env = true,
        cwd = cwd,
    }, vim.schedule_wrap(on_exit))
    if not ok then
        vim.notify(tostring(result), vim.log.levels.ERROR)
        return
    end

    process = result
    state.process, state.abort = process, abort
    the_spinner = spinner.create_spinner(buf, ns_id)
    api.nvim_buf_set_lines(buf, -1, -1, false, padding)
    vim.bo[buf].modifiable = false
    the_spinner:start(total_lines)
end

return M
