---
name: legalwork-apps
description: >-
  Build or change a LegalWork app: a small tool the user opens inside LegalWork and enters data into, kept in
  Back Office. Use when the user asks to "build me an app", "make a tool / tracker / form / checklist / small
  dashboard with inputs", "bau mir eine App", "ein Tool / einen Tracker / ein Formular / eine Eingabemaske",
  or wants something they can click through. Use it just as much for every wish about an app that exists:
  "change the deadline app", "can you make a button for …", "add a field", "make it blue", "ändere die App",
  "mach einen Button für …", "andere Farbe", also when they only mean the app open beside the chat. This is
  the only way to make or change something the user opens in LegalWork and pins to the sidebar.
---

# LegalWork apps

A LegalWork app is a small React app. You build it in a folder of the current project, the app's **working copy**.
`legalwork_app_register` has LegalWork check it and show it to the user as a **preview** in a tab beside the chat.
The user looks at it, asks for changes, and saves it to their App library with **Save** in that tab; only then is it
their app (or its new version). Saved apps are kept in one place for all projects, outside every project: the user
pins them to the sidebar, opens them in any project and **publishes** them to their firm's **Firm App Store**, and
republishes after saving a new version. LegalWork runs the checked snapshot in a
sandboxed frame without browser storage, and without network unless its `app.json` asks for internet access; its way out to LegalWork is `@legalwork/app-kit`, whose `db` and
record components read and write Back Office records and whose `tasks`, `calendar` and `deadlines` reach the user's
tasks, their calendar and LegalWork's deadline calculator; `web.fetch` sends a request to another service the app
uses, with the member's keys put in by LegalWork. Revisions, the audit trail, permissions,
offline use and team sync come with it.

Files alone never open anywhere. For a read-only chart or report, create a dashboard instead.

## What the user says, and what you do

The user talks about the app, never about how it is made: "build me an app for …", "change the deadline app",
"can you make a button for …", "make this blue". From that alone you do every step yourself.

- **Never ask the user** to register anything, to name a folder or to say where an app is. Copying, checking and
  registering are yours, every time, without being asked.
- **Find the app yourself.** "The app", "this", "here" or a wish with no app named means the app open beside the
  chat (the reminder about open apps names it). Otherwise find the name they used in `legalwork_app_list`. Both say
  how to change it: a preview of this project by changing the files in its folder; a saved app after
  `legalwork_app_copy`. When an app has a preview, the user means the preview, which is what they see. Ask which app
  they mean only when several fit equally well, and then by name.
- **Bring an app back when they miss it.** A preview the user discarded, or a tab that says the app is not
  available, loses nothing: the app's files stay in its folder of the project. When they want it back ("show me the
  app again", "the preview is gone", or a change to an app that is in no list), call `legalwork_app_register` with
  that folder again; `legalwork_app_list` names such folders under `notShown`. Build it anew only when the files are
  really gone.
- **Make the change they asked for** and leave the rest of the app as it is.
- **The app does its job itself.** An app they ask for to calculate, check or track something does exactly that, in
  the app and with its own logic, while they use it. Never build an app that only collects inputs and sends the user
  back to the chat for the result. That holds for legal subject matter too: put the rule into the app's code, and let
  the app show which rule it applied and how it got to the result. The one thing an app never works out itself is a
  legal deadline: LegalWork calculates it (see *Deadlines, the calendar, tasks and the project*). Hand something to
  the assistant from the app (`ui.askAssistant`) only when the user asks for exactly that.
- **Speak about the app, not about your work.** Say what it does or shows now, in a sentence or two and in the user's
  words: "The table has an Export button now." Never mention folders, files, paths, registering, checks, builds,
  working copies, logs or tool names.

## Workflow

1. **Discover the data.** Call `legalwork_back_office_discover` and read the objects, field IDs, types, select
   options and relations the firm has.
2. **Reuse, then declare.** Use the firm's objects (`matters`, `clients`, `people`, …) where they fit. Declare only
   what is missing under `data.objects` in `app.json`: a new object, or new fields on an existing one. LegalWork
   offers to add them when the user opens the app; nothing existing is changed or removed.
3. **Design it.** Decide what the user should see first and which shape fits the job (see *Make it good to use*).
   When the request leaves the look open, choose yourself and say in your hand-over what you chose.
4. **Write the folder** `Apps/<id>/` in the current project: `app.json` (with the `category` the App library sorts
   it under), `icon.svg`, `src/App.tsx` (default export: the root component), more files under `src/` as needed.
   Write `app.json`, the icon and a first screen first and show them (step 5) before you build the rest.
   The icon is a real app icon, a coloured tile with one bold symbol: load the `legalwork-app-icon` skill and design
   it with that. It is the app's face in the App library, on its tab and in the sidebar.
   **To change an app the user already saved**, never rebuild it from memory or from an old folder: call
   `legalwork_app_copy` with its `id` (from `legalwork_app_list`). It writes the saved version's files into
   `Apps/<id>/` of this project (or the `path` you give), and you change them there. Make a fresh copy each time you
   start changing an app: a copy made before someone saved the app again is refused when you register it
   (`app_changed`), so that no change undoes another. A firm app can be copied to read it or to build on it; saved
   as the user's own, it needs another `id`.
