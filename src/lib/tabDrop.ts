import { pointerWithin, type Collision, type CollisionDetection } from '@dnd-kit/core';
import { canMovePanelToLevel } from '../store/groupStore';
import { useLayoutStore } from '../store/layoutStore';

export type TabPlace = 'before' | 'after' | 'into';
export interface TabDrop { id: string; place: TabPlace; left: number; top: number; height: number }

/** The middle of a folder tab files the panel inside it. Its edges, and both
 * halves of any other tab, choose a position beside it. */
export function tabPlace(x: number, tab: { left: number; width: number }, folder: boolean): TabPlace {
  const part = (x - tab.left) / tab.width;
  if (folder && part > .3 && part < .7) return 'into';
  return part < .5 ? 'before' : 'after';
}

/** Index for moveTab, which removes the tab before inserting it again. */
export function tabDropIndex(order: string[], id: string, target: string, place: TabPlace): number {
  const index = order.filter(other => other !== id).indexOf(target);
  return index < 0 ? -1 : index + (place === 'after' ? 1 : 0);
}

/** Reorders should survive a slightly wobbly hand; pulling a tab further away
 * than this still opens it in a new window. */
const REACH = 20;

/** Tabs stay still while one is dragged, so what is under the pointer is what
 * gets hit. A line or highlight shows the result (see tabDropOf). */
export const tabCollision: CollisionDetection = args => {
  const point = args.pointerCoordinates;
  const hits = pointerWithin(args);
  const breadcrumb = hits.find(hit => String(hit.id).startsWith('breadcrumb-'));
  if (breadcrumb || !point) return breadcrumb ? [breadcrumb] : hits;
  let nearest: { id: string; distance: number; rect: { left: number; top: number; width: number; height: number } } | undefined;
  for (const { id } of args.droppableContainers) {
    const rect = args.droppableRects.get(id);
    if (!rect || String(id).startsWith('breadcrumb-') || point.y < rect.top - REACH || point.y > rect.top + rect.height + REACH) continue;
    const distance = Math.max(rect.left - point.x, point.x - rect.left - rect.width, 0);
    if (!nearest || distance < nearest.distance) nearest = { id: String(id), distance, rect };
  }
  // The empty strip after the last tab means "at the end"; before the first
  // tab are the breadcrumb and its buttons.
  if (!nearest || point.x < nearest.rect.left - REACH) return [];
  const { id, rect } = nearest, active = String(args.active.id);
  const folder = useLayoutStore.getState().panelTypes[id] === 'group' && id !== active;
  let place = tabPlace(point.x, rect, folder);
  if (place === 'into' && !canMovePanelToLevel(active, id)) place = tabPlace(point.x, rect, false);
  const drop: TabDrop = { id, place, left: rect.left + (place === 'after' ? rect.width : -2), top: rect.top, height: rect.height };
  return [{ id, data: { drop } }];
};

export function tabDropOf(collisions: Collision[] | null, activeId: string): TabDrop | null {
  const drop = collisions?.[0]?.data?.drop as TabDrop | undefined;
  return drop && drop.id !== activeId ? drop : null;
}
