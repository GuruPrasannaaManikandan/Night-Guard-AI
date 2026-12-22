/** F08–F12: filter, classification table, risk table, ranking, plans. */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MaintenanceIssue, RiskAssessment, SonarIssue } from '../../src/contracts/maintenance.js';
import type { ScanResult } from '../../src/contracts/repository.js';
import { TaskSchema } from '../../src/contracts/schemas.js';
import { globToRegExp } from '../../src/core/protectedPaths.js';
import {
  RepairPlanSchema,
  RuleRiskAssessor,
  ScorePrioritiser,
  SonarIssueService,
  SonarRepairPlanner,
  classify,
  effectiveSeverity,
  effortMinutes,
} from '../../src/maintenance/index.js';
import { REDACTOR, RUN_ID, harness } from '../fakes/fixtures.js';

const sonar = (o: Partial<SonarIssue> = {}): SonarIssue => ({
  key: 'K1',
  rule: 'typescript:S9999',
  type: 'CODE_SMELL',
  severity: 'MAJOR',
  component: 'p:src/a.ts',
  filePath: 'src/a.ts',
  line: 2,
  message: 'fix me',
  status: 'OPEN',
  tags: [],
  ...o,
});
const root = mkdtempSync(join(tmpdir(), 'ng-pipe-'));
mkdirSync(join(root, 'src'));
writeFileSync(join(root, 'src/a.ts'), `one\nconst t = 'ghp_${'x'.repeat(36)}';\nthree\n`);
writeFileSync(join(root, 'src/big.ts'), 'x;\n'.repeat(1600));
const scan = (o: Partial<ScanResult> = {}): ScanResult => ({
  rootPath: root,
  scannedAt: new Date().toISOString(),
  files: ['src/a.ts', 'src/big.ts', 'tools/x.ts', '.github/workflows/ci.yml'].map((path) => ({
    path,
    sizeBytes: path.includes('big') ? 4800 : 60,
  })),
  manifests: [],
  projectTypes: ['node'],
  detectedCommands: { build: 'npm run build', test: 'npm test' },
  warnings: [],
  truncated: false,
  ...o,
});

describe('F09 classification', () => {
  const none = { type: undefined, severity: undefined };
  it.each([
    [{ type: 'BUG', severity: 'BLOCKER' }, 'bug', undefined],
    [{ type: 'VULNERABILITY', severity: 'CRITICAL' }, 'vulnerability', undefined],
    [{ type: 'CODE_SMELL', severity: 'MINOR' }, 'code_smell', undefined],
    [{ type: 'SECURITY_HOTSPOT' }, 'security_hotspot', undefined],
    [
      { ...none, impacts: [{ softwareQuality: 'RELIABILITY', severity: 'HIGH' }] },
      'bug',
      'derived from impacts',
    ],
    [
      {
        ...none,
        impacts: [
          { softwareQuality: 'MAINTAINABILITY', severity: 'LOW' },
          { softwareQuality: 'SECURITY', severity: 'LOW' },
        ],
      },
      'vulnerability',
      'derived from impacts',
    ],
    [none, 'unknown', 'type and impacts missing'],
  ] as [Partial<SonarIssue>, string, string | undefined][])('%j → %s', (over, category, note) => {
    const raw = sonar(over);
    const i = classify(raw);
    expect(i.category).toBe(category);
    expect([i.sourceType, i.sourceSeverity]).toEqual([raw.type, raw.severity]); // verbatim, never guessed
    if (note) expect(i.classificationNote).toContain(note);
  });
  it('takes the severity for ranking from the worst impact when there is no legacy severity', () => {
    const impacts = [
      { softwareQuality: 'MAINTAINABILITY', severity: 'LOW' },
      { softwareQuality: 'RELIABILITY', severity: 'HIGH' },
    ];
    expect(effectiveSeverity(classify(sonar({ ...none, impacts })))).toBe('CRITICAL');
    expect(effectiveSeverity(classify(sonar(none)))).toBeUndefined();
  });
});

