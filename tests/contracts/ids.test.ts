import { describe, expect, it } from 'vitest';
import {
  discoveryTaskIdOf,
  executionIdOf,
  isDiscoveryTaskId,
  isRunId,
  isTaskId,
  newRunId,
  repositoryIdOf,
  taskIdOf,
  taskKeyOf,
} from '../../src/contracts/ids.js';
import { ERROR_CATALOGUE } from '../../src/contracts/errors.js';
import { AgentMessageSchema } from '../../src/contracts/schemas.js';

describe('identifier formats (§6.1, D1)', () => {
  it('runId is ng-<yyyyMMdd>-<HHmmss>-<6 hex> in UTC', () => {
    const id = newRunId(new Date('2026-12-22T01:30:05.123Z'), 'a1b2c3');
    expect(id).toBe('ng-20261222-013005-a1b2c3');
    expect(isRunId(newRunId())).toBe(true);
  });

  it('taskId is deterministic and distinct per input', () => {
    const a = taskIdOf('repo', 'sonar_issue', 'sonar:K1', 'sha');
    expect(a).toBe(taskIdOf('repo', 'sonar_issue', 'sonar:K1', 'sha'));
    expect(a).not.toBe(taskIdOf('repo', 'sonar_issue', 'sonar:K2', 'sha'));
    expect(isTaskId(a)).toBe(true);
    expect(taskKeyOf('sonar_issue', a)).toBe(`sonar-${a.slice(2, 10)}`);
  });

  it('repositoryId is 12 hex and normalises the origin URL', () => {
    expect(repositoryIdOf('https://github.com/O/R.git')).toBe(repositoryIdOf('https://github.com/o/r/'));
    expect(repositoryIdOf('x')).toMatch(/^[0-9a-f]{12}$/);
  });

  it('discovery task id is run-scoped and cannot collide with a taskId', () => {
    const dt = discoveryTaskIdOf('ng-20261222-013005-a1b2c3', 1);
    expect(dt).toBe('dt-ng-20261222-013005-a1b2c3-001');
    expect(isDiscoveryTaskId(dt)).toBe(true);
    expect(isTaskId(dt)).toBe(false);
    expect(executionIdOf(dt, 1, 'discover')).toBe(`x-${dt}-1-discover`);
    expect(() => discoveryTaskIdOf('ng-20261222-013005-a1b2c3', 0)).toThrow(RangeError);
  });

  it('AgentMessage accepts a discovery task id and rejects other ids (D1)', () => {
    const base = {
      messageId: '01JFZZZZZZZZZZZZZZZZZZZZZZ',
      runId: 'ng-20261222-013005-a1b2c3',
      from: 'scout',
      to: 'planner',
      type: 'stage_output',
      payload: {},
      sentAt: '2026-12-22T01:30:05.000Z',
    };
    const dt = discoveryTaskIdOf('ng-20261222-013005-a1b2c3', 2);
    expect(
      AgentMessageSchema.safeParse({ ...base, taskId: dt, correlationId: executionIdOf(dt, 1, 'discover') })
        .success,
    ).toBe(true);
    expect(
      AgentMessageSchema.safeParse({ ...base, taskId: 'task-1', correlationId: 'x-a-1-plan' }).success,
    ).toBe(false);
  });

  it('error catalogue includes the D3 additions with the agreed classification', () => {
    expect(ERROR_CATALOGUE.NOT_IMPLEMENTED).toMatchObject({ category: 'internal', retryable: false });
    expect(ERROR_CATALOGUE.DEP_REGISTRY_UNAVAILABLE).toMatchObject({ retryable: true, owner: 'C' });
    expect(ERROR_CATALOGUE.DEP_AUDIT_UNAVAILABLE).toMatchObject({ retryable: true, owner: 'C' });
  });
});
