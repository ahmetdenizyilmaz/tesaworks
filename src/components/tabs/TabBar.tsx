import { useState, useCallback, useRef, useEffect } from 'react';
import { Plus, ChevronDown } from 'lucide-react';
import {
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  DragOverlay,
  type DragEndEvent,
  type DragStartEvent,
  type DragMoveEvent,
} from '@dnd-kit/core';
import { SortableContext } from '@dnd-kit/sortable';
import { useLayoutStore } from '../../store/layoutStore';
import { useGroupStore } from '../../store/groupStore';
import { TabItem } from './TabItem';
import { TabContextMenu } from './TabContextMenu';
import { TabDropMarker } from './TabDropMarker';
import { ColorPickerPopover } from '../dialogs/ColorPickerPopover';
import { tabCollision, tabDropIndex, tabDropOf, type TabDrop } from '../../lib/tabDrop';
import { SwitchSessionDialog } from '../dialogs/SwitchSessionDialog';
import { startFreshSession } from '../../lib/sessionActions';
import { GroupBreadcrumb } from '../groups/GroupBreadcrumb';
import { openNewSessionWizard } from '../../lib/newSessionActions';
import { useInstanceStore } from '../../store/instanceStore';
import { usePluginStore } from '../../store/pluginStore';
import { closePanel } from '../../lib/panelCleanup';
import { beginWindowPanelDrag, endWindowPanelDrag, finishWindowTabDrag } from '../../lib/workspaceWindows';

const EMPTY_TAB_ORDER: string[] = [];

