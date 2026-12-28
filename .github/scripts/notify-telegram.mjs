import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const MAX_TELEGRAM_LENGTH = 3800;
export const MAX_BULLETS = 5;
export const MAX_BULLET_CHARS = 140;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_RUN_PAGES = 5;
export const DEFAULT_RUNS_PER_PAGE = 30;
export const DEFAULT_TIMEZONE = "Asia/Kuala_Lumpur";

const SHA_RE = /^[0-9a-f]{40}$/i;
const TOKEN_RE = /^[A-Za-z0-9:_-]+$/;
const CHAT_ID_RE = /^-?[0-9]+$|^@[A-Za-z0-9_]{5,}$/;
const COMMIT_CONVENTIONAL_RE = /^([a-zA-Z]+)(?:\(([^)]+)\))?!?\s*:\s*(.+)$/;
const MERGE_PR_RE = /^Merge pull request #(\d+)\b/i;
const SQUASH_PR_RE = /\s+\(#(\d+)\)$/;
const GITHUB_REVERT_RE = /^Revert\s+"(.+)"$/i;
const NOISE_SUBJECT_RE = /^(Merge (branch|remote-tracking branch|tag)\b|WIP\b)/i;

const MAINTENANCE_SCOPES = new Set([
  "ci",
  "cd",
  "deploy",
  "deployment",
  "build",
  "deps",
  "dep",
  "test",
  "tests",
  "docs",
  "doc",
  "workflow",
  "workflows",
  "release",
  "changelog",
  "lint",
  "types",
  "typing",
  "tooling",
  "infra",
  "config",
]);

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function sanitizeHttpsUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\s]/.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  return parsed.toString();
}

export function sanitizeBotToken(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !TOKEN_RE.test(trimmed)) return null;
  return trimmed;
}

export function sanitizeChatId(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !CHAT_ID_RE.test(trimmed)) return null;
  return trimmed;
}

export function redactSecrets(text, secrets = []) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  out = out.replace(/bot[0-9A-Za-z:_-]+/g, "bot[REDACTED]");
  return out;
}

export function truncatePlainText(text, maxChars = MAX_BULLET_CHARS) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 1) return "…";
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

export function normalizeSha(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return SHA_RE.test(trimmed) ? trimmed : null;
}

export function shortSha(sha) {
  const normalized = normalizeSha(sha);
  return normalized ? normalized.slice(0, 7) : "unknown";
}

