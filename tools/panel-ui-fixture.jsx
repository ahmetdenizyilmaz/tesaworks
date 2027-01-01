// Served only by the opt-in UI test; production builds use index.html.
import React from "react";
import { createRoot } from "react-dom/client";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { Terminal } from "@xterm/xterm";
import { CodexPanel } from "../src/components/codex/CodexPanel";
import { MosaicLayout } from "../src/components/layout/MosaicLayout";
import { DetachedWindows } from '../src/components/windows/DetachedWindows';
import { TabBar } from '../src/components/tabs/TabBar';
import { useGroupStore } from '../src/store/groupStore';
import { useWorkspaceWindowStore } from '../src/store/workspaceWindowStore';
import * as workspaceWindows from '../src/lib/workspaceWindows';
import { CodexSetup } from "../src/components/codex/CodexSetup";
import { GeneralSettings } from "../src/components/settings/GeneralSettings";
import { AgentPanelHeader } from "../src/components/terminal/AgentPanelHeader";
import { ChatInput } from "../src/components/chat/ChatInput";
import { MarkdownRenderer } from '../src/components/chat/MarkdownRenderer';
import { PathCwdContext } from '../src/lib/openPath';
import { useInstanceStore } from "../src/store/instanceStore";
import { useCodexStore } from "../src/store/codexStore";
import { useSettingsStore } from "../src/store/settingsStore";
import { useWizardStore } from "../src/store/wizardStore";
import { useLayoutStore } from "../src/store/layoutStore";
import "../src/styles/global.css";
import "../src/styles/chat.css";
import "../src/styles/codex.css";
import "../src/styles/mosaic.css";
import "@xterm/xterm/css/xterm.css";

