#!/usr/bin/env node
import { main, EXIT_SIGINT } from './cli/index.js';

process.on('SIGINT', () => {
  process.exit(EXIT_SIGINT);
});

const code = await main(process.argv);
process.exit(code);
