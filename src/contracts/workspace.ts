/**
 * D14 (recommended, pending confirmation): Workspace moves out of repair.ts into its own file owned by
 * Deeraj, whose WorkspaceManager produces it. Shape unchanged from INTEGRATION_MATRIX §7.6.
 */
import type { ISODateTime } from './common.js';

export interface Workspace {
  path: string;
  branch: string;
  baseSha: string;
  createdAt: ISODateTime;
}
