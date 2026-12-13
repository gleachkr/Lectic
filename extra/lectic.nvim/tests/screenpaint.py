#!/usr/bin/env python3
"""Run with `python3 screenpaint.py PATH_TO_LECTIC` (requires msgpack).

Uses the real Lectic LSP but replaces generation with deterministic writes.
The same script runs as a fake `lectic` on the editor's PATH.

Pass case names after the binary path to run only those cases.
"""

import os
import selectors
import subprocess
import sys
import tempfile
import time
from pathlib import Path

PROMPT = '''---
interlocutor:
  name: Assistant
---
:::Assistant

<tool-call with="old" kind="exec">
OLD_BODY
</tool-call>
:::

Test prompt

'''
INTRO = ':::Assistant\n\nVISIBLE_STREAMING_PROSE'
OUTRO = '\n\nVISIBLE_FINAL_PROSE\n:::\n'
TOOL = '\n\n\n<tool-call with="example" kind="exec">\nBODY_TOOL\n</tool-call>'
ATTACH = '\n\n\n<inline-attachment kind="hook" name="fixture">\nBODY_ATTACH\n</inline-attachment>'
THOUGHT = '\n\n\n<thought-block provider="openai">\nBODY_THOUGHT\n</thought-block>'


def fixture(case):
    # An unterminated block simulates the stdout left by an interrupted run.
    if case == 'incomplete':
        return (INTRO, '\n\n\n<tool-call>\nUNFINISHED_BODY')
    if case == 'split':
        return (INTRO, TOOL[:7], TOOL[7:-3], TOOL[-3:] + '\n', OUTRO[1:])
    if case == 'group-batch':
        return (INTRO, TOOL + ATTACH + THOUGHT + OUTRO)
    if case == 'separate-runs':
        return (INTRO, TOOL + ATTACH + '\n\nIntervening prose' + THOUGHT + OUTRO)
    if case in ('group', 'group-open', 'group-splits'):
        return (INTRO, TOOL + '\n', ATTACH[1:] + '\n', THOUGHT[1:] + '\n', OUTRO[1:])
    return (INTRO, TOOL + '\n', OUTRO[1:])


if Path(sys.argv[0]).name == 'lectic':
    if sys.argv[1:] == ['lsp']:
        binary = os.environ['REAL_LECTIC']
        os.execv(binary, [binary, 'lsp'])
    path = str(Path.cwd() / 'chat.lec')
    assert sys.argv[1:] == ['--format', 'block', '--stdin-file', path]
    assert sys.stdin.read() == PROMPT.rstrip('\n') + '\n'
    case = os.environ['PAINT_CASE']
    for index, chunk in enumerate(fixture(case)):
        data = chunk.encode()
        assert os.write(1, data) == len(data)
        if case in ('group-open', 'group-splits') and index in (1, 2):
            # Give the UI time to open a fold before emitting the next block.
            deadline = time.monotonic() + 8
            while not Path(f'continue-{index}').exists():
                if time.monotonic() >= deadline:
                    sys.exit(f'Timed out waiting for the UI at chunk {index}')
                time.sleep(0.01)
        else:
            time.sleep(0.20)
    Path("stdout-done").touch()
    sys.exit(0)


class UI:
    def __init__(self, proc):
        import msgpack

        self.pack = msgpack.packb
        self.proc = proc
        self.selector = selectors.DefaultSelector()
        self.selector.register(proc.stdout, selectors.EVENT_READ)
        self.unpacker = msgpack.Unpacker(raw=False, strict_map_key=False)
        self.msgid = 0
        self.replies = {}
        self.frames = []
        self.grid = []

    def redraw(self, events):
        for event, *updates in events:
            for args in updates:
                if event == 'grid_resize':
                    grid, cols, rows = args
                    assert grid == 1
                    self.grid = [[' '] * cols for _ in range(rows)]
                elif event == 'grid_clear':
                    assert args == [1]
                    self.grid = [[' '] * len(row) for row in self.grid]
                elif event == 'grid_line':
                    grid, row, col, cells, _ = args
                    assert grid == 1
                    for cell in cells:
                        repeat = cell[2] if len(cell) == 3 else 1
                        self.grid[row][col:col + repeat] = [cell[0]] * repeat
                        col += repeat
                elif event == 'grid_scroll':
                    grid, top, bot, left, right, rows, cols = args
                    assert grid == 1 and cols == 0
                    copy = [row[left:right] for row in self.grid[top:bot]]
                    for i in range(bot - top):
                        if 0 <= i + rows < len(copy):
                            self.grid[top + i][left:right] = copy[i + rows]
                elif event == 'flush':
                    self.frames.append('\n'.join(''.join(row) for row in self.grid))

    def until(self, predicate, reason):
        deadline = time.monotonic() + 6
        while not predicate():
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not self.selector.select(remaining):
                raise TimeoutError(reason)
            data = os.read(self.proc.stdout.fileno(), 65536)
            if not data:
                raise EOFError('Neovim closed the RPC pipe')
            self.unpacker.feed(data)
            for kind, *contents in self.unpacker:
                if kind == 1:
                    key, error, result = contents
                    self.replies[key] = error, result
                elif kind == 2 and contents[0] == 'redraw':
                    self.redraw(contents[1])

    def rpc(self, method, *args):
        self.msgid += 1
        key = self.msgid
        self.proc.stdin.write(self.pack([0, key, method, args], use_bin_type=True))
        self.proc.stdin.flush()
        self.until(lambda: key in self.replies, method)
        error, result = self.replies.pop(key)
        if error:
            raise RuntimeError(error)
        return result

    def see(self, text):
        self.until(lambda: self.frames and text in self.frames[-1], text)


