export { scanDependencies } from './DependencyScanner.js';
export { findOutdated, findVulnerabilities, runNpm } from './npm.js';
export type { NpmRunner } from './npm.js';
export { UPDATES_DEFERRED, buildDependencySection, monitorDependencies } from './DependencyReport.js';
export type * from './types.js';
