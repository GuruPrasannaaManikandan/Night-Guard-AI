/** Wires doc 02's services for one run. The CLI spreads the result into `RunServices`. */
import { join } from 'node:path';
import type { RunId } from '../contracts/common.js';
import type { NightGuardConfig } from '../contracts/config.js';
import type { EventBus } from '../contracts/events.js';
import type { StateStore } from '../contracts/persistence.js';
import { HttpSonarClient } from '../integrations/sonarqube/index.js';
import type { SonarClient } from '../integrations/sonarqube/index.js';
import {
  CliTirionAdapter,
  FileContextProvider,
  TemplatePromptBuilder,
} from '../integrations/tirion/index.js';
import type { RedactorPort, TirionAdapter } from '../integrations/tirion/index.js';
import {
  RuleRiskAssessor,
  ScorePrioritiser,
  SonarIssueService,
  SonarRepairPlanner,
} from '../maintenance/index.js';
import type { IssueService, Prioritiser, RepairPlanner, RiskAssessor } from '../maintenance/index.js';
import { ChangeDetector } from './ChangeDetector.js';
import { fullScanWith } from './fullScan.js';
import type { AnalysisPort } from './fullScan.js';
import { TirionRepairService } from './RepairService.js';
import type { RepairService } from './types.js';

export interface TechDebtServicesInput {
  runId: RunId;
  config: Pick<NightGuardConfig, 'repository' | 'sonar' | 'tirion' | 'verification' | 'logging'>;
  sonarToken: string | undefined;
  store: StateStore;
  bus: EventBus;
  redactor: RedactorPort;
  /** Commands found by the scanner, used where the configuration names none. */
  detectedCommands?: { build?: string; test?: string };
  /**
   * Deeraj's `SonarAnalysis`, for the scan that shows whether the issue is gone. A function, because
   * `SonarAnalysis` itself needs `sonar` from this result. Without it no repair can be accepted unless
   * the repair branch is long-lived.
   */
  analysis?: () => AnalysisPort;
  /** For tests. */
  sonar?: SonarClient;
  tirion?: CliTirionAdapter;
}

export interface TechDebtServices {
  sonar: SonarClient;
  issues: IssueService;
  risk: RiskAssessor;
  prioritiser: Prioritiser;
  planner: RepairPlanner;
  repair: RepairService;
  tirion: TirionAdapter;
}

export function createTechDebtServices(i: TechDebtServicesInput): TechDebtServices {
  const { config, runId, store, bus, redactor } = i;
  const runsDir = config.logging.runsDir;
  const { protectedPaths } = config.repository;
  const build = config.verification.buildCommand ?? i.detectedCommands?.build;
  const test = config.verification.testCommand ?? i.detectedCommands?.test;
  const commands = { ...(build ? { build } : {}), ...(test ? { test } : {}) };
  const sonar = i.sonar ?? new HttpSonarClient({ config: config.sonar, token: i.sonarToken });
  const tirion =
    i.tirion ??
    new CliTirionAdapter({
      binary: config.tirion.binary,
      permissionMode: config.tirion.permissionMode,
      maxModelRequests: config.tirion.maxModelRequests,
      extraArgs: config.tirion.extraArgs,
      runsDir,
      redactor,
    });
  const issueOf = async (id: string) => {
    const s = await store.load(runId);
    return s.ok ? s.value.issues[id] : undefined;
  };
  return {
    sonar,
    issues: new SonarIssueService({ sonar, filter: config.sonar.issueFilter, runId, bus }),
    risk: new RuleRiskAssessor({ protectedPaths, ...(test ? { testCommand: test } : {}) }),
    prioritiser: new ScorePrioritiser(),
    planner: new SonarRepairPlanner({ redactor, commands, regression: config.verification.regression, bus }),
    tirion,
    repair: new TirionRepairService({
      runId,
      store,
      bus,
      sonar,
      tirion,
      context: new FileContextProvider({ issueOf, rule: (k) => sonar.getRule(k), redactor }),
      prompts: new TemplatePromptBuilder({ runId, runsDir, commands }),
      changes: new ChangeDetector({ protectedPaths, redactor }),
      timeoutSec: config.tirion.timeoutSec,
      ...(i.analysis ? { fullScan: fullScanWith(i.analysis, join(runsDir, runId, 'sonar-full')) } : {}),
    }),
  };
}
