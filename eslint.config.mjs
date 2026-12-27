import coreWebVitals from "eslint-config-next/core-web-vitals";
import typescript from "eslint-config-next/typescript";

const NATIVE_DIALOG_MESSAGE = "Use confirmAction(): native dialogs are blocked inside the hub's frames.";

const eslintConfig = [
  { ignores: [".next-e2e/**", ".next-prod/**", ".next-hub/**", ".next-hub-e2e/**", ".next-hub-conversations-e2e/**", ".next-hub-real/**", "playwright-report/**", "test-results/**", "blob-report/**", "dev-notes/**", "dev-tasks/**"] },
  ...coreWebVitals,
  ...typescript,
  {
    rules: {
      "react-hooks/immutability": "off",
      "react-hooks/refs": "off",
      "react-hooks/set-state-in-effect": "off",
    },
  },
  {
    files: ["**/*.{ts,tsx,js,jsx,mjs,cjs}"],
    rules: {
      "no-restricted-properties": ["error",
        ...["confirm", "alert", "prompt"].map((property) => ({ object: "window", property, message: NATIVE_DIALOG_MESSAGE })),
      ],
      "no-restricted-globals": ["error",
        ...["confirm", "alert", "prompt"].map((name) => ({ name, message: NATIVE_DIALOG_MESSAGE })),
      ],
    },
  },
  {
    files: ["lib/confirm-action.ts", "components/hub/**"],
    rules: { "no-restricted-properties": "off", "no-restricted-globals": "off" },
  },
];

export default eslintConfig;
