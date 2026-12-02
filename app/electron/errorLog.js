import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

/**
 * A file the main process writes its failures to.
 *
 * Started from a shortcut there is no terminal, so an error that is only printed is an error
 * nobody ever sees — and the one worth reading afterwards is the one from the night a feed
 * stopped. One line per failure, with the time and the stack.
 *
 * Synchronous on purpose: the process may be about to end, and a write still queued then is
 * lost. A log that cannot be written must not become a second failure, so that one is dropped.
 */
export function createErrorLog(file) {
  return (what, error) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      appendFileSync(file, `${new Date().toISOString()} ${what}: ${detail.replace(/\r?\n/g, '\n    ')}\n`);
    } catch {
      /* Nowhere left to say so. */
    }
  };
}
