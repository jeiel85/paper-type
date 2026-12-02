/**
 * The open document as the writer sees it right now, for the crash screen
 * (docs/03 §10): when rendering fails, React removes the writer, so the error
 * boundary asks for the text while the old tree is still there.
 */
export type Draft = {
  noteId: string;
  text: string;
  /** `updatedAt` of the stored copy the text is based on (ADR-009). */
  base: string | null;
  /** Only the writing tab may leave a recovery snapshot. */
  writer: boolean;
  unsaved: boolean;
};

let source: (() => Draft) | null = null;

export function setDraftSource(read: () => Draft) {
  source = read;
  return () => {
    if (source === read) source = null;
  };
}

export function currentDraft(): Draft | null {
  try {
    return source?.() ?? null;
  } catch {
    return null;
  }
}
