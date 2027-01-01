/**
 * Cuts Markdown where one top-level part surely ends and another begins, so
 * that a growing text is parsed again only from its last part. Drawn one after
 * the other, the parts give exactly what the whole text gives. When in doubt
 * there is no cut.
 */
export function markdownBlocks(text: string): string[] {
  // These can reach across parts: link targets, footnotes, and HTML with blank lines.
  if (/\r(?!\n)|^ {0,3}<|^[\s>*+\-\d.)]*\[(?:\\.|[^\]\\])+\]:/m.test(text)) return [text];
  const blocks: string[] = [];
  let from = 0, at = 0, blank = false;
  let fence: { mark: string; indent: number } | null = null;
  for (const line of text.split('\n')) {
    const empty = /^[ \t\r]*$/.test(line);
    if (fence) {
      // Code of a list item, which a line without indentation may have ended.
      if (fence.indent && !empty && !/^[ \t]/.test(line)) break;
      const end = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/.exec(line);
      if (end && end[1][0] === fence.mark[0] && end[1].length >= fence.mark.length) fence = null;
    } else {
      if (blank && at > from && /^[^ \t\r]/.test(line) && !/^(?:[-*+]|\d{1,9}[.)])(?:\s|$)/.test(line)) {
        blocks.push(text.slice(from, at));
        from = at;
      }
      // `- ```` starts code in the same line as its list item.
      const start = /^( {0,3}|[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)+)(`{3,}(?=[^`]*$)|~{3,})/.exec(line);
      if (start) fence = { mark: start[2], indent: start[1].length };
    }
    blank = empty;
    at += line.length + 1;
  }
  blocks.push(text.slice(from));
  return blocks;
}
