import { BackOfficeRecordSchema, folderFields, z } from "@legalwork/types/back-office";
import { applySavedRecord, writeBackOfficeRecord } from "../back-office/api";
import { selectionOf } from "../back-office/record-folders";
import { RecordFolderPicker } from "../back-office/record-folder-picker";
import { checkFolderPlan, folderCrumbs, folderError, offerClientFolder, type CheckedFolder, type FilingDecision, type FolderTarget } from "../files/folder-plan";
import { useDebounced } from "../back-office/record-pages";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { applyProjectTemplate, localizedTemplateFields, useProjectDefaultsStore } from "./project-defaults-store";
import { useProjectTemplateCatalog } from "./project-template-catalog";
import { ProjectTemplateSelect } from "./project-template-select";
import { projectFieldsSchema, type ProjectField, type ProjectFolderInput, type ProjectRecordReference } from "@legalwork/types/workspace";
import { ProjectCreationRecordPicker } from "./project-creation-record-picker";
import type { FolderLink, FolderLocation, RecordFolder, StorageRoot } from "@legalwork/types/file-storage";
import { FolderKindIcon, computerFolder, driveOf, folderNameFrom, useFolderPicker, type PickedFolder } from "./project-folder-picker";
import { useProjectBackOffice } from "./project-record-field";
import { pageRecords, queryRecords, useRecordsById } from "../back-office/record-pages";
import { ProjectProperties } from "./project-properties";
import { ProjectMetadata } from "./project-metadata";
import { isProjectQuickAction } from "./project-connections";
import { useCallback, useEffect, useRef, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { Briefcase, ChevronRight, Eye, FolderPlus, Plus, Settings2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { currentLocale, t } from "@/i18n";

type MatterFiling = {
  request: FilingDecision;
  workspaceId: string;
  location?: FolderLocation;
  fromProject?: string;
  parent?: CheckedFolder["existingClient"];
};

export type CreateProjectInput = {
  name: string;
  templateId?: string | null;
  projectFields?: ProjectField[];
  templateLanguage: "en" | "de";
  matters?: ProjectRecordReference;
  initializeFromFolders?: boolean;
  /** The project's folders, main first. */
  folders?: ProjectFolderInput[];
  /** Without `folders`: the project's own folder on this computer. */
  folderMode?: "default";
};

/**
 * Creates a project: a name, details, and the folders it works with. The
 * first folder is its main folder; the names are independent.
 */
export function CreateProjectModal(props: {
  open: boolean;
  client: LegalworkServerClient | null;
  /** A project of this server, to browse Legal storage through. */
  workspaceId?: string | null;
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: (input: CreateProjectInput) => Promise<void>;
}) {
  const catalog = useProjectTemplateCatalog(props.client, props.open);
  const directory = useProjectBackOffice(props.open ? props.client : null);
  const defaultTemplateId = useProjectDefaultsStore((state) => state.defaultTemplateId);
  const [selection, setTemplateId] = useState<string | null | undefined>();
  const templateId = selection === undefined ? defaultTemplateId : selection;
  const templates = useProjectDefaultsStore((state) => state.templates);
  const selectedTemplate = templates.find((template) => template.id === templateId);
  const [name, setName] = useState("");
  const [initializeFromFolders, setInitializeFromFolders] = useState(false);
  const [editedFields, setEditedFields] = useState<ProjectField[] | null>(null);
  const [customizing, setCustomizing] = useState(false);
  const [creatingRecord, setCreatingRecord] = useState<string | null>(null);
  const [templateError, setTemplateError] = useState<string | null>(null);
  const onCreatingChange = useCallback((fieldId: string, creating: boolean) => {
    setCreatingRecord(current => creating ? fieldId : current === fieldId ? null : current);
  }, []);
  const cache = useQueryClient();
  const model = directory.data?.model;
  const settings = (id:string) => {
    const object = model && model.templateVersion>=14 && model.objects.find(item=>item.id===id);
    return object ? folderFields(object)[0] : undefined;
  };
  const matterField = settings("matters");
  const [preparing,setPreparing] = useState(false);
  const [automatic,setAutomatic] = useState<boolean>();
  const [review, setReview] = useState<string>();
  const [decisions, setDecisions] = useState<Record<string, MatterFiling | undefined>>({});
  const decide = (id: string, value?: MatterFiling) => {
    setDecisions(current => ({ ...current, [id]: value }));
    setTemplateError(null);
  };
  const [filingClients,setFilingClients] = useState<Record<string,ProjectRecordReference|null>>({});
  const templateFields = localizedTemplateFields(selectedTemplate?.fields ?? []);
  const fields = editedFields ?? templateFields;
  const quickFields = fields.filter(isProjectQuickAction);
  const detailFields = fields.filter(field => !isProjectQuickAction(field));
  // The folders the user chose, main first. None: the project gets its own folder on this computer.
  const [chosen, setChosen] = useState<PickedFolder[]>([]);
  // Folders added for linked matters (below): by folder, the matters they came for.
  const addedFor = useRef(new Map<string, string[]>());
  // The matter the user is making a folder for (below): a folder made for it is linked to it, as Link to matter… on the Files page does.
  const folderFor = useRef<FolderLink | null>(null);
  const choosingClient = useRef<string | null>(null);
  const [pickedClient,setPickedClient] = useState<{id:string;folder:PickedFolder}>();
  const chooseFor = (id:string|null, suggested?:string) => {
    choosingClient.current=id;
    void picker.choose(suggested);
  };
  const picker = useFolderPicker({
    client: props.client, workspaceId: props.workspaceId ?? null, enabled: props.open,
    linked: (location, id, path) => !choosingClient.current && chosen.some(folder =>
      folder.input.kind === "legal-storage" ? location.storageId === "firm" && folder.input.folderId === id
        : folder.input.kind === "cloud" ? folder.input.connectionId === location.storageId && folder.input.path === location.path
        : folder.input.kind === "local" && folder.input.path === path),
    onPick: (folder) => {
      setTemplateError(null);
      if (choosingClient.current) {
        if (folder.input.kind === "local" && !folder.selection) {
          const drive = driveOf(picker.places.drives, folder.input.path);
          if (!drive?.localPath) {
            choosingClient.current = null;
            setTemplateError(t("filing.choose_drive"));
            return;
          }
          folder = { ...folder, selection: { storageId: drive.id, path: folder.input.path.slice(drive.localPath.length).replaceAll("\\", "/").replace(/^\//, "") } };
        }
        setPickedClient({id:choosingClient.current,folder});
        setDecisions({});
        choosingClient.current=null;
        return;
      }
      if (chosen.some(item => folderKey(item) === folderKey(folder))) {
        setTemplateError(t("filing.duplicate"));
        return;
      }
      const browsed = picker.places.workspaceId;
      if (!matterField && folderFor.current && folder.made && browsed) void props.client?.setStorageFolderLink(browsed, folder.made.storageId, folder.made.path, folderFor.current).catch(() => undefined);
      folderFor.current = null;
      addedFor.current.delete(folderKey(folder));
      setChosen([...chosen, folder]);
    },
  });
  const remove = (folder: PickedFolder) => {
    addedFor.current.delete(folderKey(folder));
    setChosen(chosen.filter((item) => item !== folder));
    setTemplateError(null);
    setDecisions(current => Object.fromEntries(Object.entries(current).filter(([, value]) => value?.fromProject !== folderKey(folder))));
  };
  const canAdd = picker.available && chosen.length < 30;
  // The main folder brings its matter and client: filled in live where the user picked none, and replaced when another folder becomes main.
  const filled = useRef<Record<string, string[]>>({});
  const records = chosen[0]?.records;
  const recordsKey = JSON.stringify(records ?? {});
  const matterPage = useRecordsById(directory.source, "matters", records?.matter ? [records.matter.recordId] : []);
  useEffect(() => {
    const directoryId = (records?.matter ?? records?.client)?.directoryId;
    const matter = records?.matter ? matterPage.data?.records.find((record) => record.id === records.matter?.recordId) : undefined;
    const matterClients = matter?.values.clients;
    const wanted = {
      matters: records?.matter ? [records.matter.recordId] : [],
      clients: records?.client ? [records.client.recordId] : Array.isArray(matterClients) ? matterClients.filter((id): id is string => typeof id === "string") : [],
    };
    const same = (left: string[], right: string[]) => left.join() === right.join();
    // Worked out here, not in a state update: React may run an update twice, and this keeps track of what it filled.
    let changed = false;
    const next = (editedFields ?? templateFields).map((field) => {
      if (field.type !== "backoffice" || (field.objectId !== "matters" && field.objectId !== "clients")) return field;
      const ours = filled.current[field.id];
      const current = field.value?.recordIds ?? [];
      // A record the user picked stays.
      if (current.length && !(ours && same(current, ours))) return field;
      const recordIds = field.multiple ? wanted[field.objectId] : wanted[field.objectId].slice(0, 1);
      if (!directoryId || !recordIds.length) {
        if (!ours) return field;
        delete filled.current[field.id];
        changed = true;
        return { ...field, value: null };
      }
      if (same(current, recordIds)) return field;
      filled.current[field.id] = recordIds;
      changed = true;
      return { ...field, value: { directoryId, recordIds } };
    });
    if (changed) setEditedFields(projectFieldsSchema.parse(next));
  }, [recordsKey, matterPage.data, selectedTemplate]);
  // A linked matter brings its folders: those that name it in Legal storage, and on drives here as this computer knows them.
  // - Only matters the user linked (picked or created here), not one filled in from the main folder above.
  // - Each matter's folders are added once, when they are found: after the folders chosen so far, in the order found
  //   (Legal storage first), so with no folder chosen the first one found is the main folder.
  // - A folder chosen already is not added again; view-only folders come marked as such; at 30 folders the rest are left out.
  // - Unlinking a matter takes away the folders added for it alone. A folder the user chose (or chose again) stays,
  //   and one the user removed does not come back while its matter stays linked.
  const workspaceId = props.workspaceId ?? picker.places.workspaceId;
  const linkedMatters = [...new Map(fields.flatMap((field) => {
    const value = field.type === "backoffice" && field.objectId === "matters" && !filled.current[field.id] ? field.value : null;
    return value ? value.recordIds.map((recordId): FolderLink => ({ directoryId: value.directoryId, objectId: "matters", recordId })) : [];
  }).map((record) => [record.recordId, record])).values()];
  const matterFolders = useQueries({ queries: linkedMatters.map((record) => ({
    queryKey: ["record-folders", props.client?.baseUrl, workspaceId, directory.data?.permissions.userId, record],
    queryFn: () => props.client && workspaceId ? props.client.recordFolders(workspaceId, record) : { folders: [] },
    enabled: props.open && Boolean(props.client && workspaceId),
    // Asked afresh each time a matter is linked: a folder made or linked meanwhile is found.
    gcTime: 0,
  })) });
  const doneMatters = useRef(new Set<string>());
  const freshFolders = (index: number) => {
    const answer = matterFolders[index];
    return answer && !answer.isFetching ? answer.data?.folders : undefined;
  };
  const matterFoldersKey = JSON.stringify(linkedMatters.map((record, index) => [record.recordId, freshFolders(index) ?? null]));
  useEffect(() => {
    const linked = new Set(linkedMatters.map((record) => record.recordId));
    setFilingClients(current => Object.keys(current).some(id => !linked.has(id))
      ? Object.fromEntries(Object.entries(current).filter(([id]) => linked.has(id))) : current);
    let next = chosen;
    for (const matter of [...doneMatters.current].filter((id) => !linked.has(id))) {
      doneMatters.current.delete(matter);
      for (const [key, matters] of addedFor.current) {
        const rest = matters.filter((id) => id !== matter);
        if (rest.length) addedFor.current.set(key, rest);
        else {
          addedFor.current.delete(key);
          next = next.filter((folder) => folderKey(folder) !== key);
        }
      }
    }
    linkedMatters.forEach((record, index) => {
      const found = freshFolders(index);
      if (!found || doneMatters.current.has(record.recordId)) return;
      doneMatters.current.add(record.recordId);
      for (const folder of found.map(pickedFolder)) {
        const key = folderKey(folder), matters = addedFor.current.get(key);
        if (next.some((item) => folderKey(item) === key)) {
          if (matters) addedFor.current.set(key, [...matters, record.recordId]);
        } else if (next.length < 30) {
          next = [...next, folder];
          addedFor.current.set(key, [record.recordId]);
        }
      }
    });
    setDecisions(current => {
      const remaining = Object.entries(current).filter(([id, choice]) => linked.has(id) &&
        (!choice?.fromProject || next.some(folder => folderKey(folder) === choice.fromProject)));
      return remaining.length === Object.keys(current).length ? current : Object.fromEntries(remaining);
    });
    if (next !== chosen) setChosen(next);
  }, [matterFoldersKey]);
  // A project without a name takes the name of the first matter the user links here (picked or created; not one the main
  // folder brings) that has no project yet: a matter with a project the user can read would get a second one of its name.
  // That name follows the matters until the user edits it: another first such matter replaces it, unlinking clears it.
  // A name the user typed is never touched. While it is looked up whether a matter has a project, the name waits.
  const namedByMatter = useRef<string | null>(null);
  const naming = useRef(0);
  const onMatterSelected = async (matters: { id: string; name: string; created: boolean }[]) => {
    if (namedByMatter.current === null ? projectName : name !== namedByMatter.current) return;
    const turn = ++naming.current;
    const source = directory.source;
    let next = "";
    for (const matter of matters) {
      const projects = matter.created ? 0 : source ? await queryRecords(source, { objectId: "projects", limit: 1,
        filterCriteria: { mode: "all", conditions: [{ fieldId: "matters", operator: "is", values: [matter.id] }] } }).then((page) => page.total, () => null) : null;
      if (turn !== naming.current) return;
      if (projects === 0) { next = matter.name.slice(0, 120); break; }
    }
    if (!next && namedByMatter.current === null) return;
    namedByMatter.current = next || null;
    setName(next);
  };
  // A linked matter without a folder: making one for it is offered, for the first such matter only, and not
  // while a lookup runs or once the user chose a folder themselves. The user chooses where in the folder dialog.
  const answered = linkedMatters.map((_, index) => freshFolders(index));
  const ownChoice = chosen.some((folder) => !addedFor.current.has(folderKey(folder)));
  const unfiled = linkedMatters.filter((_, index) => answered[index]?.length === 0);
  const bare = !matterField && canAdd && !ownChoice && answered.every(Boolean) ? linkedMatters.find((_, index) => answered[index]?.length === 0) : undefined;
  const bareName = useRecordsById(directory.source, "matters", bare ? [bare.recordId] : []).data?.records.find((record) => record.id === bare?.recordId)?.values.name;
  const makeFolderFor = (matter: FolderLink, name: string) => {
    folderFor.current = matter;
    chooseFor(null,folderNameFrom(name));
  };
  const setValue = (id: string, value: ProjectField["value"]) => {
    delete filled.current[id];
    setTemplateError(null);
    setEditedFields(current => projectFieldsSchema.parse((current ?? fields).map(field => field.id === id ? { ...field, value } : field)));
  };
  const changeTemplate = (id: string | null) => {
    const template = templates.find(item => item.id === id) ?? { id: "none", name: "", fields: [] };
    const next = applyProjectTemplate(fields, template);
    if (next.length > 50) { setTemplateError(t("projects.templates.too_many_fields")); return; }
    setTemplateId(id);
    if (editedFields !== null) setEditedFields(next);
  };
  useEffect(() => {
    if (props.open) {
      setName("");
      setEditedFields(null);
      setCustomizing(false);
      setCreatingRecord(null);
      setTemplateId(undefined);
      setInitializeFromFolders(false);
      setTemplateError(null);
      setChosen([]);
      setAutomatic(undefined); setFilingClients({}); setDecisions({}); setReview(undefined);
      choosingClient.current=null;
      setPickedClient(undefined);
      filled.current = {};
      addedFor.current.clear();
      namedByMatter.current = null;
      doneMatters.current.clear();
    }
  }, [props.open]);
  // Setting up from existing files needs a folder that has them.
  const existing = chosen[0];
  const setup = initializeFromFolders && Boolean(existing);
  const projectName = (name.trim() || (setup ? existing?.name : "") || "").slice(0, 120);
  const selectedIds = [...new Set(fields.flatMap(field=>field.type==="backoffice" && field.objectId==="matters" && field.value?.directoryId===directory.data?.directoryId ? field.value?.recordIds ?? [] : []))];
  const matterRows = useRecordsById(directory.source,"matters",matterField ? selectedIds : []);
  const clientIds = (id:string) => {
    const value = matterRows.data?.records.find(r=>r.id===id)?.values.clients;
    return Array.isArray(value) ? value.filter((v):v is string=>typeof v==="string") : [];
  };
  const needsMatter = templateId==="legal_matter" && settings("projects")?.requireMatter && fields.some(field=>field.type==="backoffice"&&field.objectId==="matters");
  const missingMatter = Boolean(needsMatter && !selectedIds.length);
  const first = selectedIds[0];
  const defaultReady = matterField && picker.places.roots.some(r=>r.id===matterField.storageId&&r.writable);
  const shouldFile = automatic ?? Boolean(matterField?.automatic && defaultReady);
  // A project folder is never an implicit assignment to another matter.
  const canFile = Boolean(selectedIds.length === 1 && matterField && workspaceId && unfiled[0]?.recordId === first && !existing);
  const filingClient = filingClients[first]?.recordIds[0] ?? (clientIds(first).length===1 ? clientIds(first)[0] : undefined);
  const clientField = settings("clients");
  const directoryId = directory.data?.directoryId;
  const clientFolders = useQuery({
    queryKey:["record-folders",props.client?.baseUrl,workspaceId,directoryId,directory.data?.permissions.userId,"clients",filingClient],
    enabled:Boolean(canFile && shouldFile && clientField && filingClient && directoryId && props.client && workspaceId),
    queryFn:()=>props.client!.folderFields(workspaceId!,{action:"list",recordId:filingClient!,directoryId:directoryId!,
      expectedUserId:directory.data!.permissions.userId,fieldId:clientField!.id}),retry:false,gcTime:0,
  });
  const selectedClientFolder = canFile && pickedClient?.id === filingClient ? pickedClient?.folder : undefined;
  const hasClientFolder = Boolean(clientFolders.data?.entries.length || clientFolders.data?.legacy?.length);
  const clientSelection = !hasClientFolder && selectedClientFolder ? selectionOf(selectedClientFolder) : undefined;
  const clientDestination = clientSelection && "storageId" in clientSelection ? clientSelection : undefined;
  const matterName = (id: string) => String(matterRows.data?.records.find(row => row.id === id)?.values.name ?? "");
  const targetFor = (id: string): FolderTarget => ({
    recordId: id, fieldId: matterField!.id, directoryId: directoryId!, expectedUserId: directory.data!.permissions.userId,
    clientId: filingClients[id]?.recordIds[0], projectName, ...(id === first && clientDestination && { clientDestination }),
  });
  const needsClient = (id: string) => !filingClients[id]?.recordIds.length && (
    (!clientIds(id).length && matterField?.requireClient) || clientIds(id).length > 1
  );
  const missingClient = Boolean(matterField && selectedIds.some(id => needsClient(id) &&
    (!clientIds(id).length || (id === first && canFile && shouldFile && !decisions[id]))));
  const auto = canFile && shouldFile && !decisions[first] && !missingClient;
  const autoTarget = auto && directoryId ? targetFor(first) : undefined;
  const delayedName = useDebounced(projectName, 200);
  const preview = useQuery({
    queryKey: ["project-folder-preview", props.client?.baseUrl, workspaceId, autoTarget],
    enabled: Boolean(autoTarget && workspaceId && props.client && !matterRows.isLoading && delayedName === projectName),
    retry: false, gcTime: 0, staleTime: Infinity,
    queryFn: () => checkFolderPlan(props.client!, workspaceId!, autoTarget!),
  });
  const autoPlan = preview.data;
  const reviewNeeded = auto && (!autoPlan || autoPlan.status !== "new" || preview.isFetching || delayedName !== projectName);
  const blocked = reviewNeeded || Boolean(matterField && (matterRows.isLoading || matterRows.error ||
    matterFolders.some(q => q.isFetching || q.error) || (canFile && shouldFile && clientFolders.isFetching)));
  const describe = (location: FolderLocation) => [
    picker.places.roots.find(root => root.id === location.storageId)?.name ??
      picker.places.sources.find(source => source.connectionId === location.storageId)?.name ?? location.storageId,
    ...folderCrumbs(location.path).map(crumb => crumb.name),
  ].join(" / ");
  const reviewMatter = review && unfiled.find(item => item.recordId === review);
  const activeDecisions = unfiled.flatMap(({ recordId }) => {
    const decision = decisions[recordId];
    if (!decision || (decision.fromProject && !chosen.some(folder => folderKey(folder) === decision.fromProject))) return [];
    return [decision];
  });
  const submit = async () => {
    if (preparing || blocked || missingMatter || missingClient || !props.client || directory.isLoading) return;
    setPreparing(true); setTemplateError(null);
    try {
      const selectedFolders = [...chosen];
      const state = directory.data;
      if (matterField && state?.directoryId) {
        for (const id of selectedIds) {
          const row = matterRows.data?.records.find(r=>r.id===id);
          const clientId = filingClients[id]?.recordIds[0];
          if (row && !clientIds(id).length && clientId) {
            const saved = z.object({record:BackOfficeRecordSchema}).parse(await writeBackOfficeRecord(props.client,state,{
              id,revision:row.revision,objectId:"matters",values:{clients:[clientId]}
            }));
            await applySavedRecord(cache,props.client.baseUrl,state,saved.record);
          }
        }
        const pending = [...activeDecisions];
        if (autoTarget && autoPlan && workspaceId) {
          pending.push({ workspaceId, location: autoPlan.location, parent: autoPlan.existingClient,
            request: { ...autoTarget, action: "provision", expectedPlan: autoPlan.token } });
        }
        if (filingClient && clientField && clientSelection && workspaceId && pending.some(item => item.request.recordId === first)) {
          await props.client.folderFields(workspaceId, {
            directoryId: state.directoryId, expectedUserId: state.permissions.userId, action: "attach", recordId: filingClient,
            fieldId: clientField.id, selection: clientSelection,
          });
        }
        const filedClients = new Set<string>();
        for (const { request, workspaceId: source, location, parent } of pending) {
          let input = request;
          if (request.action === "provision") {
            const ids = clientIds(request.recordId);
            const id = request.clientId ?? (ids.length === 1 ? ids[0] : undefined);
            // Filing a sibling may just have created their shared client folder. Only
            // accept a fresh plan for the exact new folder that was confirmed.
            if (id && filedClients.has(id)) {
              const next = await checkFolderPlan(props.client, source, targetFor(request.recordId), request.destination);
              if (next.status !== "new" || next.location.storageId !== location?.storageId || next.location.path !== location.path)
                throw new Error(t("filing.path_changed"));
              input = { ...request, expectedPlan: next.token };
            }
            if (id) filedClients.add(id);
          }
          const result = await props.client.folderFields(source, input);
          const entry = result.entries.find(item => location
            ? item.location?.storageId === location.storageId && item.location.path === location.path
            : request.action === "attach" && "localPath" in request.selection && item.folder?.path === request.selection.localPath)
            ?? (result.entries.length === 1 ? result.entries[0] : undefined);
          if (!entry?.folder) throw new Error(t("filing.unavailable"));
          offerClientFolder(props.client, source, request, parent, cache);
          const folder = pickedFolder({ ...entry.folder, private: entry.folder.private || entry.visibility === "private" });
          const index = selectedFolders.findIndex(item => folderKey(item) === folderKey(folder));
          if (index < 0) {
            selectedFolders.push(folder);
            addedFor.current.set(folderKey(folder), [request.recordId]);
          } else if (folder.input.private) selectedFolders[index] = folder;
          // Folder writes finish before project creation. Retain the successful choices
          // if a later matter or the workspace fails, so a retry uses the same folders.
          setChosen([...selectedFolders]);
          decide(request.recordId);
          const sourceRecord = linkedMatters.find(item => item.recordId === request.recordId);
          if (sourceRecord) cache.setQueryData(
            ["record-folders", props.client.baseUrl, workspaceId, state.permissions.userId, sourceRecord],
            { folders: [entry.folder] },
          );
          void cache.invalidateQueries({queryKey:["storage-children"]});
          void cache.invalidateQueries({queryKey:["record-folders",props.client.baseUrl]});
          void cache.invalidateQueries({queryKey:["back-office",props.client.baseUrl,"folder-fields"]});
        }
      }
      const inputs = selectedFolders.length ? selectedFolders.map(folder => folder.input) : undefined;
      await props.onConfirm({name:projectName,templateId,...(editedFields!==null?{projectFields:editedFields}:{}),
        templateLanguage:currentLocale(),initializeFromFolders:setup,...(inputs ? { folders: inputs } : { folderMode: "default" })});
    } catch (cause) {
      setTemplateError(folderError(cause));
      if (autoTarget) void preview.refetch();
    }
    finally {setPreparing(false);}
  };
  const choose = () => {
    folderFor.current = null;
    chooseFor(null);
  };
  return (
    <>
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open && !props.submitting) props.onClose();
      }}
    >
      <DialogContent
        className="max-h-[calc(100dvh-3rem)] gap-6 overflow-y-auto rounded-3xl p-7 sm:max-w-xl sm:p-8"
        showCloseButton={!props.submitting}
      >
        <DialogHeader>
          <DialogTitle className="text-2xl font-semibold tracking-tight">{t("projects.create")}</DialogTitle>
          <DialogDescription>{t("project_folders.create_description")}</DialogDescription>
        </DialogHeader>
        <form
          className="min-w-0 space-y-5"
          onSubmit={(event) => {
            if (event.target !== event.currentTarget) return;
            event.preventDefault();
            if (!catalog.ready || props.submitting || creatingRecord || !projectName) return;
            void submit();
          }}
        >
          <InputGroup className="h-12 rounded-xl bg-background">
            <InputGroupAddon className="h-full border-r border-border px-4 text-foreground"><Briefcase className="size-5" /></InputGroupAddon>
            <InputGroupInput autoFocus required={!setup} maxLength={120} aria-label={t("projects.name")} placeholder={t("projects.name")} value={name} disabled={props.submitting} className="h-full px-4 text-base" onChange={(event) => { setTemplateError(null); namedByMatter.current = null; naming.current++; setName(event.target.value); }} />
          </InputGroup>
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-x-3">
              <ProjectTemplateSelect compact value={templateId} onChange={changeTemplate} disabled={props.submitting || !catalog.ready} />
              <Button type="button" variant="ghost" size="sm" className="text-xs text-muted-foreground" disabled={props.submitting || !catalog.ready} onClick={() => setCustomizing(true)}><Settings2 className="size-3.5" />{t("projects.customize_connections")}</Button>
            </div>
            {/* A matter created here starts with the project's name; a project without a name takes the new matter's. */}
            {props.open && quickFields.length > 0 && <div className="flex flex-wrap items-start gap-2">
              {quickFields.map(field => <ProjectCreationRecordPicker key={`${templateId}:${field.id}`} client={props.client} source={directory.source}
                field={field} disabled={props.submitting || !catalog.ready} onCreatingChange={onCreatingChange}
                suggestedName={field.objectId === "matters" ? projectName : undefined}
                onSelected={field.objectId === "matters" ? (matters) => void onMatterSelected(matters) : undefined}
                onChange={value => setValue(field.id, value)} />)}
            </div>}
            {missingMatter && <p className="text-xs text-muted-foreground">{t("filing.matter_missing")}</p>}
            {matterField && selectedIds.map(id=>{
              const ids = clientIds(id);
              if (!ids.length && matterField.requireClient) return <div key={id} className="space-y-1">
                {!filingClients[id] && <p className="text-xs text-muted-foreground">{t("filing.client_missing")} {matterName(id)}</p>}
                <ProjectCreationRecordPicker key={filingClients[id]?.recordIds[0] ?? "empty"} client={props.client} source={directory.source} field={{id:"filingClient",type:"backoffice",label:t("filing.choose_client"),objectId:"clients",multiple:false,value:filingClients[id]??null}}
                  disabled={props.submitting||preparing} onChange={value=>{ decide(id); setPickedClient(undefined); setFilingClients(old=>({...old,[id]:value})); }} onCreatingChange={onCreatingChange}/>
              </div>;
              if (ids.length>1 && unfiled.some(m => m.recordId === id) && directory.data?.directoryId) return <select key={id} aria-label={t("filing.choose_client") + " · " + matterName(id)} className="w-full rounded border border-border bg-background p-2" value={filingClients[id]?.recordIds[0]??""}
                onChange={event=>{const value=event.target.value; decide(id); setPickedClient(undefined); setFilingClients(old=>({...old,[id]:value?{directoryId:directory.data!.directoryId!,recordIds:[value]}:null}));}}>
                <option value="">{t("filing.choose_client")} · {matterName(id)}</option>
                {ids.map(clientId=><option key={clientId} value={clientId}>{String(pageRecords(matterRows.data).find(r=>r.id===clientId)?.values.name??clientId)}</option>)}
              </select>;
              return null;
            })}
            {detailFields.length > 0 && <details key={templateId} className="group">
              <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-md py-1 text-sm text-muted-foreground [&::-webkit-details-marker]:hidden">
                <ChevronRight aria-hidden className="size-3.5 group-open:rotate-90" />{t("projects.metadata")} ({detailFields.length})
              </summary>
              <ProjectProperties client={props.client} fields={detailFields} onSave={async (id, value) => setValue(id, value)} />
            </details>}
            {directory.error && fields.some(field => field.type === "backoffice") && <p role="alert" className="text-xs text-destructive">{t("projects.connections.unavailable")}</p>}
          </div>
          <fieldset disabled={props.submitting || preparing} className="min-w-0 space-y-2">
            <legend className="mb-2 text-sm font-medium">{t("project_folders.title")}</legend>
            {canFile && !decisions[first] && <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <label className="flex items-center gap-2"><input type="checkbox" checked={shouldFile} onChange={e=>{ setAutomatic(e.target.checked); setTemplateError(null); if (!e.target.checked) setPickedClient(undefined); }}/>{t("filing.automatic")}</label>
            </div>}
            {canFile && shouldFile && filingClient && clientField && !hasClientFolder && !clientFolders.isLoading && <div className="flex items-center gap-2 text-xs">
              <button type="button" className="truncate text-left hover:underline" onClick={()=>chooseFor(filingClient)}>
                {t("filing.pick_client_folder")}{selectedClientFolder ? " • "+selectedClientFolder.name : ""}
              </button>
              {selectedClientFolder && <button type="button" aria-label={t("filing.remove")} onClick={()=>{setPickedClient(undefined); decide(first);}}><X size={14}/></button>}
            </div>}
            {matterField && (matterRows.error || matterFolders.some(q => q.error)) && <p role="alert" className="text-sm text-destructive">{t("filing.load_failed")}</p>}
            {matterField && unfiled.map(({recordId: id}) => {
              const decision = decisions[id];
              const automaticHere = id === first && auto;
              const location = decision?.location ?? (automaticHere ? autoPlan?.location : undefined);
              const local = decision?.request.action === "attach" && "localPath" in decision.request.selection ? decision.request.selection.localPath : undefined;
              const title = matterName(id);
              const sourceFolder = decision?.fromProject ? chosen.find(folder => folderKey(folder) === decision.fromProject) : existing;
              const selection = sourceFolder && selectionOf(sourceFolder);
              const needsReview = automaticHere && autoPlan?.status === "folder";
              const disabled = Boolean(needsClient(id) || !canAdd || !workspaceId || !directoryId);
              return <div key={id} className="space-y-2 rounded-xl border border-border px-3 py-2.5 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="break-words font-medium">{title}</div>
                    {(location || local) && <p className="break-words text-xs text-muted-foreground">{location ? describe(location) : local}</p>}
                    {automaticHere && (preview.isFetching || delayedName !== projectName) && <span className="text-xs text-muted-foreground">{t("filing.checking")}</span>}
                  </div>
                  <Button type="button" size="sm" variant="outline" disabled={disabled}
                    onClick={() => { setReview(id); setTemplateError(null); }}>
                    {needsReview || !location ? t("folders.choose_folder") : t("filing.review")}
                  </Button>
                  {decision && <Button type="button" size="icon-sm" variant="ghost" aria-label={t("project_folders.remove_named", { name: title })}
                    onClick={() => { decide(id); if (id === first) setAutomatic(false); }}><X /></Button>}
                </div>
                {decision?.request.action === "provision" && <p className="text-xs text-muted-foreground">{t("filing.new_on_save")}</p>}
                {automaticHere && (preview.error || autoPlan && autoPlan.status !== "new") && <p role="status" className="text-xs text-muted-foreground">
                  {preview.error ? folderError(preview.error) : needsReview ? t("filing.folder_exists")
                    : autoPlan?.status === "file" ? t("filing.file_exists") : autoPlan?.error ?? t("filing.folder_limited")}
                </p>}
                {sourceFolder && selection && workspaceId && directoryId && (!decision || decision.fromProject) &&
                  <label className="flex items-center gap-2 text-xs">
                    <input type="checkbox" checked={Boolean(decision?.fromProject)} onChange={event => {
                      if (!event.target.checked) { decide(id); return; }
                      decide(id, { fromProject: folderKey(sourceFolder), workspaceId,
                        location: "storageId" in selection ? selection : undefined,
                        request: { ...targetFor(id), action: "attach", selection, ...(sourceFolder.input.private && { visibility: "private" }) } });
                    }} />
                    {t("filing.use_for", {folder:sourceFolder.name, matter:title})}
                  </label>}
              </div>;
            })}
            {!chosen.length ? <div className="flex min-w-0 items-center justify-between gap-3">
              {!auto && !activeDecisions.length && <span className="min-w-0"><span className="block text-sm">{t("project_folders.none_chosen")}</span><span className="text-xs text-muted-foreground">{t("project_folders.none_chosen_hint")}</span></span>}
              {canAdd && <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={choose}><Plus className="size-3.5" />{t("project_folders.add_first")}</Button>}
            </div> : <>
              <ul className="divide-y divide-border rounded-xl border border-border">
                {chosen.map((folder, index) => <FolderRow key={JSON.stringify(folder.input)} kind={folder.kind} main={index === 0 && chosen.length > 1} readOnly={folder.readOnly}
                drive={folder.input.kind === "local" ? driveOf(picker.places.drives, folder.input.path) : undefined}
                  provider={folder.provider} name={folder.name} detail={folder.location}
                  onRemove={() => remove(folder)} />)}
              </ul>
              <div className="flex min-w-0 items-center justify-between gap-3">
                <p className="min-w-0 text-xs text-muted-foreground">{chosen.length > 1 ? t("project_folders.main_hint") : null}</p>
                {canAdd && <Button type="button" variant="ghost" size="sm" className="shrink-0 text-xs text-muted-foreground" onClick={choose}><Plus className="size-3.5" />{t("project_folders.add_another")}</Button>}
              </div>
            </>}
            {bare && typeof bareName === "string" && <Button type="button" variant="ghost" size="sm" className="text-xs text-muted-foreground" onClick={() => makeFolderFor(bare, bareName)}>
              <FolderPlus className="size-3.5" />{t("project_folders.create_for_matter", { name: bareName })}
            </Button>}
          </fieldset>
          <div className="flex items-start justify-between gap-5 border-t border-border/60 pt-5">
            <div className="space-y-1.5"><label htmlFor="project-folder-setup" className="cursor-pointer text-sm font-medium">{t("projects.setup.label")}</label><p id="project-folder-setup-hint" className="text-xs leading-relaxed text-muted-foreground">{t(existing ? "projects.setup.hint" : "projects.setup.choose_existing")}</p></div>
            <Switch id="project-folder-setup" className="mt-0.5" checked={setup} onCheckedChange={setInitializeFromFolders} disabled={!existing || props.submitting} aria-describedby="project-folder-setup-hint" />
          </div>
          {catalog.isError ? <p role="alert" className="text-sm text-destructive">{t("projects.templates.load_failed")} <Button type="button" variant="link" onClick={() => void catalog.refetch()}>{t("projects.templates.reload")}</Button></p> : null}
          {props.error || templateError ? (
            <p role="alert" className="text-sm text-destructive">
              {props.error || templateError}
            </p>
          ) : null}
          <DialogFooter className="mx-0 mb-0 mt-7 gap-3 border-0 bg-transparent p-0">
            <Button
              type="button"
              variant="ghost"
              disabled={props.submitting}
              onClick={props.onClose}
            >
              {t("projects.cancel")}
            </Button>
            <Button
              type="submit"
              disabled={props.submitting || preparing || directory.isLoading || missingMatter || missingClient || blocked || Boolean(creatingRecord) || !catalog.ready || !projectName || !props.client}
            >
              {props.submitting || preparing ? t("projects.creating") : t(setup ? "projects.setup.create" : "projects.create")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    {props.open && picker.dialog}
    {props.open && reviewMatter && matterField && props.client && directoryId && <RecordFolderPicker
      client={props.client} places={picker.places} target={targetFor(reviewMatter.recordId)}
      title={t("filing.choose_for", {name: matterName(reviewMatter.recordId)})}
      busy={false} error="" clearError={() => setTemplateError(null)}
      onClose={() => setReview(undefined)}
      onSave={(request, source, location, parent) => {
        decide(reviewMatter.recordId, { request, workspaceId: source, location, parent });
        setReview(undefined);
      }} />}
    {props.open && customizing && <Dialog open onOpenChange={setCustomizing}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl"><DialogHeader><DialogTitle>{t("projects.customize_connections")}</DialogTitle><DialogDescription>{t("projects.customize_connections_hint")}</DialogDescription></DialogHeader>
        <ProjectMetadata client={props.client} details={{ fields }} showTemplates={false} onCancel={() => setCustomizing(false)} onSave={async next => { setEditedFields(next); setCustomizing(false); }} />
      </DialogContent>
    </Dialog>}
    </>
  );
}

const folderKey = (folder: PickedFolder) => JSON.stringify({ ...folder.input, private: undefined });

/** A folder found for a matter, as if the user had chosen it in the folder dialog. */
function pickedFolder(folder: RecordFolder): PickedFolder {
  const picked = folderChoice(folder);
  return folder.private ? { ...picked, input: { ...picked.input, private: true } } : picked;
}

function folderChoice(folder: RecordFolder): PickedFolder {
  if (folder.kind === "local") return computerFolder(folder.path);
  if (folder.kind === "cloud") return {input:{kind:"cloud",connectionId:folder.connectionId,path:folder.path},
    kind:"cloud",name:folder.name,location:folder.path,readOnly:folder.readOnly};
  return {
    input: { kind: "legal-storage", folderId: folder.folderId }, kind: "legal-storage", name: folder.name,
    location: [t("files.legalwork_storage"), ...folder.path.split("/").slice(0, -1)].join(" › "), storagePath: folder.path,
    ...(folder.records ? { records: folder.records } : {}), ...(folder.readOnly ? { readOnly: true } : {}),
  };
}

/** One of the new project's folders: what and where it is, Main on the first of several. */
function FolderRow(props: { kind: PickedFolder["kind"]; drive?: StorageRoot; provider?: string; name: string; detail?: string; main: boolean; readOnly?: boolean; onRemove?: () => void }) {
  return <li className="flex min-h-14 min-w-0 items-center gap-3 py-2 pl-4 pr-2">
    <FolderKindIcon kind={props.kind} drive={props.drive} provider={props.provider} className="size-6" />
    <span className="min-w-0 flex-1">
      <span className="flex min-w-0 items-center gap-2">
        <span className="truncate text-sm" title={props.name}>{props.name}</span>
        {props.main && <Badge variant="secondary" className="h-5 shrink-0 rounded-md px-1.5 text-[11px] font-normal text-muted-foreground">{t("project_folders.main")}</Badge>}
        {props.readOnly && <Badge variant="secondary" className="h-5 shrink-0 gap-1 rounded-md px-1.5 text-[11px] font-normal text-muted-foreground"><Eye aria-hidden />{t("project_folders.read_only")}</Badge>}
      </span>
      {props.detail && <span className="block truncate text-xs text-muted-foreground" title={props.detail}>{props.detail}</span>}
    </span>
    {props.onRemove && <Button type="button" variant="ghost" size="icon-sm" className="shrink-0 text-muted-foreground" aria-label={t("project_folders.remove_named", { name: props.name })} onClick={props.onRemove}><X /></Button>}
  </li>;
}
