// A Markdown preview that shows what changed: both versions are rendered by Pierre, the rendered blocks are compared,
// and the new rendering comes back with the changes marked. Added and changed parts carry data-change="added"; removed
// ones are put back in place with data-change="removed". Inside a list, a table or a quote that changed, the items,
// rows and blocks are compared in turn, so one edited bullet or row is marked rather than the whole list or table.
//
// Only the rendered output is compared, never the Markdown source, so there is no Markdown parsing here, and a change
// that renders the same (re-wrapping a paragraph, `*a*` to `_a_`) marks nothing. Code blocks and diagrams compare by
// their language and source, not their highlighted or drawn markup.
import { diffLines } from "@pierre/patches";
import { createHtmlRenderer } from "@pierre/words/html";

/** Pierre's HTML for a Markdown source, with the same options a preview uses. */
export function renderMarkdown(source, options) {
  const renderer = createHtmlRenderer(options);
  try {
    return renderer.render(source, false).html;
  } finally {
    renderer.dispose();
  }
}

/**
 * The new version's rendering with its changes from the old one marked. `groups` counts the runs of changes, in
 * document order: the first element of each run carries data-change-group="<index>", for moving between them.
 *
 * Long stretches of unchanged top-level blocks are folded, as a diff folds unchanged lines: each change keeps
 * `context` blocks either side and the nearest heading above it, and every other run of at least `minFold` blocks is
 * hidden (data-folded="<run>") behind a button (data-fold="<run>", with data-count) placed where the run starts.
 * `folds` counts them. A document with no change folds nothing.
 */
export function richDiff(oldSource, newSource, options, { context = 1, minFold = 3 } = {}) {
  const before = parse(renderMarkdown(oldSource, options));
  const after = parse(renderMarkdown(newSource, options));
  const root = document.createElement("div");
  merge(blocksOf(before), blocksOf(after), root, 0);
  const folds = fold(root, context, minFold);
  const groups = numberGroups(root);
  return { html: root.innerHTML, groups, folds };
}

function parse(html) {
  const template = document.createElement("template");
  template.innerHTML = html;
  return template.content;
}

const blocksOf = (parent) => [...parent.children];

// FNV-1a with the length: a short key for a block, so long documents compare as short lines.
function hash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return `${(h >>> 0).toString(36)}.${text.length}`;
}

const CODE_BLOCK = '[data-markdown="code-block"]';

function codeSource(block) {
  const source = block.dataset.code ?? block.querySelector("pre code")?.textContent ?? block.textContent;
  return `${block.dataset.language ?? ""}\n${source}`;
}

// What a block looks like rendered, as a key: its HTML with runs of white space as one space (they render the same),
// code blocks and diagrams by their source (their markup carries theme colours and drawing ids), and without the
// numbering this module adds to list items.
function keyOf(node) {
  const copy = node.cloneNode(true);
  const holder = document.createElement("div");
  holder.append(copy);
  for (const block of holder.querySelectorAll(CODE_BLOCK)) block.replaceWith(`\u0000code ${hash(codeSource(block))}\u0000`);
  for (const item of holder.querySelectorAll("[data-rich-number]")) item.removeAttribute("data-rich-number");
  return hash(holder.innerHTML.replace(/\s+/g, " "));
}

/** Old and new nodes in order, each with what happened to it: equal (new node kept), removed or added. */
function compare(olds, news) {
  if (olds.length === 0) return news.map((node) => ({ kind: "added", node }));
  if (news.length === 0) return olds.map((node) => ({ kind: "removed", node }));
  const lines = (nodes) => `${nodes.map(keyOf).join("\n")}\n`;
  const ops = [];
  let o = 0;
  let n = 0;
  for (const part of diffLines(lines(olds), lines(news))) {
    for (let k = 0; k < part.count; k++) {
      if (part.added) ops.push({ kind: "added", node: news[n++] });
      else if (part.removed) ops.push({ kind: "removed", node: olds[o++] });
      else {
        ops.push({ kind: "equal", node: news[n++] });
        o++;
      }
    }
  }
  return ops;
}

function merge(olds, news, into, depth) {
  const ops = compare(olds, news);
  for (let k = 0; k < ops.length; k++) {
    if (ops[k].kind === "equal") {
      into.append(ops[k].node.cloneNode(true));
      continue;
    }
    const removed = [];
    const added = [];
    for (; k < ops.length && ops[k].kind !== "equal"; k++) (ops[k].kind === "removed" ? removed : added).push(ops[k].node);
    k--;
    pair(removed, added, into, depth);
  }
}

