/** Writes schemas/*.json from the zod schemas (`pnpm schemas:generate`); tests/schemas.test.ts compares them. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { nightGuardConfigJsonSchema } from '../src/config/schema.js';
import { morningReportJsonSchema } from '../src/reporting/renderJson.js';

const dir = resolve(import.meta.dirname, '..', 'schemas');
mkdirSync(dir, { recursive: true });
for (const [name, schema] of [
  ['nightguard.config.schema.json', nightGuardConfigJsonSchema()],
  ['morning-report.schema.json', morningReportJsonSchema()],
] as const) {
  writeFileSync(resolve(dir, name), `${JSON.stringify(schema, null, 2)}\n`);
}
