// What `@legalwork/app-kit` exports to an app, as data. Keep this module free of
// React: the registry reads it to check an app's imports, and the legalwork-apps
// skill's reference is generated from it (apps/server/scripts/gen-apps-skill.ts).
// src/index.ts must export exactly these names (src/catalog.test.ts checks it).

export type KitKind = "data" | "hook" | "helper" | "layout" | "control" | "record";

export type KitEntry = {
  name: string;
  kind: KitKind;
  /** How an app writes it: a call signature, or a component's props. */
  signature: string;
  description: string;
};

/** The icons `Icon`, `Button` and `Empty` take by name (lucide, in kebab case). */
export const KIT_ICONS = [
  "alert-triangle", "archive", "arrow-left", "arrow-right", "bell", "book-open", "briefcase", "building", "calendar",
  "calendar-clock", "check", "check-circle", "chevron-down", "chevron-left", "chevron-right", "chevron-up", "circle",
  "clipboard-list", "clock", "copy", "download", "external-link", "eye", "file", "file-text", "filter", "flag", "folder",
  "gavel", "globe", "handshake", "hash", "history", "home", "inbox", "info", "landmark", "layers", "link", "list",
  "list-checks", "lock", "mail", "map-pin", "message-square", "more-horizontal", "paperclip", "pencil", "phone", "plus",
  "refresh-cw", "save", "scale", "search", "send", "settings", "shield", "sliders-horizontal", "sparkles", "star",
  "table", "tag", "timer", "trash", "undo", "upload", "user", "users", "wallet", "x", "x-circle",
] as const;
export type KitIconName = (typeof KIT_ICONS)[number];

/** The types the signatures below use, as the skill shows them. */
export const KIT_TYPES = `type Value = string | number | boolean | string[] | Money | Link[] | FileRef[] | null;
type Money = { amountMinor: number; currency: string };      // build with money(12.5, "EUR")
type Link = { label: string; url: string };                  // linkList fields
type FileRef = { id: string; name: string; size: number; contentType: string };  // file fields, read-only in apps

// A Back Office record. Field values are under \`values\`, keyed by field ID.
// A relation holds the related record's ID (or an array of IDs when the field is multiple).
type AppRecord = {
  id: string;
  objectId: string;
  values: Record<string, Value>;
  createdAt: string;   // ISO date-time
  updatedAt: string;
  archived: boolean;
  ownerId: string;
};

type FieldDef = {
  id: string;
  label: string;
  type: "text" | "email" | "number" | "currency" | "date" | "datetime" | "boolean" | "select" | "multiselect" | "textList" | "linkList" | "relation" | "file";
  required: boolean;
  options: string[];     // select and multiselect
  target?: string;       // relation: the object ID it points at
  multiple: boolean;     // relation: several records
};
type ObjectDef = { id: string; label: string; plural: string; description: string; fields: FieldDef[] };

type Option = string | { value: string; label: string; description?: string };

// Filter for list(), useRecords() and the record components. Keys are field IDs.
// A plain value means "equals" (for a multiple field: "contains this value").
// gt/gte/lt/lte compare numbers and money as numbers, dates and date-times as ISO text:
// for a datetime field give full bounds, e.g. { gte: "2026-03-10T00:00:00Z", lt: "2026-03-11T00:00:00Z" }.
type Where = Record<string, Value | { not: Value } | { in: Value[] } | { contains: string } | { gt?: number | string; gte?: number | string; lt?: number | string; lte?: number | string } | { empty: boolean }>;

type ListOptions = {
  where?: Where | ((record: AppRecord) => boolean);
  search?: string;                                   // matches text in any field, case-insensitive
  sort?: string | ((a: AppRecord, b: AppRecord) => number);   // "openedOn" ascending, "-openedOn" descending
  limit?: number;
  archived?: boolean;                                // list the archive instead
};

type AppContext = {
  app: { id: string; name: string; version: string };
  surface: "page" | "project";
  project: { id: string; name: string } | null;      // set when the app is open as a project tab
  theme: "light" | "dark";
  locale: string;
  mode: "live" | "check";                            // "check": LegalWork is test-mounting the app; writes are refused
};

type Tone = "neutral" | "info" | "success" | "warning" | "danger";
type IconName = ${KIT_ICONS.map((name) => `"${name}"`).join(" | ")};`;

