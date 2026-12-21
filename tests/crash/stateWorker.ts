// Child process for the SIGKILL atomicity test: hammers StateStore.update + appendEvent until killed.
import { FileStateStore } from '../../src/persistence/FileStateStore.js';
import { RUN, session, task } from '../helpers/fixtures.js';

const dir = process.argv[2]!;
const s = new FileStateStore({ runsDir: dir });
const loaded = await s.load(RUN);
if (!loaded.ok) await s.createRun(session());
process.stdout.write('ready\n');
for (let i = 0; i < 1000; i++) {
  const t = task('running');
  await s.update(RUN, (st) => { st.tasks[t.taskId] = t; });
  await s.appendEvent({ runId: RUN, type: 'tick', data: { i } });
  if (i % 50 === 0) await s.writeCheckpoint(RUN, 'periodic');
}
