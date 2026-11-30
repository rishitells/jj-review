// Tests web/richdiff.js in a real browser (it works on the DOM): each case renders an old and a new Markdown source,
// and checks which parts come back marked, as added or removed, and how many runs of changes there are.
//
//   node tests/richdiff.mjs
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { chromium } from "playwright";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const entry = `
  import { richDiff } from "./web/richdiff.js";
  import { createMermaidPlugin } from "@pierre/words/mermaid";
  import { render } from "pele";
  const options = { plugins: { mermaid: createMermaidPlugin({ render }) } };
  window.check = (before, after) => {
    const { html, groups } = richDiff(before, after, options);
    const root = document.createElement("div");
    root.innerHTML = html;
    const marks = [...root.querySelectorAll("[data-change]")].map((el) => {
      const text = (el.dataset.code ?? el.querySelector("pre code")?.textContent ?? el.textContent).replace(/\\s+/g, " ").trim();
      return el.dataset.change + " " + el.tagName.toLowerCase() + (el.hasAttribute("value") ? "#" + el.getAttribute("value") : "") + " " + text.slice(0, 40);
    });
    const values = [...root.querySelectorAll("ol > li")].map((li) => li.getAttribute("value"));
    // Each run of changes is findable in the HTML, numbered from 0 in order.
    const starts = [...root.querySelectorAll("[data-change-group]")].map((el) => Number(el.dataset.changeGroup));
    const findable = starts.length === groups && starts.every((n, i) => n === i);
    return { groups, marks, values, findable };
  };
  window.time = (before, after) => {
    const start = performance.now();
    richDiff(before, after, options);
    return performance.now() - start;
  };
`;

const doc = (...blocks) => blocks.join("\n\n") + "\n";
const list = (items) => items.map((item) => `- ${item}`).join("\n");
const table = (rows) => ["| Unit | Tests |", "|---|---|", ...rows.map(([a, b]) => `| ${a} | ${b} |`)].join("\n");

