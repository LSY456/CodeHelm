// ESLint（flat config）。职责分工写死在这里，避免以后再纠结：
//
//   tsc        → 类型正确性（strict 已开，两份 tsconfig 分别管扩展宿主与 webview/脚本）
//   ESLint     → tsc 看不见的语义陷阱（误用赋值、可疑的相等比较、无意义的转义……）
//   Prettier   → 排版。所以 `eslint-config-prettier` 必须在最后，把格式类规则整体关掉，
//                否则两套工具会为了「逗号该不该换行」互相改名，改到最后没人知道听谁的。
//
// 关于 `no-undef`：TypeScript 项目里它是重复检查（未定义标识符 tsc 必报），
// typescript-eslint 的 recommended 已经在 TS 文件上关掉了它。纯 JS 文件由
// `tsconfig.web.json` 的 checkJs 覆盖，故这里只给它们补上 globals，不额外开规则。
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

export default [
  {
    ignores: [
      'node_modules/**',
      'out/**',
      'dist/**',
      'coverage/**',
      '.codehelm/**',
      '.vscode-test/**',
      '.npm-cache/**',
      // 本地工具脚本，未入库（.gitignore 里），不属于项目源码
      '.workbuddy/**',
      // 由 scripts/uiPreview.mjs 生成的预览页，不是源码
      'scripts/ui-preview*.html',
      'scripts/fence-preview.html',
    ],
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  {
    files: ['**/*.{ts,js,mjs,cjs}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
    },
    rules: {
      // `== null` 是判空（同时排除 null 与 undefined）的惯用写法，不该被迫改成 ===
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      // 扩展/daemon 的诊断输出走 console 是有意的：VS Code 输出面板与 .codehelm/ 日志的入口
      'no-console': 'off',
      // 默认 true 会把 `const crypto = require('crypto')` 判成「重复声明内建全局」。
      // 遮蔽内建全局是 CommonJS 的常规写法，只该管住用户自己声明的重复。
      'no-redeclare': ['error', { builtinGlobals: false }],
    },
  },

  {
    // webview 前端：运行在 VS Code 的 iframe 里，有 DOM，没有 Node API
    files: ['media/**/*.js', 'src/webview/**/*.js'],
    languageOptions: { globals: { ...globals.browser } },
  },

  {
    // 构建与冒烟脚本：CommonJS，跑在 Node 上。刻意排除 src/**，那里一律 ESM。
    files: ['scripts/**/*.js', 'esbuild.js'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: {
      // 这些文件就是 CommonJS，require 是它们的正确写法；
      // 该规则要防的是在 ESM 里图省事用 require，不是这里。
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: { globals: { ...globals.node } },
  },

  {
    // 测试跑在 vitest 下（jsdom 环境 + Node），两个世界的全局变量都可能被用到
    files: ['**/*.test.ts', '**/*.test.js'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      // 测试要构造畸形输入（半个响应体、缺字段的配置、任意形状的桩），
      // 用 any 绕过类型是手段而不是缺陷。生产代码里任何一处 any 仍然会报。
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },

  prettier,
];