export const KIT_ENTRIES: KitEntry[] = [
  // --- Data ---------------------------------------------------------------------------------
  {
    name: "db", kind: "data",
    signature: `db.table(objectId: string): {
  list(options?: ListOptions): Promise<AppRecord[]>;
  get(id: string): Promise<AppRecord | null>;
  create(values: Record<string, Value>): Promise<AppRecord>;
  update(id: string, patch: Record<string, Value>): Promise<AppRecord>;   // only the fields you pass change; null clears one
  archive(id: string): Promise<AppRecord>;
  restore(id: string): Promise<AppRecord>;
}
db.schema(): Promise<ObjectDef[]>          // every object the app may read
db.object(objectId: string): Promise<ObjectDef>`,
    description: "The Back Office adapter. Plain create, read, update and archive on the objects app.json lists under permissions. LegalWork handles revisions, merging of concurrent edits, the audit trail, permissions, offline use and team sync. update() throws ConflictError only when the same field was changed elsewhere since you read it.",
  },
  {
    name: "ui", kind: "data",
    signature: `ui.toast(message: string, tone?: "neutral" | "success" | "warning" | "danger"): void
ui.confirm(options: { title: string; description?: string; confirmLabel?: string; destructive?: boolean }): Promise<boolean>
ui.openRecord(objectId: string, id: string): void     // opens the record in Back Office
ui.setTitle(title: string): void                      // names the app's tab`,
    description: "Things LegalWork does for the app: a toast in the app window, a confirmation dialog, opening a record in Back Office, naming the tab.",
  },
  {
    name: "AppError", kind: "data",
    signature: `class AppError extends Error { code: "scope" | "forbidden" | "not_found" | "conflict" | "invalid" | "dry_run" | "unavailable" | "bad_request" | "unknown"; details?: unknown }`,
    description: "What db calls throw. `scope`: the object is missing from app.json permissions. `forbidden`: the member may not do this. `invalid`: Back Office refused the values; show `message` to the user.",
  },
  {
    name: "ConflictError", kind: "data",
    signature: `class ConflictError extends AppError { current: AppRecord; fields: string[] }`,
    description: "Thrown by update() when someone else changed the same fields. `current` is the record as it is now; show it and let the user decide.",
  },

  // --- Hooks --------------------------------------------------------------------------------
  {
    name: "useRecords", kind: "hook",
    signature: `useRecords(objectId: string, options?: ListOptions): { records: AppRecord[]; loading: boolean; error: AppError | null; reload(): void }`,
    description: "Live list of an object's records. Re-reads when records change, here or through team sync, and after every db write of this app.",
  },
  {
    name: "useRecord", kind: "hook",
    signature: `useRecord(objectId: string, id: string | null | undefined): { record: AppRecord | null; loading: boolean; error: AppError | null; reload(): void }`,
    description: "One live record; `record` is null while loading, for a null id, and when it does not exist.",
  },
  {
    name: "useObject", kind: "hook",
    signature: `useObject(objectId: string): { object: ObjectDef | null; loading: boolean; error: AppError | null }`,
    description: "The object's current definition from the firm's model: field labels, types and select options. Use it instead of hard-coding options.",
  },
  {
    name: "useAppContext", kind: "hook",
    signature: `useAppContext(): AppContext`,
    description: "Where the app runs: page or project tab, the project, theme and locale.",
  },

  // --- Helpers ------------------------------------------------------------------------------
  { name: "money", kind: "helper", signature: `money(amount: number, currency?: string): Money`, description: "A currency value from an amount in major units, e.g. money(1250.5, \"EUR\"). Currency defaults to EUR." },
  { name: "moneyAmount", kind: "helper", signature: `moneyAmount(value: Money | null | undefined): number`, description: "The amount in major units (0 for no value), for sums and comparisons." },
  { name: "formatMoney", kind: "helper", signature: `formatMoney(value: Money | null | undefined): string`, description: "The amount formatted in the app's locale, e.g. \"1.250,50 €\". Empty string for no value." },
  { name: "formatDate", kind: "helper", signature: `formatDate(value: string | null | undefined, style?: "date" | "datetime" | "relative"): string`, description: "A date (YYYY-MM-DD) or date-time (ISO) field value formatted in the app's locale." },
  { name: "recordName", kind: "helper", signature: `recordName(record: AppRecord | null | undefined): string`, description: "The record's name (its `name` field), or an empty string." },
  { name: "cn", kind: "helper", signature: `cn(...classes: (string | false | null | undefined)[]): string`, description: "Joins class names and resolves conflicting Tailwind classes." },

  // --- Layout -------------------------------------------------------------------------------
  { name: "Page", kind: "layout", signature: `<Page title: string  description?: string  actions?: ReactNode  width?: "narrow" | "default" | "wide" | "full">children</Page>`, description: "The app's outer frame: heading, optional description and actions on the right, scrolling content. Use it once, at the root." },
  { name: "Section", kind: "layout", signature: `<Section title?: string  description?: string  actions?: ReactNode>children</Section>`, description: "A titled block inside a page." },
  { name: "Stack", kind: "layout", signature: `<Stack direction?: "column" | "row"  gap?: 1 | 2 | 3 | 4 | 6 | 8  align?: "start" | "center" | "end" | "stretch"  justify?: "start" | "center" | "end" | "between"  wrap?: boolean  className?: string>children</Stack>`, description: "Flex layout. Column by default, gap 4." },
  { name: "Grid", kind: "layout", signature: `<Grid columns?: 1 | 2 | 3 | 4  gap?: 2 | 3 | 4 | 6  className?: string>children</Grid>`, description: "Responsive grid: the given number of columns on a wide frame, fewer on a narrow one." },
  { name: "Card", kind: "layout", signature: `<Card className?: string>children</Card>`, description: "A bordered surface. Compose with CardHeader, CardTitle, CardDescription, CardContent and CardFooter." },
  { name: "CardHeader", kind: "layout", signature: `<CardHeader>children</CardHeader>`, description: "Top of a Card: CardTitle and CardDescription." },
  { name: "CardTitle", kind: "layout", signature: `<CardTitle>children</CardTitle>`, description: "A Card's heading." },
  { name: "CardDescription", kind: "layout", signature: `<CardDescription>children</CardDescription>`, description: "Muted text under a CardTitle." },
  { name: "CardContent", kind: "layout", signature: `<CardContent className?: string>children</CardContent>`, description: "A Card's body." },
  { name: "CardFooter", kind: "layout", signature: `<CardFooter>children</CardFooter>`, description: "Bottom row of a Card, for actions." },
  { name: "Separator", kind: "layout", signature: `<Separator />`, description: "A hairline between blocks." },
  { name: "Empty", kind: "layout", signature: `<Empty title: string  description?: string  icon?: IconName  action?: ReactNode />`, description: "An empty state: what is missing and what to do about it." },
  { name: "Alert", kind: "layout", signature: `<Alert tone?: "info" | "success" | "warning" | "danger"  title: string>children?</Alert>`, description: "A callout inside the page, for a state the user must know about." },
  { name: "Badge", kind: "layout", signature: `<Badge tone?: Tone>children</Badge>`, description: "A small status label." },
  { name: "Spinner", kind: "layout", signature: `<Spinner label?: string />`, description: "Loading indicator." },
  { name: "Icon", kind: "layout", signature: `<Icon name: IconName  size?: number  className?: string />`, description: "One of the icons listed under IconName." },
  { name: "Tooltip", kind: "layout", signature: `<Tooltip content: ReactNode>children (one element)</Tooltip>`, description: "A hint on hover and focus." },
  { name: "Tabs", kind: "layout", signature: `<Tabs tabs: { id: string; label: string; content: ReactNode }[]  value?: string  onChange?: (id: string) => void />`, description: "Switches between panels. Uncontrolled unless `value` is given." },
  { name: "Dialog", kind: "layout", signature: `<Dialog open: boolean  onOpenChange: (open: boolean) => void  title: string  description?: string  footer?: ReactNode  size?: "sm" | "md" | "lg">children</Dialog>`, description: "A modal inside the app's frame, for a form or a detail view." },
  { name: "Table", kind: "layout", signature: `<Table>children</Table>`, description: "A plain table for data the app computed itself. For Back Office records use RecordTable. Compose with TableHeader, TableBody, TableRow, TableHead and TableCell." },
  { name: "TableHeader", kind: "layout", signature: `<TableHeader>children</TableHeader>`, description: "The table's head section." },
  { name: "TableBody", kind: "layout", signature: `<TableBody>children</TableBody>`, description: "The table's rows." },
  { name: "TableRow", kind: "layout", signature: `<TableRow onClick?: () => void>children</TableRow>`, description: "One row." },
  { name: "TableHead", kind: "layout", signature: `<TableHead align?: "left" | "right">children</TableHead>`, description: "A column heading." },
  { name: "TableCell", kind: "layout", signature: `<TableCell align?: "left" | "right">children</TableCell>`, description: "A cell." },

  // --- Controls -----------------------------------------------------------------------------
  { name: "Button", kind: "control", signature: `<Button variant?: "default" | "outline" | "secondary" | "ghost" | "destructive" | "link"  size?: "sm" | "default" | "lg" | "icon"  icon?: IconName  label?: string  loading?: boolean  disabled?: boolean  type?: "button" | "submit"  onClick?: () => void>children</Button>`, description: "A button. `loading` shows a spinner and blocks clicks. A button with only an icon (`size=\"icon\"`, no text) needs `label`: it names the button for screen readers and shows as its tooltip." },
  { name: "Field", kind: "control", signature: `<Field label: string  hint?: string  error?: string  required?: boolean>children (one control)</Field>`, description: "Label, hint and error around a control. Wrap every control of a form in one." },
  { name: "Label", kind: "control", signature: `<Label htmlFor?: string>children</Label>`, description: "A bare label, where Field does not fit." },
  { name: "Input", kind: "control", signature: `<Input value: string  onChange: (value: string) => void  type?: "text" | "email" | "url" | "tel" | "search" | "password"  placeholder?: string  disabled?: boolean  invalid?: boolean  autoFocus?: boolean />`, description: "Single-line text. `onChange` gets the value, not the event." },
  { name: "Textarea", kind: "control", signature: `<Textarea value: string  onChange: (value: string) => void  rows?: number  placeholder?: string  disabled?: boolean  invalid?: boolean />`, description: "Multi-line text." },
  { name: "NumberInput", kind: "control", signature: `<NumberInput value: number | null  onChange: (value: number | null) => void  min?: number  max?: number  step?: number  placeholder?: string  disabled?: boolean />`, description: "A number; null while empty." },
  { name: "MoneyInput", kind: "control", signature: `<MoneyInput value: Money | null  onChange: (value: Money | null) => void  currency?: string  currencies?: string[]  disabled?: boolean />`, description: "An amount with its currency. `currency` is the default for a new value (EUR); pass `currencies` to let the user choose." },
  { name: "DateInput", kind: "control", signature: `<DateInput value: string | null  onChange: (value: string | null) => void  min?: string  max?: string  disabled?: boolean />`, description: "A calendar date as YYYY-MM-DD, the format of date fields." },
  { name: "DateTimeInput", kind: "control", signature: `<DateTimeInput value: string | null  onChange: (value: string | null) => void  disabled?: boolean />`, description: "A date and time as an ISO string, the format of datetime fields." },
  { name: "Checkbox", kind: "control", signature: `<Checkbox checked: boolean  onChange: (checked: boolean) => void  label?: string  disabled?: boolean />`, description: "A checkbox with its label." },
  { name: "Switch", kind: "control", signature: `<Switch checked: boolean  onChange: (checked: boolean) => void  label?: string  disabled?: boolean />`, description: "An on/off switch with its label." },
  { name: "RadioGroup", kind: "control", signature: `<RadioGroup value: string | null  onChange: (value: string) => void  options: Option[]  orientation?: "vertical" | "horizontal"  disabled?: boolean />`, description: "One of a few choices, all visible." },
  { name: "Select", kind: "control", signature: `<Select value: string | null  onChange: (value: string | null) => void  options: Option[]  placeholder?: string  clearable?: boolean  disabled?: boolean />`, description: "A dropdown for a short, fixed list of choices." },
  { name: "Combobox", kind: "control", signature: `<Combobox value: string | null  onChange: (value: string | null) => void  options: Option[]  placeholder?: string  emptyText?: string  clearable?: boolean  disabled?: boolean  onCreate?: (text: string) => void />`, description: "A dropdown with a search field, for longer lists. With `onCreate`, offers to add the typed text as a new choice." },
  { name: "MultiSelect", kind: "control", signature: `<MultiSelect values: string[]  onChange: (values: string[]) => void  options: Option[]  placeholder?: string  emptyText?: string  disabled?: boolean  onCreate?: (text: string) => void />`, description: "Several choices from a searchable list, shown as removable chips." },

  // --- Bound to Back Office ------------------------------------------------------------------
  { name: "RecordSelect", kind: "record", signature: `<RecordSelect object: string  value: string | null  onChange: (id: string | null) => void  placeholder?: string  where?: Where  allowCreate?: boolean  clearable?: boolean  disabled?: boolean />`, description: "Picks one record of a Back Office object, with suggestions as the user types. The value is the record's ID, as relation fields store it. With `allowCreate`, offers to create a record named like the typed text (the object must be under permissions.write)." },
  { name: "RecordMultiSelect", kind: "record", signature: `<RecordMultiSelect object: string  values: string[]  onChange: (ids: string[]) => void  placeholder?: string  where?: Where  allowCreate?: boolean  disabled?: boolean />`, description: "Picks several records of an object, shown as chips: the control for a multiple relation field." },
  { name: "OptionSelect", kind: "record", signature: `<OptionSelect object: string  field: string  value: string | null  onChange: (value: string | null) => void  placeholder?: string  clearable?: boolean  disabled?: boolean />`, description: "A dropdown of a select field's options, read from the firm's model, so it follows the options the firm maintains in Back Office." },
  { name: "OptionMultiSelect", kind: "record", signature: `<OptionMultiSelect object: string  field: string  values: string[]  onChange: (values: string[]) => void  placeholder?: string  disabled?: boolean />`, description: "Several of a multiselect field's options, read from the firm's model." },
  { name: "FieldInput", kind: "record", signature: `<FieldInput object: string  field: string  value: Value  onChange: (value: Value) => void  disabled?: boolean />`, description: "The right control for a field, chosen from its type in the model: text, number, currency, date, switch, option dropdown, record picker, list editor. File fields show their files and are edited in Back Office." },
  { name: "FieldValue", kind: "record", signature: `<FieldValue object: string  field: string  value: Value />`, description: "A field's value for reading: related records by name, amounts and dates in the locale, options as badges." },
  { name: "RecordName", kind: "record", signature: `<RecordName object: string  id: string | null | undefined />`, description: "The name of the record with this ID, for showing a relation." },
  { name: "RecordForm", kind: "record", signature: `<RecordForm object: string  recordId?: string  fields?: string[]  defaults?: Record<string, Value>  submitLabel?: string  onSaved?: (record: AppRecord) => void  onCancel?: () => void />`, description: "A complete create or edit form for a record: one FieldInput per field (all of the object's, or those listed in `fields`, in that order), required checks, saving, and errors shown where they belong. With `recordId` it edits that record, otherwise it creates one, starting from `defaults`." },
  { name: "RecordTable", kind: "record", signature: `<RecordTable object: string  columns?: string[]  where?: Where  sort?: string  searchable?: boolean  limit?: number  archived?: boolean  emptyText?: string  onRowClick?: (record: AppRecord) => void  rowActions?: (record: AppRecord) => ReactNode />`, description: "A live, sortable table of an object's records: one column per field ID in `columns` (default: the first six fields), a search box unless `searchable` is false, and an optional actions cell per row." },
];

