import { useMemo } from 'react';
import { useInstanceStore } from '../../store/instanceStore';
import { getPanelLocations, useGroupStore } from '../../store/groupStore';
import { useLayoutStore } from '../../store/layoutStore';
import { conversationId } from '../../lib/conversationId';
import type { BoardEntry } from './useBoard';

export interface BoardPanel { id: string; name: string; key: string | null }

/** The panel that holds the conversation of a post. Panels get new ids when the
 *  app restarts, so the conversation counts first; the id covers posts made
 *  before the agent had one, and panels that started a new conversation since. */
export function findBoardPanel(entry: Pick<BoardEntry, 'sessionKey' | 'panelId'>, panels: BoardPanel[]) {
  return panels.find(p => p.key === entry.sessionKey) ?? panels.find(p => p.id === entry.panelId);
}

export function useBoardPanels() {
  // One string, so that status and cost updates of agents never redraw the board.
  const named = useInstanceStore(s => JSON.stringify([...s.instances.values()].map((i): BoardPanel => {
    const conversation = conversationId(i);
    return { id: i.id, name: i.name, key: conversation && `${i.config.agentProvider ?? 'claude'}:${conversation}` };
  })));
  const groups = useGroupStore(s => s.groups);
  const tabs = useLayoutStore(s => s.tabOrder);
  return useMemo(() => {
    const open = getPanelLocations();
    const panels = (JSON.parse(named) as BoardPanel[]).filter(p => open.has(p.id));
    return (entry: BoardEntry) => findBoardPanel(entry, panels);
  }, [named, groups, tabs]); // eslint-disable-line react-hooks/exhaustive-deps
}
