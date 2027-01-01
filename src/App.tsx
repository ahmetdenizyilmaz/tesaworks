import { useState, useCallback, useEffect, lazy, Suspense } from 'react';
import { homeDir } from '@tauri-apps/api/path';
import { useSystemMonitor } from './hooks/useSystemMonitor';
import { useUsagePolling } from './hooks/useUsagePolling';
import { useAutoSave } from './hooks/useAutoSave';
import { useStorageStatus } from './store/storageStatus';
import { useWorkerActivity } from './hooks/useWorkerActivity';
import { usePanelHibernation } from './hooks/usePanelHibernation';
import { useFileDrop } from './hooks/useFileDrop';
import { MenuBar } from './components/menubar/MenuBar';
// Lazy: OfficeView drags in pixi.js (~500KB) — keep it out of the startup chunk
const OfficeView = lazy(() =>
  import('./components/office/OfficeView').then((m) => ({ default: m.OfficeView })),
);
import { TabBar } from './components/tabs/TabBar';
import { MosaicLayout } from './components/layout/MosaicLayout';
import { Sidebar } from './components/layout/Sidebar';
import { useBoardStatus } from './components/board/useBoard';
import { StatusBar } from './components/statusbar/StatusBar';
import { ProcessDrawer } from './components/processes/ProcessDrawer';
import { ErrorBoundary } from './components/ErrorBoundary';
import { SplashScreen } from './components/SplashScreen';
import { NewInstanceDialog } from './components/dialogs/NewInstanceDialog';
import { ResumeSessionDialog } from './components/dialogs/ResumeSessionDialog';
import { AttachSessionDialog } from './components/dialogs/AttachSessionDialog';
import { SaveLoadDialog } from './components/dialogs/SaveLoadDialog';
import { SettingsDialog } from './components/dialogs/SettingsDialog';
import { AboutDialog } from './components/menubar/AboutDialog';
import { UsageModal } from './components/dialogs/UsageModal';
import { NewLlmDialog } from './components/dialogs/NewLlmDialog';
import { SessionHistoryDialog } from './components/dialogs/SessionHistoryDialog';
import { ClaudeMdDialog } from './components/dialogs/ClaudeMdDialog';
import { LanPairRequestDialog } from './components/lan/LanPairRequestDialog';
import { ComputerControlDialog } from './components/computer/ComputerControlDialog';
import { watchPreviews } from './lib/preview';
import { WhatsNewDialog } from './components/menubar/WhatsNewDialog';
import { useInstanceStore } from './store/instanceStore';
import { useLayoutStore, canAddPanel, notifyPanelLimit } from './store/layoutStore';
import { Toasts } from './lib/toast';
import { useGroupStore } from './store/groupStore';
import { usePluginStore } from './store/pluginStore';
import { useSettingsStore } from './store/settingsStore';
import { registerBuiltins } from './lib/builtinPlugins';
import { DetachedWindows } from './components/windows/DetachedWindows';
import { openNewSessionWizard } from './lib/newSessionActions';
import { focusShortcutPanel, installPanelShortcuts } from './lib/panelShortcuts';
import { focusPanelInput } from './lib/goToPanel';
import { installRecentPanelTracking } from './lib/panelHistory';
import { installWorkspaceHistoryShortcuts } from './lib/workspaceHistoryShortcuts';
import type { LlmProvider } from './types/instance';

// Register built-in plugins at module load (before any render)
registerBuiltins();

