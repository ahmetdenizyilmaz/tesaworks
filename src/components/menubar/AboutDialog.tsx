import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, ExternalLink, Keyboard, RotateCw, Search, Sparkles, X } from 'lucide-react';
import { open } from '@tauri-apps/plugin-shell';
import { BUILD_LABEL, BUILD_LOCAL_EDITS, BUILD_REVISION, buildDateLabel } from '../../lib/buildInfo';
import { githubRepository, hasBuildRevision, updateMessage, useMainUpdates } from '../../lib/mainUpdates';
import { RELEASES, useChangelog } from '../../lib/changelog';
import { AppIcon } from '../icons/AppIcon';
import { ReleaseNotes } from './ReleaseNotes';
import './about.css';

interface AboutDialogProps { isOpen: boolean; onClose: () => void }

const SHORTCUTS: { key: string; label: string }[] = [
  { key: 'F11', label: 'Maximize / Restore Focused Panel' },
  { key: 'Ctrl+Z', label: 'Undo Panel Close / Resize (outside text inputs)' },
  { key: 'Ctrl+Y', label: 'Redo Panel Close / Resize (outside text inputs)' },
  { key: 'Alt+0–9', label: 'Assign Number to Focused Panel' },
  { key: 'Ctrl+0–9', label: 'Focus Assigned Panel' },
  { key: 'Hold Ctrl', label: 'Show Panel Shortcut Numbers' },
  { key: 'Hold Alt', label: 'Show Red Shortcut Assignment Labels' },
  { key: 'Ctrl+Tab', label: 'Next Panel' },
  { key: 'Ctrl+Shift+Tab', label: 'Previous Panel' },
  { key: 'Ctrl+N', label: 'New Instance (dialog)' },
  { key: 'Ctrl+Shift+N', label: 'Quick Instance' },
  { key: 'Ctrl+S', label: 'Save Workspace' },
  { key: 'Ctrl+O', label: 'Load Workspace' },
  { key: 'Ctrl+G', label: 'Toggle Office View' },
  { key: 'Ctrl+M', label: 'CLAUDE.md Editor' },
  { key: 'Ctrl+,', label: 'Settings' },
  { key: 'Escape', label: 'Close Dialog' },
];

