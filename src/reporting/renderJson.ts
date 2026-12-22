import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import AjvModule from 'ajv/dist/2020.js';
import type { ErrorObject, Options as AjvOptions, ValidateFunction } from 'ajv';
import addFormatsModule from 'ajv-formats';
import { z } from 'zod';
import { MorningReportSchema } from '../contracts/index.js';
import type { MorningReport, Result } from '../contracts/index.js';
import { fail, makeError, ok } from '../core/errors.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

interface AjvInstance {
  compile(schema: Record<string, unknown>): ValidateFunction;
}
type AjvConstructor = new (opts?: AjvOptions) => AjvInstance;
type AddFormatsFn = (ajv: AjvInstance) => AjvInstance;

function createAjv(): AjvInstance {
  const Ctor =
    'default' in AjvModule
      ? (AjvModule as unknown as { default: AjvConstructor }).default
      : (AjvModule as unknown as AjvConstructor);
  const addFormats =
    'default' in addFormatsModule
      ? (addFormatsModule as unknown as { default: AddFormatsFn }).default
      : (addFormatsModule as unknown as AddFormatsFn);
  const ajv = new Ctor({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv;
}

export function resolveMorningReportSchemaPath(customPath?: string): string {
  if (customPath) return resolve(customPath);
  return resolve(__dirname, '..', '..', 'schemas', 'morning-report.schema.json');
}

export function loadMorningReportJsonSchema(customPath?: string): Record<string, unknown> {
  const schemaPath = resolveMorningReportSchemaPath(customPath);
  if (existsSync(schemaPath)) {
    return JSON.parse(readFileSync(schemaPath, 'utf8')) as Record<string, unknown>;
  }
  return z.toJSONSchema(MorningReportSchema, { unrepresentable: 'any' }) as Record<string, unknown>;
}

export function validateMorningReportJson(report: unknown, schemaPath?: string): Result<MorningReport> {
  const schema = loadMorningReportJsonSchema(schemaPath);
  const ajv = createAjv();
  const validate = ajv.compile(schema);
  const valid = validate(report);
  if (!valid) {
    const errors = (validate.errors ?? []).map(
      (e: ErrorObject) => `${e.instancePath || '<root>'}: ${e.message ?? 'schema mismatch'}`,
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
