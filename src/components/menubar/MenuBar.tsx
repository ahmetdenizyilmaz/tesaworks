import React, { useState, useRef, useEffect, useCallback } from 'react';
import { ChartNoAxesColumnIncreasing } from 'lucide-react';
import { useWorkspaceHistoryStore } from '../../store/workspaceHistoryStore';
import { usePluginStore } from '../../store/pluginStore';
import { createPluginPanel } from '../../lib/newSessionActions';
import { AddonManager } from '../plugins/AddonManager';
import { PluginIcon } from '../icons/PluginIcon';
import { webAppIcon } from '../../lib/webApps';
import './wrapped-menu.css';
import { AppIcon } from '../icons/AppIcon';

interface MenuBarProps {
  boardEnabled?: boolean;
  onNewInstance: () => void;
  onQuickInstance: () => void;
  onNewLlmChat: () => void;
  onNewComputer: () => void;
  onResumeSession: () => void;
  onAttachSession?: () => void;
  onSessionHistory: () => void;
  onSaveWorkspace: () => void;
  onLoadWorkspace: () => void;
  onSettings: () => void;
  onAbout: () => void;
  onOfficeView?: () => void;
  onViewWidget?: (kind:'activity'|'board'|'wrapped') => void;
  onClaudeMd?: () => void;
}

interface MenuItem {
  id?: string;
  label: string;
  icon?: string;
  description?: string;
  shortcut?: string;
  action: () => void;
  separator?: false;
  disabled?: boolean;
}

interface MenuSeparator {
  separator: true;
}

type MenuEntry = MenuItem | MenuSeparator;

