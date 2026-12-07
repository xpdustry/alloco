import { describe } from "vitest";

import { panelFunctionStyle } from "./panelFunctionStyle.ts";
import { ruleHarness } from "./ruleHarness.ts";

const tsxRule = ruleHarness(panelFunctionStyle, { filename: "fixture.tsx" });
const tsRule = ruleHarness(panelFunctionStyle, { filename: "fixture.ts" });

describe("alloco/panel-function-style", () => {
  tsxRule.valid(
    "allows function declarations for React components",
    `export function Card({ title }) { return <div>{title}</div>; }`,
  );

  tsxRule.valid(
    "allows const arrow functions for hooks",
    `export const useCounter = () => useState(0);`,
  );

  tsxRule.valid(
    "allows const arrow functions for helpers",
    `const formatLabel = (value) => String(value);`,
  );

  tsxRule.valid(
    "ignores non-function PascalCase or ALL_CAPS constants",
    `const DEFAULT_LIMIT = 10; const CardRef = createContext(null);`,
  );

  tsRule.valid(
    "allows const arrow PascalCase helper in non-tsx files",
    `const Parser = (text) => text.trim();`,
  );

  tsxRule.invalid(
    "reports a const arrow React component",
    `const Badge = ({ label }) => <span>{label}</span>;`,
  );

  tsxRule.invalid(
    "reports a function declaration for a hook",
    `export function useStatus() { return useQuery(statusQuery); }`,
  );

  tsxRule.invalid(
    "reports a function declaration for a plain helper",
    `function formatLabel(value) { return String(value); }`,
  );

  tsRule.invalid(
    "reports a function declaration in .ts",
    `export function createRouter() { return {}; }`,
  );
});
