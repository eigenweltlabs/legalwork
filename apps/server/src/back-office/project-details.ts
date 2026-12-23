// A project's details from before project records (docs/back-office.md, "Earlier project details"):
// the fields of the retired project templates and the user's own. They move once, on the
// project owner's computer: what a matter has a field for goes to the project's matter (one is
// made for a legal matter's details), opposing parties and courts become its parties, the
// template sets the project type, and the rest goes to one table per template, linked from the
// project. What cannot go anywhere (a reference into another directory) stays in project.json.
// At a firm they leave project.json only once the firm has all of it.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { ProjectDetails, ProjectField } from "@legalwork/types/workspace";
import { projectFieldLabel } from "../project-schema.js";
import { finishProjectDetailsMove } from "../project-store.js";
import type { ServerConfig } from "../types.js";
import { uuidV5 } from "./matter-projects.js";
import { projectLinkField } from "./project-record-fields.js";
import { readableRecordsOf } from "./record-query.js";
import { BackOfficeRecordSchema, PROJECT_DETAILS_PREFIX, PROJECT_MATTER_SOURCE, backOfficeRelationIds, backOfficeRoleAllows, builtInBackOfficeObject, canonicalBackOfficeAudit,
  projectDetailsAccessRule, type BackOfficeActor, type BackOfficeField, type BackOfficeModel, type BackOfficeObject, type BackOfficeRecord, type BackOfficeValue } from "./schema.js";
import type { BackOfficeStore } from "./store.js";

type Language = "en" | "de";
type Directory = { scope: string; actor: BackOfficeActor; store: BackOfficeStore; directoryId: string };
/** A retired template: its id, the project type it means, its fields' ids, and the name a firm gave it (a template of its own, or a renamed one). */
export type EarlierTemplate = { id: string; type?: string; fields: readonly string[]; name?: string };

/** The built-in templates as they were, the Legal Matter one also as it was before 12 November 2026. */
const TEMPLATES: readonly EarlierTemplate[] = [
  { id: "legal_matter", type: "Legal Matter", fields: ["matter", "client"] },
  { id: "legal_matter", type: "Legal Matter", fields: ["matter", "client", "matter_number", "opposing_party", "subject", "practice_area", "responsible", "status", "opened_on", "court", "external_reference"] },
  { id: "contracts", type: "Contract & Deal", fields: ["counterparty", "contract_type", "reference", "project_owner", "status", "effective_date", "renewal_date", "contract_value", "currency"] },
  { id: "research", type: "Research & Analysis", fields: ["research_question", "project_owner", "practice_area", "jurisdiction", "deliverable", "status", "target_date"] },
  { id: "internal", type: "Internal Project", fields: ["objective", "project_owner", "department", "status", "priority", "target_date"] },
  { id: "administration", fields: ["process", "reference", "project_owner", "department", "vendor", "status", "renewal_date", "budget"] },
];
const TABLE_NAMES: Readonly<Record<string, Record<Language, string>>> = {
  legal_matter: { en: "Legal matter details", de: "Aktendetails" },
  contracts: { en: "Contract details", de: "Vertragsdetails" },
  research: { en: "Research details", de: "Recherchedetails" },
  internal: { en: "Internal project details", de: "Details interner Projekte" },
  administration: { en: "Operations details", de: "Betriebsdetails" },
  other: { en: "Other project details", de: "Weitere Projektdetails" },
};
/** The Legal Matter template's own details: with one of them set and no matter, the project gets one. */
const MATTER_DETAILS = new Set(["matter_number", "opposing_party", "subject", "responsible", "opened_on", "court", "external_reference"]);
/** The matter's field for a detail, by the detail's id. */
const MATTER_FIELDS: Readonly<Record<string, string>> = {
  matter_number: "fileNumber", subject: "subject", practice_area: "practiceArea", responsible: "leadLawyer", project_owner: "leadLawyer",
  status: "status", opened_on: "openedOn", external_reference: "externalReference", department: "department",
};
/** Details whose organisations become the matter's parties, with their role. */
const PARTY_ROLES: Readonly<Record<string, string>> = { opposing_party: "Counterparty", counterparty: "Counterparty", court: "Court" };
/** The templates' status choices (English and German) as a matter's. */
const MATTER_STATUS: Readonly<Record<string, string>> = {
  "open": "Intake", "offen": "Intake", "in progress": "Active", "in bearbeitung": "Active",
  "waiting": "On hold", "wartend": "On hold", "closed": "Closed", "abgeschlossen": "Closed",
};
/** A matter's practice areas by their German names (the app shows them so: labels.ts); the English ones are the choices themselves. */
const PRACTICE_AREAS: Readonly<Record<string, string>> = {
  "gesellschaftsrecht / m&a": "Corporate / M&A", "arbeitsrecht": "Employment", "handelsrecht": "Commercial", "streitigkeiten": "Disputes",
  "datenschutz": "Privacy", "immobilienrecht": "Real estate", "sonstiges": "Other",
};
/** The ids of what the move makes, derived from the project's id, so a second pass (or computer) makes the same records. */
const NAMESPACE = "3b0c2a8e-5d1f-4c6e-9a7b-8e2f1d4c6a90";
const IDENTIFIER = /^[a-zA-Z][a-zA-Z0-9_-]{0,99}$/;
const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const FIELD_LIMIT = 100, OPTION_LIMIT = 100, OPTION_LENGTH = 120, LABEL_LENGTH = 120;

