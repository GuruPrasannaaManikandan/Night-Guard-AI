/**
 * WorkspaceManager — doc 03 §2.5, F61. Isolated git worktrees of the TARGET repo under workspace.dir;
 * never touches the target's main checkout or default branch, never force-pushes.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Result } from '../contracts/common.js';
import type { EventBus } from '../contracts/events.js';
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
  /** Receives workspace.created / reset / removed (matrix §8). */
  bus?: Pick<EventBus, 'emit'>;
}

/** What the ledger keeps per worktree: the Workspace plus the main-checkout snapshot taken at creation. */
interface WorktreeRecord {
  workspace: Workspace;
  runId?: string;
  taskId?: string;
  porcelainBefore: string;
  defaultShaBefore: string;
}

export class WorkspaceManager {
  constructor(private readonly o: WorkspaceManagerOptions) {}

  /**
   * File modes are ignored: installing dependencies marks the `bin` files of a repository's own packages as
   * executable, which is neither part of a repair nor a reason to reject one. Paths are not quoted, or a file
   * with an accent in its name would look like one outside the plan.
   */
  private async g(args: string[], cwd = this.o.targetRepo): Promise<string> {
    const r = await this.o.git.run(cwd, ['-c', 'core.fileMode=false', '-c', 'core.quotePath=false', ...args]);
    if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  }

  async create(task: Task, baseSha: string): Promise<Result<Workspace>> {
    const branch = repairBranch(task);
    const dir = path.resolve(this.o.worktreesDir, taskKeyOf(task.kind, task.taskId));
    const prev = await this.recordOf(branch);
    if (prev && (await this.exists(prev.workspace))) return ok(prev.workspace);
    try {
      const snap = await this.snapshot();
      const found = await this.occupant(dir);
      if (found === 'foreign') throw new Error(`worktree directory already exists: ${dir}`);
      // The same task (same issue, same base) had a worktree in an earlier run. That run is over (this one
      // holds the repository lock), so its worktree makes room; its branch stays.
      if (found && found !== branch) await this.drop(dir);
      // `found === branch`: this run's own worktree; the process died before recording it.
      if (found !== branch) {
        await fs.mkdir(path.dirname(dir), { recursive: true });
        await this.g(['worktree', 'add', '-b', branch, dir, baseSha]);
      }
      const ws: Workspace = { path: dir, branch, baseSha, createdAt: new Date().toISOString() };
      const rec: WorktreeRecord = {
        workspace: ws,
        runId: task.runId,
        taskId: task.taskId,
        porcelainBefore: snap.porcelain,
        defaultShaBefore: snap.defaultSha,
      };
      await this.o.ledger.record(opKeys.worktree(branch), rec);
      await this.emit('workspace.created', ws, rec);
      return ok(ws);
    } catch (e) {
      return fail(
        makeError('ISOLATION_FAILED', e instanceof Error ? e.message : String(e), C, 'create', {
          taskId: task.taskId,
        }),
      );
    }
  }

  private async recordOf(branch: string): Promise<WorktreeRecord | undefined> {
    return (await this.o.ledger.get(opKeys.worktree(branch))) as WorktreeRecord | undefined;
  }

  private async emit(
    type: 'workspace.created' | 'workspace.reset' | 'workspace.removed',
    ws: Workspace,
    rec: WorktreeRecord | undefined,
  ): Promise<void> {
    if (!this.o.bus || !rec?.runId) return;
    await this.o.bus.emit({
      runId: rec.runId,
      type,
      ...(rec.taskId ? { taskId: rec.taskId } : {}),
      status: 'info',
      data: { path: ws.path, branch: ws.branch, baseSha: ws.baseSha },
    });
  }

  /**
   * What is at `dir`: nothing, a worktree NightGuard made for this repository (its branch), or something
   * else, which is never touched.
   */
  private async occupant(dir: string): Promise<string | 'foreign' | null> {
    const real = await fs.realpath(dir).catch(() => null);
    if (real === null) return null;
    const at = async (cwd: string) => {
      const r = await this.o.git.run(cwd, ['rev-parse', '--show-toplevel', '--git-common-dir']);
      const [top, common] = r.stdout.split(/\r?\n/);
      if (r.exitCode !== 0 || !top || !common) return null;
      return { top: await fs.realpath(top), common: await fs.realpath(path.resolve(cwd, common)) };
    };
    const [here, target] = await Promise.all([at(dir), at(this.o.targetRepo)]);
    if (!here || here.top !== real || here.common !== target?.common) return 'foreign';
    const head = await this.o.git.run(dir, ['symbolic-ref', '--short', 'HEAD']);
    const branch = head.stdout.trim();
    return head.exitCode === 0 && REPAIR_BRANCH.test(branch) ? branch : 'foreign';
  }

