import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  BackOfficeModelSchema, BackOfficeRecordSchema, canonicalBackOfficeAudit,
  defaultBackOfficeModel, defaultBackOfficeValues, type BackOfficeRecord,
} from "../contract/index.ts";
import { db, type Tx } from "../db/client.ts";
import { backOfficeModels, backOfficeOperations, backOfficeRecords, projects } from "../db/schema.ts";
import { projectVisible } from "../projects/access.ts";
import { canReadDirectoryRecord } from "./permissions.ts";
import { verifyDirectoryRead, withBackOfficeRevisions } from "./revision-history.ts";
import { directoryActor } from "./service.ts";
import { mayChangeAccess, trackAccess } from "./access-changes.ts";
import { changeTimeApproval, timeApprovalPrice } from "./time-approval.ts";
import { suggestBillingNarrative } from "./billing-narrative.ts";
import {
  TimeDraftSchema, TimeEntrySchema, TimePolicySchema,
  assignedTimeReviewer, resolveTimePolicy, soleMatterClient, timePolicyError, type TimeDraft, type TimeEntry, type TimePolicy, type TimesheetApprovalCommand,
} from "./timesheet-contract.ts";

import { invoiceSequenceObject, isManagedTimeRecord, timesheetPolicyObject, verifiedTimekeeper } from "./timesheet-storage.ts";
import { authorizeTimeIncrement } from "./time-policy-write.ts";
import { calculateInvoiceDraft } from "./timesheet-invoice-draft.ts";
import { currencyScale } from "./invoice-template.ts";
import { TimeInvoiceSchema, type TimeInvoice, type TimeInvoiceDraft, type TimesheetState } from "./timesheet-schema.ts";
import { loadOrgMembers, currentMemberRole } from "../host/index.ts";
import { IntakeError, type IntakeErrorStatus } from "../http/errors.ts";
import { type DataCaller } from "../host/contract.ts";
const changeSchema = z.object({ action: z.string(), actorId: z.string(), agentId: z.literal("timekeeping").optional(), reason: z.string().optional() });
const currentEntrySchema = TimeEntrySchema.omit({ history: true });
const workflowSchema = z.object({
  entry: currentEntrySchema,
  change: changeSchema.optional(),
  reviewerId: z.string().optional(),
  createDigest: z.string().optional(),
});
type Workflow = Omit<z.infer<typeof workflowSchema>, "entry"> & { entry: TimeEntry };
type StoredBilling = {
  timePolicy?: TimePolicy;
  issuedInvoice?: TimeInvoice; invoiceCreateDigest?: string;
};
type StoredRecord = BackOfficeRecord & StoredBilling & { timesheet?: Workflow };
type StoredData = BackOfficeRecord & StoredBilling & { timesheet?: z.infer<typeof workflowSchema> };

function fail(message: string, status: IntakeErrorStatus = 400): never {
  throw new IntakeError(status, status === 403 ? "forbidden" :
    status === 404 ? "not_found" : status === 409 ? "conflict" : "invalid_request", message);
}

const hash = (value: unknown) => createHash("sha256")
  .update(canonicalBackOfficeAudit(z.json().parse(JSON.parse(JSON.stringify(value))))).digest("hex");
