import { registerGuidance } from "./plugin-guidance.js";
import { Plugin } from "@opencode/plugin";
import { z } from "zod";

import {
  callOfficeTool,
  describeOpenDocument,
  officePaneForHost,
  officePaneIfKnown,
} from "./office-plugin-shared.js";
import { registerAppStateReminders } from "./native-app-state-reminders.js";
import { nativeTool, nativeToolContext } from "./native-tool.js";

/**
 * Agent tools for editing the Microsoft Word document that is open next to
 * the LegalWork task pane. Runs over the shared office-tools relay; the
 * pane executes via Office.js (see office-plugin-shared.ts for the path).
 *
 * All mutating tools force Word's change tracking on, so every agent edit
 * shows up as a native tracked change the user can accept or reject. On
 * outdated Word versions that cannot control tracking (no WordApi 1.4),
 * typed edits are synthesized as OOXML revision markup (still real,
 * accept/rejectable redlines); only if that fails does an edit apply
 * untracked, flagged trackedChange: false with a warning the agent must
 * relay. Comments are unavailable there.
 */

const WORD_TOOL_RULES = `Rules for word_* tools:
- Call word_read_document before editing so anchors are exact.
- Anchors are short snippets (under 200 characters) copied VERBATIM from the document — including punctuation and casing. Prefer distinctive phrases; if an anchor matches several places, the tool reports the count and you must pass "occurrence".
- Every edit is normally applied as a tracked change (redline). Never claim you changed text silently; the user reviews and accepts each change in Word. If an edit result carries trackedChange: false with a warning, follow that warning.
- Make the smallest exact-span edit that fulfills the request. Preserve surrounding wording, numbering, formatting and unrelated revisions. Explain your reasoning in chat; add document comments only when the user explicitly asks for comments.
- word_run_code executes raw Office.js for anything the typed tools cannot do (formatting, styles, tables, headers/footers, sections). Prefer the typed tools when they fit; keep snippets small and return a compact summary.
- If a tool answers "No Office pane is connected", tell the user to open the LegalWork pane in Word and retry.`;

/** Always in the system prompt; a connected pane is reported as a reminder. */
const WORD_TOOLS_INSTRUCTION = `## Microsoft Word document tools
The user may have a Word document open either in LegalWork's in-app right sidebar or in the LegalWork pane inside Microsoft Word.

For an open/current document, try inapp_docx_read_document first. If it succeeds, stay in IN-APP LIVE mode and use only inapp_docx_* tools for that document. If it reports no matching in-app document, call word_read_document once. If that succeeds, stay in WORD LIVE mode and use only word_* tools. Only when both live surfaces are unavailable may you use the FILE backend for a workspace document. Never start with bash or the file pipeline for an unqualified request about the open document.

${WORD_TOOL_RULES}`;

/** Reported when a Word pane connects: switch to document-first behavior. */
const wordModeInstruction = (documentUrl: string | null) => `## You are working inside Microsoft Word right now
The user has the LegalWork pane open inside Microsoft Word with a document next to the chat. ${describeOpenDocument(documentUrl)} Behave accordingly:

- Assume document-related requests refer to the open Word document. Read it with word_read_document before answering questions about "the document", "the contract", or similar.
- An edit request that names no file is about the open document. "Rename X to Y", "change the date", "fix clause 4", "replace all X with Y" mean the document the user is looking at: go straight to the word_* tools. Do NOT grep the workspace for the text and do NOT treat it as a find-and-replace across files — that edits something the user cannot see and leaves the real document untouched.
- The workspace usually holds sidecar copies of the open document: a .md, .txt, or .pdf export with the same name. Editing one of those does not change what the user is looking at. Never satisfy a request about the document by editing a sidecar; if the user actually means one, they will name it.
- NON-NEGOTIABLE: edit the open document ONLY with the word_* tools (word_replace_text / word_insert_text / word_add_comment / word_run_code). They apply native tracked changes directly in the document the user is looking at. NEVER edit the open document through the file system: no docx-agent.mjs, no docx-redliner subagent, no bash/python on the .docx, and never a .redlined.docx or any other copy of it.
- If the docx-edit skill or /edit-docx is invoked, follow its LIVE backend (the word_* tools) for the open document. Its FILE pipeline applies only to OTHER .docx files in the workspace that are not open in Word.
- Keep edits minimal. Put rationale and unresolved questions in chat unless the user requested document comments. When asked to reply to an existing comment, use its native reply thread rather than adding a separate comment referring to an internal ID.
- The user reviews your edits in Word itself (Review ribbon, accept/reject). Never tell them to open another file or the LegalWork viewer — the redlines are already in front of them.
- The chat is a narrow sidebar: keep replies short and skimmable. Lead with what you did or found, avoid wide tables and long headed sections, and do not paste large document excerpts back into the chat — the user can see the document.
- After editing, summarize the redlines in one or two sentences and remind the user to review and accept or reject them in Word.`;

