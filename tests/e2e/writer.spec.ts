import { expect, test, type Page } from '@playwright/test';

const input = (page: Page) => page.locator('.type-input');

async function ready(page: Page) {
  await page.goto('/');
  await expect(input(page)).toBeFocused();
}

async function waitSaved(page: Page) {
  await expect(page.locator('.save-label')).toHaveText('저장됨', { timeout: 5000 });
}

test.describe('Writer P0', () => {
  test('types English, mirrors it in ink and keeps both layers aligned', async ({ page }) => {
    await ready(page);
    await page.keyboard.type('Hello, typewriter. ');
    await page.keyboard.type('A long line that wraps onto the next line of the sheet so both layers must agree.');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Second paragraph.');

    await expect(input(page)).toHaveValue(/Second paragraph\.$/);
    const ink = await page.locator('.ink').innerText();
    expect(ink.replace(/​/g, '')).toContain('Second paragraph.');

    const metrics = await page.evaluate(() => {
      const ta = document.querySelector<HTMLTextAreaElement>('.type-input')!;
      const ink = document.querySelector<HTMLElement>('.ink')!;
      return { ta: ta.getBoundingClientRect().height, ink: ink.getBoundingClientRect().height, scrollTop: ta.scrollTop, scrollHeight: ta.scrollHeight, clientHeight: ta.clientHeight };
    });
    expect(metrics.scrollTop).toBe(0);
    expect(Math.abs(metrics.ta - metrics.ink)).toBeLessThan(1);
    expect(metrics.scrollHeight).toBeLessThanOrEqual(metrics.clientHeight + 1);
  });

  test('restores the text after reload', async ({ page }) => {
    await ready(page);
    await page.keyboard.type('Saved across reloads.');
    await waitSaved(page);
    await page.reload();
    await expect(input(page)).toHaveValue('Saved across reloads.');
  });

  test('recovers text typed right before the tab was closed', async ({ page, context }) => {
    await ready(page);
    await page.keyboard.type('typed then closed');
    // Close immediately, before the 500ms debounce: pagehide must flush or snapshot.
    await page.close({ runBeforeUnload: true });
    const next = await context.newPage();
    await next.goto('/');
    await expect(input(next)).toHaveValue('typed then closed');
  });

  test('undo/redo use the app history and group continuous typing', async ({ page }) => {
    await ready(page);
    await page.keyboard.type('first');
    await page.waitForTimeout(700); // pause → new undo group
    await page.keyboard.type(' second');
    await page.keyboard.press('Control+Z');
    await expect(input(page)).toHaveValue('first');
    await page.keyboard.press('Control+Z');
    await expect(input(page)).toHaveValue('');
    await page.keyboard.press('Control+Shift+Z');
    await expect(input(page)).toHaveValue('first');
    await page.keyboard.press('Control+Y');
    await expect(input(page)).toHaveValue('first second');
  });

  test('paste and selection replace', async ({ page }) => {
    await ready(page);
    await page.keyboard.type('replace ME please');
    await page.evaluate(() => {
      const ta = document.querySelector<HTMLTextAreaElement>('.type-input')!;
      ta.setSelectionRange(8, 10);
    });
    await page.keyboard.insertText('you');
    await expect(input(page)).toHaveValue('replace you please');
    await page.keyboard.press('Control+Z');
    await expect(input(page)).toHaveValue('replace ME please');
  });

  test('Korean IME composition commits once and undoes in one step', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'IME composition is simulated through the Chrome DevTools Protocol');
    await ready(page);
    const cdp = await page.context().newCDPSession(page);
    const compose = async (steps: string[], final: string) => {
      for (const text of steps) {
        await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
      }
      await cdp.send('Input.insertText', { text: final });
    };

    // One composition (ㅎ → 하 → 한) is undone in exactly one step.
    await compose(['ㅎ', '하', '한'], '한');
    await expect(input(page)).toHaveValue('한');
    await page.keyboard.press('Control+Z');
    await expect(input(page)).toHaveValue('');

    // Two syllables: whether they share an undo group depends on typing speed
    // (500ms window), but no undo step may ever leave a partial syllable.
    await compose(['ㅎ', '하', '한'], '한');
    await compose(['ㄱ', '그', '글'], '글');
    await expect(input(page)).toHaveValue('한글');
    expect(await page.locator('.ink').innerText()).toContain('한글');
    await expect(page.locator('.ink .comp')).toHaveCount(0);
    const seen: string[] = [];
    for (let i = 0; i < 3 && (await input(page).inputValue()) !== ''; i++) {
      await page.keyboard.press('Control+Z');
      seen.push(await input(page).inputValue());
    }
    expect(seen.at(-1)).toBe('');
    for (const value of seen) expect(['한', '']).toContain(value);

    await waitSaved(page).catch(() => {}); // nothing to save is also fine
    await compose(['ㄷ', '다', '닭'], '닭');
    await waitSaved(page);
    await page.reload();
    await expect(input(page)).toHaveValue('닭');
  });

  test('shows the composition underlined while composing and never saves it', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'IME composition is simulated through the Chrome DevTools Protocol');
    await ready(page);
    await page.keyboard.type('ab ');
    await waitSaved(page);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: '가', selectionStart: 1, selectionEnd: 1 });
    await expect(page.locator('.ink .comp')).toHaveText('가');
    await page.waitForTimeout(2500); // past debounce and maxWait
    const stored = await page.evaluate(
      () =>
        new Promise<string>((resolve, reject) => {
          const open = indexedDB.open('papertype');
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const tx = open.result.transaction('notes', 'readonly');
            const all = tx.objectStore('notes').getAll();
            all.onsuccess = () => resolve((all.result[0] as { text: string }).text);
          };
        }),
    );
    expect(stored).toBe('ab ');
  });

  test('moves the paper, not the caret, once the caret passes the strike point', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await ready(page);
    // Read the rendered position after a frame and poll until the carriage transition
    // settles: WebKit only advances transitions on rendering updates, so a fixed sleep
    // can still read the start value there.
    const paperX = () =>
      page.evaluate(async () => {
        await new Promise((r) => requestAnimationFrame(() => r(null)));
        return new DOMMatrix(getComputedStyle(document.querySelector('.paper')!).transform).m41;
      });
    const startX = await paperX();
    await page.keyboard.type('The quick brown fox jumps over the lazy dog');
    await expect.poll(paperX).toBeLessThan(startX);
    await page.keyboard.press('Enter');
    await expect.poll(paperX).toBe(startX);
  });

  test('reduced motion keeps the paper still horizontally', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 1280, height: 800 });
    await ready(page);
    const paperX = () =>
      page.evaluate(() => new DOMMatrix(getComputedStyle(document.querySelector('.paper')!).transform).m41);
    const startX = await paperX();
    await page.keyboard.type('The quick brown fox jumps over the lazy dog');
    expect(await paperX()).toBe(startX);
    await expect(page.getByRole('button', { name: /움직임/ })).toBeDisabled();
  });

  test('sound toggle persists and typing works without audio', async ({ page }) => {
    await ready(page);
    const toggle = page.getByRole('button', { name: '소리 끄기' });
    await toggle.click();
    await expect(page.getByRole('button', { name: '소리 켜기' })).toHaveAttribute('aria-pressed', 'false');
    await expect(input(page)).toBeFocused();
    await page.keyboard.type('quiet');
    await waitSaved(page);
    await page.reload();
    await expect(page.getByRole('button', { name: '소리 켜기' })).toBeVisible();
    await expect(input(page)).toHaveValue('quiet');
  });

  test('editor is labelled for screen readers and the ink copy is hidden', async ({ page }) => {
    await ready(page);
    await expect(page.getByRole('textbox', { name: '본문' })).toBeVisible();
    await expect(page.locator('.ink')).toHaveAttribute('aria-hidden', 'true');
  });
});


