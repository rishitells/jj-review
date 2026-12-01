import { parseDiffFromFile, resolveTheme } from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import { FileTree, useFileTree } from "@pierre/trees/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Markdown } from "@pierre/words/react";
import { createHighlightsPlugin } from "@pierre/words/highlights";
import { createMermaidPlugin } from "@pierre/words/mermaid";
import { render as renderMermaid } from "pele";
import { Group, Panel, Separator, useDefaultLayout, usePanelRef } from "react-resizable-panels";

import { richDiff } from "./richdiff.js";
import { THEME_GROUPS, THEMES, themeOf } from "./themes/themes.js";

// The page asks the review server for its data, and hears from it when jj records an operation.
let SETTINGS = null;

const GIT_STATUS = { added: "added", deleted: "deleted", modified: "modified", renamed: "renamed", copied: "added" };

// Browser storage can be missing or refuse writes (private windows, blocked site data): the page works without it.
const stored = (key, fallback) => {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
};
const store = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
};

// Viewed marks are kept per change id as { path: diff signature }: a file stays viewed until its diff changes, even
// when the change is rewritten around it.
const marksCache = new Map();
const marksKey = (changeId) => `jj-review:viewed:${SETTINGS.repo}:${changeId}`;
const marksOf = (changeId) => {
  if (!marksCache.has(changeId)) marksCache.set(changeId, stored(marksKey(changeId), {}));
  return marksCache.get(changeId);
};
const viewedIn = (change) => new Set(change.files.filter((f) => marksOf(change.change)[f.path] === f.sig).map((f) => f.path));

