/** Adds text at the end of a note page after a blank line, as the server does. */
export function appendNoteText(content: string, text: string): string {
  const separator = !content || content.endsWith("\n\n") ? "" : content.endsWith("\n") ? "\n" : "\n\n";
  return content + separator + text;
}

/** Takes out text that was added, or returns null when it was edited since then. */
export function removeNoteText(content: string, text: string): string | null {
  const start = content.lastIndexOf(text);
  if (start < 0) return null;
  const before = content.slice(0, start);
  const after = content.slice(start + text.length);
  if ((before && !before.endsWith("\n")) || (after && !after.startsWith("\n"))) return null;
  const kept = before.replace(/\n{1,2}$/, "");
  return kept ? kept + after : after.replace(/^\n{1,2}/, "");
}