5. **Show it early** with `legalwork_app_register` and `path: "Apps/<id>"`. LegalWork checks the folder, opens the
   preview in a tab beside the chat and from then on **watches the folder**: a moment after you change its files it
   checks them again and the tab shows the new preview by itself, so the user watches the app grow while you work. A
   change that does not pass keeps the preview as it was. A working copy made with `legalwork_app_copy` is watched
   from the start: its first change becomes the preview.
6. **Check, fix, call it again.** When a change is done, call `legalwork_app_register` again: it waits for the check
   and for the preview to start, and lists every issue with file, line and a hint. Fix every error until `ok` is
   `true`. Warnings do not block the preview but usually mean something will not work, or could be built better: act
   on them unless the user asked for exactly that. What each automatic build found, every start of the preview and
   what the app wrote with `console.log` and friends are in its **log**, `.legalwork/preview.log` in the working copy
   (every result names it under `log`, relative to the project); read it when the app does not behave as you expect.
   Raise `version` when you change an app the user already saved.
7. **Hand over.** Say what the app does or shows now, in a sentence or two. The first time you hand over an app or
   a new version in a chat, give them its link (`app.url`, `legalwork://app/apps/<id>`) as a Markdown link with the
   app's name, for example [Deadline tracker](legalwork://app/apps/deadline-tracker), and add one short sentence
   that **Save** in the tab keeps it in their App library; you cannot save it for them. After later changes, say
   only what changed. What you know for when they ask: until they save, the version they saved before stays what the
   library, the sidebar and their firm have; an app they published to the Firm App Store is not updated there by
   saving, the App library offers **Republish** for that; once saved, they can pin it to the sidebar from the App
   library. If they report that it does not work, read `legalwork_app_issues`.
8. **Errors come to you.** When the preview runs into an error while the user has it open, LegalWork tells them that
   you already know, and tells you: in the reminder about open apps with your next tool result or message, or as a
   note in this chat when you had already finished. Fix the files and register again without waiting to be asked,
   and tell the user only that it works again and what was wrong with it in their terms.
   The log in the working copy has the rest: each start and what the app wrote to its console.

The full contract (every `app.json` field, issue code, kit export and its exact signature) is in
`references/contract.md`: read it with `legalwork_skill_read`, `name="legalwork-apps"`,
`path="references/contract.md"` before using anything not shown below. That tool reads this skill once it is
loaded with `legalwork_skill_load`, `name="legalwork-apps"`; never read the file by its folder path.

## Rules LegalWork enforces

- **Imports:** only `react`, `@legalwork/app-kit` and the app's own files (`./…`). No npm packages, no `import()`.
  Import exactly the names the contract lists; type-only imports (`import type { AppRecord } from
  "@legalwork/app-kit"`) are removed when compiling.
- **Other services, two ways, both over HTTPS.** Without a key (a public API for the weather, exchange rates, a
  public register): set `"internet": true` under `permissions` in `app.json` and use `fetch`, `XMLHttpRequest`,
  `WebSocket` or `EventSource`; without it every such request fails. Turn it on yourself whenever what the user asks
  for needs such a service, never to load fonts, images or code: scripts, styles, fonts and images never load from a
  URL, not even with it (show an image a service returns with `fetch` and `URL.createObjectURL`). The user and their
  firm see in the App Store that the app has internet access. Use services that answer apps
  (`Access-Control-Allow-Origin: *`); a request can fail, so catch it and show the user what went wrong.
- **With a key** (a PEP or sanctions screening, a paid register): use `web.fetch` from the kit, which LegalWork's
  server sends; it needs no `internet`. Declare each key it needs in `app.json` under `secrets`, with a name in
  capitals (`PEP_API_KEY`), what the member enters, and the hosts it is sent to; write `secret("PEP_API_KEY")` where
  the request needs it. A key works only in `web.fetch`: in a `fetch` of the app's own, `secret()` is the placeholder
  `{{secrets.PEP_API_KEY}}`, never the value. You never see a key's value. When a key is not entered yet
  (`legalwork_app_list` says so) or the user says one is wrong, call `legalwork_app_secret_request`: LegalWork asks
  the user in a secure card in the chat and tells you only whether a key is entered now. Never ask for a key in the chat, never
  build a field for one into the app, and never write one into a file. When the app's `web.fetch` needs a key that
  is missing, LegalWork asks the user beside the app and sends the request once it is entered.