export default function App() {
  useSystemMonitor();
  useUsagePolling();
  useAutoSave();
  const storageErrors = useStorageStatus();
  useWorkerActivity();
  usePanelHibernation();
  const boardStatus = useBoardStatus();

  const [showSplash, setShowSplash] = useState(() => !sessionStorage.getItem('splash-shown'));
  // Stable identity — an inline closure would reset SplashScreen's timers on every App render
  const hideSplash = useCallback(() => setShowSplash(false), []);
  const [viewMode, setViewMode] = useState<'panels' | 'office'>('panels');
  const openWidget = useCallback((kind: 'activity' | 'board' | 'wrapped') => {
    setViewMode('panels');
    const existing = Object.entries(useLayoutStore.getState().widgetKinds).find(([, value]) => value === kind)?.[0];
    if (existing && focusShortcutPanel(existing)) return;
    if (!canAddPanel()) { notifyPanelLimit(); return; }
    const id = useLayoutStore.getState().addWidgetPanel(kind);
    if (id) {
      const group = useGroupStore.getState().getCurrentGroupId();
      if (group) useGroupStore.getState().addToGroup(group, id);
      useLayoutStore.getState().setFocused(id);
    }
  }, []);
  const showPanels = useCallback(() => setViewMode('panels'), []);
  const [showNewInstance, setShowNewInstance] = useState(false);
  const [showResumeSession, setShowResumeSession] = useState(false);
  const [showSaveLoad, setShowSaveLoad] = useState<'save' | 'load' | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showAbout, setShowAbout] = useState(false);
  const [showUsage, setShowUsage] = useState(false);
  const [showNewLlm, setShowNewLlm] = useState<Exclude<LlmProvider, 'claude'> | null>(null);
  const [showSessionHistory, setShowSessionHistory] = useState(false);
  const [showClaudeMd, setShowClaudeMd] = useState(false);
  const focusedPanel = useLayoutStore((s) => s.focusedId);
  const claudeMdFolder = useInstanceStore((s) => focusedPanel ? s.instances.get(focusedPanel)?.config.cwd : undefined);
  // Attach-session dialog; droppedFolder is set when opened by a folder drop
  const [attachSession, setAttachSession] = useState<{ open: boolean; cwd: string | null }>(
    { open: false, cwd: null },
  );

  const handleFolderDropped = useCallback((path: string) => {
    setAttachSession({ open: true, cwd: path });
  }, []);
  useFileDrop(handleFolderDropped);

  const handleNewInstance = useCallback(async (panelView: 'chat' | 'terminal' = 'chat') => {
    // Refuse BEFORE addInstance — refusing only at addPanel leaves an
    // invisible instance behind in the store.
    if (!canAddPanel()) { notifyPanelLimit(); return; }
    const settings = useSettingsStore.getState().settings;
    // Real path, not '.' — encode_project_path('.') breaks session-file
    // resolution and usage polling on the Rust side
    // Prefer the folder of the last created instance: home is where every
    // ad-hoc CLI session lands, and quick-created panels defaulting there is
    // what kept tangling them with foreign conversations.
    const cwd = settings.lastCwd || (await homeDir().catch(() => ''));
    // Picking chat or terminal here counts as choosing a type, so the New
    // Instance dialog opens on it next time.
    useSettingsStore.getState().updateSettings({ lastPanelView: panelView });
    const id = useInstanceStore.getState().addInstance({
      cwd,
      panelView,
      model: settings.lastModel || settings.defaultModel,
      dangerouslySkipPermissions: settings.defaultSkipPermissions,
      permissionMode: settings.defaultPermissionMode,
      allowedTools: [],
      maxBudget: 0,
      systemPrompt: '',
      agentMode: settings.defaultAgentMode,
    });
    useLayoutStore.getState().addPanel(id);
    // Also register in group if we're inside one
    const currentGroupId = useGroupStore.getState().getCurrentGroupId();
    if (currentGroupId) {
      useGroupStore.getState().addToGroup(currentGroupId, id);
    }
  }, []);

  // Scan for external plugins on app init (built-ins registered at module load)
  useEffect(() => {
    usePluginStore.getState().scanPlugins();
  }, []);

  // Global keyboard shortcuts
  useEffect(() => installRecentPanelTracking(), []);
  useEffect(watchPreviews, []);
  useEffect(() => installWorkspaceHistoryShortcuts(window, () => showSplash || viewMode !== 'panels'), [showSplash, viewMode]);
  useEffect(() => installPanelShortcuts({
    isBlocked: () => showSplash || showNewInstance || showSettings || !!showSaveLoad || showClaudeMd ||
      showAbout || showResumeSession || showSessionHistory || !!showNewLlm || attachSession.open || showUsage,
    onFocus: () => setViewMode('panels'),
  }), [showSplash, showNewInstance, showSettings, showSaveLoad, showClaudeMd, showAbout,
    showResumeSession, showSessionHistory, showNewLlm, attachSession.open, showUsage]);

  useEffect(() => {
    const anyDialogOpen =
      showNewInstance || showSettings || !!showSaveLoad || showClaudeMd ||
      showAbout || showResumeSession || showSessionHistory || !!showNewLlm ||
      attachSession.open || showUsage;

    const handleKeyDown = (e: KeyboardEvent) => {
      // Escape closes any open dialog
      if (e.key === 'Escape') {
        if (showNewInstance) { setShowNewInstance(false); return; }
        if (showSettings) { setShowSettings(false); return; }
        if (showSaveLoad) { setShowSaveLoad(null); return; }
        if (showClaudeMd) { setShowClaudeMd(false); return; }
        if (showAbout) { setShowAbout(false); return; }
        if (showResumeSession) { setShowResumeSession(false); return; }
        if (showSessionHistory) { setShowSessionHistory(false); return; }
        if (showNewLlm) { setShowNewLlm(null); return; }
        if (attachSession.open) { setAttachSession({ open: false, cwd: null }); return; }
        if (showUsage) { setShowUsage(false); return; }
        // No dialog open: Escape leaves a maximized panel and brings the
        // mosaic back.
        if (useLayoutStore.getState().maximizedId) {
          useLayoutStore.getState().toggleMaximized(useLayoutStore.getState().maximizedId!);
        }
        return;
      }

      const ctrl = e.ctrlKey || e.metaKey;
      if (!ctrl) return;

      // Ctrl+Tab / Ctrl+Shift+Tab cycle panels. Handled before the switch
      // because preventDefault has to beat the webview's own focus traversal.
      if (e.key === 'Tab') {
        // Not while a modal is up — it would cycle panels behind the dialog and
        // yank focus out of the dialog's inputs.
        if (anyDialogOpen) return;
        e.preventDefault();
        useLayoutStore.getState().cycleFocus(e.shiftKey ? -1 : 1);
        // Clicking a panel moves DOM focus as a side effect; a keyboard switch
        // has to do it explicitly, or the next keystroke still lands in the
        // panel we just left. One frame later, so the layout has re-rendered.
        const target = useLayoutStore.getState().focusedId;
        if (target) {
          requestAnimationFrame(() => focusPanelInput(target));
        }
        return;
      }

      switch (e.key.toLowerCase()) {
        case 'n':
          e.preventDefault();
          if (e.shiftKey) {
            // Ctrl+Shift+N → quick create with default settings
            handleNewInstance();
          } else {
            // Ctrl+N → open the new-session wizard panel
            openNewSessionWizard();
          }
          break;
        case 's':
          e.preventDefault();
          setShowSaveLoad('save');
          break;
        case 'o':
          e.preventDefault();
          setShowSaveLoad('load');
          break;
        case ',':
          e.preventDefault();
          setShowSettings(true);
          break;
        case 'g':
          e.preventDefault();
          setViewMode(v => v === 'panels' ? 'office' : 'panels');
          break;
        case 'm':
          e.preventDefault();
          setShowClaudeMd(true);
          break;
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [handleNewInstance, showNewInstance, showSettings, showSaveLoad, showClaudeMd, showAbout, showResumeSession, showSessionHistory, showNewLlm, attachSession.open, showUsage]);

  return (
    <ErrorBoundary>
      {showSplash && <SplashScreen onComplete={hideSplash} />}
      <div className="app" style={{ display: 'flex', flexDirection: 'column', width: '100vw', height: '100vh', overflow: 'hidden' }}>
        {Object.values(storageErrors).some(Boolean) && (
          <div role="alert" style={{ padding: '6px 12px', color: '#fff1d6', background: '#602b1b', flexShrink: 0 }}>
            {Object.values(storageErrors).filter(Boolean).join(' ')}{' '}
            {storageErrors.workspace && <button onClick={() => setShowSaveLoad('save')}>Save workspace as…</button>}
          </div>
        )}
        <MenuBar
          boardEnabled={boardStatus?.enabled}
          onNewInstance={openNewSessionWizard}
          onQuickInstance={handleNewInstance}
          onNewLlmChat={() => setShowNewLlm('openai')}
          onNewComputer={() => {
            if (!canAddPanel()) { notifyPanelLimit(); return; }
            const id = useInstanceStore.getState().addInstance({
              cwd: '.',
              model: '',
              dangerouslySkipPermissions: false,
              permissionMode: 'default',
              allowedTools: [],
              maxBudget: 0,
              systemPrompt: '',
              agentMode: false,
            }, 'Computer');
            useLayoutStore.getState().addPanel(id, 'computer');
          }}
          onResumeSession={() => setShowResumeSession(true)}
          onAttachSession={() => setAttachSession({ open: true, cwd: null })}
          onSessionHistory={() => setShowSessionHistory(true)}
          onSaveWorkspace={() => setShowSaveLoad('save')}
          onLoadWorkspace={() => setShowSaveLoad('load')}
          onSettings={() => setShowSettings(true)}
          onAbout={() => setShowAbout(true)}
          onOfficeView={() => setViewMode(v => v === 'panels' ? 'office' : 'panels')}
          onViewWidget={openWidget}
          onClaudeMd={() => setShowClaudeMd(true)}
        />

        <div style={{ display: 'grid', flex: 1, minHeight: 0, minWidth: 0, gridTemplateColumns: 'minmax(0, 1fr)', gridTemplateRows: 'minmax(0, 1fr)' }}>
        {/* Preserve terminal dimensions and live streams while the office covers the panels. */}
        <div style={{ gridArea: '1 / 1', display: 'flex', flexDirection: 'column', minHeight: 0, opacity: viewMode === 'panels' ? 1 : 0, pointerEvents: viewMode === 'panels' ? undefined : 'none' }} aria-hidden={viewMode !== 'panels'} inert={viewMode !== 'panels'}>
            <TabBar />
            <div style={{ flex: 1, display: 'flex', overflow: 'hidden' }}>
              <Sidebar boardStatus={boardStatus} onOpenWrapped={() => openWidget('wrapped')} />
              <div style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
                <MosaicLayout />
              </div>
            </div>
        </div>
        {viewMode === 'office' && (
          <div style={{ gridArea: '1 / 1', display: 'flex', minHeight: 0, minWidth: 0, zIndex: 1 }}>
          <Suspense fallback={null}>
            <OfficeView onBack={showPanels} />
          </Suspense>
          </div>
        )}
        </div>

        <ProcessDrawer onShowPanels={showPanels} />
        <StatusBar
          onNewInstance={openNewSessionWizard}
          onUsageClick={() => setShowUsage(true)}
          onAbout={() => setShowAbout(true)}
        />
        <DetachedWindows />

        {/* Mount conditionally so useState initializers run fresh on every open
            (stale name/cwd otherwise persist for the app's lifetime) */}
        {showNewInstance && (
          <NewInstanceDialog
            isOpen={true}
            onClose={() => setShowNewInstance(false)}
          />
        )}
        {showResumeSession && (
          <ResumeSessionDialog
            isOpen={true}
            onClose={() => setShowResumeSession(false)}
          />
        )}
        {attachSession.open && (
          <AttachSessionDialog
            isOpen={true}
            initialCwd={attachSession.cwd}
            onClose={() => setAttachSession({ open: false, cwd: null })}
          />
        )}
        {showSaveLoad && (
          <SaveLoadDialog
            isOpen={true}
            onClose={() => setShowSaveLoad(null)}
            mode={showSaveLoad}
          />
        )}
        <SettingsDialog
          isOpen={showSettings}
          onClose={() => setShowSettings(false)}
        />
        <AboutDialog
          isOpen={showAbout}
          onClose={() => setShowAbout(false)}
        />
        <UsageModal
          isOpen={showUsage}
          onClose={() => setShowUsage(false)}
        />
        <NewLlmDialog
          isOpen={showNewLlm !== null}
          initialProvider={showNewLlm ?? undefined}
          onClose={() => setShowNewLlm(null)}
        />
        <SessionHistoryDialog
          isOpen={showSessionHistory}
          onClose={() => setShowSessionHistory(false)}
        />
        <ClaudeMdDialog
          isOpen={showClaudeMd}
          onClose={() => setShowClaudeMd(false)}
          cwd={claudeMdFolder}
        />
        <LanPairRequestDialog />
        <ComputerControlDialog />
        {!showSplash && <WhatsNewDialog />}
        <Toasts />
      </div>
    </ErrorBoundary>
  );
}
