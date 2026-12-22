import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** `pnpm build`, so that tests of `dist/cli.js` never run an old build. Also Vitest's global setup for e2e. */
export default function build(): void {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const tsc = 'node_modules/typescript/bin/tsc';
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], { cwd: root, stdio: 'inherit' });
}

/** Node.js options for starting the CLI on a Node.js that is a little older than `engines` allows. */
export function nodeArgs(): string[] {
  const [major, minor] = process.versions.node.split('.').map(Number) as [number, number];
  const file = fileURLToPath(new URL('../e2e/oldNode.mjs', import.meta.url));
  return major === 22 && minor < 18 ? ['--import', pathToFileURL(file).href] : [];
}
