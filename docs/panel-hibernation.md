# Panel hibernation

Unused local agent panels hibernate after one hour by default. Change this in
**Settings → General → Hibernate unused agent panels**, or choose Never. The
Panel controls menu also has **Hibernate panel**. A dimmed preview keeps the
last visible terminal text (or recent chat text); **Wake panel** reconnects the
same saved conversation, model and permissions without sending a prompt.

Click the **RAM indicator** in the status bar for **Hibernate unused panels**.
This one-off action hibernates eligible panels idle for at least 30 minutes of
TesaWorks running time, even if automatic hibernation is disabled. The menu shows
the eligible count and the result; active work, focus, approvals and drafts are
still protected, and recently used panels are checked again before stopping.

Below the button, **Staying awake** says why the other panels cannot sleep: working,
an open question, unsent text, a waiting message, a planned wake-up, a server or
another program of the panel, or recent use. Point at a line to see the panels.

The idle clock accumulates only while TesaWorks runs. Closing TesaWorks or suspending
the computer does not add time. Auto-save stores each panel's accumulated idle
duration and sleeping state with its normal conversation identity. Restoring a
workspace never starts sleeping panels. Their layout positions and locks remain
unchanged. HTML apps, websites, API-only chats and remote panels are excluded.

Focused panels, pending approvals/questions, unsent drafts, starting sessions and
agents working quietly stay awake. Before a panel sleeps, two things are checked:

- **Its terminal.** TesaWorks reads the screen it keeps of each terminal: text in the
  input box, an open menu or a waiting panel message keeps the panel awake. Mouse
  movement and automatic terminal replies are not text. Recent output is work.
- **Its programs.** Sleeping ends everything the panel started, so a panel with a
  running server, a tunnel or another program of its own stays awake. The agent
  itself and its tool servers do not count.

Claude terminal activity must be freshly observed, and Codex/OpenCode/Antigravity
chat activity comes from their provider state. An Antigravity terminal sleeps when it
has been silent for the set time, its input box is empty and it has a saved
conversation to return to. Periodic account quota notifications do not count as work.
A turn that never got its end, for example after a crash, is closed when the next one
starts or after a day, so it cannot keep a panel awake.

Native cleanup closes both the PTY and the provider's background process. On
Windows their owned child process trees, including stdio MCP children, are killed.
Claude sessions that run in its background service are stopped with `claude stop`
using full session identities recorded for TesaWorks panels. This also happens when
you close a panel or exit TesaWorks; unrelated Claude sessions stay running. Reopening
a previously backgrounded Claude terminal uses `claude attach` when that session
is still hosted. A live attachment retains the worker's current model, permissions,
and MCP setup; TesaWorks's launch settings apply when resuming a stopped conversation.
Every agent is closed by itself, so a slow one does not hold up the others.
Shared/external MCP services are not shut down. Suspended panels reject incoming
panel messages instead of silently spawning an agent. Renderers, retained xterm
parsers and provider pollers are released too. Preview files are bounded plain
text stored in TesaWorks's data directory, outside browser localStorage; they are
not screenshots or live terminal sessions. Full conversation history remains in
the provider's usual storage.

## Tool servers for chosen panels

Claude starts every MCP server of its own settings in every session. **Settings →
Claude tools** can keep a server to chosen panels. Its entry then moves from
`~/.claude.json` to `claude-tools.json` in TesaWorks's data directory, and only those
panels receive it, through `--mcp-config`. The choice belongs to the panel, so it
survives renaming, moving and a restart. **Every panel** puts the original entry back,
character for character. Claude outside TesaWorks does not see a limited server.

The file is changed under Claude's own lock (`.claude.json.lock`) and replaced in one
step; the entry is always in at least one of the two files. The last five versions are
kept in `claude-settings-backups`. They can hold keys, like the original, and never
leave the computer.

## Less work while nothing happens

- A hidden terminal sends its output about 10 times a second, a visible one every 5 ms.
- Scrollback for another computer is recorded only while one is watching.
- Codex and OpenCode servers end with TesaWorks, also after a crash. Programs that an
  agent started on purpose, such as a dev server, keep running.
- `node tools/bench-idle.mjs old=<folder> new=<folder>` compares the CPU, memory and
  writes of two built pages with the same pretended agents.

Verification:

- `npm test` covers time accounting, busy/draft protection, snapshot restore,
  provider guards, same-session wake and cleanup failures.
- `powershell -NoProfile -ExecutionPolicy Bypass -File tools/test-rust.ps1 -Stable`
  includes an isolated parent/child process cleanup test on Windows.
- `tools/test-rust.ps1 -Stable -AntigravitySleep` checks a real Antigravity terminal: at
  rest it may sleep, a draft keeps it awake, and it wakes as the same conversation. Set
  `TESSERA_ANTIGRAVITY_TEST_EXECUTABLE` and a folder that Antigravity already trusts in
  `TESSERA_ANTIGRAVITY_TEST_FOLDER`. It uses two tiny model turns.
- With Vite running, `node tools/test-panel-hibernation.mjs <vite-url>` exercises
  real panel UI, retained text, app reload, waking from an unfocused tile and
  automatic hibernation with mocked native IPC. It never opens a user session.
- `node tools/test-memory-hibernation.mjs <vite-url>` checks the RAM menu,
  30-minute cleanup, busy protection, failed cleanup/retry and narrow windows.
