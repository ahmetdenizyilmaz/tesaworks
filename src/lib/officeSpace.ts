import type { GridPosition, OfficeFurniture, OfficeLayout, OfficeWorker, WorkerActivity } from '../types/office';
import { FURNITURE_SIZES } from '../engine/SpriteManager';
import { itemForFurniture } from './officeCatalog';

export function furnitureFootprint(f: OfficeFurniture) {
  const size = itemForFurniture(f)?.footprint ?? FURNITURE_SIZES[f.type];
  return f.rotation % 2 ? { w: size.h, h: size.w } : size;
}
export function furnitureCells(f: OfficeFurniture): GridPosition[] {
  const { w, h } = furnitureFootprint(f);
  return Array.from({ length: w * h }, (_, i) => ({ gridX: f.position.gridX + i % w, gridY: f.position.gridY + Math.floor(i / w) }));
}
export const insideOffice = (layout: OfficeLayout, p: GridPosition) => Number.isInteger(p.gridX) && Number.isInteger(p.gridY) && p.gridX >= 0 && p.gridY >= 0 && p.gridX < layout.width && p.gridY < layout.height;
export function blockedCells(layout: OfficeLayout): Set<string> {
  return new Set(layout.furniture.flatMap(f => collisionCells(f).map(p => `${p.gridX},${p.gridY}`)));
}
export function rotatePoint(f: OfficeFurniture, x: number, y: number): GridPosition {
  const { w,h } = itemForFurniture(f)?.footprint ?? FURNITURE_SIZES[f.type];
  const [a,b] = [[x,y],[h-y,x],[w-x,h-y],[y,w-x]][f.rotation];
  return { gridX: f.position.gridX+a, gridY: f.position.gridY+b };
}
export function collisionCells(f: OfficeFurniture): GridPosition[] {
  const item = itemForFurniture(f);
  if (!item?.collision) return ['rug','poster'].includes(f.type) ? [] : furnitureCells(f);
  return item.collision.map(([x,y]) => { const p = rotatePoint(f,x+.5,y+.5); return { gridX: Math.floor(p.gridX), gridY: Math.floor(p.gridY) }; });
}
export function interactionTile(f: OfficeFurniture): GridPosition {
  const [x,y] = itemForFurniture(f)?.interaction?.[0] ?? [0,1];
  const p = rotatePoint(f,x+.5+(f.accessOffset ?? 0),y+.5);
  return { gridX: Math.floor(p.gridX), gridY: Math.floor(p.gridY) };
}
export function seatsIn(layout: Pick<OfficeLayout,'furniture'>) {
  return layout.furniture.flatMap(f => (itemForFurniture(f)?.seats ?? []).map((s,index) => {
    const a = rotatePoint(f,s.approach[0]+.5,s.approach[1]+.5);
    return { furnitureId: f.id, index, position: rotatePoint(f,s.x,s.y), rotation: f.rotation,
      approach: { gridX: Math.floor(a.gridX), gridY: Math.floor(a.gridY) } };
  }));
}
/** Flood-fill access: furniture may not split the walkable floor into islands. */
function floorRegions(layout: OfficeLayout, blocked = blockedCells(layout)) {
  const seen = new Set(blocked);
  let regions = 0;
  for (let y = 0; y < layout.height; y++) for (let x = 0; x < layout.width; x++) {
    if (seen.has(`${x},${y}`)) continue;
    regions++;
    const queue = [{ gridX: x, gridY: y }];
    seen.add(`${x},${y}`);
    for (const cell of queue) for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1]]) {
      const p = { gridX: cell.gridX + dx, gridY: cell.gridY + dy }, key = `${p.gridX},${p.gridY}`;
      if (insideOffice(layout, p) && !seen.has(key)) { seen.add(key); queue.push(p); }
    }
  }
  return regions;
}
export const connectedFloor = (layout: OfficeLayout) => floorRegions(layout) === 1;
const cellKey = (p: GridPosition) => `${p.gridX},${p.gridY}`;
function accessIssues(layout: OfficeLayout, blocked: Set<string>) {
  const issues = new Map<string, { id:string; message:string }>(), desks = new Set<string>();
  for (const desk of layout.furniture.filter(f => f.workstationFor)) {
    const p = interactionTile(desk), key = cellKey(p);
    if (!insideOffice(layout, p) || blocked.has(key) || desks.has(key)) issues.set(desk.id, {id:desk.id,message:'Keep the workstation approach clear.'});
    desks.add(key);
  }
  for (const seat of seatsIn(layout)) {
    if (!insideOffice(layout, seat.approach) || blocked.has(cellKey(seat.approach)) || desks.has(cellKey(seat.approach))) {
      issues.set(`${seat.furnitureId}:${seat.index}`,{id:seat.furnitureId,message:'Leave space in front of every seat.'});
    }
  }
  return issues;
}
export function placementError(layout: OfficeLayout, furniture: OfficeFurniture, workers: Record<string, OfficeWorker>, poses?: ReadonlyMap<string,{x:number;y:number}>): string | null {
  const cells = furnitureCells(furniture);
  if (cells.some(p => !insideOffice(layout, p))) return 'Keep the whole item inside the office.';
  const isFloor = (f: OfficeFurniture) => ['rug','poster'].includes(f.type);
  const occupied = new Set(layout.furniture.filter(f => f.id !== furniture.id && isFloor(f) === isFloor(furniture)).flatMap(f => furnitureCells(f).map(p => `${p.gridX},${p.gridY}`)));
  if (cells.some(p => occupied.has(`${p.gridX},${p.gridY}`))) return 'That spot is occupied. Choose an empty tile.';
  if (!isFloor(furniture) && Object.values(workers).some(w => {
    const position=poses?.get(w.instanceId) ?? w.position;
    return cells.some(p=>(Math.round(position.x)===p.gridX && Math.round(position.y)===p.gridY) ||
      (w.targetPosition.gridX===p.gridX && w.targetPosition.gridY===p.gridY));
  })) return 'An agent is using that spot. Choose another tile.';
  const next = {...layout, furniture:[...layout.furniture.filter(f => f.id !== furniture.id), furniture]};
  const blocked = blockedCells(next);
  const issues = accessIssues(next, blocked);
  if (issues.size) {
    const prior = accessIssues(layout, blockedCells(layout));
    for (const [key, issue] of issues) if (issue.id === furniture.id || !prior.has(key)) return issue.message;
  }
  const regions = floorRegions(next, blocked);
  if (!regions || (regions > 1 && regions > floorRegions(layout))) return 'Leave a connected walking route through the office.';
  return null;
}

