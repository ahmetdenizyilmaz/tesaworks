import { invoke } from '@tauri-apps/api/core';
import { create } from 'zustand';
import { notify } from './toast';

export const cliNames = { codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity' } as const;
type Cli = keyof typeof cliNames;
export const cliProviders = Object.keys(cliNames) as Cli[];
const labels = {
  checking: 'Checking…', checked: 'Checked', updated: 'Updated', missing: 'Not installed',
  unsupported: 'Manual update required', failed: 'Update check failed', timeout: 'Timed out',
};
interface Report {
  status: keyof typeof labels;
  before?: string | null;
  after?: string | null;
}

export function updateSummary(report?: Report) {
  if (!report) return 'Not checked';
  const version = report.status === 'updated' ? `${report.before} → ${report.after}` : report.before;
  return [labels[report.status], version].filter(Boolean).join(' · ');
}

export const useCliUpdates = create<Partial<Record<Cli, Report>>>(() => ({}));
const jobs = new Map<Cli, Promise<void>>();

// Only launches of the affected provider wait for it. An offline machine or
// unavailable updater must still be able to open its existing workspace.
export function startCliUpdates(enabled: boolean) {
  if (!enabled || jobs.size) return;
  for (const provider of cliProviders) {
    useCliUpdates.setState({ [provider]: { status: 'checking' } });
    const job = invoke<Report>('update_agent_cli', { provider }).then(report => {
      useCliUpdates.setState({ [provider]: report });
      if (report.status === 'updated') notify(`${cliNames[provider]} updated to ${report.after}`);
    }).catch(() => {
      useCliUpdates.setState({ [provider]: { status: 'failed' } });
    });
    jobs.set(provider, job);
  }
  const pending = setTimeout(() => {
    const names = cliProviders.filter(p => useCliUpdates.getState()[p]?.status === 'checking');
    if (names.length) notify(`Checking for updates before starting ${names.map(p => cliNames[p]).join(', ')}…`);
  }, 3000);
  void Promise.all(jobs.values()).then(() => clearTimeout(pending));
}

export function cliStartup(provider: Cli) {
  return useCliUpdates.getState()[provider]?.status === 'checking' ? jobs.get(provider) : undefined;
}
