import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MAX_TELEGRAM_LENGTH,
  buildTelegramMessage,
  checkPriorAttemptSucceeded,
  classifyChange,
  collectChanges,
  escapeHtml,
  formatChangesBullets,
  redactSecrets,
  resolvePreviousDeployedSha,
  runNotification,
  sanitizeHttpsUrl,
  sendTelegramHtml,
} from "../.github/scripts/notify-telegram.mjs";

const SHA_1 = "1111111111111111111111111111111111111111";
const SHA_2 = "2222222222222222222222222222222222222222";
const SHA_3 = "3333333333333333333333333333333333333333";
const SHA_4 = "4444444444444444444444444444444444444444";
const FAKE_TOKEN = "123456789:ABCDEF_fake_token_value";
const FAKE_CHAT = "-1001234567890";
const FIXED_NOW = new Date("2026-12-28T12:01:09Z");

function mockJsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sesifoto-notify-test-"));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test Bot",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test Bot",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    }).trim();
  git("init", "-b", "main");
  return { dir, git, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

async function runTests() {
  // 1. HTML escaping, URL validation, redaction
  assert.equal(
    escapeHtml(`<script>alert("x") & 'y'</script>`),
    "&lt;script&gt;alert(&quot;x&quot;) &amp; &#39;y&#39;&lt;/script&gt;"
  );
  assert.equal(sanitizeHttpsUrl("https://github.com/infyramy/studio-name.sesifoto.my/actions/runs/1"), "https://github.com/infyramy/studio-name.sesifoto.my/actions/runs/1");
  assert.equal(sanitizeHttpsUrl("http://insecure.example.com/run"), null);
  assert.equal(sanitizeHttpsUrl("javascript:alert(1)"), null);
  assert.equal(sanitizeHttpsUrl("https://user:pass@github.com/run"), null);
  assert.equal(
    redactSecrets(`Failed POST https://api.telegram.org/bot${FAKE_TOKEN}/sendMessage`, [FAKE_TOKEN]),
    "Failed POST https://api.telegram.org/bot[REDACTED]/sendMessage"
  );

  // 2. Categorization rules (including fix(ci) -> Maintenance, plain titles uncategorized)
  assert.deepEqual(
    {
      c: classifyChange("feat(bookings): show delivered photos in booking lookup").category,
      t: classifyChange("feat(bookings): show delivered photos in booking lookup").text,
    },
    { c: "Added", t: "Bookings: Show delivered photos in booking lookup" }
  );
  assert.equal(classifyChange("fix(ci): use curl for production health checks").category, "Maintenance");
  assert.equal(classifyChange("fix(payment): handle expired checkout cleanly").category, "Fixed");
  assert.equal(classifyChange("perf(images): lazy load portfolio gallery").category, "Improved");
  assert.equal(classifyChange("Harden Studio production deployment").category, null);
  assert.equal(classifyChange("feat(portal): add receipt download (#42)").prNumber, 42);
  // Revert commits must NOT be silently dropped and must not claim the reverted feature is active
  {
    const rev = classifyChange('Revert "feat(bookings): show delivered photos in booking lookup" (#15)');
    assert.ok(rev !== null, "GitHub Revert commit must not be ignored");
    assert.equal(rev.category, null);
    assert.equal(rev.prNumber, 15);
    assert.ok(rev.text.startsWith("Reverted:"));
    assert.ok(rev.text.includes("Bookings: show delivered photos"));
  }

  // 3. resolvePreviousDeployedSha ignores PR, failed, cancelled, and skipped-deploy runs; accepts workflow_dispatch
  {
    const runsPayload = {
      workflow_runs: [
        { id: 106, event: "push", head_branch: "main", conclusion: "success", head_sha: SHA_4 }, // current run -> ignore
        { id: 105, event: "pull_request", head_branch: "main", conclusion: "success", head_sha: SHA_3 }, // PR -> ignore
        { id: 104, event: "push", head_branch: "main", conclusion: "failure", head_sha: SHA_3 }, // failed -> ignore
        { id: 103, event: "push", head_branch: "main", conclusion: "cancelled", head_sha: SHA_3 }, // cancelled -> ignore
        { id: 102, event: "push", head_branch: "main", conclusion: "success", head_sha: SHA_2 }, // deploy job skipped -> ignore
        { id: 101, event: "workflow_dispatch", head_branch: "main", conclusion: "success", head_sha: SHA_1 }, // valid baseline!
      ],
    };
    const jobsByRun = {
      102: { jobs: [{ name: "verify-and-deploy", status: "completed", conclusion: "skipped" }] },
      101: { jobs: [{ name: "verify-and-deploy", status: "completed", conclusion: "success" }] },
    };
    const resolved = await resolvePreviousDeployedSha({
      ownerRepo: "infyramy/studio-name.sesifoto.my",
      currentRunId: 106,
      githubToken: "ghs_test",
      fetchImpl: async (url) => {
        if (url.includes("/runs?")) return mockJsonResponse(runsPayload);
        const m = url.match(/\/runs\/(\d+)\/jobs/);
        if (m) return mockJsonResponse(jobsByRun[m[1]]);
        throw new Error(`Unexpected URL ${url}`);
      },
    });
    assert.equal(resolved.previousSha, SHA_1);
    assert.equal(resolved.previousRunId, 101);
  }

  // 4. Missing GitHub API permissions (403) -> graceful neutral baseline
  {
    const resolved = await resolvePreviousDeployedSha({
      ownerRepo: "infyramy/studio-name.sesifoto.my",
      currentRunId: 200,
      githubToken: "ghs_test",
      fetchImpl: async () => mockJsonResponse({ message: "Resource not accessible" }, 403),
    });
    assert.equal(resolved.previousSha, null);
    assert.equal(resolved.reason, "http_403");
  }

  // 5. Real git history: multi-PR merge commit, squash merge, direct commit, noise filtering, deduplication
  const repo = makeTempGitRepo();
  try {
    fs.writeFileSync(path.join(repo.dir, "a.txt"), "base\n");
    repo.git("add", "a.txt");
    repo.git("commit", "-m", "chore: initial commit");
    const baseSha = repo.git("rev-parse", "HEAD");

    // Feature branch merged with PR #10 (merge commit with body title)
    repo.git("checkout", "-b", "feat/one");
    fs.writeFileSync(path.join(repo.dir, "f1.txt"), "1\n");
    repo.git("add", "f1.txt");
    repo.git("commit", "-m", "WIP internal work");
    repo.git("checkout", "main");
    repo.git(
      "merge",
      "--no-ff",
      "feat/one",
      "-m",
      "Merge pull request #10 from infyramy/feat/one\n\nfeat(bookings): show delivered photos & <secure> link"
    );
    const pr10Merge = repo.git("rev-parse", "HEAD");

    // Squash commit PR #11
    fs.writeFileSync(path.join(repo.dir, "f2.txt"), "2\n");
    repo.git("add", "f2.txt");
    repo.git("commit", "-m", "fix(check-booking): display pending delivery badge (#11)");

    // Direct commit without PR
    fs.writeFileSync(path.join(repo.dir, "f3.txt"), "3\n");
    repo.git("add", "f3.txt");
    repo.git("commit", "-m", "perf(images): reduce thumbnail payload size");

    // Maintenance commit
    fs.writeFileSync(path.join(repo.dir, "f4.txt"), "4\n");
    repo.git("add", "f4.txt");
    repo.git("commit", "-m", "fix(ci): stabilize deployment retry delay");

    // Duplicate PR title via API on top commit (should dedupe by PR number)
    fs.writeFileSync(path.join(repo.dir, "f5.txt"), "5\n");
    repo.git("add", "f5.txt");
    repo.git("commit", "-m", "chore(deps): update vite patch (#12)");
    const headSha = repo.git("rev-parse", "HEAD");

    // Extra direct commit with same PR #10 via API (should dedupe)
    const multiResult = await collectChanges({
      previousSha: baseSha,
      currentSha: headSha,
      ownerRepo: "infyramy/studio-name.sesifoto.my",
      githubToken: "ghs_test",
      cwd: repo.dir,
      fetchImpl: async (url) => {
        if (url.includes(`/commits/${pr10Merge}/pulls`)) {
          return mockJsonResponse([
            {
              number: 10,
              title: "feat(bookings): show delivered photos & <secure> link",
              merged_at: "2026-12-28T11:59:12Z",
            },
          ]);
        }
        return mockJsonResponse([]);
      },
    });
    assert.equal(multiResult.status, "ok");
    assert.equal(multiResult.items.length, 5);

    const rendered = buildTelegramMessage({
      repo: "studio-name.sesifoto.my",
      environment: "production",
      deployResult: "success",
      currentSha: headSha,
      previousSha: baseSha,
      releaseId: `${headSha}-52290251125-1`,
      runUrl: "https://github.com/infyramy/studio-name.sesifoto.my/actions/runs/52290251125",
      timestamp: FIXED_NOW,
      changeResult: multiResult,
    });
    assert.ok(rendered.includes("&amp; &lt;secure&gt; link"), "must HTML-escape PR title");
    assert.ok(rendered.includes("(PR #10)"), "must attach PR number");
    assert.ok(rendered.includes("(PR #11)"), "must extract squash PR number");
    assert.ok(rendered.includes(`<code>${baseSha.slice(0, 7)}</code> → <code>${headSha.slice(0, 7)}</code>`));
    assert.ok(rendered.length <= MAX_TELEGRAM_LENGTH);

    // Same-SHA redeployment -> must NOT repeat changes
    const sameShaResult = await collectChanges({
      previousSha: headSha,
      currentSha: headSha,
      ownerRepo: "infyramy/studio-name.sesifoto.my",
      cwd: repo.dir,
      githubToken: "ghs_test",
      fetchImpl: async () => {
        throw new Error("Should not call API for same SHA");
      },
    });
    assert.equal(sameShaResult.status, "same_sha");
    const sameMsg = buildTelegramMessage({
      repo: "studio-name.sesifoto.my",
      environment: "production",
      deployResult: "success",
      currentSha: headSha,
      previousSha: headSha,
      releaseId: `${headSha}-52290251199-1`,
      runUrl: "https://github.com/infyramy/studio-name.sesifoto.my/actions/runs/52290251199",
      timestamp: FIXED_NOW,
      changeResult: sameShaResult,
    });
    assert.ok(sameMsg.includes("no new code changes"));
    assert.ok(!sameMsg.includes("PR #10"));

    // Diverged history -> neutral fallback
    const divergedResult = await collectChanges({
      previousSha: SHA_4, // does not exist in repo
      currentSha: headSha,
      ownerRepo: "infyramy/studio-name.sesifoto.my",
      cwd: repo.dir,
      githubToken: "ghs_test",
      fetchImpl: async () => mockJsonResponse([]),
    });
    assert.equal(divergedResult.status, "unavailable");

    // 6. Merge commit fallback when /pulls API returns 403
    const fallbackResult = await collectChanges({
      previousSha: baseSha,
      currentSha: pr10Merge,
      ownerRepo: "infyramy/studio-name.sesifoto.my",
      cwd: repo.dir,
      githubToken: "ghs_test",
      fetchImpl: async () => mockJsonResponse({ message: "Forbidden" }, 403),
    });
    assert.equal(fallbackResult.status, "ok");
    assert.equal(fallbackResult.items.length, 1);
    assert.equal(fallbackResult.items[0].prNumber, 10);
    assert.equal(fallbackResult.items[0].category, "Added");
  } finally {
    repo.cleanup();
  }

  // 7. Bullet cap (>5 items collapses overflow cleanly, especially Maintenance)
  {
    const manyItems = [
      { category: "Added", text: "One", prNumber: 1 },
      { category: "Improved", text: "Two", prNumber: 2 },
      { category: "Fixed", text: "Three", prNumber: 3 },
      { category: "Fixed", text: "Four", prNumber: 4 },
      { category: "Maintenance", text: "Bump A", prNumber: 5 },
      { category: "Maintenance", text: "Bump B", prNumber: 6 },
    ];
    const bullets = formatChangesBullets(manyItems, 5);
    assert.equal(bullets.length, 5);
    assert.ok(bullets[4].includes("2 internal updates (PR #5, PR #6)"));
  }

  // Helper to verify Telegram HTML markup has balanced tags and no truncated entities
  function assertValidTelegramHtml(html) {
    const stack = [];
    const tagRe = /<\/?([a-zA-Z]+)(?:\s[^>]*)?>/g;
    let m;
    while ((m = tagRe.exec(html)) !== null) {
      const full = m[0];
      const tag = m[1].toLowerCase();
      assert.ok(["b", "code", "a"].includes(tag), `Unexpected tag <${tag}> in: ${html}`);
      if (full.startsWith("</")) {
        assert.equal(stack.pop(), tag, `Mismatched closing tag ${full} in: ${html}`);
      } else {
        stack.push(tag);
      }
    }
    assert.deepEqual(stack, [], `Unclosed tags ${JSON.stringify(stack)} in: ${html}`);
    // Ensure no unescaped '<' or '>' outside valid tags
    const textOnly = html.replace(tagRe, "");
    assert.ok(!textOnly.includes("<") && !textOnly.includes(">"), `Unescaped angle bracket in: ${textOnly}`);
    // Ensure no truncated HTML entity
    assert.ok(!/&(?!(?:amp|lt|gt|quot|#39);)/.test(textOnly), `Invalid/truncated entity in: ${textOnly}`);
  }

  // 8. Truncation enforces MAX_TELEGRAM_LENGTH strictly and preserves valid HTML markup
  {
    const hugeItems = Array.from({ length: 12 }, (_, i) => ({
      category: "Added",
      text: `Very long <description> & "details" 'quote' ${"x".repeat(130)}`,
      prNumber: i + 1,
    }));
    for (const limit of [3800, 550, 320, 120]) {
      const msg = buildTelegramMessage({
        repo: "studio-name.sesifoto.my",
        environment: "production",
        deployResult: "success",
        currentSha: SHA_2,
        previousSha: SHA_1,
        releaseId: `${SHA_2}-1-1`,
        runUrl: "https://github.com/infyramy/studio-name.sesifoto.my/actions/runs/1",
        timestamp: FIXED_NOW,
        changeResult: { status: "ok", items: hugeItems },
        maxLength: limit,
      });
      assert.ok(msg.length <= limit, `Expected <= ${limit}, got ${msg.length}`);
      assertValidTelegramHtml(msg);
    }

    // Extreme entity expansion (140 '<' characters)
    const entityHeavyItems = Array.from({ length: 6 }, (_, i) => ({
      category: "Fixed",
      text: `${"<".repeat(140)}`,
      prNumber: i + 1,
    }));
    const entityMsg = buildTelegramMessage({
      repo: "studio-name.sesifoto.my",
      environment: "production",
      deployResult: "success",
      currentSha: SHA_2,
      previousSha: SHA_1,
      releaseId: `${SHA_2}-2-1`,
      runUrl: "https://github.com/infyramy/studio-name.sesifoto.my/actions/runs/2",
      timestamp: FIXED_NOW,
      changeResult: { status: "ok", items: entityHeavyItems },
    });
    assert.ok(entityMsg.length <= MAX_TELEGRAM_LENGTH);
    assertValidTelegramHtml(entityMsg);
  }

  // 9. Empty Telegram secrets -> skipped safely with zero network calls
  {
    let called = false;
    const warnings = [];
    const res = await runNotification({
      env: { TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", DEPLOY_RESULT: "success" },
      fetchImpl: async () => {
        called = true;
        throw new Error("Should not call fetch");
      },
      logger: { warn: (m) => warnings.push(m), log: () => {} },
    });
    assert.equal(called, false);
    assert.equal(res.skipped, true);
    assert.equal(res.sent, false);
    assert.equal(warnings.length, 1);
  }

  // 10. Telegram API error -> non-blocking, redacts bot token
  {
    const res = await sendTelegramHtml({
      botToken: FAKE_TOKEN,
      chatId: FAKE_CHAT,
      htmlText: "<b>Test</b>",
      fetchImpl: async () =>
        mockJsonResponse(
          { ok: false, description: `Bad Request for bot${FAKE_TOKEN}` },
          400
        ),
    });
    assert.equal(res.sent, false);
    assert.equal(res.skipped, false);
    assert.ok(!res.reason.includes(FAKE_TOKEN), "bot token must be redacted");
  }

  // 11. Failed, cancelled, skipped deployments never include What's Changed
  for (const outcome of ["failure", "cancelled", "skipped"]) {
    let postedBody = null;
    const res = await runNotification({
      env: {
        TELEGRAM_BOT_TOKEN: FAKE_TOKEN,
        TELEGRAM_CHAT_ID: FAKE_CHAT,
        GITHUB_REPOSITORY: "infyramy/studio-name.sesifoto.my",
        DEPLOY_RESULT: outcome,
        COMMIT_SHA: SHA_2,
        RELEASE_ID: `${SHA_2}-999-1`,
        GITHUB_RUN_ID: "999",
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_TOKEN: "ghs_test",
      },
      now: FIXED_NOW,
      fetchImpl: async (url, init) => {
        if (url.includes("api.github.com")) {
          throw new Error("Should not query GitHub history for non-success deploy");
        }
        postedBody = JSON.parse(init.body);
        return mockJsonResponse({ ok: true, result: { message_id: 77 } });
      },
      logger: { warn: () => {}, log: () => {} },
    });
    assert.equal(res.sent, true);
    assert.equal(postedBody.parse_mode, "HTML");
    assert.equal(postedBody.disable_web_page_preview, true);
    assert.ok(!postedBody.text.includes("What's Changed"));
    assert.ok(!postedBody.text.includes("SUCCESS"), `Non-success (${outcome}) must never contain SUCCESS`);
    const expectedBadge = outcome === "failure" ? "FAILED" : outcome.toUpperCase();
    assert.ok(postedBody.text.includes(expectedBadge));
    assert.ok(postedBody.text.includes("actions/runs/999"));
    assertValidTelegramHtml(postedBody.text);
  }

  // 12. Rerun of an already-successful run (run_attempt=2, attempt 1 succeeded) emits neutral same-SHA redeploy notice
  {
    const repo2 = makeTempGitRepo();
    try {
      fs.writeFileSync(path.join(repo2.dir, "r.txt"), "1\n");
      repo2.git("add", "r.txt");
      repo2.git("commit", "-m", "feat(booking): initial feature");
      const shaPrev = repo2.git("rev-parse", "HEAD");
      fs.writeFileSync(path.join(repo2.dir, "r.txt"), "2\n");
      repo2.git("add", "r.txt");
      repo2.git("commit", "-m", 'Revert "feat(booking): initial feature"');
      const shaCurr = repo2.git("rev-parse", "HEAD");

      // 12a. Rerunning an already-succeeded run (attempt 1 had verify-and-deploy: success) -> same-SHA notice, no repeat
      let postedRerunSuccess = null;
      const resRerunSuccess = await runNotification({
        env: {
          TELEGRAM_BOT_TOKEN: FAKE_TOKEN,
          TELEGRAM_CHAT_ID: FAKE_CHAT,
          GITHUB_REPOSITORY: "infyramy/studio-name.sesifoto.my",
          DEPLOY_RESULT: "success",
          COMMIT_SHA: shaCurr,
          RELEASE_ID: `${shaCurr}-500-2`,
          GITHUB_RUN_ID: "500",
          GITHUB_RUN_ATTEMPT: "2",
          GITHUB_SERVER_URL: "https://github.com",
          GITHUB_TOKEN: "ghs_test",
        },
        cwd: repo2.dir,
        now: FIXED_NOW,
        fetchImpl: async (url, init) => {
          if (url.includes("/runs/500/attempts/1/jobs")) {
            return mockJsonResponse({
              jobs: [{ name: "verify-and-deploy", status: "completed", conclusion: "success" }],
            });
          }
          if (url.includes("api.telegram.org")) {
            postedRerunSuccess = JSON.parse(init.body);
            return mockJsonResponse({ ok: true, result: { message_id: 88 } });
          }
          throw new Error(`Unexpected API call during successful rerun: ${url}`);
        },
        logger: { warn: () => {}, log: () => {} },
      });
      assert.equal(resRerunSuccess.sent, true);
      assert.equal(resRerunSuccess.changeResult.status, "same_sha");
      assert.ok(postedRerunSuccess.text.includes("no new code changes"));
      assert.ok(!postedRerunSuccess.text.includes("Reverted:"));

      // 12b. Rerunning a previously FAILED run (attempt 1 failed) -> resolves shaPrev and summarizes shaCurr revert commit
      let postedRerunFailed = null;
      const resRerunFailed = await runNotification({
        env: {
          TELEGRAM_BOT_TOKEN: FAKE_TOKEN,
          TELEGRAM_CHAT_ID: FAKE_CHAT,
          GITHUB_REPOSITORY: "infyramy/studio-name.sesifoto.my",
          DEPLOY_RESULT: "success",
          COMMIT_SHA: shaCurr,
          RELEASE_ID: `${shaCurr}-501-2`,
          GITHUB_RUN_ID: "501",
          GITHUB_RUN_ATTEMPT: "2",
          GITHUB_SERVER_URL: "https://github.com",
          GITHUB_TOKEN: "ghs_test",
        },
        cwd: repo2.dir,
        now: FIXED_NOW,
        fetchImpl: async (url, init) => {
          if (url.includes("/runs/501/attempts/1/jobs")) {
            return mockJsonResponse({
              jobs: [{ name: "verify-and-deploy", status: "completed", conclusion: "failure" }],
            });
          }
          if (url.includes("/actions/workflows/deploy-production.yml/runs?")) {
            return mockJsonResponse({
              workflow_runs: [
                { id: 499, event: "push", head_branch: "main", conclusion: "success", head_sha: shaPrev },
              ],
            });
          }
          if (url.includes("/runs/499/jobs")) {
            return mockJsonResponse({
              jobs: [{ name: "verify-and-deploy", status: "completed", conclusion: "success" }],
            });
          }
          if (url.includes(`/commits/${shaCurr}/pulls`)) {
            return mockJsonResponse([]);
          }
          if (url.includes("api.telegram.org")) {
            postedRerunFailed = JSON.parse(init.body);
            return mockJsonResponse({ ok: true, result: { message_id: 89 } });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
        logger: { warn: () => {}, log: () => {} },
      });
      assert.equal(resRerunFailed.sent, true);
      assert.equal(resRerunFailed.changeResult.status, "ok");
      assert.ok(postedRerunFailed.text.includes("Reverted:"));
      assert.ok(!postedRerunFailed.text.includes("<b>Added:</b>"));
      assertValidTelegramHtml(postedRerunFailed.text);

      // 12c. Rerun with 403 on attempts API -> fail closed to neutral unavailable fallback (never guesses HEAD~1)
      let postedRerunForbidden = null;
      const resRerunForbidden = await runNotification({
        env: {
          TELEGRAM_BOT_TOKEN: FAKE_TOKEN,
          TELEGRAM_CHAT_ID: FAKE_CHAT,
          GITHUB_REPOSITORY: "infyramy/studio-name.sesifoto.my",
          DEPLOY_RESULT: "success",
          COMMIT_SHA: shaCurr,
          RELEASE_ID: `${shaCurr}-502-2`,
          GITHUB_RUN_ID: "502",
          GITHUB_RUN_ATTEMPT: "2",
          GITHUB_SERVER_URL: "https://github.com",
          GITHUB_TOKEN: "ghs_test",
        },
        cwd: repo2.dir,
        now: FIXED_NOW,
        fetchImpl: async (url, init) => {
          if (url.includes("/attempts/")) {
            return mockJsonResponse({ message: "Forbidden" }, 403);
          }
          if (url.includes("api.telegram.org")) {
            postedRerunForbidden = JSON.parse(init.body);
            return mockJsonResponse({ ok: true, result: { message_id: 90 } });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
        logger: { warn: () => {}, log: () => {} },
      });
      assert.equal(resRerunForbidden.sent, true);
      assert.equal(resRerunForbidden.changeResult.status, "no_baseline");
      assert.ok(postedRerunForbidden.text.includes("Change summary unavailable"));
      assertValidTelegramHtml(postedRerunForbidden.text);
    } finally {
      repo2.cleanup();
    }
  }

  console.log("ALL notify-telegram tests passed (12/12 suites).");

  // Print sample formatted messages for visual verification
  console.log("\n=== SAMPLE SUCCESS MESSAGE ===");
  console.log(
    buildTelegramMessage({
      repo: "studio-name.sesifoto.my",
      environment: "production",
      deployResult: "success",
      currentSha: "62b9f4bf42b5d9885db93c1aa859a5099ff23c75",
      previousSha: "54e0320f2007018fe8f9ed88be63962dcfb96cf8",
      releaseId: "62b9f4bf42b5d9885db93c1aa859a5099ff23c75-52290251125-1",
      runUrl: "https://github.com/infyramy/studio-name.sesifoto.my/actions/runs/52290251125",
      timestamp: FIXED_NOW,
      changeResult: {
        status: "ok",
        items: [
          classifyChange("feat(bookings): show delivered photos in booking lookup"),
        ].map((item) => ({ ...item, prNumber: 5 })),
      },
    })
  );

  console.log("\n=== SAMPLE FAILURE MESSAGE ===");
  console.log(
    buildTelegramMessage({
      repo: "studio-name.sesifoto.my",
      environment: "production",
      deployResult: "failure",
      currentSha: "2489ce930412d68227e1c4d56fb1b154d7574b66",
      previousSha: null,
      releaseId: "2489ce930412d68227e1c4d56fb1b154d7574b66-49257122525-1",
      runUrl: "https://github.com/infyramy/studio-name.sesifoto.my/actions/runs/49257122525",
      timestamp: FIXED_NOW,
      changeResult: { status: "skipped", items: [] },
    })
  );
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
