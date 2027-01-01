import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';
import {
  ArrowLeft, ArrowRight, ChevronDown, ChevronUp, Code2, ExternalLink, FolderOpen, Maximize2, Minimize2, MonitorPlay, Pin, RefreshCw, RefreshCwOff, Search, X,
} from 'lucide-react';
import { useNativeView } from '../../hooks/useNativeView';
import { browserCommand } from '../../lib/browserPanels';
import { closePanel } from '../../lib/panelCleanup';
import { PANEL_MAXIMIZE_EVENT } from '../../lib/panelMaximize';
import { PREVIEW_APP, previewIsAt, showRequested, type PreviewStatus } from '../../lib/preview';
import { usePluginStore } from '../../store/pluginStore';
import { usePreviewStore, type PreviewWidth } from '../../store/previewStore';
import { MovePanelButton } from '../groups/GroupPanelPicker';
import { PanelLockButton } from '../layout/PanelLockButton';
import { PanelShortcutBadge } from '../layout/PanelShortcutBadge';
import { usePanelLayout } from '../windows/PanelWindowContext';
import '../browser/browser.css';
import './preview.css';

const WIDTHS: Record<PreviewWidth, number> = { full: 0, phone: 390, tablet: 820, desktop: 1280 };
const FILES = ['html', 'htm', 'pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg', 'mp4', 'm4v', 'webm', 'mov', 'mkv', 'mp3', 'wav', 'ogg', 'opus', 'flac', 'm4a', 'aac', 'txt', 'md', 'log', 'json', 'csv'];

