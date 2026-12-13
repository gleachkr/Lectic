local M = {}

local spinner = require('lectic.spinner')
local highlight = require('lectic.highlight')
local bridge = require('lectic.bridge')
local folding = require('lectic.folding')
local stream = require('lectic.stream')
local process

local ns_id = highlight.ns_id

function M.cancel_submit()
    if process and not process:is_closing() then
        process:kill()
    end
end

function M.submit_lectic()
    if vim.fn.executable('lectic') ~= 1 then
        vim.notify("Error: `lectic` binary is not found in the PATH.", vim.log.levels.ERROR)
        return
    end

    local buf = vim.api.nvim_get_current_buf()
    local env, bridge_error = bridge.environment(buf)
    if not env then
        vim.notify(bridge_error, vim.log.levels.ERROR)
        return
    end
    local the_spinner = spinner.create_spinner(ns_id)
    if not vim.api.nvim_buf_get_lines(buf, -2,-1, false)[1]:match("^%s*$") then -- make sure we end in a blank line
        vim.api.nvim_buf_set_lines(buf, -1, -1, false, {""})
    end
    local total_lines = vim.api.nvim_buf_line_count(buf)
    local buffer_content = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
    local extmark_id = nil
    local feed = folding.enabled(buf) and stream.new()

    local function append(data, folds)
        if vim.api.nvim_get_current_buf() == buf then
            pcall(vim.cmd.undojoin)
        end
        vim.api.nvim_set_option_value("modifiable", true, { buf = buf })

        local line_count_before = vim.api.nvim_buf_line_count(buf)
        local window_states = {}
        for _, win in ipairs(vim.fn.win_findbuf(buf)) do
            if vim.api.nvim_win_is_valid(win) then
                local cursor = vim.api.nvim_win_get_cursor(win)
                window_states[win] = {
                    cursor = cursor,
                    follow_progress = cursor[1] == line_count_before,
                }
            end
        end

        local cur_lines = vim.api.nvim_buf_get_lines(buf, -2, -1, true)
        local new_lines = vim.split(data, '\n')
        new_lines[1] = cur_lines[1] .. new_lines[1]
        folding.append(buf, new_lines, total_lines + 1, folds)

        local line_count_after = vim.api.nvim_buf_line_count(buf)
        for win, state in pairs(window_states) do
            if vim.api.nvim_win_is_valid(win)
                and vim.api.nvim_win_get_buf(win) == buf then
                local row = state.follow_progress and line_count_after
                    or state.cursor[1]
                row = math.max(1, math.min(row, line_count_after))
                local line_text = vim.api.nvim_buf_get_lines(
                    buf,
                    row - 1,
                    row,
                    false
                )[1] or ""
                local col = math.max(0, math.min(state.cursor[2], #line_text))
                vim.api.nvim_win_set_cursor(win, { row, col })
            end
        end

        local prev_id = extmark_id
        extmark_id = vim.api.nvim_buf_set_extmark(buf, ns_id, total_lines, 0, {
            end_row = vim.api.nvim_buf_line_count(buf) - 1,
            line_hl_group = 'LecticBlock',
            id = extmark_id,
            strict = false
        })

        -- Register the streaming extmark on first chunk
        if not prev_id then
            highlight.track_extmark(buf, extmark_id)
        end

        the_spinner:move(vim.api.nvim_buf_line_count(buf) - 1)
        vim.api.nvim_set_option_value("modifiable", false, { buf = buf })
    end

    local queued, queued_folds = {}, {}
    local waiting_to_fold = false
    local exited = false
    local function in_insert_mode()
        return vim.api.nvim_get_mode().mode:match('^[iR]') ~= nil
    end

    local function flush()
        local loaded = vim.api.nvim_buf_is_loaded(buf)
        -- Neovim defers expression-fold updates in Insert and Replace mode,
        -- even when the user is typing in a different buffer. Keep the first
        -- fold and any text after it queued until we can paint it closed.
        if loaded and #queued_folds > 0 and in_insert_mode() then
            if not waiting_to_fold then
                waiting_to_fold = true
                vim.api.nvim_create_autocmd('ModeChanged', {
                    callback = function()
                        if not in_insert_mode() then
                            waiting_to_fold = false
                            vim.schedule(flush)
                            return true
                        end
                    end,
                })
            end
            return
        end
        if loaded and #queued > 0 then
            append(table.concat(queued), queued_folds)
        end
        queued, queued_folds = {}, {}
        if exited then
            exited = false
            if loaded then
                vim.api.nvim_set_option_value("modifiable", true, { buf = buf })
            end
            the_spinner:done()
        end
    end

    local function on_stdout(err, data)
        assert(not err, err)
        vim.schedule(function()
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
        end)
    end

    local function on_exit()
        vim.schedule(function()
            exited = true
            flush()
        end)
    end

    vim.api.nvim_buf_set_lines(buf, -1, -1, false, {""}) -- start a new line to work on

    vim.api.nvim_set_option_value("modifiable", false, { buf = buf })

    local args = { 'lectic', '--format', 'block' }
    local path = vim.api.nvim_buf_get_name(buf)
    local cwd
    if path ~= '' and vim.bo[buf].buftype == ''
        and not path:match('^%a[%w+.-]*://') then
        vim.list_extend(args, { '--stdin-file', path })
        cwd = vim.fs.dirname(path)
    end

    process = vim.system(args, {
      stdin = true,
      stdout = on_stdout,
      env = env,
      clear_env = true,
      cwd = cwd
    }, on_exit)

    the_spinner:start(vim.api.nvim_buf_line_count(buf) - 1)
    process:write(table.concat(buffer_content, '\n'))
    process:write(nil)

end

return M
