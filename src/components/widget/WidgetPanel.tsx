import { X, FolderOpen, Bot, Server, BarChart3, GitBranch, Plus, ChartNoAxesColumnIncreasing, Activity, ClipboardList } from 'lucide-react';
import { useLayoutStore } from '../../store/layoutStore';
import { closePanel } from '../../lib/panelCleanup';
import { ProjectBrowser } from '../projects/ProjectBrowser';
import AgentList from '../agents/AgentList';
import { McpManager } from '../mcp/McpManager';
import { lazy, Suspense } from 'react';
const UsageDashboard = lazy(() => import('../analytics/UsageDashboard'));
const ActivityView = lazy(() => import('../activity/ActivityView'));
const WrappedPanel = lazy(() => import('../wrapped/WrappedPanel'));
const BoardView = lazy(() => import('../board/BoardView'));
import CheckpointTimeline from '../checkpoints/CheckpointTimeline';
import NewSessionWizard from '../wizard/NewSessionWizard';
import { PanelShortcutBadge } from '../layout/PanelShortcutBadge';
import { MovePanelButton } from '../groups/GroupPanelPicker';
import { PanelAppearanceButton } from '../appearance/BackgroundSettings';
import { PanelLockButton } from '../layout/PanelLockButton';
import { usePanelLayout } from '../windows/PanelWindowContext';

const WIDGET_INFO: Record<string, { icon: React.ReactNode; label: string }> = {
  projects: { icon: <FolderOpen size={14} />, label: 'Projects' },
  agents: { icon: <Bot size={14} />, label: 'Agents' },
  mcp: { icon: <Server size={14} />, label: 'MCP Servers' },
  analytics: { icon: <BarChart3 size={14} />, label: 'Analytics' },
  activity: { icon: <Activity size={14} />, label: 'Activity' },
  wrapped: { icon: <ChartNoAxesColumnIncreasing size={14} />, label: 'Agentic Coding Wrapped' },
  board: { icon: <ClipboardList size={14} />, label: 'Agent Board' },
  timeline: { icon: <GitBranch size={14} />, label: 'Timeline' },
  'new-session': { icon: <Plus size={14} />, label: 'New Session' },
};

interface WidgetPanelProps {
  instanceId: string;
}

export function WidgetPanel({ instanceId }: WidgetPanelProps) {
  const kind = useLayoutStore(s => s.widgetKinds[instanceId]);
  const useWindowLayout = usePanelLayout();
  const focusedId = useWindowLayout(s => s.focusedId);

  const info = WIDGET_INFO[kind] ?? { icon: null, label: 'Widget' };

  const renderContent = () => {
    switch (kind) {
      case 'projects':
        return <ProjectBrowser />;
      case 'agents':
        return <AgentList onSelectAgent={() => {}} onRunAgent={() => {}} />;
      case 'mcp':
        return <McpManager />;
      case 'analytics':
        return <Suspense fallback={null}><UsageDashboard /></Suspense>;
      case 'activity':
        return <Suspense fallback={null}><ActivityView /></Suspense>;
      case 'wrapped':
        return <Suspense fallback={null}><WrappedPanel instanceId={instanceId} /></Suspense>;
      case 'board':
        return <Suspense fallback={<p role="status">Loading board…</p>}><BoardView active={focusedId === instanceId} /></Suspense>;
      case 'new-session':
        return <NewSessionWizard instanceId={instanceId} />;
      case 'timeline': {
        // Show timeline for the focused non-widget panel, or first available
        const layoutState = useLayoutStore.getState();
        let targetId = focusedId;
        if (!targetId || targetId === instanceId || layoutState.panelTypes[targetId] === 'widget') {
          targetId = layoutState.tabOrder.find(id =>
            id !== instanceId && layoutState.panelTypes[id] !== 'widget'
          ) ?? null;
        }
        return targetId
          ? <CheckpointTimeline instanceId={targetId} />
          : <div style={{ padding: 16, color: 'var(--text-muted)', fontSize: 12, textAlign: 'center' }}>
              No instance selected for timeline
            </div>;
      }
      default:
        return <div style={{ padding: 16, color: 'var(--text-muted)' }}>Unknown widget</div>;
    }
  };

  return (
    <div className="widget-panel" style={{
      display: 'flex',
      flexDirection: 'column',
      height: '100%',
      background: 'var(--bg-primary)',
    }}>
      {/* Toolbar - uses terminal-toolbar class so MosaicLayout drag works */}
      <div
        className="terminal-toolbar"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '6px 12px',
          background: 'var(--bg-surface)',
          borderBottom: '1px solid var(--border)',
          flexShrink: 0,
          cursor: 'grab',
          minHeight: 32,
        }}
      >
        <span style={{ color: 'var(--accent)', display: 'flex', alignItems: 'center' }}>
          {info.icon}
        </span>
        <span style={{
          flex: 1,
          fontSize: 12,
          fontWeight: 600,
          color: 'var(--text-primary)',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}>
          {info.label}
          <PanelShortcutBadge panelId={instanceId} />
        </span>
        <MovePanelButton panelId={instanceId} />
        <PanelAppearanceButton panelId={instanceId} />
        <PanelLockButton panelId={instanceId} />
        <button
          onClick={(e) => {
            e.stopPropagation();
            void closePanel(instanceId);
          }}
          style={{
            background: 'none',
            border: 'none',
            color: 'var(--text-muted)',
            cursor: 'pointer',
            padding: '2px 4px',
            borderRadius: 4,
            display: 'flex',
            alignItems: 'center',
            transition: 'color 0.15s',
          }}
          onMouseEnter={(e) => (e.currentTarget.style.color = 'var(--error)')}
          onMouseLeave={(e) => (e.currentTarget.style.color = 'var(--text-muted)')}
          title="Close widget"
        >
          <X size={14} />
        </button>
      </div>

      {/* Scrollable content */}
      <div style={{
        flex: 1,
        overflow: 'auto',
      }}>
        {renderContent()}
      </div>
    </div>
  );
}
