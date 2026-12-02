/* One writer at a time per store.
 *
 * Every store here changes its file the same way: read it, alter it, write it through a
 * temporary file and rename. Each IPC call runs on its own, so two that arrive together both
 * read the same contents and the second write discards the first one's change — and both use
 * the same temporary name, so one of the renames finds it already gone and fails.
 *
 * `key` names what must not be written twice at once: the store's folder, or one file in it
 * where the files are independent. A task that fails rejects its own caller and does not hold
 * up the ones queued behind it.
 */
const writes = new Map();

export function serializeWrite(key, task) {
  const previous = writes.get(key) ?? Promise.resolve();
  const write = previous.catch(() => undefined).then(task);
  writes.set(key, write);
  void write.then(
    () => { if (writes.get(key) === write) writes.delete(key); },
    () => { if (writes.get(key) === write) writes.delete(key); },
  );
  return write;
}

/** A store function whose first argument is its folder, queued behind that folder's other writes. */
export function serialized(fn) {
  return (dir, ...args) => serializeWrite(dir, () => fn(dir, ...args));
}
