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

A LegalWork app is a small React app in a folder of the current project. `legalwork_app_register` has LegalWork
check it and show it to the user as a **preview** in a tab beside the chat. The user looks at it, asks for changes,
and saves it to their App library with **Save** in that tab; only then is it their app (or its new version), which
they can pin to the sidebar, open in any project and share with their firm. LegalWork runs the checked snapshot in a
sandboxed frame with no network and no browser storage; its only way out is `@legalwork/app-kit`, whose `db` and
record components read and write Back Office records. Revisions, the audit trail, permissions, offline use and team
sync come with it.

Files alone never open anywhere. For a read-only chart or report, create a dashboard instead.

## Workflow

1. **Discover the data.** Call `legalwork_back_office_discover` and read the objects, field IDs, types, select
   options and relations the firm has.
2. **Reuse, then declare.** Use the firm's objects (`matters`, `clients`, `people`, …) where they fit. Declare only
   what is missing under `data.objects` in `app.json`: a new object, or new fields on an existing one. LegalWork
   offers to add them when the user opens the app; nothing existing is changed or removed.
3. **Write the folder** `Apps/<id>/` in the current project: `app.json` (with the `category` the App library sorts
   it under), `icon.svg`, `src/App.tsx` (default export: the root component), more files under `src/` as needed.
   The icon is a real app icon, a coloured tile with one bold symbol: load the `legalwork-app-icon` skill and design
   it with that. It is the app's face in the App library, on its tab and in the sidebar.
4. **Show it** with `legalwork_app_register` and `path: "Apps/<id>"`. LegalWork checks the folder and opens the
   preview in a tab beside the chat.
5. **Fix and call it again** until `ok` is `true`. Every error names its file, line and a hint. Warnings do not
   block the preview but usually mean something will not work, or could be built better: act on them unless the user
   asked for exactly that. Call it again after every change: LegalWork runs the snapshot it checked, not the folder,
   and the preview follows. Raise `version` when you change an app the user already saved.
6. **Hand over.** Tell the user the preview is open beside the chat and that **Save** in that tab puts it into their
   App library, as a new app or as the new version of one; you cannot save it for them. Until they save, the version
   they saved before stays what the library, the sidebar and their firm have. Also give them the app's link
   (`app.url`, `legalwork://app/apps/<id>`) as a Markdown link with the app's name, for example
   [Deadline tracker](legalwork://app/apps/deadline-tracker): in a project it opens the app in a tab. Once saved,
   they can pin it to the sidebar from the App library. If they report that it does not work, read
   `legalwork_app_issues`.
7. **Errors come to you.** When the preview runs into an error while the user has it open, LegalWork tells them that
   you already know, and tells you: in the reminder about open apps with your next tool result or message, or as a
   note in this chat when you had already finished. Fix the files and register again without waiting to be asked.

The full contract (every `app.json` field, issue code, kit export and its exact signature) is in
`references/contract.md`: read it with `legalwork_skill_read`, `name="legalwork-apps"`,
`path="references/contract.md"` before using anything not shown below.

## Rules LegalWork enforces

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
- **Links:** the app's frame never leaves its page. A link to a section of the app (`<a href="#result">`) scrolls
  there; a link to a website does nothing. Open a Back Office record with `ui.openRecord(objectId, id)`.
- **Writes answer the user:** before showing an app LegalWork starts it once hidden (`useAppContext().mode ===
  "check"`), where every write is refused. Write only in event handlers (a click, a submit), never while rendering
  or in an effect that runs on start.
- **Options from the model:** for select fields use `OptionSelect`, `FieldInput` or `useObject` rather than copying
  the options into the code; the firm maintains them in Back Office.

## How to model what the app keeps

Everything the user enters and wants back later is a Back Office record, with **one field per value**:

- Give every input its own field of the right type: a weight is a `number`, a date a `date`, a choice a `select`, an
  amount a `currency`, a person or matter a `relation`. Declare them in `data.objects`.
- Never store JSON or any other packed text in a field (`JSON.stringify(inputs)` into a `text` field, a
  comma-separated list, key=value lines). Packed values cannot be searched, filtered, sorted, shown or edited in
  Back Office, used in dashboards, merged when two people edit, or read by the assistant.
- Something the user saves to reuse (a scenario, a template, a preset, a calculation with its inputs) is an object
  of its own with one field per input, plus a `name`.
- A list inside a record (the drinks of a calculation, the items of an invoice) is a second object whose records
  each hold a `relation` to their parent; list them with `where: { parent: id }`. A short list of plain texts can be
  a `textList` field.
- Values the app computes from the inputs are computed again when shown; store a result only when it must stay as it
  was (then as its own field).

## Defaults, not limits

Follow these unless the user asks for something else. When they do, build what they ask for.

- **Components:** the kit's components (`Page`, `Section`, `Card`, `Field`, `Button`, `RecordTable`,
  `RecordForm`, …) make an app that looks and behaves like LegalWork with little code: `Page` once at the root,
  every form control in a `Field`. Your own markup and components are fine where the kit has nothing that fits.
