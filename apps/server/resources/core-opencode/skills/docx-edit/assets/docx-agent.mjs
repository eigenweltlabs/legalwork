#!/usr/bin/env node
/**
 * docx-agent — headless Word reading + editing for the firm's agent.
 *
 * Self-contained: it imports the vendored ./vendor/docx-engine.mjs (an esbuild
 * bundle of @eigenpal/docx-editor-agents, Apache-2.0 — the same engine behind the
 * in-app .docx viewer), so it runs in any seeded workspace with NO node_modules.
 *
 * Subcommands:
 *
 *   inspect <file.docx>
 *       Return body and table paragraphs with the same indexes used by apply.
 *       Include existing comments and tracked changes.
 *
 *   apply <file.docx> --plan <plan.json | -> [--out <file>] [--in-place] [--author "Name"]
 *       Apply an edit plan and write the result (default "<base>.redlined.docx").
 *       Plan: { comments:[{paragraphIndex,text,search?}],
 *               proposals:[{paragraphIndex,search,replaceWith}],
 *               accept:[changeId...], reject:[changeId...] }
 *
 *   accept-all / reject-all <file.docx> [--out <file>] [--in-place]
 *       Accept (adopt) or reject ALL tracked changes, then write the clean result.
 *
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve, basename, extname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const { DocxReviewer } = await import(pathToFileURL(join(HERE, "vendor", "docx-engine.mjs")).href);

// ---------- args ----------

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) flags[key] = true;
      else { flags[key] = next; i += 1; }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function fail(message) {
  process.stderr.write(`docx-agent: ${message}\n`);
  process.exit(1);
}

function readStdin() {
  try { return readFileSync(0, "utf8"); } catch { return ""; }
}

async function load(file, author) {
  const path = resolve(file);
  if (!existsSync(path)) fail(`file not found: ${file}`);
  const bytes = readFileSync(path);
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return { path, reviewer: await DocxReviewer.fromBuffer(buffer, author) };
}

// Output filenames must be PLAIN (no spaces, parens, etc.) so the app's artifact
// pipeline surfaces them as openable .docx artifacts — exactly the way it already
// surfaces .md/.csv/.html. A spaced/paren name (common for legal files) silently
// fails the filename matcher and never appears as something the user can open.
function plainName(name) {
  return name.replace(/[^\w.-]+/g, "-").replace(/-+/g, "-").replace(/^[-.]+|[-.]+$/g, "") || "document";
}

function defaultOut(source, flags) {
  if (typeof flags.out === "string") return resolve(flags.out);
  if (flags["in-place"]) return source;
  const ext = extname(source);
  return join(dirname(source), `${plainName(basename(source, ext))}.redlined${ext || ".docx"}`);
}

async function writeOut(reviewer, outPath) {
  const buf = await reviewer.toBuffer();
  writeFileSync(outPath, Buffer.from(buf));
}

// ---------- commands ----------

// Match the reviewer's paragraphIndex traversal. Its formatted table text
// joins cell paragraphs with newlines, indistinguishable from soft breaks.
// Flatten actual nodes first, retaining the engine's text and revision format.
function paragraphNodes(reviewer) {
  const content = [];
  const locations = [];
  for (const block of reviewer.toDocument().package.document.content) {
    if (block.type !== "table") {
      // Other top-level blocks occupy an ordinal even when not editable.
      content.push(block);
      locations.push("body");
      continue;
    }
    for (const [row, entry] of block.rows.entries()) {
      for (const [column, cell] of entry.cells.entries()) {
        for (const paragraph of cell.content) {
          if (paragraph.type !== "paragraph") continue;
          content.push(paragraph);
          locations.push(`table, row ${row + 1}, col ${column + 1}`);
        }
      }
    }
  }
  return { content, locations };
}

function enumerateParagraphs(reviewer) {
  const { content, locations } = paragraphNodes(reviewer);
  const flat = new DocxReviewer({ package: { document: { content } } });
  return flat.getContent().map(({ index, text }) => ({ index, location: locations[index], text }));
}

// The file engine otherwise picks the first duplicate or silently drops
// trailing words. Require an exact, unique match in its original-text view.
// Render each child separately to keep the offsets of pending markup. The
// engine's matcher skips inline controls, although inspect shows their text.
function checkReplacement(paragraph, search) {
  if (paragraph?.type !== "paragraph") throw new Error("Read the paragraph index again.");
  const content = paragraph.content.map(node => ({
    type: "paragraph", content: node.type === "inlineSdt" ? [] : [node],
  }));
  const parts = new DocxReviewer({ package: { document: { content } } })
    .getContent({ includeTrackedChanges: false, includeCommentAnchors: false });
  const text = parts.map(part => part.text).join("");
  const start = text.indexOf(search);
  if (start < 0) throw new Error("No exact match. Inspect the paragraph and copy the original text.");
  if (start !== text.lastIndexOf(search)) throw new Error("Search is ambiguous. Include enough adjacent words to identify one occurrence.");
  let offset = 0;
  for (const part of parts) {
    const end = offset + part.text.length;
    if (end > start && offset < start + search.length && paragraph.content[part.index].type !== "run") {
      throw new Error("Search overlaps existing markup. Choose a separate span or review in the live editor.");
    }
    offset = end;
  }
}

async function cmdInspect(positional) {
  const file = positional[0];
  if (!file) fail("usage: inspect <file.docx>");
  const { reviewer } = await load(file, "Inspector");

  const paragraphs = enumerateParagraphs(reviewer);

  process.stdout.write(JSON.stringify({
    file,
    totalParagraphs: paragraphs.length,
    tableCells: paragraphs.filter((p) => p.location !== "body").length,
    // Edit by anchoring to a paragraph's `index` + a verbatim `search` from its `text`.
    paragraphs,
    // Pre-existing markup — relevant ONLY for accept/adopt/reject requests, NOT for editing.
    existingTrackedChanges: reviewer.getChanges().map((c) => ({ id: c.id, type: c.type, author: c.author, text: c.text })),
    existingComments: reviewer.getComments().map((c) => ({ id: c.id, author: c.author, text: c.text })),
  }, null, 2) + "\n");
}

async function cmdApply(positional, flags) {
  const file = positional[0];
  if (!file) fail("usage: apply <file.docx> --plan <plan.json|-> [--out <file>] [--in-place] [--author NAME]");

  const planRaw = flags.plan === "-" || flags.plan === true
    ? readStdin()
    : readFileSync(resolve(String(flags.plan ?? "")), "utf8");
  let plan;
  try { plan = JSON.parse(planRaw); }
  catch (error) { fail(`could not parse --plan JSON: ${error instanceof Error ? error.message : String(error)}`); }

  const author = typeof flags.author === "string" ? flags.author : plan.author ?? "Eigenwelt Reviewer";
  const { path: source, reviewer } = await load(file, author);

  const result = reviewer.applyReview({
    comments: Array.isArray(plan.comments) ? plan.comments : undefined,
    accept: Array.isArray(plan.accept) ? plan.accept : undefined,
    reject: Array.isArray(plan.reject) ? plan.reject : undefined,
  });

  // An explicit empty search requests an append. The replacement API
  // requires a nonempty match. Never infer or rewrite a supplied search.
  const paragraphs = paragraphNodes(reviewer).content;
  for (const proposal of Array.isArray(plan.proposals) ? plan.proposals : []) {
    try {
      if (typeof proposal.search !== "string" || typeof proposal.replaceWith !== "string" || proposal.search === proposal.replaceWith) {
        throw new Error("Provide distinct search and replaceWith strings.");
      }
      if (proposal.search === "") {
        reviewer.proposeInsertion({ paragraphIndex: proposal.paragraphIndex, insertText: proposal.replaceWith, author: proposal.author ?? author });
      } else {
        checkReplacement(paragraphs[proposal.paragraphIndex], proposal.search);
        reviewer.replace(proposal);
      }
      result.proposalsAdded++;
    } catch (error) {
      result.errors.push({ operation: "proposal", paragraphIndex: proposal?.paragraphIndex, search: proposal?.search, error: error.message });
    }
  }

  const written = result.commentsAdded + result.proposalsAdded + result.accepted + result.rejected > 0;
  const outPath = defaultOut(source, flags);
  if (written) await writeOut(reviewer, outPath);
  else process.exitCode = 1;

  process.stdout.write(JSON.stringify({
    ok: written && result.errors.length === 0,
    written,
    ...(written ? { out: outPath, name: basename(outPath) } : {}),
    commentsAdded: result.commentsAdded ?? 0,
    proposalsAdded: result.proposalsAdded ?? 0,
    accepted: result.accepted ?? 0,
    rejected: result.rejected ?? 0,
    errors: result.errors ?? [],
    totalChanges: reviewer.getChanges().length,
    totalComments: reviewer.getComments().length,
  }, null, 2) + "\n");
}

async function cmdResolveAll(mode, positional, flags) {
  const file = positional[0];
  if (!file) fail(`usage: ${mode}-all <file.docx> [--out <file>] [--in-place]`);
  const { path: source, reviewer } = await load(file, "Eigenwelt Reviewer");
  const before = reviewer.getChanges().length;
  if (mode === "accept") reviewer.acceptAll();
  else reviewer.rejectAll();
  const outPath = defaultOut(source, flags);
  await writeOut(reviewer, outPath);
  process.stdout.write(JSON.stringify({
    ok: true, mode, out: outPath, name: basename(outPath), changesResolved: before, remainingChanges: reviewer.getChanges().length,
  }, null, 2) + "\n");
}

// ---------- main ----------

const { positional, flags } = parseArgs(process.argv.slice(2));
const command = positional.shift();

if (command === "inspect") await cmdInspect(positional);
else if (command === "apply") await cmdApply(positional, flags);
else if (command === "accept-all") await cmdResolveAll("accept", positional, flags);
else if (command === "reject-all") await cmdResolveAll("reject", positional, flags);
else fail(`unknown command "${command ?? ""}". Use inspect | apply | accept-all | reject-all.`);
