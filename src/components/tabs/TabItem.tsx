import { useState } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { useDroppable } from '@dnd-kit/core';
import { CSS } from '@dnd-kit/utilities';
import { FolderOpen, Folder, Bot, Server, BarChart3, GitBranch, Plus, Monitor, ChartNoAxesColumnIncreasing, Activity, X, ClipboardList } from 'lucide-react';
import { PluginIcon } from '../icons/PluginIcon';
import { useInstanceStore } from '../../store/instanceStore';
import { useLayoutStore } from '../../store/layoutStore';
import { useGroupStore } from '../../store/groupStore';
import { usePluginStore } from '../../store/pluginStore';
import { closePanel } from '../../lib/panelCleanup';
import claudeIcon from '../../assets/claude-icon.ico';
import opencodeIcon from '../../assets/opencode-icon.svg';
import antigravityIcon from '../../assets/antigravity-icon.svg';
import openaiIcon from '../../assets/openai-icon.png';
import geminiIcon from '../../assets/gemini-icon.png';
import ollamaIcon from '../../assets/ollama-icon.svg';
import lmstudioIcon from '../../assets/lmstudio-icon.png';
import { remotePanelByCompositeId, useLanStore } from '../../store/lanStore';
import { PanelShortcutBadge } from '../layout/PanelShortcutBadge';

const PROVIDER_ICONS: Record<string, string> = {
  opencode: opencodeIcon,
  antigravity: antigravityIcon,
  claude: claudeIcon,
  anthropic: claudeIcon,
  openai: openaiIcon,
  gemini: geminiIcon,
  ollama: ollamaIcon,
  lmstudio: lmstudioIcon,
};

const WIDGET_TAB_INFO: Record<string, { icon: React.ReactNode; label: string }> = {
  projects: { icon: <FolderOpen size={13} />, label: 'Projects' },
  agents: { icon: <Bot size={13} />, label: 'Agents' },
  mcp: { icon: <Server size={13} />, label: 'MCP' },
  analytics: { icon: <BarChart3 size={13} />, label: 'Analytics' },
  activity: { icon: <Activity size={13} />, label: 'Activity' },
  wrapped: { icon: <ChartNoAxesColumnIncreasing size={13} />, label: 'Agentic Coding Wrapped' },
  board: { icon: <ClipboardList size={13} />, label: 'Agent Board' },
  timeline: { icon: <GitBranch size={13} />, label: 'Timeline' },
  'new-session': { icon: <Plus size={13} />, label: 'New Session' },
};

interface TabItemProps {
  id: string;
  onContextMenu: (e: React.MouseEvent, id: string) => void;
  isDragActive?: boolean;
  dragSourceId?: string | null;
}

