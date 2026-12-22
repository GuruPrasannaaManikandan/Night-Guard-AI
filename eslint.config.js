import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', 'coverage/**', 'runs/**', '.nightguard/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-console': 'error',
    },
  },
  {
    files: [
      'src/cli/**/*.ts',
      'src/cli.ts',
      'src/config/**/*.ts',
      'src/logging/**/*.ts',
      'src/repository/**/*.ts',
      'src/integrations/github/**/*.ts',
      'src/pr-monitoring/**/*.ts',
      'src/reporting/**/*.ts',
      'scripts/**/*.ts',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'CatchClause[body.body.length=0]',
          message: 'Empty catch blocks are forbidden. Call reportError(err) or rethrow.',
        },
      ],
    },
  },
  {
    files: ['tests/**/*.ts', 'spikes/**/*.ts', 'scripts/**/*.ts'],
    rules: { 'no-console': 'off' },
  },
);