  async exists(ws: Workspace): Promise<boolean> {
    return fs.access(path.join(ws.path, '.git')).then(
      () => true,
      () => false,
    );
  }

  /** Reconciliation before every Tirion re-run (Tirion is not idempotent). */
  async reset(ws: Workspace): Promise<void> {
    // With the repository's own core.fileMode: a `bin` file that an install marked as executable has to be put
    // back, or the next repair is blamed for it (CHANGE_OUT_OF_SCOPE).
    const r = await this.o.git.run(ws.path, ['reset', '--hard', ws.baseSha]);
    if (r.exitCode !== 0) throw new Error(`git reset --hard ${ws.baseSha} failed: ${r.stderr}`);
    await this.g(['clean', '-fdx'], ws.path);
    for (const line of (await this.g(['status', '--porcelain', '--ignored', '-z'], ws.path)).split('\0'))
      if (line) await this.erase(path.join(ws.path, line.slice(3)));
    await this.emit('workspace.reset', ws, await this.recordOf(ws.branch));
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
   *
   * The default branch is compared with the snapshot taken when the worktree was created: the same local ref
   * both times. `before.defaultBranchSha` is the remote's (matrix §6.3), which a local branch may trail.
   */
  async verifyIsolation(
    ws: Workspace,
    before: BranchInfo,
    allowedFiles?: string[],
  ): Promise<VerificationEvidence['isolation']> {
    const after = await this.snapshot();
    const rec = await this.recordOf(ws.branch);
    const defaultShaBefore = rec?.defaultShaBefore ?? before.defaultBranchSha;
    const porcelainOk = rec ? rec.porcelainBefore === after.porcelain : true;
    const allowed = allowedFiles ? new Set(allowedFiles.map((f) => f.replace(/\\/g, '/'))) : null;
    const outOfScopeFiles = allowed ? (await this.changedFiles(ws)).filter((f) => !allowed.has(f)) : [];
    return {
      verified:
        porcelainOk &&
        defaultShaBefore === after.defaultSha &&
        REPAIR_BRANCH.test(ws.branch) &&
        outOfScopeFiles.length === 0,
      defaultBranchShaBefore: defaultShaBefore,
      defaultBranchShaAfter: after.defaultSha,
      outOfScopeFiles,
    };
  }

  /**
   * Only after acceptance (matrix §6.3): message + NightGuard trailers. Returns the commit SHA.
   * With `acceptedRevision` (VerificationResult.revision) a worktree that changed since is refused.
   */
  async commit(ws: Workspace, task: Task, msg: string, acceptedRevision?: string): Promise<string> {
    if (task.state !== 'accepted') {
      throw new NightGuardFailure(
        makeError('ILLEGAL_STATE', `commit requires an accepted task, got ${task.state}`, C, 'commit', {
          taskId: task.taskId,
        }),
      );
    }
    if (acceptedRevision !== undefined && (await this.worktreeRevision(ws)) !== acceptedRevision) {
      throw new NightGuardFailure(
        makeError('ISOLATION_FAILED', 'the worktree changed after it was verified', C, 'commit', {
          taskId: task.taskId,
          details: { path: ws.path, acceptedRevision },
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

  /** The branch stays; a worktree that cannot be deleted (a file still open on Windows) is left in place. */
  async remove(ws: Workspace): Promise<void> {
    await this.drop(ws.path);
    await this.emit('workspace.removed', ws, await this.recordOf(ws.branch));
  }

  /**
   * npm and pnpm put links into node_modules (junctions on Windows). `git worktree remove` of Git for Windows
   * follows them and deletes what they point to, which may be outside the worktree (`npm link`, `file:../x`).
   * So the directory is deleted here, where a link is removed and never followed, and git only forgets it.
   */
  private async drop(dir: string): Promise<void> {
    await this.erase(dir);
    await this.g(['worktree', 'remove', '--force', dir]);
  }
  private erase(file: string): Promise<void> {
    return fs.rm(file, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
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
      await this.drop(dir).catch(() => undefined);
    }
  }
}