export function formatTimestampMYT(dateInput = new Date(), timeZone = DEFAULT_TIMEZONE) {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(date.getTime())) return "unknown time";
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(formatter.formatToParts(date).map((p) => [p.type, p.value]));
  const tzLabel = timeZone === "Asia/Kuala_Lumpur" ? "MYT" : timeZone;
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${tzLabel}`;
}

function capitalizeFirst(str) {
  const s = String(str ?? "").trim();
  if (!s) return s;
  return s[0].toUpperCase() + s.slice(1);
}

function stripPrSuffix(title) {
  const m = String(title ?? "").match(SQUASH_PR_RE);
  if (!m) return { text: String(title ?? "").trim(), prNumber: null };
  return {
    text: String(title ?? "").slice(0, m.index).trim(),
    prNumber: Number(m[1]),
  };
}

export function classifyChange(rawTitle) {
  const { text: withoutPr, prNumber: suffixPr } = stripPrSuffix(rawTitle);
  const cleaned = withoutPr.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;

  const revertMatch = cleaned.match(GITHUB_REVERT_RE);
  if (revertMatch) {
    const inner = revertMatch[1].trim();
    const innerConv = inner.match(COMMIT_CONVENTIONAL_RE);
    const cleanInner = innerConv
      ? (innerConv[2] && !MAINTENANCE_SCOPES.has(innerConv[2].trim().toLowerCase())
          ? `${capitalizeFirst(innerConv[2].trim())}: ${innerConv[3].trim()}`
          : innerConv[3].trim())
      : inner;
    return {
      category: null,
      scope: null,
      text: truncatePlainText(`Reverted: "${cleanInner}"`),
      prNumber: suffixPr,
    };
  }

  const match = cleaned.match(COMMIT_CONVENTIONAL_RE);
  if (!match) {
    return {
      category: null,
      scope: null,
      text: truncatePlainText(cleaned),
      prNumber: suffixPr,
    };
  }

  const rawType = match[1].toLowerCase();
  const rawScope = match[2] ? match[2].trim().toLowerCase() : null;
  const description = capitalizeFirst(match[3]);

  let category = null;
  if (["feat", "feature"].includes(rawType)) {
    category = rawScope && MAINTENANCE_SCOPES.has(rawScope) ? "Maintenance" : "Added";
  } else if (["fix", "bugfix", "hotfix"].includes(rawType)) {
    category = rawScope && MAINTENANCE_SCOPES.has(rawScope) ? "Maintenance" : "Fixed";
  } else if (["perf", "refactor", "style", "ux", "security", "improve", "enhance"].includes(rawType)) {
    category = rawScope && MAINTENANCE_SCOPES.has(rawScope) ? "Maintenance" : "Improved";
  } else if (
    ["ci", "chore", "docs", "test", "tests", "build", "deps", "revert"].includes(rawType)
  ) {
    category = "Maintenance";
  }

  const includeScope =
    rawScope &&
    !MAINTENANCE_SCOPES.has(rawScope) &&
    rawScope !== "general" &&
    rawScope !== "misc";
  const displayText = includeScope
    ? `${capitalizeFirst(rawScope)}: ${description}`
    : description;

  return {
    category,
    scope: rawScope,
    text: truncatePlainText(displayText),
    prNumber: suffixPr,
  };
}

const CATEGORY_ORDER = {
  Added: 0,
  Improved: 1,
  Fixed: 2,
  null: 3,
  Maintenance: 4,
};

export function renderBulletLine(item) {
  const safeText = escapeHtml(truncatePlainText(item.text));
  const prTag =
    Number.isInteger(item.prNumber) && item.prNumber > 0
      ? ` (PR #${item.prNumber})`
      : "";
  if (item.category) {
    return `• <b>${escapeHtml(item.category)}:</b> ${safeText}${prTag}`;
  }
  return `• ${safeText}${prTag}`;
}

export function formatChangesBullets(items, maxBullets = MAX_BULLETS) {
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }

  const sorted = [...items].sort((a, b) => {
    const ao = CATEGORY_ORDER[a.category ?? null] ?? 3;
    const bo = CATEGORY_ORDER[b.category ?? null] ?? 3;
    return ao - bo;
  });

  if (sorted.length <= maxBullets) {
    return sorted.map(renderBulletLine);
  }

  const visibleCount = Math.max(1, maxBullets - 1);
  const visible = sorted.slice(0, visibleCount);
  const overflow = sorted.slice(visibleCount);
  const allMaintenance = overflow.every((i) => i.category === "Maintenance");

  const lines = visible.map(renderBulletLine);
  if (allMaintenance) {
    const prs = overflow
      .map((i) => i.prNumber)
      .filter((n) => Number.isInteger(n) && n > 0);
    const prSummary = prs.length > 0 ? ` (${prs.map((n) => `PR #${n}`).join(", ")})` : "";
    lines.push(
      `• <b>Maintenance:</b> ${overflow.length} internal update${overflow.length === 1 ? "" : "s"}${escapeHtml(prSummary)}`
    );
  } else {
    lines.push(
      `• …and ${overflow.length} more change${overflow.length === 1 ? "" : "s"} (see workflow run)`
    );
  }
  return lines;
}

