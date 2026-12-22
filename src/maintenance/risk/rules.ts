/** F10 rule data (doc 02 §4.2). */

const KEYS = [
  'S1116',
  'S1125',
  'S1126',
  'S1128',
  'S1481',
  'S1854',
  'S3353',
  'S3504',
  'S3863',
  'S4325',
  'S6582',
];
/**
 * Low-risk JS/TS maintainability rules: unused imports and variables, dead stores, redundant booleans and
 * assertions, `const` over `let`/`var`, duplicate imports, optional chaining.
 * Not yet confirmed on demo-target (V-SQ-03); override with `RiskPolicy.allowRules`.
 */
export const DEFAULT_ALLOW_RULES: readonly string[] = KEYS.flatMap((k) => [
  `typescript:${k}`,
  `javascript:${k}`,
]);

export const LARGE_FILE_LINES = 1_500;

/** Directory names that count as source roots when the scan contains them. */
export const SOURCE_ROOT_NAMES: readonly string[] = [
  'src',
  'lib',
  'app',
  'apps',
  'packages',
  'server',
  'client',
  'source',
];