describe('F08 issue service', () => {
  const found = [
    sonar(),
    sonar({ key: 'K2', type: 'BUG', severity: 'INFO' }),
    sonar({ key: 'K3', type: undefined, severity: undefined }),
  ];
  const meta = { total: 3, fetched: 3, complete: true, pages: 1, retrievedAt: 'x' };
  it('filters after classification, keeps unclassified issues and reports the retrieval', async () => {
    const h = await harness();
    const s = new SonarIssueService({
      sonar: { searchIssues: async () => ({ ok: true, value: { issues: found, meta } }) },
      filter: { types: ['CODE_SMELL', 'BUG'], severities: ['MAJOR'], rules: [] },
      runId: RUN_ID,
      bus: h.bus,
    });
    const r = await s.discover({});
    expect(r.ok && r.value.issues.map((i) => i.issueId)).toEqual(['sonar:K1', 'sonar:K3']);
    expect(h.store.eventsOf('sonar.issues_retrieved')[0]?.data).toMatchObject({ total: 3, complete: true });
  });
});

describe('F10 risk', () => {
  const assess = (o: Partial<SonarIssue>, s = scan(), policy = {}) =>
    new RuleRiskAssessor(policy).assess(classify(sonar(o)), s);
  it.each([
    ['ordinary smell, tests present', {}, 'low', true],
    ['allow-listed rule', { rule: 'typescript:S1128' }, 'low', true],
    ['bug, tests present', { type: 'BUG' }, 'medium', true],
    ['large file', { filePath: 'src/big.ts' }, 'medium', true],
    ['large file and bug', { filePath: 'src/big.ts', type: 'BUG' }, 'high', false],
    ['BLOCKER, even allow-listed', { severity: 'BLOCKER', rule: 'typescript:S1128' }, 'high', false],
    ['vulnerability', { type: 'VULNERABILITY' }, 'high', false],
    ['security hotspot', { type: 'SECURITY_HOTSPOT' }, 'high', false],
    ['protected path', { filePath: '.github/workflows/ci.yml' }, 'high', false],
    ['outside source roots', { filePath: 'tools/x.ts' }, 'high', false],
    ['path traversal', { filePath: '../src/a.ts' }, 'high', false],
    ['unclassified', { type: undefined }, 'unknown', false],
    ['no line', { line: undefined }, 'unknown', false],
    ['file not in the scan', { filePath: 'src/gone.ts' }, 'unknown', false],
  ] as [string, Partial<SonarIssue>, string, boolean][])('%s → %s', (_n, over, level, repairable) => {
    const r = assess(over);
    expect(r).toMatchObject({ level, repairable });
    expect(r.factors.length).toBeGreaterThan(0);
    expect(r.explanation).not.toBe('');
  });
  it('without tests only allow-listed rules stay repairable', () => {
    const bare = scan({ detectedCommands: {} });
    expect(assess({}, bare)).toMatchObject({ level: 'high', repairable: false });
    expect(assess({ rule: 'typescript:S1128' }, bare)).toMatchObject({ level: 'medium', repairable: true });
    expect(assess({}, bare, { testCommand: 'make test' })).toMatchObject({ level: 'low' });
  });
  it('adds configured protected paths to the built-in ones', () => {
    expect(assess({}, scan(), { protectedPaths: ['src/a.*'] })).toMatchObject({ repairable: false });
  });
  it('matches globs', () => {
    expect(globToRegExp('**/.env*').test('.env.local')).toBe(true);
    expect(globToRegExp('**/.env*').test('a/b/.ENV')).toBe(true);
    expect(globToRegExp('.github/**').test('x/.github/a')).toBe(false);
    expect(globToRegExp('src/*.ts').test('src/a/b.ts')).toBe(false);
  });
});

