import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { appModelAdditions, type AppIssue, type AppObject, type AppSummary } from "@legalwork/types/apps";
import type { BackOfficeModel } from "@legalwork/types/back-office";

import { LegalworkServerError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { ModelPreviewSchema } from "../back-office/api";
import { AppDirectorySchema } from "./app-bridge";

/** What an app's declared data adds to a firm's model, by the names a member sees. */
export type AppDataNeeds = {
  /** Objects the firm does not have yet, with the fields they would get. */
  objects: { label: string; fields: string[] }[];
  /** Fields that would be added to objects the firm already has. */
  fields: { object: string; fields: string[] }[];
  /** Choices that would be added to select fields the firm already has. */
  options: { object: string; field: string; options: string[] }[];
  /** Why the declared data cannot be added as it is. */
  conflicts: AppIssue[];
  missing: boolean;
};

export function appDataNeeds(model: BackOfficeModel, declared: readonly AppObject[]): AppDataNeeds {
  const additions = appModelAdditions(model, declared);
  const needs: AppDataNeeds = { objects: [], fields: [], options: [], conflicts: additions.conflicts, missing: additions.objects.length + additions.fields.length > 0 };
  for (const id of additions.objects) {
    const object = declared.find((item) => item.id === id);
    if (object) needs.objects.push({ label: object.plural, fields: object.fields.map((field) => field.label) });
  }
  for (const { objectId, fieldId } of additions.fields) {
    const existing = model.objects.find((object) => object.id === objectId);
    const wanted = declared.find((object) => object.id === objectId)?.fields.find((field) => field.id === fieldId);
    if (!existing || !wanted) continue;
    const current = existing.fields.find((field) => field.id === fieldId);
    if (current) {
      needs.options.push({ object: existing.plural, field: current.label, options: wanted.options.filter((option) => !current.options.includes(option)) });
      continue;
    }
    const group = needs.fields.find((item) => item.object === existing.plural);
    if (group) group.fields.push(wanted.label);
    else needs.fields.push({ object: existing.plural, fields: [wanted.label] });
  }
  return needs;
}

/**
 * Adds to the firm's model what the app declares and the model lacks,
 * previewed first as the model editor does. Read now: the base of the change
 * and of its revision. Adds nothing when there is a conflict or nothing to add.
 */
export async function addAppData(client: Pick<LegalworkServerClient, "backOffice">, declared: readonly AppObject[]): Promise<void> {
  const current = AppDirectorySchema.parse(await client.backOffice("?schema=1"));
  const additions = appModelAdditions(current.model, declared);
  if (additions.conflicts.length || additions.objects.length + additions.fields.length === 0) return;
  const body = { model: additions.model, revision: current.model.revision };
  const preview = ModelPreviewSchema.parse(await client.backOffice("/model/preview", { method: "POST", body }));
  if (!preview.valid) throw new Error(preview.errors.join(" "));
  await client.backOffice("/model", { method: "PUT", body });
}

export type AppDataSetup =
  /** Nothing to add: the app can mount. */
  | { status: "ready" }
  | { status: "loading" }
  /** Back Office could not be read. */
  | { status: "unreachable"; retry: () => void }
  | {
      status: "missing" | "conflict";
      needs: AppDataNeeds;
      /** This member may change the firm's model. */
      canAdd: boolean;
      add: () => void;
      adding: boolean;
      /** Adding failed: what Back Office said. */
      error: string | null;
    };

/**
 * Whether the firm's model has what the app declares, decided against the
 * live model. `enabled` is false for mounts that go ahead regardless.
 */
export function useAppDataSetup(client: LegalworkServerClient, app: Pick<AppSummary, "data">, enabled: boolean): AppDataSetup {
  const queryClient = useQueryClient();
  const declared = app.data.objects;
  const wanted = enabled && declared.length > 0;
  // Under the Back Office root, so a change of the model or of the account reads it again.
  const directory = useQuery({
    queryKey: ["back-office", client.baseUrl, "app-model"],
    enabled: wanted,
    retry: false,
    queryFn: async () => AppDirectorySchema.parse(await client.backOffice("?schema=1")),
  });
  const add = useMutation({
    mutationFn: () => addAppData(client, declared),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["back-office", client.baseUrl] }),
  });
  if (!wanted) return { status: "ready" };
  if (!directory.data) return directory.isFetching || directory.isPending ? { status: "loading" } : { status: "unreachable", retry: () => void directory.refetch() };
  const needs = appDataNeeds(directory.data.model, declared);
  if (!needs.missing && !needs.conflicts.length) return { status: "ready" };
  const refused = add.error instanceof LegalworkServerError && add.error.status === 403;
  return {
    status: needs.conflicts.length ? "conflict" : "missing",
    needs,
    canAdd: directory.data.permissions.model && !refused,
    add: () => add.mutate(),
    adding: add.isPending,
    error: add.error && !refused ? add.error.message : null,
  };
}