const empty = (value: ProjectField["value"]) => value === null || value === "";
const label = (text: string) => text.replace(/\s+/gu, " ").trim().slice(0, LABEL_LENGTH).trim();

const catalogSchema = z.object({
  templates: z.array(z.object({ id: z.string(), name: z.string(), nameSource: z.string().optional(), fields: z.array(z.object({ id: z.string() })) })),
});
/** The templates this computer's earlier versions kept (project-templates.json beside the config): a firm's own, and renamed or changed built-in ones. */
export async function readEarlierTemplates(config: Pick<ServerConfig, "configPath">): Promise<EarlierTemplate[]> {
  const path = join(config.configPath ? dirname(config.configPath) : join(homedir(), ".config", "legalwork"), "project-templates.json");
  try {
    return catalogSchema.parse(JSON.parse(await readFile(path, "utf8"))).templates.map(template => ({
      id: template.id, fields: template.fields.map(field => field.id),
      ...(template.nameSource !== "suggested" && template.name.trim() ? { name: template.name.trim() } : {}),
    }));
  } catch {
    return [];
  }
}

/**
 * The template a project was made from (null: none of a template's fields): the one with most of the
 * project's fields, of those the one the project lacks the fewest fields of. A built-in template the
 * user changed counts as it was and as it is, and keeps its project type.
 */
export function earlierTemplate(fields: ProjectField[], saved: readonly EarlierTemplate[] = []): EarlierTemplate | null {
  const templates = [...TEMPLATES, ...saved.filter(item => item.fields.length).map(item => {
    const builtIn = TEMPLATES.find(template => template.id === item.id);
    return builtIn?.type ? { ...item, type: builtIn.type } : item;
  })];
  const ids = new Set(fields.map(field => field.id));
  let best: EarlierTemplate | null = null, hits = 0, share = 0;
  for (const template of templates) {
    const found = template.fields.filter(id => ids.has(id)).length, part = found / template.fields.length;
    if (found > hits || (found && found === hits && part > share)) [best, hits, share] = [template, found, part];
  }
  // A renamed built-in template is named as the user named it, whichever of its versions matched.
  const named = best && saved.find(item => item.id === best?.id && item.name);
  return best && named?.name ? { ...best, name: named.name } : best;
}

/** German when a detail LegalWork knows carries its German name. */
export function detailsLanguage(fields: ProjectField[]): Language {
  return fields.some(field => field.label === projectFieldLabel(field, "de") && field.label !== projectFieldLabel(field, "en")) ? "de" : "en";
}

/** The table a template's details go to. */
export function detailsTable(template: EarlierTemplate | null, language: Language): { id: string; label: string } {
  if (!template) return { id: `${PROJECT_DETAILS_PREFIX}other`, label: TABLE_NAMES.other[language] };
  const builtIn = TEMPLATES.some(item => item.id === template.id);
  const id = builtIn ? `${PROJECT_DETAILS_PREFIX}${template.id}` : `${PROJECT_DETAILS_PREFIX}template_${template.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`.slice(0, 100);
  const name = template.name ? label(language === "de" ? `${template.name} – Details` : `${template.name} details`) : undefined;
  return { id, label: name || (builtIn ? TABLE_NAMES[template.id][language] : TABLE_NAMES.other[language]) };
}

