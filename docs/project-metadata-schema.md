# Project details

A project's details are the fields of its Back Office record (`docs/back-office.md`, "Project records"). There are no project templates: the Back Office `projects` type is the one schema for every project, and firms extend it in **Data model**. A new project starts with the details given at creation: its Matters and Clients, and what the caller adds. Every value is optional.

The type ships with fields for details LegalWork knows by id, with English and German names:

| German | English | Type |
| --- | --- | --- |
| Aktenzeichen | Matter reference | Text |
| Gegenpartei | Opposing party | Organisations |
| Gegenstand | Matter subject | Text |
| Rechtsgebiet | Practice area | Text |
| Verantwortlich | Responsible | People |
| Mandatsbeginn | Opened on | Date |
| Gericht / Behörde | Court / authority | Organisations |
| Fremdaktenzeichen | External reference | Text |

and further ones for internal, contract and research work (objective, department, target date, counterparty, contract type and value, dates, research question, jurisdiction, deliverable). Matter-owned details (file number, status, the matter's clients) live on the linked matter.

Text fields permit firms' existing conventions without imposing a reference-number format, staff directory or practice-area taxonomy. Project name already supplies the short title. Deadlines belong in dedicated task/calendar workflows.

## Research basis

[RA-MICRO Aktenregister](https://helpdesk.ra-micro.de/help/de-de/170-aktenregister/833-allgemein) and [Rechtsanwaltsakte anlegen](https://helpdesk.ra-micro.de/help/de-de/474-x/2033-x) describe matter identifiers/descriptions, participants, responsibility, practice area and case status. [DATEV Anwalt classic](https://www.datev.de/web/de/rechtsberatung/loesungen/mandatsbearbeitung/akte-verwalten/datev-anwalt-classic) treats tasks, reminders and deadlines as distinct workflows. The fields adapt these patterns; court/authority and external reference are pragmatic optional additions, not a claim that these vendors mandate this exact schema. Reviewed 24 September 2026.

## Behavior

- Field labels LegalWork knows use stable IDs with an English/German mapping, including recognized legacy labels. Editing a label marks it as custom; custom labels remain exactly as entered. Values and selection choices are preserved when switching language.
- Project values edit inline: Enter or leaving the input saves; Escape cancels. Selection fields save when selected. Dates and numbers display in the app language.
- **Project Home > ⋯ > Customize fields** edits a project's own list of details. A detail added there gets a field of the `projects` type (or the existing field of its name), so it is a detail every project can have.
- Projects from before this change keep their details: each one without a field of the type gets one the first time this version opens the project (projects with the same detail share its field), and its value moves into the record. At a firm, only its model administrators may add fields; for anyone else such details stay in `.legalwork/project.json` until an administrator's computer has added the field.
- Per-project definitions and a copy of the record's values stay in the versioned `.legalwork/project.json` sidecar, which older versions and project sync read. Documents stay in their selected/default project folder.
