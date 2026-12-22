import type { DataStatus, MorningReport } from '../contracts/index.js';
import { dependencyOverview } from './dependencyOverview.js';

export function escapeHtml(value: unknown): string {
  const str = String(value ?? '');
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function chipClass(status: string): string {
  switch (status) {
    case 'succeeded':
    case 'accepted':
    case 'passed':
    case 'completed':
    case 'available':
    case 'yes':
    case 'recovered':
      return 'chip chip-ok';
    case 'failed':
    case 'rejected':
    case 'ERROR':
    case 'no':
    case 'stale':
      return 'chip chip-fail';
    case 'pending':
    case 'running':
    case 'verifying':
    case 'queued':
    case 'assigned':
    case 'retry_pending':
    case 'interrupted':
    case 'awaiting_human_review':
    case 'inconclusive':
    case 'partially_recovered':
      return 'chip chip-warn';
    default:
      return 'chip chip-muted';
  }
}

function chip(label: string): string {
  return `<span class="${chipClass(label)}">${escapeHtml(label)}</span>`;
}

function unavailableBanner(status: DataStatus | undefined, label: string): string {
  const s = status ?? 'unavailable';
  const reason =
    s === 'not_attempted'
      ? 'Not attempted (deferred or disabled)'
      : s === 'not_configured'
        ? 'Not configured'
        : 'Unavailable — data not recorded or could not be retrieved';
  return `<p class="unavailable"><strong>${escapeHtml(label)}:</strong> Unavailable — ${escapeHtml(reason)} (${chip(s)})</p>`;
}

/** P1 workflows: only when they ran. */
function sideWorkflows(report: MorningReport): string {
  const list = (items: string[], none: string) =>
    items.length ? `<ul>${items.map((x) => `<li>${x}</li>`).join('')}</ul>` : `<p class="muted">${none}</p>`;
  const section = (title: string, body: string) => `<section><h2>${title}</h2>${body}</section>`;
  const out: string[] = [];
  if (report.prSummaries)
    out.push(
      section(
        'Monitored Pull Requests',
        list(
          report.prSummaries.map(
            (p) =>
              `#${escapeHtml(p.pr.number)} ${escapeHtml(p.pr.title)} ${chip(p.outcome)} ${escapeHtml([...p.unresolved, p.diagnosis?.observedError ?? ''].filter(Boolean).join('; '))}`,
          ),
          'No pull requests.',
        ),
      ),
    );
  if (report.dependencies) {
    const d = dependencyOverview(report.dependencies);
    const items = [
      ...d.risks.map(
        (r) =>
          `<strong>${escapeHtml(r.severity)}</strong> ${escapeHtml(r.package)}: ${escapeHtml(r.title ?? r.advisoryId)}`,
      ),
      ...d.outdated.map(
        (o) => `${escapeHtml(o.name)}: ${escapeHtml(o.from ?? 'not installed')} → ${escapeHtml(o.to)}`,
      ),
    ];
    out.push(
      section(`Dependencies (${d.detected})`, list(items, 'Nothing outdated or vulnerable was found.')),
    );
  }
  if (report.flakyTests)
    out.push(
      section(
        'Flaky Tests',
        list(
          report.flakyTests.map(
            (t) =>
              `<code>${escapeHtml(t.testId)}</code> ${chip(t.verdict)} ${t.passes} passed, ${t.failures} failed of ${t.total}`,
          ),
          'No failing test was found.',
        ),
      ),
    );
  return out.join('\n');
}

export function renderHtml(report: MorningReport): string {
  const prTasks = report.tasks.filter((t) => t.pullRequest);
  const verifiedTasks = report.tasks.filter((t) => t.verification);
  const pendingTasks = report.tasks.filter((t) => t.outcome === 'pending' || t.outcome === 'interrupted');
  const gate = report.qualityGate.mainBranch;

  const taskRows =
    report.tasks.length === 0
      ? `<tr><td colspan="8" class="muted">No repair tasks recorded.</td></tr>`
      : report.tasks
          .map(
            (t) => `<tr>
  <td><code>${escapeHtml(t.taskId)}</code></td>
  <td><code>${escapeHtml(t.issueId)}</code></td>
  <td>${escapeHtml(t.title)}</td>
  <td>${chip(t.state)}</td>
  <td>${escapeHtml(t.attempts)}</td>
  <td>${chip(t.outcome)}</td>
  <td>${escapeHtml(t.changedFiles.join(', ') || '-')}</td>
  <td>${escapeHtml(t.reason ?? '-')}</td>
</tr>`,
          )
          .join('\n');

  const prRows =
    prTasks.length === 0
      ? `<p class="muted">No pull requests created during this run.</p>`
      : `<table>
  <thead><tr><th>PR</th><th>Task ID</th><th>Branch</th><th>Base</th><th>Draft</th><th>Reused</th><th>URL</th></tr></thead>
  <tbody>
    ${prTasks
      .map((t) => {
        const pr = t.pullRequest!;
        const safeUrl = /^https?:\/\//i.test(pr.url) ? escapeHtml(pr.url) : '#';
        return `<tr>
      <td>#${escapeHtml(pr.number)}</td>
      <td><code>${escapeHtml(t.taskId)}</code></td>
      <td><code>${escapeHtml(pr.head)}</code></td>
      <td><code>${escapeHtml(pr.base)}</code></td>
      <td>${pr.draft ? 'yes' : 'no'}</td>
      <td>${pr.reused ? 'yes' : 'no'}</td>
      <td><a href="${safeUrl}">${escapeHtml(pr.url)}</a></td>
    </tr>`;
      })
      .join('\n')}
  </tbody>
</table>`;

  const verificationHtml =
    report.sections['verification'] !== 'available' && verifiedTasks.length === 0
      ? unavailableBanner(report.sections['verification'], 'Verification')
      : `<table>
  <thead><tr><th>Task ID</th><th>Build</th><th>Tests</th><th>Regression</th><th>Analysis</th><th>Quality Gate</th><th>Issue Resolved</th></tr></thead>
  <tbody>
    ${verifiedTasks
      .map((t) => {
        const v = t.verification!;
        return `<tr>
      <td><code>${escapeHtml(t.taskId)}</code></td>
      <td>${chip(v.build)}</td>
      <td>${chip(v.tests)}</td>
      <td>${chip(v.regression)}</td>
      <td>${chip(v.analysis)}</td>
      <td>${chip(v.qualityGate)}</td>
      <td>${chip(v.issueResolved)}</td>
    </tr>`;
      })
      .join('\n')}
  </tbody>
</table>`;

  const qualityGateHtml =
    gate.status === 'unavailable'
      ? unavailableBanner('unavailable', 'Main branch quality gate')
      : `<p>Status: ${chip(gate.status)}${gate.sonarStatus ? ` (Sonar: ${chip(gate.sonarStatus)})` : ''} · Retrieved: ${escapeHtml(gate.retrievedAt)}</p>
${
  gate.conditions.length > 0
    ? `<table>
  <thead><tr><th>Metric</th><th>Status</th><th>Actual</th><th>Threshold</th></tr></thead>
  <tbody>
    ${gate.conditions
      .map(
        (c) => `<tr>
      <td>${escapeHtml(c.metric)}</td>
      <td>${chip(c.status)}</td>
      <td>${escapeHtml(c.actual ?? '-')}</td>
      <td>${escapeHtml(c.threshold ?? '-')}</td>
    </tr>`,
      )
      .join('\n')}
  </tbody>
</table>`
    : ''
}`;

  const agentsHtml =
    report.sections['agents'] !== 'available'
      ? unavailableBanner(report.sections['agents'], 'Agents')
      : `<table>
  <thead><tr><th>Agent</th><th>Tasks Handled</th><th>Failures</th><th>Last Status</th></tr></thead>
  <tbody>
    ${report.agents
      .map(
        (a) => `<tr>
      <td><code>${escapeHtml(a.agentId)}</code></td>
      <td>${escapeHtml(a.tasksHandled)}</td>
      <td>${escapeHtml(a.failures)}</td>
      <td>${chip(a.lastStatus)}</td>
    </tr>`,
      )
      .join('\n')}
  </tbody>
</table>`;

  const recoveriesHtml =
    report.recoveries.length === 0
      ? `<p class="muted">No crash recoveries occurred during this run.</p>`
      : `<table>
  <thead><tr><th>Recovered At</th><th>Checkpoint</th><th>Outcome</th><th>Completed</th><th>To Resume</th><th>Needs Human</th></tr></thead>
  <tbody>
    ${report.recoveries
      .map(
        (r) => `<tr>
      <td>${escapeHtml(r.recoveredAt)}</td>
      <td>#${escapeHtml(r.fromCheckpointSeq)}</td>
      <td>${chip(r.outcome)}</td>
      <td>${escapeHtml(r.completed.length)}</td>
      <td>${escapeHtml(r.toResume.length)}</td>
      <td>${escapeHtml(r.needsHuman.length)}</td>
    </tr>`,
      )
      .join('\n')}
  </tbody>
</table>`;

  const humanActionsHtml =
    report.humanActions.length === 0
      ? `<p class="muted">No human actions required.</p>`
      : `<ul>${report.humanActions
          .map(
            (ha) =>
              `<li>${ha.taskId ? `<code>${escapeHtml(ha.taskId)}</code> ` : ''}<strong>${escapeHtml(ha.action)}</strong> — ${escapeHtml(ha.reason)}</li>`,
          )
          .join('\n')}</ul>`;

  const outcomesRows =
    report.outcomes.length === 0
      ? `<tr><td colspan="4" class="muted">No outcomes recorded.</td></tr>`
      : report.outcomes
          .map(
            (o) => `<tr>
  <td><code>${escapeHtml(o.ref)}</code></td>
  <td>${escapeHtml(o.kind)}</td>
  <td>${chip(o.outcome)}</td>
  <td>${escapeHtml(o.reason)}</td>
</tr>`,
          )
          .join('\n');

  const pendingHtml =
    pendingTasks.length === 0
      ? `<p class="muted">No pending or interrupted tasks remaining.</p>`
      : `<ul>${pendingTasks
          .map(
            (t) => `<li><code>${escapeHtml(t.taskId)}</code> ${chip(t.state)} — ${escapeHtml(t.title)}</li>`,
          )
          .join('\n')}</ul>`;

  const dataAvailabilityRows = Object.entries(report.sections)
    .map(
      ([section, status]) => `<tr><td><code>${escapeHtml(section)}</code></td><td>${chip(status)}</td></tr>`,
    )
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>NightGuard AI Morning Report — ${escapeHtml(report.runId)}</title>
  <style>
    :root {
      --bg: #0f172a;
      --surface: #1e293b;
      --border: #334155;
      --text: #e2e8f0;
      --muted: #94a3b8;
      --ok-bg: #14532d;
      --ok-fg: #86efac;
      --fail-bg: #7f1d1d;
      --fail-fg: #fca5a5;
      --warn-bg: #78350f;
      --warn-fg: #fde68a;
      --muted-bg: #334155;
      --muted-fg: #cbd5e1;
      --accent: #38bdf8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 2rem;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .container { max-width: 1200px; margin: 0 auto; }
    header {
      border-bottom: 1px solid var(--border);
      padding-bottom: 1rem;
      margin-bottom: 1.5rem;
    }
    h1 { margin: 0 0 0.25rem; font-size: 1.75rem; }
    h2 { margin-top: 2rem; border-bottom: 1px solid var(--border); padding-bottom: 0.35rem; font-size: 1.25rem; }
    .meta { color: var(--muted); font-size: 0.9rem; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 0.75rem;
      margin: 1rem 0;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.85rem 1rem;
    }
    .card-label { font-size: 0.8rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .card-value { font-size: 1.5rem; font-weight: 700; margin-top: 0.2rem; }
    table {
      width: 100%;
      border-collapse: collapse;
      margin: 0.75rem 0 1.25rem;
      background: var(--surface);
      border: 1px solid var(--border);
      font-size: 0.9rem;
    }
    th, td {
      text-align: left;
      padding: 0.6rem 0.75rem;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    th { background: #162032; color: var(--muted); font-weight: 600; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.85em;
      background: #0b1220;
      padding: 0.1rem 0.35rem;
      border-radius: 4px;
    }
    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .chip {
      display: inline-block;
      padding: 0.15rem 0.5rem;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 600;
      white-space: nowrap;
    }
    .chip-ok { background: var(--ok-bg); color: var(--ok-fg); }
    .chip-fail { background: var(--fail-bg); color: var(--fail-fg); }
    .chip-warn { background: var(--warn-bg); color: var(--warn-fg); }
    .chip-muted { background: var(--muted-bg); color: var(--muted-fg); }
    .muted { color: var(--muted); }
    .unavailable {
      background: #1c2434;
      border-left: 3px solid var(--muted);
      padding: 0.65rem 0.9rem;
      border-radius: 4px;
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>${escapeHtml(report.product.name)} — Morning Report</h1>
      <div class="meta">
        Run <code>${escapeHtml(report.runId)}</code> ·
        Session ${chip(report.session.state)} ·
        Generated ${escapeHtml(report.generatedAt)} ·
        v${escapeHtml(report.product.version)}
      </div>
    </header>

    ${
      report.narrative
        ? `<section><h2>Narrative</h2><p>${escapeHtml(report.narrative.text)}</p><p class="meta">Generated by ${escapeHtml(report.narrative.generatedBy)} (${escapeHtml(report.narrative.model)})</p></section>`
        : ''
    }

    <section>
      <h2>Summary</h2>
      <div class="grid">
        <div class="card"><div class="card-label">Issues Discovered</div><div class="card-value">${escapeHtml(report.summary.issuesDiscovered)}</div></div>
        <div class="card"><div class="card-label">Total Tasks</div><div class="card-value">${escapeHtml(report.taskSummary.total)}</div></div>
        <div class="card"><div class="card-label">Accepted</div><div class="card-value">${escapeHtml(report.summary.accepted)}</div></div>
        <div class="card"><div class="card-label">Rejected</div><div class="card-value">${escapeHtml(report.summary.rejected)}</div></div>
        <div class="card"><div class="card-label">Failed</div><div class="card-value">${escapeHtml(report.summary.failed)}</div></div>
        <div class="card"><div class="card-label">Pending</div><div class="card-value">${escapeHtml(report.summary.pending)}</div></div>
        <div class="card"><div class="card-label">Awaiting Human</div><div class="card-value">${escapeHtml(report.summary.awaitingHuman)}</div></div>
        <div class="card"><div class="card-label">Pull Requests</div><div class="card-value">${escapeHtml(report.summary.pullRequests)}</div></div>
      </div>
    </section>

    <section>
      <h2>Repository</h2>
      <ul>
        ${report.repository.fullName ? `<li><strong>Full name:</strong> ${escapeHtml(report.repository.fullName)}</li>` : ''}
        <li><strong>Root path:</strong> <code>${escapeHtml(report.repository.rootPath)}</code></li>
        <li><strong>Default branch:</strong> <code>${escapeHtml(report.repository.defaultBranch)}</code></li>
        <li><strong>Base SHA:</strong> <code>${escapeHtml(report.repository.baseSha)}</code></li>
      </ul>
    </section>

    <section>
      <h2>Issues &amp; Quality Gate</h2>
      ${
        report.sections['issues'] !== 'available'
          ? unavailableBanner(report.sections['issues'], 'Issues')
          : `<p>Discovered <strong>${escapeHtml(report.summary.issuesDiscovered)}</strong> issue(s); prioritised <strong>${escapeHtml(report.summary.issuesPrioritised)}</strong>.</p>`
      }
      <h3>Main Branch Quality Gate</h3>
      ${qualityGateHtml}
    </section>

    <section>
      <h2>Repairs</h2>
      <table>
        <thead><tr><th>Task ID</th><th>Issue</th><th>Title</th><th>State</th><th>Attempts</th><th>Outcome</th><th>Changed Files</th><th>Reason</th></tr></thead>
        <tbody>
          ${taskRows}
        </tbody>
      </table>
    </section>

    <section>
      <h2>Pull Requests</h2>
      ${prRows}
      ${
        report.sections['pr_repairs'] === 'not_attempted'
          ? unavailableBanner('not_attempted', 'Automated PR Repair (F20-F22)')
          : ''
      }
    </section>

    ${sideWorkflows(report)}

    <section>
      <h2>Verification</h2>
      ${verificationHtml}
    </section>

    <section>
      <h2>Agents</h2>
      ${agentsHtml}
    </section>

    <section>
      <h2>Recoveries</h2>
      ${recoveriesHtml}
    </section>

    <section>
      <h2>Failures &amp; Human Actions</h2>
      ${humanActionsHtml}
      <h3>Complete Outcomes Log</h3>
      <table>
        <thead><tr><th>Reference</th><th>Kind</th><th>Outcome</th><th>Reason</th></tr></thead>
        <tbody>
          ${outcomesRows}
        </tbody>
      </table>
    </section>

    <section>
      <h2>Pending</h2>
      ${pendingHtml}
    </section>

    <section>
      <h2>Data Availability</h2>
      <table>
        <thead><tr><th>Section</th><th>Status</th></tr></thead>
        <tbody>
          ${dataAvailabilityRows}
        </tbody>
      </table>
    </section>
  </div>
</body>
</html>
`;
}