export const MenuBar: React.FC<MenuBarProps> = ({
  boardEnabled = true,
  onNewInstance,
  onQuickInstance,
  onNewLlmChat,
  onNewComputer,
  onResumeSession,
  onAttachSession,
  onSessionHistory,
  onSaveWorkspace,
  onLoadWorkspace,
  onSettings,
  onAbout,
  onOfficeView,
  onViewWidget,
  onClaudeMd,
}) => {
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [managingAddons, setManagingAddons] = useState(false);
  const [importingPlugin, setImportingPlugin] = useState(false);
  const pluginRegistry = usePluginStore(s => s.registry);
  const removedPlugins = usePluginStore(s => s.removedPlugins);
  const barRef = useRef<HTMLDivElement>(null);
  const history = useWorkspaceHistoryStore();

  const close = useCallback(() => setOpenMenu(null), []);

  const fileItems: MenuEntry[] = [
    { label: 'New Instance...', shortcut: 'Ctrl+N', action: onNewInstance },
    { label: 'Quick Instance', shortcut: 'Ctrl+Shift+N', action: onQuickInstance },
    { label: 'New LLM Chat', action: onNewLlmChat },
    { label: 'New Computer Panel', action: onNewComputer },
    { separator: true },
    { label: 'Resume Session', action: onResumeSession },
    { label: 'Attach External Session...', action: () => onAttachSession?.() },
    { label: 'Session History', action: onSessionHistory },
    { separator: true },
    { label: 'Save Workspace', shortcut: 'Ctrl+S', action: onSaveWorkspace },
    { label: 'Load Workspace', shortcut: 'Ctrl+O', action: onLoadWorkspace },
    { separator: true },
    { label: 'Import HTML app…', action: () => { setImportingPlugin(true); setManagingAddons(true); } },
    { separator: true },
    { label: 'Settings', shortcut: 'Ctrl+,', action: onSettings },
  ];

  const viewItems: MenuEntry[] = [
    { label: 'Activity & Token Flow', action: () => onViewWidget?.('activity') },
    ...(boardEnabled ? [{ label: 'Agent Board', action: () => onViewWidget?.('board') }] : []),
    { label: 'Office View', shortcut: 'Ctrl+G', action: () => onOfficeView?.() },
    { separator: true },
    { label: 'CLAUDE.md Editor', shortcut: 'Ctrl+M', action: () => onClaudeMd?.() },
  ];

  const editItems: MenuEntry[] = [
    { label: history.past.length ? `Undo: ${history.past.at(-1)!.label}` : 'Undo close / resize', shortcut: 'Ctrl+Z',
      action: () => void history.undo(), disabled: history.busy || !history.past.length },
    { label: history.future.length ? `Redo: ${history.future.at(-1)!.label}` : 'Redo close / resize', shortcut: 'Ctrl+Y',
      action: () => void history.redo(), disabled: history.busy || !history.future.length },
  ];

  const pluginItems: MenuEntry[] = [
    ...[...pluginRegistry.values()]
      .filter(plugin => !removedPlugins.has(plugin.name)).slice(0, 5)
      .map(plugin => ({
        id: `plugin:${plugin.name}`,
        label: plugin.defaultTitle,
        icon: webAppIcon(plugin),
        description: plugin.homeUrl || plugin.description,
        action: () => createPluginPanel(plugin.name),
      })),
    { separator: true },
    { label: 'Import HTML app…', icon: 'FileText', action: () => { setImportingPlugin(true); setManagingAddons(true); } },
    { label: 'App library…', action: () => { setImportingPlugin(false); setManagingAddons(true); } },
  ];

  const helpItems: MenuEntry[] = [
    { label: 'Keyboard Shortcuts', action: onAbout },
    { label: 'About TesaWorks', action: onAbout },
  ];

  const menus: { label: string; key: string; items: MenuEntry[] }[] = [
    { label: 'File', key: 'file', items: fileItems },
    { label: 'Edit', key: 'edit', items: editItems },
    { label: 'View', key: 'view', items: viewItems },
    { label: 'Apps', key: 'plugins', items: pluginItems },
    { label: 'Help', key: 'help', items: helpItems },
  ];

  // Close when clicking outside, pressing Escape, or using a keyboard shortcut
  // (e.g. Ctrl+N opens a dialog — the menu should close so it doesn't linger behind it)
  useEffect(() => {
    if (!openMenu) return;
    const handleClick = (e: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) close();
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
      // Close on any Ctrl/Meta shortcut so menu doesn't stay behind a dialog
      if (e.ctrlKey || e.metaKey) close();
    };
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
    };
  }, [openMenu, close]);

  // Global keyboard shortcuts are handled in App.tsx

  const handleItemClick = (action: () => void) => {
    close();
    action();
  };

  return (
    <div className="menu-bar" ref={barRef}>
      <span className="menu-bar-logo"><AppIcon size={19} />TesaWorks</span>

      <div className="menu-bar-menus">
        {menus.map((menu) => (
          <div key={menu.key} className="menu-bar-menu">
            <button
              className={`menu-bar-btn ${openMenu === menu.key ? 'menu-bar-btn--open' : ''}`}
              aria-expanded={openMenu === menu.key}
              onClick={() => setOpenMenu(openMenu === menu.key ? null : menu.key)}
              onMouseEnter={() => {
                if (openMenu) setOpenMenu(menu.key);
              }}
            >
              {menu.label}
            </button>

            {openMenu === menu.key && (
              <div className={`menu-dropdown${menu.key === 'plugins' ? ' menu-dropdown--plugins' : ''}`}>
                {menu.items.map((entry, i) =>
                  'separator' in entry && entry.separator ? (
                    <div key={`sep-${i}`} className="menu-dropdown-sep" />
                  ) : (
                    <button
                      key={(entry as MenuItem).id ?? (entry as MenuItem).label}
                      className="menu-dropdown-item"
                      data-plugin-id={(entry as MenuItem).id?.startsWith('plugin:') ? (entry as MenuItem).id!.slice(7) : undefined}
                      title={(entry as MenuItem).description}
                      disabled={(entry as MenuItem).disabled}
                      onClick={() => !(entry as MenuItem).disabled && handleItemClick((entry as MenuItem).action)}
                      style={(entry as MenuItem).disabled ? { opacity: 0.4, cursor: 'default' } : undefined}
                    >
                      <span className="menu-dropdown-label">
                        {(entry as MenuItem).icon !== undefined && <PluginIcon icon={(entry as MenuItem).icon} size={16}/>}
                        <span>{(entry as MenuItem).label}</span>
                      </span>
                      {(entry as MenuItem).shortcut && (
                        <span className="menu-dropdown-shortcut">
                          {(entry as MenuItem).shortcut}
                        </span>
                      )}
                    </button>
                  ),
                )}
              </div>
            )}
          </div>
        ))}
        <button className="menu-bar-btn wrapped-menu-action" aria-label="Agentic Coding Wrapped" title="Agentic Coding Wrapped" onClick={() => { close(); onViewWidget?.('wrapped'); }}>
          <ChartNoAxesColumnIncreasing size={14} strokeWidth={2.7} aria-hidden="true" />
          <span className="wrapped-menu-name"><span>Agentic Coding </span>Wrapped</span>
        </button>
      </div>
      {managingAddons && <AddonManager initialImport={importingPlugin} onClose={() => setManagingAddons(false)}/>}
    </div>
  );
};