/** The record ids a detail's references name in this directory, as far as they are records of its type this user may read. */
function readable(directory: Directory, field: ProjectField): string[] {
  if (field.type !== "backoffice" || !field.value || field.value.directoryId !== directory.directoryId) return [];
  return field.value.recordIds.filter(id => {
    const record = directory.store.raw(directory.scope, id);
    return record && record.objectId === field.objectId && !record.archivedAt && directory.store.canRead(directory.scope, record, directory.actor);
  });
}

/** A detail's value for a matter field, or undefined when the field cannot take it. */
function matterValue(directory: Directory, field: ProjectField, target: BackOfficeField): BackOfficeValue | undefined {
  const value = field.value;
  if (target.type === "relation") {
    const ids = field.type === "backoffice" && field.objectId === target.target ? readable(directory, field) : [];
    return !ids.length ? undefined : target.multiple ? ids : ids[0];
  }
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  if (target.type === "text") return String(value);
  if (target.type === "date") return field.type === "date" ? value : undefined;
  if (target.type !== "select" || typeof value !== "string") return undefined;
  const choice = value.trim().toLowerCase();
  const named = target.id === "status" ? MATTER_STATUS[choice] : target.id === "practiceArea" ? PRACTICE_AREAS[choice] : undefined;
  const option = named && target.options.includes(named) ? named : target.options.find(item => item.toLowerCase() === choice);
  if (option) return option;
  // A practice area the matter lacks becomes one of its choices (moveEarlierDetails adds it).
  const area = label(value);
  return target.id === "practiceArea" && area && target.options.length < OPTION_LIMIT && area.length <= OPTION_LENGTH ? area : undefined;
}

/** A detail as a field of its table, and its value there (undefined: it cannot go there). */
function tableField(directory: Directory, model: BackOfficeModel, field: ProjectField, language: Language): { field: BackOfficeField; value: BackOfficeValue } | undefined {
  const id = IDENTIFIER.test(field.id) && !UUID.test(field.id) && !["name", "matter"].includes(field.id) ? field.id : `custom_${field.id.replaceAll("-", "")}`.slice(0, 100);
  const base = { id, label: label(projectFieldLabel(field, language)) || id, protected: false, required: false, multiple: false, options: [], visibility: "normal" as const };
  if (field.type === "backoffice") {
    const ids = readable(directory, field);
    if (!ids.length || !model.objects.some(object => object.id === field.objectId && !object.archived)) return undefined;
    return { field: { ...base, type: "relation", target: field.objectId, multiple: field.multiple }, value: field.multiple ? ids : ids[0] };
  }
  if (field.value === null || typeof field.value === "object") return undefined;
  if (field.type === "select") {
    const options = [...new Set([...(field.options ?? []), String(field.value)])];
    if (options.length <= OPTION_LIMIT && options.every(option => option.length <= OPTION_LENGTH)) return { field: { ...base, type: "select", options }, value: String(field.value) };
    return { field: { ...base, type: "text" }, value: String(field.value) };
  }
  if (field.type === "number") return typeof field.value === "number" ? { field: { ...base, type: "number" }, value: field.value } : undefined;
  return { field: { ...base, type: field.type }, value: String(field.value) };
}

/** Whether a table's field holds a detail's: same kind, and a choice field its choices once the missing ones are added. */
function holds(existing: BackOfficeField, wanted: BackOfficeField) {
  return existing.type === wanted.type && existing.target === wanted.target && existing.multiple === wanted.multiple && existing.visibility === "normal" &&
    (existing.type !== "select" || [...new Set([...existing.options, ...wanted.options])].length <= OPTION_LIMIT);
}

type Plan = { table: { id: string; label: string }; fields: BackOfficeField[] };

/**
 * The model with the table, its fields and the projects type's link to it (null when it has them all), and
 * the table's field for each of the plan's; undefined when it cannot take them (a type at its 100 fields).
 * Fields of the table keep their place and choices; a detail whose field id is taken by another kind of field gets `_2`, `_3`, ….
 */
