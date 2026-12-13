# Changelog

All notable changes to Lectic are documented in this file.

The format is intentionally simple so GitHub Actions can extract the notes
for a tag and publish them on the corresponding GitHub Release.

## v0.0.4 - 2026-12-13

### Upgrading from 0.0.3

- **OpenAI:** Replace `provider: openai/chat` with `provider: openai` in
  `.lec` files and `lectic.yaml`. `OPENAI_API_KEY` now selects the Responses
  API, so custom `OPENAI_BASE_URL` endpoints must support `/responses`.
  OpenRouter and Ollama still use Chat Completions.
- **Default models:** If you don't pin `model`, Anthropic and Bedrock now
  use Sonnet 5.5, and OpenAI and Codex use GPT-6.2 Sol. Remove
  `thinking_effort: none` for both models, `thinking_budget` for Sonnet 5.5
  and `temperature` for Sol. The LSP flags these settings.
- **Scripts:** The deprecated output flags have been removed. Replace
  `-s`/`--short` with `--format block`, `-S`/`--Short` with `--format raw`,
  and `-q`/`--quiet` with `--format none`.
- **Attachment privacy:** Lectic now reuses expiring uploads by default for
  supported attachments on OpenAI Responses, direct Anthropic and the
  Gemini Developer API. Anthropic Files are workspace-visible and not
  eligible for zero data retention. Set `upload_cache: false` on the
  interlocutor to opt out of reuse.

### Added

- `lectic live` for voice conversations with OpenAI or Gemini. Delegate
  tasks to your configured Lectic backend while you keep talking.
- `lectic memory` for local, durable memories and searchable conversation
  history, with a browser for reviewing saved entries.
- Provider-aware completions, diagnostics, and field documentation for
  interlocutor settings. Hover on a speaker name to inspect the merged
  configuration, including tools, hooks, sandbox overrides, defaults
  and source locations.
- Nested folds for adjacent transcript blocks. Collapse a whole group or
  inspect individual tool calls, attachments and thoughts.
- `interlocutor.env` to share environment variables across hooks, tools
  and configuration sources. `verbosity` and `service_tier` control answer
  detail and processing priority on supported providers.
- Optional `intent` descriptions for tool calls and configurable
  `timeoutSeconds` for `exec` tools.
- `--no-macros` to leave user directives unevaluated during generation and
  `lectic parse --effective-header` to inspect the merged configuration
  without running loaders. The merged header can contain secrets.
- `thinking_effort: persistent` for GPT-6.3 Astra on OpenAI Responses.
- Audio and video attachments for GPT-6.3 Astra on OpenAI Responses.
- `--format jsonl` for machine-readable generation events and a parsed final
  assistant message. Lectic Live uses it instead of reparsing generation
  output in a second subprocess.
- `interlocutor.account` for per-interlocutor credential selection,
  including named Codex logins and external `file:` / `exec:` sources.
- A local editor bridge in the LSP plus an optional `lectic editor`
  plugin for progress updates, approval prompts, pick dialogs, and reusable
  hook definitions.
- `inline_as: comment` for hooks, letting inline hook output be recorded in
  the transcript without being sent back to the model.
- A new `lectic-undo` plugin that snapshots git state and records restore
  commands when an assistant run leaves repository changes behind.
- A new `lectic-goal` plugin for persistent goals, explicit completion,
  and context-reset handoffs backed by per-interlocutor YAML state.
- `LECTIC_INTERLOCUTOR` in the macro expansion environment.

### Changed

- Codex now streams over WebSockets with retries and HTTP fallback.
- Migrated to the MCP v2 SDK. OAuth callbacks now time out after five
  minutes, and credentials are separated by server, headers and issuer.
- Hook execution now distinguishes `background` and `detached` modes, so
  best-effort detached hooks no longer block shutdown.
- Mimetype detection for `:attach` output and content links is now
  centralized and more consistent.
- Editor-facing tool progress messages are formatted more readably.

### Removed

- The A2A server, client tool, monitor, configuration, and SDK dependency.
- Anthropic and Anthropic/Bedrock no longer send `temperature`. Existing
  configurations still load; the setting has no effect on these providers.

### Fixed

- macOS release tarballs now contain `lectic` at the archive root, as
  expected by Homebrew and the manual installation instructions.
- New releases appear as `latest` only after all assets and checksums
  have uploaded successfully.
- Neovim no longer flashes folded block contents during streaming.
- Editor plugin tests no longer send prompts to the invoking editor.
- Reset hook output now replaces the triggering assistant response across
  providers and transcript replay instead of preserving that response after
  the replacement context.
- Fixed Codex model discovery and handling of empty response fields.
- Anthropic and Anthropic/Bedrock now use Claude Code’s model-based
  output-token defaults. A token-limit stop shows an error after any
  partial reply in transcript output, without changing the file when
  using `--inplace`.

## v0.0.3 - 2026-03-31

### Added

- Native "thinking" support for Anthropic and Gemini models, including
  Anthropic adaptive thinking plus configurable `thinking_effort` and
  `thinking_budget` settings.
- Serialized thought blocks in conversation logs with LSP hover and folding
  support.
- Configurable icons for tools, hooks, and inline attachments, which are
  preserved in the XML and displayed in editor UIs.
- `limit` field for `exec` tools to cap the total characters returned from
  stdout and stderr.
- New `install.sh` script for streamlined installation and automated
  `install-test` coverage in CI.
- New `lectic-task` plugin at `extra/plugins/lectic-task` providing a
  task-board TUI and persistent task tracking.
