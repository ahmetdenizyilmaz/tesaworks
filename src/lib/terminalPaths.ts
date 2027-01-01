import type { IBufferCellPosition, ILink, Terminal } from '@xterm/xterm';
import { findPathReferences, looksLikePath, type PathReference } from './pathDetection';
import { openPath, pathHint, resolvePath, type OpenedPath } from './openPath';
import { activateTerminalLink } from './terminalLinks';

/** Only a selection consisting of one escaped, existing path is normalized.
 * Prose, commands, code and ordinary terminal copies stay byte-for-byte intact. */
export async function terminalSelectionForCopy(text: string, cwd?: string): Promise<string> {
  if (!text.includes('\\_') || /[\r\n]/.test(text)) return text;
  const selection = text.trim();
  const references = findPathReferences(selection);
  if (references.length !== 1 || references[0].path !== selection) return text;
  const target = await resolvePath(selection, cwd);
  return target?.path ?? text;
}

/** OSC 8 file links use the same resolver as detected text. All other URL
 * schemes retain the existing HTTP(S)-only external browser handler. */
export function localTerminalLinkHandler(cwd: () => string | undefined) {
  return (event: MouseEvent, uri: string) => {
    if (looksLikePath(uri, true)) {
      event.preventDefault();
      void openPath(uri, cwd(), event);
    } else activateTerminalLink(event, uri);
  };
}