export function defaultGitExec(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function githubGetJson(url, token, fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const safeUrl = sanitizeHttpsUrl(url);
  if (!safeUrl) {
    throw new Error("Invalid GitHub API URL");
  }
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "sesifoto-deploy-notifier",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetchImpl(safeUrl, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const err = new Error(`GitHub API HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

export async function checkPriorAttemptSucceeded({
  ownerRepo,
  currentRunId,
  currentAttempt,
  deployJobName = "verify-and-deploy",
  githubToken,
  apiBaseUrl = "https://api.github.com",
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const attemptNum = Number(currentAttempt);
  if (!Number.isInteger(attemptNum) || attemptNum <= 1) {
    return { priorSucceeded: false, reason: "first_attempt" };
  }
  if (!ownerRepo || !currentRunId || !githubToken || typeof fetchImpl !== "function") {
    return { priorSucceeded: null, reason: "missing_github_context" };
  }

  const base = apiBaseUrl.replace(/\/+$/, "");
  const startAttempt = Math.max(1, attemptNum - 5);
  try {
    for (let attempt = attemptNum - 1; attempt >= startAttempt; attempt -= 1) {
      const jobsUrl =
        `${base}/repos/${ownerRepo}/actions/runs/${encodeURIComponent(String(currentRunId))}` +
        `/attempts/${attempt}/jobs?per_page=100`;
      const jobsData = await githubGetJson(jobsUrl, githubToken, fetchImpl, timeoutMs);
      const jobs = Array.isArray(jobsData?.jobs) ? jobsData.jobs : [];
      const deployJob = jobs
        .filter((j) => j && j.name === deployJobName && j.status === "completed")
        .at(-1);
      if (deployJob && deployJob.conclusion === "success") {
        return { priorSucceeded: true, succeededAttempt: attempt, reason: "rerun_after_success" };
      }
    }
    return { priorSucceeded: false, reason: "prior_attempts_not_successful" };
  } catch (err) {
    const status = err?.status ? `http_${err.status}` : "api_error";
    return { priorSucceeded: null, reason: status };
  }
}

export async function resolvePreviousDeployedSha({
  ownerRepo,
  workflowFile = "deploy-production.yml",
  branch = "main",
  deployJobName = "verify-and-deploy",
  currentRunId,
  githubToken,
  apiBaseUrl = "https://api.github.com",
  fetchImpl = globalThis.fetch,
  maxPages = DEFAULT_MAX_RUN_PAGES,
  perPage = DEFAULT_RUNS_PER_PAGE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  if (!ownerRepo || !githubToken || typeof fetchImpl !== "function") {
    return { previousSha: null, reason: "missing_github_context" };
  }

  const base = apiBaseUrl.replace(/\/+$/, "");
  const encodedWorkflow = encodeURIComponent(workflowFile);
  const encodedBranch = encodeURIComponent(branch);
  const currentIdNum = Number(currentRunId);

  try {
    for (let page = 1; page <= maxPages; page += 1) {
      const runsUrl =
        `${base}/repos/${ownerRepo}/actions/workflows/${encodedWorkflow}/runs` +
        `?branch=${encodedBranch}&status=completed&per_page=${perPage}&page=${page}`;
      const data = await githubGetJson(runsUrl, githubToken, fetchImpl, timeoutMs);
      const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
      if (runs.length === 0) break;

      for (const run of runs) {
        if (!run || typeof run !== "object") continue;
        if (Number.isFinite(currentIdNum) && Number(run.id) === currentIdNum) continue;
        if (run.event !== "push" && run.event !== "workflow_dispatch") continue;
        if (run.head_branch && run.head_branch !== branch) continue;
        if (run.conclusion !== "success") continue;

        const candidateSha = normalizeSha(run.head_sha);
        if (!candidateSha) continue;

        const jobsUrl = `${base}/repos/${ownerRepo}/actions/runs/${encodeURIComponent(String(run.id))}/jobs?per_page=100`;
        const jobsData = await githubGetJson(jobsUrl, githubToken, fetchImpl, timeoutMs);
        const jobs = Array.isArray(jobsData?.jobs) ? jobsData.jobs : [];
        const deployJob = jobs
          .filter((j) => j && j.name === deployJobName && j.status === "completed")
          .at(-1);

        if (!deployJob || deployJob.conclusion !== "success") {
          continue;
        }

        return {
          previousSha: candidateSha,
          previousRunId: run.id,
          reason: "actions_history",
        };
      }

      if (runs.length < perPage) break;
    }

    return { previousSha: null, reason: "no_previous_successful_deploy" };
  } catch (err) {
    const status = err?.status ? `http_${err.status}` : "api_error";
    return { previousSha: null, reason: status };
  }
}

function parseGitCommitRecords(rawOutput) {
  if (!rawOutput) return [];
  const records = rawOutput.split("\x1e").filter((r) => r.trim().length > 0);
  return records
    .map((rec) => {
      const [sha = "", parentsRaw = "", subject = "", body = ""] = rec.split("\x1f");
      return {
        sha: normalizeSha(sha),
        parents: parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [],
        subject: subject.trim(),
        body: body.trim(),
      };
    })
    .filter((r) => Boolean(r.sha));
}

function firstNonEmptyLine(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0) || "";
}

async function fetchAssociatedPrs({
  ownerRepo,
  sha,
  githubToken,
  apiBaseUrl,
  fetchImpl,
  timeoutMs,
}) {
  if (!ownerRepo || !githubToken || typeof fetchImpl !== "function") return [];
  const base = apiBaseUrl.replace(/\/+$/, "");
  const url = `${base}/repos/${ownerRepo}/commits/${encodeURIComponent(sha)}/pulls`;
  try {
    const data = await githubGetJson(url, githubToken, fetchImpl, timeoutMs);
    if (!Array.isArray(data)) return [];
    return data
      .filter((pr) => pr && Number.isInteger(pr.number) && typeof pr.title === "string")
      .map((pr) => ({
        number: pr.number,
        title: pr.title.trim(),
        merged: Boolean(pr.merged_at),
      }));
  } catch {
    return [];
  }
}

export async function collectChanges({
  previousSha,
  currentSha,
  ownerRepo,
  githubToken,
  apiBaseUrl = "https://api.github.com",
  fetchImpl = globalThis.fetch,
  gitExec = defaultGitExec,
  cwd = process.cwd(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const prev = normalizeSha(previousSha);
  const curr = normalizeSha(currentSha);

  if (!curr) {
    return { status: "unavailable", items: [], reason: "invalid_current_sha" };
  }

  if (!prev) {
    return { status: "no_baseline", items: [], reason: "no_previous_sha" };
  }

  if (prev === curr) {
    return { status: "same_sha", items: [], reason: "same_sha_redeploy" };
  }

  // Verify both commits exist and prev is an ancestor of curr
  try {
    gitExec(["cat-file", "-e", `${prev}^{commit}`], cwd);
    gitExec(["cat-file", "-e", `${curr}^{commit}`], cwd);
    gitExec(["merge-base", "--is-ancestor", prev, curr], cwd);
  } catch {
    return { status: "unavailable", items: [], reason: "git_history_unavailable_or_diverged" };
  }

  let logRaw = "";
  try {
    logRaw = gitExec(
      [
        "log",
        "--first-parent",
        "--format=%H%x1f%P%x1f%s%x1f%b%x1e",
        `${prev}..${curr}`,
      ],
      cwd
    );
  } catch {
    return { status: "unavailable", items: [], reason: "git_log_failed" };
  }

  const commits = parseGitCommitRecords(logRaw);
  if (commits.length === 0) {
    return { status: "empty", items: [], reason: "no_commits_in_range" };
  }

  const items = [];
  const seenPrs = new Set();
  const seenTexts = new Set();

  const pushUnique = (entry) => {
    if (!entry || !entry.text) return;
    if (Number.isInteger(entry.prNumber) && entry.prNumber > 0) {
      if (seenPrs.has(entry.prNumber)) return;
      seenPrs.add(entry.prNumber);
    }
    const key = `${entry.category ?? ""}|${entry.text.toLowerCase()}`;
    if (seenTexts.has(key)) return;
    seenTexts.add(key);
    items.push(entry);
  };

  for (const commit of commits) {
    // 1. Prefer merged PR title from GitHub API when available
    const prs = await fetchAssociatedPrs({
      ownerRepo,
      sha: commit.sha,
      githubToken,
      apiBaseUrl,
      fetchImpl,
      timeoutMs,
    });
    const mergedPrs = prs.filter((p) => p.merged);
    const chosenPrs = mergedPrs.length > 0 ? mergedPrs : prs;

    if (chosenPrs.length > 0) {
      for (const pr of chosenPrs) {
        const parsed = classifyChange(pr.title);
        if (parsed) {
          pushUnique({ ...parsed, prNumber: pr.number });
        }
      }
      continue;
    }

    // 2. Fallback: GitHub-style merge commit body carries the PR title
    const mergeMatch = commit.subject.match(MERGE_PR_RE);
    if (mergeMatch) {
      const prNum = Number(mergeMatch[1]);
      const bodyTitle = firstNonEmptyLine(commit.body);
      if (bodyTitle) {
        const parsed = classifyChange(bodyTitle);
        if (parsed) {
          pushUnique({ ...parsed, prNumber: prNum });
          continue;
        }
      }
      pushUnique({
        category: null,
        scope: null,
        text: truncatePlainText(`Merged PR #${prNum}`),
        prNumber: prNum,
      });
      continue;
    }

    // 3. Fallback: direct or squash commit subject
    if (NOISE_SUBJECT_RE.test(commit.subject)) {
      continue;
    }
    const parsed = classifyChange(commit.subject);
    if (parsed) {
      pushUnique(parsed);
    }
  }

  if (items.length === 0) {
    return { status: "empty", items: [], reason: "no_meaningful_commits" };
  }

  return { status: "ok", items, reason: "changes_collected" };
}

