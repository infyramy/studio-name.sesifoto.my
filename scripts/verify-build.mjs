import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const isLegacy = args.includes("--legacy");
const positional = args.filter((a) => a !== "--legacy");
const root = path.resolve(positional[0] || "dist");
const expectedBuildId = process.env.BUILD_ID;

const SENSITIVE_BASENAME_RE =
  /^(\.env(\..+)?|\.git(ignore|modules|attributes)?|yarn\.lock|pnpm-lock\.yaml|package-lock\.json|.*\.(pem|key|p12|pfx))$/i;

function fail(message) {
  console.error(`[VERIFY] FAILED: ${message}`);
  process.exit(1);
}

function assertNoSymlinkComponents(targetPath) {
  const rel = path.relative(root, targetPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    fail(`Invalid file path: ${targetPath}`);
  }
  let current = root;
  if (fs.lstatSync(current).isSymbolicLink()) {
    fail(`Unexpected symlink root: ${current}`);
  }
  if (!rel) return;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) {
      fail(`Unexpected symlink: ${current}`);
    }
  }
}

function scanBuildTree(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).split(path.sep).join("/");
    const lstat = fs.lstatSync(full);
    if (lstat.isSymbolicLink()) {
      fail(`Unexpected symlink in build: ${rel}`);
    }
    if (SENSITIVE_BASENAME_RE.test(entry.name)) {
      fail(`Sensitive or unexpected file in build: ${rel}`);
    }
    if (lstat.isDirectory()) {
      scanBuildTree(full);
    } else if (!lstat.isFile()) {
      fail(`Non-regular file in build: ${rel}`);
    }
  }
}

function requireFile(relativePath) {
  const cleanRel = relativePath.replace(/^\/+/, "");
  const file = path.resolve(root, cleanRel);

  if (!file.startsWith(root + path.sep)) {
    fail(`Invalid file path: ${relativePath}`);
  }

  assertNoSymlinkComponents(file);

  if (!fs.existsSync(file)) {
    fail(`Missing file: ${relativePath}`);
  }

  const stat = fs.lstatSync(file);

  if (stat.isSymbolicLink() || !stat.isFile()) {
    fail(`Invalid file: ${relativePath}`);
  }

  const isCss = path.extname(file).toLowerCase() === ".css";

  if (stat.size === 0 && !isCss) {
    fail(`Empty file: ${relativePath}`);
  }

  if (stat.size === 0 && isCss) {
    console.warn(`[VERIFY] Empty CSS asset: ${relativePath}`);
  }

  return file;
}

function readJson(relativePath) {
  const file = requireFile(relativePath);

  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    fail(`Invalid JSON: ${relativePath}`);
  }
}

console.log(`[VERIFY] Checking build (${isLegacy ? "legacy" : "strict"}): ${root}`);

if (
  !fs.existsSync(root) ||
  fs.lstatSync(root).isSymbolicLink() ||
  !fs.lstatSync(root).isDirectory()
) {
  fail(`Invalid build root: ${root}`);
}

scanBuildTree(root);

const requiredFiles = [
  "index.html",
  "version.json",
  "manifest.webmanifest",
  "registerSW.js",
  "sw.js",
];

if (!isLegacy) {
  requiredFiles.push(".vite/manifest.json");
}

for (const file of requiredFiles) {
  requireFile(file);
}

const version = readJson("version.json");

if (!expectedBuildId) {
  fail("BUILD_ID environment variable is required");
}

if (version.buildId !== expectedBuildId) {
  fail("Build ID mismatch");
}

if (!version.builtAt || Number.isNaN(Date.parse(version.builtAt))) {
  fail("Invalid build timestamp");
}

// Validate index.html local asset references
const indexHtml = fs.readFileSync(requireFile("index.html"), "utf8");
const htmlRefs = [...indexHtml.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map(
  (m) => m[1],
);
if (htmlRefs.length === 0) {
  fail("index.html contains no local asset references");
}
for (const ref of htmlRefs) {
  if (isLegacy && ref === "/favicon.png" && !fs.existsSync(path.join(root, "favicon.png"))) {
    console.warn("[VERIFY] Legacy build missing /favicon.png (allowed in --legacy mode)");
    continue;
  }
  requireFile(ref);
}

// Validate PWA manifest icons
const webManifest = readJson("manifest.webmanifest");
if (!Array.isArray(webManifest.icons) || webManifest.icons.length === 0) {
  fail("manifest.webmanifest contains no icons");
}
for (const icon of webManifest.icons) {
  if (!icon?.src) {
    fail("manifest.webmanifest icon missing src");
  }
  requireFile(icon.src);
}

// Validate Vite manifest entries and dependencies (required in strict mode)
let manifestEntryCount = 0;
const verifiedAssets = new Set();

if (!isLegacy || fs.existsSync(path.join(root, ".vite/manifest.json"))) {
  const manifest = readJson(".vite/manifest.json");
  const entries = Object.entries(manifest);
  manifestEntryCount = entries.length;

  if (entries.length === 0) {
    fail("Vite manifest is empty");
  }

  if (!entries.some(([, entry]) => entry.isEntry)) {
    fail("No application entry found in Vite manifest");
  }

  for (const [key, entry] of entries) {
    if (!entry.file) {
      fail(`Missing output file for manifest entry: ${key}`);
    }

    const files = [
      entry.file,
      ...(entry.css || []),
      ...(entry.assets || []),
    ];

    for (const file of files) {
      requireFile(file);
      verifiedAssets.add(file);
    }

    const imports = [
      ...(entry.imports || []),
      ...(entry.dynamicImports || []),
    ];

    for (const dependency of imports) {
      if (!Object.hasOwn(manifest, dependency)) {
        fail(`Missing manifest dependency: ${dependency}`);
      }
    }
  }
}

// Validate sw.js Workbox dependencies and precache references
const swContent = fs.readFileSync(requireFile("sw.js"), "utf8");
const workboxDeps = new Set();

for (const match of swContent.matchAll(/define\(\[([^\]]+)\]/g)) {
  for (const item of match[1].matchAll(/["']([^"']+)["']/g)) {
    const dep = item[1].replace(/^\.\//, "");
    const depFile = dep.endsWith(".js") ? dep : `${dep}.js`;
    workboxDeps.add(depFile);
  }
}

for (const match of swContent.matchAll(/importScripts\(([^)]+)\)/g)) {
  for (const item of match[1].matchAll(/["']([^"']+)["']/g)) {
    workboxDeps.add(item[1].replace(/^\.\//, ""));
  }
}

if (workboxDeps.size === 0) {
  fail("No Workbox dependency referenced in sw.js");
}

for (const dep of workboxDeps) {
  requireFile(dep);
}

const precacheUrls = [...swContent.matchAll(/url:\s*"([^"]+)"/g)].map(
  (m) => m[1],
);

if (precacheUrls.length === 0) {
  fail("No Workbox precache entries found in sw.js");
}

for (const url of precacheUrls) {
  requireFile(url);
}

console.log(`[VERIFY] Build ID: ${version.buildId}`);
console.log(`[VERIFY] Manifest entries: ${manifestEntryCount}`);
console.log(`[VERIFY] Verified assets: ${verifiedAssets.size}`);
console.log(`[VERIFY] Workbox dependencies: ${workboxDeps.size}`);
console.log(`[VERIFY] Precache entries: ${precacheUrls.length}`);
console.log("[VERIFY] Production build validation passed");