def check(ui, case, root):
    plugin = str(Path(__file__).resolve().parents[1])
    interactive = case in ('group-open', 'group-splits')
    ui.rpc('nvim_ui_attach', 110 if case == 'group-splits' else 90, 34,
           {'ext_linegrid': True})
    ui.rpc('nvim_exec_lua', '''
        vim.opt.packpath = {}
        vim.opt.runtimepath = { ..., vim.env.VIMRUNTIME }
        vim.cmd([[runtime plugin/lsp.lua
            filetype plugin on
            set foldlevel=0 noswapfile
            noautocmd edit chat.lec
            set ft=lectic
            normal! G]])
        assert(vim.wait(4000, function()
            local client = vim.lsp.get_clients({bufnr = 0, name = 'lectic'})[1]
            return client and client.initialized and vim.fn.foldclosed(7) == 7
        end))
    ''', [plugin])
    ui.see('[exec tool: old]')
    other_win = None
    if case == 'group-splits':
        other_win = ui.rpc('nvim_get_current_win')
        ui.rpc('nvim_command', 'vsplit')
    ui.frames.clear()
    ui.rpc('nvim_command', 'Lectic')
    ui.see('VISIBLE_STREAMING_PROSE')

    if case == 'insert':
        ui.rpc('nvim_command', 'vnew')
        ui.rpc('nvim_input', 'i')
        ui.see('-- INSERT --')
        assert ui.rpc('nvim_exec_lua', "return vim.wait(4000, function() "
                      "return vim.uv.fs_stat('stdout-done') ~= nil end)", [])
        ui.rpc('nvim_input', '<Esc>')
        ui.rpc('nvim_command', 'close')

    first_open_frame = len(ui.frames)
    first_visible_frame = None
    problems = []
    if interactive:
        ui.until(lambda: any(label in ui.frames[-1] for label in
                             ('[tool-call]', '[exec tool: example]')), 'first fold')
        tool_row = ui.rpc('nvim_buf_get_lines', 0, 0, -1, False).index('BODY_TOOL') + 1
        first_open_frame = len(ui.frames)
        ui.rpc('nvim_command', f'{tool_row}foldopen')
        ui.see('BODY_TOOL')
        first_visible_frame = len(ui.frames) - 1
        (root / 'continue-1').touch()

        # Wait for the LSP's nested fold rather than requiring the outer
        # fold label to be visible (it might be open).
        assert ui.rpc('nvim_exec_lua', '''
            local start = ...
            return vim.wait(4000, function()
                return vim.lsp.foldexpr(start) == '>2'
            end)
        ''', [tool_row - 1]), 'The LSP did not group the first two blocks'
        group = ui.rpc('nvim_call_function', 'foldclosed', [tool_row])
        if group == tool_row - 2:
            problems.append('The new outer fold hid the opened first block')
            ui.rpc('nvim_command', f'{group}foldopen')
        if ui.rpc('nvim_call_function', 'foldclosed', [tool_row]) != -1:
            problems.append('The first block lost its open state when it joined the group')
            ui.rpc('nvim_command', f'{tool_row}foldopen')
        ui.see('BODY_TOOL')
        (root / 'continue-2').touch()

    if case == 'incomplete':
        ui.see('UNFINISHED_BODY')
    else:
        ui.see('VISIBLE_FINAL_PROSE')
        if case in ('group', 'group-batch'):
            ui.see('[thought: openai] (3 blocks)')
        elif case == 'separate-runs':
            ui.see('[hook: fixture] (2 blocks)')
            ui.see('Intervening prose')
            ui.see('[thought: openai]')
        elif case == 'insert':
            # Neovim 0.11 can dispatch didChange from the active split,
            # skipping the Lectic buffer's native fold refresh. This case
            # checks that the local fold keeps the body hidden regardless.
            ui.until(lambda: any(label in ui.frames[-1] for label in
                                 ('[tool-call]', '[exec tool: example]')), 'tool fold')
        elif not interactive:
            ui.see('[exec tool: example]')
    assert ui.rpc('nvim_exec_lua', 'return vim.wait(4000, function() return vim.bo.modifiable end)', [])

    lines = ui.rpc('nvim_buf_get_lines', 0, 0, -1, False)
    assert '\n'.join(lines) == PROMPT + ''.join(fixture(case)), lines
    bodies = [marker for marker in ('BODY_TOOL', 'BODY_ATTACH', 'BODY_THOUGHT') if marker in lines]
    assert any('VISIBLE_STREAMING_PROSE' in frame and not any(body in frame for body in bodies)
               and 'VISIBLE_FINAL_PROSE' not in frame for frame in ui.frames)
    if interactive:
        thought_row = lines.index('BODY_THOUGHT') + 1
        assert ui.rpc('nvim_exec_lua', '''
            local start = ...
            return vim.wait(4000, function()
                return vim.lsp.foldexpr(start) == '>2'
            end)
        ''', [thought_row - 1]), 'The LSP did not add the third block to the group'
        if ui.rpc('nvim_call_function', 'foldclosed', [tool_row]) != -1:
            problems.append('The first block closed again when the third arrived')
        if ui.rpc('nvim_call_function', 'foldclosed', [thought_row]) != thought_row - 1:
            problems.append('The third block did not have its own closed fold')
        ui.see('[thought: openai]')
        hidden = [index for index, frame in enumerate(ui.frames[first_visible_frame:],
                                                      first_visible_frame)
                  if 'BODY_TOOL' not in frame]
        if hidden:
            problems.append(f'The first block disappeared in frames {hidden}')
    for marker in (*bodies, 'OLD_BODY'):
        frames = (ui.frames[:first_open_frame]
                  if interactive and marker == 'BODY_TOOL' else ui.frames)
        leaks = [index for index, frame in enumerate(frames) if marker in frame]
        if leaks:
            problems.append(f'Leaked {marker} in frames {leaks}:\n{frames[leaks[0]]}')
    assert not problems, '\n'.join(problems)
    if other_win is not None:
        assert all(frame.count('BODY_TOOL') == 1 for frame in ui.frames[first_visible_frame:])
        # The same group stayed closed in the split where we didn't open it.
        ui.rpc('nvim_set_current_win', other_win)
        group = ui.rpc('nvim_call_function', 'foldclosed', [tool_row])
        assert group == tool_row - 2
        ui.rpc('nvim_command', f'{group}foldopen')
        for marker in bodies:
            row = lines.index(marker) + 1
            assert ui.rpc('nvim_call_function', 'foldclosed', [row]) == row - 1
    if case in ('group', 'group-batch'):
        # Opening the LSP group still leaves each individual fold closed.
        group = ui.rpc('nvim_call_function', 'foldclosed', [lines.index(bodies[0]) + 1])
        ui.rpc('nvim_command', f'{group}foldopen')
        for marker in bodies:
            row = lines.index(marker) + 1
            assert ui.rpc('nvim_call_function', 'foldclosed', [row]) == row - 1