describe('F11 prioritisation', () => {
  const item = (key: string, severity: SonarIssue['severity'], level: RiskAssessment['level'], o = {}) => {
    const issue = classify(sonar({ key, severity, ...o }));
    return {
      issue,
      risk: {
        issueId: issue.issueId,
        level,
        repairable: level === 'low' || level === 'medium',
        factors: [],
        explanation: 'because',
        assessedAt: 'x',
      },
    };
  };
  it('orders ten issues by the documented score', () => {
    const allow = { rule: 'typescript:S1128' };
    const out = new ScorePrioritiser().prioritise([
      item('A', 'INFO', 'low'), // 4+9 = 13
      item('B', 'BLOCKER', 'high'), // review only, 20+3 = 23
      item('C', 'MAJOR', 'low'), // 12+9 = 21
      item('D', 'MAJOR', 'low', allow), // 23
      item('E', 'CRITICAL', 'medium'), // 16+6 = 22
      item('F', 'MINOR', 'low', { effort: '1h' }), // 8+9-2 = 15
      item('G', 'MINOR', 'low'), // 17
      item('I', 'MINOR', 'low'), // 17, tie with G
      item('H', undefined, 'unknown'), // review only, 0
      item('J', 'CRITICAL', 'low', allow), // 16+9+2 = 27
    ]);
    expect(out.map((p) => p.issueId.slice(6))).toEqual(['J', 'D', 'E', 'C', 'G', 'I', 'F', 'A', 'B', 'H']);
    expect(out.map((p) => p.score)).toEqual([27, 23, 22, 21, 17, 17, 15, 13, 23, 0]);
    expect(out.slice(-2).every((p) => p.queue === 'review_only')).toBe(true);
    expect(out.map((p) => p.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(out.every((p) => p.rationale.length > 0)).toBe(true);
  });
  it('reads Sonar effort strings', () => {
    expect(['5min', '1h30min', '2d', undefined, 'soon'].map(effortMinutes)).toEqual([5, 90, 960, 0, 0]);
  });
});

describe('F12 planning', () => {
  const planner = new SonarRepairPlanner({ redactor: REDACTOR });
  const input = (issue: MaintenanceIssue, s = scan()) => {
    const risk = new RuleRiskAssessor().assess(issue, s);
    const [prioritised] = new ScorePrioritiser().prioritise([{ issue, risk }]);
    if (!prioritised) throw new Error('no result');
    return {
      runId: RUN_ID,
      repositoryId: 'abcdef123456',
      baseSha: 'b'.repeat(40),
      discoveryTaskId: `dt-${RUN_ID}-001`,
      issue,
      risk,
      prioritised,
      scan: s,
      maxAttempts: 2,
    };
  };
  it('produces schema-valid plans and tasks with a deterministic taskId and no secrets', () => {
    const a = planner.plan(input(classify(sonar())));
    const b = planner.plan(input(classify(sonar())));
    if (!a.ok || !b.ok) throw new Error('plan failed');
    expect(RepairPlanSchema.safeParse(a.value.plan).error).toBeUndefined();
    expect(TaskSchema.safeParse(a.value.task).error).toBeUndefined();
    expect(a.value.task.taskId).toBe(b.value.task.taskId);
    expect(a.value.task.title).toBe('typescript:S9999 in src/a.ts');
    expect(JSON.stringify(a.value)).toContain('[REDACTED]');
    expect(JSON.stringify(a.value)).not.toContain('ghp_');
  });
  it('fails with INSUFFICIENT_CONTEXT when the file or line is gone, and refuses review-only issues', () => {
    const code = (i: ReturnType<typeof input>) => {
      const r = planner.plan(i);
      return r.ok ? 'ok' : r.error.code;
    };
    expect(code(input(classify(sonar({ line: 99 }))))).toBe('INSUFFICIENT_CONTEXT');
    const gone = scan({ files: [{ path: 'src/gone.ts', sizeBytes: 5 }] });
    expect(code(input(classify(sonar({ filePath: 'src/gone.ts' })), gone))).toBe('INSUFFICIENT_CONTEXT');
    expect(code(input(classify(sonar({ type: 'VULNERABILITY' }))))).toBe('ILLEGAL_STATE');
  });
  it('marks checks without a command as skip, never as passed', () => {
    const r = planner.plan(
      input(classify(sonar({ rule: 'typescript:S1128' })), scan({ detectedCommands: {} })),
    );
    expect(r.ok && r.value.plan.verification).toMatchObject({
      build: 'skip',
      unitTests: 'skip',
      regression: 'skip',
    });
  });
});
