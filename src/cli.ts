#!/usr/bin/env node
import { main } from './cli/index.js';

// Note: SIGINT is intentionally NOT intercepted synchronously here because
// `run` and `resume` install ShutdownController (F77) to cancel Tirion,
// mark active tasks interrupted, flush checkpoints, and release the lock cleanly.
const code = await main(process.argv);
process.exit(code);
