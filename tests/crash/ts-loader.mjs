// TEST-ONLY Node loader: lets the crash worker import src/**/*.ts through their `.js` specifiers
// (Node runs the .ts itself with --experimental-transform-types). No extra dependency.
import { existsSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
export async function resolve(specifier, context, next) {
  if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL) {
    const ts = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL);
    if (existsSync(fileURLToPath(ts))) return next(ts.href, context);
  }
  return next(specifier, context);
}
