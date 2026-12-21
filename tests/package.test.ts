/** Gemini #4: the package entry point (package.json main/exports → dist/index.js, built from src/index.ts). */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as pkg from '../src/index.js';

describe('package entry point', () => {
  it('re-exports the contracts and the orchestration public interface (doc 01 §5)', () => {
    for (const name of [
      'WorkflowEngine',
      'TaskStateMachine',
      'TaskGraph',
      'TaskDispatcher',
      'HandoffManager',
      'AgentStatusTracker',
      'AgentFailureHandler',
      'OmegaRuntimeFactory',
      'DefaultEventBus',
      'SessionManager',
      'ShutdownController',
      'prepareRun',
      'newRunId',
      'AgentMessageSchema',
      'ERROR_CATALOGUE',
    ]) {
      expect(pkg, name).toHaveProperty(name);
    }
  });

  it('package.json main/exports point at the built entry', () => {
    const p = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      main: string;
      exports: { '.': { import: string } };
    };
    expect(p.main).toBe('./dist/index.js');
    expect(p.exports['.'].import).toBe('./dist/index.js');
  });
});
