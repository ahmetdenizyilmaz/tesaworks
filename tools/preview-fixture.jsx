import React from 'react';
import { createRoot } from 'react-dom/client';
import { invoke } from '@tauri-apps/api/core';
import { MosaicLayout } from '/src/components/layout/MosaicLayout.tsx';
import { DetachedWindows } from '/src/components/windows/DetachedWindows.tsx';
import { detachedViews, detachPanel, movePanelToWindow } from '/src/lib/workspaceWindows.ts';
import { registerBuiltins } from '/src/lib/builtinPlugins.ts';
import { openPath } from '/src/lib/openPath.ts';
import { openPreview, watchPreviews } from '/src/lib/preview.ts';
import { useLayoutStore } from '/src/store/layoutStore.ts';
import { usePluginStore } from '/src/store/pluginStore.ts';
import { usePreviewStore } from '/src/store/previewStore.ts';
import { useSettingsStore } from '/src/store/settingsStore.ts';
import '/src/styles/global.css';

registerBuiltins();
document.documentElement.setAttribute('data-theme', 'dark');
// Stands in for an agent's panel: the card belongs to the tile, not to what is in it.
useLayoutStore.getState().addPanel('plugin-agent', 'plugin');
watchPreviews();
const previews = () => [...usePluginStore.getState().instances.values()].filter(p => p.pluginName === 'preview');
window.fixture = { invoke, openPath, openPreview, previews, detachPanel, movePanelToWindow, detachedViews, layout: useLayoutStore, plugins: usePluginStore, preview: usePreviewStore, settings: useSettingsStore };
createRoot(document.getElementById('root')).render(<><MosaicLayout /><DetachedWindows /></>);
