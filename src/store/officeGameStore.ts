import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { officeStorage, officeHydrated } from '../lib/officeStorage';
import type { OfficeLayout, OfficeWorker, GridPosition, WorkerActivity, WorkerProfile, OfficeReward, WearableSlot, OfficeSettlement, OfficeRates, OfficeLocation } from '../types/office';
import { getDefaultLayout } from '../engine/defaultOffice';
import { officeItem, itemForFurniture } from '../lib/officeCatalog';
import { ensureWorkstations, expandOffice, furnitureCells, insideOffice, placementError } from '../lib/officeSpace';

import type { ActivityRecord } from '../types/activity';
import { activityAfter, baseCoins, incomeMultiplier, modelKey, expansionCost, relocationCost, OFFICE_LOCATIONS, spinOffReward, usageDelta, usageRates, ZERO_USAGE } from '../lib/officeEconomy';

const emptyProfile = (): WorkerProfile => ({ coins: 0, tasks: 0, wearables: {} });
export interface OfficeGameState {
  companyBase: number;
  modelBase: Record<string,number>;
  permanent: number;
  bankedBase: number;
  ownedLocations: OfficeLocation[];
  suppliedInventory: Record<string,number>;
  location: OfficeLocation;
  expansions: number;
  spinoffs: number;
  lifetimeCoins: number;
  legacyEarned: number;
  ledger: Record<string, OfficeSettlement>;
  prices: Record<string, OfficeRates>;
  companyOpen: boolean;
  settleUsage: (record: ActivityRecord) => void;
  settleUsageBatch: (records: readonly ActivityRecord[]) => void;
  tickActivity: (now?: number, offline?: boolean) => void;
  ensureCapacity: (ids: string[]) => void;
  equipPC: (id: string, itemId: string) => void;
  expand: () => void;
  relocate: (location: OfficeLocation) => void;
  spinoff: () => boolean;
  resetFresh: (requestId: string) => void;
  lastResetId: string | null;
  beginMove: (id: string) => void;
  buyAndPlace: (id: string) => boolean;
  storeHeldItem: () => boolean;
  packFurniture: (id: string) => boolean;
  repeatPurchase: boolean;
  layout: OfficeLayout;
  workers: Record<string, OfficeWorker>;
  profiles: Record<string, WorkerProfile>;
  panelAliases: Record<string, string>;
  currency: number;
  totalEarned: number;
  completedTasks: number;
  inventory: Record<string, number>;
  purchasedItems: string[];
  rewards: OfficeReward[];
  claimed: Record<string, true>;
  startedAt: number;
  pendingRecords: string[];
  syncError: string | null;
  editMode: boolean;
  shopOpen: boolean;
  selectedItem: string | null;
  rotation: 0 | 1 | 2 | 3;
  editAction: 'place' | 'pack' | 'move';
  movingId: string | null;
  notice: string | null;
  addWorker: (id: string, position: GridPosition) => void;
  removeWorker: (id: string) => void;
  updateWorker: (id: string, activity: WorkerActivity, task: string, detail: string, target: GridPosition) => void;
  settleWorkers: (positions: Map<string, { x: number; y: number; isWalking: boolean }>) => void;
  purchase: (id: string) => boolean;
  selectItem: (id: string) => void;
  placeAt: (position: GridPosition, furnitureId?: string, poses?: ReadonlyMap<string,{x:number;y:number}>) => boolean;
  /** Put an owned wearable on (its slot comes from the catalog), or clear a slot with `unequip`. */
  equip: (panelId: string, itemId: string) => void;
  unequip: (panelId: string, slot: WearableSlot) => void;
  remapPanels: (ids: Map<string, string>) => void;
  setEditMode: (enabled: boolean) => void;
  setShopOpen: (enabled: boolean) => void;
}

