import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { wrappedSession } from './session';
import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { writeFile, writeTextFile } from '@tauri-apps/plugin-fs';
import { ArrowLeft, ArrowRight, Download, Film, Play, Pause, SlidersHorizontal, ImageDown, RotateCcw, Maximize, Minimize } from 'lucide-react';
import {
  benchmarkPreview,
  dateRange,
  isoDay,
  makeStory,
  sections,
  type Aspect,
  type Language,
  type Period,
  type Report,
  type Section,
} from './story';
import { slideSvg } from './artwork';
import { installPresentation } from './presentation.js';
import { storyHtml, storyVideo, storyImage, videoMime } from './export';
import './wrapped.css';

export default function WrappedPanel({ instanceId }: { instanceId: string }) {
  const session = wrappedSession(instanceId);
  const { lang, aspect, period, range, advanced, selected, compareTokens, story, index, busy, progress, error, saved, partial } = useStore(session.store);
  const patch = session.store.setState;
  // Only the clock belongs to this view. Returning to the folder pauses at the
  // same slide, even if a background job finished while the view was away.
  const [playing, setPlaying] = useState(false);
  const player = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (story && player.current) return installPresentation(player.current);
  }, [story]);
  const tr = (en: string, turkish: string) => (lang === 'en' ? en : turkish);
  const artwork = useMemo(() => story ? { __html: slideSvg(story, index) } : undefined, [story, index]);
  useEffect(() => {
    if (!playing || !story) return;
    if (index >= story.slides.length - 1) {
      setPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => patch({ index: index + 1 }), 6000);
    return () => clearTimeout(timer);
  }, [index, playing, story, patch]);

  function seek(position: number) {
    if (!story) return;
    setPlaying(false);
    patch({ index: Math.max(0, Math.min(position, story.slides.length - 1)) });
  }
  function play() {
    if (!story) return;
    if (!playing && index === story.slides.length - 1) patch({ index: 0 });
    setPlaying(!playing);
  }
  function setWindow(value: Period) {
    patch({ period: value, range: value === 'custom' ? range : dateRange(Number(value)), error: '' });
  }
  function toggle(id: Section) {
    patch({ selected: selected.includes(id) ? selected.filter(s => s !== id) : [...selected, id] });
  }
  function cancel() { session.operation?.abort(); }
  const valid = !!(range.start && range.end && range.start <= range.end &&
    range.end <= isoDay(new Date()) && range.start >= '1970-01-01');

  async function generate() {
    if (!valid || !selected.length || session.operation) return;
    const id = crypto.randomUUID();
    const control = new AbortController();
    session.operation = control;
    control.signal.addEventListener('abort', () => {
      void invoke('wrapped_cancel', { id }).catch(() => {});
    }, { once: true });
    patch({ busy: 'scan', error: '', saved: '' });
    try {
      const previous = session.lastScan;
      const recent = previous && previous.report.start === range.start && previous.report.end === range.end
        && Date.now() - previous.readAt < 5 * 60_000;
      const report = recent ? previous.report : await invoke<Report>('wrapped_generate', { id, ...range });
      if (control.signal.aborted) return;
      if (!recent) session.lastScan = { report, readAt: Date.now() };
      const result = makeStory(report, selected, lang, aspect, compareTokens);
      if (!result.slides.length) {
        patch({ error: tr('No recorded activity in this date range.', 'Bu tarih aralığında kayıtlı etkinlik yok.') });
      } else {
        patch({ story: result, partial: report.partial, index: 0 });
        setPlaying(result.slides.length > 1 && !window.matchMedia('(prefers-reduced-motion: reduce)').matches);
      }
    } catch (e) {
      if (!control.signal.aborted && String(e) !== 'cancelled') {
        const message = String(e);
        patch({ error: message.includes('python_required')
          ? tr('Install Python 3.11 or newer to read local agent history.', 'Yerel ajan geçmişini okumak için Python 3.11 veya üzerini kurun.')
          : message.includes('already_running')
            ? tr('Another Wrapped report is generating.', 'Başka bir Wrapped raporu hazırlanıyor.')
            : tr('Could not read local history. Check access to your agent logs and try again.',
                'Yerel geçmiş okunamadı. Ajan kayıtlarına erişimi kontrol edip tekrar deneyin.') });
      }
    } finally {
      session.operation = null;
      patch({ busy: null });
    }
  }

  async function exportStory(kind: 'html' | 'video' | 'image') {
    if (!story || session.operation) return;
    const control = new AbortController();
    session.operation = control;
    setPlaying(false);
    patch({ busy: kind, error: '', saved: '', progress: 0 });
    try {
      const ext = kind === 'html' ? 'html' : kind === 'image' ? 'png' : 'webm';
      const suffix = kind === 'image' ? '_' + (index + 1) : '';
      const path = await save({
        defaultPath: 'agentic-coding-wrapped_' + range.start + '_' + range.end + '_' +
          lang + '_' + aspect.replace(':', 'x') + suffix + '.' + ext,
        filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
      });
      if (!path || control.signal.aborted) return;
      if (kind === 'html') await writeTextFile(path, storyHtml(story));
      else {
        const blob = kind === 'image' ? await storyImage(story, index) :
          await storyVideo(story, control.signal, x => {
            const percent = Math.round(x * 100);
            if (session.store.getState().progress !== percent) patch({ progress: percent });
          });
        const data = new Uint8Array(await blob.arrayBuffer());
        control.signal.throwIfAborted();
        await writeFile(path, data);
      }
      patch({ saved: path });
    } catch (e) {
      if (!control.signal.aborted) patch({ error: tr('Export failed. ', 'Dışa aktarılamadı. ') + String(e) });
    } finally {
      session.operation = null;
      patch({ busy: null });
    }
  }
  const last = story && index === story.slides.length - 1;
  return (
    <section className="coding-wrapped" aria-label="Agentic Coding Wrapped">
      <div className="cw-content">
        <header className="cw-heading">
          <h2>
            Agentic Coding <em>Wrapped</em>
          </h2>
          {story && (
            <button
              disabled={!!busy}
              onClick={() => {
                setPlaying(false);
                patch({ story: null, index: 0, error: '', saved: '' });
              }}
            >
              <SlidersHorizontal size={14} />
              {tr('Configure', 'Ayarlar')}
            </button>
          )}
        </header>
        {!story ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void generate();
            }}
          >
            <fieldset disabled={!!busy}>
              <p className="cw-intro">
                {tr(
                  'Turn your local coding history into a shareable story.',
                  'Yerel kodlama geçmişinden paylaşılabilir bir hikâye oluştur.',
                )}
              </p>
              <div className="cw-field">
                <span>{tr('Reporting period', 'Rapor dönemi')}</span>
                <div className="cw-pills" role="group" aria-label={tr('Reporting period', 'Rapor dönemi')}>
                  {(['1', '3', '6', '12', 'custom'] as Period[]).map((p, i) => (
                    <button key={p} type="button" aria-pressed={period === p} onClick={() => setWindow(p)}>
                      {
                        [
                          tr('Last month', 'Son ay'),
                          tr('Last 3 months', 'Son 3 ay'),
                          tr('Last 6 months', 'Son 6 ay'),
                          tr('Last year', 'Son yıl'),
                          tr('Custom dates', 'Özel tarihler'),
                        ][i]
                      }
                    </button>
                  ))}
                </div>
                {period === 'custom' ? (
                  <div className="cw-dates">
                    <label>
                      {tr('From', 'Başlangıç')}
                      <input
                        type="date"
                        required
                        min="1970-01-01"
                        max={range.end || isoDay(new Date())}
                        value={range.start}
                        onChange={(e) => patch({ range: { ...range, start: e.target.value } })}
                      />
                    </label>
                    <label>
                      {tr('Through', 'Bitiş')}
                      <input
                        type="date"
                        required
                        min={range.start}
                        max={isoDay(new Date())}
                        value={range.end}
                        onChange={(e) => patch({ range: { ...range, end: e.target.value } })}
                      />
                    </label>
                  </div>
                ) : (
                  <small>
                    {range.start} — {range.end}
                  </small>
                )}
              </div>
              <div className="cw-pair">
                <label>
                  {tr('Report language', 'Rapor dili')}
                  <select
                    value={lang}
                    onChange={(e) => {
                      patch({ lang: e.target.value as Language, error: '' });
                    }}
                  >
                    <option value="en">English</option>
                    <option value="tr">Türkçe</option>
                  </select>
                </label>
                <label>
                  {tr('Slide format', 'Slayt biçimi')}
                  <select value={aspect} onChange={(e) => patch({ aspect: e.target.value as Aspect })}>
                    <option value="16:9">16:9 · {tr('Landscape', 'Yatay')}</option>
                    <option value="9:16">9:16 · {tr('Portrait', 'Dikey')}</option>
                  </select>
                </label>
              </div>
              <button
                type="button"
                className="cw-advanced"
                aria-expanded={advanced}
                onClick={() => patch({ advanced: !advanced })}
              >
                <SlidersHorizontal size={16} />
                {tr('Advanced', 'Gelişmiş')}
                <small>
                  {selected.length} / {sections.length}
                </small>
              </button>
              {advanced && (
                <div className="cw-sections">
                  {sections.map(([id, en, tu]) => (
                    <label key={id}>
                      <input type="checkbox" checked={selected.includes(id)} onChange={() => toggle(id)} />
                      {tr(en, tu)}
                    </label>
                  ))}
                  {selected.includes('tokens') && (
                    <div className="cw-comparison">
                      <label>
                        <input type="checkbox" checked={compareTokens}
                          onChange={e => patch({ compareTokens: e.target.checked })} />
                        {tr('Estimate my token usage percentile', 'Token kullanım yüzdelik dilimimi tahmin et')}
                      </label>
                      {compareTokens && <>
                        <output>{benchmarkPreview(lang)}</output>
                        <small>{tr(
                          'Your daily average includes idle days. Percentile estimates are less reliable for short periods and unusually high or low usage.',
                          'Günlük ortalamana etkinlik olmayan günler de dahildir. Kısa dönemlerde ve çok yüksek ya da düşük kullanımda yüzdelik dilim tahmininin güvenilirliği azalır.',
                        )}</small>
                      </>}
                    </div>
                  )}
                </div>
              )}
              <p className="cw-note">
                {tr(
                  'Uses local Claude Code, Codex, Antigravity and TesaWorks activity logs. Icons show the model or agent. Chat titles stay private.',
                  'Yerel Claude Code, Codex, Antigravity ve TesaWorks etkinlik kayıtları kullanılır. Simgeler modeli veya ajanı gösterir. Sohbet adları gizli kalır.',
                )}
              </p>
              <button className="cw-generate" type="submit" disabled={!valid || !selected.length || !!busy}>
                {tr('Generate Wrapped', 'Wrapped oluştur')}
                <ArrowRight size={16} />
              </button>
            </fieldset>
            {busy === 'scan' && (
              <div className="cw-status" role="status">
                {tr('Reading local coding history…', 'Yerel kodlama geçmişi okunuyor…')}{' '}
                <button type="button" onClick={cancel}>
                  {tr('Cancel', 'İptal')}
                </button>
              </div>
            )}
          </form>
        ) : (
          <>
            <div className={'cw-story ' + (aspect === '9:16' ? 'portrait' : '')}
              ref={player} tabIndex={-1} aria-label="Agentic Coding Wrapped">
              <div className="cw-segments" aria-label={tr('Chapters', 'Bölümler')}>
                {story.slides.map((slide, i) => (
                  <button key={slide.id} type="button" title={slide.title} aria-label={slide.title}
                    className={i < index || last ? 'seen' : i === index && playing ? 'running' : ''}
                    aria-current={i === index ? 'step' : undefined} onClick={() => seek(i)}><span /></button>
                ))}
              </div>
              <div className="cw-stage" key={index} role="img"
                aria-label={story.slides[index].title + ' · ' + story.slides[index].value}
                dangerouslySetInnerHTML={artwork} />
              <div className="cw-player">
                <button className="cw-prev" aria-label={tr('Previous slide', 'Önceki slayt')} disabled={!index} onClick={() => seek(index - 1)}>
                  <ArrowLeft size={16} />
                </button>
                <button className="cw-play" disabled={story.slides.length < 2} onClick={play}>
                  {playing ? <Pause size={15} /> : last ? <RotateCcw size={15} /> : <Play size={15} />}
                  {playing ? tr('Pause', 'Duraklat') : last ? tr('Replay', 'Tekrar oynat') : tr('Play', 'Oynat')}
                </button>
                <output>{index + 1} / {story.slides.length}</output>
                <button className="cw-next" aria-label={tr('Next slide', 'Sonraki slayt')} disabled={!!last} onClick={() => seek(index + 1)}>
                  <ArrowRight size={16} />
                </button>
                <button type="button" className="cw-fullscreen"
                  data-enter={tr('Full screen', 'Tam ekran')} data-exit={tr('Exit full screen', 'Tam ekrandan çık')}>
                  <Maximize size={16} className="cw-expand" />
                  <Minimize size={16} className="cw-shrink" />
                </button>
              </div>
              <p className="cw-fullscreen-error" role="alert" hidden>
                {tr('Full screen is unavailable in this window.', 'Bu pencerede tam ekran kullanılamıyor.')}
              </p>
            </div>
            <div className="cw-exports">
              <button disabled={!!busy} onClick={() => void exportStory('image')}>
                <ImageDown size={15} />
                {tr('Save slide', 'Slaytı kaydet')}
              </button>
              <button disabled={!!busy} onClick={() => void exportStory('html')}>
                <Download size={15} />
                {tr('Export HTML', 'HTML olarak kaydet')}
              </button>
              <button disabled={!!busy || !videoMime()} onClick={() => void exportStory('video')}>
                <Film size={15} />
                {tr('Export video', 'Video olarak kaydet')}
              </button>
            </div>
            {!videoMime() && (
              <p className="cw-note">
                {tr(
                  'This webview does not support WebM recording.',
                  'Bu web görünümü WebM kaydını desteklemiyor.',
                )}
              </p>
            )}
            {busy === 'video' && (
              <div className="cw-status" role="status">
                WebM · {progress}% <button onClick={cancel}>{tr('Cancel', 'İptal')}</button>
              </div>
            )}
            {partial && (
              <p className="cw-note">
                {tr(
                  'Some local records could only be read partially.',
                  'Bazı yerel kayıtlar yalnızca kısmen okunabildi.',
                )}
              </p>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="cw-error">
            {error}
          </p>
        )}
        {saved && (
          <p className="cw-saved" role="status">
            {tr('Saved to ', 'Kaydedildi · ')}
            {saved}
          </p>
        )}
      </div>
    </section>
  );
}
