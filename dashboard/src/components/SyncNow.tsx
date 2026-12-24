// "Sync now" panel at the top of the mappings page. Runs one full sync
// (both passes) and waits for its summary, so the page can say what happened.
//
// It waits rather than firing and forgetting because the sync Worker's
// background mode only gets a short grace period after its response, and a
// run that adds many videos takes longer than that.

import { useState } from 'preact/hooks';
import * as api from '../lib/api';
import { TubeIcon } from './icon/TubeIcon';

type RunState =
  | { kind: 'idle' }
  | { kind: 'running' }
  | { kind: 'done'; message: string }
  | { kind: 'error'; message: string };

export function SyncNow(props: { blockedBy: string | null }): preact.JSX.Element {
  const { blockedBy } = props;
  const [run, setRun] = useState<RunState>({ kind: 'idle' });
  const running = run.kind === 'running';

  async function onRun(): Promise<void> {
    if (running || blockedBy) return;
    setRun({ kind: 'running' });
    try {
      setRun({ kind: 'done', message: describeSummary(await api.syncNow()) });
    } catch (err) {
      setRun({ kind: 'error', message: describeError(err) });
    }
  }

  return (
    <section class="bp-trigger sn">
      <div class="bp-trigger-copy">
        <h3 class="bp-title">Sync now.</h3>
        <p class="bp-lede">
          {blockedBy ??
            'Add new videos and mark removed ones read, without waiting for the next scheduled run.'}
        </p>
      </div>
      <button
        type="button"
        class={running ? 'bp-run bp-run--pending' : 'bp-run'}
        onClick={() => void onRun()}
        disabled={running || blockedBy !== null}
      >
        {running && <TubeIcon name="live-fetch" size={16} />}
        {running ? 'Syncing…' : 'Sync now'}
      </button>
      <div class="sn-result" role="status" aria-live="polite">
        {running && <p class="bp-lede">This can take a minute when there are many new videos.</p>}
        {run.kind === 'done' && <p class="bp-lede">{run.message}</p>}
        {run.kind === 'error' && (
          <p class="bp-error">
            <TubeIcon name="filament-error" size={16} /> {run.message}
          </p>
        )}
      </div>
    </section>
  );
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function describeSummary(s: api.SyncSummary): string {
  const parts = [
    `Sync finished. ${count(s.added, 'video', 'videos')} added, ${count(s.marked_read, 'entry', 'entries')} marked read.`,
  ];
  if (s.deferred > 0) {
    parts.push(
      `${count(s.deferred, 'new video is', 'new videos are')} left for the next sync, because one sync can only handle so many.`,
    );
  }
  if (s.entry_errors > 0) {
    parts.push(
      `${count(s.entry_errors, 'video', 'videos')} could not be added; the next sync retries.`,
    );
  }
  if (s.removal_errors > 0) {
    parts.push(
      `${count(s.removal_errors, 'removal', 'removals')} could not be processed; the next sync retries.`,
    );
  }
  if (s.pairs_skipped > 0) {
    parts.push(
      `${count(s.pairs_skipped, 'mapping or playlist was', 'mappings or playlists were')} skipped. Check that each category and playlist still exists.`,
    );
  }
  return parts.join(' ');
}

function describeError(err: unknown): string {
  if (!(err instanceof api.ApiError)) {
    return 'The connection closed before the sync finished. Check the playlists before trying again.';
  }
  if (err.status === 401) return 'Your session has expired. Sign in again.';
  const payload = err.payload;
  const reason =
    payload && typeof payload === 'object' && 'reason' in payload ? payload.reason : undefined;
  if (reason === 'quota_exhausted') {
    return "YouTube's daily quota is used up. It resets at midnight Pacific time.";
  }
  if (reason === 'invalid_grant') {
    return 'YouTube no longer accepts the saved connection. Reconnect YouTube in settings.';
  }
  return `The sync failed: ${err.message}. The next scheduled run tries again.`;
}
