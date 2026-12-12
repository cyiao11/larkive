// Calendars, their events and each event's attendees. calendars.json and each
// calendar's events.jsonl are refreshed every run; an event's attendees are
// fetched once. Calendar and event ids become path segments through
// calendarSegment. Backup and verify share readCalendarUnits.
import { failedKeys, unitKey } from "../../archive/failureLog.ts";
import { ArchiveCorruptError, readIfExists, readJsonl, writeFileAtomic } from "../../archive/fs.ts";
import { attendeesPath, calendarEventsPath, calendarFailuresPath, calendarSegment, calendarsPath } from "../../archive/layout.ts";
import type { Counters, RunContext } from "../../backup/module.ts";
import { forEachItem, listAll, unitError } from "../../backup/units.ts";
import type { Request } from "../../feishu/endpoints.ts";
import { ShapeError } from "../../feishu/parse.ts";
import { isObject, parseJson } from "../../json.ts";
import type { RawItem, UnitState } from "../../types.ts";
import { contained, exists, jsonText, recordFailures, refresh, settle, stateOf, withPageToken, type FailureLine } from "./common.ts";

// Events from 2015-01-01 until three years from now.
const EVENTS_FROM_SEC = "1420070400";
const EVENTS_AHEAD_SEC = 3 * 365 * 86_400;

const listCalendars = (pageToken: string | undefined): Request => ({
  path: "/open-apis/calendar/v4/calendars",
  params: withPageToken({ page_size: "50" }, pageToken),
});

const listEvents = (calendarId: string, endTimeSec: number, pageToken: string | undefined): Request => ({
  path: `/open-apis/calendar/v4/calendars/${calendarId}/events`,
  params: withPageToken({ page_size: "500", start_time: EVENTS_FROM_SEC, end_time: String(endTimeSec) }, pageToken),
});

const listAttendees = (calendarId: string, eventId: string, pageToken: string | undefined): Request => ({
  path: `/open-apis/calendar/v4/calendars/${calendarId}/events/${eventId}/attendees`,
  params: withPageToken({ page_size: "100" }, pageToken),
});

// An id as one file or directory name, or undefined when it cannot be one.
function segmentOf(id: string): string | undefined {
  const segment = calendarSegment(id);
  return segment === "" || segment === "." || segment === ".." || /[\\/\0]/.test(segment) ? undefined : segment;
}

const withId = (field: string) => (raw: unknown): RawItem => {
  if (!isObject(raw) || typeof raw[field] !== "string" || raw[field] === "") throw new ShapeError(`item has no ${field}`);
  return raw;
};

const storedIds = (file: string, records: readonly unknown[], field: string): string[] => {
  const ids = records.map((record) => {
    if (!isObject(record) || typeof record[field] !== "string" || record[field] === "") throw new ArchiveCorruptError(file, `an item has no ${field}`);
    return record[field];
  });
  return [...new Set(ids)];
};

// One file a listing or fetch writes. path is undefined when the id cannot be
// a path segment; such a unit never completes and is reported every run.
export interface FileUnit {
  // The failure id: the calendar id, or "<calendar id>/<event id>".
  readonly id: string;
  readonly path: string | undefined;
  readonly state: UnitState;
}

export interface CalendarUnits {
  readonly calendars: UnitState;
  // Per calendar in calendars.json: its events.jsonl.
  readonly events: ReadonlyArray<FileUnit & { readonly calendarId: string }>;
  // Per event in an events.jsonl: its attendees file.
  readonly attendees: ReadonlyArray<FileUnit & { readonly calendarId: string; readonly eventId: string }>;
}

