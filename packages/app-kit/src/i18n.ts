import { getContext, useAppContext } from "./sdk/context";

// Every text the kit itself shows, in the two languages LegalWork ships.
const en = {
  search: "Search…",
  noResults: "No results",
  create: (text: string) => `Create “${text}”`,
  creating: "Creating…",
  save: "Save",
  createRecord: "Create",
  cancel: "Cancel",
  confirm: "Confirm",
  close: "Close",
  clear: "Clear",
  remove: (name: string) => `Remove ${name}`,
  add: "Add",
  addLink: "Add link",
  choose: "Choose…",
  required: "Required",
  loading: "Loading…",
  reload: "Reload",
  retry: "Try again",
  yes: "Yes",
  no: "No",
  unavailable: "Record not available",
  noRecords: "Nothing here yet",
  noMatches: "Nothing matches your search",
  records: (count: number) => (count === 1 ? "1 record" : `${count} records`),
  recordsOf: (shown: number, total: number) => `${shown} of ${total}`,
  sortBy: (label: string) => `Sort by ${label}`,
  actions: "Actions",
  linkLabel: "Label",
  linkUrl: "https://…",
  listItem: "Text",
  amount: "Amount",
  currency: "Currency",
  filesNote: "Files are attached in Back Office.",
  noFiles: "No files",
  unknownField: (field: string) => `The field “${field}” does not exist.`,
  changedElsewhere: "Changed elsewhere",
  changedElsewhereBody: (fields: string) => `Someone else changed ${fields} while you were editing. Reload to take over their version, or save again to keep yours.`,
  saveFailed: "This could not be saved",
  loadFailed: "This could not be loaded",
  notFound: "This record no longer exists.",
  timeout: "LegalWork did not answer in time. Please try again.",
  noAccess: (object: string) => `This app has no access to “${object}”.`,
  dueTask: "A task that is due is changed as a task, not in the calendar.",
  crashTitle: "This app ran into a problem",
  crashBody: "There is an error, but your assistant already knows.",
  entryTitle: "This app could not be started",
};

const de: typeof en = {
  search: "Suchen…",
  noResults: "Keine Treffer",
  create: (text) => `„${text}“ anlegen`,
  creating: "Wird angelegt…",
  save: "Speichern",
  createRecord: "Anlegen",
  cancel: "Abbrechen",
  confirm: "Bestätigen",
  close: "Schließen",
  clear: "Leeren",
  remove: (name) => `${name} entfernen`,
  add: "Hinzufügen",
  addLink: "Link hinzufügen",
  choose: "Auswählen…",
  required: "Pflichtfeld",
  loading: "Wird geladen…",
  reload: "Neu laden",
  retry: "Erneut versuchen",
  yes: "Ja",
  no: "Nein",
  unavailable: "Datensatz nicht verfügbar",
  noRecords: "Noch nichts vorhanden",
  noMatches: "Nichts passt zu Ihrer Suche",
  records: (count) => (count === 1 ? "1 Datensatz" : `${count} Datensätze`),
  recordsOf: (shown, total) => `${shown} von ${total}`,
  sortBy: (label) => `Nach ${label} sortieren`,
  actions: "Aktionen",
  linkLabel: "Bezeichnung",
  linkUrl: "https://…",
  listItem: "Text",
  amount: "Betrag",
  currency: "Währung",
  filesNote: "Dateien werden im Back Office angehängt.",
  noFiles: "Keine Dateien",
  unknownField: (field) => `Das Feld „${field}“ gibt es nicht.`,
  changedElsewhere: "An anderer Stelle geändert",
  changedElsewhereBody: (fields) => `Jemand anderes hat ${fields} geändert, während Sie bearbeitet haben. Laden Sie neu, um diese Version zu übernehmen, oder speichern Sie erneut, um Ihre zu behalten.`,
  saveFailed: "Das konnte nicht gespeichert werden",
  loadFailed: "Das konnte nicht geladen werden",
  notFound: "Diesen Datensatz gibt es nicht mehr.",
  timeout: "LegalWork hat nicht rechtzeitig geantwortet. Bitte versuchen Sie es erneut.",
  noAccess: (object) => `Diese App hat keinen Zugriff auf „${object}“.`,
  dueTask: "Eine fällige Aufgabe wird als Aufgabe geändert, nicht im Kalender.",
  crashTitle: "In dieser App ist ein Problem aufgetreten",
  crashBody: "Es gibt einen Fehler, aber Ihr Assistent weiß bereits davon.",
  entryTitle: "Diese App konnte nicht gestartet werden",
};

export type Strings = typeof en;

export function stringsFor(locale: string): Strings {
  return locale.toLowerCase().startsWith("de") ? de : en;
}

/** For code outside React; components use useStrings() so they follow a change of language. */
export function strings(): Strings {
  return stringsFor(getContext().locale);
}

export function useStrings(): Strings {
  return stringsFor(useAppContext().locale);
}

export const KIT_STRINGS = { en, de };