export function TabItem({ id, onContextMenu, isDragActive, dragSourceId }: TabItemProps) {
  const instance = useInstanceStore((s) => s.instances.get(id));
  const activeTabId = useLayoutStore((s) => s.activeTabId);
  const panelType = useLayoutStore((s) => s.panelTypes[id]);
  const widgetKind = useLayoutStore((s) => s.widgetKinds[id]);
  const setActiveTab = useLayoutStore((s) => s.setActiveTab);
  const setFocused = useLayoutStore((s) => s.setFocused);
  const group = useGroupStore((s) => s.groups.get(id));
  const enterGroup = useGroupStore((s) => s.enterGroup);
  const pluginInstance = usePluginStore((s) => s.instances.get(id));
  useLanStore((s) => s.status);
  const remote = panelType === 'remote' ? remotePanelByCompositeId(id) : null;

  const [isRenaming, setIsRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState('');

  const {
    attributes,
    listeners,
    setNodeRef: setSortableRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled: isRenaming || panelType === 'remote' });

  // Group tabs are also droppable targets for cross-group moves
  const isGroup = panelType === 'group';
  const isValidDropTarget = isGroup && isDragActive && dragSourceId !== id;
  const { setNodeRef: setDroppableRef, isOver: isDropOver } = useDroppable({
    id,
    disabled: !isValidDropTarget,
  });

  // Combine sortable and droppable refs
  const setNodeRef = (node: HTMLElement | null) => {
    setSortableRef(node);
    if (isGroup) setDroppableRef(node);
  };

  const isWidget = panelType === 'widget';
  const isPlugin = panelType === 'plugin';
  const isRemote = panelType === 'remote';
  const isRemoteGroup = isGroup && !!group?.remotePeerId;

  if (!isWidget && !isGroup && !isPlugin && !isRemote && !instance) return null;
  if (isRemote && !remote) return null;

  const isActive = activeTabId === id;

  const handleClick = () => {
    if (isGroup && useLayoutStore.getState().focusedId === id) {
      enterGroup(id);
      return;
    }
    setActiveTab(id);
    setFocused(id);
  };

  const handleDoubleClick = () => {
    if (isGroup) return;
    // Widgets have fixed labels; instances and plugins rename inline
    if (isWidget || isRemote) return;
    setRenameValue(tabName);
    setIsRenaming(true);
  };

  const commitRename = () => {
    const v = renameValue.trim();
    setIsRenaming(false);
    if (!v || v === tabName) return;
    if (isPlugin) {
      usePluginStore.getState().setInstanceTitle(id, v);
    } else {
      useInstanceStore.getState().setName(id, v);
    }
  };

  const handleClose = async (e: React.MouseEvent) => {
    e.stopPropagation();
    await closePanel(id);
  };

  const widgetInfo = isWidget ? WIDGET_TAB_INFO[widgetKind] : null;

  // Determine display name and icon
  const tabName = isGroup
    ? (group?.name ?? 'Group')
    : isWidget
    ? (widgetInfo?.label ?? 'Widget')
    : isPlugin
    ? (pluginInstance?.title ?? 'Plugin')
    : isRemote
    ? remote!.panel.name
    : instance!.name;

  // Visual class for drop-target highlight
  const dropTargetClass = isDropOver && isValidDropTarget ? ' tab-item-drop-target' : '';

  return (
    <div
      ref={setNodeRef}
      data-tab-id={id}
      className={`tab-item ${isActive ? 'tab-item-active' : ''}${dropTargetClass}`}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.5 : 1,
      }}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      onContextMenu={isRemote ? undefined : (e) => onContextMenu(e, id)}
      {...attributes}
      // Disabling drag must not disable the tab's focus/close controls.
      aria-disabled={undefined}
      {...listeners}
      onPointerDown={e => {
        if (e.button === 0 && listeners?.onPointerDown) e.currentTarget.setPointerCapture(e.pointerId);
        listeners?.onPointerDown?.(e);
      }}
    >
      {isGroup ? (
        <span className="tab-provider-icon" style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          color: group?.color ?? 'var(--accent)', width: 16, height: 16,
        }}>
          <Folder size={13} />
        </span>
      ) : isWidget ? (
        <span className="tab-provider-icon" style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          color: 'var(--accent)', width: 16, height: 16,
        }}>
          {widgetInfo?.icon}
        </span>
      ) : isPlugin ? (
        <span className="tab-provider-icon" style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          color: 'var(--accent)', width: 16, height: 16,
        }}>
          <PluginIcon icon={pluginInstance?.icon} size={15} />
        </span>
      ) : isRemote ? (
        <span className="tab-provider-icon" style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          color: remote!.peer.connected ? '#51cf66' : 'var(--text-muted)', width: 16, height: 16,
        }} title={remote!.peer.name}>
          <Monitor size={13} />
        </span>
      ) : (
        <img
          className="tab-provider-icon"
          src={PROVIDER_ICONS[instance!.config.llmConfig?.provider ?? (instance!.config.agentProvider === 'codex' ? 'openai' : instance!.config.agentProvider ?? 'claude')] ?? claudeIcon}
          alt=""
        />
      )}
      {isRenaming ? (
        <input
          className="tab-rename-input"
          value={renameValue}
          autoFocus
          onChange={(e) => setRenameValue(e.target.value)}
          onBlur={commitRename}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') commitRename();
            if (e.key === 'Escape') setIsRenaming(false);
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        />
      ) : (
        <span className="tab-name">{tabName}</span>
      )}
      <PanelShortcutBadge panelId={id} />
      {isPlugin && pluginInstance?.badge != null && pluginInstance.badge > 0 && (
        <span style={{
          background: 'var(--accent)',
          color: '#fff',
          fontSize: 9,
          fontWeight: 700,
          borderRadius: 8,
          padding: '0 4px',
          minWidth: 14,
          height: 14,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          lineHeight: 1,
          flexShrink: 0,
        }}>
          {pluginInstance.badge > 99 ? '99+' : pluginInstance.badge}
        </span>
      )}
      <button
        type="button"
        className="tab-close-btn"
        onClick={handleClose}
        onPointerDown={(e) => e.stopPropagation()}
        aria-label={isRemoteGroup ? 'Close remote group locally' : isGroup ? 'Close group and all panels' : isRemote ? 'Close remote panel locally' : 'Close'}
        title={isRemoteGroup ? 'Close group locally (all host panels keep running)' : isGroup ? 'Close group and all panels inside' : isRemote ? 'Close locally (keeps running on host)' : 'Close'}
      >
        <X size={14} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </div>
  );
}
