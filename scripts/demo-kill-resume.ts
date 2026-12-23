/**
 * Kill-and-resume demo for a screen recording. The CLI is the built one; GitHub, SonarQube, the model and Tirion are
 * stand-ins (tests/e2e/world.ts). It is not evidence of a run with real services. Run `pnpm build` first.
 */
import { World, fix, until } from '../tests/e2e/world.js';

const banner = 'DEMO WITH STAND-IN SERVICES: not real Tirion, SonarQube, GitHub or model';
const step = (title: string): void => console.log(`\n=== ${title} ===   [${banner}]`);

const w = await World.create({ a: fix('a'), b: { attempts: [{ hang: true }, fix('b')] } });
const cli = async (args: string[]): Promise<void> => {
  console.log(`\n$ nightguard ${args.join(' ')}`);
  const result = await w.cli(args);
  console.log(result.out.trimEnd());
  console.log(`(exit ${result.code})`);
};

try {
  step('1. Start an unattended run with two issues');
  await cli(['run', '--detach', '--unattended']);
  const id = w.runs()[0] as string;
  await until(() => w.task('a').pullRequest !== undefined && w.task('b').state === 'running');
  await cli(['status', '--run-id', id]);

  step('2. Pull the plug in the middle of the second repair');
  w.kill();
  await new Promise((r) => setTimeout(r, 1_000));
  await cli(['status', '--run-id', id]);

  step('3. Resume: the finished task is not repeated');
  await cli(['resume', '--run-id', id]);
  await cli(['status', '--run-id', id]);
  console.log(`\nPull requests opened on the stand-in GitHub: ${w.pulls.length}`);
  console.log(`Attempts: a=${w.task('a').attempt}, b=${w.task('b').attempt}`);
} finally {
  w.close();
}
