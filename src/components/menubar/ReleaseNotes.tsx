/** Changelog notes: plain text with **bold** and `code`. */
export function ReleaseNotes({ notes }: { notes: string[] }) {
  return <ul className="release-notes">{notes.map((note, i) => <li key={i}>{
    note.split(/(\*\*[^*]+\*\*|`[^`]+`)/).map((part, j) => part.startsWith('**') ? <strong key={j}>{part.slice(2, -2)}</strong>
      : part.startsWith('`') ? <code key={j}>{part.slice(1, -1)}</code> : part)
  }</li>)}</ul>;
}
