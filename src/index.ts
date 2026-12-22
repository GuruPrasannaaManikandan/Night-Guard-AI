/**
 * Package entry point (`main` / `exports` in package.json → dist/index.js).
 * Shared contracts and the orchestration public interface (doc 01 §5). The CLI (Agneay) and the other
 * modules import from here or from their documented submodules.
 */
export * from './contracts/index.js';
export * from './orchestration/index.js';
export * from './integrations/sonarqube/index.js';
export * from './integrations/tirion/index.js';
export * from './maintenance/index.js';
export * from './repair/index.js';
export * from './dependencies/index.js';
export { ConfigLoader, computeConfigHash, DEFAULT_CONFIG, NightGuardConfigSchema } from './config/index.js';
export * from './integrations/github/index.js';
export { EventLogSink, Logger, createRunLogger } from './logging/index.js';
export { FileStateStore } from './persistence/FileStateStore.js';
export { DefaultRecoveryService } from './recovery/RecoveryService.js';
export { main } from './cli/index.js';
