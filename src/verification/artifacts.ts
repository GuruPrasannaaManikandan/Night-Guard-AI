/** Where verification outputs live under runs/<runId>/ (matrix §6.2: verification/<executionId>/…). */
export const verificationArtifactPath = (executionId: string): string =>
  `verification/${executionId}/result.json`;
export const baselineArtifactPath = (): string => 'verification/baseline.json';