- **No storage:** no `localStorage`, `sessionStorage`, `indexedDB` or `document.cookie`. Keep what the user is doing
  in React state and everything that must last in Back Office records.
- **Permissions:** list every object the code touches under `permissions.backOffice`: `read` for reading, `write`
  for creating and changing records (writing includes reading). Also list under `read` every object a shown relation
  points at (a conflict check's `matter` needs `"matters"`), because showing a relation reads the related record. An app
  that uses the user's tasks or the calendar asks for that too: `"tasks"` and `"calendar"` under `permissions`, each
  `"read"` or `"write"` (writing includes reading). Ask only for what the app uses; the user sees the list on the
  app's page, and LegalWork refuses every call the list does not cover.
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

Everything the user enters and wants back later is a Back Office record, with **one field per value**. Deadlines and
to-dos are the exception: they go into the calendar and the tasks LegalWork already has (next section).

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

## Deadlines, the calendar, tasks and the project

LegalWork keeps these already. An app uses them and keeps no list of its own beside them:

- **A legal deadline is calculated by LegalWork, never by the app.** `deadlines.calculate(input)` applies tested
  rules (periods of the ZPO and the BGB, the appeal periods of §§ 517 and 520 ZPO, clear days under the CPR, FRCP 6)
  with weekends, the holidays of the court's place and the sources they rest on. Write no date arithmetic for a
  period: no adding of months, no holiday table, no weekend check. Collect the facts the rule needs in the app's
  form (*Deadline rules* in `references/contract.md` lists them per rule), call `calculate`, and show the day with
  its `trace` and `sources`. When it rejects with `invalid`, show its `message`: it names the fact that is missing
  or says that no rule covers the case. Send only facts the user gave, and never fall back to a date worked out in
  the app. A period no rule covers is a date the user enters.
- **A deadline belongs in the calendar.** `calendar.addDeadline({ title, input })` has LegalWork calculate from the
  same facts and enter the day with its calculation; `calendar.add` enters a date somebody set (a hearing, a date
  the court fixed). Show what is due with `useCalendar`. Never keep deadlines in a Back Office object of the app's
  own: they would be missing from the Calendar, its reminders and the assistant's view of the project.
- **The user works on an entry in the app.** `calendar.confirm(entry)` is their "checked" for an entry that says
  Needs review, `calendar.update(entry, { status: "completed" })` marks it done, `calendar.update(entry, { title })`
  changes what they edited, `calendar.update(entry, { input })` has LegalWork calculate a deadline again from
  corrected facts, and `calendar.remove(entry)` moves it to the Calendar's trash (ask with `ui.confirm` first). Pass
  the entry as `useCalendar` gave it: keep the ID of what the user picked and take the entry from the list. When it
  was saved elsewhere since, the call rejects with `conflict`; show the message, the list has read it again already.
- **What someone has to do is a task.** `tasks.create`, `tasks.update` and `useTasks` work on the tasks of
  LegalWork's Tasks page, with status, due date, assignee and project. Never keep to-dos in a Back Office object.
- **Start from the project, and never require one.** Opened in a project, the app knows it:
  `useAppContext().project`, and `useProjectRecords("matters")` gives the matter the project is assigned to
  (`"clients"`: its client). Where the app shows what the user filled in about the project (matter number, court,
  client), `useProject()` gives those fields, with `"project": "read"` under `permissions`; null on a page of its
  own. Fill that in instead of asking for it; entries and tasks go to that project by
  themselves. On a page of its own the app saves all the same: the entry belongs to no project and shows in the
  user's Calendar. Offer a project there as a choice the user may leave empty (`useProjects` in a `Combobox` with
  `clearable`, passed as `projectId`), and never hide or block saving because none is open or chosen.

## Make it good to use

An app earns its place in the sidebar when it does one job better than a list in Back Office would. Design every app
for its job; the kit is a box of parts to pick from, and no two apps need to look alike.

- **Start from the job.** Think about what the user does with the app and how often, then pick the shape that fits:
  a countdown or a calendar for deadlines, a total that updates while they type for a calculator, a few short steps
  for an intake, ticks with a progress bar for a checklist, a board for things that move through stages, a split view
  for working through a queue. A table with a "New" button fits when the job is going through a list.
- **Lead with what matters.** The answer, the next deadline, the open count or the total goes at the top, large.
  Details come below it, smaller.
- **Answer at once.** Compute while the user types, tick things off in place, confirm a save with a short
  `ui.toast`, and let every empty state say what to do first. Short transitions (`transition`, `duration-200`) make
  it feel alive; keep motion quick and quiet.
- **Give it a character of its own:** an accent colour that matches its icon, its own header, layout and type sizes,
  a colour per status, small illustrations drawn in SVG. It may look different from the rest of LegalWork as long as
  it looks deliberate and stays readable.
