import { promises as fs } from 'node:fs';
import path from 'node:path';

let counter = 0;

const SHARING_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);
/**
 * Windows refuses to replace a file while any process has it open (`nightguard status` in another shell, a
 * virus scanner). That is transient, so retry for about 2 s; a real permission problem still surfaces after it.
 */
async function replaceFile(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.rename(from, to);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (process.platform !== 'win32' || !SHARING_ERRORS.has(code) || attempt >= 20) throw e;
      await new Promise((r) => setTimeout(r, Math.min(10 * (attempt + 1), 150)));
    }
  }
}

/** write tmp → fsync(fd) → rename → fsync(dir). Dir fsync is skipped on Windows (unsupported there). */
export async function atomicWrite(file: string, data: string | Uint8Array): Promise<void> {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${counter++}`;
  const fh = await fs.open(tmp, 'w');
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    await replaceFile(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
  if (process.platform !== 'win32') {
    const dh = await fs.open(dir, 'r');
    try {
      await dh.sync();
    } finally {
      await dh.close();
    }
  }
}
