/** The JSON schemas in schemas/ are generated; this fails when `pnpm schemas:generate` was forgotten. */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { nightGuardConfigJsonSchema } from '../src/config/schema.js';
import { morningReportJsonSchema } from '../src/reporting/renderJson.js';

const stored = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../schemas/${name}`, import.meta.url), 'utf8'));

it('schemas/*.json match the zod schemas', () => {
  expect(stored('nightguard.config.schema.json')).toEqual(nightGuardConfigJsonSchema());
  expect(stored('morning-report.schema.json')).toEqual(morningReportJsonSchema());
});
