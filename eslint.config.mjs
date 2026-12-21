import tsParser from '@typescript-eslint/parser';
import reactHooks from 'eslint-plugin-react-hooks';

// Guard only: conditional hooks crashed the iOS app twice over (React #310
// on PC-server Connect in v1.1.0, hooks after a dynamic early return).
// Type checking stays with `npm run lint` (tsc); this config intentionally
// enables nothing but rules-of-hooks so it can gate CI without noise.
export default [
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsParser,
      parserOptions: { ecmaFeatures: { jsx: true }, sourceType: 'module' },
    },
    plugins: { 'react-hooks': reactHooks },
    rules: { 'react-hooks/rules-of-hooks': 'error' },
  },
];