export const APP_KIT_MODULE = "@legalwork/app-kit";
/** Every name an app may import from `@legalwork/app-kit`. */
export const APP_KIT_EXPORTS: readonly string[] = KIT_ENTRIES.map((entry) => entry.name);

/** The names closest to a misspelt import, for the registry's hint. */
export function nearestKitExports(name: string, count = 3): string[] {
  const wanted = name.toLowerCase();
  const distance = (candidate: string) => {
    const other = candidate.toLowerCase();
    if (other.includes(wanted) || wanted.includes(other)) return 0;
    const row = Array.from({ length: other.length + 1 }, (_, index) => index);
    for (let i = 1; i <= wanted.length; i++) {
      let previous = row[0] ?? 0;
      row[0] = i;
      for (let j = 1; j <= other.length; j++) {
        const current = row[j] ?? 0;
        row[j] = Math.min(current + 1, (row[j - 1] ?? 0) + 1, previous + (wanted[i - 1] === other[j - 1] ? 0 : 1));
        previous = current;
      }
    }
    return row[other.length] ?? 0;
  };
  return [...APP_KIT_EXPORTS]
    .map((candidate) => ({ candidate, score: distance(candidate) }))
    .filter(({ candidate, score }) => score <= Math.max(2, Math.floor(candidate.length / 2)))
    .sort((left, right) => left.score - right.score)
    .slice(0, count)
    .map(({ candidate }) => candidate);
}
