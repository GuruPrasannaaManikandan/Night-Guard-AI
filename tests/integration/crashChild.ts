/** Starts a run and dies (process.exit, no cleanup) at the moment named in argv: { world, keys, at, hooks }. */
import { proc, useWorld } from './world.js';
import type { Hooks, World } from './world.js';

const a = JSON.parse(process.argv[2] as string) as {
  world: World;
  keys: string[];
  at: 'discover' | 'repair' | 'verify' | 'commit';
  hooks: Pick<Hooks, 'dependsOn' | 'maxAttempts'>;
};
useWorld(a.world);
const die = (): never => process.exit(99);
await proc(a.keys, {
  ...a.hooks,
  ...(a.at === 'discover' ? { onDiscover: die } : {}),
  ...(a.at === 'repair' ? { onRepair: die } : {}),
  ...(a.at === 'verify' ? { onVerify: die } : {}),
  ...(a.at === 'commit' ? { onCommit: die } : {}),
}).start();
