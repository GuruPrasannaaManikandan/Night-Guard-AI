#!/usr/bin/env node
/** Signals belong to the commands: `run` and `resume` shut down in order (F77), the others just end. */
import { main } from './cli/index.js';

process.exitCode = await main(process.argv);
// Open sockets of the HTTP clients must not keep a finished command alive. Let the output drain first.
await Promise.all([process.stdout, process.stderr].map((s) => new Promise((done) => s.write('', done))));
process.exit();