export const useOfficeGameStore = create<OfficeGameState>()(persist((set, get) => ({
  companyBase: 0, modelBase: {}, permanent: 1, bankedBase: 0, ownedLocations: ['studio'], suppliedInventory: {}, location: 'studio', expansions: 0, spinoffs: 0, lifetimeCoins: 0, legacyEarned: 0, ledger: {}, prices: {}, companyOpen: false,
  layout: getDefaultLayout(), workers: {}, profiles: {}, panelAliases: {}, currency: 0, totalEarned: 0, completedTasks: 0,
  inventory: {}, purchasedItems: [], rewards: [], claimed: {}, startedAt: Date.now(), pendingRecords: [], syncError: null, lastResetId: null,
  editMode: false, shopOpen: false, selectedItem: null, rotation: 0, editAction: 'place', movingId: null, repeatPurchase: false, notice: null,
  settleUsage: record => get().settleUsageBatch([record]),
  settleUsageBatch: records => {
    const initial = get();
    const s = { ...initial };
    for (const record of records) {
      if (record.kind !== 'turn' || record.actor.device || record.startedAt < s.startedAt) continue;
      const id = `${record.actor.provider}:${record.sessionId}:${record.id}`;
      const panelId = s.panelAliases[record.actor.id] ?? record.actor.id;
      const model = record.actor.model ?? 'unknown';
      let entry = s.ledger[id];
      if (!entry) {
        const pricing = usageRates(model, s.prices);
        entry = { usage: {...ZERO_USAGE}, multiplier: incomeMultiplier(s,panelId,record.actor.provider,model), ...pricing, panelId, modelKey: modelKey(record.actor.provider,model) };
      }
      // Some providers reveal the effective model only with their first response.
      if (entry.modelKey.endsWith(':unknown') && model !== 'unknown' && Object.values(entry.usage).every(v=>v===0)) {
        entry = {...entry,...usageRates(model,s.prices),modelKey:modelKey(record.actor.provider,model)};
      }
      const delta = record.usage ? usageDelta(record.usage,entry.usage) : {...ZERO_USAGE};
      const base = baseCoins(delta,entry.rates), coins = base*entry.multiplier;
      const completed = record.status === 'completed' && !entry.completed;
      const usage = Object.fromEntries(Object.keys(ZERO_USAGE).map(k => [k,entry.usage[k as keyof typeof ZERO_USAGE]+delta[k as keyof typeof ZERO_USAGE]])) as unknown as typeof ZERO_USAGE;
      if (s.ledger[id] && !base && !completed) continue;
      // Copy on the first change. Later turns see the progression from earlier
      // turns in this batch, just as if they had arrived individually.
      if (s.ledger === initial.ledger) {
        s.ledger = { ...s.ledger };
        s.profiles = { ...s.profiles };
        s.modelBase = { ...s.modelBase };
      }
      const profile = s.profiles[panelId] ?? emptyProfile();
      s.ledger[id] = { ...entry, usage, completed: entry.completed || completed };
      s.currency += coins;
      s.totalEarned += coins;
      s.lifetimeCoins += coins;
      s.companyBase += base;
      s.modelBase[entry.modelKey] = (s.modelBase[entry.modelKey] ?? 0) + base;
      s.completedTasks += Number(completed);
      s.profiles[panelId] = { ...profile, coins: profile.coins + coins, tasks: profile.tasks + Number(completed) };
      if (coins > 0) {
        const reward = { id: `${id}:${record.updatedAt}`, panelId, name: record.actor.name,
          task: record.prompt.slice(0, 180), coins, base, estimated: entry.estimated, at: record.updatedAt };
        s.rewards = [reward, ...s.rewards].slice(0, 30);
      }
    }
    if (s.ledger !== initial.ledger) set(s);
  },
  tickActivity: (now = Date.now(), offline = false) => set(s => ({profiles:Object.fromEntries(Object.entries(s.profiles).map(([id,p]) => [id,{...p,activity:activityAfter(p,now,offline),activityAt:now,activityState:s.workers[id]?.activity ?? 'idle'}]))})),
  ensureCapacity: ids => {
    const current = get().layout;
    const layout = ensureWorkstations(current, ids, get().workers);
    if (layout !== current) set({ layout });
  },
  equipPC: (id,itemId) => {
    const s=get(), item=officeItem(itemId), p=s.profiles[id]??emptyProfile();
    if (!item?.pcMultiplier || p.pc===itemId || (itemId!=='pc-0' && !(s.inventory[itemId]>0))) return;
    const inventory={...s.inventory};
    if (itemId!=='pc-0') inventory[itemId]--;
    if (p.pc && p.pc!=='pc-0') inventory[p.pc]=(inventory[p.pc]??0)+1;
    set({inventory,profiles:{...s.profiles,[id]:{...p,pc:itemId}}});
  },
  expand: () => { const s=get(), cost=expansionCost(s.expansions); if (s.currency<cost) return; set({currency:s.currency-cost,expansions:s.expansions+1,layout:expandOffice(s.layout),notice:'New studio space is ready.'}); },
  relocate: location => {
    const s=get();
    if (!OFFICE_LOCATIONS[location] || location === s.location) return;
    const cost=relocationCost(location,s.ownedLocations);
    if (s.currency < cost) return;
    set({location, ownedLocations:[...new Set([...s.ownedLocations,s.location,location])], currency:s.currency-cost, notice:`Moved to ${OFFICE_LOCATIONS[location].name}.`});
  },
  spinoff: () => {
    const s=get(), reward=spinOffReward(s.bankedBase,s.companyBase); if (s.companyBase<250 || reward<=0) return false;
    const at=Date.now();
    set({currency:0,totalEarned:0,completedTasks:0,bankedBase:s.bankedBase+s.companyBase,companyBase:0,modelBase:{},permanent:s.permanent+reward,spinoffs:s.spinoffs+1,ownedLocations:['studio'],suppliedInventory:{},
      location:'studio',expansions:0,inventory:{},purchasedItems:[],profiles:{},workers:{},rewards:[],claimed:{},ledger:{},pendingRecords:[],startedAt:at,
      layout:ensureWorkstations(getDefaultLayout(),Object.keys(s.workers)),editMode:false,shopOpen:false,companyOpen:false,selectedItem:null,movingId:null,repeatPurchase:false,notice:'Your new company starts here.'});
    return true;
  },
  resetFresh: requestId => {
    const s = get();
    if (!requestId || s.lastResetId === requestId) return;
    // Only this game's storage is backed up and reset. Agent instances, panel
    // layouts, conversation stores and analytics are never modified here.
    if (typeof indexedDB === 'undefined') {
      const saved = localStorage.getItem('tessera-office');
      if (saved) localStorage.setItem('tessera-office-before-reset', saved);
    }
    set({ companyBase:0,modelBase:{},permanent:1,bankedBase:0,ownedLocations:['studio'],suppliedInventory:{},location:'studio',expansions:0,spinoffs:0,lifetimeCoins:0,legacyEarned:0,
      currency:0,totalEarned:0,completedTasks:0,inventory:{},purchasedItems:[],profiles:{},workers:{},panelAliases:{},
      rewards:[],claimed:{},ledger:{},pendingRecords:[],startedAt:Date.now(),lastResetId:requestId,
      layout:ensureWorkstations(getDefaultLayout(),Object.keys(s.workers)),
      editMode:false,shopOpen:false,companyOpen:false,selectedItem:null,movingId:null,repeatPurchase:false,
      rotation:0,editAction:'place',syncError:null,notice:'A fresh studio. Your panels and conversations are unchanged.' });
  },
  beginMove: id => {const f=get().layout.furniture.find(f=>f.id===id);if(f) set({editMode:true,shopOpen:false,companyOpen:false,selectedItem:null,repeatPurchase:false,editAction:'move',movingId:id,rotation:f.rotation,notice:'Click or drag to place · Wheel / R to rotate · Escape to cancel'});},
  buyAndPlace: id => {
    if (!get().purchase(id)) return false;
    const item=officeItem(id)!;
    if (item.furnitureType || item.category==='floor') {
      get().selectItem(id);
      set({repeatPurchase:!!item.furnitureType});
    }
    return true;
  },
  packFurniture: id => {
    const s=get(), f=s.layout.furniture.find(f=>f.id===id);
    if (!f) return false;
    if (f.workstationFor || f.id.startsWith('auto-desk-')) {set({notice:'Your team needs this workstation. Choose a new position.'});return false;}
    const item=itemForFurniture(f);
    if (!item) return false;
    set({
      layout:{...s.layout,furniture:s.layout.furniture.filter(x=>x.id!==f.id)},
      inventory:{...s.inventory,[item.id]:(s.inventory[item.id]??0)+1},
      suppliedInventory:f.id.startsWith('starter-') ? {...s.suppliedInventory,[item.id]:(s.suppliedInventory[item.id]??0)+1} : s.suppliedInventory,
      workers:Object.fromEntries(Object.entries(s.workers).map(([id,w])=>[id,w.seat?.furnitureId===f.id?{...w,seat:undefined}:w])),
      notice:`${item.name} returned to storage.`});
    return true;
  },
  storeHeldItem: () => {
    const s=get();
    if (!s.editMode || (!s.movingId && !s.selectedItem)) return false;
    if (s.movingId && !s.packFurniture(s.movingId)) return false;
    set({editMode:false,movingId:null,selectedItem:null,repeatPurchase:false,notice:s.movingId?get().notice:'Placement finished. Unused items stay in storage.'});
    return true;
  },
  addWorker: (id, p) => set(s => s.workers[id] ? s : ({ profiles: s.profiles[id] ? s.profiles : { ...s.profiles, [id]: { ...emptyProfile(), appearanceId: id, activity:1, activityAt:Date.now() } }, workers: { ...s.workers, [id]: {
    instanceId: id, position: { x: p.gridX, y: p.gridY }, targetPosition: p, activity: 'new', assignedDesk: p,
    direction: 0, isWalking: false, task: '', detail: '',
  } } })),
  removeWorker: id => set(s => {
    const workers={...s.workers};delete workers[id];
    const p=s.profiles[id],inventory={...s.inventory};
    for(const item of [...Object.values(p?.wearables??{}),p?.pc].filter((v):v is string=>!!v && v!=='pc-0')) inventory[item]=(inventory[item]??0)+1;
    return {workers,inventory,profiles:p?{...s.profiles,[id]:{...p,wearables:{},pc:'pc-0',activityState:'idle'}}:s.profiles};
  }),
  updateWorker: (id, activity, task, detail, target) => set(s => {
    const w = s.workers[id];
    if (!w) return s;
    if (w.activity === activity && w.task === task && w.detail === detail && w.targetPosition.gridX === target.gridX && w.targetPosition.gridY === target.gridY) return s;
    const p=s.profiles[id]??emptyProfile(), now=Date.now();
    return { profiles: w.activity===activity ? s.profiles : {...s.profiles,[id]:{...p,activity:activityAfter(p,now),activityAt:now,activityState:activity}}, workers: { ...s.workers, [id]: { ...w, activity, task, detail, targetPosition: target, seat: activity==='idle' ? w.seat : undefined } } };
  }),
  settleWorkers: positions => set(s => {
    const workers = { ...s.workers };
    let changed = false;
    for (const [id, p] of positions) {
      const w = workers[id];
      if (!w || (w.position.x === p.x && w.position.y === p.y && w.isWalking === p.isWalking)) continue;
      workers[id] = { ...w, position: { x: p.x, y: p.y }, isWalking: p.isWalking }; changed = true;
    }
    return changed ? { workers } : s;
  }),
  purchase: id => {
    const item = officeItem(id), s = get();
    if (!item || id==='pc-0' || s.currency < item.price || (item.category==='floor' && s.purchasedItems.includes(id))) return false;
    set({ currency: s.currency - item.price,
      inventory: item.category !== 'floor' ? { ...s.inventory, [id]: (s.inventory[id] ?? 0) + 1 } : s.inventory,
      purchasedItems: s.purchasedItems.includes(id) ? s.purchasedItems : [...s.purchasedItems, id],
      notice: `${item.name} ${item.category !== 'floor' ? 'added to inventory' : 'unlocked'}.` });
    return true;
  },
  selectItem: id => {
    const item = officeItem(id), s = get();
    if (!item || (item.furnitureType ? !(s.inventory[id] > 0) : !s.purchasedItems.includes(id))) return;
    set({ selectedItem: id, editMode: true, shopOpen: false, companyOpen:false, editAction: 'place', movingId: null, repeatPurchase:false, notice: null });
  },
  placeAt: (position,furnitureId,poses) => {
    const s = get();
    if (!s.editMode) return false;
    if (s.editAction === 'pack' || (s.editAction === 'move' && !s.movingId)) {
      const f = s.layout.furniture.find(f=>f.id===furnitureId) ?? [...s.layout.furniture].reverse().find(f => furnitureCells(f).some(p => p.gridX === position.gridX && p.gridY === position.gridY));
      if (!f) { set({ notice: 'Click a piece of furniture.' }); return false; }
      if (s.editAction === 'move') { set({ movingId: f.id, rotation: f.rotation, notice: 'Choose a new spot for this item.' }); return true; }
      return s.packFurniture(f.id);
    }
    if (!insideOffice(s.layout, position)) {set({notice:'Keep the whole item inside the office.'});return false;}
    const existing = s.movingId ? s.layout.furniture.find(f => f.id === s.movingId) : undefined;
    const item = officeItem(s.selectedItem ?? '');
    const buyingNext = !existing && !!item?.furnitureType && !(s.inventory[item.id]>0) && s.repeatPurchase;
    if (!existing && (!item || (item.furnitureType ? !(s.inventory[item.id] > 0) && !(buyingNext && s.currency>=item.price) : !s.purchasedItems.includes(item.id)))) {
      if (s.repeatPurchase) set({editMode:false,selectedItem:null,repeatPurchase:false,notice:'Not enough coins for another copy.'});
      return false;
    }
    if (!existing && item?.category === 'floor') {
      set({ layout: { ...s.layout, floorTiles: { ...s.layout.floorTiles, [`${position.gridX},${position.gridY}`]: item.sprite } }, notice: null }); return true;
    }
    const type = existing?.type ?? item?.furnitureType;
    if (!type) return false;
    const supplied = !existing && item && s.suppliedInventory[item.id] > 0 && s.inventory[item.id] === s.suppliedInventory[item.id];
    const furniture = { ...existing, id: existing?.id ?? (supplied ? 'starter-' : '') + crypto.randomUUID(), itemId: existing?.itemId ?? item?.id, type, position, rotation: s.rotation };
    const error = placementError(s.layout, furniture, s.workers,poses);
    if (error) { set({ notice: error }); return false; }
    const currency=s.currency-(buyingNext?item!.price:0);
    const inventory=existing || !item || buyingNext ? s.inventory : {...s.inventory,[item.id]:s.inventory[item.id]-1};
    const continuePlacing=!existing && !!item && ((inventory[item.id]??0)>0 || s.repeatPurchase && currency>=item.price);
    set({ layout: { ...s.layout, furniture: [...s.layout.furniture.filter(f => f.id !== furniture.id), furniture] },
      currency, inventory, suppliedInventory:supplied ? {...s.suppliedInventory,[item.id]:s.suppliedInventory[item.id]-1} : s.suppliedInventory,
      workers:existing?Object.fromEntries(Object.entries(s.workers).map(([id,w])=>[id,w.seat?.furnitureId===existing.id?{...w,seat:undefined}:w])):s.workers,
      movingId:null,editMode:continuePlacing,selectedItem:continuePlacing?s.selectedItem:null,repeatPurchase:continuePlacing&&s.repeatPurchase,
      notice:existing?'Furniture moved.':continuePlacing?`${item?.name} placed. Place another or finish.`:`${item?.name} placed. Placement finished.` });
    return true;
  },
  equip: (panelId,itemId) => {
    const s=get(), item=officeItem(itemId), profile=s.profiles[panelId]??emptyProfile();
    if (!item?.slot || !(s.inventory[itemId]>0) || profile.wearables[item.slot]===itemId) return;
    const old=profile.wearables[item.slot], inventory={...s.inventory,[itemId]:s.inventory[itemId]-1};
    if (old) inventory[old]=(inventory[old]??0)+1;
    set({inventory,profiles:{...s.profiles,[panelId]:{...profile,wearables:{...profile.wearables,[item.slot]:itemId}}}});
  },
  unequip: (panelId,slot) => {
    const s=get(), profile=s.profiles[panelId], old=profile?.wearables[slot]; if(!old) return;
    const wearables={...profile.wearables}; delete wearables[slot];
    set({inventory:{...s.inventory,[old]:(s.inventory[old]??0)+1},profiles:{...s.profiles,[panelId]:{...profile,wearables}}});
  },
  remapPanels: ids => set(s => {
    const profiles = { ...s.profiles }, panelAliases = { ...s.panelAliases };
    for (const [oldId, newId] of ids) {
      const source = panelAliases[oldId] ?? oldId;
      if (profiles[source]) { profiles[newId] = { ...profiles[source], appearanceId: profiles[source].appearanceId ?? source }; if (source !== newId) delete profiles[source]; }
      for (const key of Object.keys(panelAliases)) if (panelAliases[key] === source) panelAliases[key] = newId;
      panelAliases[oldId] = newId;
    }
    return { profiles, panelAliases, layout:{...s.layout,furniture:s.layout.furniture.map(f=>f.workstationFor ? {...f,workstationFor:ids.get(f.workstationFor)??f.workstationFor}:f)} };
  }),
  setEditMode: editMode => set({ editMode, companyOpen:false, shopOpen: false, movingId: null, selectedItem:null,repeatPurchase:false, notice: null }),
  setShopOpen: shopOpen => set({ shopOpen, companyOpen:false, editMode: false, movingId: null,selectedItem:null,repeatPurchase:false, notice: null }),
}), {
  name: 'tessera-office', version: 3,
  storage: officeStorage,
  migrate: migrateOffice,
  onRehydrateStorage: () => (state, error) => {
    officeHydrated(error);
    state?.tickActivity(Date.now(), true);
  },
  partialize: s => ({ companyBase:s.companyBase, modelBase:s.modelBase, permanent:s.permanent, location:s.location, expansions:s.expansions, spinoffs:s.spinoffs, lifetimeCoins:s.lifetimeCoins, legacyEarned:s.legacyEarned, ledger:s.ledger, layout: s.layout, currency: s.currency, totalEarned: s.totalEarned, completedTasks: s.completedTasks,
    bankedBase:s.bankedBase, ownedLocations:s.ownedLocations, suppliedInventory:s.suppliedInventory, inventory: s.inventory, purchasedItems: s.purchasedItems, profiles: s.profiles, panelAliases: s.panelAliases, rewards: s.rewards, claimed: s.claimed,
    startedAt: s.startedAt, pendingRecords: s.pendingRecords, lastResetId:s.lastResetId }),
}));