export function expandOffice(layout: OfficeLayout): OfficeLayout {
  const y = layout.height, width = Math.max(4,layout.width), floorTiles = {...layout.floorTiles};
  for (let row=y;row<y+4;row++) for (let x=0;x<width;x++) floorTiles[`${x},${row}`]='carpet';
  return {...layout,width,height:y+4,floorTiles,rooms:[...layout.rooms,{type:'open_floor',bounds:{x:0,y,w:width,h:4}}]};
}
/** Append-only capacity growth keeps the user's furniture and room positions intact. */
export function ensureWorkstations(layout: OfficeLayout, ids: string[], workers: Record<string, OfficeWorker> = {}): OfficeLayout {
  const active = new Set(ids);
  const furniture = layout.furniture.map(f => f.workstationFor && !active.has(f.workstationFor) ? {...f,workstationFor:undefined} : f);
  const assigned = new Set(furniture.map(f => f.workstationFor));
  let changed = furniture.some((f,i) => f !== layout.furniture[i]);
  if (!changed && ids.every(id => assigned.has(id))) return layout;
  let next = { ...layout, furniture };
  for (const id of ids) {
    if (assigned.has(id)) continue;
    const rooms = next.rooms.filter(r => r.type === 'open_floor').map(r => r.bounds);
    if (!next.rooms.length) rooms.push({ x: 0, y: 0, w: next.width, h: next.height });
    const reserved = new Set([...furniture.filter(f => f.workstationFor).map(f => cellKey(interactionTile(f))), ...seatsIn(next).map(s => cellKey(s.approach))]);
    const blocked = blockedCells(next);
    let desk: OfficeFurniture | undefined;
    for (const f of furniture) {
      if (f.type !== 'desk' || f.workstationFor || !(f.id.startsWith('starter-') || f.id.startsWith('auto-desk-'))) continue;
      if (!rooms.some(r => f.position.gridX >= r.x && f.position.gridX < r.x+r.w && f.position.gridY >= r.y && f.position.gridY < r.y+r.h)) continue;
      for (const accessOffset of [0,1]) {
        const candidate = { ...f, workstationFor: id, accessOffset };
        const p = interactionTile(candidate);
        if (insideOffice(next,p) && !blocked.has(cellKey(p)) && !reserved.has(cellKey(p))) { desk = candidate; break; }
      }
      if (desk) break;
    }
    if (desk) furniture[furniture.findIndex(f => f.id === desk!.id)] = desk;
    else {
      const candidate: OfficeFurniture = { id: `auto-desk-${crypto.randomUUID()}`, type: 'desk', itemId: 'shop-desk-oak', rotation: 0, position: {gridX:0,gridY:0}, workstationFor: id };
      const findBay = (r: {x:number;y:number;w:number;h:number}) => {
        for (let y=r.y+1; y+1<r.y+r.h; y+=3) for (let x=r.x+1; x+2<r.x+r.w; x+=3) {
          candidate.position = {gridX:x,gridY:y};
          if (!reserved.has(cellKey(interactionTile(candidate))) && !placementError(next,candidate,workers)) return true;
        }
        return false;
      };
      if (!rooms.some(findBay)) {
        const previous = next;
        next = expandOffice(next);
        const annex = next.rooms[next.rooms.length-1].bounds;
        // Older layouts may already contain out-of-bounds furniture in the proposed wing.
        // Keep the office usable and retry capacity after the next layout change.
        if (!findBay(annex)) { next = previous; continue; }
      }
      furniture.push(candidate);
    }
    assigned.add(id);
    changed = true;
  }
  return changed ? next : layout;
}