const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5i8AAAAASUVORK5CYII=";
const model = {
  id: "test",
  model: "test-model",
  displayName: "Test model",
  defaultReasoningEffort: "medium",
  supportedReasoningEfforts: [
    { reasoningEffort: "medium" },
    { reasoningEffort: "high" },
  ],
  inputModalities: ["text", "image"],
};
window.calls = [];
window.dropTarget = { label: 'main', x: 100, y: 100 };
Object.assign(window, { layout: useLayoutStore, groups: useGroupStore, workspaces: useWorkspaceWindowStore, workspaceWindows });
mockWindows('main');
// Startup regressions pause configure to catch even a transient chat composer.
const startupMode = new URLSearchParams(location.search).get("startup");
const startupGate = startupMode ? new Promise(resolve => { window.releaseStartup = resolve; }) : Promise.resolve();
window.startupError = startupMode === "error";
window.pick = ["C:\\images\\example.png"];
mockIPC(
  async (command, args) => {
    window.calls.push({ command, args });
    if (command === 'resolve_path_smart' || command === 'open_path_smart') {
      const found = window.pathFixtures?.[`${args.cwd ?? ''}|${args.path}`] ?? null;
      if (window.pathLookupDelay) await new Promise(resolve => setTimeout(resolve, window.pathLookupDelay));
      return found;
    }
    if (command === 'workspace_drop_target') return window.dropTarget;
    if (command === 'workspace_window_destroy') workspaceWindows.detachedViews.get(args.label.slice(10))?.close();
    // Optional binding supplied only by an opt-in native PTY diagnostic.
    if (window.nativePtyRequest && args?.id === 'codex-ui' &&
        ['codex_terminal_spawn', 'pty_resize', 'pty_write'].includes(command))
      return window.nativePtyRequest(command, args);
    if (command === "pty_capabilities")
      return { windowsPty: { backend: "conpty", buildNumber: 26200 } };
    if (command === "plugin:dialog|open") return window.pick;
    if (command === "read_chat_image") {
      if (window.imageError) throw new Error("Cannot read image");
      return png;
    }
    if (command === "save_chat_image")
      return "C:\\scratch\\.tessera-images\\test.png";
    if (command === "codex_discover")
      return { models: [model], account: { account: { type: "chatgpt" } } };
    if (command === "codex_history")
      return {
        data: [
          {
            id: "recoverable-thread",
            name: "Saved conversation",
            cwd: "C:\\scratch",
            updatedAt: 1,
          },
        ],
        nextCursor: null,
      };
    if (command === "codex_configure") {
      await startupGate;
      if (window.startupError) throw new Error("Cannot prepare the empty Codex terminal: fixture failure");
      return {
        generation: "fixture",
        threadId: args.threadId || "thread-fixture",
        thread: {
          id: args.threadId || "thread-fixture",
          cwd: "C:\\scratch",
          turns: [],
        },
        events: [],
        settingsEvent: {
          id: args.id, generation: "fixture", sequence: 1,
          message: { method: "thread/settings/updated", params: {
            threadId: args.threadId || "thread-fixture",
            threadSettings: {
              cwd: args.config.cwd,
              approvalPolicy: args.config.approvalPolicy,
              approvalsReviewer: args.config.approvalsReviewer,
              sandboxPolicy: { type: {
                "danger-full-access": "dangerFullAccess", "workspace-write": "workspaceWrite", "read-only": "readOnly",
              }[args.config.sandbox] },
            },
          } },
        },
        requests: [],
        resumable: args.config.terminal,
        materialized: !!window.mosaicMode,
        busy: false,
        alive: true,
      };
    }
    if (command === "codex_send") return {};
    if (command === "list_slash_commands" || command === "list_project_files")
      return [];
    return null;
  },
  { shouldMockEvents: true },
);
const instance = (id, provider) => ({
  id,
  name: provider === "codex" ? "Codex test" : "Claude test",
  color: "#4a9eff",
  status: "running",
  config: {
    agentProvider: provider,
    panelView: provider === "codex" && startupMode ? "terminal" : "chat",
    cwd: "C:\\scratch",
    model: "test-model",
    systemPrompt: "",
    codex: { effort: "medium" },
  },
});
useInstanceStore.setState({
  instances: new Map([
    ["codex-ui", instance("codex-ui", "codex")],
    ["claude-ui", instance("claude-ui", "claude")],
  ]),
});
window.codexStore = useCodexStore;
window.instanceStore = useInstanceStore;
window.Terminal = Terminal;
// Observe the real public terminal in this isolated fixture. Production code
// exposes no test hooks and the real parser, renderer and input stay intact.
const openTerminal = Terminal.prototype.open;
window.terminals = new Map();
Terminal.prototype.open = function (container) {
  const result = openTerminal.call(this, container);
  window.nativeTerminal = this;
  window.terminals.set(container.closest('[data-panel-id]')?.getAttribute('data-panel-id') || 'codex-ui', this);
  return result;
};
window.writeTerminalOutput = (data) => emit("pty-data-codex-ui", data);
window.settingsStore = useSettingsStore;
window.showPermissionSettings = () => {
  const node = document.createElement("div");
  node.id = "permission-settings";
  document.body.append(node);
  createRoot(node).render(<GeneralSettings />);
};
window.showCodexSetup = (panelView) => {
  useWizardStore.getState().set({ cwd: "C:\\scratch", panelView });
  useLayoutStore.getState().addPanel("permissions-wizard", "widget");
  const node = document.createElement("div");
  node.id = `permission-setup-${panelView}`;
  document.body.append(node);
  createRoot(node).render(<CodexSetup wizardId="permissions-wizard" />);
};
const root = createRoot(document.getElementById("root"));
window.showPathMarkdown = panels => root.render(<>{panels.map(({ cwd, content }, i) =>
  <PathCwdContext.Provider key={i} value={cwd}><div data-testid={`path-chat-${i}`}><MarkdownRenderer content={content} /></div></PathCwdContext.Provider>
)}</>);
window.showEmptyMosaic = () => {
  root.render(<div style={{ width: '100vw', height: '100vh' }}><MosaicLayout /></div>);
};
window.showMosaic = (count = 2) => {
  window.mosaicMode = true;
  const ids = ['codex-ui', 'peer-ui', ...Array.from({ length: Math.max(0, count - 2) }, (_, i) => `peer-${i + 2}`)];
  for (const id of ids) {
    const base = instance(id, 'codex');
    useInstanceStore.setState(s => ({
      instances: new Map([...s.instances, [id, {
        ...base,
        name: id === 'codex-ui' ? 'Codex test' : `Peer test ${id}`,
        config: { ...base.config, panelView: 'terminal' },
        codexThreadId: `thread-${id}`,
        codexHasTurns: true,
      }]]),
    }));
    useCodexStore.getState().remove(id);
  }
  for (const id of ids) useLayoutStore.getState().addPanel(id, 'terminal');
  useLayoutStore.getState().setFocused('codex-ui');
  root.render(<><div style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column' }}><TabBar /><div style={{ flex: 1, minHeight: 0 }}><MosaicLayout /></div></div><DetachedWindows /></>);
};
root.render(
  <div style={{ display: "flex", height: "600px", gap: 10, padding: 10 }}>
    <div id="codex" style={{ width: "48%", height: "100%" }}>
      <CodexPanel instanceId="codex-ui" />
    </div>
    <div
      id="claude"
      className="terminal-panel"
      style={{ width: "48%", height: "100%", borderTop: "2px solid #4a9eff" }}
    >
      <AgentPanelHeader
        instanceId="claude-ui"
        status="Ready"
        statusColor="#51cf66"
        metadata="Claude · sonnet · auto"
        onClose={() => {}}
      />
      <div style={{ flex: 1 }} />
      <ChatInput
        instanceId="claude-ui"
        isReady
      />
    </div>
  </div>,
);
