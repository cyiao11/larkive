// Fake routes for the extras module: pins, group announcements, bookmarks
// (im +flag-list), calendars with events and attendees, and tasks. Every list
// serves two items per page whatever page_size asks for, so each paginates.
import type { RawItem } from "../../src/types.ts";
import { demoAccount, GROUP } from "../demoAccount.ts";
import type { FakeAccount, FakeRoutes } from "../fakeFeishu.ts";
import { demoMessage } from "../helpers.ts";
import { envelopeFailure, notFound, ok, paginate } from "./http.ts";

export interface FakeExtras {
  // chat_id -> pinned items; other chats have none.
  readonly pins?: ReadonlyMap<string, readonly RawItem[]>;
  // chat_id -> announcement data. Other chats answer as a docx announcement
  // does, with a permanent error.
  readonly announcements?: ReadonlyMap<string, RawItem>;
  // The im +flag-list data for --page-all --page-limit 1000.
  readonly flags?: RawItem;
  readonly calendars?: readonly RawItem[];
  // calendar_id -> events.
  readonly events?: ReadonlyMap<string, readonly RawItem[]>;
  // "<calendar_id>/<event_id>" -> attendees. Other events answer with a permanent error.
  readonly attendees?: ReadonlyMap<string, readonly RawItem[]>;
  readonly myTasks?: readonly RawItem[];
  readonly tasklists?: readonly RawItem[];
  // tasklist guid -> its tasks.
  readonly tasklistTasks?: ReadonlyMap<string, readonly RawItem[]>;
}

const denied = (message: string, code: number) => envelopeFailure(1, { type: "api", subtype: "unknown", code, message });

const route = (pattern: RegExp, path: string): string[] | undefined => pattern.exec(path)?.slice(1);

export const extrasRoutes: FakeRoutes = {
  getJson(account, path, params) {
    const extras = account.extras ?? {};
    const page = (items: readonly RawItem[], itemsKey?: string) =>
      ok(paginate(items, { ...params, page_size: "2" }, itemsKey === undefined ? {} : { itemsKey }));

    if (path === "/open-apis/im/v1/pins") return page(extras.pins?.get(String(params.chat_id)) ?? []);
    const [announced] = route(/^\/open-apis\/im\/v1\/chats\/([^/]+)\/announcement$/, path) ?? [];
    if (announced !== undefined) {
      const data = extras.announcements?.get(announced);
      return data === undefined ? denied("demo: this group uses a docx announcement", 232097) : ok(data);
    }

    if (path === "/open-apis/calendar/v4/calendars") return page(extras.calendars ?? [], "calendar_list");
    const [calendarId, eventId] = route(/^\/open-apis\/calendar\/v4\/calendars\/([^/]+)\/events(?:\/([^/]+)\/attendees)?$/, path) ?? [];
    if (calendarId !== undefined && eventId === undefined) {
      const events = extras.events?.get(calendarId);
      return events === undefined ? notFound(`demo: calendar ${calendarId} not found`, 191002) : page(events);
    }
    if (calendarId !== undefined && eventId !== undefined) {
      const attendees = extras.attendees?.get(`${calendarId}/${eventId}`);
      return attendees === undefined ? denied("demo: no permission to read this event's attendees", 193003) : page(attendees);
    }

    if (path === "/open-apis/task/v2/tasks" && params.type === "my_tasks") return page(extras.myTasks ?? []);
    if (path === "/open-apis/task/v2/tasklists") return page(extras.tasklists ?? []);
    const [guid] = route(/^\/open-apis\/task\/v2\/tasklists\/([^/]+)\/tasks$/, path) ?? [];
    if (guid !== undefined) {
      const tasks = extras.tasklistTasks?.get(guid);
      return tasks === undefined ? notFound(`demo: task list ${guid} not found`, 1470404) : page(tasks);
    }
    return undefined;
  },
  // Without --page-all --page-limit 1000 the fake stops early, as lark-cli does at its 20-page default.
  async shortcut(account, command, flags) {
    if (command !== "im +flag-list") return undefined;
    const data = account.extras?.flags ?? { flag_items: [], delete_flag_items: [], messages: [], has_more: false, page_token: "" };
    return flags["page-all"] === "true" && flags["page-limit"] === "1000" ? ok(data) : ok({ ...data, has_more: true, page_token: "demo_more" });
  },
};