- Migrated `lectic-skills` to a plugin at `extra/plugins/skills` and added
  new built-in skills for local serving and TUI checklists.
- Support for `icon` and `name` attributes on `:attach` and `:hook`
  directives to control UI presentation.
- Autocomplete and diagnostics for `use:` references in the YAML header.
- `user_first` hook alias for running hooks before the first user message.
- `prompt` override field for `exec` tools.
- Support for loading `output_schema` from external files via `file:` paths.
- Edit/create via editor functionality in the task plugin.
- Plugin loading from `LECTIC_RUNTIME` directories.
- Configurable labels for autocomplete entries.

### Changed

- Non-zero hook exits now abort the current run by default unless
  `allow_failure: true` is set.
- Consolidated CLI output controls around `--format`; legacy `-s`, `-S`,
  and `-q` remain as deprecated aliases.
- Updated context compaction recipe and documentation to reflect recent
  pattern improvements.
- Improved tool-calling stability and signature handling for Gemini models.
- Refined timeout error messages to be less redundant.
- `extra/tab_complete` now handles subcommand discovery more robustly.
- Exec tools now always return the exit code.
- More flexible schemas for exec tool parameters.
- Bumped default models.
- Performance improvements for Neovim syntax highlighting.
- Performance improvements for LSP on long lectics.
- Improved spacing in streamed output.
- Better sanitization of user and assistant messages.

### Fixed

- Gemini tool calling signatures for complex parameter sets.
- `lectic parse` flag handling and reconstruction correctness.
- Restored `-i`/`--inplace` as a boolean flag so `lectic -if <file>` and
  `lectic -i -f <file>` work correctly.
- LSP folding and symbols for large configuration headers.
- Cursor positioning in `lectic.nvim`.
- Reversed boilerplate flag.

### Removed

- Legacy `think` tool.

## v0.0.2 - 2026-02-14

### Added

- Structured output support via `interlocutor.output_schema`, including
  validation and backend support.
- Expanded JSON Schema support for structured outputs, plus a dedicated
  reference page and cookbook recipe.
- Top-level `imports` support for modular config, including recursive imports,
  optional imports, directory imports (`<dir>/lectic.yaml`), and cycle errors.
- `local:./...` and `local:../...` support for import paths, plus
  `file:local:...` forms in external prompt fields.
- Named reusable definitions for hooks, env maps, and sandboxes via
  `hook_defs`, `env_defs`, `sandbox_defs`, and `use:` references.
- New hook lifecycle events and aliases: `assistant_final`,
  `assistant_intermediate`, `tool_use_post`, `run_start`, `run_end`, and
  `error` (alias of failing `run_end`).
- Additional hook environment context, including run metadata, token usage,
  tool duration, and serialized tool success/error payloads.
- `init_sql` support for the SQLite tool to initialize missing databases.
- `MESSAGE_TEXT` in macro expansion environment variables.
- Programmable macro argument completions in the LSP via inline lists,
  `file:` sources, or `exec:` sources.
- `LECTIC_RUNTIME` environment variable to override recursive custom
  subcommand discovery roots.
- Experimental Nix sandbox plugin at `extra/plugins/nix-sandbox`.

### Changed

- Release artifacts now use a stable `<tag>-<platform>-<arch>` naming
  scheme and include platform tarballs for package manager distribution.
- Subcommand discovery now follows symlinks.
- Release pipeline now publishes `SHA256SUMS` and supports optional
  CI-driven Homebrew and AUR publishing.
- Linux tarball artifacts are built with Bun on Ubuntu runners and
  validated with an `ldd` dependency sanity check.
- Provider naming: `chatgpt` is now `codex`.
- Custom subcommand discovery now searches `$LECTIC_CONFIG` and
  `$LECTIC_DATA` recursively before checking `$PATH`.
- Bash completion discovery now mirrors runtime subcommand resolution and
  loads adjacent `.completion.bash` files for discovered commands.
- Expanded docs for hooks, configuration imports, external prompt path
  handling, structured outputs, and custom subcommands.

### Fixed

- Header validation and LSP diagnostics for `use:` references on hooks,
  `sandbox`, and tool/interlocutor `sandbox` fields.
- Minor header validation and documentation link fixes.
- Added CI link checking and corrected link-check invocation flags.

## v0.0.1 - 2026-02-03

### Added

- A2A support:
  - `lectic a2a` server mode (JSON-RPC + SSE) exposing configured agents.
  - Monitoring endpoints for agents and tasks.
  - Optional bearer token auth and resubscribe support.
  - A2A client tool support, including `tasks/get` polling.
- Built-in directives: `:attach`, `:env`, `:fetch`, `:merge_yaml`, and
  `:temp_merge_yaml`.
- Recursive macros with `pre`/`post` phases for more advanced automation.
- `lectic run` subcommand plus bash completion.
- Global `sandbox` configuration key and improved Bubblewrap wrapper.

### Changed

- `lectic script` now bundles JS/TS/JSX/TSX scripts (with `https://` imports)
  and supports React TSX/JSX via bundling.
- MCP updates:
  - Streamable HTTP support includes custom headers and OAuth.
  - New `only` allowlist support for server tools.
  - Removed deprecated MCP transport code paths.
- Documentation overhaul, including expanded automation/tooling references and
  cookbook recipes.

### Removed / Deprecated

- Deprecated `:cmd` inline attachments in favor of `:attach`.
- Removed legacy A2A aliases/endpoints.

### Fixed

- Agent tool and backend stability fixes (including error handling).
- SQLite tool hardening and safety improvements.
- Macro/directive expansion edge cases.
- LSP correctness fixes (highlighting, completions, code actions).
