import { TASK_STATES } from '../contracts/index.js';
import type { RunState, TaskState, TaskSummary } from '../contracts/index.js';

export function computeTaskSummary(state: Pick<RunState, 'tasks'>): TaskSummary {
  const byState = Object.fromEntries(TASK_STATES.map((s) => [s, 0])) as Record<TaskState, number>;

  const tasks = Object.values(state.tasks);
  for (const task of tasks) {
    byState[task.state] = (byState[task.state] ?? 0) + 1;
  }

  return {
    total: tasks.length,
    byState,
  };
}
