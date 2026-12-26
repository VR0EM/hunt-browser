import js from "@eslint/js";
import globals from "globals";

export default [
  js.configs.recommended,
  { languageOptions: { globals: globals.node } },
  {
    files: ["ext/**"],
    languageOptions: { sourceType: "script", globals: { ...globals.browser, chrome: "readonly", HB: "readonly" } },
  },
  { files: ["site/**"], languageOptions: { globals: globals.browser } },
  { rules: { "no-unused-expressions": "off", "no-use-before-define": ["error", { functions: false, variables: false }] } },
];
