import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { NightGuardConfigSchema } from '../src/config/schema.js';
import { MorningReportSchema } from '../src/contracts/schemas.js';

const rootDir = resolve(process.cwd());
const schemasDir = resolve(rootDir, 'schemas');
mkdirSync(schemasDir, { recursive: true });

const configSchema = zodToJsonSchema(NightGuardConfigSchema, {
  name: 'NightGuardConfig',
  $refStrategy: 'none',
});

const reportSchema = zodToJsonSchema(MorningReportSchema, {
  name: 'MorningReport',
  $refStrategy: 'none',
});

const configOut = resolve(schemasDir, 'nightguard.config.schema.json');
const reportOut = resolve(schemasDir, 'morning-report.schema.json');

writeFileSync(configOut, `${JSON.stringify(configSchema, null, 2)}\n`, 'utf8');
writeFileSync(reportOut, `${JSON.stringify(reportSchema, null, 2)}\n`, 'utf8');

console.log(`Generated ${configOut}`);
console.log(`Generated ${reportOut}`);
