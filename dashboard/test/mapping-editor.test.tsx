import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { MappingEditor } from '../src/components/MappingEditor';

// The mapping editor talks to the dashboard Worker through `fetch`; every
// endpoint it touches is answered here, so nothing reaches the network.
interface Saved {
  mappings: Array<{
    minifluxInstanceId: number;
    minifluxCategory: string;
    youtubePlaylistId: string;
    skipShorts: boolean;
  }>;
}

const INSTANCE = {
  id: 1,
  displayName: 'example',
  url: 'https://miniflux.example.com',
  mappings: [
    { id: 10, minifluxCategory: 'Talks', youtubePlaylistId: 'PLexample1', skipShorts: false },
  ],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const SUMMARY = {
  added: 1,
  marked_read: 2,
  entry_errors: 0,
  removal_errors: 0,
  pairs_skipped: 0,
  deferred: 0,
};

describe('MappingEditor', () => {
  let root: HTMLElement;
  let saves: Saved[];
  let syncs: string[];
  let syncResponse: () => Promise<Response>;

  beforeEach(() => {
    saves = [];
    syncs = [];
    syncResponse = async () => json({ status: 'completed', summary: SUMMARY });
    window.sessionStorage.setItem('fluxtube:me-warmed', '1');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('/api/sync/trigger')) {
          syncs.push(`${init?.method ?? 'GET'} ${url}`);
          return syncResponse();
        }
        if (url === '/api/mappings' && init?.method === 'PUT') {
          saves.push(JSON.parse(String(init.body)) as Saved);
          return json({ instances: [INSTANCE] });
        }
        if (url === '/api/mappings') return json({ instances: [INSTANCE] });
        if (url === '/api/youtube/playlists') {
          return json({ playlists: [{ id: 'PLexample1', title: 'Watch next', itemCount: 3 }] });
        }
        if (url.startsWith('/api/miniflux/categories')) {
          return json({ categories: [{ id: 1, title: 'Talks' }] });
        }
        return json({ error: 'unexpected' }, 404);
      }),
    );
    root = document.createElement('div');
    document.body.appendChild(root);
  });

  afterEach(() => {
    render(null, root);
    root.remove();
    vi.unstubAllGlobals();
    window.sessionStorage.clear();
  });

  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  async function mount(): Promise<void> {
    await act(() => {
      render(<MappingEditor />, root);
    });
    await settle();
  }

  // The design bundle's old `save` glyph: a vertical arrow over a tray,
  // which reads as "download". No control in the editor may draw it.
  const DOWNLOAD_ARROW = 'M12 4.5 L12 14.5';

  it('gives the row edit button its label and a pencil, not the download arrow', async () => {
    await mount();
    const edit = root.querySelector('button[aria-label="Edit mapping"]');
    expect(edit).not.toBeNull();
    const paths = Array.from(edit?.querySelectorAll('svg path') ?? []).map((p) =>
      p.getAttribute('d'),
    );
    // The edit glyph's outline: a pencil body ending in a tip at the
    // bottom left.
    expect(paths).toContain('M15 5.5 L18.5 9 L9 18.5 L5 19 L5.5 15 Z');
    expect(paths).not.toContain(DOWNLOAD_ARROW);
  });

  it('shows Save changes with a check mark, and no control draws a download arrow', async () => {
    await mount();
    await act(() => {
      rowToggle().click();
    });
    await settle();

    const save = Array.from(root.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Save changes',
    );
    if (!(save instanceof HTMLButtonElement)) throw new Error('save button not found');
    const icon = save.querySelector('svg');
    expect(icon?.getAttribute('data-icon')).toBe('confirm');
    expect(icon?.getAttribute('aria-hidden')).toBe('true');

    const allPaths = Array.from(root.querySelectorAll('svg path')).map((p) => p.getAttribute('d'));
    expect(allPaths).not.toContain(DOWNLOAD_ARROW);
  });

  it('labels both row actions and names their glyphs', async () => {
    await mount();
    const actions = root.querySelector('.me-row-actions');
    expect(actions).not.toBeNull();
    const labels = Array.from(actions?.querySelectorAll('button') ?? []).map((b) =>
      b.getAttribute('aria-label'),
    );
    expect(labels).toEqual(['Edit mapping', 'Remove mapping']);
    const glyphs = Array.from(actions?.querySelectorAll('svg') ?? []).map((g) =>
      g.getAttribute('data-icon'),
    );
    expect(glyphs).toEqual(['edit', 'discard']);
  });

  function rowToggle(): HTMLInputElement {
    const label = Array.from(root.querySelectorAll('.me-row label')).find(
      (l) => l.textContent?.trim() === 'Skip Shorts',
    );
    const input = label?.querySelector('input[type="checkbox"]');
    if (!(input instanceof HTMLInputElement)) throw new Error('row Skip Shorts toggle not found');
    return input;
  }

  it('shows a labelled Skip Shorts toggle and its hint on the collapsed row', async () => {
    await mount();
    // Collapsed: the edit card is not open.
    expect(root.querySelector('.me-row--edit')).toBeNull();
    const toggle = rowToggle();
    expect(toggle.checked).toBe(false);
    const hintId = toggle.getAttribute('aria-describedby');
    expect(hintId).toBeTruthy();
    const hint = hintId ? document.getElementById(hintId) : null;
    expect(hint?.textContent).toContain('/shorts/');
  });

  it('flips skipShorts from the row, marks changes pending and saves only via the action bar', async () => {
    await mount();
    expect(root.textContent).not.toContain('You have unsaved changes.');

    await act(() => {
      rowToggle().click();
    });
    await settle();

    expect(rowToggle().checked).toBe(true);
    expect(root.textContent).toContain('You have unsaved changes.');
    // Toggling does not save on its own.
    expect(saves).toHaveLength(0);

    // Same state as the edit card's checkbox: opening the card shows it on.
    const editBtn = root.querySelector('button[aria-label="Edit mapping"]');
    if (!(editBtn instanceof HTMLButtonElement)) throw new Error('edit button not found');
    await act(() => {
      editBtn.click();
    });
    const cardBox = root.querySelector('.me-row--edit .me-edit-toggle input');
    expect(cardBox instanceof HTMLInputElement && cardBox.checked).toBe(true);

    const save = Array.from(root.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Save changes',
    );
    if (!(save instanceof HTMLButtonElement)) throw new Error('save button not found');
    await act(() => {
      save.click();
    });
    await settle();

    expect(saves).toHaveLength(1);
    expect(saves[0]?.mappings).toEqual([
      {
        minifluxInstanceId: 1,
        minifluxCategory: 'Talks',
        youtubePlaylistId: 'PLexample1',
        skipShorts: true,
      },
    ]);
  });

  function syncButton(): HTMLButtonElement {
    const button = root.querySelector<HTMLButtonElement>('.sn button');
    if (!button) throw new Error('Sync now button not found');
    return button;
  }

  async function clickSync(): Promise<void> {
    await act(() => syncButton().click());
    await settle();
  }

  it('Sync now runs one sync at a time, waits for it and reports the result', async () => {
    let finish: (r: Response) => void = () => undefined;
    syncResponse = () => new Promise<Response>((resolve) => (finish = resolve));
    await mount();
    expect(syncButton().textContent).toBe('Sync now');

    await clickSync();
    expect(syncButton().disabled).toBe(true);
    expect(syncButton().textContent).toBe('Syncing…');
    await clickSync();
    expect(syncs).toEqual(['POST /api/sync/trigger?wait=1']);

    finish(json({ status: 'completed', summary: SUMMARY }));
    await settle();
    expect(syncButton().disabled).toBe(false);
    expect(root.querySelector('.sn-result')?.textContent).toBe(
      'Sync finished. 1 video added, 2 entries marked read.',
    );
  });

  it('Sync now says what a partial run left for later', async () => {
    syncResponse = async () =>
      json({
        summary: { ...SUMMARY, entry_errors: 3, removal_errors: 1, pairs_skipped: 1, deferred: 60 },
      });
    await mount();
    await clickSync();
    const text = root.querySelector('.sn-result')?.textContent;
    expect(text).toContain('60 new videos are left for the next sync');
    expect(text).toContain('3 videos could not be added');
    expect(text).toContain('1 removal could not be processed');
    expect(text).toContain('1 mapping or playlist was skipped');
  });

  it('Sync now explains a failed run', async () => {
    const cases: [() => Promise<Response>, string][] = [
      [async () => json({ status: 'failed', reason: 'quota_exhausted' }, 500), 'daily quota'],
      [async () => json({ status: 'failed', reason: 'invalid_grant' }, 500), 'Reconnect YouTube'],
      [async () => json({ error: 'sync_binding_not_configured' }, 503), 'sync_binding'],
      [async () => json({ error: 'unauthorized' }, 401), 'Sign in again'],
      [async () => Promise.reject(new TypeError('network')), 'connection closed'],
    ];
    await mount();
    for (const [response, expected] of cases) {
      syncResponse = response;
      await clickSync();
      expect(root.querySelector('.sn-result .bp-error')?.textContent).toContain(expected);
      expect(syncButton().disabled).toBe(false);
    }
  });

  it('Sync now is blocked while there are unsaved changes', async () => {
    await mount();
    await act(() => root.querySelector<HTMLInputElement>('.me-row-shorts input')?.click());
    await settle();
    expect(syncButton().disabled).toBe(true);
    expect(root.querySelector('.sn')?.textContent).toContain('Save or discard your changes first');
  });
});
