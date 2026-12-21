import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv';
import addFormats from 'ajv-formats';
import { zodToJsonSchema } from 'zod-to-json-schema';
import {
  err,
  makeError,
  MorningReportSchema,
  ok,
  type MorningReport,
  type Result,
} from '../contracts/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export function resolveMorningReportSchemaPath(customPath?: string): string {
  if (customPath) return resolve(customPath);
  // From src/reporting or dist/reporting -> ../../schemas/morning-report.schema.json
  return resolve(__dirname, '..', '..', 'schemas', 'morning-report.schema.json');
}

export function loadMorningReportJsonSchema(customPath?: string): Record<string, unknown> {
  const schemaPath = resolveMorningReportSchemaPath(customPath);
  if (existsSync(schemaPath)) {
    return JSON.parse(readFileSync(schemaPath, 'utf8')) as Record<string, unknown>;
  }
  return zodToJsonSchema(MorningReportSchema, {
    name: 'MorningReport',
    $refStrategy: 'none',
  }) as Record<string, unknown>;
}

export function validateMorningReportJson(
  report: unknown,
  schemaPath?: string,
): Result<MorningReport> {
  const schema = loadMorningReportJsonSchema(schemaPath);
  const ajv = new Ajv2020.default({ allErrors: true, strict: false });
  addFormats.default(ajv);

  const validate = ajv.compile(schema);
  const valid = validate(report);
  if (!valid) {
    const errors = (validate.errors ?? []).map(
      (e) => `${e.instancePath || '<root>'}: ${e.message ?? 'schema mismatch'}`,
    );
    return err(
      makeError({
        code: 'REPORT_SCHEMA_INVALID',
        category: 'internal',
        message: `MorningReport failed JSON Schema validation: ${errors.join('; ')}`,
        component: 'reporting/renderJson',
        operation: 'validateMorningReportJson',
        retryable: false,
        details: { errors },
      }),
    );
  }

  return ok(report as MorningReport);
}

export function renderJson(report: MorningReport, schemaPath?: string): Result<string> {
  const validation = validateMorningReportJson(report, schemaPath);
  if (!validation.ok) return validation;
  return ok(`${JSON.stringify(validation.value, null, 2)}\n`);
}
