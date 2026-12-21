# Project details

A project's details are its Back Office record (`docs/back-office.md`, "Project records") and the fields in its `.legalwork/project.json`. There are no project templates: the Back Office `projects` type is the one schema for every project. It has Name, Matters, Clients and Project type; firms add fields in **Data model**. A new project starts with the details given at creation: its Matters and Clients, and values for fields of the `projects` type. Creating refuses any other detail (`project_field_outside_type`). Every value is optional.

A matter's details (file number, status, practice area, lead lawyer, opening date, parties such as the opposing party and the court) live on the matter, not the project. Details from the retired templates moved once: to the project's matter, its parties, and one table per template (Legal matter details, Contract details, …) that the project's record links (`docs/back-office.md`, "Earlier project details").

Text fields permit firms' existing conventions without imposing a reference-number format, staff directory or practice-area taxonomy. Project name already supplies the short title. Deadlines belong in dedicated task/calendar workflows.

## Research basis

[RA-MICRO Aktenregister](https://helpdesk.ra-micro.de/help/de-de/170-aktenregister/833-allgemein) and [Rechtsanwaltsakte anlegen](https://helpdesk.ra-micro.de/help/de-de/474-x/2033-x) describe matter identifiers/descriptions, participants, responsibility, practice area and case status. [DATEV Anwalt classic](https://www.datev.de/web/de/rechtsberatung/loesungen/mandatsbearbeitung/akte-verwalten/datev-anwalt-classic) treats tasks, reminders and deadlines as distinct workflows. The matter fields adapt these patterns; court/authority and external reference are pragmatic optional additions, not a claim that these vendors mandate this exact schema. Reviewed 24 September 2026.

## Behavior

- Field labels LegalWork knows use stable IDs with an English/German mapping, including recognized legacy labels. Custom labels remain exactly as entered. Values and selection choices are preserved when switching language.
- Project values edit inline: Enter or leaving the input saves; Escape cancels. Selection fields save when selected. Dates and numbers display in the app language.
- A project has no fields of its own: fields are added, renamed and removed on the `projects` type (Back Office Data model), so no value lives only in `.legalwork/project.json`. A detail already there keeps its definition, selection rules included (the assistant and a project without a record still apply them), and moves into the record only when the `projects` type has a field of its id that can hold it.
- Projects from before project records move their template's details once, on the owner's computer (`docs/back-office.md`, "Earlier project details"). At a firm this needs the owner to have the edit role, which also lets them add the tables and fields it needs; without it the details stay in `.legalwork/project.json` and the move is tried again on the next start.
- Per-project definitions and a copy of the record's values stay in the versioned `.legalwork/project.json` sidecar, which older versions and project sync read. Documents stay in their selected/default project folder.
