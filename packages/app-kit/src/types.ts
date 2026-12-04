// The app-facing types, as KIT_TYPES in catalog.ts shows them to an app's author.
import type { KitIconName } from "./catalog";

export type Money = { amountMinor: number; currency: string };
export type Link = { label: string; url: string };
export type FileRef = { id: string; name: string; size: number; contentType: string };
export type Value = string | number | boolean | string[] | Money | Link[] | FileRef[] | null;

export type AppRecord = {
  id: string;
  objectId: string;
  values: Record<string, Value>;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
  ownerId: string;
};

export type FieldType =
  | "text" | "email" | "number" | "currency" | "date" | "datetime" | "boolean"
  | "select" | "multiselect" | "textList" | "linkList" | "relation" | "file";
export type FieldDef = {
  id: string;
  label: string;
  type: FieldType;
  required: boolean;
  options: string[];
  target?: string;
  multiple: boolean;
};
export type ObjectDef = { id: string; label: string; plural: string; description: string; fields: FieldDef[] };

export type Option = string | { value: string; label: string; description?: string };

export type WhereRange = { gt?: number | string; gte?: number | string; lt?: number | string; lte?: number | string };
export type WhereCondition = Value | { not: Value } | { in: Value[] } | { contains: string } | WhereRange | { empty: boolean };
export type Where = Record<string, WhereCondition>;

export type ListOptions = {
  where?: Where | ((record: AppRecord) => boolean);
  search?: string;
  sort?: string | ((a: AppRecord, b: AppRecord) => number);
  limit?: number;
  archived?: boolean;
};

export type AppContext = {
  app: { id: string; name: string; version: string };
  surface: "page" | "project";
  project: { id: string; name: string } | null;
  theme: "light" | "dark";
  locale: string;
  mode: "live" | "check";
};

export type Tone = "neutral" | "info" | "success" | "warning" | "danger";
export type IconName = KitIconName;

export type AppErrorCode = "scope" | "forbidden" | "not_found" | "conflict" | "invalid" | "dry_run" | "unavailable" | "bad_request" | "unknown";