const readDocumentArgs = z.object({
  max_chars: z
    .number()
    .int()
    .min(1_000)
    .max(200_000)
    .optional()
    .describe("Maximum number of characters to return. Defaults to 30000."),
  offset: z.number().int().min(0).optional().describe("Character offset to start at. Pass the previous result's next_offset to read the next page."),
});

const searchArgs = z.object({
  query: z.string().min(1).max(240).describe("Text to find in the document, verbatim."),
  match_case: z.boolean().optional().describe("Case-sensitive matching. Defaults to true."),
  max_results: z.number().int().min(1).max(50).optional().describe("Maximum matches to return with context. Defaults to 10."),
});

const replaceArgs = z.object({
  anchor: z.string().min(1).max(240).describe("Exact text to replace, copied verbatim from the document (max 240 chars)."),
  replacement: z.string().describe("The new text. An empty string deletes the anchor text."),
  occurrence: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("1-based occurrence to replace when the anchor appears multiple times. Omit when the anchor is unique."),
});

const insertArgs = z.object({
  location: z
    .enum(["document_start", "document_end", "before_anchor", "after_anchor"])
    .describe("Where to insert the text."),
  anchor: z
    .string()
    .min(1)
    .max(240)
    .optional()
    .describe("Required for before_anchor/after_anchor: exact text from the document to insert next to."),
  occurrence: z.number().int().min(1).optional().describe("1-based anchor occurrence when it appears multiple times."),
  text: z.string().min(1).describe("The text to insert."),
});

const commentArgs = z.object({
  anchor: z.string().min(1).max(240).describe("Exact text from the document the comment should attach to."),
  occurrence: z.number().int().min(1).optional().describe("1-based anchor occurrence when it appears multiple times."),
  comment: z.string().min(1).describe("The comment text, e.g. the rationale for a nearby edit."),
});

const runCodeArgs = z.object({
  code: z
    .string()
    .min(1)
    .max(20_000)
    .describe(
      "Body of a Word.run batch. In scope: context (Word.RequestContext), the Office/Word globals, and console.log for debugging. Load properties before reading them and await context.sync(); a final sync runs automatically. End with `return <json-serializable summary>`.",
    ),
});

const FILE_BACKEND_MARKERS = ["docx-agent.mjs", "docx-redliner", ".redlined.docx"];

function decodedDocumentUrl(documentUrl: string): string {
  try {
    return decodeURIComponent(documentUrl);
  } catch {
    return documentUrl;
  }
}

function documentName(documentUrl: string): string {
  const normalized = decodedDocumentUrl(documentUrl).replace(/\\/g, "/");
  return normalized.split("/").pop()?.trim().toLowerCase() ?? "";
}

/** Prevent the FILE backend from touching the document currently open in Word. */
export function isOpenWordFilePipelineCall(
  tool: string,
  args: Record<string, unknown>,
  documentUrl: string | null,
): boolean {
  if (!documentUrl || !["shell", "legalwork_shell", "subagent"].includes(tool)) return false;
  const text = JSON.stringify(args).toLowerCase();
  if (!FILE_BACKEND_MARKERS.some((marker) => text.includes(marker))) return false;

  const decodedUrl = decodedDocumentUrl(documentUrl).toLowerCase();
  const name = documentName(documentUrl);
  return text.includes(documentUrl.toLowerCase()) || text.includes(decodedUrl) || Boolean(name && text.includes(name));
}

