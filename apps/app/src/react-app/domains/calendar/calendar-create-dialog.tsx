import { useState } from "react";
import { FolderOpen } from "lucide-react";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Dialog } from "@/components/ui/dialog";
import { ItemDialogContent } from "@/react-app/design-system/item-detail";
import { t } from "@/i18n";
import type { CalendarSource } from "./calendar-queries";
import { useCalendarVisibility } from "./calendar-visibility";
import type { ConnectedCalendar } from "./connected-calendars";
import type { useConnectedEventChanges } from "./connected-event-changes";
import { calendarChipItem, calendarOptionValue, ConnectedEventForm, type CalendarEntrySeed } from "./connected-event-form";
import { DeadlineForm } from "./deadline-dialog";

export type CalendarCreateRequest = { seed: CalendarEntrySeed; destination: string };

/**
 * One window for a new entry. Its "Calendar" chip lists the LegalWork projects
 * (a deadline) and every writable Google or Outlook calendar (an event); switching
 * keeps the title, notes and date and only swaps the fields below them.
 */
export function CalendarCreateDialog(props: CalendarCreateRequest & {
  projects: CalendarSource[];
  /** The project list a deadline may move between, as the deadline form expects it. */
  deadlineProjects?: CalendarSource[];
  calendars: ConnectedCalendar[];
  personalClient: LegalworkServerClient | null;
  changes: ReturnType<typeof useConnectedEventChanges>;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [state, setState] = useState({ seed: props.seed, destination: props.destination });
  const [busy, setBusy] = useState(false);
  const remember = useCalendarVisibility(store => store.setDestination);
  const items = [
    ...props.projects.map(project => ({ value: `project:${project.id}`, label: project.name || t("calendar.title"), detail: t("calendar.legalwork_deadline"), leading: <FolderOpen className="size-3.5 text-muted-foreground" /> })),
    ...props.calendars.map(calendarChipItem),
  ];
  const destinations = { items, onPick: (destination: string, seed: CalendarEntrySeed) => setState(current => ({ destination, seed: { ...current.seed, ...seed } })) };
  const calendar = props.calendars.find(entry => calendarOptionValue(entry) === state.destination);
  const project = props.projects.find(entry => `project:${entry.id}` === state.destination);
  return <Dialog open onOpenChange={open => { if (!open && !busy) props.onClose(); }}>
    <ItemDialogContent>
      {calendar ? <ConnectedEventForm client={props.personalClient} changes={props.changes} calendars={props.calendars} calendar={calendar} seed={state.seed} destinations={destinations}
          onBusy={setBusy} onCancel={props.onClose} onDone={() => { remember(state.destination); props.onClose(); }} />
        : project ? <DeadlineForm client={project.client} workspaceId={project.workspaceId} projectId={project.id} projectName={project.name} projects={props.deadlineProjects}
          item={null} day={state.seed.day} seed={state.seed} destinations={destinations} onBusy={setBusy} onClose={props.onClose}
          onSaved={() => { remember(state.destination); props.onSaved(); }} /> : null}
    </ItemDialogContent>
  </Dialog>;
}
