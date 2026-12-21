import type { Result, RunId } from '../../contracts/common.js';
import type { Checkpoint } from '../../contracts/persistence.js';
import type { TaskState } from '../../contracts/tasks.js';
import { TERMINAL_TASK_STATES } from '../../contracts/tasks.js';
import type { FileStateStore } from '../../persistence/FileStateStore.js';

export const PERIODIC_CHECKPOINT_MS = 10 * 60_000;

/** States whose entry requires a checkpoint (INTEGRATION_MATRIX §9). */
export const needsCheckpoint = (to: TaskState) => to === 'verifying' || to === 'interrupted' || TERMINAL_TASK_STATES.includes(to);

/** F64 — writes checkpoints and emits checkpoint.written / checkpoint.failed. */
export class CheckpointService {
  private timer: NodeJS.Timeout | undefined;
  /** Set when a write failed; Prasannaa's engine must pause dispatch while true. */
  failed = false;

  constructor(private readonly store: FileStateStore, private readonly onFailure?: (runId: RunId, r: Result<Checkpoint>) => void) {}

  async write(runId: RunId, reason: Checkpoint['reason']): Promise<Result<Checkpoint>> {
    const r = await this.store.writeCheckpoint(runId, reason);
    if (r.ok) {
      this.failed = false;
      await this.store.appendEvent({ runId, type: 'checkpoint.written', status: 'succeeded', data: { seq: r.value.seq, reason, checkpointId: r.value.checkpointId } });
    } else {
      this.failed = true;
      await this.store.appendEvent({ runId, type: 'checkpoint.failed', status: 'failed', error: r.error, data: { reason } }).catch(() => undefined);
      this.onFailure?.(runId, r);
    }
    return r;
  }

  /** Call after every persisted task.state_changed. */
  async onTaskTransition(runId: RunId, to: TaskState) {
    return needsCheckpoint(to) ? this.write(runId, 'task_transition') : null;
  }

  startPeriodic(runId: RunId, everyMs = PERIODIC_CHECKPOINT_MS) {
    this.stopPeriodic();
    this.timer = setInterval(() => { void this.write(runId, 'periodic'); }, everyMs);
    this.timer.unref();
  }
  stopPeriodic() { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
}
