import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { NightGuardConfigSchema } from '../src/config/schema.js';
import { MorningReportSchema } from '../src/contracts/schemas.js';

const rootDir = resolve(process.cwd());
const schemasDir = resolve(rootDir, 'schemas');
mkdirSync(schemasDir, { recursive: true });

const configSchema = z.toJSONSchema(NightGuardConfigSchema, {
  unrepresentable: 'any',
});

const reportSchema = z.toJSONSchema(MorningReportSchema, {
  unrepresentable: 'any',
});

const configOut = resolve(schemasDir, 'nightguard.config.schema.json');
const reportOut = resolve(schemasDir, 'morning-report.schema.json');

writeFileSync(configOut, `${JSON.stringify(configSchema, null, 2)}\n`, 'utf8');
writeFileSync(reportOut, `${JSON.stringify(reportSchema, null, 2)}\n`, 'utf8');

console.log(`Generated ${configOut}`);
console.log(`Generated ${reportOut}`);