export const AboutDialog: React.FC<AboutDialogProps> = ({ isOpen, onClose }) => {
  const ref = useRef<HTMLDivElement>(null), [search,setSearch] = useState(''), [linkError,setLinkError] = useState('');
  const { result, checking, progress, error, restartHeld, restarting, check, download, restart, cancelRestart } = useMainUpdates();
  const showNews = useChangelog(s => s.show);
  const downloading = progress !== null;
  const ready = result?.kind === 'ready';
  useEffect(() => {
    if (!isOpen) return;
    const previous = document.activeElement as HTMLElement | null;
    setSearch(''); setLinkError(''); ref.current?.focus();
    return () => { if(previous?.isConnected) previous.focus({preventScroll:true}); };
  }, [isOpen]);
  if (!isOpen) return null;
  const shortcuts = SHORTCUTS.filter(s=>`${s.key} ${s.label}`.toLowerCase().includes(search.toLowerCase()));
  return <div className="dialog-overlay" data-browser-overlay onClick={e=>{if(e.target===e.currentTarget)onClose();}}>
    <div ref={ref} className="tessera-about" role="dialog" aria-modal="true" aria-labelledby="about-title" tabIndex={-1} onKeyDown={e=>{
      e.stopPropagation();if(e.key==='Escape'){e.preventDefault();onClose();}
      if(e.key==='Tab'){const items=[...e.currentTarget.querySelectorAll<HTMLElement>('button,input,a')];const first=items[0],last=items.at(-1);if(e.shiftKey&&(document.activeElement===first||document.activeElement===ref.current)){e.preventDefault();last?.focus();}else if(!e.shiftKey&&(document.activeElement===last||document.activeElement===ref.current)){e.preventDefault();first?.focus();}}
    }}>
      <header><div className="about-brand"><AppIcon size={48} /><div><span className="about-eyebrow">Your work, together</span><h2 id="about-title">TesaWorks</h2></div></div><button type="button" className="about-close" aria-label="Close About" onClick={onClose}><X size={19}/></button></header>
      <div className="about-content">
        <div className="about-build"><span>{BUILD_LABEL}</span><small>Built {buildDateLabel()}{BUILD_LOCAL_EDITS && ' · includes local edits'}</small></div>
        <div className="about-update">
          <div role="status">
            {ready && <CheckCircle2 size={15} aria-hidden="true" />}
            {restarting ? 'Restarting TesaWorks…' : checking ? 'Checking GitHub main…' : downloading
              ? progress === 100 ? 'Verifying and preparing update…' : `Downloading update… ${progress}%`
              : error || updateMessage(result)}
          </div>
          {downloading && <progress aria-label="Update download" value={progress} max={100} />}
          {result?.kind === 'available' && !error && !checking && <small>
            {downloading ? 'You can close this dialog and keep working.' : 'Update & Restart reopens TesaWorks with your panels. Download & Update waits for your next launch.'}
          </small>}
          {restartHeld && <div className="about-restart-held" role="alert">
            <span>{restartHeld}</span>
            <button type="button" className="btn btn-primary" onClick={() => void restart(true)}>Restart anyway</button>
            <button type="button" className="btn btn-secondary" onClick={cancelRestart}>Not now</button>
          </div>}
          <div className="about-update-actions">
            {result?.kind === 'available' && !downloading && <>
              <button type="button" className="btn btn-primary" disabled={checking || restarting} onClick={() => void download(true)}>
                <RotateCw size={13} aria-hidden="true" /> Update &amp; Restart
              </button>
              <button type="button" className="btn btn-secondary" disabled={checking || restarting} onClick={() => void download()}>
                <Download size={13} aria-hidden="true" /> Download &amp; Update
              </button>
            </>}
            {result?.kind !== 'available' && !restartHeld && <button type="button" className={`btn ${ready ? 'btn-primary' : 'btn-secondary'}`} disabled={checking || restarting} onClick={() => void restart()}>
              <RotateCw size={13} aria-hidden="true" /> {ready ? 'Restart now' : 'Restart'}
            </button>}
            {!ready && !downloading && <button type="button" className="btn btn-secondary" disabled={checking || !hasBuildRevision} onClick={() => void check()}>
              Check for updates
            </button>}
            {(result?.kind === 'available' || result?.kind === 'ready') && <button type="button" className="btn btn-secondary" onClick={() => {
              void open(`${githubRepository}/compare/${BUILD_REVISION}...${result.tip}`).catch(() => setLinkError('Could not open GitHub in your browser.'));
            }}>View changes <ExternalLink size={12} aria-hidden="true" /></button>}
          </div>
        </div>
        <p className="about-description">AI agents, terminals, and apps in one flexible workspace. Use Claude Code, Codex, OpenCode, Antigravity, cloud models, and local models side by side. Arrange panels and keep your conversations together.</p>
        <div className="about-credit"><div><span>Created by</span><strong>Ahmet Deniz YILMAZ</strong></div><a href="https://ady.com.tr" onClick={e=>{e.preventDefault();void open('https://ady.com.tr').catch(()=>setLinkError('Could not open the browser. Visit ady.com.tr in your browser.'));}}>ady.com.tr<ExternalLink size={13}/></a></div>
        {linkError&&<p role="alert" className="about-link-error">{linkError}</p>}
        <section className="about-news" aria-labelledby="about-news-title">
          <div className="about-news-heading"><h3 id="about-news-title"><Sparkles size={16} aria-hidden="true"/>What’s new</h3>
            <label className="form-checkbox-label"><input type="checkbox" checked={showNews} onChange={e => useChangelog.getState().setShow(e.target.checked)} />Show after updates</label></div>
          <div className="about-news-scroll" tabIndex={0} role="region" aria-label="Release notes">
            {RELEASES.map((release, i) => <details key={release.version} open={i === 0}>
              <summary>{release.version}<small>{release.date}</small></summary><ReleaseNotes notes={release.notes} />
            </details>)}
          </div>
        </section>
        <section className="about-keys" aria-labelledby="about-keys-title"><div className="about-keys-heading"><h3 id="about-keys-title"><Keyboard size={16}/>Keyboard shortcuts</h3><label><Search size={13}/><input type="search" aria-label="Find a keyboard shortcut" placeholder="Find shortcut" value={search} onChange={e=>setSearch(e.target.value)}/></label></div>
          <div className="about-keys-scroll" tabIndex={0} role="region" aria-label="Browse keyboard shortcuts"><div className="about-keys-grid">{shortcuts.map(s=><div className="about-key" key={s.key}><kbd>{s.key}</kbd><span>{s.label}</span></div>)}</div>{!shortcuts.length&&<p className="about-empty">No matching shortcuts.</p>}</div>
        </section>
        <p className="about-note">An independent app. Provider names and trademarks belong to their respective owners.</p>
      </div>
      <footer><span>A little space for better work.</span><button className="btn btn-primary" type="button" onClick={onClose}>Done</button></footer>
    </div>
  </div>;
};