function placeTable(model: BackOfficeModel, plan: Plan, language: Language): { model: BackOfficeModel | null; ids: string[] } | undefined {
  const projects = builtInBackOfficeObject(model, "projects");
  if (!projects) return undefined;
  const existing = model.objects.find(object => object.id === plan.table.id);
  if (existing && existing.archived) return undefined;
  const table: BackOfficeObject = existing ? { ...existing, fields: existing.fields.map(field => ({ ...field, options: [...field.options] })) } : {
    id: plan.table.id, label: plan.table.label, plural: plan.table.label, description: "", icon: "database", protected: false, archived: false,
    fields: [{ id: "name", label: language === "de" ? "Projekt" : "Project", type: "text", protected: false, required: true, multiple: false, options: [], visibility: "normal" }],
    accessRule: projectDetailsAccessRule(plan.table.id),
  };
  const ids: string[] = [];
  for (const wanted of plan.fields) {
    let id = wanted.id, target = table.fields.find(field => field.id === id);
    for (let suffix = 2; target && (id === "name" || !holds(target, wanted)); suffix++) {
      id = `${wanted.id.slice(0, 95)}_${suffix}`;
      target = table.fields.find(field => field.id === id);
    }
    if (!target) {
      if (table.fields.length >= FIELD_LIMIT) return undefined;
      target = { ...wanted, id };
      table.fields.push(target);
    } else if (target.type === "select") target.options = [...new Set([...target.options, ...wanted.options])];
    ids.push(id);
  }
  const link = projects.fields.find(field => field.id === plan.table.id);
  if (link && (link.type !== "relation" || link.target !== plan.table.id || link.multiple)) return undefined;
  if (!link && projects.fields.length >= FIELD_LIMIT) return undefined;
  const objects = model.objects.map(object => object.id === table.id ? table
    : object.id === projects.id && !link ? { ...projects, fields: [...projects.fields, {
      id: plan.table.id, label: plan.table.label, type: "relation" as const, target: plan.table.id, protected: false, required: false, multiple: false, options: [], visibility: "normal" as const,
    }] } : object);
  const next = { ...model, objects: existing ? objects : [...objects, table] };
  return { model: canonicalBackOfficeAudit(next.objects) === canonicalBackOfficeAudit(model.objects) ? null : next, ids };
}

/**
 * Moves a project's earlier details once (see the top of this file), on the computer that keeps
 * its record (its owner's, or any for this computer's own directory), as the user. `record` is the
 * project's record, which may already link one matter. Without the right to make what it needs, or
 * when something refuses (the firm's model changed meanwhile), nothing is marked and the next pass
 * tries again; what one pass made, the next finds under the same ids.
 *
 * At a firm it takes several passes, one after each sync: the model change, then the records, and
 * once the firm has them all the details leave project.json. Until then nothing leaves it, so
 * whatever does not arrive is still there for the next pass.
 */
