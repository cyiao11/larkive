// Feishu sends system message templates ("X invited Y to the group") in
// English even to a Chinese account. The archive keeps what the API sent; the
// Chinese workbench says the common ones in Chinese and leaves the rest as sent.
// Matching is loose, because Feishu words the same event many ways, and goes
// sentence by sentence, so one unknown sentence leaves the whole template alone.
import { currentLang } from "../../text.ts";

const normalize = (sentence: string): string =>
  sentence
    .toLowerCase()
    .replaceAll(/["'“”‘’]/gu, "")
    .replaceAll(/\bview\b/gu, "see")
    .replaceAll(/\bthis (?:chat|group)\b/gu, "the group")
    .replaceAll(/\bthe chat\b/gu, "the group")
    .replaceAll(/\bhas (?=added|removed|changed|left)\b/gu, "")
    .replaceAll(/\b(?:a|an|the) /gu, "")
    .replaceAll(/\s+/gu, " ")
    .replace(/\s*\.+\s*$/u, "")
    .trim();

// English as Feishu sends it, and the same event in Chinese.
const ZH: ReadonlyArray<readonly [string, string]> = [
  ["{to_chatters} joined the group via an invitation card shared by {from_user}.", "{to_chatters} 通过 {from_user} 分享的群名片加入群聊。"],
  ["{to_chatters} joined group from invitation by {from_user}.", "{to_chatters} 通过 {from_user} 的邀请加入群聊。"],
  ["{to_chatters} joined the group via a QR Code shared by {from_user}.", "{to_chatters} 通过 {from_user} 分享的二维码加入群聊。"],
  ["{to_chatters} joined the group via a link shared by {from_user}.", "{to_chatters} 通过 {from_user} 分享的链接加入群聊。"],
  ["{to_chatters} joined the topic group via a QR code shared by {from_user}.", "{to_chatters} 通过 {from_user} 分享的二维码加入话题群。"],
  ["New members can see all chat history.", "新成员可查看全部聊天记录。"],
  ["{from_user} invited {to_chatters} to the group.", "{from_user} 邀请 {to_chatters} 加入了群聊。"],
  ["{from_user} created a group chat.", "{from_user} 创建了群聊。"],
  ["{from_user} started a group chat.", "{from_user} 创建了群聊。"],
  ["{from_user} created a group and invited {to_chatters} to join.", "{from_user} 创建了群聊并邀请 {to_chatters} 加入。"],
  ["{from_user} created a topic group.", "{from_user} 创建了话题群。"],
  ["{from_user} updated the group photo.", "{from_user} 修改了群头像。"],
  ['{from_user} changed group name from "{old_group_name}" to "{group_name}".', "{from_user} 将群名称从「{old_group_name}」改为「{group_name}」。"],
  ['{from_user} updated the group name from "{old_group_name}" to "{group_name}".', "{from_user} 将群名称从「{old_group_name}」改为「{group_name}」。"],
  ['{from_user} modified group name "{old_group_name}" to "{group_name}".', "{from_user} 将群名称从「{old_group_name}」改为「{group_name}」。"],
  ["{GroupOwner} added {NewGroupAdministrators} to group administrators.", "{GroupOwner} 将 {NewGroupAdministrators} 设为群管理员。"],
  ["{GroupOwner} has added {NewGroupAdministrators} as group administrator(s).", "{GroupOwner} 将 {NewGroupAdministrators} 设为群管理员。"],
  ["{GroupOwner} removed {RemovedGroupAdministrators} from group administrators.", "{GroupOwner} 取消了 {RemovedGroupAdministrators} 的群管理员身份。"],
  ["{name} clipped a topic to top.", "{name} 置顶了一个话题。"],
  ["{name} clipped a message to top.", "{name} 置顶了一条消息。"],
  ["{name} clipped content to top.", "{name} 置顶了一条内容。"],
  ["{name} clipped the group announcement to top.", "{name} 置顶了群公告。"],
  ["{name} unclipped content from the top.", "{name} 取消了置顶的内容。"],
  ["You are now connected.", "你们已成为联系人。"],
  ["Say hi to your new contact.", "打个招呼吧。"],
];

const TABLE: ReadonlyMap<string, string> = new Map(ZH.map(([english, chinese]) => [normalize(english), chinese]));

// One sentence per piece: "A. B." splits after the period, "A" stays whole.
const sentences = (template: string): string[] => template.split(/(?<=\.)\s+/u);

export function systemTemplate(template: string): string {
  if (currentLang() !== "zh") return template;
  const out: string[] = [];
  for (const sentence of sentences(template)) {
    const chinese = TABLE.get(normalize(sentence));
    if (chinese === undefined) return template;
    out.push(chinese);
  }
  return out.join("");
}
