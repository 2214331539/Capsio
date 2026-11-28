// Lint for the frontend. For now it reports, it does not block: the counts are the baseline the
// refactor (docs/技术方案/重构计划.md) brings down, after which the layer rules become errors.
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import importX from 'eslint-plugin-import-x';
import { defineConfig } from 'eslint/config';

/** The layers above each one, which it must not reach into. */
const above = {
  domain: [
    'platform',
    'stores',
    'i18n',
    'components',
    'editor',
    'reader',
    'features',
    'workspaces',
    'shell',
    'app',
  ],
  platform: ['components', 'editor', 'reader', 'features', 'workspaces', 'shell', 'app'],
  components: ['features', 'workspaces', 'shell', 'app'],
  features: ['shell', 'app'],
  workspaces: ['shell', 'app'],
  shell: ['app'],
};

export default defineConfig(
  // Only a few rules are on so far; keep the disable comments written for the rest.
  { linterOptions: { reportUnusedDisableDirectives: 'off' } },
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: { parser: tseslint.parser },
    plugins: { 'react-hooks': reactHooks, 'import-x': importX },
    settings: {
      'import-x/resolver-next': [
        importX.createNodeResolver({ extensions: ['.ts', '.tsx', '.js', '.json'] }),
      ],
    },
    rules: {
      'react-hooks/rules-of-hooks': 'warn',
      'react-hooks/exhaustive-deps': 'warn',
      // Lower layers do not depend on the ones above them.
      'import-x/no-restricted-paths': [
        'warn',
        {
          zones: Object.entries(above).map(([layer, upper]) => ({
            target: `./src/${layer}`,
            from: upper.map((name) => `./src/${name}`),
            message: `${layer}/ is below ${upper.join(', ')}; move the shared piece down instead.`,
          })),
        },
      ],
      // Only platform/ talks to Tauri.
      'no-restricted-imports': [
        'warn',
        {
          patterns: [
            {
              group: ['@tauri-apps/*'],
              message: 'Reach Tauri through src/platform, the only layer that talks to it.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/platform/**/*.{ts,tsx}', 'src/**/*.test.{ts,tsx}', 'src/test/**'],
    rules: { 'no-restricted-imports': 'off' },
  },
);
