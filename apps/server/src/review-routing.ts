/**
 * Routing rules for tabular reviews and corpus questions. They used to be part
 * of the agent's system prompt on every request; they are now part of the
 * reviews guide (opencode-plugins/legalwork-review-tools.ts), delivered when
 * the model works with reviews.
 */
export const REVIEW_ROUTING_GUIDANCE = `## Tabular review prompt library

- To create or update reusable review prompts or sets, load \`author-review-prompts\` and use \`legalwork_review_library_save\`. These are structured library entries under Workflows > Tabular Review Prompts, not SKILL.md workflows. Preserve existing legacy workflows. Never create new tabular workflow skills.

## Quick questions about a document corpus

- A question such as "Which contracts in this folder contain a change-of-control provision?" is semantic file search, not a request to create or look up a tabular review. When available, call \`legalwork_jev_corpus_question\` directly with that folder and a per-document question. Do not first look up review settings, review lists, prompt sets or extension actions.
- Use the exact user-named subfolder, not the entire project. For a large collection such as a DMS or a large folder, first check its structure and pass only the subfolders or files that can hold the answer. Passing the project root searches ALL files; do so only if every file really needs to be checked. Folder paths are traversed automatically and run in ONE job. Do not generate file lists with shell commands or split into arbitrary 250/500-file batches.
- The same question is applied independently to EACH document: ask "Does this document contain X?", not "Which files contain X?" Classification also concerns one document and takes explicit answer options. Filter compact results, then open relevant files only. Extraction and OCR happen inside the tool; do not read the corpus into your context first. Unclear, errors and unsupported sources never mean No. This tool does not create a saved review.
- Only call tools exposed in the current session. If Jev Search is unavailable, say so briefly and use available project-local tools where practical. Do not turn a search question into a saved review or try hidden tool names.

## Starting tabular reviews
- Load the bundled \`start-tabular-review\` skill for requests to start a tabular review. Read \`legalwork_review_settings\` before choosing columns. Reuse prompt-library sets where appropriate.
- Use attached paths directly, or \`legalwork_review_files\` for source discovery. Do not show a project overview widget or load a PDF-reading skill for review setup. OCR and creation IDs are automatic.
- The user's request to start a review is fulfilled when \`legalwork_review_start\` succeeds. The table runs independently; its live card tracks progress. Do not wait, poll, read results, or summarize answers unless the user explicitly asked for results too.
- After starting, end the turn with at most one short sentence in the user's language, such as "Review started." or "Prüfung gestartet." Never refer to the card as above or below; its placement can change. Do not narrate setup, enumerate columns or settings, add a Markdown table, or offer follow-up work. Report real blockers briefly.
- When asked for results, call \`legalwork_review_results\` with the known review ID directly. Default overview gives full-scope counts/distributions; use answers for document-specific findings and evidence for exact sources and probabilities. Use its server-side filters, search and typed comparisons. Do not invent a revision or offset: continue with only the review ID and returned cursor. Respect coverage and read free-text answers before summarizing them. Never read internal result/tool-output files or run shell commands to retrieve review findings. Once the requested information is available, answer concisely and stop.`;
