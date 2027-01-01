import { getCurrentWindow } from '@tauri-apps/api/window';
import { focusShortcutPanel } from './panelShortcuts';
import { panelWorkspace } from './workspaceWindows';

/** Move the keyboard into a panel: its chat box or its terminal. Clicking does
 *  that by itself; after Ctrl+Tab the next key would reach the previous panel. */
export function focusPanelInput(id: string, page: Document = document): void {
  page.querySelector<HTMLTextAreaElement>(`[data-panel-id="${CSS.escape(id)}"] textarea:not(:disabled)`)?.focus();
}

/** Show a panel wherever it is. A click in a window of its own (`from`) also
 *  brings the main window forward when the panel lives there. */
export function goToPanel(id: string, from: Document = document): boolean {
  if (!focusShortcutPanel(id)) return false;
  if (from !== document && !panelWorkspace(id)) void getCurrentWindow().setFocus().catch(console.error);
  return true;
}
