import { useEffect, useRef, useState } from 'react';
import { Sparkles, X } from 'lucide-react';
import { useChangelog } from '../../lib/changelog';
import { ReleaseNotes } from './ReleaseNotes';
import './about.css';

/** Shown once after an update, when nothing else is asking for attention. */
export function WhatsNewDialog() {
  const news = useChangelog(s => s.news);
  const [free, setFree] = useState(false);
  const [hide, setHide] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!news.length || free) return;
    const look = () => { if (!document.querySelector('.dialog-overlay, [role="dialog"]')) setFree(true); };
    look();
    const timer = setInterval(look, 500);
    return () => clearInterval(timer);
  }, [news, free]);
  const open = free && news.length > 0;
  useEffect(() => { if (open) ref.current?.focus(); }, [open]);
  if (!open) return null;
  const close = () => useChangelog.getState().dismiss(!hide);
  return <div className="dialog-overlay" data-browser-overlay onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div ref={ref} className="tessera-about whats-new" role="dialog" aria-modal="true" aria-labelledby="whats-new-title" tabIndex={-1} onKeyDown={e => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      if (e.key === 'Tab') {
        const items = [...e.currentTarget.querySelectorAll<HTMLElement>('button, input, [tabindex="0"]')], at = items.indexOf(document.activeElement as HTMLElement);
        e.preventDefault();
        items.at(at < 0 ? (e.shiftKey ? -1 : 0) : (at + (e.shiftKey ? -1 : 1)) % items.length)?.focus();
      }
    }}>
      <header><div className="about-brand"><Sparkles size={28} aria-hidden="true" /><div><span className="about-eyebrow">TesaWorks was updated</span><h2 id="whats-new-title">What’s new</h2></div></div>
        <button type="button" className="about-close" aria-label="Close" onClick={close}><X size={19} /></button></header>
      <div className="about-content" tabIndex={0} role="region" aria-label="Release notes">
        {news.map(release => <section key={release.version}><h3>{release.version}<small>{release.date}</small></h3><ReleaseNotes notes={release.notes} /></section>)}
      </div>
      <footer><label className="form-checkbox-label"><input type="checkbox" checked={hide} onChange={e => setHide(e.target.checked)} />Don’t show this after updates</label>
        <button type="button" className="btn btn-primary" onClick={close}>Done</button></footer>
    </div>
  </div>;
}
