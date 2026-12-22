import { describe, expect, it } from 'vitest';
import type { VerificationEvidence } from '../../src/contracts/verification.js';
import { DefaultAcceptancePolicy } from '../../src/verification/AcceptancePolicy.js';
import { passingEvidence } from '../helpers/deeraj.js';

const p = new DefaultAcceptancePolicy();
const decide = (e: VerificationEvidence, head = 'r1') =>
  p.decide({ evidence: e, executionId: 'x', headRevision: head });
const mut = (f: (e: VerificationEvidence) => void) => {
  const e = passingEvidence();
  f(e);
  return e;
};

describe('AcceptancePolicy (F59, F60)', () => {
  it('accepts only when every check passes', () => {
    const r = decide(passingEvidence());
    expect(r).toMatchObject({ decision: 'accepted', reasons: [] });
  });
  const cases: [string, (e: VerificationEvidence) => void][] = [
    [
      'isolation_violated',
      (e) => {
        e.isolation.verified = false;
      },
    ],
    [
      'isolation_violated',
      (e) => {
        e.isolation.outOfScopeFiles = ['x'];
      },
    ],
    [
      'isolation_violated',
      (e) => {
        e.isolation.defaultBranchShaAfter = 'moved';
      },
    ],
    [
      'build_failed',
      (e) => {
        e.build.status = 'failed';
      },
    ],
    [
      'build_failed',
      (e) => {
        e.build.status = 'skipped';
      },
    ],
    [
      'tests_failed',
      (e) => {
        e.tests.status = 'failed';
      },
    ],
    [
      'tests_failed',
      (e) => {
        e.tests.status = 'timed_out';
      },
    ],
    [
      'tests_unavailable',
      (e) => {
        e.tests.status = 'unavailable';
      },
    ],
    [
      'regression_detected',
      (e) => {
        e.regression.newFailures = ['a::b'];
        e.regression.status = 'failed';
      },
    ],
    [
      'regression_detected',
      (e) => {
        e.regression.status = 'unavailable';
      },
    ],
    [
      'analysis_unavailable',
      (e) => {
        e.analysis.status = 'unavailable';
      },
    ],
    [
      'analysis_unavailable',
      (e) => {
        e.analysis.status = 'failed';
      },
    ],
    [
      'quality_gate_failed',
      (e) => {
        e.qualityGate.status = 'failed';
      },
    ],
    [
      'quality_gate_unavailable',
      (e) => {
        e.qualityGate.status = 'unavailable';
      },
    ],
    [
      'quality_gate_unavailable',
      (e) => {
        e.qualityGate.status = 'pending';
      },
    ],
    [
      'issue_not_resolved',
      (e) => {
        e.issueResolution.resolved = 'no';
      },
    ],
    [
      'issue_resolution_inconclusive',
      (e) => {
        e.issueResolution.resolved = 'inconclusive';
      },
    ],
    [
      'revision_mismatch',
      (e) => {
        e.build.revision = 'other';
      },
    ],
  ];
  it.each(cases)('rejects with %s', (reason, f) => {
    const r = decide(mut(f));
    expect(r.decision).toBe('rejected');
    expect(r.reasons).toEqual([reason]);
  });
  it('all 2^6 combinations: accepted only with zero failures, one reason per failing check', () => {
    const checks: [string, (e: VerificationEvidence) => void][] = [
      ['build_failed', (e) => void (e.build.status = 'failed')],
      ['tests_failed', (e) => void (e.tests.status = 'failed')],
      [
        'regression_detected',
        (e) => {
          e.regression.status = 'failed';
          e.regression.newFailures = ['t1'];
        },
      ],
      ['analysis_unavailable', (e) => void (e.analysis.status = 'unavailable')],
      ['quality_gate_failed', (e) => void (e.qualityGate.status = 'failed')],
      ['issue_not_resolved', (e) => void (e.issueResolution.resolved = 'no')],
    ];
    for (let mask = 0; mask < 64; mask++) {
      const failing = checks.filter((_, i) => mask & (1 << i));
      const r = decide(mut((e) => failing.forEach(([, f]) => f(e))));
      expect(r.decision, `mask ${mask}`).toBe(mask === 0 ? 'accepted' : 'rejected');
      expect([...r.reasons].sort(), `mask ${mask}`).toEqual(failing.map(([reason]) => reason).sort());
    }
  });
  it('rejects when evidence revision differs from worktree HEAD', () => {
    expect(decide(passingEvidence(), 'r2').reasons).toEqual(['revision_mismatch']);
  });
  it('build skipped is OK only when the plan says skip', () => {
    expect(
      decide(
        mut((e) => {
          e.build.status = 'skipped';
          e.requirements.build = 'skip';
        }),
      ).decision,
    ).toBe('accepted');
  });
  it('optional tests unavailable do not block', () => {
    expect(
      decide(
        mut((e) => {
          e.tests.status = 'unavailable';
          e.requirements.unitTests = 'optional';
          e.requirements.regression = 'optional';
          e.regression.status = 'unavailable';
        }),
      ).decision,
    ).toBe('accepted');
  });
  it('collects one reason per failing condition', () => {
    const r = decide(
      mut((e) => {
        e.build.status = 'failed';
        e.qualityGate.status = 'failed';
        e.issueResolution.resolved = 'no';
      }),
    );
    expect(r.reasons.sort()).toEqual(['build_failed', 'issue_not_resolved', 'quality_gate_failed']);
  });
});