- **Keep it light.** Few fields per screen, sensible defaults, the first field focused, Enter submits. Take from Back
  Office what it already knows: pick the matter and fill in its client instead of asking for both.
- **The user's wishes come first.** When they describe a look, a layout, a workflow or their firm's brand, build
  exactly that, even where it departs from everything above.

### What you can use

Nothing about the look is fixed. Every Tailwind class works, including fixed and arbitrary colours (`bg-yellow-400`,
`bg-[#ffd400]`, `text-[#111]`), gradients and grids, and so do inline styles and your own `.css` files. Draw
illustrations as SVG in the app's own files; fonts and images never load from a URL, so use the fonts
the system has.

- **Kit components save work where they fit:** `Field` and the controls, `RecordSelect`, `RecordForm`,
  `RecordTable`, `Dialog`, `Empty`, `Alert`. They bring labels the assistant reads, loading and error states, and
  light and dark. Mix them freely with your own markup; `Page` and `Card` are one way to frame an app among many.
- **Light and dark:** the theme's colours (`bg-background`, `text-foreground`, `text-muted-foreground`,
  `border-border`, `bg-muted`, `bg-primary text-primary-foreground`) follow the user's theme by themselves. With a
  fixed colour, set background and text together (`bg-[#14a3bf] text-white`) or add a `dark:` variant, so every part
  stays readable in both.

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

- The data calls and the hooks throw or return an `AppError` with a `code`: `scope` (the object, the tasks or the
  calendar are missing from `permissions`), `forbidden` (the user may not do this), `invalid` (Back Office refused
  the values, or the deadline calculator the facts: show `message`), `conflict` (a calendar entry was saved
  elsewhere since the app read it), `not_found`, `unavailable` (not now, or not here: `ui.askAssistant` outside a
  project), `secret_missing` (`web.fetch` needs a key the user did not enter when LegalWork asked: `details.name`). Show such
  errors in the app; `RecordForm` already does.
- `update()` throws `ConflictError` only when someone else changed the same fields since the app read them. Its
  `current` is the record as it is now: show it and let the user decide.
- The issues `object_unknown`, `field_unknown`, `scope_undeclared` and `data_*` are about IDs: compare them
  with `legalwork_back_office_discover` and `app.json`. `data_setup_needed` is a warning and needs no fix.
- `id_taken`: another app uses the ID. Choose another `id`; never remove the user's other app.

## Example: deadline tracker

Appeal deadlines. Leads with the next deadline as a countdown coloured by how close it is and lists the rest below
it, all read from the calendar. **New deadline** asks for the facts, has LegalWork calculate the day and shows how it
got there, then adds it to the calendar: of the project the app is open in, and on a page of its own of the project
the user picks, or of none. A deadline opens with its calculation, where the user confirms it, marks it done, makes
it a task or removes it. The app holds no date logic for the period and keeps no records of its own.

#### `Apps/deadline-tracker/app.json`

```json
{
  "id": "deadline-tracker",
  "name": "Deadline tracker",
  "description": "Appeal deadlines, calculated by LegalWork and entered into the calendar, soonest first.",
  "version": "1.0.0",
  "runtime": 1,
  "category": "deadlines",
  "surfaces": ["page"],
  "permissions": {
    "backOffice": { "read": ["matters"] },
    "tasks": "write",
    "calendar": "write"
  }
}
```

#### `Apps/deadline-tracker/icon.svg`

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FEFEFE"/><stop offset="1" stop-color="#ECECEC"/></linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <rect width="512" height="132" fill="#FF404A"/>
  <g fill="#1C1C1E"><circle cx="136" cy="228" r="22"/><circle cx="216" cy="228" r="22"/><circle cx="296" cy="228" r="22"/><circle cx="376" cy="228" r="22"/><circle cx="136" cy="308" r="22"/><circle cx="216" cy="308" r="22"/><circle cx="376" cy="308" r="22"/><circle cx="136" cy="388" r="22"/><circle cx="216" cy="388" r="22"/><circle cx="296" cy="388" r="22"/></g>
  <circle cx="296" cy="308" r="30" fill="#FF404A"/>
</svg>
```

#### `Apps/deadline-tracker/src/App.tsx`

```tsx
import { useState } from "react";
import type { CalendarEntry, DeadlineCalculation, DeadlineInput } from "@legalwork/app-kit";
import {
  AppError, Alert, Badge, Button, Checkbox, Combobox, DateInput, Dialog, Empty, Field, Input, Select, Spinner, calendar, cn,
  deadlines, formatDate, recordName, tasks, ui, useAppContext, useCalendar, useProjectRecords, useProjects,
} from "@legalwork/app-kit";

const PERIODS = { "de-zpo-517": "Appeal (§ 517 ZPO)", "de-zpo-520": "Grounds of appeal (§ 520 ZPO)" };
type Period = keyof typeof PERIODS;
const isPeriod = (value: string | null): value is Period => value !== null && value in PERIODS;

