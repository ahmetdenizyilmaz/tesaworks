# Fastsh on Windows

TesaWorks starts a shared [Fastsh](https://github.com/QwinkleTee/fastsh) process in the
background on Windows x64 and ARM64. It stays available while you switch folders,
minimize TesaWorks, or hibernate idle panels. Closing TesaWorks stops the worker and
its child processes. Direct API chats, HTML apps, websites and remote viewers have
no direct access to the command endpoint.

## Settings → Performance

- **Enable Fastsh** is on by default. Switching it off interrupts active Fastsh
  calls and stops the process. Reconnect panels opened while it was off to give
  them access after enabling it again.
- **Prefer Fastsh** suggests compatible commands to the agent. The agent chooses
  its tools. PowerShell, interactive work and other unsupported commands can still
  use the provider’s native shell. Reconnect the panel to refresh its instructions.
- **Check for updates at startup** looks up the latest public release on GitHub
  when Fastsh is enabled. You can also check manually. TesaWorks only executes the
  version pinned in the app. New versions ship through TesaWorks updates.
- **Commands** counts individual commands submitted to the runner. **Tool calls**
  counts a batch once. **Failed** counts failed or interrupted calls. Totals reset
  when TesaWorks exits. The counters store no command text. Agent transcripts
  and normal TesaWorks activity history may still include tool calls.

## Benchmark Fastsh

Choose **Settings → Performance → Benchmark Fastsh** when the worker is running.
TesaWorks creates a temporary 4,096-line file, reads its first and last lines
and searches for one specific line. It verifies all three results and removes
the file. Benchmark commands are excluded from panel usage counters.

The bars show median elapsed time for the whole workload over three rounds.
Each mode runs first once. **PowerShell** launches a fresh Windows PowerShell
process without a profile for each command. **Fastsh** sends three sequential
requests to the running worker. **Fastsh batch** sends one parallel request.
The ratios divide the PowerShell median by each Fastsh median. Process startup
can dominate short commands. Timings exclude model calls and network delays,
so the ratios apply only to these three tasks on this computer.

## Which panels can use it?

| Panel | Required configuration |
| --- | --- |
| Claude Code | Permission bypass at launch. Attached background sessions keep their existing tools. |
| Codex | Full access with approval policy set to never. TesaWorks checks the effective thread policy on each call. |
| OpenCode | Build agent with Allow permissions. |
| Antigravity | Allow everything, sandbox off, and the TesaWorks messaging bridge under **Settings → Antigravity → MCP tools**. |

Keep restricted sessions restricted. Fastsh can run external programs as your
Windows user. Commands start in the panel’s folder and can access files outside it.
Use only with trusted projects. See [Fastsh’s security notes](https://github.com/QwinkleTee/fastsh/blob/v1.4.3/SECURITY.md).
TesaWorks leaves global provider configuration, shell hooks, and manually installed
MCP servers alone. A user-managed server named `fastsh` or `tesaworks-fastsh`
in TesaWorks takes priority for Claude and Codex.

TesaWorks uses an authenticated local MCP endpoint for `run` and `run_batch`.
Antigravity receives `fastsh_run` and `fastsh_run_batch` through its existing
bridge. TesaWorks assigns the panel’s project directory and separate request IDs
before forwarding commands. Interactive sessions stay with the original CLI.
A batch accepts up to 16 independent commands with four running at once.
Commands default to 30 seconds and accept up to 60 seconds. The response budget
is 8,800 bytes. Long-running jobs should use the native terminal.

## Installation and recovery

The first enabled launch downloads the official [v1.4.3 Windows executable](https://github.com/QwinkleTee/fastsh/releases/tag/v1.4.3)
into `~/.tessera/fastsh/1.4.3/<architecture>/fastsh.exe`. Preview builds use
`~/.tessera-preview`. TesaWorks verifies the pinned SHA-256 before each start.
It never invokes the upstream global installer. If a download fails, native tools
remain available. Use **Retry** to skip the automatic backoff. If a process stops
mid-command, check for side effects before trying again. TesaWorks never replays
that command automatically.

Fastsh is copyright 2026 fastsh contributors and is distributed by its authors
under the [MIT license](https://github.com/QwinkleTee/fastsh/blob/v1.4.3/LICENSE).
The upstream release includes third-party notices.

## Windows validation

Run `tools/test-rust.ps1 -Stable -Fastsh` to download and exercise an isolated
worker. For the native UI test, start Vite on port 1420, build
`cargo build --manifest-path src-tauri/Cargo.toml --example fastsh_validation`,
and run `node tools/test-fastsh.mjs`. Add `--codex` to perform a local app-server
tool call or `--claude` to run a Claude Code MCP health check. Both use
disposable profiles. No model turn is sent.
