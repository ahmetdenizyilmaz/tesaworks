import { getCurrentWindow } from '@tauri-apps/api/window';
import { focusShortcutPanel } from './panelShortcuts';
import { panelWorkspace } from './workspaceWindows';

/** Show a panel wherever it is. A click in a window of its own (`from`) also
 *  brings the main window forward when the panel lives there. */
export function goToPanel(id: string, from: Document = document): boolean {
  if (!focusShortcutPanel(id)) return false;
  if (from !== document && !panelWorkspace(id)) void getCurrentWindow().setFocus().catch(console.error);
  return true;
}
