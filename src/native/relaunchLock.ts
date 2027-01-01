// The single-instance lock and the AppImage update relaunch.
//
// The updater spawns the new build detached and quits, so that build starts
// while the process that spawned it is still exiting. It can call
// requestSingleInstanceLock() one or two seconds too early, lose the lock to a
// process on its way out, and come up with no window and no tray. The spawned
// process carries --stoat-update-relaunch, which tells main.ts that this launch
// is an update relaunch: one that loses the first try retries for a few seconds
// instead of quitting, and one that never gets the lock exits quietly.
//
// No electron import: the caller passes the lock in, and the retry loop is
// exercised against a fake clock in test/linux-updater.test.mjs.

/** The argv flag the updater's spawned relaunch carries. */
export const UPDATE_RELAUNCH_FLAG = "--stoat-update-relaunch";

export function isUpdateRelaunchArgv(argv: string[]): boolean {
  return argv.includes(UPDATE_RELAUNCH_FLAG);
}

export interface InstanceLockOptions {
  /** the argv this process was started with */
  argv: string[];
  /** take the lock: true once this process owns it */
  requestLock: () => boolean;
  /** wait between attempts (tests inject a fake clock) */
  sleep?: (ms: number) => Promise<void>;
  /** the current time in ms (tests inject a fake clock) */
  now?: () => number;
  /** wait between attempts */
  retryMs?: number;
  /** give up this long without getting the lock */
  timeoutMs?: number;
}

/**
 * Take the single-instance lock, retrying while another process still holds it.
 *
 * The first attempt always runs whatever the argv: only a relaunch (the flag)
 * retries, so an ordinary second launch keeps its immediate `app.quit()`.
 * Resolves false once the cap passes without the lock.
 */
export async function acquireInstanceLock(
  options: InstanceLockOptions,
): Promise<boolean> {
  const retryMs = options.retryMs ?? 250;
  const timeoutMs = options.timeoutMs ?? 8000;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const relaunch = isUpdateRelaunchArgv(options.argv);
  const deadline = now() + timeoutMs;
  for (;;) {
    if (options.requestLock()) return true;
    if (!relaunch) return false;
    if (now() >= deadline) return false;
    const wait = Math.min(retryMs, deadline - now());
    if (wait <= 0) return false;
    await sleep(wait);
  }
}
