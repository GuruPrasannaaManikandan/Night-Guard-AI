import { execa } from 'execa';
/** Minimal port matching Agneay's src/repository/git.ts; swap in the real wrapper at integration. */
export type Git = (args: string[], cwd: string) => Promise<{ stdout: string; exitCode: number; stderr: string }>;
export const execaGit: Git = async (args, cwd) => {
  const r = await execa('git', args, { cwd, reject: false, shell: false, windowsHide: true });
  return { stdout: String(r.stdout ?? '').trim(), stderr: String(r.stderr ?? '').trim(), exitCode: r.exitCode ?? -1 };
};
