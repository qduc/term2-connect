import js from '@eslint/js';
import globals from 'globals';

export default [
  js.configs.recommended,
  { files: ['public/**/*.js'], languageOptions: { globals: globals.browser } },
  { files: ['src/**/*.js'], languageOptions: { globals: globals.node } },
];
