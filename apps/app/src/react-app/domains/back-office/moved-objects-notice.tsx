import { Button } from "twenty-ui/primitives/input";
import { BACK_OFFICE_BUILT_IN_SINCE } from "@legalwork/types/back-office";
import { t } from "@/i18n";
import type { BackOfficeDirectory } from "./api";

/** What of LegalWork's took an ID, by the template that brought its type. */
const movedFeature = (since: number | undefined) => since === 9 ? "back_office.moved_feature.projects" : since === 10 ? "back_office.moved_feature.tasks"
  : since === 11 ? "back_office.moved_feature.calendar" : since === 13 ? "back_office.moved_feature.connections" : "back_office.moved_feature.items";

/** Each of this computer's own objects LegalWork gave a new ID, until the user has seen it (docs/user-guide/back-office.md). */
export function MovedObjectsNotice({ moves, onSeen }: { moves: BackOfficeDirectory["movedObjects"]; onSeen: () => void }) {
  return <>{moves?.filter(move => !move.seen).map(move => <p key={move.toId} className="bo-model-notice px-4 py-2" role="status">
    <span>{t("back_office.object_moved", { object: move.plural, id: move.fromId, feature: t(movedFeature(BACK_OFFICE_BUILT_IN_SINCE[move.fromId])) })}</span>
    <Button size="sm" variant="outline" onClick={onSeen}>{t("back_office.object_moved_ok")}</Button>
  </p>)}</>;
}
