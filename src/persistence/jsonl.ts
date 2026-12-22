import { promises as fs } from 'node:fs';

export interface JsonlReadResult<T> {
  records: T[];
  truncatedTail: boolean;
}

const code = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;

/**
 * Reads a JSON-lines file. A truncated (unparsable) *final* line is tolerated and reported (crash mid-append);
 * any other unparsable line throws — the caller maps it to STATE_CORRUPT.
 */
export async function readJsonl<T>(file: string): Promise<JsonlReadResult<T>> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if (code(e) === 'ENOENT') return { records: [], truncatedTail: false };
    throw e;
  }
  const lines = text.split('\n');
  const endsClean = text.endsWith('\n') || text.length === 0;
  if (endsClean) lines.pop();
  const records: T[] = [];
  let truncatedTail = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '') continue;
    try {
      records.push(JSON.parse(line) as T);
    } catch {
      if (i === lines.length - 1 && !endsClean) {
        truncatedTail = true;
        break;
      }
      throw new SyntaxError(`${file}: unparsable line ${i + 1}`);
    }
  }
  return { records, truncatedTail };
}

/** Appends exactly one line with a single O_APPEND write. */
export async function appendJsonl(file: string, record: unknown): Promise<void> {
  await fs.appendFile(file, JSON.stringify(record) + '\n', { encoding: 'utf8', flag: 'a' });
}

/**
 * Makes the next append start on a fresh line after a crash mid-append: a complete record that only lost its
 * newline is kept, a truncated one is removed. Call it only from the process that owns the file: from a reader
 * it could cut a line another process is still writing.
 */
export async function repairTail(file: string): Promise<void> {
  const text = await fs.readFile(file, 'utf8').catch((e: unknown) => {
    if (code(e) === 'ENOENT') return '';
    throw e;
  });
  if (text.length === 0 || text.endsWith('\n')) return;
  try {
    JSON.parse(text.slice(text.lastIndexOf('\n') + 1));
    await fs.appendFile(file, '\n');
    return;
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
  }
  await fs.truncate(file, Buffer.byteLength(text.slice(0, text.lastIndexOf('\n') + 1)));
}
