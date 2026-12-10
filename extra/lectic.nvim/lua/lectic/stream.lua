local M = {}

local tags = {
    ['<tool-call'] = 'tool-call',
    ['<inline-attachment'] = 'inline-attachment',
    ['<thought-block'] = 'thought-block',
}

-- Like the server, don't interpret block delimiters inside Markdown fences
-- or HTML comments. Only complete lines change this context.
local function in_literal(s, line)
    if s.comment then
        s.comment = not line:find('-->', 1, true)
        return true
    end
    local indent, run, rest = line:match('^( *)(```+)(.*)$')
    if not run then
        indent, run, rest = line:match('^( *)(~~~+)(.*)$')
    end
    local char = run and #indent <= 3 and run:sub(1, 1)
    if s.fence then
        if char == s.fence.char and #run >= s.fence.len
            and rest:match('^%s*$') then
            s.fence = nil
        end
        return true
    elseif char and (char ~= '`' or not rest:find('`', 1, true)) then
        s.fence = { char = char, len = #run }
        return true
    end
    local open = line:find('<!--', 1, true)
    if open then
        s.comment = not line:find('-->', open + 4, true)
        return true
    end
    return false
end

function M.new()
    local s = { line = '', sent = 0, row = 0, blank = true }

    -- Returns the next visible text plus complete fold ranges, with rows
    -- relative to the first line of stdout. It never rewrites the input.
    return function(data, eof)
        local output, folds = {}, {}
        local from = 1
        while true do
            local nl = data:find('\n', from, true)
            s.line = s.line .. data:sub(from, nl and nl - 1 or #data)
            local line = s.line
            local suffix = nl and '\n' or ''
            if nl or eof then
                local literal = in_literal(s, line)
                local block = s.block
                if block then
                    block.parts[#block.parts + 1] = line .. suffix
                    if not literal and line:match('^%s*(</[%w-]+>)%s*$') == block.close then
                        output[#output + 1] = table.concat(block.parts)
                        folds[#folds + 1] = { first = block.first, last = s.row,
                            tag = block.tag }
                        s.block = nil
                    end
                else
                    local tag = not literal and s.blank and tags[line:match('^(<[%w-]+)[%s>]')]
                    local close = tag and '</' .. tag .. '>'
                    if close and not eof and not line:find(close, 1, true)
                        and not line:match('/>%s*$') then
                        s.block = { first = s.row, tag = tag, close = close,
                            parts = { line .. suffix } }
                    else
                        output[#output + 1] = line:sub(s.sent + 1) .. suffix
                    end
                end
                s.blank = not literal and line:match('^%s*$') ~= nil
                s.line, s.sent, s.row = '', 0, s.row + 1
            elseif not s.block then
                -- Keep an ambiguous opening prefix out of the buffer too,
                -- but don't make ordinary prose wait for a newline.
                local hold = false
                if s.blank and not s.fence and not s.comment and s.sent == 0 then
                    for prefix in pairs(tags) do
                        if prefix:sub(1, #line) == line
                            or (line:sub(1, #prefix) == prefix
                                and line:sub(#prefix + 1, #prefix + 1):match('[%s>]')) then
                            hold = true
                            break
                        end
                    end
                end
                if not hold then
                    output[#output + 1] = line:sub(s.sent + 1)
                    s.sent = #line
                end
            end
            if not nl then
                break
            end
            from = nl + 1
        end
        if eof and s.block then
            -- Cancellation or malformed output: keep every byte we received.
            output[#output + 1] = table.concat(s.block.parts)
            s.block = nil
        end
        return table.concat(output), folds
    end
end

return M