export function buildTelegramMessage({
  repo,
  environment = "production",
  deployResult,
  currentSha,
  previousSha,
  releaseId,
  runUrl,
  timestamp,
  changeResult,
  maxLength = MAX_TELEGRAM_LENGTH,
}) {
  const safeRepo = escapeHtml(repo || "unknown-repo");
  const safeEnv = escapeHtml(environment || "production");
  const currShort = shortSha(currentSha);
  const prevNorm = normalizeSha(previousSha);
  const currNorm = normalizeSha(currentSha);
  const safeTime = escapeHtml(formatTimestampMYT(timestamp));
  const safeRunUrl = sanitizeHttpsUrl(runUrl);
  const safeReleaseId = releaseId ? escapeHtml(truncatePlainText(releaseId, 96)) : null;

  const isSuccess = deployResult === "success";
  let statusBadge = "FAILED";
  let emoji = "🚨";
  if (isSuccess) {
    statusBadge = "SUCCESS";
    emoji = "✅";
  } else if (deployResult === "cancelled") {
    statusBadge = "CANCELLED";
    emoji = "⚠️";
  } else if (deployResult === "skipped") {
    statusBadge = "SKIPPED";
    emoji = "⏭️";
  }

  const commitLine =
    isSuccess && prevNorm && prevNorm !== currNorm
      ? `<b>Commit:</b> <code>${shortSha(prevNorm)}</code> → <code>${currShort}</code>`
      : `<b>Commit:</b> <code>${currShort}</code>`;

  const headerLines = [
    `${emoji} <b>Sesifoto Deployment — ${statusBadge}</b>`,
    `<b>Repo:</b> <code>${safeRepo}</code>`,
    `<b>Env:</b> <code>${safeEnv}</code>`,
    commitLine,
  ];
  if (safeReleaseId) {
    headerLines.push(`<b>Release:</b> <code>${safeReleaseId}</code>`);
  }
  headerLines.push(`<b>Time:</b> <code>${safeTime}</code>`);

  const footerLinkLabel = isSuccess ? "View Workflow Run" : "Inspect Failed Run";
  const footerLine = safeRunUrl
    ? `<a href="${escapeHtml(safeRunUrl)}">${footerLinkLabel}</a>`
    : "";

  const assemble = (middleLines) => {
    const sections = [headerLines.join("\n")];
    if (middleLines.length > 0) {
      sections.push(middleLines.join("\n"));
    }
    if (footerLine) {
      sections.push(footerLine);
    }
    return sections.join("\n\n");
  };

  if (!isSuccess) {
    let note =
      "Production deployment did not complete. Check the workflow logs before retrying.";
    if (deployResult === "cancelled") {
      note = "Production deployment was cancelled before completion.";
    } else if (deployResult === "skipped") {
      note = "Production deployment job was skipped; no release was activated.";
    }
    return assemble([note]);
  }

  const status = changeResult?.status ?? "unavailable";
  const items = Array.isArray(changeResult?.items) ? changeResult.items : [];
  let sectionTitle = "<b>What's Changed</b>";
  let bulletLines = [];

  if (status === "same_sha") {
    bulletLines = ["• Re-deployed existing production commit (no new code changes)."];
  } else if (status === "ok" && items.length > 0) {
    bulletLines = formatChangesBullets(items, MAX_BULLETS);
  } else {
    bulletLines = [
      `• Change summary unavailable for this deployment; see commit <code>${currShort}</code>.`,
    ];
  }

  let message = assemble([sectionTitle, ...bulletLines]);
  if (message.length <= maxLength) {
    return message;
  }

  // Progressively trim bullets while preserving header, section heading, and footer link
  const originalBullets = [...bulletLines];
  while (originalBullets.length > 1) {
    originalBullets.pop();
    const dropped = bulletLines.length - originalBullets.length;
    const candidate = assemble([
      sectionTitle,
      ...originalBullets,
      `• …and ${dropped} more change${dropped === 1 ? "" : "s"} (see workflow run)`,
    ]);
    if (candidate.length <= maxLength) {
      return candidate;
    }
  }

  const compactSummary = `• See workflow run for full change list (commit <code>${currShort}</code>).`;
  const minimal = assemble([sectionTitle, compactSummary]);
  if (minimal.length <= maxLength) {
    return minimal;
  }

  // Drop optional Release line and footer link cleanly rather than slicing HTML tags
  const headerWithoutRelease = headerLines.filter((l) => !l.startsWith("<b>Release:</b>"));
  const compactWithoutRelease = [
    headerWithoutRelease.join("\n"),
    [sectionTitle, compactSummary].join("\n"),
    ...(footerLine ? [footerLine] : []),
  ].join("\n\n");
  if (compactWithoutRelease.length <= maxLength) {
    return compactWithoutRelease;
  }

  const compactNoFooter = [
    headerWithoutRelease.join("\n"),
    [sectionTitle, compactSummary].join("\n"),
  ].join("\n\n");
  if (compactNoFooter.length <= maxLength) {
    return compactNoFooter;
  }

  // Final safe plain-text fallback truncated before escaping so HTML stays valid
  const plainFallback = truncatePlainText(
    `Sesifoto Deployment - ${statusBadge} | ${repo || "unknown-repo"} | ${environment || "production"} | ${currShort}`,
    Math.max(1, maxLength)
  );
  const escapedFallback = escapeHtml(plainFallback);
  if (escapedFallback.length <= maxLength) {
    return escapedFallback;
  }
  return escapeHtml(truncatePlainText(plainFallback, Math.max(1, Math.floor(maxLength / 6))));
}

