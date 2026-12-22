/**
 * Package entry point (`main` / `exports` in package.json → dist/index.js).
 * Shared contracts and the orchestration public interface (doc 01 §5). The CLI (Agneay) and the other
 * modules import from here or from their documented submodules.
 */
export * from './contracts/index.js';
export * from './orchestration/index.js';
