import { promises as fs } from 'node:fs';
import { atomicWrite } from './atomicWrite.js';
import { KeyedMutex } from './lock.js';

export interface IdempotencyLedger {
  get(opKey: string): Promise<unknown | undefined>;
  record(opKey: string, result: unknown): Promise<void>;
}

/** Key helpers — INTEGRATION_MATRIX doc 03 §4. Tirion invocation is deliberately NOT keyed (not idempotent). */
export const opKeys = {
  task: (taskId: string) => `task:${taskId}`,
  worktree: (branch: string) => `worktree:${branch}`,
  push: (branch: string, sha: string) => `push:${branch}:${sha}`,
  pr: (branch: string) => `pr:${branch}`,
  checkpoint: (runId: string, seq: number) => `checkpoint:${runId}#${seq}`,
};

/** F71 — persisted opKey → result map (ledger.json), atomic writes. */
export class FileIdempotencyLedger implements IdempotencyLedger {
  private data: Record<string, { result: unknown; recordedAt: string }> | null = null;
  private readonly mutex = new KeyedMutex();
  constructor(private readonly file: string) {}

  private async loadData() {
    if (this.data) return this.data;
    try { this.data = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch (e: any) {
      if (e?.code !== 'ENOENT') throw e;
      this.data = {};
    }
    return this.data!;
  }
  async get(opKey: string) { return (await this.loadData())[opKey]?.result; }
  async record(opKey: string, result: unknown) {
    await this.mutex.run('l', async () => {
      const d = await this.loadData();
      d[opKey] = { result, recordedAt: new Date().toISOString() };
      await atomicWrite(this.file, JSON.stringify(d, null, 2));
    });
  }
  /** Runs `op` once per key; later calls return the recorded result. */
  async once<T>(opKey: string, op: () => Promise<T>): Promise<T> {
    const prev = await this.get(opKey);
    if (prev !== undefined) return prev as T;
    const r = await op();
    await this.record(opKey, r);
    return r;
  }
}