/** Saves a different text for the stored note behind the app's back, as another tab or an older app version would. */
const saveBehindTheAppsBack = (page: Page, text: string) =>
  page.evaluate(
    (text) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('papertype');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction('notes', 'readwrite');
          const store = tx.objectStore('notes');
          const all = store.getAll();
          all.onsuccess = () => {
            const note = all.result[0] as { text: string; updatedAt: string };
            // A real other save happens now, i.e. before this tab's next save attempt.
            store.put({ ...note, text, updatedAt: new Date().toISOString() });
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        };
      }),
    text,
  );

test.describe('Two tabs of the same note (issue #1)', () => {
  const save = (page: Page) => page.locator('.save-label');
  const takeOver = (page: Page) => page.getByRole('button', { name: '이 탭에서 쓰기' });

  test('the second tab is read-only and follows the writing tab', async ({ context }) => {
    const a = await context.newPage();
    await ready(a);
    await a.keyboard.type('aaa');
    await waitSaved(a);

    const b = await context.newPage();
    await b.goto('/');
    await expect(save(b)).toHaveText('읽기 전용');
    await expect(input(b)).toHaveValue('aaa');
    await expect(input(b)).toHaveAttribute('readonly', '');
    await input(b).focus();
    await b.keyboard.type('ccc');
    await expect(input(b)).toHaveValue('aaa');

    await a.bringToFront();
    await input(a).focus();
    await a.keyboard.type('bbb');
    await waitSaved(a);
    await expect(input(b)).toHaveValue('aaabbb');
  });

  test('taking over saves the other tab first and loses nothing', async ({ context }) => {
    const a = await context.newPage();
    await ready(a);
    await a.keyboard.type('aaa');
    await waitSaved(a);
    const b = await context.newPage();
    await b.goto('/');
    await expect(input(b)).toHaveValue('aaa');

    // Typed in A and not saved yet (inside the 500ms debounce) when B asks to take over.
    await a.bringToFront();
    await input(a).focus();
    await a.keyboard.type('bbb');
    await b.bringToFront();
    await takeOver(b).click();
    await expect(save(b)).not.toHaveText('읽기 전용');
    await expect(input(b)).toHaveValue('aaabbb');
    await expect(save(a)).toHaveText('읽기 전용');

    await input(b).focus();
    await b.keyboard.type('ccc');
    await waitSaved(b);
    await expect(input(a)).toHaveValue('aaabbbccc');

    const c = await context.newPage();
    await c.goto('/');
    await expect(input(c)).toHaveValue('aaabbbccc');
  });

  test('the next tab can write once the writing tab is closed', async ({ context }) => {
    const a = await context.newPage();
    await ready(a);
    await a.keyboard.type('first');
    await waitSaved(a);
    const b = await context.newPage();
    await b.goto('/');
    await expect(save(b)).toHaveText('읽기 전용');
    await a.close();
    await takeOver(b).click();
    await expect(input(b)).not.toHaveAttribute('readonly', '');
    await input(b).focus();
    await b.keyboard.type(' second');
    await waitSaved(b);
    await b.reload();
    await expect(input(b)).toHaveValue('first second');
  });

  test('does not overwrite a copy saved elsewhere (e.g. an older app version)', async ({ page }) => {
    await ready(page);
    await page.keyboard.type('mine');
    await waitSaved(page);
    // Someone else saves the same note behind this tab's back.
    await saveBehindTheAppsBack(page, 'theirs');
    await page.keyboard.type(' more');
    await expect(page.getByText('다른 탭에서 이 글이 바뀌어 저장을 멈췄어요.')).toBeVisible({ timeout: 5000 });
    await expect(save(page)).toHaveText('저장 안 됨');

    await page.getByRole('button', { name: '다른 탭 글 불러오기' }).click();
    await expect(input(page)).toHaveValue('theirs');
    await expect(save(page)).toHaveText('저장됨');
    await page.reload();
    await expect(input(page)).toHaveValue('theirs');
  });

  test('can keep this tab\'s text after a conflict', async ({ page }) => {
    await ready(page);
    await page.keyboard.type('mine');
    await waitSaved(page);
    await saveBehindTheAppsBack(page, 'theirs');
    await page.keyboard.type(' more');
    await page.getByRole('button', { name: '이 탭 글 저장' }).click();
    await waitSaved(page);
    await page.reload();
    await expect(input(page)).toHaveValue('mine more');
  });

  test('a reading tab leaves the writing tab\'s recovery snapshot alone', async ({ context }) => {
    const a = await context.newPage();
    await ready(a);
    await a.keyboard.type('saved');
    await waitSaved(a);
    // As if A's last save had failed: its unsaved text lives only in the snapshot.
    await a.evaluate(() =>
      localStorage.setItem(
        'papertype:recovery:v1',
        JSON.stringify({ noteId: 'x', text: 'unsaved in A', savedAt: new Date().toISOString(), base: null }),
      ),
    );
    const b = await context.newPage();
    await b.goto('/');
    await expect(input(b)).toHaveValue('saved');
    await b.waitForTimeout(500); // the reader's first refresh has loaded the stored copy
    expect(await b.evaluate(() => localStorage.getItem('papertype:recovery:v1'))).toContain('unsaved in A');
  });

  test('reloading during a conflict keeps the conflict instead of overwriting', async ({ page }) => {
    await ready(page);
    await page.keyboard.type('mine');
    await waitSaved(page);
    await saveBehindTheAppsBack(page, 'theirs');
    await page.keyboard.type(' more');
    await expect(page.getByText('다른 탭에서 이 글이 바뀌어 저장을 멈췄어요.')).toBeVisible({ timeout: 5000 });
    await page.reload();
    await expect(input(page)).toHaveValue('mine more'); // recovered from the snapshot
    await expect(page.getByText('다른 탭에서 이 글이 바뀌어 저장을 멈췄어요.')).toBeVisible({ timeout: 5000 });
    await page.getByRole('button', { name: '다른 탭 글 불러오기' }).click();
    await expect(input(page)).toHaveValue('theirs');
    await page.reload();
    await expect(input(page)).toHaveValue('theirs');
  });

  test('taking over after the writer closed with a failed save recovers its unsaved text', async ({ context }) => {
    const a = await context.newPage();
    await ready(a);
    await a.keyboard.type('saved');
    await waitSaved(a);
    const b = await context.newPage();
    await b.goto('/');
    await expect(input(b)).toHaveValue('saved');

    await a.bringToFront();
    await a.evaluate(() => {
      IDBObjectStore.prototype.put = function () {
        throw new DOMException('full', 'QuotaExceededError');
      };
    });
    await input(a).focus();
    await a.keyboard.type(' unsaved');
    await expect(a.locator('.save-label')).toHaveText('저장 안 됨', { timeout: 5000 });
    await a.close();

    await b.bringToFront();
    await takeOver(b).click();
    await expect(input(b)).toHaveValue('saved unsaved');
    await expect(b.getByText('저장되지 않았던 글을 복구했어요.')).toBeVisible();
    await waitSaved(b);
    await b.reload();
    await expect(input(b)).toHaveValue('saved unsaved');
  });

  test('says why a take-over failed and offers to retry', async ({ context }) => {
    const a = await context.newPage();
    await ready(a);
    await a.keyboard.type('saved');
    await waitSaved(a);
    const b = await context.newPage();
    await b.goto('/');
    await expect(input(b)).toHaveValue('saved');
    // The writer cannot save, so it refuses to hand over.
    await a.evaluate(() => {
      IDBObjectStore.prototype.put = function () {
        throw new DOMException('full', 'QuotaExceededError');
      };
    });
    await a.bringToFront();
    await input(a).focus();
    await a.keyboard.type('!');
    await expect(a.locator('.save-label')).toHaveText('저장 안 됨', { timeout: 5000 });
    await b.bringToFront();
    await takeOver(b).click();
    await expect(b.getByText('넘겨받지 못했어요')).toBeVisible();
    await expect(b.getByRole('button', { name: '다시 시도' })).toBeEnabled();
    await expect(input(b)).toHaveAttribute('readonly', '');
  });
});

