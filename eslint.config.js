// Lint for the frontend. Layer boundaries, cross-feature barrels, Tauri/storage boundaries,
// and React hooks dependencies are enforced as errors.
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import importX from 'eslint-plugin-import-x';
import { defineConfig } from 'eslint/config';

/**
 * The layers, lowest first. domain/ and i18n/ are the base, then platform/ (the only one that
 * talks to Tauri), state, generic components and editors, the reader, the features, the shell
 * around them, and app/ that wires it all up.
 */
const order = [
  ['domain', 'i18n'],
  ['platform'],
  ['stores'],
  ['components', 'editor'],
  ['reader'],
  ['features'],
  ['shell'],
  ['app'],
];
/** For each layer, the ones above it, which it must not reach into. */
const above = Object.fromEntries(
  order.flatMap((layer, at) => layer.map((name) => [name, order.slice(at + 1).flat()])),
);
const featureDirs = readdirSync(fileURLToPath(new URL('./src/features', import.meta.url)), {
  withFileTypes: true,
})
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

export default defineConfig(
  // Only a few rules are on so far; keep the disable comments written for the rest.
  { linterOptions: { reportUnusedDisableDirectives: 'off' } },
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: { parser: tseslint.parser },
    plugins: { 'react-hooks': reactHooks, 'import-x': importX },
    settings: {
      'import-x/resolver-next': [
        importX.createNodeResolver({ extensions: ['.ts', '.tsx', '.js', '.json', '.css'] }),
      ],
    },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      // Lower layers do not depend on the ones above them, and features only reach each other
      // through their public index.ts barrel.
      'import-x/no-restricted-paths': [
        'error',
        {
          zones: [
            ...Object.entries(above)
              .filter(([, upper]) => upper.length)
              .map(([layer, upper]) => ({
                target: `./src/${layer}`,
                from: upper.map((name) => `./src/${name}`),
                message: `${layer}/ is below ${upper.join(', ')}; move the shared piece down instead.`,
              })),
            ...featureDirs.map((feature) => ({
              target: `./src/features/${feature}`,
              from: featureDirs
                .filter((other) => other !== feature)
                .map((other) => `./src/features/${other}`),
              except: ['./index.ts', './index.tsx'],
              message:
                'Import another feature only through its public index.ts barrel, not its internal files or styles.',
            })),
          ],
        },
      ],
      // Only platform/ talks to Tauri.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@tauri-apps/*'],
              message: 'Reach Tauri through src/platform, the only layer that talks to it.',
            },
          ],
        },
      ],
      // Browser storage lives behind src/platform/storage.ts (i18n/ sits below platform/).
      'no-restricted-globals': [
        'error',
        {
          name: 'localStorage',
          message:
            'Use helpers from src/platform/storage.ts instead of accessing localStorage directly.',
        },
      ],
      'no-restricted-properties': [
        'error',
        {
          object: 'window',
          property: 'localStorage',
          message:
            'Use helpers from src/platform/storage.ts instead of accessing localStorage directly.',
        },
        {
          object: 'globalThis',
          property: 'localStorage',
          message:
            'Use helpers from src/platform/storage.ts instead of accessing localStorage directly.',
        },
      ],
    },
  },
  {
    files: ['src/platform/**/*.{ts,tsx}', 'src/**/*.test.{ts,tsx}', 'src/test/**'],
    rules: {
      'no-restricted-imports': 'off',
      'no-restricted-globals': 'off',
      'no-restricted-properties': 'off',
    },
  },
  {
    files: ['src/i18n/preferences.ts'],
    rules: {
      'no-restricted-globals': 'off',
      'no-restricted-properties': 'off',
    },
  },
  // Tests put layers together, as the app does.
  {
    files: ['src/**/*.test.{ts,tsx}', 'src/test/**'],
    rules: { 'import-x/no-restricted-paths': 'off' },
  },
  // Cloud server Node ESM hygiene (core bug-catching rules).
  {
    files: ['server/src/**/*.mjs', 'server/tests/*.mjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: {
        AbortController: 'readonly',
        AbortSignal: 'readonly',
        Buffer: 'readonly',
        Headers: 'readonly',
        Request: 'readonly',
        Response: 'readonly',
        TextDecoder: 'readonly',
        TextEncoder: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
        clearInterval: 'readonly',
        clearTimeout: 'readonly',
        console: 'readonly',
        crypto: 'readonly',
        fetch: 'readonly',
        process: 'readonly',
        setInterval: 'readonly',
        setTimeout: 'readonly',
      },
    },
    rules: {
      'no-constant-condition': 'error',
      'no-dupe-keys': 'error',
      'no-duplicate-case': 'error',
      'no-undef': 'error',
      'no-unreachable': 'error',
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-var': 'error',
      'prefer-const': 'error',
    },
  },
);
