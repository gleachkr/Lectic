-- From the repo root: nvim --headless -u NONE -i NONE -l extra/lectic.nvim/tests/stream.lua
package.path = 'extra/lectic.nvim/lua/?.lua;' .. package.path
local stream = require('lectic.stream')

local feed = stream.new()
assert(feed('pro') == 'pro')
assert(feed('se\n\n<to') == 'se\n\n')
assert(feed('ol-call>\nbody\n</to') == '')
local text, folds = feed('ol-call>\nnext')
assert(text == '<tool-call>\nbody\n</tool-call>\nnext')
assert(#folds == 1 and folds[1].first == 2 and folds[1].last == 4)

local function check(input, expected)
    -- Exercise all single split points, including before/after every newline.
    for i = 0, #input do
        local split = stream.new()
        local got, ranges = '', {}
        local function push(chunk, eof)
            local text, folds = split(chunk, eof)
            got = got .. text
            for _, fold in ipairs(folds) do
                ranges[#ranges + 1] = { fold.tag, fold.first, fold.last }
            end
        end
        push(input:sub(1, i))
        push(input:sub(i + 1))
        push('', true)
        assert(got == input, 'changed stdout at split ' .. i)
        assert(vim.deep_equal(ranges, expected), 'incorrect ranges at split ' .. i)
    end
end

local blocks = '<tool-call>\nbody\n</tool-call>\n\n'
    .. '<inline-attachment kind="hook">\nbody\n</inline-attachment>\n\n'
    .. '<thought-block>\nbody\n</thought-block>'
check(blocks, { { 'tool-call', 0, 2 }, { 'inline-attachment', 4, 6 },
    { 'thought-block', 8, 10 } })
check('```xml\n\n' .. blocks .. '\n```', {})
check(' ~~~~xml\n\n' .. blocks .. '\n ~~~~  ', {})
check('<!--\n\n' .. blocks .. '\n-->', {})
check('prose\n<tool-call>\nbody\n</tool-call>', {})
check('<tool-call>body</tool-call>\n\n<tool-call />\nrest', {})
check('<tool-call-explanation>\nnot a fold\n</tool-call>', {})
check('<tool-call>\n\n```\n</tool-call>\n```\n</tool-call>',
    { { 'tool-call', 0, 5 } })
check('<tool-call>\nbody without closing tag', {})
check('<inline-att', {})
print('Neovim stream tests passed')
