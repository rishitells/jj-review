// Makes the README's screenshots, in light and dark, from a demo repository built here: a small made-up weather CLI
// with a few described changes. Run it again when the page changes:
//
//   node scripts/screenshots.mjs
//
// It needs jj, Python and the packages (`npm ci`); the images go to docs/screenshots/.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "docs", "screenshots");
const SCRATCH = mkdtempSync(join(tmpdir(), "jj-review-demo-"));
const REPO = join(SCRATCH, "breeze"); // the page names the repository after its folder
const PORT = 10099; // just below the workspace ports, so a running review is never in the way

const jj = (...args) =>
  execFileSync("jj", ["--no-pager", "--color=never", ...args], { cwd: REPO, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const write = (path, text) => {
  mkdirSync(dirname(join(REPO, path)), { recursive: true });
  writeFileSync(join(REPO, path), text.replace(/^\n/, ""));
};

// ---------------------------------------------------------------- the demo repository

function buildRepository() {
  mkdirSync(REPO);
  jj("git", "init");
  jj("config", "set", "--repo", "user.name", "Demo");
  jj("config", "set", "--repo", "user.email", "demo@example.com");

  write("package.json", `
{
  "name": "breeze",
  "version": "0.3.0",
  "type": "module",
  "bin": { "breeze": "dist/cli.js" }
}
`);
  write("src/forecast.ts", `
export type Forecast = { place: string; temperature: number; summary: string };

const API = "https://api.example.com/v1/forecast";

/** Today's forecast for a place, straight from the weather service. */
export async function forecast(place: string): Promise<Forecast> {
  const response = await fetch(\`\${API}?q=\${encodeURIComponent(place)}\`);
  if (!response.ok) throw new Error(\`No forecast for \${place}: \${response.status}\`);
  const body = await response.json();
  return { place, temperature: body.temp, summary: body.summary };
}
`);
  write("src/cli.ts", `
#!/usr/bin/env node
import { forecast } from "./forecast.js";

const place = process.argv[2];
if (!place) {
  console.error("usage: breeze <place>");
  process.exit(1);
}

const today = await forecast(place);
console.log(\`\${today.place}: \${today.temperature}°C, \${today.summary}\`);
`);
  write("README.md", `
# breeze

Today's weather in your terminal.

    breeze Lisbon
`);
  write("docs/design.md", `
# Design

breeze asks the weather service for a forecast each time it runs, and prints one line.

## Goals

- One command, one line of output
- Works offline with the last answer
- No configuration file

## Requests

| Call | When | Limit |
|---|---|---|
| Forecast | Every run | 60 a minute |
| Places | On a typo | 10 a minute |

Answers are not stored anywhere yet.
`);
  jj("describe", "-m", "breeze: a forecast for a place, in one line");
  jj("bookmark", "create", "main", "-r", "@");

  jj("new", "-m", "forecast: keep answers for ten minutes, so a busy prompt doesn't hit the limit");
  write("src/cache.ts", `
/** Answers kept in memory for a while, keyed by what was asked. */
export class Cache<T> {
  private entries = new Map<string, { value: T; until: number }>();

  constructor(private readonly ttlMs: number) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry || entry.until < Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T): void {
    this.entries.set(key, { value, until: Date.now() + this.ttlMs });
  }
}
`);
  write("src/forecast.ts", `
import { Cache } from "./cache.js";

export type Forecast = { place: string; temperature: number; summary: string };

const API = "https://api.example.com/v1/forecast";
const TEN_MINUTES = 10 * 60 * 1000;
const answers = new Cache<Forecast>(TEN_MINUTES);

/** Today's forecast for a place: asked again at most every ten minutes. */
export async function forecast(place: string): Promise<Forecast> {
  const key = place.trim().toLowerCase();
  const kept = answers.get(key);
  if (kept) return kept;

  const response = await fetch(\`\${API}?q=\${encodeURIComponent(place)}\`);
  if (!response.ok) throw new Error(\`No forecast for \${place}: \${response.status}\`);
  const body = await response.json();
  const today = { place, temperature: body.temp, summary: body.summary };
  answers.set(key, today);
  return today;
}
`);

  jj("new", "-m", "docs: how answers are kept, with a diagram of a run");
  write("docs/design.md", `
# Design

breeze asks the weather service for a forecast when it has no recent answer, and prints one line.

## Goals

- One command, one line of output
- Works offline with the last answer, up to an hour old
- No configuration file

## Requests

| Call | When | Limit |
|---|---|---|
| Forecast | At most every ten minutes a place | 60 a minute |
| Places | On a typo | 10 a minute |

Answers are kept in memory for ten minutes; see [the architecture](architecture.md).
`);
  write("docs/architecture.md", `
# Architecture

A run asks the cache first, and the weather service only when the cache has nothing recent.

\`\`\`mermaid
flowchart LR
  cli["breeze Lisbon"] --> cache{"Kept answer?"}
  cache -->|"under ten minutes old"| print["Print one line"]
  cache -->|"none, or stale"| api["Weather service"]
  api --> keep["Keep the answer"]
  keep --> print
\`\`\`

| Part | File | Job |
|---|---|---|
| CLI | \`src/cli.ts\` | Reads the place, prints the line |
| Forecast | \`src/forecast.ts\` | Asks the service, through the cache |
| Cache | \`src/cache.ts\` | Keeps answers for a while |
`);

  jj("new", "-m", "cli: --units imperial prints Fahrenheit");
  write("src/cli.ts", `
#!/usr/bin/env node
import { forecast } from "./forecast.js";

const args = process.argv.slice(2);
const imperial = args.includes("--units=imperial");
const place = args.find((arg) => !arg.startsWith("--"));
if (!place) {
  console.error("usage: breeze <place> [--units=imperial]");
  process.exit(1);
}

const today = await forecast(place);
const temperature = imperial ? \`\${Math.round(today.temperature * 1.8 + 32)}°F\` : \`\${today.temperature}°C\`;
console.log(\`\${today.place}: \${temperature}, \${today.summary}\`);
`);
  jj("status");
}

// ---------------------------------------------------------------- the shots

const SHOTS = [
  {
    name: "overview",
    // The stack in the sidebar, the cache change open, its new file viewed and folded, the changed one's diff.
    async scene(page) {
      await openChange(page, "keep answers");
      await page.locator('.file[data-path="src/cache.ts"] button.viewed').click();
      await settle(page);
    },
  },
  {
    name: "markdown-changes",
    // The doc edit in Preview, its changes marked, the jumper on the first one.
    async scene(page) {
      await openChange(page, "how answers are kept");
      const file = page.locator('.file[data-path="docs/design.md"]');
      await file.scrollIntoViewIfNeeded();
      await settle(page);
      await file.locator(".jump button").nth(1).click();
      await page.evaluate(() => {
        document.querySelector("[data-change-current]")?.removeAttribute("data-change-current");
        const design = document.querySelector('.file[data-path="docs/design.md"]');
        document.querySelector(".diffs").scrollTo({ top: design.offsetTop - 16, behavior: "instant" });
      });
      await settle(page);
    },
  },
  {
    name: "diagrams",
    // A new doc in Preview: a Mermaid diagram and a table, drawn in the page's colours.
    async scene(page) {
      await openChange(page, "how answers are kept");
      // It is the change's first file, so the top of the list.
      await page.evaluate(() => document.querySelector(".diffs").scrollTo({ top: 0, behavior: "instant" }));
      await settle(page);
    },
  },
];

async function openChange(page, words) {
  await page.locator(".chain .row", { hasText: words }).click();
  await settle(page);
}

async function settle(page) {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(900);
}

async function capture() {
  const server = spawn("python3", [join(ROOT, "server", "review.py"), "-R", REPO, "--no-open"], {
    env: { ...process.env, JJ_REVIEW_PORT: String(PORT) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  await new Promise((resolve, reject) => {
    server.stderr.on("data", (chunk) => String(chunk).includes("Reviewing") && resolve());
    server.on("exit", (code) => reject(new Error(`review.py exited with ${code}`)));
  });
  const browser = await chromium.launch();
  try {
    mkdirSync(OUT, { recursive: true });
    for (const scheme of ["light", "dark"]) {
      for (const shot of SHOTS) {
        const context = await browser.newContext({ viewport: { width: 1360, height: 820 }, deviceScaleFactor: 2, colorScheme: scheme });
        // Each shot starts from the page's defaults: no remembered sizes, marks or theme.
        await context.addInitScript(() => localStorage.clear());
        const page = await context.newPage();
        await page.goto(`http://127.0.0.1:${PORT}/`);
        await settle(page);
        await shot.scene(page);
        await page.mouse.move(0, 0);
        const path = join(OUT, `${shot.name}-${scheme}.png`);
        await page.screenshot({ path });
        console.log(`  ${path.slice(ROOT.length + 1)}`);
        await context.close();
      }
    }
  } finally {
    await browser.close();
    server.kill();
  }
}

buildRepository();
console.log(`demo repository at ${REPO}`);
try {
  await capture();
} finally {
  rmSync(SCRATCH, { recursive: true, force: true });
}
