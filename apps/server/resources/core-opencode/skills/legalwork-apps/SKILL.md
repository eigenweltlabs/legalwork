---
name: legalwork-apps
description: >-
  Build a LegalWork app: a small tool the user opens inside LegalWork and enters data into, kept in Back
  Office. Use when the user asks to "build me an app", "make a tool / tracker / form / checklist / small
  dashboard with inputs", "bau mir eine App", "ein Tool / einen Tracker / ein Formular / eine Eingabemaske",
  or wants something they can click through. This is the only way to make something the user opens in
  LegalWork and pins to the sidebar.
---

# LegalWork apps

A LegalWork app is a small React app in a folder of the current project. Once registered with
`legalwork_app_register`, the user opens it from its link as a page, pins it to the sidebar, or opens it as a tab in
a project. LegalWork runs the registered snapshot in a sandboxed frame with no
network and no browser storage; its only way out is `@legalwork/app-kit`, whose `db` and record components read and
write Back Office records. Revisions, the audit trail, permissions, offline use and team sync come with it.

Files alone never open anywhere. For a read-only chart or report, create a dashboard instead.

## Workflow

1. **Discover the data.** Call `legalwork_back_office_discover` and read the objects, field IDs, types, select
   options and relations the firm has.
2. **Reuse, then declare.** Use the firm's objects (`matters`, `clients`, `people`, …) where they fit. Declare only
   what is missing under `data.objects` in `app.json`: a new object, or new fields on an existing one. LegalWork
   offers to add them when the user opens the app; nothing existing is changed or removed.
3. **Write the folder** `Apps/<id>/` in the current project: `app.json`, `icon.svg`, `src/App.tsx` (default export:
   the root component), more files under `src/` as needed.
4. **Register** it with `legalwork_app_register` and `path: "Apps/<id>"`.
5. **Fix and register again** until `ok` is `true`. Every error names its file, line and a hint. Warnings do not
   block registration but usually mean something will not work. Register again after every change: LegalWork runs
   the registered snapshot, not the folder. Raise `version` when you change a registered app.
6. **Give the user the link.** The result's `app.url` opens the app (`legalwork://app/apps/<id>`). Write it as a
   Markdown link with the app's name, for example
   [Deadline tracker](legalwork://app/apps/deadline-tracker), and tell them they can pin the app to the sidebar from
   its page or under **Customize navigation > "Add apps…"**. If they report that it does not work, read
   `legalwork_app_issues`.

The full contract (every `app.json` field, issue code, kit export and its exact signature) is in
`references/contract.md`: read it with `legalwork_skill_read`, `name="legalwork-apps"`,
`path="references/contract.md"` before using anything not shown below.

## Hard rules

- **Imports:** only `react`, `@legalwork/app-kit` and the app's own files (`./…`). No npm packages, no `import()`.
  Import exactly the names the contract lists; type-only imports (`import type { AppRecord } from
  "@legalwork/app-kit"`) are removed when compiling.
- **No network, no storage:** no `fetch`, `XMLHttpRequest`, `WebSocket`, images or fonts from a URL; no
  `localStorage`, `sessionStorage`, `indexedDB` or `document.cookie`. Keep what the user is doing in React state and
  everything that must last in Back Office records.
- **Permissions:** list every object the code touches under `permissions.backOffice`: `read` for reading, `write`
  for creating and changing records (writing includes reading). Also list under `read` every object a shown relation
  points at (a deadline's `matter` needs `"matters"`), because showing a relation reads the related record.
- **Values:** a record's field values are under `values`, keyed by field ID. A relation holds record IDs (an array
  for a multiple relation), never names. Money is `money(1250.5, "EUR")`, never a bare number. Dates are
  `YYYY-MM-DD` strings.
- **Components:** build with the kit's components (`Page`, `Section`, `Card`, `Field`, `Button`, `RecordTable`,
  `RecordForm`, …). Use `Page` once, at the root. Wrap every form control in a `Field`.
- **Styling:** Tailwind classes, colours only through the theme: `bg-background`, `text-foreground`,
  `text-muted-foreground`, `border-border`, `bg-muted`, `bg-primary text-primary-foreground`. Never hard-coded
  colours (`#123456`, `text-blue-600`, inline `style` colours): the app follows the user's light or dark theme.
- **Writes answer the user:** before showing an app LegalWork starts it once hidden (`useAppContext().mode ===
  "check"`), where every write is refused. Write only in event handlers (a click, a submit), never while rendering
  or in an effect that runs on start.
- **Options from the model:** for select fields use `OptionSelect`, `FieldInput` or `useObject` rather than copying
  the options into the code; the firm maintains them in Back Office.

## Conflicts and errors

- `db` calls and the hooks throw or return an `AppError` with a `code`: `scope` (the object is missing from
  `permissions`), `forbidden` (the user may not do this), `invalid` (Back Office refused the values: show
  `message`), `not_found`, `unavailable`. Show such errors in the app; `RecordForm` already does.
- `update()` throws `ConflictError` only when someone else changed the same fields since the app read them. Its
  `current` is the record as it is now: show it and let the user decide.
- Registration issues `object_unknown`, `field_unknown`, `scope_undeclared` and `data_*` are about IDs: compare them
  with `legalwork_back_office_discover` and `app.json`. `data_setup_needed` is a warning and needs no fix.
