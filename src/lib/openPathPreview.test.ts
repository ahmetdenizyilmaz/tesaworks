import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useSettingsStore } from '../store/settingsStore';
import { openPath, pathHint } from './openPath';
import { openPreview } from './preview';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('./preview', () => ({ openPreview: vi.fn(() => true) }));

const file = { path: 'C:\\p\\report.html', isDir: false };
const commands = () => vi.mocked(invoke).mock.calls.map(call => call[0]);
const find = (found: object | null) => vi.mocked(invoke).mockImplementation(async command =>
  command === 'preview_find' ? found : { ...file, base: 'cwd' });

describe('clicking a file path', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset(); vi.mocked(openPreview).mockReset().mockReturnValue(true);
    useSettingsStore.getState().updateSettings({ openPathsIn: 'preview' });
  });

  it('shows a supported file in the Preview panel', async () => {
    find({ ...file, previewable: true });
    expect(await openPath('report.html', 'C:\\p')).toMatchObject(file);
    expect(openPreview).toHaveBeenCalledWith(file.path, { from: undefined });
    expect(commands()).toEqual(['preview_find']);
  });

  it('uses the file manager for other files and when the Preview app was removed', async () => {
    find({ ...file, previewable: false });
    await openPath('tool.exe', 'C:\\p');
    expect(openPreview).not.toHaveBeenCalled();
    find({ ...file, previewable: true }); vi.mocked(openPreview).mockReturnValue(false);
    await openPath('report.html', 'C:\\p');
    expect(commands()).toEqual(['preview_find', 'open_path_smart', 'preview_find', 'open_path_smart']);
  });

  it('uses the file manager with Ctrl and when the setting says so', async () => {
    find({ ...file, previewable: true });
    await openPath('report.html', 'C:\\p', { ctrlKey: true, metaKey: false });
    useSettingsStore.getState().updateSettings({ openPathsIn: 'folder' });
    await openPath('report.html', 'C:\\p');
    expect(commands()).toEqual(['open_path_smart', 'open_path_smart']);
    expect(pathHint({ ...file, base: 'cwd' })).toBe(`Show file in folder: ${file.path}`);
  });
});
