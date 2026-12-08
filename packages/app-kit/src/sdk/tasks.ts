import { request } from "../bridge";
import type { Task, TaskListOptions, TaskValues } from "../types";
import { getContext } from "./context";
import { store, taskFilter } from "./store";
import { uuid } from "./uuid";

/** The values as they travel: a key given as undefined is a key not given. */
export function given<T extends object>(values: T): T {
  const kept = { ...values };
  for (const key in kept) if (kept[key] === undefined) delete kept[key];
  return kept;
}

/** The member's tasks: the ones of the Tasks page, of every project and the inbox. */
export const tasks = {
  list(options: TaskListOptions = {}): Promise<Task[]> {
    return store.tasks(taskFilter(options)).load();
  },
  async get(id: string): Promise<Task | null> {
    return (await request("tasks.get", { id })).task;
  },
  /**
   * A new task. In a project's tab it belongs to that project unless
   * `projectId` says otherwise (null: the member's inbox). The app chooses its
   * ID, so asking twice after a lost answer creates it once.
   */
  async create(values: TaskValues & { title: string }): Promise<Task> {
    const projectId = values.projectId === undefined ? getContext().project?.id : values.projectId;
    const { task } = await request("tasks.save", { id: uuid(), create: true, values: given({ ...values, projectId }) });
    return store.absorbTask(task);
  },
  /** Only the fields passed change; `dueDate: null` clears the due date. */
  async update(id: string, patch: TaskValues): Promise<Task> {
    const { task } = await request("tasks.save", { id, values: given(patch) });
    return store.absorbTask(task);
  },
};
