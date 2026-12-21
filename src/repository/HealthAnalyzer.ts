import type {
  BranchInfo,
  RepositoryHealth,
  RepositoryHealthItem,
  ScanResult,
} from '../contracts/index.js';

export interface SonarHealthInput {
  total: number;
  byType: Record<string, number>;
}

export interface HealthAnalyzer {
  analyze(scan: ScanResult, branches: BranchInfo, sonar?: SonarHealthInput): RepositoryHealth;
}

export class DefaultHealthAnalyzer implements HealthAnalyzer {
  analyze(scan: ScanResult, branches: BranchInfo, sonar?: SonarHealthInput): RepositoryHealth {
    const items: RepositoryHealthItem[] = [
      {
        metric: 'repository.files.count',
        value: scan.files.length,
        status: 'measured',
        source: 'repository:scan',
      },
      {
        metric: 'repository.manifests.count',
        value: scan.manifests.length,
        status: 'measured',
        source: 'repository:scan',
      },
      {
        metric: 'repository.scan.warnings',
        value: scan.warnings.length,
        status: 'measured',
        source: 'repository:scan',
      },
      {
        metric: 'repository.scan.truncated',
        value: scan.truncated,
        status: 'measured',
        source: 'repository:scan',
      },
      {
        metric: 'repository.build_command.detected',
        value: Boolean(scan.detectedCommands.build),
        status: 'measured',
        source: 'repository:scan',
      },
      {
        metric: 'repository.test_command.detected',
        value: Boolean(scan.detectedCommands.test),
        status: 'measured',
        source: 'repository:scan',
      },
      {
        metric: 'git.branches.local',
        value: branches.localBranches.length,
        status: 'measured',
        source: 'repository:git',
      },
      {
        metric: 'git.branches.repair',
        value: branches.repairBranches.length,
        status: 'measured',
        source: 'repository:git',
      },
      {
        metric: 'git.head.detached',
        value: branches.detached,
        status: 'measured',
        source: 'repository:git',
      },
    ];

    if (sonar) {
      items.push({
        metric: 'sonar.issues.total',
        value: sonar.total,
        status: 'measured',
        source: 'sonarqube:api/issues/search',
      });
      for (const [typeKey, count] of Object.entries(sonar.byType).sort(([a], [b]) => a.localeCompare(b))) {
        items.push({
          metric: `sonar.issues.${typeKey.toLowerCase()}`,
          value: count,
          status: 'measured',
          source: 'sonarqube:api/issues/search',
        });
      }
    } else {
      items.push({
        metric: 'sonar.issues.total',
        value: null,
        status: 'not_configured',
        source: 'sonarqube',
      });
    }

    return {
      generatedAt: new Date().toISOString(),
      items,
    };
  }
}