export function TabBar() {
  const tabOrder = useLayoutStore((s) => s.tabOrder ?? EMPTY_TAB_ORDER);

  const [activeDragId, setActiveDragId] = useState<string | null>(null);
  const [drop, setDrop] = useState<TabDrop | null>(null);
  const activeTabId = useLayoutStore((s) => s.activeTabId);
  const tabsRef = useRef<HTMLDivElement>(null);
  const [isOverflowing, setIsOverflowing] = useState(false);
  const [showTabList, setShowTabList] = useState(false);

  // Show the ⌄ all-tabs menu whenever tabs don't fit the strip
  useEffect(() => {
    const el = tabsRef.current;
    if (!el) return;
    const check = () => setIsOverflowing(el.scrollWidth > el.clientWidth + 2);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [tabOrder.length]);

  const getTabLabel = useCallback((id: string): string => {
    const pt = useLayoutStore.getState().panelTypes[id];
    if (pt === 'group') return useGroupStore.getState().groups.get(id)?.name ?? 'Group';
    if (pt === 'widget') {
      const kind = useLayoutStore.getState().widgetKinds[id];
      return kind ? kind.charAt(0).toUpperCase() + kind.slice(1) : 'Widget';
    }
    if (pt === 'plugin') return usePluginStore.getState().instances.get(id)?.title ?? 'Plugin';
    return useInstanceStore.getState().getInstance(id)?.name ?? id;
  }, []);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    tabId: string;
  } | null>(null);
  // Panel whose session is being switched via the context menu
  const [switchSessionFor, setSwitchSessionFor] = useState<string | null>(null);
  const [colorFor, setColorFor] = useState<{ id: string; tab: HTMLElement | null } | null>(null);

  // Timer for "navigate up" hover zone
  const navigateUpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 5 },
    }),
  );

  const clearDrag = useCallback(() => {
    setActiveDragId(null);
    setDrop(null);
    if (navigateUpTimerRef.current) clearTimeout(navigateUpTimerRef.current);
    navigateUpTimerRef.current = null;
  }, []);

  const handleDragStart = useCallback((event: DragStartEvent) => {
    const dragId = String(event.active.id);
    beginWindowPanelDrag(dragId, 'main', event.activatorEvent);
    setActiveDragId(dragId);
  }, []);

  const handleDragMove = useCallback((event: DragMoveEvent) => {
    setDrop(tabDropOf(event.collisions, String(event.active.id)));
    // Resting on the top edge of the breadcrumb goes up one level.
    if (event.collisions?.[0]?.id === 'breadcrumb-navigate-up') {
      navigateUpTimerRef.current ??= setTimeout(() => {
        if (useGroupStore.getState().groupStack.length > 0) useGroupStore.getState().exitGroup();
      }, 500);
    } else if (navigateUpTimerRef.current) {
      clearTimeout(navigateUpTimerRef.current);
      navigateUpTimerRef.current = null;
    }
  }, []);

  const handleDragEnd = useCallback(async (event: DragEndEvent) => {
    clearDrag();
    const activeId = String(event.active.id);
    const overId = event.collisions?.[0] ? String(event.collisions[0].id) : null;
    const target = tabDropOf(event.collisions, activeId);
    const movedWindow = await finishWindowTabDrag(activeId);
    endWindowPanelDrag();
    if (movedWindow) return;

    if (overId?.startsWith('breadcrumb-') && overId !== 'breadcrumb-navigate-up') {
      // Move the panel out of the current level into the target level's
      // saved layout (root = bottom of the layout stack) — adding it back
      // to the live tabOrder here would re-add it to the current group
      useGroupStore.getState().movePanelToLevel(activeId, overId === 'breadcrumb-root' ? null : overId.replace('breadcrumb-', ''));
      return;
    }
    if (!target) return;
    if (target.place === 'into') {
      useGroupStore.getState().movePanelToLevel(activeId, target.id);
      return;
    }
    const { tabOrder: order, moveTab } = useLayoutStore.getState();
    const from = order.indexOf(activeId), to = tabDropIndex(order, activeId, target.id, target.place);
    if (from >= 0 && to >= 0 && from !== to) moveTab(from, to);
  }, [clearDrag]);

  const handleDragCancel = useCallback(() => {
    endWindowPanelDrag();
    clearDrag();
  }, [clearDrag]);

  const handleContextMenu = useCallback((e: React.MouseEvent, tabId: string) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY, tabId });
  }, []);

  const handleRename = useCallback(() => {
    if (!contextMenu) return;
    const panelType = useLayoutStore.getState().panelTypes[contextMenu.tabId];
    if (panelType === 'group') {
      const group = useGroupStore.getState().groups.get(contextMenu.tabId);
      if (!group) return;
      const newName = prompt('Rename group:', group.name);
      if (newName && newName.trim()) {
        useGroupStore.getState().renameGroup(contextMenu.tabId, newName.trim());
      }
      return;
    }
    if (panelType === 'plugin') {
      const pi = usePluginStore.getState().instances.get(contextMenu.tabId);
      if (!pi) return;
      const newName = prompt('Rename plugin:', pi.title);
      if (newName && newName.trim()) {
        usePluginStore.getState().setInstanceTitle(contextMenu.tabId, newName.trim());
      }
      return;
    }
    const instance = useInstanceStore.getState().getInstance(contextMenu.tabId);
    if (!instance) return;
    const newName = prompt('Rename instance:', instance.name);
    if (newName && newName.trim()) {
      useInstanceStore.getState().setName(contextMenu.tabId, newName.trim());
    }
  }, [contextMenu]);

  const handleChangeColor = useCallback(() => {
    if (!contextMenu) return;
    setColorFor({ id: contextMenu.tabId, tab: tabsRef.current?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(contextMenu.tabId)}"]`) ?? null });
  }, [contextMenu]);

  const handleCloseTab = useCallback(async () => {
    if (!contextMenu) return;
    await closePanel(contextMenu.tabId);
  }, [contextMenu]);

  const handleSwitchSession = useCallback(() => {
    if (!contextMenu) return;
    setSwitchSessionFor(contextMenu.tabId);
  }, [contextMenu]);

  const handleStartFresh = useCallback(() => {
    if (!contextMenu) return;
    void startFreshSession(contextMenu.tabId);
  }, [contextMenu]);

  return (
    <div className="tab-bar">
      <DndContext
        sensors={sensors}
        collisionDetection={tabCollision}
        onDragStart={handleDragStart}
        onDragMove={handleDragMove}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
      >
        {/* Breadcrumb (only visible when inside a group) - must be inside DndContext for droppables */}
        <GroupBreadcrumb />

        <SortableContext
          items={tabOrder}
          strategy={() => null}
        >
          <div className="tab-bar-tabs" ref={tabsRef} data-window-tabstrip="main">
            {tabOrder.map((id) => (
              <TabItem
                key={id}
                id={id}
                onContextMenu={handleContextMenu}
                isDropTarget={drop?.place === 'into' && drop.id === id}
              />
            ))}
          </div>
        </SortableContext>
        <TabDropMarker drop={drop} />
        <DragOverlay dropAnimation={null}>
          {activeDragId ? (
            <div className="tab-item tab-item-active" style={{ opacity: 0.8, cursor: 'default' }}>
              <span className="tab-name" style={{ fontSize: 12 }}>
                {getTabLabel(activeDragId)}
              </span>
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>

      {isOverflowing && (
        <div style={{ position: 'relative' }}>
          <button
            type="button"
            className="tab-bar-add"
            onClick={() => setShowTabList((v) => !v)}
            title="All tabs"
          >
            <ChevronDown size={16} aria-hidden="true" />
          </button>
          {showTabList && (
            <div className="tab-overflow-menu" onMouseLeave={() => setShowTabList(false)}>
              {tabOrder.map((id) => (
                <button
                  key={id}
                  className={`tab-overflow-item${id === activeTabId ? ' tab-overflow-item--active' : ''}`}
                  onClick={() => {
                    useLayoutStore.getState().setActiveTab(id);
                    useLayoutStore.getState().setFocused(id);
                    setShowTabList(false);
                  }}
                >
                  {getTabLabel(id)}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <div style={{ position: 'relative' }}>
        <button
          type="button"
          className="tab-bar-add"
          onClick={() => openNewSessionWizard()}
          title="New session"
          aria-label="New session"
        >
          <Plus size={18} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>

      {contextMenu && (
        <TabContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          tabId={contextMenu.tabId}
          onRename={handleRename}
          onChangeColor={handleChangeColor}
          onSwitchSession={handleSwitchSession}
          onStartFresh={handleStartFresh}
          onClose={handleCloseTab}
          onDismiss={() => setContextMenu(null)}
        />
      )}

      {colorFor && (
        <ColorPickerPopover
          isOpen
          onClose={() => setColorFor(null)}
          currentColor={useGroupStore.getState().groups.get(colorFor.id)?.color
            ?? useInstanceStore.getState().getInstance(colorFor.id)?.color ?? ''}
          onColorChange={color => useGroupStore.getState().groups.has(colorFor.id)
            ? useGroupStore.getState().setGroupColor(colorFor.id, color)
            : useInstanceStore.getState().setColor(colorFor.id, color)}
          anchorEl={colorFor.tab}
        />
      )}

      {switchSessionFor && (
        <SwitchSessionDialog
          isOpen={true}
          instanceId={switchSessionFor}
          onClose={() => setSwitchSessionFor(null)}
        />
      )}
    </div>
  );
}