def run(binary, case):
    with tempfile.TemporaryDirectory(prefix='lectic-screenpaint-') as tmp:
        root = Path(tmp)
        (root / 'lectic').symlink_to(Path(__file__).resolve())
        (root / 'chat.lec').write_text(PROMPT.rstrip('\n') + '\n')
        (root / 'runtime').mkdir(mode=0o700)
        env = dict(os.environ, PATH=f'{tmp}:{os.environ["PATH"]}', PAINT_CASE=case,
                   REAL_LECTIC=binary, NERD_FONT='0', NVIM_LOG_FILE=f'{tmp}/nvim.log')
        for key in ('CONFIG', 'DATA', 'STATE', 'CACHE', 'RUNTIME'):
            env[f'XDG_{key}_HOME' if key != 'RUNTIME' else 'XDG_RUNTIME_DIR'] = f'{tmp}/{key.lower()}'
        env.pop('VIMRUNTIME', None)
        env.pop('VIM', None)
        with (root / 'stderr').open('wb') as stderr:
            proc = subprocess.Popen(['nvim', '--embed', '-u', 'NONE', '-i', 'NONE', '-n'],
                                    cwd=tmp, env=env, stderr=stderr,
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE)
            ui = UI(proc)
            try:
                check(ui, case, root)
            except Exception:
                if ui.frames:
                    print(ui.frames[-1], file=sys.stderr)
                print((root / 'stderr').read_text(), file=sys.stderr)
                raise
            finally:
                proc.terminate()
                proc.wait(timeout=5)
                ui.selector.close()
                proc.stdin.close()
                proc.stdout.close()
        print(f'{case}: passed')


if __name__ == '__main__':
    binary = str(Path(sys.argv[1]).resolve(strict=True))
    defaults = ('split', 'atomic', 'group', 'group-batch', 'group-open',
                'group-splits', 'separate-runs', 'incomplete', 'insert')
    for name in sys.argv[2:] or defaults:
        if name not in defaults:
            sys.exit(f'Unknown case: {name}')
        run(binary, name)