- `id_taken`: another app uses the ID. Choose another `id`; never remove the user's other app.

## Example: deadline tracker

A custom object declared in `data.objects`, a filtered `RecordTable`, and a `Dialog` with a `RecordForm` to create
and edit records.

#### `Apps/deadline-tracker/app.json`

```json
{
  "id": "deadline-tracker",
  "name": "Deadline tracker",
  "description": "Court, statutory and contract deadlines across matters, soonest first.",
  "version": "1.0.0",
  "runtime": 1,
  "surfaces": ["page"],
  "permissions": {
    "backOffice": { "read": ["matters", "people"], "write": ["deadlines"] }
  },
  "data": {
    "objects": [
      {
        "id": "deadlines",
        "label": "Deadline",
        "plural": "Deadlines",
        "description": "A date by which something must be done in a matter.",
        "icon": "calendar",
        "fields": [
          { "id": "name", "label": "What is due", "type": "text" },
          { "id": "dueOn", "label": "Due on", "type": "date", "required": true },
          { "id": "matter", "label": "Matter", "type": "relation", "target": "matters", "required": true },
          { "id": "kind", "label": "Kind", "type": "select", "options": ["Court", "Statutory", "Contract", "Internal"] },
          { "id": "status", "label": "Status", "type": "select", "options": ["Open", "Done"], "required": true },
          { "id": "responsible", "label": "Responsible", "type": "relation", "target": "people" },
          { "id": "notes", "label": "Notes", "type": "text" }
        ]
      }
    ]
  }
}
```

#### `Apps/deadline-tracker/icon.svg`

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="17" rx="2"/><path d="M3 9h18M8 2v4M16 2v4M12 12v4l2 1"/></svg>
```

#### `Apps/deadline-tracker/src/App.tsx`

```tsx
import { useState } from "react";
import { Button, Dialog, OptionSelect, Page, RecordForm, RecordTable, Stack, ui } from "@legalwork/app-kit";

export default function App() {
  const [status, setStatus] = useState<string | null>("Open");
  const [editing, setEditing] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const close = () => {
    setCreating(false);
    setEditing(null);
  };

  return (
    <Page
      title="Deadlines"
      description="Every deadline across your matters, soonest first."
      actions={<Button icon="plus" onClick={() => setCreating(true)}>New deadline</Button>}
    >
      <Stack direction="row" gap={2} align="center">
        <span className="text-sm text-muted-foreground">Status</span>
        <div className="w-48">
          <OptionSelect object="deadlines" field="status" value={status} onChange={setStatus} placeholder="Any status" clearable />
        </div>
      </Stack>
      <RecordTable
        object="deadlines"
        columns={["name", "dueOn", "matter", "responsible", "status"]}
        where={status ? { status } : undefined}
        sort="dueOn"
        emptyText="No deadlines here yet."
        onRowClick={(record) => setEditing(record.id)}
      />
      <Dialog
        open={creating || editing !== null}
        onOpenChange={(open) => { if (!open) close(); }}
        title={editing ? "Edit deadline" : "New deadline"}
      >
        <RecordForm
          object="deadlines"
          recordId={editing ?? undefined}
          defaults={{ status: "Open" }}
          submitLabel="Save deadline"
          onSaved={() => {
            ui.toast("Deadline saved", "success");
            close();
          }}
          onCancel={close}
        />
      </Dialog>
    </Page>
  );
}
```

## Example: a form built by hand

Opening a matter for an existing client with `Field`, `Input`, `RecordSelect` and `db.table().create()`. The
`clients` field of a matter is a multiple relation, so it takes an array of record IDs.

#### `Apps/matter-intake/app.json`

```json
{
  "id": "matter-intake",
  "name": "Matter intake",
  "description": "Open a new matter for an existing client in one step.",
  "version": "1.0.0",
  "runtime": 1,
  "permissions": {
    "backOffice": { "read": ["clients"], "write": ["matters"] }
  }
}
```

#### `Apps/matter-intake/icon.svg`

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M9 3v3h6V3M12 10v6M9 13h6"/></svg>
```

#### `Apps/matter-intake/src/App.tsx`

```tsx
import { useState } from "react";
import { AppError, Button, Card, CardContent, Field, Input, Page, RecordSelect, Stack, db, ui } from "@legalwork/app-kit";

export default function App() {
  const [name, setName] = useState("");
  const [client, setClient] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function open() {
    setSaving(true);
    setError(null);
    try {
      const matter = await db.table("matters").create({ name: name.trim(), clients: client ? [client] : [] });
      ui.toast(`Opened ${name.trim()}`, "success");
      ui.openRecord("matters", matter.id);
      setName("");
      setClient(null);
    } catch (caught) {
      setError(caught instanceof AppError ? caught.message : "The matter could not be opened.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Page title="Matter intake" width="narrow">
      <Card>
        <CardContent>
          <Stack gap={4}>
            <Field label="Matter name" required error={error ?? undefined}>
              <Input value={name} onChange={setName} placeholder="Example GmbH v. Sample AG" autoFocus />
            </Field>
            <Field label="Client" required>
              <RecordSelect object="clients" value={client} onChange={setClient} placeholder="Search clients" />
            </Field>
            <Button loading={saving} disabled={!name.trim() || !client} onClick={open}>Open matter</Button>
          </Stack>
        </CardContent>
      </Card>
    </Page>
  );
}
```
