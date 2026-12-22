/**
 * WorkspaceManager — doc 03 §2.5, F61. Isolated git worktrees of the TARGET repo under workspace.dir;
 * never touches the target's main checkout or default branch, never force-pushes.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Result } from '../contracts/common.js';
import { taskKeyOf } from '../contracts/ids.js';
import type { BranchInfo } from '../contracts/repository.js';
import type { Task } from '../contracts/tasks.js';
import type { VerificationEvidence } from '../contracts/verification.js';
import type { Workspace } from '../contracts/workspace.js';
import { fail, makeError, NightGuardFailure, ok } from '../core/errors.js';
import type { IdempotencyLedger } from '../persistence/IdempotencyLedger.js';
import { opKeys } from '../persistence/IdempotencyLedger.js';

const C = 'workspace/WorkspaceManager';
const REPAIR_BRANCH = /^nightguard\//;

export const repairBranch = (t: Pick<Task, 'runId' | 'kind' | 'taskId'>): string =>
  `nightguard/${t.runId}/${taskKeyOf(t.kind, t.taskId)}`;

/**
 * The subset of Agneay's `Git` (src/repository/git.ts, `ExecaGit`) this module uses. Pass `new ExecaGit()`;
 * no second git wrapper exists in this module.
 */
export interface GitRunner {
  run(
    cwd: string,
    args: string[],
    opts?: { timeoutSec?: number },
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null }>;
}

export interface WorkspaceManagerOptions {
  targetRepo: string;
  worktreesDir: string;
  defaultBranch: string;
  git: GitRunner;
  ledger: IdempotencyLedger;
}

/** What the ledger keeps per worktree: the Workspace plus the main-checkout snapshot taken at creation. */
interface WorktreeRecord {
  workspace: Workspace;
  porcelainBefore: string;
  defaultShaBefore: string;
}

export class WorkspaceManager {
  constructor(private readonly o: WorkspaceManagerOptions) {}

  private async g(args: string[], cwd = this.o.targetRepo): Promise<string> {
    const r = await this.o.git.run(cwd, args);
    if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  }

  async create(task: Task, baseSha: string): Promise<Result<Workspace>> {
    const branch = repairBranch(task);
    const dir = path.resolve(this.o.worktreesDir, taskKeyOf(task.kind, task.taskId));
    const prev = (await this.o.ledger.get(opKeys.worktree(branch))) as WorktreeRecord | undefined;
    if (prev && (await this.exists(prev.workspace))) return ok(prev.workspace);
    const taken = await fs.access(dir).then(
      () => true,
      () => false,
    );
    if (taken) {
      return fail(
        makeError('ISOLATION_FAILED', `worktree directory already exists: ${dir}`, C, 'create', {
          taskId: task.taskId,
        }),
      );
    }
    try {
      const snap = await this.snapshot();
      await fs.mkdir(path.dirname(dir), { recursive: true });
      await this.g(['worktree', 'add', '-b', branch, dir, baseSha]);
      const ws: Workspace = { path: dir, branch, baseSha, createdAt: new Date().toISOString() };
      const rec: WorktreeRecord = {
        workspace: ws,
        porcelainBefore: snap.porcelain,
        defaultShaBefore: snap.defaultSha,
      };
      await this.o.ledger.record(opKeys.worktree(branch), rec);
      return ok(ws);
    } catch (e) {
      return fail(
        makeError('ISOLATION_FAILED', e instanceof Error ? e.message : String(e), C, 'create', {
          taskId: task.taskId,
        }),
      );
    }
  }

  async exists(ws: Workspace): Promise<boolean> {
    return fs.access(path.join(ws.path, '.git')).then(
      () => true,
      () => false,
    );
  }

  /** Reconciliation before every Tirion re-run (Tirion is not idempotent). */
  async reset(ws: Workspace): Promise<void> {
    await this.g(['reset', '--hard', ws.baseSha], ws.path);
    await this.g(['clean', '-fdx'], ws.path);
  }

  async snapshot(): Promise<{ porcelain: string; defaultSha: string }> {
    return {
      porcelain: await this.g(['status', '--porcelain']),
      defaultSha: await this.g(['rev-parse', this.o.defaultBranch]),
    };
  }

  async changedFiles(ws: Workspace): Promise<string[]> {
    const tracked = (await this.g(['diff', '--name-only', ws.baseSha], ws.path)).split('\n');
    const untracked = (await this.g(['ls-files', '--others', '--exclude-standard'], ws.path)).split('\n');
    return [...new Set([...tracked, ...untracked].filter(Boolean))];
  }

