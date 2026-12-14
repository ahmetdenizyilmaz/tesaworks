import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Gauge, RefreshCw, Terminal } from 'lucide-react';
import './performance.css';

interface FastshStatus {
  enabled: boolean;
  supported: boolean;
  prefer: boolean;
  checkUpdates: boolean;
  latest: string | null;
  version: string;
  pid: number | null;
  error: string | null;
  calls: number;
  commands: number;
  failed: number;
  elapsedMs: number;
  active: number;
}

type Benchmark = { powershell: number; fastsh: number; batch: number };

function BenchmarkResults({ times }: { times: Benchmark }) {
  const rows = [['PowerShell', times.powershell], ['Fastsh', times.fastsh], ['Fastsh batch', times.batch]] as const;
  const longest = Math.max(...rows.map(([, ms]) => ms));
  return (
    <div className="fastsh-results" role="status">
      {rows.map(([label, ms]) => (
        <div key={label}>
          <span>{label}</span>
          <span className="fastsh-bar"><i style={{ width: (100 * ms / longest) + '%' }} /></span>
          <b>{ms.toFixed(ms < 10 ? 2 : 1)} ms</b>
          <span>{label === 'PowerShell' ? 'Baseline' : (times.powershell / ms).toFixed(2) + '×'}</span>
        </div>
      ))}
      <small>Median of 3 rounds. Shorter bars mean less time. Ratios compare PowerShell time with each Fastsh time.</small>
    </div>
  );
}

