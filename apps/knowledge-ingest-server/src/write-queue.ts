// Keep asynchronous read/modify/write operations on one resource in arrival order.
export class WriteQueue {
  private readonly pending = new Map<string, Promise<void>>();

  run<T>(key: string, write: () => Promise<T>): Promise<T> {
    const result = (this.pending.get(key) ?? Promise.resolve()).then(write);
    const tail = result.then(() => {}, () => {});
    this.pending.set(key, tail);
    return result.finally(() => {
      if (this.pending.get(key) === tail) this.pending.delete(key);
    });
  }
}
