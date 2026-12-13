import { useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { Button } from "twenty-ui/primitives/input";
import { z, type BackOfficeRecord } from "@legalwork/types/back-office";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { useSearchNavigation } from "../../shell/search-navigation";
import { workspaceProjectRoute, workspaceReviewsRoute } from "../../shell/workspace-routes";
import { useBackOfficeNavigate } from "./back-office-navigation";

const ProjectItemSchema = z.object({ workspaceId: z.string().nullable(), kind: z.enum(["note", "review"]), path: z.string() });

/** A note's or Tabular Review's panel: Open note / Open review in its project on this computer; a long note's text is read there. */
export function ProjectItemLinks({ client, team, record }: { client: LegalworkServerClient; team: boolean; record: BackOfficeRecord }) {
  const navigate = useBackOfficeNavigate();
  const [message, setMessage] = useState("");
  const note = record.objectId === "notes";
  const open = async () => {
    setMessage("");
    try {
      const item = ProjectItemSchema.parse(await client.backOffice(`/project-items/${encodeURIComponent(record.id)}`, { team }));
      if (!item.workspaceId) setMessage(t(note ? "back_office.note_not_here" : "back_office.review_not_here"));
      else if (item.kind === "review") navigate(workspaceReviewsRoute(item.workspaceId, item.path));
      else {
        // The project's page opens the note's file, as a search result does.
        useSearchNavigation.getState().setTarget({ kind: "files", id: item.path, workspaceId: item.workspaceId, title: item.path.split(/[\\/]/).pop() ?? item.path,
          excerpt: "", updatedAt: Date.parse(record.updatedAt), path: item.path });
        navigate(workspaceProjectRoute(item.workspaceId));
      }
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const long = note && typeof record.values.body !== "string" && Array.isArray(record.values.bodyFile) && record.values.bodyFile.length > 0;
  return <div className="bo-native-links">
    {long && <p className="bo-muted">{t("back_office.note_long")}</p>}
    <Button size="sm" variant="ghost" startIcon={<ArrowUpRight size={14} />} onClick={() => void open()}>{t(note ? "back_office.open_note" : "back_office.open_review")}</Button>
    {message && <p className="bo-muted" role="status">{message}</p>}
  </div>;
}