export function PerformanceSettings() {
  const [info, setInfo] = useState<FastshStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const [release, setRelease] = useState('');
  const [benchmarking, setBenchmarking] = useState(false);
  const [times, setTimes] = useState<Benchmark>();
  const [benchmarkError, setBenchmarkError] = useState('');
  const saving = useRef(false);
  const revision = useRef(0);

  useEffect(() => {
    let closed = false;
    async function refresh() {
      if (closed || saving.current) return;
      const seq = ++revision.current;
      try {
        const next = await invoke<FastshStatus>('fastsh_status');
        if (!closed && seq === revision.current) setInfo(next);
      } catch (e) {
        if (!closed && seq === revision.current) setError(String(e));
      }
    }
    void refresh();
    const timer = setInterval(refresh, 2000);
    return () => { closed = true; clearInterval(timer); };
  }, []);

  async function save(changes: Partial<Pick<FastshStatus, 'enabled' | 'prefer' | 'checkUpdates'>>, retry = false) {
    if (!info || saving.current) return;
    if (changes.enabled === false && info.active &&
        !window.confirm('Turning off Fastsh will interrupt running commands. Turn it off now?')) return;
    saving.current = true;
    ++revision.current;
    setBusy(true);
    setError('');
    try {
      const settings = { enabled: info.enabled, prefer: info.prefer, checkUpdates: info.checkUpdates, ...changes };
      setInfo(await invoke<FastshStatus>('fastsh_configure', { settings, retry }));
    } catch (e) {
      setError(String(e));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  async function benchmark() {
    setBenchmarking(true);
    setTimes(undefined);
    setBenchmarkError('');
    try {
      setTimes(await invoke<Benchmark>('fastsh_benchmark'));
    } catch (e) {
      setBenchmarkError(String(e));
    } finally {
      setBenchmarking(false);
    }
  }

  async function checkVersion() {
    setChecking(true);
    try {
      const latest = await invoke<string>('fastsh_latest');
      setRelease(latest === info?.version ? 'Up to date' : 'GitHub release v' + latest + ' · Updates ship with TesaWorks.');
    } catch (e) {
      setRelease(String(e));
    } finally {
      setChecking(false);
    }
  }

  if (!info) return <p role="status">{error || 'Reading Fastsh settings…'}</p>;
  const state = !info.supported ? 'Unavailable' : !info.enabled ? 'Off'
    : info.error ? 'Unavailable' : info.pid ? 'Running' : 'Starting…';

  return (
    <section className="fastsh-settings" aria-label="Fastsh performance settings">
      <div className="fastsh-head">
        <Terminal size={19} />
        <h4>Fastsh</h4>
        <span>v{info.version}</span>
        <span className="fastsh-state" data-running={!!info.pid} role="status">{state}</span>
      </div>
      <p>Full-access agent panels share one Windows command runner for file searches and parallel commands.</p>
      {!info.supported ? <p>Available on Windows x64 and ARM64.</p> : <>
        <label className="fastsh-option">
          <span>Enable Fastsh<small>Starts with TesaWorks and verifies the GitHub download before running it.</small></span>
          <input type="checkbox" role="switch" aria-label="Enable Fastsh" checked={info.enabled}
            disabled={busy || benchmarking} onChange={e => void save({ enabled: e.target.checked })} />
        </label>
        <label className="fastsh-option">
          <span>Prefer Fastsh<small>Suggest Fastsh to agents for compatible commands. Their native shell stays available.</small></span>
          <input type="checkbox" role="switch" aria-label="Prefer Fastsh" checked={info.prefer}
            disabled={busy || !info.enabled} onChange={e => void save({ prefer: e.target.checked })} />
        </label>
        {(error || info.error) && <div className="fastsh-error" role="alert">
          {error || info.error}
          {info.enabled && !info.pid && <button type="button" className="btn btn-secondary" disabled={busy}
            onClick={() => void save({}, true)}>Retry</button>}
        </div>}
        <p>Turning it off takes effect immediately. Reconnect existing panels after enabling it or changing the preference.</p>
        <dl>
          {[['Commands', info.commands], ['Tool calls', info.calls], ['Active', info.active], ['Failed', info.failed]].map(([label, value]) =>
            <div key={label}><dt>{label}</dt><dd>{value.toLocaleString()}</dd></div>)}
        </dl>
        <p>Since launch · {(info.elapsedMs / 1000).toFixed(1)} s total across calls. Command text is excluded from these counts.</p>
        <div className="fastsh-benchmark">
          <button type="button" className="btn btn-secondary" onClick={() => void benchmark()}
            disabled={!info.enabled || !info.pid || busy || benchmarking}>
            <Gauge size={15} />{benchmarking ? 'Running benchmark…' : 'Benchmark Fastsh'}
          </button>
          <p>Read the first and last lines and search a temporary file. Each command starts a fresh Windows PowerShell process. Fastsh uses its running worker.</p>
          {benchmarkError && <p className="fastsh-error" role="alert">{benchmarkError}</p>}
          {times && <BenchmarkResults times={times} />}
        </div>
        <details>
          <summary>Which panels can use Fastsh?</summary>
          <p>Commands run with your Windows account permissions. Only full-access panels are eligible.</p>
          <ul>
            <li>Claude Code with permission bypass</li>
            <li>Codex with full access and approvals set to never</li>
            <li>OpenCode in Build mode with Allow</li>
            <li>Antigravity with Allow everything, Sandbox off, and TesaWorks panel messaging enabled in Antigravity settings</li>
          </ul>
          <p>Fastsh uses each panel’s working folder. Your provider’s native tools handle interactive sessions.</p>
        </details>
        <div className="fastsh-update">
          <button className="btn btn-secondary" type="button" disabled={checking} onClick={() => void checkVersion()}>
            <RefreshCw size={13} />{checking ? 'Checking…' : 'Check for updates'}
          </button>
          <span role="status">{release || (info.latest && info.latest !== info.version ? 'GitHub release v' + info.latest + ' · Updates ship with TesaWorks.' : '')}</span>
        </div>
        <label className="fastsh-option">
          <span>Check for updates at startup<small>Check GitHub for new releases. TesaWorks only runs its pinned version.</small></span>
          <input type="checkbox" role="switch" aria-label="Check for updates at startup" checked={info.checkUpdates}
            disabled={busy || !info.enabled} onChange={e => void save({ checkUpdates: e.target.checked })} />
        </label>
      </>}
    </section>
  );
}
