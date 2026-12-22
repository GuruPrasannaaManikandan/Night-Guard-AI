/**
 * The five NightGuard roles as Omega constructs (doc 01 §3): four Omega `agent()`s and one Omega subagent
 * profile (repair → Tirion). Instructions are short and tool-centred: every number and decision comes from
 * a tool's deterministic output, the model only sequences the calls and writes short explanations.
 */
import type { AgentId } from '../contracts/common.js';
import type { AgentDescriptor } from '../contracts/orchestration.js';
import type { LlmAgentDefinition } from '../runtime/omega.js';

export const TOOL_NAMES = {
  scout: ['scan_repository', 'detect_branches'],
  planner: ['fetch_sonar_issues', 'assess_and_prioritise', 'build_repair_plans'],
  verifier: ['run_verification'],
  reporter: ['get_run_summary', 'render_report'],
} as const;

export const AGENT_DESCRIPTORS: readonly AgentDescriptor[] = [
  { agentId: 'scout', role: 'Repository Scout', omegaKind: 'agent', tools: [...TOOL_NAMES.scout] },
  {
    agentId: 'planner',
    role: 'Intelligence and Planning',
    omegaKind: 'agent',
    tools: [...TOOL_NAMES.planner],
  },
  { agentId: 'repair', role: 'Repair', omegaKind: 'subagent_profile', tools: [] },
  { agentId: 'verifier', role: 'Verification', omegaKind: 'agent', tools: [...TOOL_NAMES.verifier] },
  { agentId: 'reporter', role: 'Reporting', omegaKind: 'agent', tools: [...TOOL_NAMES.reporter] },
];

export const roleOf = (id: AgentId): AgentDescriptor['role'] =>
  (AGENT_DESCRIPTORS.find((d) => d.agentId === id) as AgentDescriptor).role;

const COMMON =
  'You are part of NightGuard AI, an unattended maintenance system. Use only your tools; never invent ' +
  'data, counts, file names or results. Tools take their inputs from the host, so call them with {}. ' +
  'If a tool fails, stop and reply with one line starting "FAILED:" and the reason.';

export const LLM_AGENT_DEFINITIONS: readonly LlmAgentDefinition[] = [
  {
    id: 'scout',
    name: 'Repository Scout',
    instructions:
      `${COMMON} Call scan_repository, then detect_branches. When both succeeded, hand off to planner ` +
      'with a one-sentence summary. Never write files, call repair tools or GitHub write APIs.',
    handoffs: ['planner'],
  },
  {
    id: 'planner',
    name: 'Intelligence and Planning',
    instructions:
      `${COMMON} Call fetch_sonar_issues, then assess_and_prioritise, then build_repair_plans. Reply with ` +
      'one short paragraph. You cannot change a risk level or make a non-repairable issue repairable.',
  },
  {
    id: 'verifier',
    name: 'Verification',
    instructions:
      `${COMMON} Call run_verification exactly once. The acceptance decision is computed in code; report ` +
      'it in one sentence and never claim a different decision.',
  },
  {
    id: 'reporter',
    name: 'Reporting',
    instructions:
      `${COMMON} Call get_run_summary, write a neutral narrative paragraph of at most 120 words using only ` +
      'its numbers, then call render_report with {"narrative": "<your paragraph>"}.',
  },
];