const editorUrl = (path, line) =>
  SETTINGS.editor.replace("{path}", encodeURI(`${SETTINGS.workspace}/${path}`).replace(/^\//, "")) +
  (line ? `:${line}` : "");

const openInEditor = (path, line) => {
  const link = document.createElement("a");
  link.href = editorUrl(path, line);
  link.click();
};

// A file's parsed diff, kept while its diff stays the same (its signature), so a live update parses only what changed.
const parsedCache = new Map();
function parsedDiff(file) {
  let parsed = parsedCache.get(file.sig);
  if (!parsed) {
    parsed = parseDiffFromFile({ name: file.oldPath ?? file.path, contents: file.old }, { name: file.path, contents: file.new });
    parsedCache.set(file.sig, parsed);
  }
  return parsed;
}

// Markdown files and Mermaid diagram files open in Preview; a diagram file previews as one diagram.
const previewKind = (path) => (/\.(md|markdown)$/i.test(path) ? "markdown" : /\.(mmd|mermaid)$/i.test(path) ? "mermaid" : null);
const previewSource = (kind, text) => (kind === "mermaid" ? `\`\`\`\`mermaid\n${text}\n\`\`\`\`\n` : text);

// Mermaid blocks in a Markdown preview are drawn as diagrams (Pele, through Pierre's plugin), at their own size in the
// page's fonts; the page's styles give them its colours, so they follow the theme and mode without being drawn again.
// A diagram shrinks to fit its frame down to three quarters of its size, where its labels still read; past that it
// scrolls sideways instead.
// Drawn diagrams are kept by source (the newest 64), so a preview that renders the old and the new version, or renders
// again on a live update, draws an unchanged diagram once.
const drawnDiagrams = new Map();
const drawMermaid = {
  render(code, options) {
    const key = `${JSON.stringify(options)}\n${code}`;
    let drawn = drawnDiagrams.get(key);
    if (!drawn) {
      drawn = renderMermaid(code, options);
      const fit = `max-width:100%;min-width:${Math.ceil(drawn.width * 0.75)}px;height:auto;`;
      drawn = { ...drawn, svg: drawn.svg.replace(' style="', ` style="${fit}`) };
      drawnDiagrams.set(key, drawn);
      if (drawnDiagrams.size > 64) drawnDiagrams.delete(drawnDiagrams.keys().next().value);
    }
    return drawn;
  },
};
// A table squeezed for room shares it out by how much each column could use, so a short label ("Unit 0") wraps while
// a long column takes the space. A cell of a few words is marked to stay on one line; longer ones wrap as before.
const SHORT_CELL = 24;
const markShort = (html) => {
  const text = html.replace(/<[^>]*>/g, "").replace(/&[#\w]+;/g, "x").trim();
  return text.length <= SHORT_CELL ? html.replace(/^<(td|th)\b/, "<$1 data-short") : html;
};
const MARKDOWN_COMPONENTS = { td: markShort, th: markShort };

const MERMAID = createMermaidPlugin(drawMermaid, {
  fontFamily: '"Fixel", system-ui, sans-serif',
  fontFamilyMono: '"JetBrains Mono", monospace',
  fontSize: 14,
  responsive: false,
});

// Code blocks in a preview are highlighted by the engine the diffs use, in the picked theme: its light and dark sides
// together, through CSS light-dark(), so they follow the mode as the page does. Until a theme is resolved (the first
// time it's picked) code shows plain.
const pluginsByTheme = new Map();
function useMarkdownPlugins(themeId) {
  const [, setResolved] = useState(0);
  useEffect(() => {
    if (pluginsByTheme.has(themeId)) return;
    let live = true;
    const { light, dark } = themeOf(themeId);
    Promise.all([resolveTheme(light.theme, "highlights"), resolveTheme(dark.theme, "highlights")])
      .then(([lightTheme, darkTheme]) => {
        // The engine takes a theme in its own form, which a resolved theme carries as `zed` (as the diffs' backend does).
        const themes = { light: lightTheme.zed, dark: darkTheme.zed };
        if (!themes.light || !themes.dark) throw new Error(`${themeId} has no Highlights form`);
        const code = createHighlightsPlugin({ themes, defaultColor: "light-dark()" });
        pluginsByTheme.set(themeId, { mermaid: MERMAID, code });
        if (live) setResolved((n) => n + 1);
      })
      .catch((err) => console.error("Code highlighting is off for this theme:", err));
    return () => {
      live = false;
    };
  }, [themeId]);
  return pluginsByTheme.get(themeId) ?? PLAIN_PLUGINS;
}
const PLAIN_PLUGINS = { mermaid: MERMAID };

function ChangeId({ change }) {
  return (
    <span className="cid">
      <b>{change.prefix}</b>
      {change.change.slice(change.prefix.length)}
    </span>
  );
}

const TREE_CSS = [
  "button { font-weight: inherit; }",
  '[data-item-section="decoration"] { color: var(--green); font-weight: 600; }',
  // Names read in the page's ink; the status letter beside them carries the colour.
  '[data-item-section="content"] { color: var(--trees-fg); }',
  "[data-file-tree-search-container] { padding: 2px 8px 10px; }",
  "[data-file-tree-search-input] { height: 30px; box-sizing: border-box; padding: 0 10px; border: 1px solid var(--line);",
  "  border-radius: 6px; background: var(--bg); color: var(--text); font: 450 13px/1 var(--font); box-shadow: none; }",
  "[data-file-tree-search-input]::placeholder { color: var(--text-3); }",
  "[data-file-tree-search-input]:is(:focus, :focus-visible) { outline: none !important; border-color: var(--bar);",
  "  box-shadow: 0 0 0 1px var(--bar) !important; }",
].join("\n");

function Tree({ change, viewed, onOpen }) {
  // The tree reads the viewed set when it draws a row.
  const viewedNow = useRef(viewed);
  viewedNow.current = viewed;
  const filesNow = useRef(change.files);
  filesNow.current = change.files;
  const paths = change.files.map((f) => f.path).join("\n");
  const statuses = change.files.map((f) => GIT_STATUS[f.status] ?? "modified").join("\n");
  const viewedPaths = [...viewed].sort().join("\n");
  const { model } = useFileTree({
    paths: change.files.map((f) => f.path),
    gitStatus: change.files.map((f) => ({ path: f.path, status: GIT_STATUS[f.status] ?? "modified" })),
    initialExpansion: "open",
    flattenEmptyDirectories: true,
    search: true,
    unsafeCSS: TREE_CSS,
    renderRowDecoration: ({ item }) =>
      item.kind === "file" && viewedNow.current.has(item.path) ? { text: "✓", title: "Viewed" } : null,
    onSelectionChange: (selected) => {
      const file = selected.find((p) => filesNow.current.some((f) => f.path === p));
      if (file) onOpen(file);
    },
  });
  const shownPaths = useRef(paths);
  useEffect(() => {
    const list = paths.split("\n");
    if (shownPaths.current !== paths) {
      shownPaths.current = paths;
      model.resetPaths(list);
    }
    // Setting identical git status doesn't redraw rows, so it's cleared and set again (viewed ticks follow).
    const kinds = statuses.split("\n");
    model.setGitStatus([]);
    model.setGitStatus(list.map((path, i) => ({ path, status: kinds[i] })));
  }, [model, paths, statuses, viewedPaths]);
  return <FileTree model={model} className="tree" />;
}

const paragraphs = (text) => text.split(/\n\s*\n/).map((p) => p.replace(/\s*\n\s*/g, " ").trim()).filter(Boolean);

const baseOptions = {
  stickyHeader: true,
  lineDiffType: "word",
  preferredHighlighter: "highlights",
  lineHoverHighlight: "number",
  // Each file reads as one block: its header is a tinted band with a rule under it (the box is styled on the page).
  // When the box is narrow the name keeps room to be read and the counts and buttons wrap under it, instead of the name
  // shrinking to nothing under them.
  unsafeCSS: [
    "[data-diffs-header] { background: var(--file-band); box-shadow: inset 0 -1px 0 var(--line); flex-wrap: wrap; row-gap: 6px; }",
    "[data-title] { font-weight: 500; }",
    "[data-header-content] { flex: 1 1 12rem; min-width: min(12rem, 100%); overflow: hidden; }",
    "[data-metadata] { flex-wrap: wrap; margin-inline-start: auto; }",
  ].join(" "),
};

// One options object per file and display combination, so a file's diff sees the same object until something changes.
const optionsCache = new Map();
function optionsFor(path, collapsed, { diffStyle, wrap, expandAll }, themeId, mode) {
  const key = `${path}\n${collapsed}:${diffStyle}:${wrap}:${expandAll}:${themeId}:${mode}`;
  if (!optionsCache.has(key)) {
    const { light, dark } = themeOf(themeId);
    optionsCache.set(key, {
      ...baseOptions,
      theme: { light: light.theme, dark: dark.theme },
      themeType: mode,
      diffStyle,
      overflow: wrap ? "wrap" : "scroll",
      expandUnchanged: expandAll,
      collapsed,
      // A line number opens the file at that line. Removed lines aren't in the file any more, so they open it at the top.
      onLineNumberClick: (props) => openInEditor(path, props.annotationSide === "deletions" ? undefined : props.lineNumber),
    });
  }
  return optionsCache.get(key);
}

// About how tall a file's diff draws (header, rows of 24px, a separator per hunk), held until it is drawn.
function estimatedHeight(fileDiff, folded, diffStyle) {
  if (folded) return 42;
  const rows = fileDiff.hunks.reduce((n, h) => n + (diffStyle === "split" ? h.splitLineCount : h.unifiedLineCount), 0);
  return 42 + rows * 24 + fileDiff.hunks.length * 32;
}

// A file is drawn once it comes near the screen, and stays drawn: a long change doesn't draw every file up front.
function useNearScreen() {
  const [near, setNear] = useState(false);
  const ref = (el) => {
    if (!el || near) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setNear(true);
      },
      { rootMargin: "1200px 0px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  };
  return [near, ref];
}

// Which view a previewable file opens in. A new, copied or only renamed file reads best rendered; an edited one opens in
// Preview too, which marks what changed (RichPreview); a deleted one opens in Diff.
function opensInPreview(file) {
  if (file.status === "deleted") return false;
  return true;
}

// A file that existed before and changed previews as the new version with its changes marked; anything else (new,
// copied, only renamed) previews as it is.
const marksChanges = (file) => file.status !== "added" && file.status !== "copied" && file.old !== file.new;

// A marked preview's buttons. A folded run of unchanged blocks opens in place. Pierre's code block buttons, Copy and
// Download, work as they do in its Markdown component.
function onPreviewClick(event) {
  const fold = event.target.closest("button[data-fold]");
  if (fold) {
    const root = fold.closest("[data-rich]");
    for (const block of root.querySelectorAll(`[data-folded="${fold.dataset.fold}"]`)) block.removeAttribute("data-folded");
    fold.remove();
    return;
  }
  const button = event.target.closest("button[data-code-action]");
  if (!button || button.disabled) return;
  const block = button.closest('[data-markdown="code-block"]');
  const code = block?.dataset.code ?? block?.querySelector("pre code")?.textContent ?? "";
  if (button.dataset.codeAction === "copy") {
    navigator.clipboard
      ?.writeText(code)
      .then(() => {
        button.textContent = "Copied";
        setTimeout(() => (button.textContent = "Copy"), 2000);
      })
      .catch(() => {});
    return;
  }
  const language = /^[a-z0-9]+$/i.test(block?.dataset.language ?? "") ? block.dataset.language : "txt";
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([code], { type: "text/plain;charset=utf-8" }));
  link.download = `code.${language}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

// The preview of a file that changed: its new version with what changed marked (see richdiff.js). It reports how many
// runs of changes there are, for the header's jumper. If marking the changes fails, it shows the plain preview.
function RichPreview({ file, kind, plugins, wrap, expandAll, onChanges, onShowDiff }) {
  const result = useMemo(() => {
    try {
      const source = (text) => (text ? previewSource(kind, text) : "");
      return richDiff(source(file.old), source(file.status === "deleted" ? "" : file.new), {
        plugins,
        components: MARKDOWN_COMPONENTS,
      });
    } catch (err) {
      console.error(`Couldn't mark the changes in ${file.path}; showing it as it is:`, err);
      return null;
    }
  }, [file.old, file.new, file.status, file.path, kind, plugins]);
  const groups = result?.groups ?? 0;
  useEffect(() => onChanges(groups), [groups, onChanges]);
  // The marked HTML is put in place only when it changes, so the page's other updates (the jumper moving, a theme
  // switch elsewhere) leave its DOM alone: a "Copied" label or the jumper's outline isn't wiped mid-way.
  const box = useRef(null);
  const shown = useRef(null);
  useLayoutEffect(() => {
    if (!box.current || !result || shown.current === result.html) return;
    box.current.innerHTML = result.html;
    shown.current = result.html;
  }, [result]);
  if (!result) return <PlainPreview file={file} kind={kind} plugins={plugins} wrap={wrap} />;
  return (
    <>
      {groups === 0 && (
        <p className="rich-note">
          No change shows when rendered: this edit only changes how the Markdown is written.{" "}
          <button type="button" onClick={onShowDiff}>
            Show the diff
          </button>
        </p>
      )}
      <div
        className="preview"
        data-markdown="root"
        data-rich=""
        data-wrap={wrap || undefined}
        data-expand-all={expandAll || undefined}
        onClick={onPreviewClick}
        ref={box}
      />
    </>
  );
}

function PlainPreview({ file, kind, plugins, wrap }) {
  return (
    <Markdown className="preview" data-wrap={wrap || undefined} mode="static" plugins={plugins} components={MARKDOWN_COMPONENTS}>
      {previewSource(kind, file.status === "deleted" ? file.old : file.new)}
    </Markdown>
  );
}

// "2 of 5 changes" with previous and next, for a preview that marks changes: each press scrolls to that run of changes
// and briefly outlines it.
function ChangeJumper({ path, count, at, onMove }) {
  const go = (step) => {
    const next = (at + step + count) % count;
    onMove(next);
    const section = document.querySelector(`.file[data-path="${CSS.escape(path)}"]`);
    const target = section?.querySelector(`[data-change-group="${next}"]`);
    if (!target) return;
    target.scrollIntoView({ block: "center", behavior: "smooth" });
    target.setAttribute("data-change-current", "");
    setTimeout(() => target.removeAttribute("data-change-current"), 1400);
  };
  return (
    <span className="jump" role="group" aria-label="Changes in this file">
      <button type="button" aria-label="Previous change" title="Previous change" onClick={() => go(-1)}>
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="m4.5 10 3.5-3.5 3.5 3.5" />
        </svg>
      </button>
      <span className="jump-count" aria-live="polite">
        {at < 0 ? count : at + 1}
        {at < 0 ? (count === 1 ? " change" : " changes") : ` of ${count}`}
      </span>
      <button type="button" aria-label="Next change" title="Next change" onClick={() => go(1)}>
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="m4.5 6 3.5 3.5 3.5-3.5" />
        </svg>
      </button>
    </span>
  );
}

function FileBlock({ file, display, themeId, mode, plugins, viewed, previewed, onToggleViewed, onTogglePreview }) {
  const [near, ref] = useNearScreen();
  // A file folds when it's viewed; the chevron overrides that either way until Viewed is toggled again.
  const [fold, setFold] = useState(null);
  useEffect(() => setFold(null), [viewed]);
  const folded = fold ?? viewed;
  const fileDiff = parsedDiff(file);
  const kind = previewKind(file.path);
  const showPreview = Boolean(kind) && previewed && !folded;
  const rich = showPreview && marksChanges(file);
  const [changes, setChanges] = useState(0);
  const [changeAt, setChangeAt] = useState(-1);
  const reportChanges = useCallback((count) => {
    setChanges(count);
    setChangeAt(-1);
  }, []);
  return (
    <section className="file" data-path={file.path} data-preview={showPreview || undefined} data-folded={folded || undefined} ref={ref}>
      {near ? (
        <FileDiff
          fileDiff={fileDiff}
          options={optionsFor(file.path, folded || showPreview, display, themeId, mode)}
          renderHeaderPrefix={() => (
            <button
              type="button"
              className="fold"
              aria-expanded={!folded}
              aria-label={folded ? `Expand ${file.path}` : `Collapse ${file.path}`}
              title={folded ? "Expand file" : "Collapse file"}
              onClick={() => setFold(!folded)}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="m6 4 4 4-4 4" />
              </svg>
            </button>
          )}
          renderHeaderMetadata={() => (
            <span className="file-actions">
              {rich && changes > 0 && <ChangeJumper path={file.path} count={changes} at={changeAt} onMove={setChangeAt} />}
              {kind && (
                <span className="show" role="group" aria-label="Show">
                  <Toggle label="Diff" pressed={!previewed} onChange={() => onTogglePreview(file.path, false)} />
                  <Toggle label="Preview" pressed={previewed} onChange={() => onTogglePreview(file.path, true)} />
                </span>
              )}
              <button
                type="button"
                className="viewed"
                aria-pressed={viewed}
                title={viewed ? "Mark as not viewed" : "Mark as viewed and fold the file"}
                onClick={() => onToggleViewed(file.path)}
              >
                <span className="box" aria-hidden="true">
                  <svg viewBox="0 0 16 16">
                    <path d="m4 8.5 2.5 2.5 5.5-6" />
                  </svg>
                </span>
                Viewed
              </button>
              <a className="open" href={editorUrl(file.path)} title={`Open ${file.path} in ${SETTINGS.editorName}`}>
                Open in {SETTINGS.editorName}
              </a>
            </span>
          )}
        />
      ) : (
        <div style={{ height: estimatedHeight(fileDiff, folded, display.diffStyle) }} />
      )}
      {near && showPreview && rich && (
        <RichPreview
          file={file}
          kind={kind}
          plugins={plugins}
          wrap={display.wrap}
          expandAll={display.expandAll}
          onChanges={reportChanges}
          onShowDiff={() => onTogglePreview(file.path, false)}
        />
      )}
      {near && showPreview && !rich && <PlainPreview file={file} kind={kind} plugins={plugins} wrap={display.wrap} />}
    </section>
  );
}

// Only the open change's files keep a parsed diff and options: the caches follow the change on screen.
function forgetOthers(files) {
  const sigs = new Set(files.map((f) => f.sig));
  for (const sig of parsedCache.keys()) if (!sigs.has(sig)) parsedCache.delete(sig);
  const paths = new Set(files.map((f) => f.path));
  for (const key of optionsCache.keys()) if (!paths.has(key.slice(0, key.indexOf("\n")))) optionsCache.delete(key);
}

function Diffs({ change, viewerRef, display, themeId, mode, viewed, onToggleViewed }) {
  useEffect(() => forgetOthers(change.files), [change]);
  const plugins = useMarkdownPlugins(themeId);
  // Each previewable file opens as opensInPreview says; switching it with Diff and Preview is kept here, per file.
  const [chosen, setChosen] = useState(() => new Map());
  const togglePreview = (path, on) => setChosen((current) => new Map(current).set(path, on));
  return (
    <div className="diffs" ref={viewerRef}>
      {change.files
        .filter((f) => !f.binary)
        .map((f) => (
          <FileBlock
            key={f.path}
            file={f}
            display={display}
            themeId={themeId}
            mode={mode}
            plugins={plugins}
            viewed={viewed.has(f.path)}
            previewed={chosen.get(f.path) ?? opensInPreview(f)}
            onToggleViewed={onToggleViewed}
            onTogglePreview={togglePreview}
          />
        ))}
    </div>
  );
}

function Toggle({ label, pressed, onChange }) {
  return (
    <button type="button" aria-pressed={pressed} onClick={() => onChange(!pressed)}>
      {label}
    </button>
  );
}

// A theme's look in a few lines of code: its background with a keyword, a string and a function in its colours.
function Swatch({ side }) {
  return (
    <span className="swatch" style={{ background: side.bg }} aria-hidden="true">
      <i style={{ background: side.kw, width: "45%" }} />
      <i style={{ background: side.str, width: "75%" }} />
      <i style={{ background: side.fn, width: "60%" }} />
    </span>
  );
}

function ThemePair({ theme }) {
  return (
    <span className="pair">
      <Swatch side={theme.light} />
      <Swatch side={theme.dark} />
    </span>
  );
}

const MODES = [
  { id: "system", label: "System", icon: <path d="M2.5 3.5h11v7h-11zM6 13.5h4M8 10.5v3" /> },
  { id: "light", label: "Light", icon: <path d="M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1" /> },
  { id: "dark", label: "Dark", icon: <path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5z" /> },
];

const chevron = (
  <svg className="chevron" viewBox="0 0 16 16" aria-hidden="true">
    <path d="m5 6.5 3-3 3 3M5 9.5l3 3 3-3" />
  </svg>
);

// The theme dropdown at the foot of the sidebar: it opens upwards, with the mode (System, Light, Dark) on top and the
// themes grouped by feel, each with its light and dark preview. In the list, arrow keys, Home and End move, a letter
// jumps to the next theme starting with it, Enter picks; Escape closes, and so does focus leaving the picker. A mouse
// press inside the picker never moves focus (the list keeps it, as in a native menu), so every browser agrees on
// where focus is and a click outside is focus leaving.
function ThemePicker({ value, onChange, mode, onMode }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(value);
  const root = useRef(null);
  const trigger = useRef(null);
  const list = useRef(null);
  const current = themeOf(value);

  const show = () => {
    setActive(current.id);
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const pick = (id) => {
    onChange(id);
    close();
  };
  const moveTo = (id) => {
    setActive(id);
    list.current?.querySelector(`[data-id="${id}"]`)?.scrollIntoView({ block: "nearest" });
  };

  useEffect(() => {
    if (!open) return;
    list.current?.focus();
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "center" });
  }, [open]);

  const onListKey = (event) => {
    const at = THEMES.findIndex((t) => t.id === active);
    const go = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: THEMES.length - 1 }[event.key];
    if (go !== undefined) {
      event.preventDefault();
      moveTo(THEMES[Math.max(0, Math.min(THEMES.length - 1, go))].id);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      pick(active);
    } else if (event.key.length === 1 && /\S/.test(event.key)) {
      const letter = event.key.toLowerCase();
      const next = [...THEMES.slice(at + 1), ...THEMES.slice(0, at + 1)].find((t) => t.name.toLowerCase().startsWith(letter));
      if (next) moveTo(next.id);
    }
  };

  return (
    <div
      className="theme-picker"
      ref={root}
      onMouseDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (open && event.key === "Escape") {
          event.preventDefault();
          close();
        }
      }}
      onBlur={(event) => {
        if (open && !root.current?.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      {open && (
        <div className="theme-pop">
          <div className="theme-panel">
            <div className="mode" role="group" aria-label="Mode">
              {MODES.map((m) => (
                <button key={m.id} type="button" aria-pressed={mode === m.id} onClick={() => onMode(m.id)}>
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    {m.icon}
                  </svg>
                  {m.label}
                </button>
              ))}
            </div>
            <ul
              ref={list}
              id="theme-list"
              role="listbox"
              tabIndex={-1}
              aria-label="Theme"
              aria-activedescendant={`theme-${active}`}
              onKeyDown={onListKey}
            >
              {THEME_GROUPS.map((group) => (
                <li key={group.name} role="presentation">
                  <p className="theme-group" id={`theme-group-${group.name}`}>
                    {group.name}
                  </p>
                  <ul role="group" aria-labelledby={`theme-group-${group.name}`}>
                    {group.themes.map((theme) => (
                      <li
                        key={theme.id}
                        id={`theme-${theme.id}`}
                        data-id={theme.id}
                        role="option"
                        aria-selected={theme.id === value}
                        data-active={theme.id === active || undefined}
                        onPointerMove={() => setActive(theme.id)}
                        onClick={() => pick(theme.id)}
                      >
                        <ThemePair theme={theme} />
                        <span className="theme-name">{theme.name}</span>
                        <svg className="tick" viewBox="0 0 16 16" aria-hidden="true">
                          <path d="m4 8.5 2.5 2.5 5.5-6" />
                        </svg>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
      <button
        ref={trigger}
        type="button"
        className="theme-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? "theme-list" : undefined}
        aria-label={`Theme: ${current.name}`}
        onClick={() => (open ? close() : show())}
        onKeyDown={(event) => {
          if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            show();
          }
        }}
      >
        <ThemePair theme={current} />
        <span className="theme-name">{current.name}</span>
        <span className="theme-kicker">Theme</span>
        {chevron}
      </button>
    </div>
  );
}

// The page takes the picked theme's background for both modes; Pierre keeps the page's own colours.
function usePageTheme(themeId, mode) {
  useEffect(() => {
    if (mode === "system") delete document.documentElement.dataset.mode;
    else document.documentElement.dataset.mode = mode;
  }, [mode]);
  useEffect(() => {
    const root = document.documentElement;
    const theme = themeOf(themeId);
    const own = theme.id === THEMES[0].id;
    for (const [mode, side] of [["l", theme.light], ["d", theme.dark]]) {
      if (own) root.style.removeProperty(`--fam-${mode}-bg`);
      else root.style.setProperty(`--fam-${mode}-bg`, side.bg);
    }
    if (own) delete root.dataset.family;
    else root.dataset.family = theme.id;
  }, [themeId]);
}

// Follows the server's change stream, re-reading the data when jj records an operation.
function useLiveData(initial) {
  const [data, setData] = useState(initial);
  const [status, setStatus] = useState("live");
  useEffect(() => {
    let seen = initial.op;
    let abort = null;
    const events = new EventSource("/events");
    events.addEventListener("change", (event) => {
      if (event.data === seen) return;
      abort?.abort();
      abort = new AbortController();
      fetch("/data", { signal: abort.signal })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.statusText))))
        .then((next) => {
          seen = next.op;
          SETTINGS = next;
          setData(next);
        })
        .catch(() => {});
    });
    events.onopen = () => setStatus("live");
    events.onerror = () => setStatus("reconnecting");
    return () => {
      abort?.abort();
      events.close();
    };
  }, [initial]);
  return [data, status];
}

// The sidebar folds to a rail with only its toggle: a choice of its own, kept in this browser with the open width, so
// dragging only resizes the open sidebar (it never folds it) and a reload while folded still knows how wide to open.
const SIDEBAR = { default: 320, min: 220, rail: 52 };
const sidebarKept = () => ({ collapsed: false, ...stored("jj-review:sidebar", {}) });
const keepSidebar = (next) => store("jj-review:sidebar", { ...sidebarKept(), ...next });

// Runs a change to the panels' sizes with them sliding to their new widths rather than jumping (never while dragging,
// and not with reduced motion): the group carries data-sliding until the move ends.
function slide(group, change) {
  if (!group || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return change();
  group.dataset.sliding = "";
  const done = () => {
    delete group.dataset.sliding;
    group.removeEventListener("transitionend", done);
  };
  group.addEventListener("transitionend", done);
  setTimeout(done, 400);
  change();
}

function SidebarToggle({ collapsed, onToggle }) {
  return (
    <button
      type="button"
      className="side-toggle"
      aria-controls="sidebar"
      aria-expanded={!collapsed}
      aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
      title={`${collapsed ? "Expand" : "Collapse"} sidebar (${/Mac/.test(navigator.platform) ? "⌘" : "Ctrl+"}B)`}
      onClick={onToggle}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <rect x="2" y="2.75" width="12" height="10.5" rx="2" />
        <path d="M6.25 2.75v10.5" />
      </svg>
    </button>
  );
}

function App({ initial }) {
  const [data, status] = useLiveData(initial);
  const [selected, setSelected] = useState(initial.changes.at(-1)?.change);
  const [, setMarksTick] = useState(0);
  const [display, setDisplay] = useState(() =>
    stored("jj-review:display", { diffStyle: "unified", wrap: false, expandAll: false })
  );
  const [themeId, setThemeId] = useState(() => themeOf(stored("jj-review:theme", THEMES[0].id)).id);
  const [mode, setMode] = useState(() => {
    const saved = stored("jj-review:mode", "system");
    return MODES.some((m) => m.id === saved) ? saved : "system";
  });
  usePageTheme(themeId, mode);
  const viewerRef = useRef(null);
  const layout = useDefaultLayout({ id: "review-layout", storage: localStorage, onlySaveAfterUserInteractions: true });
  const pageRef = useRef(null);
  const sidePanel = usePanelRef();
  const [collapsed, setCollapsed] = useState(() => sidebarKept().collapsed);
  const toggleSidebar = () =>
    slide(pageRef.current, () => {
      const folding = !collapsed;
      // The rail's limits (or the open ones) first, then the width: one slide from the old width to the new.
      flushSync(() => setCollapsed(folding));
      keepSidebar({ collapsed: folding });
      sidePanel.current?.resize(folding ? SIDEBAR.rail : (sidebarKept().width ?? SIDEBAR.default));
    });
  const keepWidth = (size) => {
    const width = Math.round(size.inPixels);
    if (!collapsed && pageRef.current && !("sliding" in pageRef.current.dataset) && width >= SIDEBAR.min) keepSidebar({ width });
  };
  // ⌘B / Ctrl+B folds and opens it, as in editors.
  const toggleRef = useRef(toggleSidebar);
  toggleRef.current = toggleSidebar;
  useEffect(() => {
    const onKey = (event) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "b") {
        event.preventDefault();
        toggleRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const sideLayout = useDefaultLayout({ id: "side-layout", storage: localStorage, onlySaveAfterUserInteractions: true });
  const chainRef = useRef(null);

  const change = data.changes.find((c) => c.change === selected) ?? data.changes.at(-1);
  // The open change stays in view in its pane, however long the chain.
  useEffect(() => {
    chainRef.current?.querySelector(".is-open")?.scrollIntoView({ block: "nearest" });
  }, [change?.change]);
  const pickTheme = (id) => {
    setThemeId(id);
    store("jj-review:theme", id);
  };
  const pickMode = (next) => {
    setMode(next);
    store("jj-review:mode", next);
  };
  const show = (next) => {
    const merged = { ...display, ...next };
    setDisplay(merged);
    store("jj-review:display", merged);
  };

  if (!change) {
    return (
      <main className="empty">
        <p className="eyebrow">{data.repo}</p>
        <h1>No changes with a diff in {data.revset}</h1>
        <p>The page updates when there are some.</p>
      </main>
    );
  }

  const viewed = viewedIn(change);
  const toggleViewed = (path) => {
    const file = change.files.find((f) => f.path === path);
    const marks = { ...marksOf(change.change) };
    if (viewed.has(path)) delete marks[path];
    else marks[path] = file.sig;
    marksCache.set(change.change, marks);
    store(marksKey(change.change), marks);
    setMarksTick((n) => n + 1);
  };
  const open = (path) =>
    viewerRef.current?.querySelector(`[data-path="${CSS.escape(path)}"]`)?.scrollIntoView({ block: "start" });
  const adds = change.files.reduce((n, f) => n + f.adds, 0);
  const dels = change.files.reduce((n, f) => n + f.dels, 0);

  return (
    <Group className="page" orientation="horizontal" id="review-layout" elementRef={pageRef} {...layout}>
      <Panel
        id="side"
        panelRef={sidePanel}
        defaultSize={collapsed ? SIDEBAR.rail : (sidebarKept().width ?? SIDEBAR.default)}
        minSize={collapsed ? SIDEBAR.rail : SIDEBAR.min}
        maxSize={collapsed ? SIDEBAR.rail : "60%"}
        onResize={keepWidth}
        className="side-panel"
      >
        {/* A container: folded to the rail, it shows only its toggle, decided by its own width in the same frame. */}
        <aside className="side" id="sidebar" aria-label="Changes and files" data-op={data.op}>
          <div className="side-top">
            <p className="eyebrow">
              {data.repo} · {data.changes.length} {data.changes.length === 1 ? "change" : "changes"}
              <span
                className={`live ${status}`}
                title={
                  status !== "live"
                    ? "Reconnecting to the review server"
                    : data.snapshotsOnSave
                      ? "Follows jj as it changes, and your files as you save them"
                      : "Follows jj as it changes; saved edits show after the next jj command (turn on jj's watchman snapshot trigger to follow saves)"
                }
              >
                {status === "live" ? "Live" : "Reconnecting"}
              </span>
            </p>
            <SidebarToggle collapsed={collapsed} onToggle={toggleSidebar} />
          </div>
          {/* Files above, changes below, each scrolling in its own pane; the divider between them is remembered. */}
          <Group className="side-split" orientation="vertical" id="side-layout" {...sideLayout}>
            <Panel id="files" defaultSize="60%" minSize={120} className="files-pane">
              <Tree key={change.change} change={change} viewed={viewed} onOpen={open} />
              <p className="viewed-count">
                {viewed.size} of {change.files.length} files viewed
              </p>
            </Panel>
            <Separator className="resizer resizer-row" />
            <Panel id="changes" defaultSize="40%" minSize={90} className="changes-pane">
            <ol className="chain" ref={chainRef} aria-label="Changes, newest first">
              {[...data.changes].reverse().map((c) => {
                const open = c.change === change.change;
                const cAdds = c.files.reduce((n, f) => n + f.adds, 0);
                const cDels = c.files.reduce((n, f) => n + f.dels, 0);
                return (
                  <li key={c.change} className={open ? "is-open" : undefined}>
                    <span className="node" aria-hidden="true" />
                    <button type="button" className="row" aria-expanded={open} onClick={() => setSelected(c.change)}>
                      <ChangeId change={c} />
                      <span className="subject">{c.subject}</span>
                    </button>
                    {open && (
                      <div className="detail">
                        <p className="meta">
                          commit <code>{c.commit.slice(0, 8)}</code> · <span className="add">+{cAdds}</span>{" "}
                          <span className="del">−{cDels}</span> · {c.files.length} {c.files.length === 1 ? "file" : "files"}
                        </p>
                        {paragraphs(c.body).map((p, i) => (
                          <p key={i}>{p}</p>
                        ))}
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
            </Panel>
          </Group>
          <footer className="side-foot">
            <ThemePicker value={themeId} onChange={pickTheme} mode={mode} onMode={pickMode} />
          </footer>
        </aside>
      </Panel>
      {/* Folded to its rail, the sidebar keeps its width: only its toggle opens it again. */}
      <Separator className="resizer" disabled={collapsed} />
      <Panel id="main" className="main-panel">
        <main className="main">
          <header className="head">
            <p className="eyebrow">
              <ChangeId change={change} /> · commit <code>{change.commit.slice(0, 8)}</code> ·{" "}
              <span className="add">+{adds}</span> <span className="del">−{dels}</span> · {change.files.length} files
            </p>
            <div className="controls">
              <div className="layout" role="group" aria-label="Diff layout">
                <Toggle label="Single" pressed={display.diffStyle === "unified"} onChange={() => show({ diffStyle: "unified" })} />
                <Toggle label="Split" pressed={display.diffStyle === "split"} onChange={() => show({ diffStyle: "split" })} />
              </div>
              <div className="layout" role="group" aria-label="Display">
                <Toggle label="Wrap lines" pressed={display.wrap} onChange={(wrap) => show({ wrap })} />
                <Toggle label="Expand all" pressed={display.expandAll} onChange={(expandAll) => show({ expandAll })} />
              </div>
            </div>
          </header>
          <Diffs
            key={change.change}
            change={change}
            viewerRef={viewerRef}
            display={display}
            themeId={themeId}
            mode={mode}
            viewed={viewed}
            onToggleViewed={toggleViewed}
          />
        </main>
      </Panel>
    </Group>
  );
}

fetch("/data")
  .then((r) => (r.ok ? r.json() : r.text().then((t) => Promise.reject(new Error(t)))))
  .then((data) => {
    SETTINGS = data;
    createRoot(document.getElementById("root")).render(<App initial={data} />);
  })
  .catch((err) => {
    document.getElementById("root").textContent = `The review server didn't answer: ${err.message}`;
  });
