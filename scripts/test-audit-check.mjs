#!/usr/bin/env node
import assert from "node:assert/strict";
import { evaluateAuditResults, validateAuditPayload } from "./audit-check.mjs";

const cleanProd = {
  advisories: {},
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } },
};

const allowedFull = {
  advisories: {
    "1": {
      github_advisory_id: "GHSA-5j98-mcp5-4vw2",
      module_name: "glob",
      severity: "high",
      patched_versions: ">=14.0.0",
      findings: [{ version: "10.4.5", paths: [".>tailwindcss>sucrase>glob"] }],
    },
  },
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
};

// 1. Approved exception passes
const res = evaluateAuditResults(cleanProd, allowedFull);
assert.equal(res.allowedExceptionCount, 1);

// 2. Registry error rejected
assert.throws(
  () => validateAuditPayload({ error: { code: "E503", summary: "down" } }, "test"),
  /registry\/audit error/,
);

// 3. Missing advisories / structure rejected
assert.throws(() => validateAuditPayload({}, "test"), /missing or invalid advisories/);
assert.throws(() => validateAuditPayload({ advisories: {} }, "test"), /missing or invalid metadata/);

// 4. Metadata/advisories mismatch rejected (fail closed)
assert.throws(
  () =>
    validateAuditPayload(
      {
        advisories: {},
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
      },
      "test",
    ),
  /advisories list has 0/,
);

// 5. Critical advisory never allowed even if matching glob ID
assert.throws(
  () =>
    evaluateAuditResults(cleanProd, {
      advisories: {
        "1": {
          github_advisory_id: "GHSA-5j98-mcp5-4vw2",
          module_name: "glob",
          severity: "critical",
          findings: [{ version: "10.4.5", paths: [".>tailwindcss>sucrase>glob"] }],
        },
      },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 1 } },
    }),
  /Critical vulnerability/,
);

// 6. Unexpected glob version or path rejected
assert.throws(
  () =>
    evaluateAuditResults(cleanProd, {
      advisories: {
        "1": {
          github_advisory_id: "GHSA-5j98-mcp5-4vw2",
          module_name: "glob",
          severity: "high",
          findings: [{ version: "11.1.0", paths: [".>vite-plugin-pwa>workbox-build>glob"] }],
        },
      },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
    }),
  /Unexpected high\/critical/,
);

// 7. Production high vulnerability rejected
assert.throws(
  () =>
    evaluateAuditResults(
      {
        advisories: {
          "2": {
            github_advisory_id: "GHSA-xxxx-yyyy-zzzz",
            module_name: "dompurify",
            severity: "high",
            findings: [{ version: "3.3.1", paths: [".>dompurify"] }],
          },
        },
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
      },
      allowedFull,
    ),
  /Production audit failed/,
);

console.log("[TEST] audit-check unit tests passed (7/7)");