/** Exported for migration fixtures. Back up before the first destructive scale conversion. */
export function migrateOffice(saved: unknown, version: number): OfficeGameState {
  const old=saved as Partial<OfficeGameState>;
  if (version>=3) return old as OfficeGameState;
  if (typeof indexedDB === 'undefined') localStorage.setItem('tessera-office-before-tycoon-v3',JSON.stringify({version,state:saved}));
  const inventory={...(old.inventory??{})}, profiles:Record<string,WorkerProfile>={};
  for (const [id,p] of Object.entries(old.profiles??{})) {
    const legacy=(p as WorkerProfile & {accessory?:string}).accessory;
    const wearables=p.wearables??(legacy?{head:legacy}:{});
    profiles[id]={...p,wearables,coins:0,tasks:0,activity:1,activityAt:Date.now(),activityState:'idle'};
  }
  for (const id of old.purchasedItems??[]) {
    const item=officeItem(id);
    if(item?.slot && !Object.values(profiles).some(p=>Object.values(p.wearables).includes(id))) inventory[id]=Math.max(1,inventory[id]??0);
  }
  return {...old,layout:old.layout?.rooms?.length?old.layout:getDefaultLayout(),currency:Math.floor(Math.max(0,old.currency??0)/10),
    profiles,inventory,companyBase:0,modelBase:{},permanent:1,location:'studio',expansions:0,spinoffs:0,lifetimeCoins:0,
    legacyEarned:old.totalEarned??0,totalEarned:0,completedTasks:0,ledger:{},claimed:{},rewards:[],pendingRecords:[],startedAt:Date.now()} as OfficeGameState;
}
