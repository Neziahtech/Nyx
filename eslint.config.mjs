import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import prettier from "eslint-config-prettier/flat";

const eslintConfig = [
  ...nextCoreWebVitals,
  prettier,
  {
    ignores: [".next/**", "node_modules/**", "coverage/**", "out/**", "build/**", "playwright-report/**", "test-results/**"],
  },
  {
    rules: {
      "no-console": ["error", { allow: ["error"] }],
    },
  },
];

export default eslintConfig;
