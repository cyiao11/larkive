// Fake routes for the people module: chat member lists, served two members
// per page whatever page_size asks for (the real API may return fewer).
// mget with sender_name lives in the core fake and reads senderNames.
import type { RawItem } from "../../src/types.ts";
import { demoAccount, GROUP, P2P } from "../demoAccount.ts";
import type { FakeAccount, FakeRoutes } from "../fakeFeishu.ts";
import { demoMessage, type DemoMessage } from "../helpers.ts";
import { envelopeFailure, ok, paginate } from "./http.ts";

export interface FakePeople {
  // open_id -> name, returned as sender.sender_name by mget with_sender_name=true.
  readonly senderNames?: ReadonlyMap<string, string>;
  // chat_id -> member items. A chat without an entry answers with a permanent error.
  readonly members?: ReadonlyMap<string, readonly RawItem[]>;
}

const MEMBERS_PER_PAGE = 2;

export const peopleRoutes: FakeRoutes = {
  getJson(account, path, params) {
    const chatId = /^\/open-apis\/im\/v1\/chats\/([^/]+)\/members$/.exec(path)?.[1];
    if (chatId === undefined) return undefined;
    const members = account.people?.members?.get(chatId);
    if (members === undefined || params.member_id_type !== "open_id") {
      return envelopeFailure(1, { type: "api", subtype: "unknown", code: 232011, message: "demo: members of this chat are not visible" });
    }
    return ok({ ...paginate(members, { ...params, page_size: String(MEMBERS_PER_PAGE) }), member_total: members.length });
  },
};

export const member = (openId: string, name: string): RawItem => ({ member_id: openId, member_id_type: "open_id", name, tenant_key: "demo_tenant" });

// GROUP names ou_demo_sender before P2P does; chats are read in id order, so
// GROUP's name wins. EMPTY's member list fails permanently.
export function demoPeople(): FakePeople {
  return {
    members: new Map([
      [GROUP, [member("ou_demo_sender", "Demo Sender"), member("ou_demo_alice", "Demo Alice"), member("ou_demo_me", "Demo User")]],
      [P2P, [member("ou_demo_me", "Demo User"), member("ou_demo_sender", "Demo Sender (p2p)")]],
    ]),
    senderNames: new Map(),
  };
}

// ------------------------------------------------ an account with many senders

export const TEAM = "oc_demo_team";
export const TEAM_THREAD = "omt_demo_team";
export const CROWD = Array.from({ length: 51 }, (_, i) => `ou_demo_crowd_${String(i).padStart(2, "0")}`);

const T0 = Date.parse("2024-03-01T00:00:00.000Z");

const from = (senderId: string, message: Omit<DemoMessage, "chatId">, extra: RawItem = {}): RawItem => ({
  ...demoMessage({ chatId: TEAM, ...message }),
  sender: { id: senderId, id_type: "open_id", sender_type: "user", tenant_key: "demo_tenant" },
  ...extra,
});

const mention = (openId: string, name: string, n: number): RawItem => ({ key: `@_user_${n}`, id: openId, id_type: "open_id", name, tenant_key: "demo_tenant" });

const root = from("ou_demo_bob", { id: "om_demo_team_root", createTime: T0 + 5_000, threadId: TEAM_THREAD });

// Who names whom in TEAM:
//   alice   members (GROUP's "Demo Alice" beats TEAM's and a mention's)
//   bob     a mention in alice's message
//   carol   sampled through mget, from her newer message om_demo_team_carol2
//   dave    sampled, but mget gives no sender_name
//   frank   only replies inside the thread; sampled
//   crowd   51 senders, so sampling takes two mget batches
//   a bot   not an open_id sender, never sampled
export const teamMessages: readonly RawItem[] = [
  from("ou_demo_alice", { id: "om_demo_team_alice", createTime: T0 }, {
    mentions: [mention("ou_demo_bob", "Demo Bob", 1), mention("ou_demo_alice", "Demo Alice (mentioned)", 2)],
  }),
  from("ou_demo_bob", { id: "om_demo_team_bob", createTime: T0 + 1_000 }),
  from("ou_demo_carol", { id: "om_demo_team_carol1", createTime: T0 + 2_000 }),
  from("ou_demo_carol", { id: "om_demo_team_carol2", createTime: T0 + 3_000 }),
  from("ou_demo_dave", { id: "om_demo_team_dave", createTime: T0 + 4_000 }),
  root,
  { ...demoMessage({ chatId: TEAM, id: "om_demo_team_bot", createTime: T0 + 6_000 }), sender: { id: "cli_demo_bot", id_type: "app_id", sender_type: "app" } },
  ...CROWD.map((openId, i) => from(openId, { id: `om_demo_team_crowd_${String(i).padStart(2, "0")}`, createTime: T0 + 10_000 + i * 1_000 })),
];

const threadReplies: readonly RawItem[] = [root, from("ou_demo_frank", { id: "om_demo_team_frank", createTime: T0 + 7_000, threadId: TEAM_THREAD })];

export function peopleAccount(): FakeAccount {
  const base = demoAccount();
  const people = demoPeople();
  return {
    ...base,
    chats: [...base.chats, { chat_id: TEAM, chat_mode: "group", name: "Demo team" }],
    messages: new Map([...base.messages, [TEAM, teamMessages]]),
    threads: new Map([...base.threads, [TEAM_THREAD, threadReplies]]),
    people: {
      members: new Map([...(people.members ?? []), [TEAM, [member("ou_demo_alice", "Demo Alice (team)")]]]),
      senderNames: new Map([
        ["ou_demo_alice", "Demo Alice (sampled)"],
        ["ou_demo_carol", "Demo Carol"],
        ["ou_demo_frank", "Demo Frank"],
        ...CROWD.map((openId, i): [string, string] => [openId, `Demo Crowd ${i}`]),
      ]),
    },
  };
}

