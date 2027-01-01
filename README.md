<div align="center">

<img src="src/assets/tesaworks-icon.svg" alt="TesaWorks Split icon" width="96" height="96">
<h1>TesaWorks</h1>
<p>A desktop workspace for AI agents, terminals, and apps.</p>

<p>
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows-6B7391?style=flat-square&logo=windows&logoColor=white">
  <img alt="Tauri 2" src="https://img.shields.io/badge/Tauri-2-E8B04B?style=flat-square&logo=tauri&logoColor=white">
  <img alt="React 19" src="https://img.shields.io/badge/React-19-4C6EF5?style=flat-square&logo=react&logoColor=white">
  <img alt="Rust" src="https://img.shields.io/badge/Rust-stable-6B7391?style=flat-square&logo=rust&logoColor=white">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-4C6EF5?style=flat-square"></a>
</p>

</div>

---

Run Claude Code, Codex, OpenCode, and Antigravity side by side. Give each agent a project folder,
group panels by task, and pass work from one agent to another. You can also open a local model,
a website, or a small HTML app in the same window.

**Windows beta.** [Download an installer](https://github.com/ahmetdenizyilmaz/tesaworks/releases)
or [build from source](#building-from-source). Earlier releases are listed under the former name **Tessera**.

## Supported providers

| Provider or connection | How it works in TesaWorks | What you need |
| --- | --- | --- |
| **Claude Code** | Coding-agent chat or native terminal, with tools and MCP | Claude Code CLI and its configured login |
| **Codex** | Coding-agent chat or native terminal, with model/effort selection, permissions, and MCP | Codex CLI and its configured login |
| **OpenCode** | Independent coding-agent chat or native terminal using OpenRouter, cloud API keys, Ollama, LM Studio, or a compatible endpoint | OpenCode CLI and a supported model/provider; no Claude Code wrapper |
| **Antigravity** | Google's `agy` coding agent as rich chat or native terminal, with model selection, permission modes, and exact conversation resume | Antigravity CLI (`agy`) and its own Google sign-in |
| **OpenRouter** | Route a Claude Code panel to a model selected from OpenRouter's catalog | Claude Code CLI and an OpenRouter API key |
| **Anthropic, OpenAI, Gemini APIs** | Direct streaming chat panels | An API key for the selected provider |
| **Ollama** | Direct local chat, or a model-backed Claude Code panel through its compatible endpoint | A running Ollama server and an available model; CLI required for the coding-agent route |
| **LM Studio** | Direct local chat with model discovery | A running LM Studio server and a loaded model |
| **Custom gateway** | Route a Claude Code panel to a custom Anthropic-compatible base URL | Claude Code CLI and a compatible server/model |

Coding-agent panels provide the CLI's file, command, and MCP tools. Direct API and local chat
panels provide streaming conversations. Available models and tool support depend on the chosen
provider, endpoint, and model.

A Claude Code panel routed to OpenRouter, Ollama, or a custom gateway runs against its own
`CLAUDE_CONFIG_DIR` under `~/.tessera/claude-config/`, seeded once from your real config. The
CLI's `/model` saves the model you pick as the default for every new session, so without the
split a routed panel would leave a gateway-only model as the default for ordinary Claude panels
and for `claude` in a terminal. Sessions started in routed panels still appear in TesaWorks's
session list, history, and usage totals.

With workspace auto-save enabled, changing the model in an existing panel also
changes the selection restored on the next launch. Codex reports the model and
reasoning effort directly. In Claude Code and Antigravity terminals, use
`/model` and wait for the CLI to confirm your selection. A change made outside
TesaWorks does not rewrite existing panels.

See the [Codex guide](docs/codex-provider.md) for login discovery, session resume, permission
defaults, and the separate Preview build.

See the [Antigravity guide](docs/antigravity-provider.md) for installation, sign-in, what chat and
terminal panels can and cannot do with the installed CLI, permissions, and usage accounting.

See the [OpenCode guide](docs/opencode-provider.md) for independent cloud/local coding
agents, credentials, model discovery, permissions, and session storage.

---

## Features

- **Local HTML panel apps** — import a single HTML file or a folder/ZIP from
  **Apps → Import HTML app…**. Notes, Timer, Clock, Calculator, and Music Remote are
  included automatically. Apps keep their own saved data; network access and
  messaging with selected agent panels are optional permissions. See the
  [HTML app guide](docs/html-panel-plugins.md) for the manifest, SDK, and limits.
- **Offline games** — Menja (3D cube slicing), ONOFF (world-switching platformer),
  Radius Raid (space shooter), Contextle, Sudoku, 2048, Tetris, Breakout, and Memory Break appear under
  **App library → Games**. Downloaded open-source games retain their licenses and
  credits. Saved games follow their panels; real-time games pause when you return
  to work.
- **Sudoku** includes five difficulty levels, a daily puzzle, English and Turkish
  controls, and hints that explain each logical step. Click the level to start a
  new puzzle. Press **F** to fill notes or **H** to preview a hint. Select a digit
  before a cell to place it repeatedly. The small counts show copies remaining.
- **Contextle** gives you six tries to guess an English or Turkish word. Choose
  the offline word bank or opt in to [words from your own prompts](docs/html-panel-plugins.md#optional-chat-vocabulary).
  Each computer uses its own local history.
- **App library** — search installed apps without crowding New Session. Connect
  a public GitHub repository to browse and download community apps after a
  permission review. See [catalog publishing](docs/github-app-catalog.md).
- **Website panels** — Lichess is included. To add your own, open **New session → More → +**,
  enter a name and web address, then choose an icon or upload an image. The shortcut stays in
  the App library for future sessions. Website panels follow the same grouping, resizing, detached-window,
  and small-panel click-to-focus behavior as Lichess. Each saved app keeps its own browser
  profile, including cookies, when its panels close or TesaWorks restarts; a website can still
  expire its own login. Workspace exports include the app definition, not its login data.
- **Tiled multi-provider workspace** — open coding agents, cloud chats, and local models together. Focus a panel and it
  grows; the others yield space.
- **Chat _and_ terminal panels** — use Claude Code and Codex in rich chat or native xterm terminal
  panels, with image attachments. Direct LLM panels offer streaming chat with markdown and syntax highlighting.
- **Computer control (Windows, off by default)** — one panel at a time can ask to see the screen, click
  and type through the built-in [desktop controller](https://github.com/ahmetdenizyilmaz/desktop-control-mcp).
  You approve every request; Stop in the status bar or Esc twice takes the computer back. If it needs a code or
  a choice from you, a small window asks. The controller runs only while it is in use. Turn it on in Settings → Computer.
- **Display crash recovery (Windows)** — if WebView2 crashes, the window comes back by itself and rejoins the
  agents that kept running.
- **GPU terminal drawing** — up to 10 visible terminals are drawn with WebGL, with automatic
  fallback. Turn it off in **Settings → General** if terminal text looks wrong.
- **Panel groups & tabs** — collapse related panels into a tabbed group; maximize one to fill the
  area and reach the rest with `Ctrl+Tab` / `Ctrl+Shift+Tab`.
  Use the **Move to group** folder button in a panel's header to choose a destination.
  From a group preview or its open view, **Add existing panel** lets you search and select
  multiple panels from Main or other groups. Moving panels keeps their running sessions.
- **Assigned panel shortcuts** — focus a panel and press `Alt+0–9` to assign its number, then
  `Ctrl+0–9` to focus it, even inside another group. Hold `Ctrl` to show compact blue `Ctrl + 1`
  labels beside panel names. Hold `Alt` for red assignment labels (`Ctrl + ?` only for the
  focused panel if it is unassigned); release the keys to hide them. Unfocused, unassigned
  panels show no label. Reassigning a number moves it to the new panel.
  Assignments are included in workspace files and restored on restart with Auto-save enabled,
  independent of tab order.
- **Quiet conversation forks** — forks inherit conversation history and wait for your next
  message by default. An optional automatic opener can be set in Settings → General.
- **Panel-to-panel messaging** — an in-app MCP server lets coding-agent sessions list the other open panels
  and message them (delegate, ask a peer, hand off a result), fire-and-forget or awaiting a reply.
- **Agentic Coding Wrapped** opens as a panel from the sidebar or beside **Help**. Choose a
  rolling month, quarter, six months, year, or custom dates. Pick English or Turkish, a landscape
  or portrait layout, and the chapters to include under **Advanced**. Play the animated story,
  jump between chapters, or save the highlights card as a PNG. Select **Full screen** or
  double-click a slide to present it in the app or offline HTML. Use the arrow keys to move
  between slides, Space to pause or play, and Escape to return. Switching folders pauses playback
  at the current slide while scans and exports continue. Closing the panel clears its report.
  Export the full story as offline HTML or a silent WebM video. The collector uses Python 3.11+
  and local Claude Code, Codex,
  and Antigravity CLI histories. Chat bubbles show model or agent icons and omit chat titles.
  The handoff graph groups panels by actual exchanges during the selected dates. Bubble size
  reflects messages sent and received. For more than 160 panels, the graph shows the busiest
  160 and the totals still cover all panels. Estimated API value uses the bundled rate snapshot.
  Under **Advanced**, **Estimate my token usage percentile** adds an estimated percentage
  to the token slide and its exports.
  It uses the [Jellyfish Q1 2026 study](https://jellyfish.co/blog/is-tokenmaxxing-cost-effective-new-data-from-jellyfish-explains/)
  of 12,000 developers at 200 companies. The study reported about 51 million tokens per
  month at the median and 380 million at the 90th percentile. Wrapped divides the sum
  of input, output, cache reads and cache writes by every calendar day in the selected
  range, including both endpoints and idle days. Today counts as one day even if it is
  still in progress. For example, 400 million tokens over 40 days and 100 million over
  10 days both average 10 million per day. Wrapped divides the two study benchmarks by
  30, fits a log-normal distribution and estimates the percentage at or above your
  unrounded daily average. The estimate is especially uncertain for very high or low usage
  and short periods. The daily rate remains visible with comparisons disabled. Wrapped
  omits the percentile for incomplete scans or missing token usage. All calculations run locally.
- **Resizable sidebar** — drag the right edge of an open sidebar view to resize it.
  The width is shared across views and saved on this device. Double-click the edge to reset it.
- **Agent Board** collects local Markdown, TXT and PDF files posted by MCP-connected panels.
  Open **View → Agent Board** for guides (`Doc`), requests that need your input (`Open`), and manual
  tests (`Test`). Filter by session, preview Markdown, or mark an item done. Add a tag with **+**
  or edit its posting guidelines in **Settings → Agent Board**. Agents discover current tags with
  `list_board_tags` and publish an existing file with `post_to_board`. The sidebar icon shows the
  unread count. Click it to jump to a new post. Only entries you see on the active board clear
  from the count. Agent Board is on by default. Switch it off in **Settings → Agent Board** to
  hide it and block agent posts while keeping your files, tabs, and unread items.
- **Encrypted LAN subgroups** — pair two TesaWorks computers on the same private subnet and use each
  computer's existing Claude and Codex panels as a persistent remote group. No internet relay is involved.
- **`cgui` command-line launcher** — run `cgui` in any directory to open a new tab rooted there,
  like `code .`; if the app is already running it just adds a tab.
- **Session management** — resume Claude Code and Codex conversations and save whole workspaces.
  Attach external `claude --resume` sessions by folder drop or paste.
- **Activity replay** — switch between Flow, Timeline, and Bubbles to follow named chats and
  panel-to-panel messages. Browse 500 events per page, play history at a configurable pace,
  or smoothly follow the most recently active conversation. See [Activity history](docs/activity-history.md).
- **Office View** — open it with `Ctrl+G` to see an agent at each workstation. Select an agent to
  read its conversation, or use coins earned from recorded usage to furnish the office.
- **Tabs and folders** — drag a tab to reorder it; a line shows where it will land, and panels stay where
  they are. Drop it on the middle of a folder tab to file it inside. Right-click a folder tab
  to change its color.
- **Panel hibernation** — put idle panels to sleep to free their agent and MCP processes. Wake a
  panel to resume it. See [panel hibernation](docs/panel-hibernation.md).
- **Preview** — see web pages, HTML files, video, sound, pictures, PDF and text in a panel with the engine
  of Edge and Chrome. Click a file path in a chat or terminal, or add it with **+ → Preview**. One panel is
  used again until you pin it. Agents can offer a preview with a small card; **Settings → General** has the
  choices. Pages from your PC can only read their own folder, and never hidden files.
- **Servers and background processes** — select **Servers** in the status bar to see what each panel
  left running, preview local sites one by one, and stop what you no longer need. **Stop idle servers…**
  shows its list first. **All processes** adds agents and their tools; agents stop by closing their panel.
- **Cloud and local models** — configure API keys and local server addresses in **Settings → LLM Providers**.
  Discover models from OpenRouter, Ollama, and LM Studio.
- **MCP server manager** — add and toggle MCP servers for coding-agent panels.
- **Fastsh on Windows** shares one command runner across full-access agent panels.
  Open **Settings → Performance** to turn it off, change the tool preference, see
  command counts, benchmark against Windows PowerShell or check for updates.
  [Setup, permissions and troubleshooting](docs/fastsh.md).
- **Permission controls** — see coding-agent questions and approvals in the app and configure
  per-panel permissions, with separate Claude, Codex and Antigravity defaults. New panels allow everything
  until you choose a stricter default; agents then run commands and change files without asking.
- **Usage dashboard, workspaces & plugins** — `ccusage`-style daily/monthly/session/model token
  reports across Claude Code, Codex and Antigravity (Claude and Codex read from their own session
  files, Antigravity from TesaWorks's Activity records; list-price costs for Claude models), save/reload
  whole layouts, and small built-in tools (notepad, timer).

---

## Install

TesaWorks checks the public GitHub `main` branch on startup and every six hours.
Choose **Main updated** in the status bar or **Help → About TesaWorks → Check for updates**.
On stable Windows x64 installations, select **Update & Restart** to get the indicated
commit and reopen TesaWorks with it, or **Download & Update** to keep working and open the
new version later. You can close the dialog while the status bar shows progress. Once it
says **Update ready**, press **Restart now** in the same window, or close and reopen
TesaWorks whenever you choose. A restart saves the workspace and stops running agents;
if a panel is still working or holds unsent text, TesaWorks asks first.

The Windows updates workflow publishes an executable for each push to `main` on the
**Windows updates** prerelease. If the build is still pending, try again after it finishes.
The updater checks the GitHub release asset's publisher, size and SHA-256 digest, then
replaces the executable in the installation folder. This requires write access there.
The previous executable stays alongside it as `TesaWorks.previous.exe`. The update
preserves workspace data and the optional Codex renderer. Tagged installers remain
available separately.

**Agent CLI updates** are separate. At startup, TesaWorks checks installed copies of
Codex, Claude Code, and Antigravity in parallel and applies available updates.
Each provider waits for its own check before opening panels. TesaWorks uses the
CLI's updater or npm for the standard Windows global Codex installation. It skips
missing tools and does not use custom panel paths to choose an updater. To view
the last result or disable future checks, go to **Settings → General → Update
installed agent CLIs on startup**.

**Grab an installer from the [Releases page](https://github.com/ahmetdenizyilmaz/tesaworks/releases)** — no Rust or Node needed to install
TesaWorks itself. Run the Windows setup executable. Check the release notes for the features included
in that build; the source instructions below build the code in this checkout.

Set up the connections you want to use:

- **Claude Code:** install the Claude Code CLI and configure its login. TesaWorks discovers it on
  `PATH` or in supported install locations such as `~/.local/bin`.
- **Codex:** install the Codex CLI and configure its login. TesaWorks reuses that login; the
  [Codex guide](docs/codex-provider.md) covers detection and executable overrides.
- **Cloud API chat:** enter the provider's API key in **Settings → LLM Providers**.
- **OpenCode:** install the OpenCode CLI, then configure **Settings → OpenCode**.
  Create either a Chat or Terminal panel and choose OpenCode under Coding agents.
- **Antigravity:** install the Antigravity CLI (`irm https://antigravity.google/cli/install.ps1 | iex`)
  and run `agy` once to sign in. Create a Chat or Terminal panel and choose
  **Antigravity · Google sign-in** under Coding agents; the setup step reports the CLI and sign-in status.
  To let the Antigravity agent message other panels or use your existing MCP servers, enable them
  under **Settings → Antigravity → MCP tools** (this edits agy's global MCP list).
- **Local chat:** start Ollama or LM Studio, make a model available, and configure its server URL
  in **Settings → LLM Providers**. Direct chat panels work independently of the coding-agent CLIs.

> Windows may show a SmartScreen prompt because the installer isn't code-signed yet —
> click **More info → Run anyway**.

---

## Getting started

1. Open TesaWorks and click **+** to create a session.
2. Choose **Chat** or **Terminal**, then choose a provider or gateway. The choices reflect the
   selected view; direct API and local chat providers appear under **Chat**.
3. Select a model and, for coding agents, a project folder and permissions. Add the panel.
4. Add more panels with any supported provider, then resize, group, or maximize them as needed.

For API keys and local connection settings, open **Settings → LLM Providers**. Codex's starting
permission mode is under **Settings → General → Default Codex permissions**.

To connect another TesaWorks computer, click **+ → Local PC** and enter the other PC's LAN IP address.
That PC shows a **Connection request** prompt; once approved, its open panels appear as a subgroup.
Windows may ask for firewall access; allow **Private networks** only. Paired devices reconnect
automatically and remain visible as offline groups when unavailable. See
[LAN subgroups](docs/lan-subgroups.md).

---

## Building from source

Only needed if you want to hack on TesaWorks itself:

- **[Node.js](https://nodejs.org/)** 18+ and npm.
- **[Rust](https://www.rust-lang.org/tools/install)** (stable) with the
  [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS.
  On Windows the MSVC toolchain (VS Build Tools C++) is all you need.
- Using the GNU toolchain instead? Then `windres` must be on `PATH` — with
  [MSYS2](https://www.msys2.org/), add `C:\msys64\mingw64\bin` before building.

```bash
git clone https://github.com/ahmetdenizyilmaz/tesaworks.git
cd tesaworks
npm ci                 # install frontend dependencies
npm run tauri dev      # run the app (hot-reloads the UI)
npm run build:stable   # regular TesaWorks app + installer
```

Build output and the NSIS installer land under `src-tauri/target/release/`.

`main` is the production branch. For a Windows build with the bundled Codex
history-rendering fix, prepare the renderer with
`tools/build-codex-terminal.ps1` before building TesaWorks. The release workflow
does this automatically. See [renderer build instructions](patches/codex-terminal/README.md).

Run `python tools/build-computer-engine.py` once before building to include the desktop controller; without it the app works,
but computer control needs your own copy.

`node tools/test-preview-native.mjs` checks the Preview panel in real WebView2 views outside the screen; its first lines say
what to start first.

Use `npm run build:preview` to build **TesaWorks Preview**, which has its own app identity and state
directory. See [Preview build and installation](docs/codex-provider.md) for details.

**Handy scripts (Windows):** `build_dev.bat` for a quick `cargo build`, and
`tools/promote-stable.ps1` to copy a release build to a stable install location and install the
`cgui` launcher into `~/.local/bin`.

---

## The `cgui` launcher

Once promoted, `cgui` behaves like `code .` for TesaWorks:

```bash
cd path/to/project
cgui            # open a new tab rooted here (launches the app if needed)
cgui subdir     # open ./subdir
cgui C:\path    # open that path
```

If the app is already open, the directory is forwarded to the running window as a new tab instead of
starting a second copy.

---

## Project structure

```
src/                      React + TypeScript frontend
  components/             UI: chat, terminal, dialogs, settings, analytics, ...
  store/                  zustand stores (instances, layout, chat, settings, ...)
  lib/                    bridges to Rust, session/workspace logic, panel bus
  engine/                 layout / mosaic engine
src-tauri/                Rust backend (Tauri)
  src/stream/             Claude Code stream-json process management
  src/codex/              Codex app-server, sessions, permissions, and terminal setup
  src/pty/                terminal (PTY) sessions
  src/panelbus/           in-app MCP server for panel-to-panel messaging
  src/lan/                encrypted same-subnet pairing and remote-panel transport
  src/sessions/           session files, history, usage parsing
  src/llm/                cloud API and local model chat providers
  src/db/                 local SQLite storage
tools/                    cgui launcher + release/promote scripts
```

---

## Data & privacy

Upgrading from Tessera uses your existing profile. The app keeps the original storage and
credential identifiers so your workspaces, website logins, paired PCs, and provider credentials
carry over on the same Windows account.
If you previously enabled panel messaging in Antigravity, open **Settings → Antigravity → MCP tools**
and select **Update** if the entry still points to the old executable.

- App data (local SQLite DB, generated MCP config, the bundled plugin) lives in `~/.tessera/`;
  Preview uses `~/.tessera-preview/`. Coding-agent conversations also use their CLI's own storage.
- Cloud connections send requests to the selected provider. Local chat uses the configured
  Ollama or LM Studio endpoint.
- API keys entered in **Settings → LLM Providers** are stored in the OS keychain via the system
  keyring — never in the repo or plaintext config.
- LAN device identities are stored in the OS keychain. Paired-computer names, addresses, and public
  keys are stored locally under `~/.tessera/`. A new computer is paired only after someone approves
  its connection request on screen; unanswered requests expire after two minutes.
- LAN sharing accepts only directly connected private IPv4 subnets. It has no discovery broadcast,
  cloud relay, UPnP, or automatic router configuration. Paired devices can see panel metadata, read
  recent transcripts and terminal screens, and deliver messages. With TesaWorks 0.4.3+ on both PCs,
  remote chats keep their chat composer and remote terminals accept direct typing (no extra composer).
  A paired computer's user can control running terminals, including commands and permission prompts;
  pair only trusted computers. Disconnect or forget a peer to revoke access. Agent-to-agent messages
  keep their provenance labels and cannot answer permission prompts. Older hosts remain read-only
  terminal viewers until updated. Viewer resizing/closing never resizes or closes the host terminal.
- Product analytics are **off unless an analytics key is supplied at runtime**; none is bundled here.

---

## Trademark

TesaWorks is an independent, unofficial desktop client and is not affiliated with or endorsed by
the providers it supports. Provider names and logos belong to their respective owners.

---

## License

Bundled third-party HTML games retain their own licenses and credits. Menja is
GPL-3.0, with its full source in `examples/html-apps/menja`; the other downloaded
games are MIT. See [HTML app credits](docs/html-panel-plugins.md#install-and-use)
and each package's license files.

[MIT](LICENSE) © Ahmet Deniz Yılmaz