export default Plugin.define({
  id: "legalwork.office.word",
  async setup(ctx) {
    const cleanup = await registerAppStateReminders(ctx, {
      topic: "word-pane",
      read: async (_sessionID, directory, step) => {
        const pane = await officePaneIfKnown("word", directory, step);
        if (pane === undefined) return null;
        return pane ? wordModeInstruction(pane.documentUrl) : "";
      },
      cleared: "The LegalWork pane in Microsoft Word is no longer connected. Earlier Word reminders no longer apply; word_* tools are unavailable until the user opens the pane again.",
    });
    await registerGuidance(ctx, [{ topic: "word", text: WORD_TOOLS_INSTRUCTION, tools: tool => tool.startsWith("word_") || tool.startsWith("inapp_docx_"),
      summary: "Word: try inapp_docx_read_document first for an open document; otherwise word_* tools via the Word pane (tracked changes)." }]);
    await ctx.tool.hook("execute.before", async (event) => {
      if (!["shell", "legalwork_shell", "subagent"].includes(event.tool)) return;
      if (!event.input || typeof event.input !== "object" || Array.isArray(event.input)) return;
      const context = await nativeToolContext(ctx, event);
      const pane = await officePaneForHost("word", context.directory);
      if (!pane || !isOpenWordFilePipelineCall(event.tool, Object.fromEntries(Object.entries(event.input)), pane.documentUrl)) return;
      throw new Error(
        "The target document is open in Microsoft Word. The FILE DOCX pipeline is disabled for that document: use word_* tools for live tracked changes, or stop and retry if the Word relay is not ready.",
      );
    });
    await ctx.tool.transform((editor) => {
      editor.add(nativeTool(ctx, {
        name: "word_read_document",
        description:
          "Read the text of the Microsoft Word document currently open next to the LegalWork pane. Returns one page of text, its length, and the document URL; next_offset is set while more text follows. Use this before any edit so anchors are exact.",
        schema: readDocumentArgs,
        async execute(args, context) {
          return callOfficeTool(context, "word_read_document", args);
        },
      }));
      editor.add(nativeTool(ctx, {
        name: "word_read_selection",
        description: "Read the text the user currently has selected in the Word document.",
        schema: z.object({}),
        async execute(args, context) {
          return callOfficeTool(context, "word_read_selection", args);
        },
      }));
      editor.add(nativeTool(ctx, {
        name: "word_search",
        description:
          "Search the Word document for exact text and return each match with its surrounding paragraph, so you can pick the right occurrence before editing.",
        schema: searchArgs,
        async execute(args, context) {
          return callOfficeTool(context, "word_search", args);
        },
      }));
      editor.add(nativeTool(ctx, {
        name: "word_replace_text",
        description:
          "Replace exact text in the Word document as a tracked change (redline). The anchor must be copied verbatim from the document. If the anchor matches multiple places, the tool reports the count and you must pass occurrence. An empty replacement deletes the text.",
        schema: replaceArgs,
        async execute(args, context) {
          return callOfficeTool(context, "word_replace_text", args);
        },
      }));
      editor.add(nativeTool(ctx, {
        name: "word_insert_text",
        description:
          "Insert text into the Word document as a tracked change — at the start/end of the document, or before/after an exact anchor text.",
        schema: insertArgs,
        async execute(args, context) {
          if ((args.location === "before_anchor" || args.location === "after_anchor") && !args.anchor) {
            return JSON.stringify({ ok: false, error: "anchor is required for before_anchor/after_anchor" });
          }
          return callOfficeTool(context, "word_insert_text", args);
        },
      }));
      editor.add(nativeTool(ctx, {
        name: "word_add_comment",
        description:
          "Attach a Word comment to exact text in the document, e.g. to explain the rationale for a tracked change you just made. Unavailable on Word versions without WordApi 1.4 — put the rationale in the chat reply instead.",
        schema: commentArgs,
        async execute(args, context) {
          return callOfficeTool(context, "word_add_comment", args);
        },
      }));
      editor.add(nativeTool(ctx, {
        name: "word_run_code",
        description:
          "Escape hatch: run Office.js (Word JavaScript API) code against the open document for anything the typed word_* tools cannot do — character formatting (bold, fonts, colors, highlights), paragraph styles (headings, quotes), tables, headers/footers, sections, lists, page setup. Change tracking is forced on when the Word version supports it, so document edits appear as reviewable redlines; otherwise the result flags trackedChanges: false. Errors return the Office.js debugInfo so you can fix the snippet and retry. Prefer the typed tools when they fit.",
        schema: runCodeArgs,
        async execute(args, context) {
          return callOfficeTool(context, "word_run_code", args);
        },
      }));
    });
    return cleanup;
  },
});
