import React, { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import AnsiToHtml from 'ansi-to-html';
import { followLink } from '../../lib/openLink';
import type { Components } from 'react-markdown';
import { markdownBlocks } from '../../lib/markdownBlocks';
import { looksLikePath, openPath, pathHint, resolvePath, PATH_SCHEME, remarkPaths, useChatCwd, type OpenedPath } from '../../lib/openPath';

const ansiConverter = new AnsiToHtml({
  fg: '#e0e0e0',
  bg: 'transparent',
  newline: true,
  escapeXML: true,
});

interface MarkdownRendererProps {
  content: string;
  className?: string;
}

/** Extract plain text from React children (for copy button) */
function extractText(children: React.ReactNode): string {
  if (typeof children === 'string') return children;
  if (typeof children === 'number') return String(children);
  if (Array.isArray(children)) return children.map(extractText).join('');
  if (React.isValidElement(children)) {
    const el = children as React.ReactElement<{ children?: React.ReactNode }>;
    return extractText(el.props.children);
  }
  return '';
}

function LocalPathLink({ path, cwd, inline, children }: {
  path: string; cwd: string | null | undefined; inline?: boolean; children: React.ReactNode;
}) {
  const [target, setTarget] = useState<OpenedPath | null>(null);
  useEffect(() => {
    let active = true;
    setTarget(null);
    if (cwd !== null) void resolvePath(path, cwd).then(found => { if (active) setTarget(found); });
    return () => { active = false; };
  }, [path, cwd]);
  const Tag = inline ? 'code' : 'span';
  return <Tag className={`${inline ? 'md-inline-code' : ''}${target ? ' md-link md-path' : ''}`}
    role={target ? 'link' : undefined} tabIndex={target ? 0 : undefined}
    title={target ? pathHint(target) : undefined}
    data-path={target ? path : undefined}
    onClick={target && cwd !== null ? e => void openPath(path, cwd, e) : undefined}
    onKeyDown={target && cwd !== null ? e => { if (e.key === 'Enter') { e.preventDefault(); void openPath(path, cwd, e); } } : undefined}>
    {children}
  </Tag>;
}

/** At most 8 redraws a second while text streams in. Any other text at once. */
const REDRAW_MS = 125;
function usePaced(content: string): string {
  const [shown, setShown] = useState(content);
  const latest = useRef(content);
  latest.current = content;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const drawn = useRef(0);
  const streaming = content !== shown && content.startsWith(shown);
  useEffect(() => {
    if (content === shown) return;
    timer.current ??= setTimeout(() => {
      timer.current = undefined;
      drawn.current = performance.now();
      setShown(latest.current);
    }, Math.max(0, drawn.current + REDRAW_MS - performance.now()));
  }, [content, shown]);
  useEffect(() => () => { clearTimeout(timer.current); timer.current = undefined; }, []);
  return streaming ? shown : content;
}

/** New functions would be new element types: React would build the whole text
 * again for every word, and a selection in it would be lost. */
function markdownComponents(cwd: string | null | undefined): Components {
  return {
    // pre: render a fragment to avoid nesting issues; code handles the wrapper
    pre({ children }) {
      return <>{children}</>;
    },

    // code: handles both inline and block code
    code({ className: cls, children, ...props }) {
      const hasLanguage = cls?.includes('language-');
      const text = extractText(children);

      // Inline code; a path opens its folder (or reveals the file) on click.
      if (!hasLanguage) {
        if (looksLikePath(text, true)) {
          return <LocalPathLink path={text.trim()} cwd={cwd} inline>{children}</LocalPathLink>;
        }
        return (
          <code className="md-inline-code" {...props}>
            {children}
          </code>
        );
      }

      // Block code
      const lang = cls?.replace('language-', '').split(' ')[0] ?? 'code';
      const hasAnsi = /\x1b\[/.test(text);

      return (
        <div className="md-code-block">
          <div className="md-code-header">
            <span className="md-code-lang">{lang}</span>
            <button
              className="md-code-copy"
              onClick={() => navigator.clipboard.writeText(text.replace(/\n$/, '')).catch(() => {})}
              type="button"
            >
              Copy
            </button>
          </div>
          {hasAnsi ? (
            <code
              className={cls}
              dangerouslySetInnerHTML={{ __html: ansiConverter.toHtml(text) }}
            />
          ) : (
            <code className={cls} {...props}>
              {children}
            </code>
          )}
        </div>
      );
    },

    // Wrap tables in a scrollable container
    table({ children }) {
      return (
        <div className="md-table-wrapper">
          <table className="md-table">{children}</table>
        </div>
      );
    },

    // Links open in the browser; `path:` links open the file manager.
    a({ href, children }) {
      const isPath = href?.startsWith(PATH_SCHEME);
      if (isPath) {
        let path: string;
        try { path = decodeURIComponent(href!.slice(PATH_SCHEME.length)); } catch { return <>{children}</>; }
        return <LocalPathLink path={path} cwd={cwd}>{children}</LocalPathLink>;
      }
      return (
        <a href={href} onClick={followLink} className="md-link" rel="noreferrer">
          {children}
        </a>
      );
    },

    // Images in markdown content
    img({ src, alt }) {
      if (!src) return null;
      return <img src={src} alt={alt ?? ''} className="md-image" loading="lazy" />;
    },

    // Blockquotes
    blockquote({ children }) {
      return <blockquote className="md-blockquote">{children}</blockquote>;
    },
  };
}
// Made once: it registers 37 languages.
const highlight = rehypeHighlight();
const remarkPlugins = [remarkGfm, remarkPaths], rehypePlugins = [() => highlight];
const urlTransform = (url: string, key: string) => key === 'href' && !url.startsWith('#') && (url.startsWith(PATH_SCHEME) || looksLikePath(url, true))
  ? url.startsWith(PATH_SCHEME) ? url : PATH_SCHEME + encodeURIComponent(url)
  : defaultUrlTransform(url);

/** Finished parts of a growing text are not parsed again. */
const MarkdownBlock = React.memo(function MarkdownBlock({ text, components }: { text: string; components: Components }) {
  return <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} urlTransform={urlTransform} components={components}>
    {text}
  </ReactMarkdown>;
});

export const MarkdownRenderer = React.memo(function MarkdownRenderer({ content, className }: MarkdownRendererProps) {
  const cwd = useChatCwd();
  const components = useMemo(() => markdownComponents(cwd), [cwd]);
  const shown = usePaced(content);
  const blocks = useMemo(() => markdownBlocks(shown), [shown]);

  return (
    <div className={`markdown-content ${className ?? ''}`}>
      {blocks.map((text, i) => <React.Fragment key={i}>{i > 0 && '\n'}<MarkdownBlock text={text} components={components} /></React.Fragment>)}
    </div>
  );
});

export default MarkdownRenderer;