export const PRIMARY = "demo_primary@group.calendar.feishu.cn";
export const SHARED = "demo_shared@group.calendar.feishu.cn";
export const HOLIDAYS = "demo_holidays@group.calendar.feishu.cn";
export const TASKLIST = "demo-tasklist-0001";

const event = (eventId: string, summary: string): RawItem => ({
  event_id: eventId,
  summary,
  start_time: { timestamp: "1706745600" },
  end_time: { timestamp: "1706749200" },
  status: "confirmed",
});

const attendee = (openId: string, name: string): RawItem => ({ type: "user", attendee_id: `user_${openId}`, user_id: openId, display_name: name, rsvp_status: "accept" });

const task = (guid: string, summary: string): RawItem => ({ guid, summary, completed_at: "0", creator: { id: "ou_demo_me", type: "user" } });

// GROUP has three pins and an announcement; EMPTY is a group whose
// announcement fails; demo_event_3's attendees fail.
export function demoExtras(): FakeExtras {
  return {
    pins: new Map([
      [
        GROUP,
        ["om_demo_text_000", "om_demo_text_001", "om_demo_image"].map((id, i) => ({
          message_id: id,
          chat_id: GROUP,
          operator_id: "ou_demo_sender",
          operator_id_type: "open_id",
          create_time: String(1706742000000 + i),
        })),
      ],
    ]),
    announcements: new Map([
      [GROUP, { content: "demo announcement", revision: "3", create_time: "1706742000", update_time: "1706745600", owner_id_type: "open_id", owner_id: "ou_demo_sender" }],
    ]),
    flags: {
      flag_items: [{ item_id: "om_demo_text_000", item_type: "default", flag_type: "message", create_time: "1706742000000", update_time: "1706742000000" }],
      delete_flag_items: [{ item_id: "om_demo_text_001", item_type: "default", flag_type: "message", create_time: "1706742000000", update_time: "1706745600000" }],
      messages: [demoMessage({ chatId: GROUP, id: "om_demo_text_000", createTime: 1706742000000 })],
      has_more: false,
      page_token: "",
    },
    calendars: [
      { calendar_id: PRIMARY, summary: "Demo primary", type: "primary", role: "owner" },
      { calendar_id: SHARED, summary: "Demo shared", type: "shared", role: "reader" },
      { calendar_id: HOLIDAYS, summary: "Demo holidays", type: "exchange", role: "reader" },
    ],
    events: new Map([
      [PRIMARY, [event("demo_event_1_0", "Demo standup"), event("demo_event_2_0", "Demo lunch"), event("demo_event_3_0", "Demo offsite")]],
      [SHARED, [event("demo_event_4_0", "Demo review")]],
      [HOLIDAYS, []],
    ]),
    attendees: new Map([
      [`${PRIMARY}/demo_event_1_0`, [attendee("ou_demo_me", "Demo User"), attendee("ou_demo_alice", "Demo Alice"), attendee("ou_demo_sender", "Demo Sender")]],
      [`${PRIMARY}/demo_event_2_0`, []],
      [`${SHARED}/demo_event_4_0`, [attendee("ou_demo_me", "Demo User")]],
    ]),
    myTasks: [task("demo-task-0001", "Demo write"), task("demo-task-0002", "Demo review"), task("demo-task-0003", "Demo ship")],
    tasklists: [{ guid: TASKLIST, name: "Demo list", owner: { id: "ou_demo_me", type: "user" } }],
    tasklistTasks: new Map([[TASKLIST, [task("demo-task-0002", "Demo review")]]]),
  };
}

// A 1:1 chat with a bot that sends 51 cards, so card refetching takes two mget calls.
export const CARDS_CHAT = "oc_demo_cards";
export const CARD_IDS = Array.from({ length: 51 }, (_, i) => `om_demo_card_${String(i).padStart(2, "0")}`);

export function extrasAccount(): FakeAccount {
  const base = demoAccount();
  const t0 = Date.parse("2024-04-01T00:00:00.000Z");
  const cards = CARD_IDS.map((id, i) =>
    demoMessage({ chatId: CARDS_CHAT, id, createTime: t0 + i * 1000, msgType: "interactive", content: { title: `demo card ${i}`, elements: [] } }),
  );
  return {
    ...base,
    chats: [...base.chats, { chat_id: CARDS_CHAT, chat_mode: "p2p", name: "Demo bot" }],
    messages: new Map([...base.messages, [CARDS_CHAT, [...cards, demoMessage({ chatId: CARDS_CHAT, id: "om_demo_card_text", createTime: t0 + 60_000 })]]]),
  };
}