const CASES = [
  ["the same document marks nothing", doc("# A", "Text."), doc("# A", "Text."), { groups: 0, marks: [] }],
  ["re-wrapping a paragraph marks nothing", doc("One two\nthree four."), doc("One two three\nfour."), { groups: 0, marks: [] }],
  ["emphasis written another way marks nothing", doc("An *a* here."), doc("An _a_ here."), { groups: 0, marks: [] }],
  [
    "one changed paragraph is removed then added, nothing else",
    doc("# Title", "First.", "Second.", "Third."),
    doc("# Title", "First.", "Second, edited.", "Third."),
    { groups: 1, marks: ["removed p Second.", "added p Second, edited."] },
  ],
  ["a heading added at the start", doc("Text."), doc("# New", "Text."), { groups: 1, marks: ["added h1 New"] }],
  ["a paragraph added at the end", doc("Text."), doc("Text.", "More."), { groups: 1, marks: ["added p More."] }],
  [
    "one edited item in a long list marks only that item",
    doc(list(["a", "b", "c", "d", "e"])),
    doc(list(["a", "b", "C!", "d", "e"])),
    { groups: 1, marks: ["removed li c", "added li C!"] },
  ],
  [
    "an item put first in a numbered list keeps every number right",
    doc("1. one\n2. two\n3. three"),
    doc("1. zero\n2. one\n3. two\n4. three"),
    { groups: 1, marks: ["added li#1 zero"], values: ["1", "2", "3", "4"] },
  ],
  [
    "a removed numbered item shows its old number, and the rest keep theirs",
    doc("1. one\n2. two\n3. three"),
    doc("1. one\n2. three"),
    { groups: 1, marks: ["removed li#2 two"], values: ["1", "2", "2"] },
  ],
  [
    "a numbered list starting elsewhere keeps its start",
    doc("4. four\n5. five"),
    doc("4. four\n5. FIVE"),
    { groups: 1, marks: ["removed li#5 five", "added li#5 FIVE"], values: ["4", "5", "5"] },
  ],
  [
    "a changed nested item marks its top item",
    doc("- a\n  - x\n- b"),
    doc("- a\n  - y\n- b"),
    { groups: 1, marks: ["removed li a x", "added li a y"] },
  ],
  [
    "one edited row in a table marks only that row",
    doc(table([["Unit 0", "a"], ["Unit 1", "b"], ["Unit 2", "c"]])),
    doc(table([["Unit 0", "a"], ["Unit 1", "B!"], ["Unit 2", "c"]])),
    { groups: 1, marks: ["removed tr Unit 1 b", "added tr Unit 1 B!"] },
  ],
  [
    "a row added to a table",
    doc(table([["Unit 0", "a"]])),
    doc(table([["Unit 0", "a"], ["Unit 1", "b"]])),
    { groups: 1, marks: ["added tr Unit 1 b"] },
  ],
  [
    "a table with other columns is another table",
    doc(table([["Unit 0", "a"]])),
    doc("| Unit | Tests | More |\n|---|---|---|\n| Unit 0 | a | x |"),
    { groups: 1, marks: ["removed table Unit Tests Unit 0 a", "added table Unit Tests More Unit 0 a x"] },
  ],
  [
    "a code block unchanged beside changed text stays unmarked",
    doc("Before.", "```ts\nconst a = 1;\n```"),
    doc("Before, edited.", "```ts\nconst a = 1;\n```"),
    { groups: 1, marks: ["removed p Before.", "added p Before, edited."] },
  ],
  [
    "a changed code block is removed then added",
    doc("```ts\nconst a = 1;\n```"),
    doc("```ts\nconst a = 2;\n```"),
    { groups: 1, marks: ["removed div const a = 1;", "added div const a = 2;"] },
  ],
  [
    "an unchanged diagram stays unmarked, a changed one is marked",
    doc("```mermaid\nflowchart LR\n  A --> B\n```", "```mermaid\nflowchart LR\n  C --> D\n```"),
    doc("```mermaid\nflowchart LR\n  A --> B\n```", "```mermaid\nflowchart LR\n  C --> E\n```"),
    { groups: 1, marks: ["removed div flowchart LR C --> D", "added div flowchart LR C --> E"] },
  ],
  [
    "a changed paragraph inside a quote marks only that paragraph",
    doc("> One.\n>\n> Two."),
    doc("> One.\n>\n> Two, edited."),
    { groups: 1, marks: ["removed p Two.", "added p Two, edited."] },
  ],
  [
    "a changed footnote marks only its note",
    doc("Text[^1] and[^2].", "[^1]: first", "[^2]: second"),
    doc("Text[^1] and[^2].", "[^1]: first", "[^2]: second, edited"),
    { groups: 1, marks: ["removed li#2 second ↩", "added li#2 second, edited ↩"] },
  ],
  [
    "two changes far apart are two runs",
    doc("A.", "B.", "C.", "D."),
    doc("A!", "B.", "C.", "D!"),
    { groups: 2, marks: ["removed p A.", "added p A!", "removed p D.", "added p D!"] },
  ],
  [
    "a paragraph replaced by a list, then the list compared",
    doc("Intro.", list(["a", "b"])),
    doc("Intro, edited.", list(["a", "b", "c"])),
    { groups: 2, marks: ["removed p Intro.", "added p Intro, edited.", "added li c"] },
  ],
  ["a deleted file is all removed", doc("# A", "Text."), "", { groups: 1, marks: ["removed h1 A", "removed p Text."] }],
  ["an added file is all added", "", doc("# A", "Text."), { groups: 1, marks: ["added h1 A", "added p Text."] }],
];

const bundle = await build({
  stdin: { contents: entry, resolveDir: ROOT, loader: "js" },
  bundle: true,
  format: "iife",
  write: false,
  logLevel: "silent",
});
const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent("<!doctype html><body></body>");
await page.addScriptTag({ content: bundle.outputFiles[0].text });

let failed = 0;
for (const [name, before, after, expected] of CASES) {
  const got = await page.evaluate(([b, a]) => window.check(b, a), [before, after]);
  const problems = [];
  if (got.groups !== expected.groups) problems.push(`groups ${got.groups}, expected ${expected.groups}`);
  if (!got.findable) problems.push("the runs of changes aren't numbered in the HTML");
  if (JSON.stringify(got.marks) !== JSON.stringify(expected.marks)) problems.push(`marks ${JSON.stringify(got.marks)}`);
  if (expected.values && JSON.stringify(got.values) !== JSON.stringify(expected.values))
    problems.push(`numbers ${JSON.stringify(got.values)}, expected ${JSON.stringify(expected.values)}`);
  console.log(`${problems.length ? "✗" : "✓"} ${name}${problems.length ? `\n    ${problems.join("\n    ")}` : ""}`);
  failed += problems.length ? 1 : 0;
}

// A long document with one change: the comparison stays quick.
const long = Array.from({ length: 2000 }, (_, i) => `Paragraph ${i} with a few words in it.`);
const edited = long.slice();
edited[1500] = "Paragraph 1500, edited.";
const ms = await page.evaluate(([b, a]) => window.time(b, a), [doc(...long), doc(...edited)]);
const fast = ms < 1500;
console.log(`${fast ? "✓" : "✗"} 2000 paragraphs with one change in ${Math.round(ms)} ms`);
failed += fast ? 0 : 1;

await browser.close();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