// A run of changes: a removed list, table or quote with an added one of the same kind is compared inside; everything
// else is removed or added whole, in source order (what was removed just before what replaced it).
function pair(removed, added, into, depth) {
  let r = 0;
  let a = 0;
  while (r < removed.length || a < added.length) {
    const old = removed[r];
    const now = added[a];
    if (old && now && depth < 4 && sameContainer(old, now)) {
      into.append(mergeContainer(old, now, depth + 1));
      r++;
      a++;
    } else if (old && !added.slice(a).some((node) => depth < 4 && sameContainer(old, node))) {
      into.append(mark(old.cloneNode(true), "removed"));
      r++;
    } else if (now) {
      into.append(mark(now.cloneNode(true), "added"));
      a++;
    } else {
      into.append(mark(old.cloneNode(true), "removed"));
      r++;
    }
  }
}

const CONTAINERS = new Set(["UL", "OL", "BLOCKQUOTE", "SECTION", "TABLE"]);

function sameContainer(old, now) {
  if (old.tagName !== now.tagName || !CONTAINERS.has(now.tagName)) return false;
  // A table with other columns is another table.
  if (now.tagName === "TABLE") {
    const head = (table) => table.querySelector(":scope > thead");
    return Boolean(head(old) && head(now)) && keyOf(head(old)) === keyOf(head(now));
  }
  return true;
}

function mergeContainer(old, now, depth) {
  const shell = now.cloneNode(false);
  if (now.tagName === "TABLE") {
    shell.append(now.querySelector(":scope > thead").cloneNode(true));
    const body = (table) => table.querySelector(":scope > tbody");
    const bodyShell = body(now)?.cloneNode(false) ?? document.createElement("tbody");
    merge(body(old) ? blocksOf(body(old)) : [], body(now) ? blocksOf(body(now)) : [], bodyShell, depth);
    shell.append(bodyShell);
    return shell;
  }
  if (now.tagName === "OL") {
    // Each item keeps its own number: the new ones as they are now, a removed one as it was, so putting a removed item
    // back in place doesn't shift the numbers after it.
    number(old);
    number(now);
  }
  merge(blocksOf(old), blocksOf(now), shell, depth);
  if (now.tagName === "OL") {
    for (const item of shell.children) {
      item.setAttribute("value", item.dataset.richNumber);
      item.removeAttribute("data-rich-number");
    }
  }
  return shell;
}

function number(list) {
  const start = Number(list.getAttribute("start") ?? 1);
  [...list.children].forEach((item, i) => item.setAttribute("data-rich-number", String(start + i)));
}

function mark(node, kind) {
  node.setAttribute("data-change", kind);
  return node;
}

const HEADING = /^H[1-6]$/;
const changed = (node) => node.hasAttribute("data-change") || node.querySelector("[data-change]") !== null;

// Which top-level blocks stay in view: every changed one, `context` blocks either side of it, and the nearest heading
// above it, so a change is read with what surrounds it and where it sits. The rest is folded in runs.
function fold(root, context, minFold) {
  const blocks = blocksOf(root);
  const shown = blocks.map(changed);
  if (!shown.includes(true)) return 0;
  blocks.forEach((block, i) => {
    if (!changed(block)) return;
    for (let k = Math.max(0, i - context); k <= Math.min(blocks.length - 1, i + context); k++) shown[k] = true;
    for (let k = i - 1; k >= 0; k--) {
      if (HEADING.test(blocks[k].tagName)) {
        shown[k] = true;
        break;
      }
    }
  });
  let folds = 0;
  for (let i = 0; i < blocks.length; ) {
    if (shown[i]) {
      i++;
      continue;
    }
    let end = i;
    while (end < blocks.length && !shown[end]) end++;
    if (end - i >= minFold) {
      const id = String(folds++);
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.fold = id;
      button.dataset.count = String(end - i);
      button.textContent = `${end - i} unchanged ${end - i === 1 ? "block" : "blocks"}`;
      button.setAttribute("aria-label", `Show ${end - i} unchanged blocks`);
      blocks[i].before(button);
      for (let k = i; k < end; k++) blocks[k].dataset.folded = id;
    }
    i = end;
  }
  return folds;
}

// Runs of marked siblings are one change each; the first of each run is numbered, in document order.
function numberGroups(root) {
  let groups = 0;
  for (const node of root.querySelectorAll("[data-change]")) {
    if (node.previousElementSibling?.hasAttribute("data-change")) continue;
    node.setAttribute("data-change-group", String(groups++));
  }
  return groups;
}