export async function readCalendarUnits(root: string): Promise<CalendarUnits> {
  const failed = await failedKeys(calendarFailuresPath(root), unitKey);
  const text = await readIfExists(calendarsPath(root));
  let listed: unknown = [];
  if (text !== undefined) {
    try {
      listed = parseJson(text);
    } catch {
      throw new ArchiveCorruptError(calendarsPath(root), "not valid JSON");
    }
  }
  if (!Array.isArray(listed)) throw new ArchiveCorruptError(calendarsPath(root), "not a JSON array");

  const events: Array<CalendarUnits["events"][number]> = [];
  const attendees: Array<CalendarUnits["attendees"][number]> = [];
  for (const calendarId of storedIds(calendarsPath(root), listed, "calendar_id")) {
    const segment = segmentOf(calendarId);
    const eventsFile = segment === undefined ? undefined : calendarEventsPath(root, segment);
    const present = eventsFile !== undefined && (await exists(eventsFile));
    events.push({ id: calendarId, calendarId, path: eventsFile, state: stateOf(present, failed.has(`events:${calendarId}`)) });
    if (segment === undefined || eventsFile === undefined || !present) continue;
    for (const eventId of storedIds(eventsFile, await readJsonl(eventsFile), "event_id")) {
      const eventSegment = segmentOf(eventId);
      const file = eventSegment === undefined ? undefined : attendeesPath(root, segment, eventSegment);
      const id = `${calendarId}/${eventId}`;
      const done = file !== undefined && (await exists(file));
      attendees.push({ id, calendarId, eventId, path: file, state: stateOf(done, failed.has(`attendees:${id}`)) });
    }
  }
  return { calendars: stateOf(text !== undefined, failed.has("calendars:calendars")), events, attendees };
}

const unusable = (unit: FileUnit): ShapeError => new ShapeError(`${JSON.stringify(unit.id)} cannot be a file name`);

export async function runCalendar(ctx: RunContext, counters: Counters): Promise<void> {
  const root = ctx.root;
  const failuresFile = calendarFailuresPath(root);
  const endTimeSec = Math.floor(ctx.clock.now().getTime() / 1000) + EVENTS_AHEAD_SEC;
  await contained(
    ctx,
    (cause) => unitError("extras", "calendar", "calendar", cause),
    async () => {
      const failures: FailureLine[] = [];
      const failed = await failedKeys(failuresFile, unitKey);
      const liveCalendars = await refresh(ctx, "extras", counters, failed, failures, {
        unit: "calendars",
        id: "calendars",
        path: calendarsPath(root),
        counter: "calendars",
        format: "json",
        keyField: "calendar_id",
        list: () => listAll(ctx, listCalendars, { itemsKey: "calendar_list", parseItem: withId("calendar_id") }),
      });
      await recordFailures(ctx, "extras", failuresFile, failures.splice(0));

      const liveIds = liveCalendars === undefined ? undefined : new Set(liveCalendars.map((item) => String(item.calendar_id)));
      const { events } = await readCalendarUnits(root);
      await forEachItem(ctx, events, async (unit) => {
        if (liveIds !== undefined && !liveIds.has(unit.calendarId) && unit.state !== "missing") return;
        const path = unit.path;
        if (path === undefined) return ctx.error(unitError("extras", "events", unit.id, unusable(unit)));
        await refresh(ctx, "extras", counters, failed, failures, {
          unit: "events",
          id: unit.id,
          path,
          counter: "events",
          format: "jsonl",
          keyField: "event_id",
          list: () => listAll(ctx, (token) => listEvents(unit.calendarId, endTimeSec, token), { parseItem: withId("event_id") }),
        });
      });
      await recordFailures(ctx, "extras", failuresFile, failures.splice(0));

      const missing = (await readCalendarUnits(root)).attendees.filter((unit) => unit.state === "missing");
      await forEachItem(ctx, missing, (unit) =>
        contained(
          ctx,
          (cause) => unitError("extras", "attendees", unit.id, cause),
          async () => {
            if (unit.path === undefined) throw unusable(unit);
            const result = await listAll(ctx, (token) => listAttendees(unit.calendarId, unit.eventId, token));
            if (!result.ok) return settle(ctx, "extras", "attendees", unit.id, result.error, failures);
            await writeFileAtomic(unit.path, jsonText(result.value), ctx.tmp);
            counters.attendees = (counters.attendees ?? 0) + 1;
          },
        ),
      );
      await recordFailures(ctx, "extras", failuresFile, failures.splice(0));
    },
  );
}
