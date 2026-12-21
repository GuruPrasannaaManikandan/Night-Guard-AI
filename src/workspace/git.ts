/** Minimal git port. Swap for Agneay's src/repository/git.ts at integration (same call shape). */
import { execFile } from 'node:child_process';

export type Git = (
  args: string[],
  cwd: string,
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export const nodeGit: Git = (args, cwd) =>
  new Promise((resolve) => {
    execFile('git', args, { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err
        ? typeof (err as { code?: unknown }).code === 'number'
          ? (err as { code: number }).code
          : -1
        : 0;
      resolve({ stdout: String(stdout).trim(), stderr: String(stderr).trim(), exitCode: code });
    });
  });
