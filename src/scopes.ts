export type ScopeNeed = "required" | "optional";

export interface ScopeEntry {
  readonly scope: string;
  readonly section: "Login" | "Chats" | "Minutes and meetings" | "Docs" | "Calendar and tasks";
  readonly need: ScopeNeed;
}

const SCOPE_TABLE = [
  { scope: "offline_access", section: "Login", need: "required" },

  { scope: "im:chat:read", section: "Chats", need: "required" },
  { scope: "im:message:readonly", section: "Chats", need: "required" },
  { scope: "im:message.group_msg:get_as_user", section: "Chats", need: "required" },
  { scope: "im:message.p2p_msg:get_as_user", section: "Chats", need: "required" },
  { scope: "im:chat.members:read", section: "Chats", need: "required" },
  { scope: "im:message.pins:read", section: "Chats", need: "optional" },
  { scope: "im:feed.flag:read", section: "Chats", need: "optional" },
  { scope: "im:chat.announcement:read", section: "Chats", need: "optional" },

  { scope: "minutes:minutes.search:read", section: "Minutes and meetings", need: "required" },
  { scope: "minutes:minutes.basic:read", section: "Minutes and meetings", need: "required" },
  { scope: "minutes:minutes.artifacts:read", section: "Minutes and meetings", need: "required" },
  { scope: "minutes:minutes.media:export", section: "Minutes and meetings", need: "required" },
  { scope: "minutes:minutes.transcript:export", section: "Minutes and meetings", need: "optional" },
  { scope: "minutes:minutes:readonly", section: "Minutes and meetings", need: "optional" },
  { scope: "vc:note:read", section: "Minutes and meetings", need: "optional" },

  { scope: "drive:drive.metadata:readonly", section: "Docs", need: "required" },
  { scope: "drive:drive:readonly", section: "Docs", need: "required" },
  { scope: "drive:file:download", section: "Docs", need: "required" },
  { scope: "docs:document:export", section: "Docs", need: "required" },
  { scope: "drive:export:readonly", section: "Docs", need: "required" },
  { scope: "docx:document:readonly", section: "Docs", need: "required" },
  { scope: "docs:document.content:read", section: "Docs", need: "required" },
  { scope: "wiki:wiki:readonly", section: "Docs", need: "required" },
  { scope: "wiki:space:read", section: "Docs", need: "required" },
  { scope: "wiki:node:read", section: "Docs", need: "required" },
  { scope: "sheets:spreadsheet:readonly", section: "Docs", need: "required" },
  { scope: "bitable:app:readonly", section: "Docs", need: "required" },
  { scope: "base:app:read", section: "Docs", need: "required" },
  { scope: "base:table:read", section: "Docs", need: "required" },
  { scope: "base:record:read", section: "Docs", need: "required" },
  { scope: "base:field:read", section: "Docs", need: "required" },
  { scope: "base:view:read", section: "Docs", need: "required" },
  { scope: "mindnote:node:read", section: "Docs", need: "optional" },

  { scope: "calendar:calendar:readonly", section: "Calendar and tasks", need: "optional" },
  { scope: "calendar:calendar.event:read", section: "Calendar and tasks", need: "optional" },
  { scope: "task:task:read", section: "Calendar and tasks", need: "optional" },
  { scope: "task:tasklist:read", section: "Calendar and tasks", need: "optional" },
] as const satisfies readonly ScopeEntry[];

export type Scope = (typeof SCOPE_TABLE)[number]["scope"];

export const SCOPES: readonly ScopeEntry[] = SCOPE_TABLE;

// Exactly what `larkive login` requests.
export const LOGIN_SCOPES: readonly Scope[] = SCOPE_TABLE.map((entry) => entry.scope);
