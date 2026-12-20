import eslint from "@eslint/js";
import importPlugin from "eslint-plugin-import";
import prettier from "eslint-plugin-prettier/recommended";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig([
  {
    ignores: [
      // build artifacts
      "**/coverage/**",
      "**/dist/**",
      "**/out/**",
      "**/.vite/**",
    ],
  },
  {
    languageOptions: {
      parserOptions: {
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // plain-Node test scripts (the share-audio decision logic), not renderer code
    files: ["test/**/*.mjs"],
    languageOptions: {
      globals: {
        Buffer: "readonly",
        clearInterval: "readonly",
        clearTimeout: "readonly",
        console: "readonly",
        fetch: "readonly",
        globalThis: "readonly",
        process: "readonly",
        setImmediate: "readonly",
        setInterval: "readonly",
        setTimeout: "readonly",
        URL: "readonly",
      },
    },
  },
  eslint.configs.recommended,
  tseslint.configs.recommended,
  importPlugin.flatConfigs.recommended,
  importPlugin.flatConfigs.electron,
  importPlugin.flatConfigs.typescript,
  prettier,
  {
    rules: {
      "import/no-unresolved": [
        "error",
        {
          // vite asset imports; ESM-only packages the require-based node
          // resolver cannot resolve (only imported from eslint.config.mjs)
          // node-pipewire is an optional, Wayland-only native dependency: it is
          // absent on the Windows CI runner (and on macOS), so the path cannot
          // resolve there even though the import is legitimate on Linux.
          ignore: [
            "^.*\\?asset$",
            "^.*\\?raw$",
            "^typescript-eslint$",
            "^eslint/config$",
            "^node-pipewire$",
          ],
        },
      ],
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          caughtErrors: "all",
          varsIgnorePattern: "^_",
          argsIgnorePattern: "^_",
        },
      ],
      "prettier/prettier": ["warn"],
    },
  },
]);
