import { defineConfig } from "vitest/config";

// Only this repository's tests: the axiom.org checkout under app/ has its own.
export default defineConfig({ test: { include: ["lib.test.ts"] } });
