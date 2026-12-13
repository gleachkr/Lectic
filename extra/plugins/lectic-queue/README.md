# Lectic queue

Send a follow-up to a conversation without interrupting generation:

```sh
lectic queue chat.lec "Actually, let's make that async."
```

The assistant sees the message on its next pass. **This isn't cancellation:**
tool calls the assistant has already requested still run before it sees your
message.

## Enable delivery

If you're using `lectic-full`, the plugin is already on the runtime path.
To try it from this checkout instead, run the following in the shell that
starts Lectic and your editor:

```sh
export LECTIC_RUNTIME="$PWD/extra/plugins${LECTIC_RUNTIME:+:$LECTIC_RUNTIME}"
```

Alternatively, copy `lectic-queue/` into `$LECTIC_DATA/plugins/`, keeping
`lectic-queue.ts` executable. Add this to `lectic.yaml` or the document's
frontmatter:

```yaml
imports:
  - plugin: lectic-queue
```

The command works without the import, but the import enables automatic
pickup. A synchronous hook checks for messages on each `user_message` and
`assistant_message`. A nonempty queue becomes a single labeled attachment in
the transcript. If the assistant would otherwise have finished, it gets
another pass. A message sent too late stays pending until the next submission.

## Commands

```sh
lectic queue chat.lec "Please add regression tests."
lectic queue chat.lec --stdin < notes.md
lectic queue chat.lec --list
lectic queue chat.lec --edit
lectic queue chat.lec --clear
```

- Quote a message as one argument. Use `--` before a message starting with
  a dash. `--stdin` queues the entire input as one message.
- `--list` shows pending messages in delivery order without removing them.
- `--edit` opens a copy of each pending message in `$EDITOR` (falling back
  to `$VISUAL`, then `vi`). Use a command that waits for you to finish.
  Empty a file to remove that message. New arrivals are left alone. If a
  message you edited was delivered, cleared or changed while the editor was
  open, the command reports a conflict instead of requeuing it.
- `--clear` discards pending messages for this document.
- `--drain` is for the hook. It prints and removes pending messages, or
  prints nothing if there are none. Use `--list` to inspect the queue.

## Targeting a conversation

An explicit path wins. When `LECTIC_FILE` is set, you can omit the path:

```sh
lectic queue "Please check the other call site too."
```

Lectic sets `LECTIC_FILE` for `--file` and `--stdin-file`. A named buffer
needn't have been saved yet. For anonymous stdin the hook does nothing.
The command never guesses the target from a directory or a recent run.

Queues belong to documents, not runs or speakers. Two runs on the same
file compete for the same messages. Both sender and recipient must use the
same `LECTIC_STATE`. Each pending message is a Markdown file under
`$LECTIC_STATE/queue/<sha256-of-canonical-path>/`. Symlinks to the same
file share a queue; renaming the document doesn't move its pending messages.

## Neovim

From a named conversation buffer, send a message or inspect the queue:

```vim
:!lectic queue %:p:S "Actually, let's make that async."
:!lectic queue %:p:S --list
```

To send the selected lines as one message, use visual mode and type
`:write !lectic queue %:p:S --stdin`. Neovim supplies the range:

```vim
:'<,'>write !lectic queue %:p:S --stdin
```
