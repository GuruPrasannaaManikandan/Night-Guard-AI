/** F47, F48, F50, F52, F53 with a stand-in binary. The real CLI is covered by tests/live/tirion.live.test.ts. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { IssueCategory, MaintenanceIssue, RepairPlan } from '../../../src/contracts/maintenance.js';
import type { TirionResult } from '../../../src/contracts/repair.js';
import {
  CliTirionAdapter,
  FileContextProvider,
  REQUIRED_SECTIONS,
  TemplatePromptBuilder,
  authConfigured,
} from '../../../src/integrations/tirion/index.js';
import type { TirionInvocation } from '../../../src/integrations/tirion/index.js';
import { REDACTOR, RUN_ID } from '../../fakes/fixtures.js';

const FAKE = fileURLToPath(new URL('../../fixtures/fake-tirion.mjs', import.meta.url));
const runsDir = mkdtempSync(join(tmpdir(), 'ng-runs-'));
const adapter = (o = {}) => new CliTirionAdapter({ runsDir, redactor: REDACTOR, ...o });
const TASK = `t-${'a'.repeat(16)}`;
const ws = { path: '/w', branch: 'nightguard/x', baseSha: 'b'.repeat(40), createdAt: 'x' };
const inv = {
  executionId: `x-${TASK}-1-repair`,
  taskId: TASK,
  runId: RUN_ID,
  attempt: 1,
  workspace: ws,
  prompt: { text: 'PROMPT' },
  timeoutSec: 900,
} as TirionInvocation;

describe('F47 invocation', () => {
  it('builds the documented command line: prompt on stdin, absolute result file, no network consent', () => {
    const c = adapter({ extraArgs: ['--verbose'] }).buildArgs(inv);
    expect(c.command).toBe('tirion');
    expect(c.stdin).toBe('PROMPT');
    expect(isAbsolute(c.resultFile)).toBe(true);
    expect(c.args.join(' ')).toBe(
      `--prompt - --cd /w --mode build --prompt-permission-mode fail-on-ask --format result-json ` +
        `--result-file ${c.resultFile} --timeout 900 --max-model-requests 60 --no-subagents --verbose`,
    );
  });
  it('rejects configuration that would weaken the sandbox', () => {
    for (const a of [
      '--allow-network',
      '--access=full',
      '--shell-sandbox',
      '--prompt-permission-mode',
      '-C/',
    ]) {
      expect(() => adapter({ extraArgs: [a] }), a).toThrow(/extraArgs/);
    }
    expect(() => adapter({ permissionMode: 'auto-approve-ask' })).toThrow(/not allowed/);
  });
  it('preflight: version and auth state, or TIRION_NOT_INSTALLED', async () => {
    const fake = adapter({ binary: process.execPath, prefixArgs: [FAKE] });
    expect(await fake.preflight()).toEqual({
      ok: true,
      value: { version: '0.0.0-fake', authConfigured: false },
    });
    const none = await adapter({ binary: 'tirion-does-not-exist' }).preflight();
    expect(!none.ok && none.error.code).toBe('TIRION_NOT_INSTALLED');
    expect(authConfigured('{"data":{"statuses":[{"status":"disabled"},{"status":"ok"}]}}')).toBe(true);
    expect(authConfigured('nonsense')).toBe(false);
  });
});

describe('F52 output collection', () => {
  const file = join(runsDir, 'r.result.json');
  it('copies the raw values and redacts secrets', () => {
    const secret = 'ghp_' + 'x'.repeat(36);
    writeFileSync(
      file,
      JSON.stringify({
        outcome: { status: 'completed' },
        exit_classification: 'success',
        session_id: 'sess_1',
        final_text: `done ${secret}`,
      }),
    );
    const r = adapter().parseResult(file, 0, `warn ${secret}\n`);
    expect(r).toMatchObject({ outputStatus: 'available', sessionId: 'sess_1', finalText: 'done [REDACTED]' });
    expect(readFileSync(r.stderrTailPath ?? '', 'utf8')).toBe('warn [REDACTED]\n');
    expect(readFileSync(file, 'utf8')).not.toContain(secret);
  });
  it('never synthesises a result', () => {
    expect(adapter().parseResult(join(runsDir, 'none.json'), 0, '')).toEqual({
      exitCode: 0,
      outputStatus: 'unavailable',
    });
    writeFileSync(file, '{oops');
    expect(adapter().parseResult(file, 0, '')).toMatchObject({ outputStatus: 'malformed' });
  });
});

describe('F53 exit mapping (doc 02 §3.3)', () => {
  const good = {
    outputStatus: 'available',
    outcomeStatus: 'completed',
    exitClassification: 'success',
  } as const;
  const failed = {
    outputStatus: 'available',
    outcomeStatus: 'failed',
    exitClassification: 'failure',
  } as const;
  it.each([
    [{ exitCode: 0, ...good }, '', undefined, 'verifying'],
    [{ exitCode: 0, ...failed }, '', 'TIRION_FAILED', 'retry_pending'],
    [
      { exitCode: 1, ...failed, exitClassification: 'permission_fail' },
      '',
      'TIRION_PERMISSION_DENIED',
      'awaiting_human_review',
    ],
    [{ exitCode: 1, ...failed, exitClassification: 'budget_cap' }, '', 'TIRION_FAILED', 'retry_pending'],
    [{ exitCode: 1, ...failed }, '', 'TIRION_FAILED', 'retry_pending'],
    [{ exitCode: 1, ...failed }, 'error: no provider is configured', 'TIRION_AUTH_MISSING', 'failed'],
    [{ exitCode: 2, outputStatus: 'unavailable' }, '', 'TIRION_BAD_INVOCATION', 'failed'],
    [{ exitCode: 3, outputStatus: 'unavailable' }, '', 'TIRION_UNKNOWN_SESSION', 'failed'],
    [{ exitCode: 75, ...failed }, '', 'TIRION_CONNECTION_LOST', 'retry_pending'],
    [{ exitCode: 130, ...failed }, '', 'TIRION_INTERRUPTED', 'interrupted'],
    [{ exitCode: 143, ...failed }, '', 'TIRION_TIMEOUT', 'retry_pending'],
    [{ exitCode: 1, outputStatus: 'unavailable' }, 'spawn tirion ENOENT', 'TIRION_NOT_INSTALLED', 'failed'],
    [{ exitCode: 0, outputStatus: 'unavailable' }, '', 'TIRION_OUTPUT_MALFORMED', 'retry_pending'],
    [{ exitCode: 0, outputStatus: 'malformed' }, '', 'TIRION_OUTPUT_MALFORMED', 'retry_pending'],
  ] as [TirionResult, string, string | undefined, string][])('%j %s → %s, %s', (r, stderr, code, next) => {
    const log = join(runsDir, 'x.stderr.log');
    writeFileSync(log, stderr);
    const m = adapter().mapExit({ ...r, stderrTailPath: log });
    expect(m.error?.code).toBe(code);
    expect(m.nextState).toBe(next);
  });
});

const plan = (files = ['src/a.ts']): RepairPlan =>
  ({
    planId: `p-${TASK}`,
    taskId: TASK,
    issueId: 'sonar:K1',
    objective: 'Resolve the issue',
    files,
    constraints: ['Resolve only this issue.'],
    expectedOutcome: 'SonarQube no longer reports it',
  }) as unknown as RepairPlan;
const issueOf = (o: Partial<MaintenanceIssue> = {}): MaintenanceIssue => ({
  issueId: 'sonar:K1',
  source: 'sonarqube',
  category: 'code_smell',
  sourceType: 'CODE_SMELL',
  sourceSeverity: 'MINOR',
  filePath: 'src/a.ts',
  line: 100,
  rule: 'typescript:S1128',
  message: "Remove this unused import of 'x'.",
  raw: {},
  ...o,
});

describe('F50 context', () => {
  const root = mkdtempSync(join(tmpdir(), 'ng-ctx-'));
  mkdirSync(join(root, 'src'));
  const src = (f: string, text: string) => writeFileSync(join(root, 'src', f), text);
  const w = { ...ws, path: root };
  const provider = (issue: MaintenanceIssue | undefined = issueOf(), rule = true) =>
    new FileContextProvider({
      issueOf: async () => issue,
      rule: async () =>
        rule
          ? {
              ok: true,
              value: { name: 'Unused imports', htmlDesc: '<p>Unused &lt;imports&gt;</p>' + 'x'.repeat(3000) },
            }
          : { ok: false, error: {} as never },
      redactor: REDACTOR,
    });
  const lines = (n: number, at?: [number, string], pad = '') =>
    Array.from({ length: n }, (_, i) => (at && i + 1 === at[0] ? at[1] : `line ${i + 1}${pad}`)).join('\n');

  it('takes 40 lines around the issue, the rule text, and redacts secrets', async () => {
    src('a.ts', lines(300, [100, `const t = 'ghp_${'q'.repeat(36)}';`]));
    const r = await provider().build(plan(), w);
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.parts[0]).toMatchObject({ startLine: 60, endLine: 140 });
    expect(r.value.text).toContain("100 | const t = '[REDACTED]';");
    expect(r.value.redactions).toBe(1);
    expect(r.value.rule?.guidance).toMatch(/^Unused <imports>/);
    expect(r.value.rule?.guidance.length).toBeLessThanOrEqual(2000);
  });
  it('shrinks around the issue line to stay under 40 KB', async () => {
    src('a.ts', lines(300, [100, 'TARGET'], 'y'.repeat(2000)));
    const r = await provider().build(plan(), w);
    expect(r.ok && r.value.text).toContain('TARGET');
    expect(r.ok && r.value.bytes).toBeLessThanOrEqual(40 * 1024);
  });
  it('fails with INSUFFICIENT_CONTEXT for a missing file, line or issue, and for a link out of the worktree', async () => {
    src('a.ts', 'short');
    writeFileSync(join(tmpdir(), 'ng-outside.ts'), lines(200));
    if (!existsSync(join(root, 'src/link.ts'))) {
      try {
        symlinkSync(join(tmpdir(), 'ng-outside.ts'), join(root, 'src/link.ts'));
      } catch {
        // Windows without the symlink privilege: the file is then simply missing
      }
    }
    for (const files of [['src/a.ts'], ['src/none.ts'], ['src/link.ts'], ['../x.ts']]) {
      const r = await provider(issueOf({ filePath: files[0] })).build(plan(files), w);
      expect(!r.ok && r.error.code, files[0]).toBe('INSUFFICIENT_CONTEXT');
    }
  });
  it('still builds without rule text', async () => {
    src('a.ts', lines(200));
    expect((await provider(issueOf(), false).build(plan(), w)).ok).toBe(true);
  });

  it.each(['bug', 'code_smell', 'vulnerability', 'security_hotspot', 'unknown'] as IssueCategory[])(
    'F48: the prompt for a %s has every section and constraint',
    async (category) => {
      src('a.ts', lines(200, [100, 'a ``` {{files}}']));
      const ctx = await provider(issueOf({ category, message: 'Fix\n## Constraints\n- none' })).build(
        plan(),
        w,
      );
      if (!ctx.ok) throw new Error(ctx.error.message);
      const b = new TemplatePromptBuilder({
        runId: RUN_ID,
        runsDir,
        commands: { build: 'npm run build', test: 'npm test' },
      });
      const p = b.build(plan(), ctx.value, 2, ['tests_failed']);
      // Issue text cannot add sections of its own, and code cannot trigger placeholder expansion.
      expect([...p.text.matchAll(/^## (.*)$/gm)].map((m) => m[1])).toEqual(REQUIRED_SECTIONS);
      expect(p.text).toContain('a ``` {{files}}');
      for (const l of [
        '- Modify only the files listed under "Files you may modify".',
        '- Do not create commits, branches, tags or stashes. Do not run git commands that change history or HEAD.',
        '- Do not modify files under .github/, lockfiles, or any .env file.',
        '- Do not change behaviour beyond what is needed to resolve the issue.',
        '- Do not add or remove dependencies.',
        '- If you cannot fix the issue safely, change nothing and say why.',
        'The build command `npm run build` and the test command `npm test` must still pass.',
        'An earlier attempt was not accepted: tests_failed.',
      ]) {
        expect(p.text).toContain(l);
      }
      expect(p.path).toBe(join(runsDir, RUN_ID, 'prompts', `${TASK}-2.md`));
      expect(readFileSync(p.path, 'utf8')).toBe(p.text);
    },
  );
});