const PATH_END = /[^\s"'`<>|()[\]{}]+$/u;
const PATH_HEAD = /^(?:[\p{L}\p{N}_.~$%@+#\\/]|-[\p{L}\p{N}])/u;
/** Where agent TUIs break a long name: after a separator or a hyphen. */
const PATH_BREAK = /[\\/]$|[\p{L}\p{N}_]-$/u;

/** Whether `row` really continues the row above. Codex writes rows by moving the
 * cursor, and after a resize they keep the wrapped mark of whatever was there
 * before. A row that xterm wrapped has no gap: the text runs to the last column
 * and on from the first one, with at most a space of its own in between. */
function isContinuation(terminal: Terminal, row: number) {
  const buffer = terminal.buffer.active, line = buffer.getLine(row), above = buffer.getLine(row - 1);
  if (!line?.isWrapped || !above) return false;
  const blank = (at: typeof line, col: number) => !(at.getCell(col)?.getChars() ?? '').trim();
  let gap = 0, last = Math.min(above.length, terminal.cols) - 1;
  // The second cell of a wide character is empty as well.
  while (last >= 0 && blank(above, last) && above.getCell(last)?.getWidth() !== 0) { last--; gap++; }
  for (let col = 0; gap < 2 && col < 2 && blank(line, col); col++) gap++;
  if (gap > 1) return false;
  if (!gap || line.getCell(0)?.getWidth() === 2) return true;
  const end = PATH_END.exec(above.translateToString(true))?.[0] ?? '';
  return !(/[\\/]/.test(end) && PATH_BREAK.test(end));
}

/** Map UTF-16 text offsets to actual cells (wide/combining characters and
 * soft-wrapped paths cannot be mapped using string length / terminal.cols). */
function logicalLine(terminal: Terminal, y: number) {
  const buffer = terminal.buffer.active;
  let first = y - 1, last = y - 1;
  if (!buffer.getLine(first)) return null;
  while (first > 0 && isContinuation(terminal, first) && (y - first) * terminal.cols < 4096) first--;
  while (isContinuation(terminal, last + 1) && (last - first + 1) * terminal.cols < 4096) last++;
  let text = '';
  const starts: IBufferCellPosition[] = [], ends: IBufferCellPosition[] = [];
  const cell = buffer.getNullCell();
  for (let row = first; row <= last; row++) {
    const line = buffer.getLine(row)!;
    for (let col = 0; col < Math.min(line.length, terminal.cols); col++) {
      const current = line.getCell(col, cell)!;
      const width = current.getWidth();
      if (!width) continue;
      const chars = current.getChars();
      // xterm leaves an empty cell when a wide glyph wraps one column early.
      if (!chars && col === terminal.cols - 1 && row < last && buffer.getLine(row + 1)?.getCell(0)?.getWidth() === 2) continue;
      const content = chars || ' ';
      text += content;
      for (let i = 0; i < content.length; i++) {
        starts.push({ x: col + 1, y: row + 1 });
        ends.push({ x: col + width, y: row + 1 });
      }
    }
  }
  return { buffer, first, last, text, starts, ends, cols: terminal.cols };
}

type LogicalLine = NonNullable<ReturnType<typeof logicalLine>>;

/** Agent TUIs (Codex, Claude Code) insert real line breaks: after a separator
 * or a hyphen, or mid-name at the right margin. xterm doesn't mark those rows
 * as wrapped, so the file name lands on the next line without the folder. */
function continuesPath(line: LogicalLine, next: LogicalLine) {
  const text = line.text.trimEnd(), end = PATH_END.exec(text)?.[0];
  if (!end || !PATH_HEAD.test(next.text.trimStart())) return false;
  return PATH_BREAK.test(end) || line.ends[text.length - 1].x >= line.cols - 2;
}

/** The logical line at `y`, joined with neighbours a path may continue into.
 * `segments` locate each original line (text offsets and buffer rows). */
function pathLine(terminal: Terminal, y: number) {
  const line = logicalLine(terminal, y);
  if (!line) return null;
  const lines = [line];
  for (let prev; lines.length < 8 && (prev = logicalLine(terminal, lines[0].first)) && continuesPath(prev, lines[0]);) lines.unshift(prev);
  for (let next; lines.length < 8 && (next = logicalLine(terminal, lines[lines.length - 1].last + 2)) && continuesPath(lines[lines.length - 1], next);) lines.push(next);
  let text = '';
  const starts: IBufferCellPosition[] = [], ends: IBufferCellPosition[] = [];
  const segments = lines.map((part, i) => {
    const from = i ? part.text.length - part.text.trimStart().length : 0;
    const to = i < lines.length - 1 ? part.text.trimEnd().length : part.text.length;
    const segment = { start: text.length, end: text.length + to - from, first: part.first, last: part.last };
    text += part.text.slice(from, to);
    starts.push(...part.starts.slice(from, to));
    ends.push(...part.ends.slice(from, to));
    return segment;
  });
  return { buffer: line.buffer, first: lines[0].first, text, starts, ends, segments, cols: line.cols };
}

export function installTerminalPathLinks(terminal: Terminal, getCwd: () => string | undefined) {
  let disposed = false;
  // xterm 6.0 keeps its last line's links when output changes while the mouse
  // is outside the terminal. There is no public cache-invalidation API. Reset
  // only the lookup position, so its next mouse move asks all providers again.
  const invalidateLookup = () => {
    const linkifier = (terminal as unknown as { _core?: { linkifier?: {
      _activeLine: number; _lastBufferCell?: IBufferCellPosition;
    } } })._core?.linkifier;
    if (linkifier && '_activeLine' in linkifier) {
      linkifier._activeLine = -1;
      linkifier._lastBufferCell = undefined;
    }
  };
  const updates = [terminal.onWriteParsed(invalidateLookup), terminal.onScroll(invalidateLookup)];
  const cache = new Map<string, { expires: number; result: Promise<OpenedPath | null> }>();
  const resolve = (path: string, cwd?: string) => {
    const key = `${cwd ?? ''}\0${path}`;
    const saved = cache.get(key);
    if (saved && saved.expires > Date.now()) return saved.result;
    const result = resolvePath(path, cwd);
    cache.set(key, { result, expires: Date.now() + 3000 });
    if (cache.size > 256) cache.delete(cache.keys().next().value!);
    return result;
  };
  const provider = terminal.registerLinkProvider({
    provideLinks(y, callback) {
      const line = pathLine(terminal, y), cwd = getCwd();
      if (!line || disposed) { callback(undefined); return; }
      const stillCurrent = () => {
        const now = !disposed ? pathLine(terminal, y) : null;
        return now?.buffer === line.buffer && now.first === line.first && now.text === line.text && now.cols === line.cols && getCwd() === cwd;
      };
      // Each row underlines only its own part of a path joined across a break.
      const segment = line.segments.find(s => s.first < y && y <= s.last + 1)!;
      const part = (ref: PathReference) => ({ ...ref, start: Math.max(ref.start, segment.start), end: Math.min(ref.end, segment.end) });
      const onRow = (ref: PathReference) => {
        const { start, end } = part(ref);
        return start < end && line.starts[start]?.y <= y && line.ends[end - 1]?.y >= y;
      };
      const between = (start: number, end: number) => findPathReferences(line.text.slice(start, end))
        .map(ref => ({ ...ref, start: ref.start + start, end: ref.end + start })).filter(onRow);
      // The lines may hold several paths, so try each run of them around this
      // row, and only a path that reaches from the first to the last of the run.
      const at = line.segments.indexOf(segment), joined: PathReference[] = [];
      line.segments.slice(0, at + 1).forEach((first, i) => line.segments.slice(Math.max(at, i + 1)).forEach(last =>
        joined.push(...between(first.start, last.end).filter(ref => ref.start < first.end && ref.end > last.start))));
      joined.sort((a, b) => (b.end - b.start) - (a.end - a.start));
      const own = between(segment.start, segment.end);
      void Promise.all([...joined, ...own].slice(0, 32).map(async ref => ({ ref, target: await resolve(ref.path, cwd) })))
        .then(found => {
          // A joined path is used only when it exists. Otherwise the break was
          // not inside a path, and each line keeps its own references.
          const whole: PathReference[] = [];
          for (const { ref, target } of found) {
            if (target && joined.includes(ref) && !whole.some(w => w.start < ref.end && ref.start < w.end)) whole.push(ref);
          }
          return found.filter(({ ref, target }) => target && (whole.includes(ref) ||
            !whole.some(w => w.start < ref.end && ref.start < w.end))).map(({ ref, target }) => {
            const title = pathHint(target!);
            const leave = () => { if (terminal.element?.title === title) terminal.element.removeAttribute('title'); };
            const { start, end } = part(ref);
            const link: ILink = {
              text: ref.path, range: { start: line.starts[start], end: line.ends[end - 1] },
              activate(event) { event.preventDefault(); if (stillCurrent()) void openPath(ref.path, cwd, event); },
              hover() { if (stillCurrent() && terminal.element) terminal.element.title = title; },
              leave, dispose: leave,
            };
            return link;
          });
        }).then(links => {
          // Async filesystem checks must not attach links to a different frame
          // or a replacement conversation while the terminal is streaming.
          callback(stillCurrent() ? links : undefined);
        });
    },
  });
  return { dispose() { disposed = true; updates.forEach(update => update.dispose()); provider.dispose(); cache.clear(); } };
}
