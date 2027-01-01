import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { describe, expect, it } from 'vitest';
import { markdownBlocks } from './markdownBlocks';

const draw = (text: string) => createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, text);
const whole = (text: string) => renderToStaticMarkup(draw(text));
const inParts = (text: string) => renderToStaticMarkup(createElement(Fragment, null, ...markdownBlocks(text).flatMap((block, i) => i ? ['\n', draw(block)] : [draw(block)])));
const PARTS = [
  'A paragraph\nover two lines.', '# Heading', 'Setext\n---', '---', '- one\n- two', '- loose\n\n- list', '1. first\n\n   more of it\n2. second', '10) ten', '* star\n\n  ```js\n  let a;\n\n  let b;\n  ```',
  '- ```\n  code\n  ```', '1.  deep\n\n    ```\n    x\n\n    y\n    ```', '```ts\nconst a = 1;\n\nconst b = 2;\n```', '~~~\n```\n\ntext\n~~~', '````\n```\n\ninner\n```\n````', '```\n    ```\n\nstill code\n```', '  ```\ncode\n\nmore\n  ```',
  '```inline``` text', '> quote\nlazy\n\n> again', '> ```\n> code', '| a | b |\n|---|---|\n| 1 | 2 |', '    indented\n\n    code', '\ttab code', '- [ ] task\n- [x] done', '**bold** `a\nb` ~~no~~ https://example.com', '-', '1.', 'a\u00a0\n\u00a0\nb', 'line  \nbreak',
  '<b>html</b>', '<!-- a\n\nb -->', '[ref]: https://example.com', 'see [ref] and [^1]', '[^1]: note\n\n    more', '> [quoted]: https://example.com', '[quoted]', '- item\n\n  ```\n  never closed', '```', '```js',
];

describe('markdownBlocks', () => {
  it('cuts only between parts that do not belong together', () => {
    expect(markdownBlocks('one\n\ntwo\n\n- a\n\n- b\n\n```\nx\n\ny\n```\n\nend')).toEqual(['one\n\n', 'two\n\n- a\n\n- b\n\n', '```\nx\n\ny\n```\n\n', 'end']);
    expect(markdownBlocks('')).toEqual(['']);
    expect(markdownBlocks('text [x]\n\n[x]: https://example.com')).toHaveLength(1);
  });

  it('draws the same as the whole text, for every pair and for long mixtures', { timeout: 60_000 }, () => {
    for (const a of PARTS) for (const b of PARTS) {
      const text = `${a}\n\n${b}\n\nend`;
      expect(inParts(text), JSON.stringify(text)).toBe(whole(text));
    }
    let seed = 7;
    const pick = (n: number) => (seed = seed * 16807 % 2147483647) % n;
    for (let round = 0; round < 400; round++) {
      let text = '';
      for (let i = 0; i < 7; i++) text += PARTS[pick(PARTS.length)] + ['\n', '\n\n', '\n\n', '\r\n\r\n', '\n \n'][pick(5)];
      text = text.slice(0, text.length - pick(12)); // as if it were still being written
      expect(inParts(text), JSON.stringify(text)).toBe(whole(text));
    }
  });

  it('keeps finished parts while a text grows', () => {
    const text = 'Intro\n\n## Steps\n\nFirst paragraph.\n\n```js\nlet a;\n\nlet b;\n```\n\nDone with words';
    let before: string[] = [];
    for (let end = 1; end <= text.length; end++) {
      const now = markdownBlocks(text.slice(0, end));
      expect(now.slice(0, before.length - 1)).toEqual(before.slice(0, -1));
      before = now;
    }
    expect(before).toHaveLength(5);
  });
});
