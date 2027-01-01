// The small window above other apps, opened by src-tauri/src/computer/popup.rs.
import { createRoot } from 'react-dom/client';
import { AskWindow, type Asked } from './components/computer/AskWindow';
import './styles/global.css';
import './styles/themes.css';

try {
  const saved = JSON.parse(localStorage.getItem('tessera-settings') ?? '{}');
  document.documentElement.setAttribute('data-theme', saved.state?.settings?.theme ?? 'dark');
} catch { /* the default theme */ }

const asked = (window as { __ask?: Asked }).__ask;
if (asked) createRoot(document.getElementById('root')!).render(<AskWindow asked={asked} />);
