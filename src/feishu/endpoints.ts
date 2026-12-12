// Every Feishu endpoint larkive calls. All are read-only GETs. Ids are branded,
// so they are already safe path segments.
import type { ChatId, MessageId, OpenApiGetPath, QueryParams, ResourceKey, ResourceType, ThreadId } from "../types.ts";

export interface Request {
  readonly path: OpenApiGetPath;
  readonly params: QueryParams;
}

const withPageToken = (params: QueryParams, pageToken: string | undefined): QueryParams =>
  pageToken === undefined ? params : { ...params, page_token: pageToken };

// raw_card_content returns interactive cards as sent rather than a degraded rendering.
const MESSAGE_LIST = { sort_type: "ByCreateTimeAsc", page_size: "50", card_msg_content_type: "raw_card_content" } as const;

export const userInfo = (): Request => ({ path: "/open-apis/authen/v1/user_info", params: {} });

export const listChats = (pageToken: string | undefined): Request => ({
  path: "/open-apis/im/v1/chats",
  params: withPageToken({ types: "p2p,group", sort_type: "ByCreateTimeAsc", page_size: "100" }, pageToken),
});

// startTimeSec undefined lists the chat from its first message.
export const listChatMessages = (chatId: ChatId, startTimeSec: number | undefined, pageToken: string | undefined): Request => ({
  path: "/open-apis/im/v1/messages",
  params: withPageToken(
    {
      container_id_type: "chat",
      container_id: chatId,
      ...MESSAGE_LIST,
      ...(startTimeSec === undefined ? {} : { start_time: String(startTimeSec) }),
    },
    pageToken,
  ),
});

export const listThreadMessages = (threadId: ThreadId, pageToken: string | undefined): Request => ({
  path: "/open-apis/im/v1/messages",
  params: withPageToken({ container_id_type: "thread", container_id: threadId, ...MESSAGE_LIST }, pageToken),
});

// For a merge_forward: the container plus every nested sub-item, flat.
export const getMessage = (messageId: MessageId): Request => ({
  path: `/open-apis/im/v1/messages/${messageId}`,
  params: { user_id_type: "open_id", card_msg_content_type: "raw_card_content" },
});

export const getResource = (ownerMessageId: MessageId, key: ResourceKey, type: ResourceType): Request => ({
  path: `/open-apis/im/v1/messages/${ownerMessageId}/resources/${key}`,
  params: { type },
});