const LANDS = [
  { value: "BW", label: "Baden-Württemberg" }, { value: "BY", label: "Bayern" }, { value: "BE", label: "Berlin" },
  { value: "BB", label: "Brandenburg" }, { value: "HB", label: "Bremen" }, { value: "HH", label: "Hamburg" },
  { value: "HE", label: "Hessen" }, { value: "MV", label: "Mecklenburg-Vorpommern" }, { value: "NI", label: "Niedersachsen" },
  { value: "NW", label: "Nordrhein-Westfalen" }, { value: "RP", label: "Rheinland-Pfalz" }, { value: "SL", label: "Saarland" },
  { value: "SN", label: "Sachsen" }, { value: "ST", label: "Sachsen-Anhalt" }, { value: "SH", label: "Schleswig-Holstein" },
  { value: "TH", label: "Thüringen" },
];
const YES_NO = [{ value: "yes", label: "Yes" }, { value: "no", label: "No" }];

/** A day as YYYY-MM-DD, counted from today: the span of the calendar to show. The deadlines in it come from LegalWork. */
function day(offset: number): string {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** Whole days from today to an entry's day; negative once it has passed. */
function daysLeft(start: string): number {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((new Date(`${start.slice(0, 10)}T00:00:00`).getTime() - today.getTime()) / 86_400_000);
}

/** Red when it is close, orange within two weeks, green after that. Fixed colours with their own text colour read in both themes. */
function urgency(days: number): string {
  if (days <= 2) return "bg-[#ff3b30] text-white";
  if (days <= 14) return "bg-[#ff9500] text-white";
  return "bg-[#34c759] text-white";
}

function when(days: number): string {
  if (days < 0) return `${-days} ${days === -1 ? "day" : "days"} overdue`;
  if (days === 0) return "Due today";
  if (days === 1) return "Due tomorrow";
  return `In ${days} days`;
}

/** Where an entry belongs: its project, or none. */
function where(entry: CalendarEntry): string {
  return entry.general ? "No project" : entry.projectName;
}

/** The day and how LegalWork reached it. Shown wherever a calculated deadline is. */
function Calculation({ calculation }: { calculation: DeadlineCalculation }) {
  return (
    <div className="rounded-2xl bg-muted p-4 text-sm">
      <p className="text-2xl font-semibold tracking-tight">{formatDate(calculation.deadlineDay)}</p>
      <ol className="mt-3 list-decimal space-y-1 pl-5 text-muted-foreground">
        {calculation.trace.map((step, index) => <li key={index}>{step}</li>)}
      </ol>
      <p className="mt-3 break-all text-xs text-muted-foreground">Sources: {calculation.sources.join(" · ")}</p>
    </div>
  );
}

/** Asks for the facts, has LegalWork calculate the day, and adds it to the calendar. */
function NewDeadline({ matter, onAdded }: { matter: string; onAdded: () => void }) {
  // In a project's tab the deadline goes to that project. On a page of its own the user may pick one, or none.
  const { project } = useAppContext();
  const { projects } = useProjects();
  const [chosen, setChosen] = useState<string | null>(null);
  const [period, setPeriod] = useState<Period>("de-zpo-517");
  const [pronouncedOn, setPronouncedOn] = useState<string | null>(null);
  const [servedOn, setServedOn] = useState<string | null>(null);
  const [proof, setProof] = useState("");
  const [complete, setComplete] = useState(false);
  const [land, setLand] = useState<string | null>(null);
  const [municipality, setMunicipality] = useState("");
  const [assumptionDay, setAssumptionDay] = useState<string | null>(null);
  const [corpusChristi, setCorpusChristi] = useState<string | null>(null);
  const [calculation, setCalculation] = useState<DeadlineCalculation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Only what the user gave: a fact they left open is left out, and the calculator asks for it when the day depends on it.
  const input: DeadlineInput | null = !pronouncedOn || !servedOn || !land || !proof.trim() ? null : {
    rule: period, triggerDate: servedOn, pronouncementDate: pronouncedOn, region: land, source: proof.trim(),
    ...(complete ? { judgmentComplete: true } : {}),
    ...(municipality.trim() ? { municipality: municipality.trim() } : {}),
    ...(assumptionDay ? { catholicMunicipality: assumptionDay === "yes" } : {}),
    ...(corpusChristi ? { localCorpusChristi: corpusChristi === "yes" } : {}),
  };
  // A calculation is shown only for the facts it was made from: changing one drops it.
  function changing<T>(set: (value: T) => void) {
    return (value: T) => {
      set(value);
      setCalculation(null);
    };
  }

  async function run(action: (input: DeadlineInput) => Promise<void>, failed: string) {
    if (!input) return;
    setBusy(true);
    setError(null);
    try {
      await action(input);
    } catch (caught) {
      // The calculator's message names the missing fact, or says that no rule covers the case.
      setError(caught instanceof AppError ? caught.message : failed);
    } finally {
      setBusy(false);
    }
  }
  const calculate = () => run(async (given) => setCalculation(await deadlines.calculate(given)), "The deadline could not be calculated.");
  const add = () => run(async (given) => {
    await calendar.addDeadline({ title: matter ? `${PERIODS[period]} · ${matter}` : PERIODS[period], input: given, projectId: project ? project.id : chosen });
    ui.toast("Deadline added to the calendar", "success");
    onAdded();
  }, "The deadline could not be added.");

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void calculate(); }}>
      {!project && (
        <Field label="Project" hint="Leave empty for a deadline of no project. It is in your calendar either way.">
          <Combobox value={chosen} onChange={setChosen} options={projects.map((each) => ({ value: each.id, label: each.name }))} placeholder="No project" clearable />
        </Field>
      )}
      <Field label="Period" required>
        <Select
          value={period}
          onChange={changing((value) => { if (isPeriod(value)) setPeriod(value); })}
          options={Object.entries(PERIODS).map(([value, label]) => ({ value, label }))}
        />
      </Field>
      <div className="grid grid-cols-2 gap-4">
        <Field label="Judgment pronounced on" required><DateInput value={pronouncedOn} onChange={changing(setPronouncedOn)} /></Field>
        <Field label="Judgment served on" required><DateInput value={servedOn} onChange={changing(setServedOn)} /></Field>
      </div>
      <Field label="Proof of service" hint="The document the day of service is taken from." required>
        <Input value={proof} onChange={changing(setProof)} placeholder="Acknowledgement of receipt of 3 March 2026" />
      </Field>
      <Checkbox checked={complete} onChange={changing(setComplete)} label="The judgment was served complete, with its reasons" />
      <Field label="Bundesland of the court of appeal" required>
        <Combobox value={land} onChange={changing(setLand)} options={LANDS} placeholder="Choose" />
      </Field>
      {land === "BY" && (
        <div className="grid grid-cols-2 gap-4">
          <Field label="Municipality of the court"><Input value={municipality} onChange={changing(setMunicipality)} placeholder="Augsburg" /></Field>
          <Field label="Assumption Day a public holiday there?">
            <Select value={assumptionDay} onChange={changing(setAssumptionDay)} options={YES_NO} placeholder="Not known" clearable />
          </Field>
        </div>
      )}
      {(land === "SN" || land === "TH") && (
        <Field label="Corpus Christi a public holiday at the court's place?">
          <Select value={corpusChristi} onChange={changing(setCorpusChristi)} options={YES_NO} placeholder="Not known" clearable />
        </Field>
      )}
      {error && <Alert tone="danger" title="Not calculated">{error}</Alert>}
      {calculation && <Calculation calculation={calculation} />}
      <div className="flex justify-end">
        {calculation
          ? <Button icon="calendar" loading={busy} onClick={add}>Add to calendar</Button>
          : <Button type="submit" loading={busy} disabled={!input}>Calculate</Button>}
      </div>
    </form>
  );
}

