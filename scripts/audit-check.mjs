#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const VALID_SEVERITIES = new Set(["info", "low", "moderate", "high", "critical"]);

function runPnpmAudit(args) {
  let stdout = "";
  try {
    stdout = execFileSync("pnpm", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    if (err && typeof err.stdout === "string" && err.stdout.trim().length > 0) {
      stdout = err.stdout;
    } else {
      const stderr = err && typeof err.stderr === "string" ? err.stderr : "";
      throw new Error(`pnpm ${args.join(" ")} failed: ${stderr || err.message}`);
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    throw new Error(`Malformed JSON from pnpm ${args.join(" ")}: ${err.message}`);
  }
  return parsed;
}

export function validateAuditPayload(data, label) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`[AUDIT] ${label}: unexpected audit response type`);
  }
  if (data.error) {
    throw new Error(`[AUDIT] ${label}: registry/audit error: ${JSON.stringify(data.error)}`);
  }
  if (!data.advisories || typeof data.advisories !== "object" || Array.isArray(data.advisories)) {
    throw new Error(`[AUDIT] ${label}: missing or invalid advisories object`);
  }
  const vulns = data.metadata?.vulnerabilities;
  if (!vulns || typeof vulns !== "object" || Array.isArray(vulns)) {
    throw new Error(`[AUDIT] ${label}: missing or invalid metadata.vulnerabilities`);
  }
  for (const key of VALID_SEVERITIES) {
    if (typeof vulns[key] !== "number" || !Number.isFinite(vulns[key]) || vulns[key] < 0) {
      throw new Error(`[AUDIT] ${label}: invalid metadata.vulnerabilities.${key}`);
    }
  }

  const advisories = Object.values(data.advisories);
  const countBySev = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };

  for (const adv of advisories) {
    if (!adv || typeof adv !== "object") {
      throw new Error(`[AUDIT] ${label}: invalid advisory entry`);
    }
    const sev = String(adv.severity || "").toLowerCase();
    if (!VALID_SEVERITIES.has(sev)) {
      throw new Error(`[AUDIT] ${label}: unknown advisory severity "${adv.severity}"`);
    }
    if (!adv.module_name || typeof adv.module_name !== "string") {
      throw new Error(`[AUDIT] ${label}: advisory missing module_name`);
    }
    if (!adv.github_advisory_id || typeof adv.github_advisory_id !== "string") {
      throw new Error(`[AUDIT] ${label}: advisory missing github_advisory_id`);
    }
    if (!Array.isArray(adv.findings) || adv.findings.length === 0) {
      throw new Error(`[AUDIT] ${label}: advisory ${adv.github_advisory_id} missing findings`);
    }
    for (const f of adv.findings) {
      if (!f || typeof f.version !== "string" || !Array.isArray(f.paths) || f.paths.length === 0) {
        throw new Error(`[AUDIT] ${label}: advisory ${adv.github_advisory_id} has invalid finding`);
      }
    }
    countBySev[sev] += 1;
  }

  // Reconcile metadata counts with advisories object so missing/truncated advisories cannot pass.
  for (const sev of VALID_SEVERITIES) {
    if (vulns[sev] > 0 && countBySev[sev] === 0) {
      throw new Error(
        `[AUDIT] ${label}: metadata reports ${vulns[sev]} ${sev} vulnerabilities but advisories list has 0`,
      );
    }
  }

  return { advisories, vulns, countBySev };
}

export function evaluateAuditResults(prodData, fullData) {
  const prod = validateAuditPayload(prodData, "prod");
  if (prod.vulns.high > 0 || prod.vulns.critical > 0 || prod.countBySev.high > 0 || prod.countBySev.critical > 0) {
    throw new Error(
      `[AUDIT] Production audit failed: high=${prod.vulns.high}, critical=${prod.vulns.critical}`,
    );
  }

  const full = validateAuditPayload(fullData, "full");
  if (full.vulns.critical > 0 || full.countBySev.critical > 0) {
    throw new Error(`[AUDIT] Critical vulnerability detected in full audit (count=${full.vulns.critical})`);
  }

  const unexpected = [];
  let allowedExceptionCount = 0;

  for (const adv of full.advisories) {
    const sev = String(adv.severity).toLowerCase();
    if (sev !== "high" && sev !== "critical") {
      continue;
    }

    const isAllowedGlobException =
      sev === "high" &&
      adv.github_advisory_id === "GHSA-5j98-mcp5-4vw2" &&
      adv.module_name === "glob" &&
      adv.findings.every(
        (f) =>
          f.version === "10.4.5" &&
          f.paths.every((p) => p === ".>tailwindcss>sucrase>glob"),
      );

    if (isAllowedGlobException) {
      allowedExceptionCount += 1;
      continue;
    }

    unexpected.push({
      id: adv.github_advisory_id,
      severity: sev,
      module: adv.module_name,
      patched: adv.patched_versions,
      findings: adv.findings.map((f) => ({ version: f.version, paths: f.paths })),
    });
  }

  if (unexpected.length > 0) {
    throw new Error(
      `[AUDIT] Unexpected high/critical advisories: ${JSON.stringify(unexpected)}`,
    );
  }

  if (full.vulns.high > allowedExceptionCount) {
    throw new Error(
      `[AUDIT] metadata.vulnerabilities.high (${full.vulns.high}) exceeds allowed exceptions (${allowedExceptionCount})`,
    );
  }

  return {
    prodVulnerabilities: prod.vulns,
    fullVulnerabilities: full.vulns,
    allowedExceptionCount,
  };
}

function main() {
  const prodData = runPnpmAudit(["audit", "--prod", "--json"]);
  const fullData = runPnpmAudit(["audit", "--json"]);
  const summary = evaluateAuditResults(prodData, fullData);
  console.log("[AUDIT] Production audit passed (0 high/critical vulnerabilities).");
  if (summary.allowedExceptionCount > 0) {
    console.log(
      "[AUDIT] Allowed dev-only exception: GHSA-5j98-mcp5-4vw2 (glob@10.4.5 via .>tailwindcss>sucrase>glob)",
    );
  }
  console.log("[AUDIT] Full audit passed:", JSON.stringify(summary.fullVulnerabilities));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
