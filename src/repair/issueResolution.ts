/**
 * F14: is the original issue gone from the analysis of the repair branch? (doc 02 §4.5)
 * Neighbours that existed before the repair are told apart by message: two unused imports on adjacent
 * lines carry the same rule, and fixing one must not be reported as unresolved because of the other.
 */
import type { MaintenanceIssue, SonarIssue } from '../contracts/maintenance.js';

const NEAR = 5;

/** The open issue that shows the target is still there, or undefined. */
export function stillOpen(
  target: MaintenanceIssue,
  known: readonly MaintenanceIssue[],
  found: readonly SonarIssue[],
): SonarIssue | undefined {
  const key = target.issueId.replace(/^sonar:/, '');
  const at = target.line ?? 0;
  const siblings = known.filter(
    (i) => i.issueId !== target.issueId && i.rule === target.rule && i.filePath === target.filePath,
  );
  return found.find((f) => {
    if (f.key === key) return true;
    if (f.rule !== target.rule) return false;
    const line = f.line ?? 0;
    const twins = siblings.filter((s) => s.message === f.message);
    if (f.message === target.message) {
      // Same text as the target: only a known twin that is clearly closer explains it.
      return !twins.some((s) => Math.abs(line - (s.line ?? 0)) < Math.abs(line - at));
    }
    return twins.length === 0 && Math.abs(line - at) <= NEAR;
  });
}
