import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { writeFile, writeTextFile } from '@tauri-apps/plugin-fs';
import { ArrowLeft, ArrowRight, Download, Film, Play, Pause, SlidersHorizontal } from 'lucide-react';
import {
  defaults,
  dateRange,
  isoDay,
  makeStory,
  sections,
  type Aspect,
  type Language,
  type Period,
  type Report,
  type Section,
  type Story,
} from './story';
import { slideSvg } from './artwork';
import { storyHtml, storyVideo, videoMime } from './export';
import './wrapped.css';

export default function WrappedPanel() {
  const [lang, setLang] = useState<Language>('en'),
    [aspect, setAspect] = useState<Aspect>('16:9'),
    [period, setPeriod] = useState<Period>('1');
  const [range, setRange] = useState(() => dateRange(1)),
    [advanced, setAdvanced] = useState(false),
    [selected, setSelected] = useState<Section[]>(defaults);
  const [story, setStory] = useState<Story | null>(null),
    [index, setIndex] = useState(0),
    [playing, setPlaying] = useState(false);
  const [busy, setBusy] = useState<'scan' | 'html' | 'video' | null>(null),
    [progress, setProgress] = useState(0),
    [error, setError] = useState(''),
    [saved, setSaved] = useState(''),
    [partial, setPartial] = useState(false);
  const job = useRef<string | null>(null),
    encoding = useRef<AbortController | null>(null),
    mounted = useRef(true);
  const lastScan = useRef<{ report: Report; readAt: number } | null>(null);
  const tr = (en: string, turkish: string) => (lang === 'en' ? en : turkish);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (job.current) void invoke('wrapped_cancel', { id: job.current }).catch(() => {});
      encoding.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (!playing || !story) return;
    if (index >= story.slides.length - 1) {
      setPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => setIndex((i) => i + 1), 4000);
    return () => clearTimeout(timer);
  }, [index, playing, story]);
  function setWindow(value: Period) {
    setPeriod(value);
    if (value !== 'custom') setRange(dateRange(Number(value)));
    setError('');
  }
  function toggle(id: Section) {
    setSelected((old) => (old.includes(id) ? old.filter((s) => s !== id) : [...old, id]));
  }
  function cancel() {
    if (job.current) {
      void invoke('wrapped_cancel', { id: job.current }).catch(() => {});
    }
    encoding.current?.abort();
  }
  const valid = !!(
    range.start &&
    range.end &&
    range.start <= range.end &&
    range.end <= isoDay(new Date()) &&
    range.start >= '1970-01-01'
  );
  async function generate() {
    if (!valid || !selected.length || job.current) return;
    const id = crypto.randomUUID();
    job.current = id;
    setBusy('scan');
    setError('');
    setSaved('');
    try {
      // Changing language, aspect ratio or slides can reuse the same local scan.
      const previous = lastScan.current;
      const recent = previous && previous.report.start === range.start && previous.report.end === range.end
        && Date.now() - previous.readAt < 5 * 60_000;
      const r = recent ? previous.report : await invoke<Report>('wrapped_generate', { id, ...range });
      if (!mounted.current) return;
      if (!recent) lastScan.current = { report: r, readAt: Date.now() };
      const result = makeStory(r, selected, lang, aspect);
      setPartial(r.partial);
      if (!result.slides.length)
        setError(tr('No recorded activity in this date range.', 'Bu tarih aralığında kayıtlı etkinlik yok.'));
      else {
        setStory(result);
        setIndex(0);
        setPlaying(false);
      }
    } catch (e) {
      if (mounted.current && String(e) !== 'cancelled') {
        const message = String(e);
        setError(
          message.includes('python_required')
            ? tr(
                'Install Python 3.11 or newer to read local agent history.',
                'Yerel ajan geçmişini okumak için Python 3.11 veya üzerini kurun.',
              )
            : message.includes('already_running')
              ? tr('Another Wrapped report is generating.', 'Başka bir Wrapped raporu hazırlanıyor.')
              : tr(
                  'Could not read local history. Check access to your agent logs and try again.',
                  'Yerel geçmiş okunamadı. Ajan kayıtlarına erişimi kontrol edip tekrar deneyin.',
                ),
        );
      }
    } finally {
      job.current = null;
      if (mounted.current) setBusy(null);
    }
  }
  async function exportStory(kind: 'html' | 'video') {
    if (!story || busy || encoding.current) return;
    const control = new AbortController();
    encoding.current = control;
    setBusy(kind);
    setPlaying(false);
    setError('');
    setSaved('');
    setProgress(0);
    try {
      const ext = kind === 'html' ? 'html' : 'webm';
      const path = await save({
        defaultPath:
          'agentic-coding-wrapped_' +
          range.start +
          '_' +
          range.end +
          '_' +
          lang +
          '_' +
          aspect.replace(':', 'x') +
          '.' +
          ext,
        filters: [{ name: kind === 'html' ? 'HTML' : 'WebM', extensions: [ext] }],
      });
      if (!path || control.signal.aborted) return;
      if (kind === 'html') await writeTextFile(path, storyHtml(story));
      else {
        const blob = await storyVideo(story, control.signal, (x) => {
          if (mounted.current) setProgress(Math.round(x * 100));
        });
        control.signal.throwIfAborted();
        await writeFile(path, new Uint8Array(await blob.arrayBuffer()));
      }
      if (mounted.current) setSaved(path);
    } catch (e) {
      if (mounted.current && !control.signal.aborted)
        setError(tr('Export failed. ', 'Dışa aktarılamadı. ') + String(e));
    } finally {
      encoding.current = null;
      if (mounted.current) setBusy(null);
    }
  }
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
                setStory(null);
                setPlaying(false);
                setError('');
                setSaved('');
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
                        onChange={(e) => setRange({ ...range, start: e.target.value })}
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
                        onChange={(e) => setRange({ ...range, end: e.target.value })}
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
                      setLang(e.target.value as Language);
                      setError('');
                    }}
                  >
                    <option value="en">English</option>
                    <option value="tr">Türkçe</option>
                  </select>
                </label>
                <label>
                  {tr('Slide format', 'Slayt biçimi')}
                  <select value={aspect} onChange={(e) => setAspect(e.target.value as Aspect)}>
                    <option value="16:9">16:9 · {tr('Landscape', 'Yatay')}</option>
                    <option value="9:16">9:16 · {tr('Portrait', 'Dikey')}</option>
                  </select>
                </label>
              </div>
              <button
                type="button"
                className="cw-advanced"
                aria-expanded={advanced}
                onClick={() => setAdvanced(!advanced)}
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
                </div>
              )}
              <p className="cw-note">
                {tr(
                  'Reads local Claude Code, Codex and Antigravity logs. Panel messaging comes from TesaWorks. Chats appear by number.',
                  'Yerel Claude Code, Codex ve Antigravity kayıtları okunur. Panel mesajları TesaWorks kayıtlarından alınır. Sohbetler numarayla gösterilir.',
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
            <div
              className={'cw-stage ' + (aspect === '9:16' ? 'portrait' : '')}
              role="img"
              aria-label={story.slides[index].title + ' · ' + story.slides[index].value}
              dangerouslySetInnerHTML={{ __html: slideSvg(story, index) }}
            />
            <div className="cw-player">
              <button
                aria-label={tr('Previous slide', 'Önceki slayt')}
                disabled={!index}
                onClick={() => {
                  setPlaying(false);
                  setIndex((i) => i - 1);
                }}
              >
                <ArrowLeft size={16} />
              </button>
              <button
                disabled={story.slides.length < 2}
                onClick={() => {
                  if (!playing && index === story.slides.length - 1) setIndex(0);
                  setPlaying(!playing);
                }}
              >
                {playing ? <Pause size={15} /> : <Play size={15} />}{' '}
                {playing ? tr('Pause', 'Duraklat') : tr('Play', 'Oynat')}
              </button>
              <output>
                {index + 1} / {story.slides.length}
              </output>
              <button
                aria-label={tr('Next slide', 'Sonraki slayt')}
                disabled={index === story.slides.length - 1}
                onClick={() => {
                  setPlaying(false);
                  setIndex((i) => i + 1);
                }}
              >
                <ArrowRight size={16} />
              </button>
            </div>
            <div className="cw-exports">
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