export async function moveEarlierDetails(config: ServerConfig, directory: Directory, root: string, projectName: string, details: ProjectDetails,
  record: BackOfficeRecord, changed: () => void): Promise<ProjectDetails> {
  const { store, scope, actor } = directory;
  if (details.detailsMoved || actor.agentId || !details.projectId || !backOfficeRoleAllows(store.role(scope, record, actor), "edit")) return details;
  const projectId = details.projectId;
  const links = details.fields.filter(field => projectLinkField(field, details.fields));
  const others = details.fields.filter(field => !links.includes(field));
  const template = earlierTemplate(details.fields, await readEarlierTemplates(config));
  const language = detailsLanguage(details.fields);
  const model = store.model(scope);
  const set = others.filter(field => !empty(field.value));

  // The matter: the one the project links, one with the same file number, or a new one for a legal matter's details.
  const matterType = builtInBackOfficeObject(model, "matters");
  const linked = backOfficeRelationIds(record.values.matters).filter(id => {
    const matter = store.raw(scope, id);
    return matter && matter.objectId === "matters" && !matter.archivedAt && store.canRead(scope, matter, actor);
  });
  const madeId = uuidV5(`matter:${projectId}`, NAMESPACE);
  let matter: BackOfficeRecord | null = linked.length === 1 ? store.raw(scope, linked[0]) : null;
  let create = false;
  if (!linked.length && matterType && actor.edit && set.some(field => MATTER_DETAILS.has(field.id))) {
    const made = store.raw(scope, madeId);
    const number = set.find(field => field.id === "matter_number")?.value;
    const same = typeof number === "string" && number.trim() ? [...readableRecordsOf(store, scope, actor, "matters", { text: { fieldId: "fileNumber", values: [number.trim()] } })] : [];
    if (made && made.objectId === "matters" && !made.archivedAt) matter = made;
    else if (same.length === 1) matter = same[0];
    else if (!same.length && !made) create = true;
  }
  const mayEditMatter = actor.edit && (create || Boolean(matter && backOfficeRoleAllows(store.role(scope, matter, actor), "edit")));

  // Each detail with a value: into the matter (an empty field of it), its parties, or the table.
  const matterValues: Record<string, BackOfficeValue> = {};
  const parties: { id: string; role: string; company: string }[] = [];
  const partyType = model.objects.find(object => object.id === "parties" && !object.archived);
  const rest: ProjectField[] = [];
  for (const field of set) {
    const target = (create || matter) && mayEditMatter && MATTER_FIELDS[field.id] ? matterType?.fields.find(item => item.id === MATTER_FIELDS[field.id]) : undefined;
    const value = target && target.visibility === "normal" ? matterValue(directory, field, target) : undefined;
    if (target && value !== undefined) {
      const current = Object.hasOwn(matterValues, target.id) ? matterValues[target.id] : create ? null : matter?.values[target.id] ?? null;
      const vacant = current === null || current === "";
      if (vacant) matterValues[target.id] = value;
      // A field for one person takes the first of several; the detail then also goes to the table, as it was.
      const whole = !(target.type === "relation" && !target.multiple && readable(directory, field).length > 1);
      if (whole && (vacant || canonicalBackOfficeAudit(current) === canonicalBackOfficeAudit(value))) continue;
    }
    const role = PARTY_ROLES[field.id];
    const companies = role && (create || matter) && actor.edit && field.type === "backoffice" && field.objectId === "companies" ? readable(directory, field) : [];
    if (role && companies.length && partyType?.fields.some(item => item.id === "role" && item.options.includes(role))) {
      for (const company of companies) parties.push({ id: uuidV5(`party:${projectId}:${role}:${company}`, NAMESPACE), role, company });
      continue;
    }
    rest.push(field);
  }

  // The rest goes to the template's table; what cannot stays in project.json.
  const table = detailsTable(template, language);
  const placed = rest.flatMap(field => {
    const entry = tableField(directory, model, field, language);
    return entry ? [{ detail: field, ...entry }] : [];
  });
  const kept = rest.filter(field => !placed.some(entry => entry.detail === field));
  // The model: the matter's new practice area, the table.
  const area = matterValues.practiceArea;
  let next = typeof area !== "string" || matterType?.fields.some(field => field.id === "practiceArea" && field.options.includes(area)) ? model
    : { ...model, objects: model.objects.map(object => object.id !== "matters" ? object
      : { ...object, fields: object.fields.map(field => field.id === "practiceArea" ? { ...field, options: [...field.options, area] } : field) }) };
  const tableId = uuidV5(`details:${projectId}`, NAMESPACE), row = store.raw(scope, tableId);
  const tableValues: Record<string, BackOfficeValue> = {};
  if (placed.length) {
    if (!actor.edit) return details;
    const change = placeTable(next, { table, fields: placed.map(entry => entry.field) }, language);
    if (!change) {
      kept.push(...placed.map(entry => entry.detail));
    } else {
      if (change.model) next = change.model;
      for (const [index, { detail, value }] of placed.entries()) {
        const id = change.ids[index], current = tableValues[id] ?? row?.values[id] ?? null;
        if (current === null || current === "") tableValues[id] = value;
        // The row says something else by now: the detail stays in project.json too.
        else if (canonicalBackOfficeAudit(current) !== canonicalBackOfficeAudit(value)) kept.push(detail);
      }
    }
  }
  // At a firm: its model first. The records follow once it has it, so none is held up or cut down for a field it lacks.
  const firm = scope !== "local", waiting = firm ? store.pending(scope, 0, actor) : [];
  const models = waiting.filter(entry => entry.change.kind === "model");
  if (next !== model) {
    // A refused model change of the user's own is theirs to settle first.
    if (models.some(entry => entry.error)) return details;
    store.saveModel(scope, actor, next, model.revision, { detailsTables: true });
    if (firm) {
      changed();
      return details;
    }
  } else if (models.length) return details;

  // The records: the matter, its parties, the table's record, then the project's.
  const after = store.model(scope);
  let wrote = create || Object.keys(matterValues).length > 0;
  if (create && matterType) {
    const clients = links.flatMap(field => field.type === "backoffice" && field.objectId === "clients" ? readable(directory, field) : []);
    matter = store.saveRecord(scope, actor, { id: madeId, objectId: "matters", create: true, revision: 0, sourceId: `${PROJECT_MATTER_SOURCE}${projectId}`,
      values: { name: projectName, ...(clients.length && matterType.fields.some(field => field.id === "clients") ? { clients } : {}), ...matterValues } });
  } else if (matter && Object.keys(matterValues).length) {
    matter = store.saveRecord(scope, actor, { id: matter.id, objectId: "matters", revision: matter.revision, values: matterValues });
  }
  const matterId = matter?.id;
  for (const party of parties) {
    if (!matterId || store.raw(scope, party.id)) continue;
    const known = [...readableRecordsOf(store, scope, actor, "parties", { links: { fieldId: "matter", targets: [matterId] } })]
      .some(item => item.values.role === party.role && item.values.company === party.company);
    if (known) continue;
    const name = store.raw(scope, party.company)?.values.name;
    store.saveRecord(scope, actor, { id: party.id, objectId: "parties", create: true, revision: 0,
      values: { name: typeof name === "string" && name.trim() ? name : party.role, matter: matterId, role: party.role, company: party.company } });
    wrote = true;
  }
  if (Object.keys(tableValues).length && after.objects.some(object => object.id === table.id)) {
    store.saveRecord(scope, actor, row ? { id: tableId, objectId: table.id, revision: row.revision, values: tableValues }
      : { id: tableId, objectId: table.id, create: true, revision: 0, values: { name: projectName, ...tableValues } });
    wrote = true;
  }
  const project = store.raw(scope, record.id) ?? record;
  const projects = builtInBackOfficeObject(after, "projects");
  const type = projects?.fields.find(field => field.id === "projectType");
  const writes: Record<string, BackOfficeValue> = {};
  if (template?.type && type?.options.includes(template.type) && (project.values.projectType ?? null) === null) writes.projectType = template.type;
  if (matter && !linked.includes(matter.id)) writes.matters = [...backOfficeRelationIds(project.values.matters), matter.id];
  if (store.raw(scope, tableId) && projects?.fields.some(field => field.id === table.id) && project.values[table.id] !== tableId) writes[table.id] = tableId;
  if (Object.keys(writes).length) {
    store.saveRecord(scope, actor, { id: project.id, objectId: "projects", revision: project.revision, values: writes });
    wrote = true;
  }
  if (wrote || set.length) {
    const made = new Set([project.id, tableId, matter?.id, ...parties.map(party => party.id)]);
    const queued = waiting.some(entry => entry.change.kind === "record" && made.has(BackOfficeRecordSchema.parse(entry.change.data).id));
    if (wrote || !queued) changed();
    if (firm && (wrote || queued)) return details;
  }
  // project.json keeps its Matters and Clients (the record's) and what could not move. Marked even with nothing
  // else to move, so a field added later stays the project's.
  const matterLink = links.find(field => field.type === "backoffice" && field.objectId === "matters");
  const add = (field: ProjectField): ProjectField => {
    if (field !== matterLink || field.type !== "backoffice" || !matter || (field.value && field.value.directoryId !== directory.directoryId)) return field;
    const ids = field.value?.recordIds ?? [];
    return ids.includes(matter.id) ? field : { ...field, value: { directoryId: directory.directoryId, recordIds: [...ids, matter.id] } };
  };
  const fields = [...links.map(add), ...kept];
  return finishProjectDetailsMove(root, details.revision, fields);
}
