/** Public interface of the repair module (doc 02 §5). */
export { TirionRepairService, repairHistory } from './RepairService.js';
export type { RepairServiceDeps } from './RepairService.js';
export { ChangeDetector } from './ChangeDetector.js';
export { FULL_PATTERN, FULL_PREFIX, fullScanBranch } from './fullScan.js';
export type { AnalysisPort } from './fullScan.js';
export { createTechDebtServices } from './createTechDebtServices.js';
export type { TechDebtServices, TechDebtServicesInput } from './createTechDebtServices.js';
export type { RepairService, TirionExecutionRecord } from './types.js';