export default function App() {
  const { project } = useAppContext();
  const { records: matters } = useProjectRecords("matters");
  const matter = matters[0] ? recordName(matters[0]) : "";
  const { entries, loading, error } = useCalendar({ from: day(-30), to: day(330) });
  const [adding, setAdding] = useState(false);
  // The open deadline by its ID, taken from the list: always as LegalWork last gave it, which a change needs.
  const [shownId, setShownId] = useState<string | null>(null);
  const [next, ...later] = entries.filter((entry) => entry.kind === "deadline" && entry.status === "active");
  const shown = entries.find((entry) => entry.id === shownId) ?? null;
  const nextDays = next ? daysLeft(next.start) : 0;

  async function makeTask(entry: CalendarEntry) {
    try {
      const task = await tasks.create({ title: entry.title, dueDate: entry.start, projectId: entry.general ? null : entry.projectId });
      ui.openTask(task.id);
    } catch (caught) {
      ui.toast(caught instanceof AppError ? caught.message : "The task could not be created.", "danger");
    }
  }

  /** A change to the open deadline. LegalWork refuses it when the entry was saved elsewhere since; its message says so. */
  async function change(action: () => Promise<unknown>, done: string) {
    try {
      await action();
      ui.toast(done, "success");
      setShownId(null);
    } catch (caught) {
      ui.toast(caught instanceof AppError ? caught.message : "The deadline could not be changed.", "danger");
    }
  }
  const confirm = (entry: CalendarEntry) => change(() => calendar.confirm(entry), "Deadline confirmed");
  const complete = (entry: CalendarEntry) => change(() => calendar.update(entry, { status: "completed" }), "Deadline done");
  async function remove(entry: CalendarEntry) {
    const sure = await ui.confirm({ title: `Remove "${entry.title}"?`, description: "It moves to the Calendar's trash, where you can restore it.", confirmLabel: "Remove", destructive: true });
    if (sure) await change(() => calendar.remove(entry), "Deadline removed");
  }

  return (
    <div className="mx-auto flex min-h-full max-w-3xl flex-col gap-8 px-6 py-10">
      <header className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight">Deadlines</h1>
          <p className="mt-1 text-sm text-muted-foreground">{project ? matter || project.name : "All projects"}</p>
        </div>
        <Button icon="plus" onClick={() => setAdding(true)}>New deadline</Button>
      </header>

      {loading ? (
        <Spinner label="Loading deadlines" />
      ) : error ? (
        <Alert tone="danger" title="The calendar could not be read">{error.message}</Alert>
      ) : !next ? (
        <Empty
          icon="calendar-clock"
          title="Nothing due"
          description="Add the first deadline; LegalWork calculates the day."
        />
      ) : (
        <>
          <section aria-label="Next deadline" className={cn("rounded-3xl p-8 transition-colors", urgency(nextDays))}>
            <p className="text-sm font-medium opacity-85">Next up · {where(next)}</p>
            <p className="mt-2 text-5xl font-semibold tracking-tight">{when(nextDays)}</p>
            <p className="mt-2 text-lg opacity-90">{next.title} · {formatDate(next.start)}</p>
            <div className="mt-6 flex gap-2">
              <Button variant="secondary" icon="list" onClick={() => setShownId(next.id)}>Open</Button>
              <Button variant="secondary" icon="list-checks" onClick={() => makeTask(next)}>Make it a task</Button>
            </div>
          </section>

          {later.length > 0 && (
            <section>
              <h2 className="mb-3 text-sm font-medium text-muted-foreground">After that</h2>
              <ul className="divide-y divide-border overflow-hidden rounded-2xl border border-border">
                {later.map((entry) => {
                  const days = daysLeft(entry.start);
                  return (
                    <li key={entry.id} className="flex items-center gap-4 px-4 py-3">
                      <span className={cn("flex size-12 shrink-0 flex-col items-center justify-center rounded-xl leading-none", urgency(days))}>
                        <span className="text-lg font-semibold">{Math.abs(days)}</span>
                        <span className="text-[10px] uppercase opacity-85">{days < 0 ? "late" : "days"}</span>
                      </span>
                      <button type="button" className="min-w-0 flex-1 cursor-pointer text-left" onClick={() => setShownId(entry.id)}>
                        <span className="block truncate font-medium">{entry.title}</span>
                        <span className="block truncate text-sm text-muted-foreground">{where(entry)} · {formatDate(entry.start)}</span>
                      </button>
                      {!entry.verified && <Badge tone="warning">Needs review</Badge>}
                      <Button variant="ghost" size="icon" icon="list-checks" label={`Make ${entry.title} a task`} onClick={() => makeTask(entry)} />
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
        </>
      )}

      <Dialog
        open={adding}
        onOpenChange={setAdding}
        title="New deadline"
        description={project ? "LegalWork calculates the day and enters it into this project's calendar." : "LegalWork calculates the day and enters it into your calendar."}
        size="lg"
      >
        <NewDeadline matter={matter} onAdded={() => setAdding(false)} />
      </Dialog>
      <Dialog
        open={shown !== null}
        onOpenChange={(open) => { if (!open) setShownId(null); }}
        title={shown?.title ?? ""}
        description={shown ? `${where(shown)} · ${formatDate(shown.start)}` : undefined}
        footer={shown && (
          <>
            <Button variant="ghost" icon="trash" onClick={() => remove(shown)}>Remove</Button>
            {!shown.verified && <Button variant="outline" icon="check" onClick={() => confirm(shown)}>Confirm</Button>}
            <Button icon="check-circle" onClick={() => complete(shown)}>Done</Button>
          </>
        )}
      >
        {shown?.calculation
          ? <Calculation calculation={shown.calculation} />
          : <p className="text-sm text-muted-foreground">This day was entered as a date. LegalWork has no calculation for it.</p>}
      </Dialog>
    </div>
  );
}
```

## Example: records of the app's own

A register kept in Back Office: the object is declared in `data.objects`, `RecordTable` lists and searches it, and a
`Dialog` with a `RecordForm` creates and edits. The kit's parts do the work; the app adds what matters first, the
number of potential conflicts still open.

#### `Apps/conflict-checks/app.json`

```json
{
  "id": "conflict-checks",
  "name": "Conflict checks",
  "description": "Every conflict check the firm ran, with its result and who ran it.",
  "version": "1.0.0",
  "runtime": 1,
  "category": "compliance",
  "permissions": {
    "backOffice": { "read": ["matters", "people"], "write": ["conflictChecks"] }
  },
  "data": {
    "objects": [
      {
        "id": "conflictChecks",
        "label": "Conflict check",
        "plural": "Conflict checks",
        "description": "A check of a prospective party against the firm's clients and matters.",
        "icon": "shield",
        "fields": [
          { "id": "name", "label": "Party checked", "type": "text" },
          { "id": "matter", "label": "Matter", "type": "relation", "target": "matters" },
          { "id": "checkedOn", "label": "Checked on", "type": "date", "required": true },
          { "id": "result", "label": "Result", "type": "select", "options": ["Clear", "Potential conflict", "Conflict"], "required": true },
          { "id": "checkedBy", "label": "Checked by", "type": "relation", "target": "people" },
          { "id": "notes", "label": "Notes", "type": "text" }
        ]
      }
    ]
  }
}
```

#### `Apps/conflict-checks/icon.svg`

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#8E7CFF"/><stop offset="1" stop-color="#5B45E0"/></linearGradient>
    <clipPath id="left"><circle cx="206" cy="256" r="112"/></clipPath>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <circle cx="206" cy="256" r="112" fill="#fff" fill-opacity=".5"/>
  <circle cx="306" cy="256" r="112" fill="#fff" fill-opacity=".5"/>
  <circle cx="306" cy="256" r="112" fill="#fff" clip-path="url(#left)"/>
</svg>
```

#### `Apps/conflict-checks/src/App.tsx`

```tsx
import { useState } from "react";
import { Button, Dialog, Page, RecordForm, RecordTable, ui, useRecords } from "@legalwork/app-kit";

export default function App() {
  const { records: unresolved } = useRecords("conflictChecks", { where: { result: "Potential conflict" } });
  const [editing, setEditing] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const close = () => {
    setCreating(false);
    setEditing(null);
  };

  return (
    <Page
      title="Conflict checks"
      description={unresolved.length === 0 ? "No potential conflict is open." : `${unresolved.length} potential ${unresolved.length === 1 ? "conflict" : "conflicts"} to resolve.`}
      actions={<Button icon="plus" onClick={() => setCreating(true)}>New check</Button>}
    >
      <RecordTable
        object="conflictChecks"
        columns={["name", "matter", "checkedOn", "result", "checkedBy"]}
        sort="-checkedOn"
        emptyText="No check yet. Record the first one with New check."
        onRowClick={(record) => setEditing(record.id)}
      />
      <Dialog
        open={creating || editing !== null}
        onOpenChange={(open) => { if (!open) close(); }}
        title={editing ? "Edit check" : "New check"}
      >
        <RecordForm
          object="conflictChecks"
          recordId={editing ?? undefined}
          submitLabel="Save check"
          onSaved={() => {
            ui.toast("Check saved", "success");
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

Opening a matter for an existing client: a header of its own in the icon's teal, then `Field`, `Input`,
`RecordSelect` and `db.table().create()`. The `clients` field of a matter is a multiple relation, so it takes an array
of record IDs.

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
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3FD0E0"/><stop offset="1" stop-color="#14A3BF"/></linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <path d="M108 172a36 36 0 0 1 36-36h72l40 40h112a36 36 0 0 1 36 36v148a36 36 0 0 1-36 36H144a36 36 0 0 1-36-36z" fill="#fff"/>
  <path d="M256 238v92M210 284h92" stroke="#14A3BF" stroke-width="32" stroke-linecap="round"/>
</svg>
```

#### `Apps/matter-intake/src/App.tsx`

```tsx
import { useState } from "react";
import { AppError, Button, Field, Icon, Input, RecordSelect, db, ui } from "@legalwork/app-kit";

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
    <div className="flex min-h-full items-start justify-center bg-muted/40 px-6 py-12">
      <div className="w-full max-w-md overflow-hidden rounded-3xl border border-border bg-background">
        <div className="bg-[linear-gradient(#3fd0e0,#14a3bf)] px-8 py-7 text-white">
          <Icon name="folder" size={28} />
          <h1 className="mt-3 text-2xl font-semibold tracking-tight">New matter</h1>
          <p className="mt-1 text-sm text-white/85">Name it, pick the client, and it is open.</p>
        </div>
        <form
          className="flex flex-col gap-4 p-8"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim() && client) void open();
          }}
        >
          <Field label="Matter name" required error={error ?? undefined}>
            <Input value={name} onChange={setName} placeholder="Example GmbH v. Sample AG" autoFocus />
          </Field>
          <Field label="Client" required>
            <RecordSelect object="clients" value={client} onChange={setClient} placeholder="Search clients" />
          </Field>
          <Button type="submit" loading={saving} disabled={!name.trim() || !client}>Open matter</Button>
        </form>
      </div>
    </div>
  );
}
```
