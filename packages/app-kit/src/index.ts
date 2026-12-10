// What an app imports from "@legalwork/app-kit". The names are exactly those of
// APP_KIT_EXPORTS in catalog.ts (catalog.test.ts holds this file to it); the
// catalog is where each one's signature and purpose are written down.

export { db } from "./sdk/db";
export { tasks } from "./sdk/tasks";
export { calendar, deadlines } from "./sdk/calendar";
export { projects } from "./sdk/projects";
export { secret, web } from "./sdk/web";
export { ui } from "./sdk/ui";
export { AppError, ConflictError } from "./sdk/errors";
export { useCalendar, useObject, useProject, useProjectRecords, useProjects, useRecord, useRecords, useTasks } from "./sdk/hooks";
export { useAppContext } from "./sdk/context";
export { money, moneyAmount } from "./sdk/money";
export { cn, formatDate, formatMoney, recordName } from "./sdk/format";

export { Alert, Badge, Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, Empty, Grid, Page, Section, Separator, Spinner, Stack } from "./components/layout";
export { Icon } from "./components/icon";
export { Dialog, Tabs, Tooltip } from "./components/overlay";
export { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./components/table";

export { Button, Checkbox, DateInput, DateTimeInput, Input, MoneyInput, NumberInput, RadioGroup, Switch, Textarea } from "./components/controls";
export { Field, Label } from "./components/field";
export { Select } from "./components/select";
export { Combobox, MultiSelect } from "./components/picker";

export { OptionMultiSelect, OptionSelect, RecordMultiSelect, RecordName, RecordSelect } from "./components/record-pickers";
export { FieldInput, FieldValue } from "./components/field-input";
export { RecordForm } from "./components/record-form";
export { RecordTable } from "./components/record-table";

export type {
  AppContext, AppErrorCode, AppRecord, CalendarDeadlineInput, CalendarEntry, CalendarEntryInput, CalendarEntryValues, CalendarRange, DeadlineCalculation, DeadlineInput, DeadlineRule,
  FieldDef, FileRef, IconName, Link, ListOptions, Money, ObjectDef, Option, Project, ProjectDetails, ProjectField, Task, TaskListOptions, TaskStatus, TaskValues, Tone, Value, WebMethod, WebRequest, WebResponse, Where,
} from "./types";
