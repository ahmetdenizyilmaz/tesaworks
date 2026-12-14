import { create } from 'zustand';

type Area = 'workspace' | 'office' | 'chats';
export const useStorageStatus = create<Partial<Record<Area, string>>>()(() => ({}));

export function reportStorageError(area: Area, message?: string) {
  if (useStorageStatus.getState()[area] !== message) useStorageStatus.setState({ [area]: message });
}