function stableId(value: unknown) {
  const key = hash(value);
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-5${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`;
}
function stored(data: unknown): StoredRecord {
  const record = BackOfficeRecordSchema.parse(data);
  if (record.objectId === timesheetPolicyObject)
    return { ...record, timePolicy: z.object({ timePolicy: TimePolicySchema }).parse(data).timePolicy };
  if (record.objectId === "invoices")
    return { ...record, ...z.object({ issuedInvoice: TimeInvoiceSchema.optional(), invoiceCreateDigest: z.string().optional() }).parse(data) };
  if (!isManagedTimeRecord(data)) return record;
  const { timesheet: raw } = z.object({
    timesheet: z.looseObject({ entry: z.record(z.string(), z.unknown()) }),
  }).parse(data);
  const { history, ...current } = raw.entry;
  const workflow = workflowSchema.parse({ ...raw, entry: current });
  const previousChange = Array.isArray(history) ? changeSchema.safeParse(history.at(-1)) : undefined;
  return { ...record, timesheet: {
    ...workflow, change: workflow.change ?? (previousChange?.success ? previousChange.data : undefined),
    entry: { ...workflow.entry, history: [] },
  } };
}
const membersEqual = (left: string[], right: string[]) =>
  left.length === right.length && left.every(id => right.includes(id));
const exposed = (status: TimeEntry["status"]) => ["submitted", "approved", "invoiced"].includes(status);
const emptyText = (value: unknown) => typeof value === "string" ? value : "";
const entity = (record: BackOfficeRecord) => ({ id: record.id, name: emptyText(record.values.name) });

function importedTime(record: StoredRecord, userId: string): Workflow | undefined {
  const v = record.values;
  if (record.ownerId !== userId || v.timekeeper !== null && v.timekeeper !== undefined &&
      typeof v.timekeeper !== "string") return;
  // Imported contact relations require a verified member identity. A name match is insufficient.
  const date = emptyText(v.serviceDate || v.startedAt).slice(0, 10);
  const fullClock = emptyText(v.startedAt).includes("T") && emptyText(v.endedAt).includes("T");
  const entry = TimeEntrySchema.safeParse({
    id: record.id, workerId: userId, authorId: userId, history: [],
    date, matterId: v.matter, clientId: emptyText(v.client),
    ...(fullClock ? { startAt: v.startedAt, endAt: v.endedAt } : {}),
    activity: emptyText(v.activity) || "Other",
    narrative: v.billingNarrative || v.name,
    workedMinutes: v.recordedMinutes, billableMinutes: v.billableMinutes ?? 0,
    billable: Number(v.billableMinutes ?? 0) > 0,
    status: v.status === "Invoiced" ? "invoiced" : v.status === "Approved" || v.status === "Written off" ? "approved" : "confirmed",
    source: "manual", legacy: true, revision: record.revision,
  });
  if (entry.success) return { entry: entry.data };
}

export async function firmTimesheet(caller: DataCaller, command?: TimesheetApprovalCommand, agent?: "timekeeping") {
  const actor = await directoryActor(caller);
  const approvesWithEdit = command?.type === "review" && command.approve;
  const people = (await loadOrgMembers(caller.orgId)).map(member => ({
    id: member.userId, name: member.name || member.email || member.userId,
  }));
  const hasMember = (id: string) => people.some(member => member.id === id);
  const canManage = caller.orgRole === "org:admin" && actor.edit && actor.finance;
  if (command && !actor.edit) fail("Time entry editing requires firm access.", 403);

  async function execute(tx: Tx) {
    if (command) await tx.insert(backOfficeModels).values({ orgId: caller.orgId, model: defaultBackOfficeModel() }).onConflictDoNothing();
    const [root] = await tx.select().from(backOfficeModels).where(eq(backOfficeModels.orgId, caller.orgId));
    if (!command && root && !await verifyDirectoryRead(tx, caller.orgId))
      throw new Error("The firm's signed Back Office history is unavailable.");
    const model = root ? BackOfficeModelSchema.parse(root.model) : defaultBackOfficeModel();
    const activeObjects = new Set(model.objects.filter(object => !object.archived).map(object => object.id));
    const timeObject = model.objects.find(object => object.id === "timeEntries" && !object.archived);
    const storedRows = await tx.select({ data: backOfficeRecords.data }).from(backOfficeRecords)
      .where(and(eq(backOfficeRecords.orgId, caller.orgId), inArray(backOfficeRecords.objectId, [
        "clients", "matters", "timeEntries", "projectLinks", "people", "feeAgreements", "invoices",
        timesheetPolicyObject, invoiceSequenceObject,
      ])));
    const rows = storedRows.map(row => stored(row.data));
    const records = new Map(rows.map(record => [record.id, record]));
    const directory = rows.filter(record => !record.archivedAt && activeObjects.has(record.objectId) &&
      canReadDirectoryRecord(record, records, actor, model));
    const clients = directory.filter(record => record.objectId === "clients").map(record =>
      ({ ...entity(record), billingAddress: emptyText(record.values.billingAddress) }));
    const hasClient = (id: string) => clients.some(client => client.id === id);
    const matters = directory.filter(record => record.objectId === "matters").map(record => ({
      ...entity(record), reference: emptyText(record.values.reference),
      clientIds: Array.isArray(record.values.clients)
        ? record.values.clients.filter((id): id is string => typeof id === "string" && hasClient(id)) : [],
    }));
    const projectRows = await tx.select({ id: projects.id, name: projects.name }).from(projects).where(projectVisible(caller));
    const linkedProjects = projectRows.map(project => ({
      ...project, matterIds: directory.filter(row => row.objectId === "projectLinks" &&
        row.values.projectId === project.id && typeof row.values.matter === "string")
        .map(row => String(row.values.matter)),
    }));
    const policyVisible = (policy: TimePolicy) => policy.scope === "firm" ||
      (policy.scope === "client" ? clients : policy.scope === "matter" ? matters : linkedProjects)
        .some(entity => entity.id === policy.targetId);
    const policies = rows.flatMap(row => row.timePolicy && policyVisible(row.timePolicy) ? [row.timePolicy] : []);
    for (const agreement of directory.filter(row => row.objectId === "feeAgreements")) {
      const { client, matter, basis, incrementMinutes, hourlyRate, signedAgreement } = agreement.values;
      const target = emptyText(matter || client);
      if (!target || (matter && !matters.some(item => item.id === target)) ||
          (typeof client === "string" && !hasClient(client))) continue;
      const rate = z.object({ amountMinor: z.number(), currency: z.string() }).safeParse(hourlyRate);
      const currency = rate.success ? rate.data.currency : undefined;
      const scale = currency && /^[A-Z]{3}$/.test(currency)
        ? new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2
        : 2;
      const nonHourlyBasis = basis === "RVG" ? "tariff" : basis === "Flat fee" || basis === "Flat fee with included time"
        ? "fixed" : undefined;
      const terms = TimePolicySchema.safeParse({
        scope: matter ? "matter" : "client", targetId: target, agreementId: agreement.id,
        ...(!matter && Array.isArray(signedAgreement) && signedAgreement.length && typeof incrementMinutes === "number"
          ? { bindingIncrement: true } : {}),
        ...(matter && typeof client === "string" ? { agreementClientId: client } : {}),
        effectiveFrom: "0001-01-01", revision: 0,
        incrementMinutes: typeof incrementMinutes === "number" ? incrementMinutes : undefined,
        hourlyRate: rate.success ? rate.data.amountMinor / 10 ** scale : undefined,
        currency, allocationUnavailable: Boolean(basis && basis !== "Hourly") || !rate.success,
        ...(nonHourlyBasis ? { nonHourlyAgreement: true, nonHourlyBasis } : {}),
      });
      if (terms.success) policies.push(terms.data);
    }
    const resolve = (entry: TimeDraft) => resolveTimePolicy(policies, entry.clientId, entry.matterId, entry.date, entry.projectId);
    const canReview = () => actor.finance && actor.edit && policies.some(policy => policy.reviewerId === caller.userId);
    const linked = (entry: TimeDraft) => {
      const matter = matters.find(row => row.id === entry.matterId);
      return Boolean(matter && (!entry.clientId || matter.clientIds.includes(entry.clientId)) &&
        (!entry.projectId || linkedProjects.some(project => project.id === entry.projectId && project.matterIds.includes(entry.matterId))));
    };
    const validate = (draft: TimeDraft) => {
      if (!linked(draft)) fail("Choose an accessible matter and linked billing client or project.", 404);
      const error = timePolicyError(draft, resolve(draft));
      if (error) fail(error);
    };
    const reviewer = (entry: TimeEntry) => {
      return assignedTimeReviewer(resolve(entry), entry.workerId);
    };
    const isReviewer = (item: Workflow) => canReview() && item.reviewerId === caller.userId &&
      reviewer(item.entry) === caller.userId && item.entry.workerId !== caller.userId && exposed(item.entry.status);
    const read = (record: StoredRecord) => {
      if (!timeObject || record.objectId !== "timeEntries" || record.archivedAt) return;
      if (record.timesheet) return record.timesheet;
      if (!canReadDirectoryRecord(record, records, actor, model)) return;
      const contact = records.get(emptyText(record.values.timekeeper));
      if (record.values.timekeeper && (contact?.archivedAt || verifiedTimekeeper(caller.orgId, contact) !== caller.userId)) return;
      return importedTime(record, caller.userId);
    };
    const visible = (item: Workflow) => linked(item.entry) &&
      (item.entry.workerId === caller.userId || isReviewer(item));
    const ownWithoutReviewer = (item: Workflow) => actor.finance && actor.edit &&
      item.entry.workerId === caller.userId && !reviewer(item.entry);
    const directInvoice = (item: Workflow) => item.entry.status === "confirmed" && ownWithoutReviewer(item);
    const canInvoiceEntry = (item: Workflow) => isReviewer(item) || directInvoice(item) ||
      item.entry.status === "approved" && ownWithoutReviewer(item);
    const canInvoice = () => canReview() || [...records.values()].some(record => {
      const item = record.timesheet;
      return item && item.entry.billable && linked(item.entry) && canInvoiceEntry(item);
    });
    function validateInvoiceEntry(item: Workflow) {
      if (!canInvoiceEntry(item)) fail("Only the assigned reviewer or owner of time without review can invoice this entry.", 403);
      if (directInvoice(item)) validate(item.entry);
    }
    const getEntry = (ref: { id: string; revision: number }) => {
      const record = records.get(ref.id);
      const item = record && read(record);
      if (!item || !visible(item)) fail("The time entry is unavailable.", 404);
      if (item.entry.revision !== ref.revision) fail("This time entry has changed. Refresh before saving.", 409);
      return item;
    };
    const liveMembers = new Map<string, ReturnType<typeof currentMemberRole>>();
    function currentMember(userId: string) {
      const lookup = liveMembers.get(userId) ?? currentMemberRole(caller.orgId, userId);
      liveMembers.set(userId, lookup);
      return lookup;
    }
    const requireReviewer = (item: Workflow) => {
      if (!isReviewer(item)) fail("The assigned independent reviewer must perform this action.", 403);
    };

    let cursor = root?.cursor ?? 0;
    const access = trackAccess(tx, caller.orgId);
    const projectOf = (item: StoredRecord) => item.timesheet?.entry.projectId ?? item.values.projectId;
    async function save(record: StoredRecord) {
      const previous = records.get(record.id);
      if (previous && (mayChangeAccess(model, previous, record) || projectOf(previous) !== projectOf(record))) await access.note(model, [record]);
      cursor++;
      let data: StoredData;
      if (record.timesheet) {
        const entry = { ...record.timesheet.entry, history: undefined };
        delete entry.history;
        data = { ...record, timesheet: { ...record.timesheet, entry } };
      } else {
        data = { ...record, timesheet: undefined };
      }
      await tx.insert(backOfficeRecords).values({ orgId: caller.orgId, id: record.id, objectId: record.objectId,
        data, revision: record.revision, seq: cursor })
        .onConflictDoUpdate({ target: [backOfficeRecords.orgId, backOfficeRecords.id],
          set: { data, revision: record.revision, seq: cursor } });
      if (previous && (previous.access !== record.access || !membersEqual(previous.members, record.members))) {
        await tx.insert(backOfficeOperations).values({ orgId: caller.orgId, id: randomUUID(), userId: caller.userId,
          hash: hash([record.id, cursor]), result: { cursor, reauthorize: true } });
      }
      records.set(record.id, record);
    }
    const snapshot = (entry: TimeEntry) => ({
      ...TimeDraftSchema.parse(Object.fromEntries(Object.entries(entry).filter(([key]) => key in TimeDraftSchema.shape))),
      hourlyRate: entry.hourlyRate, currency: entry.currency, status: entry.status,
      policyDigest: entry.policyDigest, activityLabel: entry.activityLabel,
      nonHourlyApproval: entry.nonHourlyApproval, nonHourlyBasis: entry.nonHourlyBasis,
    });
    async function write(item: Workflow, action: string, reason?: string, invoiceId?: string) {
      if (!timeObject) fail("The firm's time entry table is unavailable.", 409);
      const now = new Date().toISOString();
      const old = records.get(item.entry.id);
      const entry = item.entry;
      entry.revision = (old?.revision ?? 0) + 1;
      entry.legacy = false;
      item.change = { actorId: caller.userId, agentId: agent, action, reason };
      entry.history = [];
      const fields = {
        ...(old?.values ?? defaultBackOfficeValues(timeObject)),
        name: entry.narrative.slice(0, 240), billingNarrative: entry.narrative,
        matter: entry.matterId, client: entry.clientId || null, startedAt: entry.startAt ?? entry.date,
        endedAt: entry.endAt ?? null, recordedMinutes: entry.workedMinutes, billableMinutes: entry.billableMinutes,
        ...(invoiceId ? { invoice: invoiceId } : {}),
        status: entry.status === "invoiced" ? "Invoiced" : entry.status === "approved" ? "Approved" : entry.status === "submitted" ? "Submitted" :
          entry.status === "declined" ? "Written off" : "Draft",
      };
      await save({ id: entry.id, objectId: "timeEntries",
        values: Object.fromEntries(Object.entries(fields).filter(([key]) => timeObject.fields.some(field => field.id === key))),
        sourceId: old?.sourceId, revision: entry.revision, schemaRevision: model.revision, ownerId: entry.workerId,
        createdAt: old?.createdAt ?? now, updatedAt: now, archivedAt: entry.status === "declined" ? now : null,
        access: "members", members: exposed(entry.status) && item.reviewerId ? [item.reviewerId] : [], timesheet: item });
    }
    const wording = (entry: TimeEntry) => suggestBillingNarrative(entry, resolve(entry));
    const price = (entry: TimeEntry) => {
      const policy = resolve(entry);
      return timeApprovalPrice(entry, policy, hash(policy));
    };
    function transition(item: Workflow, action: Parameters<typeof changeTimeApproval>[1]) {
      const policy = resolve(item.entry);
      const result = changeTimeApproval(item.entry, action, {
        actorId: caller.userId, canReview: isReviewer(item), policy, policyDigest: hash(policy),
      });
      if (!("entry" in result)) fail(result.message, result.status);
      return result.entry;
    }
    function prepareDraft(draft: TimeDraft): TimeDraft {
      const result = { ...draft, clientId: draft.clientId || soleMatterClient(matters.find(m => m.id === draft.matterId), clients) };
      validate(result);
      if (draft.createWorkProduct || draft.workProductId || draft.workProductTitle)
        fail("Shared work products are not enabled for this firm.");
      return result;
    }

    const canViewInvoice = (record: StoredRecord) => actor.finance && !record.archivedAt && canReadDirectoryRecord(record, records, actor, model) &&
      Boolean(record.issuedInvoice && hasClient(record.issuedInvoice.clientId) && record.issuedInvoice.entries.every(linked));
    function invoiceBase(): TimesheetState {
      return {
        service: "workflow", scope: caller.orgId, userId: caller.userId, canManage, canReview: canReview(), canInvoice: canInvoice(),
        entries: [...records.values()].flatMap(record => {
          const item = read(record);
          return item && visible(item) ? [{ ...item.entry, ...(directInvoice(item) ? price(item.entry) : {}),
            groupId: undefined, proposalDigest: undefined, history: [] }] : [];
        }),
        matters, clients, people, projects: linkedProjects, products: [], policies, invoices: [],
      };
    }
    const buildInvoice = (input: TimeInvoiceDraft["input"]) =>
      calculateInvoiceDraft({
        timeError: (message, status) => fail(message, status === 409 || status === 404 ? status : 400),
        invoiceLines: (entries, _adjustments, expected) => {
          if (expected.length) fail("This firm has no time adjustments for invoicing.", 409);
          return entries;
        },
        invoiceWordingRules: (_state, entry) => {
          const policy = resolve(entry);
          return { policy, wording: policy, versions: [] };
        },
        newId: randomUUID,
      }, invoiceBase(), input, entry => {
        const item = records.get(entry.id)?.timesheet;
        return !!item && canInvoiceEntry(item);
      }, entry => validateInvoiceEntry(getEntry(entry)), hash);
    function billingRecord(id: string, objectId: string, extra: Partial<StoredRecord>): StoredRecord {
      const previous = records.get(id);
      const now = new Date().toISOString();
      return {
        id, objectId, revision: (previous?.revision ?? 0) + 1, schemaRevision: model.revision,
        access: "members", members: [], values: {}, sourceId: undefined, ownerId: previous?.ownerId ?? caller.userId,
        createdAt: previous?.createdAt ?? now, updatedAt: now, archivedAt: null, ...extra,
      };
    }
    async function issueInvoice(draft: TimeInvoiceDraft, id: string, invoiceCreateDigest: string) {
      const object = model.objects.find(entry => entry.id === "invoices" && !entry.archived);
      if (!object) fail("The firm's invoice table is unavailable.", 409);
      const { input, snapshot, totalMinor, currency } = draft;
      const sequence = stableId([invoiceSequenceObject]);
      const used = new Map<number, string>();
      for (const row of records.values()) {
        if (row.objectId !== "invoices") continue;
        const value = emptyText(row.values.invoiceNumber).trim();
        if (!/^\d+$/.test(value)) continue;
        const number = Number(value);
        if (!Number.isSafeInteger(number) || number < 1 || used.has(number))
          fail("Reconcile duplicate or invalid numeric invoice numbers before issuing.", 409);
        used.set(number, row.id);
      }
      let number = Number(records.get(sequence)?.values.number ?? 0) + 1;
      for (const previous of used.keys()) number = Math.max(number, previous + 1);
      if (!Number.isSafeInteger(number)) fail("The invoice sequence is exhausted.", 409);
      const issuedAt = new Date().toISOString();
      const invoice = TimeInvoiceSchema.parse({
        id, recordOnly: true,
        number, currency, clientId: input.clientId, templateRevision: snapshot.template.revision,
        issuedAt, entries: draft.lines.map(({ entry, amountMinor, actualAmountMinor, baseAmountMinor, originalNarrative }) =>
          ({ ...entry, history: [], amountMinor, actualAmountMinor, baseAmountMinor, originalNarrative })),
        total: totalMinor / currencyScale(currency), totalMinor, billingMode: input.pricing.mode, showHours: draft.showHours,
        snapshot: { ...snapshot, template: { ...snapshot.template, word: undefined } },
      });
      await save(billingRecord(id, "invoices", { access: "org", issuedInvoice: invoice, invoiceCreateDigest, values: {
        ...defaultBackOfficeValues(object), name: "Invoice " + number, invoiceNumber: String(number), status: "Issued",
        issuedOn: snapshot.date, matter: input.matterId, client: input.clientId, netTotal: { amountMinor: totalMinor, currency },
      } }));
      await save(billingRecord(sequence, invoiceSequenceObject, { values: { number } }));
      for (const ref of input.entries) {
        const item = getEntry(ref);
        validateInvoiceEntry(item);
        await write({ ...item, entry: { ...item.entry, ...(directInvoice(item) ? price(item.entry) : {}), status: "invoiced" } },
          "invoice", undefined, invoice.id);
      }
    }

    if (command?.type === "createInvoice") {
      const id = stableId(["create-invoice", caller.userId, command.requestId]);
      const digest = hash(command.invoice);
      const existing = records.get(id);
      if (existing) {
        if (!canViewInvoice(existing) || existing.invoiceCreateDigest !== digest)
          fail("This request ID was already used for other invoice data.", 409);
      } else {
        if (!canInvoice()) fail("Billing access to eligible time entries is required.", 403);
        await issueInvoice(buildInvoice(command.invoice), id, digest);
      }
    } else if (command?.type === "policy") {
      if (!canManage) fail("Only a firm administrator can set the billing and reviewer rules.", 403);
      const policy = command.policy;
      if (!policyVisible(policy) || policy.scope === "firm" && policy.targetId !== "firm")
        fail("Choose an accessible billing policy target.", 404);
      if (policy.soloApproval || policy.agreementId || policy.incrementException ||
          policy.nonHourlyAgreement || policy.allocationUnavailable)
        fail("Choose a shared approval policy without local or signed agreement overrides.");
      if (policy.reviewerId && (!hasMember(policy.reviewerId) || !await currentMember(policy.reviewerId)))
        fail("Choose a current firm member as reviewer.");
      if (Object.keys(policy.workerRates ?? {}).some(id => !hasMember(id))) fail("Choose current firm members for timekeeper rates.");
      const id = stableId(["time-policy", policy.scope, policy.targetId, policy.effectiveFrom]);
      const old = records.get(id);
      if ((old?.timePolicy?.revision ?? 0) !== policy.revision) fail("This billing policy has changed. Reopen it.", 409);
      const next = { ...authorizeTimeIncrement({ policies, matters, projects: linkedProjects }, policy, caller.userId, fail),
        revision: policy.revision + 1 };
      const now = new Date().toISOString();
      await save({ id, objectId: timesheetPolicyObject, revision: next.revision, schemaRevision: model.revision,
        access: "members", members: [], values: {}, sourceId: undefined, ownerId: caller.userId,
        createdAt: old?.createdAt ?? now, updatedAt: now, archivedAt: null, timePolicy: next });
      const index = policies.findIndex(p => p.scope === policy.scope && p.targetId === policy.targetId && p.effectiveFrom === policy.effectiveFrom);
      if (index < 0) policies.push(next);
      else policies[index] = next;

      // When an assignment changes, give pending work back to the timekeeper.
      // The new reviewer sees only the revision that the timekeeper resubmits.
      const firmRules = [...records.values()].flatMap(row => row.timePolicy ? [row.timePolicy] : []);
      for (const record of rows) {
        const item = record.timesheet;
        if (item?.entry.status !== "submitted") continue;
        const entry = item.entry;
        const assigned = assignedTimeReviewer(resolveTimePolicy(firmRules, entry.clientId, entry.matterId, entry.date, entry.projectId), entry.workerId);
        if (assigned === item.reviewerId) continue;
        await write({ ...item, reviewerId: undefined, entry: { ...entry, status: "confirmed", suggestion: undefined } },
          "return", assigned ? "The reviewer assignment changed. Resubmit this entry for review." : "This entry no longer requires review.");
      }
    } else if (command?.type === "create") {
      if (command.workerIds?.some(id => id !== caller.userId)) fail("Only record time for your own account.", 403);
      const id = stableId(["time-create", caller.userId, command.requestId]);
      const digest = hash(command);
      const old = records.get(id);
      if (old) {
        if (old.timesheet?.createDigest !== digest) fail("This save request was already used.", 409);
      } else {
        const draft = prepareDraft(command.entry);
        if (command.source === "suggestion" && !command.proposalDigest) fail("The private proposal reference is required.");
        if (command.proposalDigest && rows.some(row => row.timesheet?.entry.authorId === caller.userId &&
          row.timesheet.entry.proposalDigest === command.proposalDigest)) fail("This suggestion is already recorded.", 409);
        const entry: TimeEntry = { ...draft, id, revision: 1, authorId: caller.userId, workerId: caller.userId,
          status: "confirmed", source: command.source ?? "manual", history: [],
          groupId: command.requestId, proposalDigest: command.proposalDigest };
        await write({ entry: { ...entry, ...price(entry) }, createDigest: digest }, "create");
      }
    } else if (command && "id" in command) {
      const item = getEntry(command);
      const previous = item.entry;
      let next: TimeEntry = { ...previous };
      let reason: string | undefined;
      if (command.type === "review") {
        next = transition(item, command);
        reason = command.reason;
      } else if (command.type === "declineSuggestion") {
        requireReviewer(item);
        if (previous.status !== "submitted" || !previous.suggestion)
          fail("The wording suggestion is no longer pending.", 409);
        next.suggestion = undefined;
      } else if (command.type === "assignBillingClient") {
        if (!previous.billable || previous.clientId || !["confirmed", "submitted"].includes(previous.status))
          fail("This entry is not awaiting a billing client.", 409);
        if (previous.status === "submitted") requireReviewer(item);
        else if (previous.workerId !== caller.userId) fail("Only the timekeeper can edit this entry.", 403);
        next.clientId = command.clientId;
      } else {
        if (previous.workerId !== caller.userId) fail("Only the timekeeper can edit this entry.", 403);
        if (previous.status !== "confirmed" && !(command.type === "update" && previous.status === "submitted"))
          fail("This entry is no longer editable.", 409);
        next = command.type === "withdraw" ? { ...next, status: "declined" } :
          { ...next, ...prepareDraft(command.entry), status: "confirmed",
            minimumBillableMinutes: Math.max(previous.minimumBillableMinutes ?? 0, command.entry.minimumBillableMinutes ?? 0) || undefined };
      }
      if (next.status !== "declined") validate(next);
      Object.assign(next, price(next));
      if (hash(snapshot(next)) !== hash(snapshot(previous)) || next.suggestion !== previous.suggestion || previous.legacy)
        await write({ ...item, entry: next, reviewerId: exposed(next.status) ? reviewer(next) : undefined },
          approvesWithEdit ? "approve" : command.type, reason);
    } else if (command?.type === "applyWording") {
      const selected = command.entries.map(getEntry);
      if (new Set(selected.map(item => item.entry.id)).size !== selected.length) fail("Select each entry once.");
      for (const [index, item] of selected.entries()) {
        requireReviewer(item);
        const { before, after } = command.entries[index];
        if (item.entry.status !== "submitted" || item.entry.narrative !== before || wording(item.entry) !== after)
          fail("The billing wording or its rules changed.", 409);
        await write({ ...item, entry: { ...item.entry, narrative: after, suggestion: undefined } }, "review");
      }
    } else if (command) {
      const selected = command.entries.map(getEntry);
      if (new Set(selected.map(item => item.entry.id)).size !== selected.length) fail("Select each entry once.");
      for (const item of selected) {
        const previous = item.entry;
        const next = transition(item, command);
        let assigned = item.reviewerId;
        if (command.type === "submit") {
          if (command.entries.some(entry => entry.shareOriginal))
            fail("Only the confirmed time entry can be submitted.", 403);
          validate(previous);
          assigned = reviewer(previous);
          if (!assigned) continue;
          if (!hasMember(assigned) || !await currentMember(assigned))
            fail("The assigned reviewer is no longer a firm member. Update the reviewer in Billing settings.", 409);
          const reviewerActor = { ...actor, userId: assigned };
          if ([previous.matterId, previous.clientId].filter(Boolean).some(id => {
            const related = records.get(id);
            return !related || !canReadDirectoryRecord(related, records, reviewerActor, model);
          })) fail("The assigned reviewer needs access to this matter and billing client.", 409);
          if (previous.projectId) {
            const [project] = await tx.select({ id: projects.id }).from(projects).where(and(
              eq(projects.id, previous.projectId), projectVisible({ orgId: caller.orgId, userId: assigned }),
            ));
            const link = directory.find(row => row.objectId === "projectLinks" && row.values.projectId === previous.projectId &&
              row.values.matter === previous.matterId && canReadDirectoryRecord(row, records, reviewerActor, model));
            if (!project || !link) fail("The assigned reviewer needs access to the linked project.", 409);
          }
        } else if (command.type === "return") {
          assigned = undefined;
        }
        await write({ ...item, entry: next, reviewerId: assigned }, command.type, command.reason);
      }
    }
    if (command && root?.cursor !== cursor)
      await tx.update(backOfficeModels).set({ cursor }).where(eq(backOfficeModels.orgId, caller.orgId));
    if (command) await access.finish(model, cursor);

    const entries = [...records.values()].flatMap(record => {
      const item = read(record);
      if (!item || !visible(item)) return [];
      const entry = { ...item.entry, ...(directInvoice(item) ? price(item.entry) : {}) };
      if (entry.workerId !== caller.userId) {
        delete entry.proposalDigest;
        delete entry.groupId;
      }
      const change = item.change;
      // The grid opens signed Back Office history on demand. Only the current
      // transition is needed inline (for example, the reason it was returned).
      entry.history = change ? [{
        ...change, at: record.updatedAt, revision: entry.revision,
        before: null, after: snapshot(entry),
      }] : [];
      return [entry];
    });
    return {
      ...invoiceBase(), entries,
      invoices: [...records.values()].flatMap(record => canViewInvoice(record) && record.issuedInvoice ? [record.issuedInvoice] : []),
      supportsBillingClientAssignment: true, supportsBillingComparisons: false, supportsTimeAllocations: false,
      supportsInvoiceCreation: true,
      supportsInvoiceWordingReview: false, supportsHourlyInvoiceCurrency: true,
    };
  }

  return command
    ? withBackOfficeRevisions(caller, `timesheet.${agent ? "agent." : ""}${approvesWithEdit ? "approve" : command.type}`, execute)
    : db.transaction(execute, { isolationLevel: "repeatable read", accessMode: "read only" });
}
