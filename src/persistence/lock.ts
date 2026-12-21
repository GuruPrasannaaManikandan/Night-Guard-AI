import { promises as fs } from 'node:fs';
import path from 'node:path';

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}

/** Per-key async mutex (serialises StateStore.update per run within this process). */
export class KeyedMutex {
  private tails = new Map<string, Promise<unknown>>();
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.tails.set(key, next);
    try { return await next; } finally {
      if (this.tails.get(key) === next) this.tails.delete(key);
    }
  }
  async drain(): Promise<void> { await Promise.allSettled([...this.tails.values()]); }
}

export interface LockInfo { pid: number; acquiredAt: string; host: string; }

/** Cross-process lock file. Returns the holder if a live process owns it; stale locks are taken over. */
export async function acquireLock(file: string, info: LockInfo): Promise<{ acquired: true } | { acquired: false; holder: LockInfo }> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      await fs.writeFile(file, JSON.stringify(info), { flag: 'wx' });
      return { acquired: true };
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
      const holder = await readLock(file);
      if (holder && holder.pid !== info.pid && isPidAlive(holder.pid)) return { acquired: false, holder };
      await fs.rm(file, { force: true }); // stale or our own
    }
  }
  const holder = (await readLock(file))!;
  return { acquired: false, holder };
}
export async function readLock(file: string): Promise<LockInfo | null> {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) as LockInfo; } catch { return null; }
}
export async function releaseLock(file: string, pid = process.pid): Promise<void> {
  const holder = await readLock(file);
  if (holder?.pid === pid) await fs.rm(file, { force: true });
}