/** Web pages and local files in a real browser, with the controls around it. */
export function PreviewPanel({ instanceId }: { instanceId: string }) {
  const useLayoutStore = usePanelLayout();
  const instance = usePluginStore(s => s.instances.get(instanceId));
  const number = usePreviewStore(s => s.requests[instanceId]?.number ?? 0);
  const autoReload = usePreviewStore(s => s.autoReload);
  const maximized = useLayoutStore(s => s.maximizedId === instanceId);
  const surface = useRef<HTMLDivElement>(null), stage = useRef<HTMLDivElement>(null), search = useRef<HTMLInputElement>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [lost, setLost] = useState('');
  const [status, setStatus] = useState<PreviewStatus | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const width = usePreviewStore(s => s.widths[instanceId] ?? 'full');
  const [room, setRoom] = useState(0);
  const [opened, setOpened] = useState(0);
  const [finding, setFinding] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  const act = useCallback((action: string, args: Record<string, unknown> = {}) => {
    setError('');
    return browserCommand(instanceId, 'preview_action', { action, ...args }).catch(e => setError(String(e)));
  }, [instanceId]);
  const show = useCallback((force = false) => {
    setError('');
    const { requests } = usePreviewStore.getState();
    if (!requests[instanceId]?.target && !usePluginStore.getState().instances.get(instanceId)?.browserUrl) return;
    showRequested(instanceId, force).then(loaded => { setReady(true); if (loaded) setOpened(n => n + 1); }).catch(e => setError(String(e)));
  }, [instanceId]);
  useEffect(() => show(), [show, number]);

  // Buttons count from the zoom just set, not from the last answer of the page.
  const zoomed = useRef(0);
  const setZoom = useCallback((zoom: number) => {
    zoomed.current++;
    setStatus(old => old && { ...old, zoom });
    void act('zoom', { zoom });
  }, [act]);

  const clickToFocus = useNativeView({
    id: instanceId, site: PREVIEW_APP, surface, ready, every: 700, onError: setLost,
    poll: async visible => {
      // A hidden page is put to sleep; asking about it would wake it up.
      if (!visible) return;
      const zoomsBefore = zoomed.current;
      const now = await browserCommand<PreviewStatus>(instanceId, 'preview_status');
      setStatus(old => {
        const next = old && zoomed.current !== zoomsBefore ? { ...now, zoom: old.zoom } : now;
        return JSON.stringify(old) === JSON.stringify(next) ? old : next;
      });
      const store = usePluginStore.getState();
      if (now.saved && now.address) store.setBrowserUrl(instanceId, now.saved);
      if (now.address) previewIsAt(instanceId, now.address);
      if (now.title) store.setInstanceTitle(instanceId, now.title);
      if (now.changed && usePreviewStore.getState().autoReload) await browserCommand(instanceId, 'preview_action', { action: 'reload' });
    },
  });

  useEffect(() => {
    const listeners = [
      listen<string>('browser-panel-maximize', e => {
        if (e.payload === instanceId) surface.current?.ownerDocument.defaultView?.dispatchEvent(new CustomEvent(PANEL_MAXIMIZE_EVENT, { detail: instanceId }));
      }),
      listen<{ id: string; on: boolean }>('preview-fullscreen', e => { if (e.payload.id === instanceId) setFullscreen(e.payload.on); }),
      listen<{ id: string; error: string }>('preview-error', e => { if (e.payload.id === instanceId) setError(e.payload.error); }),
    ];
    return () => { for (const listener of listeners) void listener.then(stop => stop()); };
  }, [instanceId]);

  // A phone or tablet width in a narrower panel: the page is drawn smaller.
  useLayoutEffect(() => {
    if (!stage.current) return;
    // Of the window it is in: another window's observer hears nothing from here.
    const view = stage.current.ownerDocument.defaultView ?? window;
    const observer = new view.ResizeObserver(([entry]) => setRoom(entry.contentRect.width));
    observer.observe(stage.current);
    return () => observer.disconnect();
  }, []);
  const wanted = WIDTHS[width], scale = wanted && room ? Math.min(1, room / wanted) : 1;
  const scaled = useRef(false);
  useEffect(() => {
    if (!ready || (!wanted && !scaled.current)) return;
    scaled.current = !!wanted;
    setZoom(Math.max(0.1, scale));
  }, [setZoom, ready, opened, wanted, scale]);

  useEffect(() => { if (finding) search.current?.focus(); }, [finding]);
  const closeFind = () => { setFinding(false); void act('find', { text: '' }); };

  const address = typed ?? status?.address ?? instance?.browserUrl ?? '';
  const go = (target: string) => {
    if (!target.trim()) return;
    setTyped(null);
    usePreviewStore.getState().request(instanceId, target.trim().replace(/^"|"$/g, ''));
  };
  const choose = async () => {
    const file = await open({ title: 'Choose a file to preview', filters: [{ name: 'Web pages, media and text', extensions: FILES }, { name: 'All files', extensions: ['*'] }] });
    if (typeof file === 'string') go(file);
  };
  const allowProject = (folder: string) => {
    usePreviewStore.getState().allowProject(folder);
    if (status) usePreviewStore.getState().request(instanceId, status.address);
  };

  const title = instance?.title ?? 'Preview', empty = !ready && !error && !instance?.browserUrl && !number;
  const local = !!status && status.kind !== 'web', zoom = status?.zoom ?? 1, problem = error || lost;
  return <div className="browser-panel preview-panel">
    <div className="terminal-toolbar browser-toolbar">
      <MonitorPlay size={15} className="preview-brand" aria-hidden="true" />
      <span className="browser-title">{title}<PanelShortcutBadge panelId={instanceId} /></span>
      <button type="button" aria-pressed={!!instance?.kept} className={instance?.kept ? 'preview-on' : ''}
        aria-label={instance?.kept ? 'Use this panel for the next preview' : 'Keep this preview'}
        title={instance?.kept ? 'Kept: the next preview opens in another panel. Click to use this one again.' : 'Keep this preview: the next one opens in another panel'}
        onClick={() => usePluginStore.getState().setKept(instanceId, !instance?.kept)}><Pin size={14} fill={instance?.kept ? 'currentColor' : 'none'} /></button>
      <PanelLockButton panelId={instanceId} />
      <MovePanelButton panelId={instanceId} />
      <button type="button" title={maximized ? 'Restore panel size' : 'Maximize panel'} aria-label={maximized ? 'Restore panel size' : 'Maximize panel'}
        onClick={() => useLayoutStore.getState().toggleMaximized(instanceId)}>{maximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</button>
      <button type="button" title="Close preview" aria-label="Close preview" onClick={() => void closePanel(instanceId)}><X size={14} /></button>
    </div>
    <div className="preview-controls" role="toolbar" aria-label="Preview">
      <button type="button" title="Back" aria-label="Back" disabled={!status?.canBack} onClick={() => void act('back')}><ArrowLeft size={14} /></button>
      <button type="button" title="Forward" aria-label="Forward" disabled={!status?.canForward} onClick={() => void act('forward')}><ArrowRight size={14} /></button>
      <button type="button" title="Reload (F5)" aria-label="Reload" disabled={!ready} onClick={() => void act('reload')}><RefreshCw size={14} /></button>
      <form onSubmit={e => { e.preventDefault(); go(address); }}>
        <input aria-label="Web address or file" value={address} spellCheck={false} placeholder="Web address or file path"
          onChange={e => setTyped(e.target.value)} onFocus={e => e.target.select()} onBlur={() => { if (typed === status?.address) setTyped(null); }}
          onKeyDown={e => { if (e.key === 'Escape') { setTyped(null); e.currentTarget.blur(); } }} />
      </form>
      {local && <button type="button" className={autoReload ? 'preview-on preview-wide' : 'preview-wide'} aria-pressed={autoReload} aria-label="Reload when the file changes"
        title={autoReload ? 'Reloads by itself when the file is saved' : 'Does not reload by itself'} onClick={() => usePreviewStore.getState().setAutoReload(!autoReload)}>
        {autoReload ? <RefreshCw size={14} /> : <RefreshCwOff size={14} />}<small>Auto</small></button>}
      <button type="button" title="Find on this page" aria-label="Find on this page" aria-pressed={finding} disabled={!ready} onClick={() => finding ? closeFind() : setFinding(true)}><Search size={14} /></button>
      <select className="preview-wide" aria-label="Page width" title="Page width" value={width} disabled={!ready} onChange={e => usePreviewStore.getState().setWidth(instanceId, e.target.value as PreviewWidth)}>
        <option value="full">Full width</option><option value="phone">Phone</option><option value="tablet">Tablet</option><option value="desktop">Desktop</option>
      </select>
      {width === 'full' && <span className="preview-zoom preview-wide">
        <button type="button" title="Zoom out" aria-label="Zoom out" disabled={!ready || zoom <= 0.3} onClick={() => setZoom(Math.max(0.25, zoom / 1.1))}>−</button>
        <button type="button" title="Reset zoom" aria-label="Reset zoom" disabled={!ready} onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
        <button type="button" title="Zoom in" aria-label="Zoom in" disabled={!ready || zoom >= 4.5} onClick={() => setZoom(Math.min(5, zoom * 1.1))}>+</button>
      </span>}
      <button type="button" className="preview-wide" title="Developer tools (F12)" aria-label="Developer tools" disabled={!ready} onClick={() => void act('devtools')}><Code2 size={14} /></button>
      {local && <button type="button" title="Show in folder" aria-label="Show in folder" onClick={() => void act('folder')}><FolderOpen size={14} /></button>}
      {status?.opens !== false && <button type="button" title={local ? 'Open in default app' : 'Open in default browser'} aria-label={local ? 'Open in default app' : 'Open in default browser'}
        disabled={!ready} onClick={() => void act('external')}><ExternalLink size={14} /></button>}
    </div>
    {finding && <form className="preview-find" role="search" onSubmit={e => { e.preventDefault(); void act('find-next'); }}>
      <input ref={search} aria-label="Find" placeholder="Find on this page" onChange={e => void act('find', { text: e.target.value })}
        onKeyDown={e => { if (e.key === 'Escape') closeFind(); else if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); void act('find-previous'); } }} />
      <button type="button" title="Previous (Shift+Enter)" aria-label="Previous match" onClick={() => void act('find-previous')}><ChevronUp size={14} /></button>
      <button type="submit" title="Next (Enter)" aria-label="Next match"><ChevronDown size={14} /></button>
      <button type="button" title="Close" aria-label="Close find" onClick={closeFind}><X size={14} /></button>
    </form>}
    {problem && <div className="browser-error" role="alert">{problem}<button type="button" onClick={() => show(true)}>Retry</button></div>}
    {!problem && !!status?.missing && (status.project || status.shallow) && <div className="preview-notice" role="status">
      <span>{!status.shallow ? 'Some files of this page are outside its folder.'
        : status.project ? 'This page asks for files in other folders here.' : 'This page can only use files next to it. To use more, move it to a folder of its own.'}</span>
      {status.project && <button type="button" title={`Lets pages in ${status.project} use ${status.shallow ? 'everything in that folder' : 'files of that project'}. Hidden files such as .env stay private.`}
        onClick={() => allowProject(status.project!)}>{status.shallow ? 'Allow this folder' : 'Allow project folder'}</button>}
    </div>}
    <div ref={stage} className="preview-stage">
      <div ref={surface} className="browser-surface" data-browser-surface={instanceId} data-fullscreen={fullscreen || undefined} style={wanted ? { maxWidth: wanted } : undefined}>
        <div className="browser-placeholder">
          <MonitorPlay size={32} aria-hidden="true" />
          {empty || !ready ? <>
            <strong>Preview</strong>
            <span>Web pages, HTML files, video, sound, pictures, PDF and text.<br />Type an address above, drop a file here, or click a file path in a chat.</span>
            <button type="button" className="btn btn-secondary" onClick={() => void choose()}>Choose a file…</button>
          </> : <span>{clickToFocus ? 'Click to focus and interact' : title}</span>}
        </div>
      </div>
    </div>
  </div>;
}