export const STATION_LABELS: Record<WorkerActivity, string> = {
  new: 'Reception', unknown: 'Reception', idle: 'Coffee lounge', thinking: 'Planning room',
  responding: 'Workstation', editing_file: 'Workstation', writing_file: 'Workstation', using_tool: 'Workstation',
  reading_file: 'Library', searching_files: 'Library', running_command: 'Build lab', searching_web: 'Research lab',
  managing_todos: 'Planning room', awaiting_permission: 'Your office', error: 'Support desk',
};
const ROOM_FOR: Partial<Record<WorkerActivity, string>> = {
  new: 'reception', unknown: 'reception', idle: 'break_room', thinking: 'meeting_room', managing_todos: 'meeting_room',
  reading_file: 'archive', searching_files: 'archive', running_command: 'server_room', searching_web: 'computer_lab',
  awaiting_permission: 'manager_office', error: 'maintenance',
};
export function workerDestination(layout: OfficeLayout, activity: WorkerActivity, index: number, occupied: Set<string> = new Set()): GridPosition {
  const roomType = ROOM_FOR[activity] ?? 'open_floor';
  const room = layout.rooms.find(r => r.type === roomType);
  const blocked = blockedCells(layout);
  const b = room?.bounds ?? { x: 0, y: 0, w: layout.width, h: layout.height };
  const candidates: GridPosition[] = [];
  // Walk to a free tile near a station, never into the furniture itself.
  for (let y = b.y + 1; y < b.y + b.h; y++) for (let x = b.x + 1; x < b.x + b.w; x++) {
    if (!blocked.has(`${x},${y}`) && !occupied.has(`${x},${y}`)) candidates.push({ gridX: x, gridY: y });
  }
  if (candidates.length) {
    const stationTypes: Record<string, string[]> = {
      open_floor: ['desk'], break_room: ['coffee_machine', 'couch'], archive: ['bookshelf', 'filing_cabinet'],
      meeting_room: ['whiteboard', 'task_board'], server_room: ['server_rack'], computer_lab: ['desk'],
      manager_office: ['desk'], maintenance: ['printer', 'server_rack'], reception: ['desk'],
    };
    const stations = layout.furniture.filter(f => stationTypes[roomType]?.includes(f.type) && f.position.gridX >= b.x && f.position.gridX < b.x + b.w && f.position.gridY >= b.y && f.position.gridY < b.y + b.h);
    const station = stations[index % stations.length];
    if (station) {
      const anchor = { x: station.position.gridX + 1, y: station.position.gridY + 1 };
      candidates.sort((a, b) => (Math.abs(a.gridX - anchor.x) + Math.abs(a.gridY - anchor.y)) - (Math.abs(b.gridX - anchor.x) + Math.abs(b.gridY - anchor.y)));
      return candidates[0];
    }
    return candidates[(index * 3) % candidates.length];
  }
  for (let y = 0; y < layout.height; y++) for (let x = 0; x < layout.width; x++) {
    if (!blocked.has(`${x},${y}`) && !occupied.has(`${x},${y}`)) return { gridX: x, gridY: y };
  }
  return { gridX: 0, gridY: 0 };
}