  /** `baseSha+sha256(worktree diff incl. untracked)`: the revision verified before commit (doc 03 §2.5). */
  async worktreeRevision(ws: Workspace): Promise<string> {
    await this.g(['add', '-A', '--intent-to-add'], ws.path);
    const diff = await this.g(['diff', '--binary', ws.baseSha], ws.path);
    return `${ws.baseSha}+${createHash('sha256').update(diff).digest('hex')}`;
  }

  /**
   * Port signature `(ws, before)`; `allowedFiles` (the plan's files) is an optional extension so out-of-scope
   * edits are detected here. Without it, outOfScopeFiles is not computed (empty).
   */
  async verifyIsolation(
    ws: Workspace,
    before: BranchInfo,
    allowedFiles?: string[],
  ): Promise<VerificationEvidence['isolation']> {
    const after = await this.snapshot();
    const rec = (await this.o.ledger.get(opKeys.worktree(ws.branch))) as WorktreeRecord | undefined;
    const porcelainOk = rec ? rec.porcelainBefore === after.porcelain : true;
    const allowed = allowedFiles ? new Set(allowedFiles.map((f) => f.replace(/\\/g, '/'))) : null;
    const outOfScopeFiles = allowed ? (await this.changedFiles(ws)).filter((f) => !allowed.has(f)) : [];
    return {
      verified:
        porcelainOk &&
        before.defaultBranchSha === after.defaultSha &&
        REPAIR_BRANCH.test(ws.branch) &&
        outOfScopeFiles.length === 0,
      defaultBranchShaBefore: before.defaultBranchSha,
      defaultBranchShaAfter: after.defaultSha,
      outOfScopeFiles,
    };
  }

  /** Only after acceptance (matrix §6.3): message + NightGuard trailers. Returns the commit SHA. */
  async commit(ws: Workspace, task: Task, msg: string): Promise<string> {
    if (task.state !== 'accepted') {
      throw new NightGuardFailure(
        makeError('ILLEGAL_STATE', `commit requires an accepted task, got ${task.state}`, C, 'commit', {
          taskId: task.taskId,
        }),
      );
    }
    await this.g(['add', '-A'], ws.path);
    const staged = await this.o.git.run(ws.path, ['diff', '--cached', '--quiet']);
    if (staged.exitCode === 0) return this.g(['rev-parse', 'HEAD'], ws.path); // already committed (idempotent)
    await this.g(
      [
        '-c',
        'user.name=NightGuard AI',
        '-c',
        'user.email=nightguard@users.noreply.github.com',
        'commit',
        '-m',
        msg,
        '--trailer',
        `NightGuard-Run: ${task.runId}`,
        '--trailer',
        `NightGuard-Task: ${task.taskId}`,
      ],
      ws.path,
    );
    return this.g(['rev-parse', 'HEAD'], ws.path);
  }

  /** `git push origin <branch>`: no --force; idempotent per (branch, sha). */
  async push(ws: Workspace): Promise<Result<void>> {
    if (!REPAIR_BRANCH.test(ws.branch)) {
      return fail(
        makeError('ISOLATION_FAILED', `refusing to push non-repair branch ${ws.branch}`, C, 'push'),
      );
    }
    const sha = await this.g(['rev-parse', 'HEAD'], ws.path);
    const key = opKeys.push(ws.branch, sha);
    if (await this.o.ledger.get(key)) return ok(undefined);
    const r = await this.o.git.run(ws.path, ['push', 'origin', `HEAD:refs/heads/${ws.branch}`]);
    if (r.exitCode !== 0) return fail(makeError('GITHUB_UNAVAILABLE', `push failed: ${r.stderr}`, C, 'push'));
    await this.o.ledger.record(key, { sha });
    return ok(undefined);
  }

  async remove(ws: Workspace): Promise<void> {
    await this.o.git.run(this.o.targetRepo, ['worktree', 'remove', '--force', ws.path]);
  }

  /**
   * F56 baseline: runs `fn` in a throw-away detached worktree at `baseSha` (never the target's main checkout),
   * then removes it.
   */
  async withCleanCheckout<T>(baseSha: string, fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = path.resolve(this.o.worktreesDir, `baseline-${baseSha.slice(0, 12)}-${process.pid}`);
    await fs.mkdir(path.dirname(dir), { recursive: true });
    await this.g(['worktree', 'add', '--detach', dir, baseSha]);
    try {
      return await fn(dir);
    } finally {
      await this.o.git.run(this.o.targetRepo, ['worktree', 'remove', '--force', dir]);
    }
  }
}
