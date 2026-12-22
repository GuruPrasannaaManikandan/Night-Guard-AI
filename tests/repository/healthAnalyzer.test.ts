import { describe, expect, it } from 'vitest';
import type { BranchInfo, ScanResult } from '../../src/contracts/index.js';
import { DefaultHealthAnalyzer } from '../../src/repository/HealthAnalyzer.js';

const sampleScan: ScanResult = {
  rootPath: '/repo',
  scannedAt: '2026-12-22T01:00:00.000Z',
  files: [
    { path: 'src/a.ts', sizeBytes: 120, language: 'typescript' },
    { path: 'package.json', sizeBytes: 80, language: 'json' },
  ],
  manifests: [{ path: 'package.json', kind: 'npm' }],
  projectTypes: ['node', 'typescript'],
  detectedCommands: { build: 'npm run build', test: 'npm test' },
  warnings: [],
  truncated: false,
};

const sampleBranches: BranchInfo = {
  current: 'main',
  detached: false,
  headSha: 'abc123',
  defaultBranch: 'main',
  defaultBranchSha: 'abc123',
  protectedBranches: ['main'],
  localBranches: ['main'],
  repairBranches: [],
  source: 'origin_head',
};

describe('F05 — HealthAnalyzer', () => {
  const analyzer = new DefaultHealthAnalyzer();

  it('includes measured SonarQube counts with source when Sonar is configured', () => {
    const health = analyzer.analyze(sampleScan, sampleBranches, {
      total: 12,
      byType: { CODE_SMELL: 9, BUG: 3 },
    });

    const totalItem = health.items.find((i) => i.metric === 'sonar.issues.total');
    expect(totalItem).toEqual({
      metric: 'sonar.issues.total',
      value: 12,
      status: 'measured',
      source: 'sonarqube:api/issues/search',
    });

    const bugItem = health.items.find((i) => i.metric === 'sonar.issues.bug');
    expect(bugItem?.value).toBe(3);
    expect(bugItem?.status).toBe('measured');

    // Every measured item MUST have a non-empty source; no synthetic overall 'healthy' claim
    for (const item of health.items) {
      if (item.status === 'measured') {
        expect(item.source.length).toBeGreaterThan(0);
      }
      expect(item.metric.toLowerCase()).not.toContain('healthy');
      expect(item.metric.toLowerCase()).not.toContain('score');
    }
  });

  it('marks SonarQube items as not_configured when Sonar is omitted', () => {
    const health = analyzer.analyze(sampleScan, sampleBranches);

    const totalItem = health.items.find((i) => i.metric === 'sonar.issues.total');
    expect(totalItem).toEqual({
      metric: 'sonar.issues.total',
      value: null,
      status: 'not_configured',
      source: 'sonarqube',
    });
  });
});
