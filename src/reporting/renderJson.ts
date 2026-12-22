import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { z } from 'zod';
import { MorningReportSchema, type MorningReport, type Result } from '../contracts/index.js';
import { fail, makeError, ok } from '../core/errors.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export function resolveMorningReportSchemaPath(customPath?: string): string {
  if (customPath) return resolve(customPath);
  // From src/reporting or dist/reporting -> ../../schemas/morning-report.schema.json
  return resolve(__dirname, '..', '..', 'schemas', 'morning-report.schema.json');
}

/** Draft 7, which ajv validates by default. Source of schemas/morning-report.schema.json. */
export function morningReportJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(MorningReportSchema, { target: 'draft-7' }) as Record<string, unknown>;
}

export function loadMorningReportJsonSchema(customPath?: string): Record<string, unknown> {
  const schemaPath = resolveMorningReportSchemaPath(customPath);
  if (existsSync(schemaPath)) {
    return JSON.parse(readFileSync(schemaPath, 'utf8')) as Record<string, unknown>;
  }
  return morningReportJsonSchema();
}

export function validateMorningReportJson(report: unknown, schemaPath?: string): Result<MorningReport> {
  const schema = loadMorningReportJsonSchema(schemaPath);
  const ajv = new Ajv.default({ allErrors: true, strict: false });
  addFormats.default(ajv);

  const validate = ajv.compile(schema);
  const valid = validate(report);
  if (!valid) {
    const errors = (validate.errors ?? []).map(
      (e) => `${e.instancePath || '<root>'}: ${e.message ?? 'schema mismatch'}`,
    );
    return fail(
      makeError(
        'REPORT_SCHEMA_INVALID',
        `MorningReport failed JSON Schema validation: ${errors.join('; ')}`,
        'reporting/renderJson',
        'validateMorningReportJson',
        { details: { errors } },
      ),
    );
  }

  return ok(report as MorningReport);
}

export function renderJson(report: MorningReport, schemaPath?: string): Result<string> {
  const validation = validateMorningReportJson(report, schemaPath);
  if (!validation.ok) return validation;
  return ok(`${JSON.stringify(validation.value, null, 2)}\n`);
}