export async function sendTelegramHtml({
  botToken,
  chatId,
  htmlText,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const token = sanitizeBotToken(botToken);
  const chat = sanitizeChatId(chatId);
  if (!token || !chat) {
    return { sent: false, skipped: true, reason: "missing_or_invalid_telegram_credentials" };
  }
  if (typeof fetchImpl !== "function") {
    return { sent: false, skipped: true, reason: "fetch_unavailable" };
  }

  const endpoint = `https://api.telegram.org/bot${token}/sendMessage`;
  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chat,
        text: htmlText,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }

    if (!res.ok || (body && body.ok === false)) {
      const desc = redactSecrets(body?.description || `HTTP ${res.status}`, [token, chat]);
      return { sent: false, skipped: false, reason: desc, status: res.status };
    }

    return { sent: true, skipped: false, messageId: body?.result?.message_id ?? null };
  } catch (err) {
    const msg = redactSecrets(err?.message || "network_error", [token, chat]);
    return { sent: false, skipped: false, reason: msg };
  }
}

export async function runNotification(options) {
  const {
    env = process.env,
    fetchImpl = globalThis.fetch,
    gitExec = defaultGitExec,
    cwd = process.cwd(),
    now = new Date(),
    logger = console,
  } = options ?? {};

  const botToken = env.TELEGRAM_BOT_TOKEN || "";
  const chatId = env.TELEGRAM_CHAT_ID || "";
  const cleanToken = sanitizeBotToken(botToken);
  const cleanChatId = sanitizeChatId(chatId);

  if (!cleanToken || !cleanChatId) {
    logger.warn?.("::warning::Telegram secrets missing or invalid; skipping notification.");
    return { sent: false, skipped: true, reason: "missing_or_invalid_telegram_credentials", message: null };
  }

  const ownerRepo = env.GITHUB_REPOSITORY || "";
  const repoShort = ownerRepo.includes("/") ? ownerRepo.split("/")[1] : ownerRepo || "studio-name.sesifoto.my";
  const branch = env.DEPLOY_BRANCH || env.GITHUB_REF_NAME || "main";
  const deployResult = (env.DEPLOY_RESULT || "failure").trim().toLowerCase();
  const currentSha = normalizeSha(env.COMMIT_SHA) || normalizeSha(env.GITHUB_SHA) || "";
  const releaseId = env.RELEASE_ID || "";
  const runId = env.GITHUB_RUN_ID || "";
  const runAttempt = env.GITHUB_RUN_ATTEMPT || "1";
  const runUrl =
    env.RUN_URL ||
    (env.GITHUB_SERVER_URL && ownerRepo && runId
      ? `${env.GITHUB_SERVER_URL}/${ownerRepo}/actions/runs/${runId}`
      : "");
  const workflowFile = env.WORKFLOW_FILE || "deploy-production.yml";
  const deployJobName = env.DEPLOY_JOB_NAME || "verify-and-deploy";
  const githubToken = env.GITHUB_TOKEN || "";

  let previousSha = normalizeSha(env.PREVIOUS_SHA);
  let changeResult = { status: "skipped", items: [], reason: "non_success_deploy" };

  if (deployResult === "success") {
    if (!previousSha) {
      const attemptCheck = await checkPriorAttemptSucceeded({
        ownerRepo,
        currentRunId: runId,
        currentAttempt: runAttempt,
        deployJobName,
        githubToken,
        fetchImpl,
      });

      if (attemptCheck.priorSucceeded === true) {
        previousSha = currentSha || null;
      } else if (attemptCheck.priorSucceeded === false) {
        const resolved = await resolvePreviousDeployedSha({
          ownerRepo,
          workflowFile,
          branch,
          deployJobName,
          currentRunId: runId,
          githubToken,
          fetchImpl,
        });
        previousSha = resolved.previousSha;
      } else {
        // Could not verify prior attempts on a rerun (e.g., 403/network error): fail closed to neutral fallback
        previousSha = null;
      }
    }

    changeResult = await collectChanges({
      previousSha,
      currentSha,
      ownerRepo,
      githubToken,
      fetchImpl,
      gitExec,
      cwd,
    });
  }

  const htmlText = buildTelegramMessage({
    repo: repoShort,
    environment: env.DEPLOY_ENVIRONMENT || "production",
    deployResult,
    currentSha,
    previousSha,
    releaseId,
    runUrl,
    timestamp: now,
    changeResult,
  });

  if (env.DRY_RUN === "1") {
    logger.log?.(htmlText);
    return { sent: false, skipped: true, dryRun: true, message: htmlText, previousSha, changeResult };
  }

  const sendResult = await sendTelegramHtml({
    botToken: cleanToken,
    chatId: cleanChatId,
    htmlText,
    fetchImpl,
  });

  if (!sendResult.sent) {
    logger.warn?.(
      `::warning::Telegram notification failed (non-blocking): ${redactSecrets(sendResult.reason, [botToken, chatId])}`
    );
  }

  return { ...sendResult, message: htmlText, previousSha, changeResult };
}

const isCli =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isCli) {
  runNotification()
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      const safe = redactSecrets(err?.message || "unexpected_error", [
        process.env.TELEGRAM_BOT_TOKEN,
        process.env.TELEGRAM_CHAT_ID,
      ]);
      console.warn(`::warning::Telegram notifier error (non-blocking): ${safe}`);
      process.exit(0);
    });
}