test.describe('Failure handling (issue #2)', () => {
  test('a rendering crash shows the text instead of a blank page and keeps it for the next visit', async ({ page }) => {
    await ready(page);
    await page.keyboard.type('before the crash ');
    await waitSaved(page);
    // Make the ink renderer throw once the text contains a marker.
    await page.evaluate(() => {
      const split = String.prototype.split;
      String.prototype.split = function (this: string, ...args: Parameters<typeof split>) {
        if ((args[0] as unknown) === '\n' && String(this).includes('CRASH')) throw new Error('boom');
        return split.apply(this, args);
      } as typeof split;
    });
    await page.keyboard.type('CRASH');
    await expect(page.getByRole('alert')).toContainText('화면을 그리다 문제가 생겼어요');
    await expect(page.getByRole('textbox', { name: '쓰던 글' })).toHaveValue(/before the crash C/);
    await expect(page.getByRole('alert')).toContainText('다시 열면 이어서 쓸 수 있어요');
    await page.getByRole('button', { name: '다시 열기' }).click();
    await expect(input(page)).toHaveValue(/^before the crash C/);
  });

  test('warns when neither IndexedDB nor the recovery snapshot can be written', async ({ page }) => {
    await ready(page);
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      (window as unknown as { restore: () => void }).restore = () => {
        IDBObjectStore.prototype.put = put;
        Storage.prototype.setItem = setItem;
      };
      IDBObjectStore.prototype.put = function () {
        throw new DOMException('full', 'QuotaExceededError');
      };
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function () {
        throw new DOMException('full', 'QuotaExceededError');
      };
    });
    await page.keyboard.type('only in memory');
    await expect(page.getByText('저장도 비상 저장도 안 되고 있어요.')).toBeVisible({ timeout: 5000 });
    await page.evaluate(() => (window as unknown as { restore: () => void }).restore());
    await page.getByRole('button', { name: '다시 시도' }).click();
    await waitSaved(page);
    await expect(page.getByText('저장도 비상 저장도 안 되고 있어요.')).toBeHidden();
  });

  test('says so when settings cannot be stored', async ({ page }) => {
    await ready(page);
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
        if (this.name === 'settings') throw new DOMException('full', 'QuotaExceededError');
        return put.apply(this, args);
      };
    });
    await page.getByRole('button', { name: '소리 끄기' }).click();
    await expect(page.getByText('설정을 저장하지 못했어요.')).toBeVisible();
    await expect(page.getByRole('button', { name: '소리 켜기' })).toBeVisible();
  });

  test('a save still running when the writer crashes does not wipe the crash snapshot', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'IME composition is simulated through the Chrome DevTools Protocol');
    await ready(page);
    await page.keyboard.type('abc');
    await waitSaved(page);
    await page.evaluate(() => {
      const split = String.prototype.split;
      String.prototype.split = function (this: string, ...args: Parameters<typeof split>) {
        if ((args[0] as unknown) === '\n' && String(this).includes('CRASH')) throw new Error('boom');
        return split.apply(this, args);
      } as typeof split;
      // Hold the notes store for 2s so the app's next save stays in flight.
      const open = indexedDB.open('papertype');
      open.onsuccess = () => {
        const tx = open.result.transaction('notes', 'readwrite');
        const store = tx.objectStore('notes');
        const until = Date.now() + 2000;
        const spin = () => {
          if (Date.now() < until) store.count().onsuccess = spin;
        };
        spin();
      };
    });
    await page.keyboard.type('d');
    await expect(page.locator('.save-label')).toHaveText('저장 중…', { timeout: 2000 });
    await page.keyboard.type('e'); // committed while that save is in flight: would schedule a follow-up save
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: 'CRASH', selectionStart: 5, selectionEnd: 5 });
    await expect(page.getByRole('alert')).toContainText('다시 열면 이어서 쓸 수 있어요');
    await page.waitForTimeout(2500); // the held save finishes after the crash
    await page.reload();
    await expect(input(page)).toHaveValue('abcdeCRASH');
  });
});

