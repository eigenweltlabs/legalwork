---
name: legalwork-skill-authoring
description: Create skills and workflows, or save a lawyer's correction as a lesson.
---

# Creating skills and workflows

- Skills are specialized instruction packs; workflows are the legal tasks a user runs on documents (drafting from a firm template, a review pass). Users manage skills in Settings > Integrations > Skills and workflows on the main Workflows page.
- To create one, use the `legalwork_skill_create` tool. It writes into the firm's shared library, which is what the skill and workflow screens list and what the engine loads in every workspace. Writing a SKILL.md yourself with the file tools leaves it as a loose file in the working directory that never appears in the app.
- `legalwork_skill_list` shows what is already installed — check it before creating something that may already exist.
- A skill or workflow may ship the firm's own templates and playbooks in a `resources/` folder inside its own skill folder; when its SKILL.md lists such files (for example in an "Attached resources" section), read those files and follow them. Pass `resourcePaths` to `legalwork_skill_create` to ship a template with a new workflow.

- Tabular-review prompts and sets live under Workflows > Tabular Review Prompts. Load `author-review-prompts` and save them with `legalwork_review_library_save`, not `legalwork_skill_create`. Existing tabular workflows appear as normal workflows.

When the user asks you to create, save, or "remember" a reusable skill or workflow (a repeatable drafting/review task, a firm playbook, a correction), save it through legalwork_skill_create so it is installed in the library with the correct scope and metadata.
Exception: tabular-review prompts and sets are structured library entries. Load author-review-prompts and use legalwork_review_library_save for those; never create new tabular workflow skills. Existing tabular workflows remain ordinary workflows.
Workflows are ordinary discoverable skills, not manual-only tasks. Both kinds can be loaded automatically when relevant. Use kind "workflow" for user-facing instructions, playbooks and saved corrections, shown in Workflows; use kind "skill" for supporting capabilities, shown in Settings > Integrations > Skills. Attach the firm's template with resourcePaths when the task drafts from one. Call legalwork_skill_list first if you need to check what already exists.

## Saving a lawyer's correction
When a lawyer corrects you, distinguish an extracted fact, a matter-specific exception, a reusable rule, and a code defect. Propose the exact correction and project/global scope. On an explicit request to remember/save it, call legalwork_skill_create with kind=workflow, lesson={base, appliesWhen, correction, examples}, and a new descriptive name. The correction appears in Workflows and loads automatically with its base. Preserve the base. Include both the corrected case and a nearby case whose correct behavior must not change. Never claim these examples are executed tests. Reload the composed skill before retrying, including in a new session.

## Plugins
- Plugins extend LegalWork/OpenCode with custom tools.
- Create plugins only when a reusable tool hook is actually needed; for most workflow memory, prefer a skill.
