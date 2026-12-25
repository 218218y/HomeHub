// @ts-check
// One set of rules for all JavaScript and TypeScript. The formatter owns the layout; a rule here
// is about behaviour. An exception is written at its line, with the reason.
import { fileURLToPath } from 'node:url';
import { includeIgnoreFile } from '@eslint/compat';
import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import hooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';
import { functionLength } from './scripts/lint/function-length.mjs';

const here = (/** @type {string} */ path) => fileURLToPath(new URL(path, import.meta.url));

// A project never holds a source that has its own hand-written declaration, or its module, beside it.
const declared = [
  'hub/frontend/home-shortcut-order.mjs',
  'shared/ui/bounded-json.js',
  'shared/ui/home-shortcuts.js',
  'shared/ui/pointer-reorder.js',
  'shared/ui/vite-presentation.mjs',
];

// The names that installed versions start. Each only starts the module beside it, so there are no types to consult.
const entries = [
  'hub/server.mjs',
  'apps/camera/server.mjs',
  'platform/cli.mjs',
  'platform/verify-package.mjs',
  'scripts/tailnet-setup.mjs',
];

export default defineConfig(
  includeIgnoreFile(here('.gitignore')),
  { ignores: ['.claude/', '**/.venv*/', '**/dist/', '**/target/', 'apps/*/build/web/'] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: { parserOptions: { project: './tsconfig.lint.json', tsconfigRootDir: here('.') } },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    plugins: { 'react-hooks': hooks },
    rules: {
      // TypeScript knows which names exist; the plain JavaScript is checked by its own tsconfig.
      'no-undef': 'off',
      // Names, paths and patches are refused by their control characters on purpose.
      'no-control-regex': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          ignoreRestSiblings: true,
          varsIgnorePattern: '^_',
          argsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
        },
      ],
      // A rejection that nobody handles ends a Node process.
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          allowForKnownSafeCalls: [
            { from: 'package', package: 'node:test', name: ['test', 'it', 'describe', 'suite'] },
          ],
        },
      ],
      // A promise as a condition is always true. Asynchronous event handlers are allowed: they
      // handle their own failures.
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: false }],
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
  {
    // A test tells one story from its beginning to its end, and is read that way.
    ignores: ['**/tests/**', '**/contract-tests/**', '**/*.test.*'],
    plugins: { homehub: { rules: { 'function-length': functionLength } } },
    rules: { 'homehub/function-length': 'error' },
  },
  {
    files: declared,
    languageOptions: { parserOptions: { project: null, projectService: { allowDefaultProject: declared } } },
  },
  { files: entries, ...tseslint.configs.disableTypeChecked },
  { files: ['**/*.cjs'], rules: { '@typescript-eslint/no-require-imports': 'off' } },
);
