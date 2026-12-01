import tseslint from "typescript-eslint";

export default [{
  files: ["{src,server,scripts,deploy}/**/*.{ts,tsx,mts,cts}", "scripts/prepare-sites-build.mjs"],
  languageOptions: { parser: tseslint.parser, parserOptions: { projectService: true } },
  plugins: { "@typescript-eslint": tseslint.plugin },
  rules: {
    "@typescript-eslint/no-explicit-any": "error",
    "@typescript-eslint/no-unsafe-assignment": "error",
    "@typescript-eslint/no-unsafe-argument": "error",
    "@typescript-eslint/no-unsafe-call": "error",
    "@typescript-eslint/no-unsafe-member-access": "error",
    "@typescript-eslint/no-unsafe-return": "error",
    "@typescript-eslint/ban-ts-comment": ["error", {
      "ts-expect-error": true, "ts-ignore": true, "ts-nocheck": true, "ts-check": false,
    }],
  },
}];
