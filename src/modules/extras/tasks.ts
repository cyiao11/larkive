// The user's tasks and task lists, all refreshed every run: tasks/my_tasks.jsonl,
// tasks/tasklists.jsonl, and tasks/tasklists/<guid>.jsonl per list. Backup
// and verify share readTasksUnits.
import { failedKeys, unitKey } from "../../archive/failureLog.ts";
import { ArchiveCorruptError, readJsonl } from "../../archive/fs.ts";
import { myTasksPath, tasklistsPath, tasklistTasksPath, tasksFailuresPath } from "../../archive/layout.ts";
import type { Counters, RunContext } from "../../backup/module.ts";
import { forEachItem, listAll, unitError } from "../../backup/units.ts";
import type { Request } from "../../feishu/endpoints.ts";
import { ShapeError } from "../../feishu/parse.ts";
import { isObject } from "../../json.ts";
import type { RawItem, UnitState } from "../../types.ts";
import { contained, exists, recordFailures, refresh, stateOf, withPageToken, type FailureLine } from "./common.ts";

const listMyTasks = (pageToken: string | undefined): Request => ({
  path: "/open-apis/task/v2/tasks",
  params: withPageToken({ page_size: "50", type: "my_tasks" }, pageToken),
});

const listTasklists = (pageToken: string | undefined): Request => ({
  path: "/open-apis/task/v2/tasklists",
  params: withPageToken({ page_size: "50" }, pageToken),
});

const listTasklistTasks = (guid: string, pageToken: string | undefined): Request => ({
  path: `/open-apis/task/v2/tasklists/${guid}/tasks`,
  params: withPageToken({ page_size: "50" }, pageToken),
});

// Task list guids are UUIDs; anything else is not used as a file name.
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,256}$/;

const parseTasklist = (raw: unknown): RawItem => {
  if (!isObject(raw) || typeof raw.guid !== "string" || raw.guid === "") throw new ShapeError("task list has no guid");
  return raw;
};

export interface TasksUnits {
  readonly myTasks: UnitState;
  readonly tasklists: UnitState;
  // Per task list in tasklists.jsonl; path is undefined for an unusable guid.
  readonly lists: ReadonlyArray<{ readonly guid: string; readonly path: string | undefined; readonly state: UnitState }>;
}

export async function readTasksUnits(root: string): Promise<TasksUnits> {
  const failed = await failedKeys(tasksFailuresPath(root), unitKey);
  const guids = (await readJsonl(tasklistsPath(root))).map((record) => {
    if (!isObject(record) || typeof record.guid !== "string") throw new ArchiveCorruptError(tasklistsPath(root), "a task list has no guid");
    return record.guid;
  });
  const lists: Array<TasksUnits["lists"][number]> = [];
  for (const guid of new Set(guids)) {
    const path = SAFE_SEGMENT.test(guid) ? tasklistTasksPath(root, guid) : undefined;
    lists.push({ guid, path, state: stateOf(path !== undefined && (await exists(path)), failed.has(`tasklist:${guid}`)) });
  }
  return {
    myTasks: stateOf(await exists(myTasksPath(root)), failed.has("my_tasks:my_tasks")),
    tasklists: stateOf(await exists(tasklistsPath(root)), failed.has("tasklists:tasklists")),
    lists,
  };
}

export async function runTasks(ctx: RunContext, counters: Counters): Promise<void> {
  const root = ctx.root;
  const failuresFile = tasksFailuresPath(root);
  await contained(
    ctx,
    (cause) => unitError("extras", "tasks", "tasks", cause),
    async () => {
      const failed = await failedKeys(failuresFile, unitKey);
      const failures: FailureLine[] = [];
      const common = { counter: "tasks", format: "jsonl", keyField: "guid" } as const;
      await refresh(ctx, "extras", counters, failed, failures, {
        ...common,
        unit: "my_tasks",
        id: "my_tasks",
        path: myTasksPath(root),
        list: () => listAll(ctx, listMyTasks),
      });
      const liveTasklists = await refresh(ctx, "extras", counters, failed, failures, {
        ...common,
        unit: "tasklists",
        id: "tasklists",
        path: tasklistsPath(root),
        list: () => listAll(ctx, listTasklists, { parseItem: parseTasklist }),
      });
      await recordFailures(ctx, "extras", failuresFile, failures.splice(0));

      const liveGuids = liveTasklists === undefined ? undefined : new Set(liveTasklists.map((item) => String(item.guid)));
      const { lists } = await readTasksUnits(root);
      await forEachItem(ctx, lists, async ({ guid, path, state }) => {
        if (liveGuids !== undefined && !liveGuids.has(guid) && state !== "missing") return;
        if (path === undefined) return ctx.error(unitError("extras", "tasklist", guid, new ShapeError(`${JSON.stringify(guid)} cannot be a file name`)));
        await refresh(ctx, "extras", counters, failed, failures, {
          ...common,
          unit: "tasklist",
          id: guid,
          path,
          list: () => listAll(ctx, (token) => listTasklistTasks(guid, token)),
        });
      });
      await recordFailures(ctx, "extras", failuresFile, failures.splice(0));
    },
  );
}
