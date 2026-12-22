// Child process for the SIGKILL atomicity test: hammers update + appendEvent + checkpoints until killed.
import { FileStateStore } from '../../src/persistence/FileStateStore.js';
import { RUN_ID, session, task } from '../fakes/fixtures.js';

const dir = process.argv[2]!;
const s = new FileStateStore({ runsDir: dir });
const loaded = await s.load(RUN_ID).catch(() => null);
if (!loaded?.ok) await s.createRun(session());
process.stdout.write('ready\n');
for (let i = 0; i < 1000; i++) {
  const t = task(`crash-${process.pid}-${i}`);
  await s.update(RUN_ID, (st) => {
    st.tasks[t.taskId] = t;
  });
  await s.appendEvent({ runId: RUN_ID, type: 'task.created', taskId: t.taskId, data: { i } });
  if (i % 50 === 0) await s.writeCheckpoint(RUN_ID, 'periodic');
}
