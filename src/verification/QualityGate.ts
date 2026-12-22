import type { QualityGateResult } from '../contracts/verification.js';

export interface SonarProjectStatus {
  status: 'OK' | 'ERROR' | 'NONE' | 'WARN' | string;
  conditions?: { metricKey: string; status: string; actualValue?: string; errorThreshold?: string }[];
}

/** F58 — OK→passed, ERROR→failed, NONE/WARN/HTTP error/timeout→unavailable. */
export function mapQualityGate(
  input: { ok: true; value: SonarProjectStatus } | { ok: false },
  analysisId?: string,
): QualityGateResult {
  const retrievedAt = new Date().toISOString();
  if (!input.ok) return { status: 'unavailable', conditions: [], analysisId, retrievedAt };
  const s = input.value;
  const conditions = (s.conditions ?? []).map((c) => ({
    metric: c.metricKey,
    status: c.status,
    actual: c.actualValue,
    threshold: c.errorThreshold,
  }));
  const sonarStatus = (
    ['OK', 'ERROR', 'NONE', 'WARN'].includes(s.status) ? s.status : undefined
  ) as QualityGateResult['sonarStatus'];
  const status: QualityGateResult['status'] =
    s.status === 'OK' ? 'passed' : s.status === 'ERROR' ? 'failed' : 'unavailable';
  return { status, sonarStatus, conditions, analysisId, retrievedAt };
}
