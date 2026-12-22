// TEST-ONLY stand-in for `npx`: `--version`, and `--yes @sonar/scan -D…`, which leaves report-task.txt in the
// scanner's working directory and tells the SonarQube stand-in which checkout was analysed for which branch.
/* global console, process, fetch, URLSearchParams */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('10.0.0');
  process.exit(0);
}
const d = Object.fromEntries(args.filter((a) => a.startsWith('-D')).map((a) => a.slice(2).split(/=(.*)/s)));
if (!process.env.SONAR_TOKEN || process.env.GITHUB_TOKEN) process.exit(3); // gets its own token and no other
const q = new URLSearchParams({ branch: d['sonar.branch.name'], dir: process.cwd() });
const { ceTaskId } = await (await fetch(`${d['sonar.host.url']}/test/analysed?${q}`)).json();
mkdirSync(d['sonar.working.directory'], { recursive: true });
writeFileSync(join(d['sonar.working.directory'], 'report-task.txt'), `ceTaskId=${ceTaskId}\n`);
