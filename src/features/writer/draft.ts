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
let crashed = false;

/**
 * After a crash the recovery snapshot holds the newest text (it may include an
 * uncommitted composition). A save that was already running when the writer
 * crashed must neither clear nor overwrite it when it finishes.
 */
export function markCrashed() {
  crashed = true;
}

export function hasCrashed() {
  return crashed;
}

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
