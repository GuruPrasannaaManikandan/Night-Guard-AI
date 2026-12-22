// TEST-ONLY stand-in for the Tirion CLI. Behaviour comes from FAKE_TIRION in the prompt text:
//   FAKE_TIRION {"exit":0,"outcome":"completed","class":"success","write":{"src/a.ts":"..."},"git":[["commit",...]]}
/* global console, process, setInterval */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (n) => args[args.indexOf(n) + 1];
if (args[0] === '--version') {
  console.log('tirion 0.0.0-fake');
  process.exit(0);
}
if (args[0] === 'auth') {
  console.log(JSON.stringify({ data: { statuses: [{ provider: 'x', status: 'not_configured' }] } }));
  process.exit(0);
}
const prompt = readFileSync(0, 'utf8');
const script = JSON.parse(/FAKE_TIRION (\{.*\})/.exec(prompt)?.[1] ?? '{}');
const attempt = Number(/attempt (\d+)/.exec(prompt)?.[1] ?? 1);
const s = script.attempts ? script.attempts[attempt - 1] : script;
const cwd = opt('--cd');
for (const [f, text] of Object.entries(s.write ?? {})) writeFileSync(join(cwd, f), text);
for (const g of s.git ?? []) execFileSync('git', g, { cwd, stdio: 'ignore' });
if (s.stderr) process.stderr.write(s.stderr);
// a hanging Tirion does not outlive the engine that was killed (on Linux it then gets another parent)
const parent = process.ppid;
if (s.hang) setInterval(() => process.platform !== 'win32' && process.ppid !== parent && process.exit(), 500);
else {
  const exit = s.exit ?? 0;
  if (s.raw !== undefined) writeFileSync(opt('--result-file'), s.raw);
  else if (!s.noResult) {
    writeFileSync(
      opt('--result-file'),
      JSON.stringify({
        outcome: { status: s.outcome ?? (exit === 0 ? 'completed' : 'failed') },
        exit_code: exit,
        exit_classification: s.class ?? (exit === 0 ? 'success' : 'failure'),
        session_id: 'sess_fake',
        final_text: s.text ?? 'done',
      }),
    );
  }
  process.exitCode = exit;
}
