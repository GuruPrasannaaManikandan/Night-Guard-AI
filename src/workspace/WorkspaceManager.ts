import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { err, ngError, ok, type Result } from '../contracts/common.js';
import type { BranchInfo } from '../contracts/repository.js';
import type { Workspace } from '../contracts/repair.js';
import type { Task } from '../contracts/tasks.js';
import type { VerificationEvidence } from '../contracts/verification.js';
import { opKeys, type IdempotencyLedger } from '../persistence/IdempotencyLedger.js';
import type { Git } from './git.js';

const COMPONENT = 'workspace/WorkspaceManager';
const REPAIR_BRANCH = /^nightguard\//;

export const taskKey = (t: Pick<Task, 'kind' | 'taskId'>) => `${t.kind.split('_')[0]}-${t.taskId.slice(2, 10)}`;
export const repairBranch = (runId: string, t: Pick<Task, 'kind' | 'taskId'>) => `nightguard/${runId}/${taskKey(t)}`;

export interface WorkspaceManagerOptions { targetRepo: string; worktreesDir: string; defaultBranch: string; git: Git; ledger: IdempotencyLedger; }

/** F61 — isolated git worktrees. Never touches the target's main checkout or default branch. */
export class WorkspaceManager {
  constructor(private readonly o: WorkspaceManagerOptions) {}

  private async g(args: string[], cwd = this.o.targetRepo) {
    const r = await this.o.git(args, cwd);
    if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout;
  }

  async create(task: Task, baseSha: string): Promise<Result<Workspace>> {
    const branch = repairBranch(task.runId, task);
    const dir = path.resolve(this.o.worktreesDir, taskKey(task));
    const prev = (await this.o.ledger.get(opKeys.worktree(branch))) as Workspace | undefined;
    if (prev && (await this.exists(prev))) return ok(prev);
    try {
      await fs.access(dir);
      return err(ngError('ISOLATION_FAILED', 'safety', `worktree directory already exists: ${dir}`, { component: COMPONENT, operation: 'create', taskId: task.taskId }));
    } catch { /* expected */ }
    try {
      await fs.mkdir(path.dirname(dir), { recursive: true });
      await this.g(['worktree', 'add', '-b', branch, dir, baseSha]);
    } catch (e: any) {
      return err(ngError('ISOLATION_FAILED', 'safety', e.message, { component: COMPONENT, operation: 'create', taskId: task.taskId }));
    }
    const ws: Workspace = { path: dir, branch, baseSha, createdAt: new Date().toISOString() };
    await this.o.ledger.record(opKeys.worktree(branch), ws);
    return ok(ws);
  }

  async exists(ws: Workspace): Promise<boolean> {
    try { await fs.access(path.join(ws.path, '.git')); return true; } catch { return false; }
  }

  /** Reconciliation before every Tirion re-run (Tirion is not idempotent). */
  async reset(ws: Workspace): Promise<void> {
    await this.g(['reset', '--hard', ws.baseSha], ws.path);
    await this.g(['clean', '-fdx'], ws.path);
  }

  async snapshot(): Promise<{ porcelain: string; defaultSha: string }> {
    return { porcelain: await this.g(['status', '--porcelain']), defaultSha: await this.g(['rev-parse', this.o.defaultBranch]) };
  }

  async changedFiles(ws: Workspace): Promise<string[]> {
    const tracked = (await this.g(['diff', '--name-only', ws.baseSha], ws.path)).split('\n');
    const untracked = (await this.g(['ls-files', '--others', '--exclude-standard'], ws.path)).split('\n');
    return [...new Set([...tracked, ...untracked].filter(Boolean))];
  }

  /** baseSha+sha256(worktree diff incl. untracked) — the revision verified before commit. */
  async worktreeRevision(ws: Workspace): Promise<string> {
    await this.g(['add', '-A', '--intent-to-add'], ws.path);
    const diff = await this.g(['diff', '--binary', ws.baseSha], ws.path);
    return `${ws.baseSha}+${createHash('sha256').update(diff).digest('hex')}`;
  }

  async verifyIsolation(ws: Workspace, before: { porcelain: string; defaultSha: string } | BranchInfo, allowedFiles: string[]): Promise<VerificationEvidence['isolation']> {
    const after = await this.snapshot();
    const beforeSha = 'defaultSha' in before ? before.defaultSha : before.defaultBranchSha;
    const porcelainOk = 'porcelain' in before ? before.porcelain === after.porcelain : true;
    const allowed = new Set(allowedFiles.map((f) => f.replace(/\\/g, '/')));
    const outOfScopeFiles = (await this.changedFiles(ws)).filter((f) => !allowed.has(f));
    return {
      verified: porcelainOk && beforeSha === after.defaultSha && REPAIR_BRANCH.test(ws.branch) && outOfScopeFiles.length === 0,
      defaultBranchShaBefore: beforeSha, defaultBranchShaAfter: after.defaultSha, outOfScopeFiles,
    };
  }

  async commit(ws: Workspace, task: Task, msg: string): Promise<string> {
    if (task.state !== 'accepted') throw new Error(`ILLEGAL_STATE: commit requires accepted task, got ${task.state}`);
    await this.g(['add', '-A'], ws.path);
    await this.g(['-c', 'user.name=NightGuard AI', '-c', 'user.email=nightguard@users.noreply.github.com', 'commit', '-m', msg,
      '--trailer', `NightGuard-Run: ${task.runId}`, '--trailer', `NightGuard-Task: ${task.taskId}`], ws.path);
    return this.g(['rev-parse', 'HEAD'], ws.path);
  }

  async push(ws: Workspace): Promise<Result<void>> {
    if (!REPAIR_BRANCH.test(ws.branch)) return err(ngError('ISOLATION_FAILED', 'safety', `refusing to push non-repair branch ${ws.branch}`, { component: COMPONENT, operation: 'push' }));
    const sha = await this.g(['rev-parse', 'HEAD'], ws.path);
    const key = opKeys.push(ws.branch, sha);
    if (await this.o.ledger.get(key)) return ok(undefined);
    const r = await this.o.git(['push', 'origin', `HEAD:refs/heads/${ws.branch}`], ws.path); // never --force
    if (r.exitCode !== 0) return err(ngError('GITHUB_UNAVAILABLE', 'external_service', `push failed: ${r.stderr}`, { component: COMPONENT, operation: 'push', retryable: true }));
    await this.o.ledger.record(key, { sha });
    return ok(undefined);
  }

  async remove(ws: Workspace): Promise<void> {
    await this.o.git(['worktree', 'remove', '--force', ws.path], this.o.targetRepo);
  }
}