- **Styling:** by default use the theme's colours (`bg-background`, `text-foreground`, `text-muted-foreground`,
  `border-border`, `bg-muted`, `bg-primary text-primary-foreground`), so the app looks at home and follows the
  user's light or dark theme. Nothing about styling is blocked. When the user wants a look of their own (their
  colours, a brand palette, a bold landing section, large type, their layout), build exactly that: every Tailwind
  class works, including fixed and arbitrary colours (`bg-yellow-400`, `bg-[#ffd400]`, `text-[#111]`), and so do
  inline styles and your own `.css` file. With fixed colours, set background and text together so it stays readable
  in light and dark. Fonts and images cannot be loaded from the internet: use the app's own files (SVG, CSS) and
  the fonts the system has.

## The assistant uses the app too

An app that is open in a project can be read and filled in by the user's assistant, in this chat and in any later
one: `legalwork_app_view` returns what the app shows as an outline (headings, text, every field with its label, kind,
choices and value, every button, tables row by row), and `legalwork_app_use` sets fields and presses a button. Users
ask for exactly this: "fill the form from this PDF" with the app open. Build so it works well:

- **Use the kit's controls inside a `Field` with a label** (`Input`, `Select`, `DateInput`, `MoneyInput`,
  `RecordSelect`, `FieldInput`, `RecordForm`, …). They say what they are and take a value directly: a date as a
  date, a choice by its label, a record by its name.
- **Plain elements work when they are the right ones:** `<input>`, `<select>` and `<textarea>` with a `<label>`, and
  `<button>` for everything that is pressed. A `div` with `onClick` is found only when it shows a pointer
  (`cursor-pointer`), and has no name unless you give it `aria-label`.
- **Name things.** Every field has a label, every button a text or an `aria-label` that says what it does ("Save
  check", not an icon alone). Fields of the same label are told apart by the heading above them: use headings.
- **Say in the app what is wrong:** an error next to its field (`Field error=…`) or in an `Alert`. That is what the
  assistant reads back when a value is refused or a button stays disabled.
- **Ask with `ui.confirm` before what cannot be undone.** Only the user answers that question; the assistant sees
  it and leaves it to them.
- **Check your own work:** after registering, `legalwork_app_view` on the preview shows whether every field and
  button is there under the name you meant.

## Conflicts and errors

- `db` calls and the hooks throw or return an `AppError` with a `code`: `scope` (the object is missing from
  `permissions`), `forbidden` (the user may not do this), `invalid` (Back Office refused the values: show
  `message`), `not_found`, `unavailable`. Show such errors in the app; `RecordForm` already does.
- `update()` throws `ConflictError` only when someone else changed the same fields since the app read them. Its
  `current` is the record as it is now: show it and let the user decide.
- The issues `object_unknown`, `field_unknown`, `scope_undeclared` and `data_*` are about IDs: compare them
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
  "category": "deadlines",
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
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4C7DFF"/><stop offset="1" stop-color="#1B3FC4"/></linearGradient>
    <linearGradient id="shine" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".22"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/></linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <rect width="512" height="512" fill="url(#shine)"/>
  <rect x="124" y="150" width="264" height="240" rx="40" fill="#0F2A8A" opacity=".25" transform="translate(0 10)"/>
  <rect x="124" y="150" width="264" height="240" rx="40" fill="#fff"/>
  <path d="M124 190a40 40 0 0 1 40-40h184a40 40 0 0 1 40 40v34H124z" fill="#FF5A5F"/>
  <rect x="176" y="118" width="28" height="64" rx="14" fill="#fff"/>
  <rect x="308" y="118" width="28" height="64" rx="14" fill="#fff"/>
  <circle cx="256" cy="304" r="44" fill="#1B3FC4"/>
</svg>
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
  "category": "intake",
  "permissions": {
    "backOffice": { "read": ["clients"], "write": ["matters"] }
  }
}
```

#### `Apps/matter-intake/icon.svg`

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2DD4BF"/><stop offset="1" stop-color="#0F766E"/></linearGradient>
    <linearGradient id="shine" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".22"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/></linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <rect width="512" height="512" fill="url(#shine)"/>
  <path d="M124 176a32 32 0 0 1 32-32h66l36 36h98a32 32 0 0 1 32 32v136a32 32 0 0 1-32 32H156a32 32 0 0 1-32-32z" fill="#134E4A" opacity=".22" transform="translate(0 10)"/>
  <path d="M124 176a32 32 0 0 1 32-32h66l36 36h98a32 32 0 0 1 32 32v136a32 32 0 0 1-32 32H156a32 32 0 0 1-32-32z" fill="#fff"/>
  <path d="M256 236v84M214 278h84" stroke="#0F766E" stroke-width="30" stroke-linecap="round"/>
</svg>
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
