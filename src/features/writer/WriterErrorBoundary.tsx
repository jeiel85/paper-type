import { Component, type ErrorInfo, type ReactNode } from 'react';
import { writeSnapshot } from '../../core/storage/recovery';
import { currentDraft, markCrashed, type Draft } from './draft';

type State = { failed: boolean; draft: Draft | null; kept: boolean; copied: 'idle' | 'done' | 'failed' };

/**
 * If the writer itself throws, show the text as plain text instead of a blank
 * page, and keep unsaved text in the recovery snapshot so a reload brings it
 * back (docs/03 §10).
 */
export class WriterErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { failed: false, draft: null, kept: false, copied: 'idle' };

  static getDerivedStateFromError(): Partial<State> {
    // Still in the render phase: the broken writer and its textarea are not removed yet.
    return { failed: true, draft: currentDraft() };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error('PaperType: the writer crashed', error, info.componentStack);
    markCrashed();
    const draft = this.state.draft;
    const kept =
      !!draft &&
      (!draft.unsaved ||
        (draft.writer &&
          writeSnapshot({ noteId: draft.noteId, text: draft.text, savedAt: new Date().toISOString(), base: draft.base })));
    this.setState({ kept });
  }

  private copy = () => {
    const text = this.state.draft?.text ?? '';
    const done = (copied: State['copied']) => this.setState({ copied });
    if (!navigator.clipboard?.writeText) return done('failed');
    navigator.clipboard.writeText(text).then(
      () => done('done'),
      () => done('failed'),
    );
  };

  render() {
    if (!this.state.failed) return this.props.children;
    const { draft, kept, copied } = this.state;
    return (
      <main className="crash" role="alert">
        <h1>화면을 그리다 문제가 생겼어요</h1>
        <p>
          {!draft
            ? '쓰던 글은 브라우저에 저장된 만큼 남아 있어요. 다시 열어 주세요.'
            : kept
              ? '쓰던 글은 아래에 그대로 있고, 다시 열면 이어서 쓸 수 있어요.'
              : '쓰던 글을 저장하지 못했어요. 다시 열기 전에 아래 글을 복사해 두세요.'}
        </p>
        {draft && <textarea className="crash-text" readOnly value={draft.text} aria-label="쓰던 글" />}
        <div className="crash-actions">
          {draft && (
            <button type="button" className="text-button" onClick={this.copy}>
              {copied === 'done' ? '복사했어요' : '글 복사'}
            </button>
          )}
          <button type="button" className="text-button" onClick={() => window.location.reload()}>
            다시 열기
          </button>
        </div>
        {copied === 'failed' && <p>자동 복사가 막혀 있어요. 글을 길게 눌러 직접 복사해 주세요.</p>}
      </main>
    );
  }
}
