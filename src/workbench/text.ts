// Every UI string and date shape the workbench shows, in Chinese and in
// English. A request renders in the browser's choice (the language link in
// the top bar, kept in a cookie), else in the launch's (`larkive open
// --lang`, else the system locale). T is always that language's table.

import { AsyncLocalStorage } from "node:async_hooks";
import type { Lang } from "../lang.ts";

const pad = (n: number): string => String(n).padStart(2, "0");

const ZH_TYPES = {
  image: "[图片]",
  audio: "[语音]",
  media: "[视频]",
  file: "[文件]",
  folder: "[文件夹]",
  sticker: "[表情]",
  merge_forward: "[聊天记录]",
  interactive: "[卡片]",
  todo: "[任务]",
  share_chat: "[群名片]",
  share_user: "[个人名片]",
  video_chat: "[视频会议]",
  calendar: "[日程]",
  share_calendar_event: "[日程]",
  location: "[位置]",
  vote: "[投票]",
  hongbao: "[红包]",
  post: "[富文本]",
  text: "",
  system: "",
};

const EN_TYPES: Readonly<Record<keyof typeof ZH_TYPES, string>> = {
  image: "[Image]",
  audio: "[Voice message]",
  media: "[Video]",
  file: "[File]",
  folder: "[Folder]",
  sticker: "[Sticker]",
  merge_forward: "[Chat history]",
  interactive: "[Card]",
  todo: "[Task]",
  share_chat: "[Group card]",
  share_user: "[Contact card]",
  video_chat: "[Video meeting]",
  calendar: "[Event]",
  share_calendar_event: "[Event]",
  location: "[Location]",
  vote: "[Poll]",
  hongbao: "[Red packet]",
  post: "[Rich text]",
  text: "",
  system: "",
};

const typeLabel = (types: Readonly<Record<string, string>>, type: string): string | undefined => (Object.hasOwn(types, type) ? types[type] : undefined);

// A reaction inside rich text (`emotion`, carrying an emoji_type such as
// THUMBSUP), labelled the way Feishu's own clients label it. A key this table
// lacks keeps the key the API sent.
const ZH_EMOJI = {
  THUMBSUP: "赞",
  OK: "OK",
  SMILE: "微笑",
  GRIN: "呲牙",
  LAUGH: "大笑",
  BLUSH: "害羞",
  APPLAUSE: "鼓掌",
  HEART: "爱心",
  WAVE: "再见",
  DROOL: "色",
};

const EN_EMOJI: Readonly<Record<keyof typeof ZH_EMOJI, string>> = {
  THUMBSUP: "Thumbsup",
  OK: "OK",
  SMILE: "Smile",
  GRIN: "Grin",
  LAUGH: "Laugh",
  BLUSH: "Blush",
  APPLAUSE: "Applause",
  HEART: "Heart",
  WAVE: "Wave",
  DROOL: "Drool",
};

const emojiWith =
  (emoji: Readonly<Record<string, string>>) =>
  (type: string): string =>
    `[${typeLabel(emoji, type.toUpperCase()) ?? type}]`;

// Feishu error codes larkive meets, explained.
const ZH_ERRORS = {
  234002: "资源已不存在（已删除或过期）",
  234003: "合并转发里的资源不能单独下载",
  234037: "文件超过飞书接口的下载大小上限",
  2091003: "妙记尚未生成完成",
  2091005: "没有访问权限（所有者未授权）",
};

const EN_ERRORS: Readonly<Record<keyof typeof ZH_ERRORS, string>> = {
  234002: "The resource no longer exists (deleted or expired)",
  234003: "A resource inside a merged forward cannot be downloaded on its own",
  234037: "The file is larger than the API's download limit",
  2091003: "This Minutes has not finished processing",
  2091005: "No access (the owner has not shared it)",
};

// Why something could not be backed up: a known code explained, else the API's own words.
const reasonWith =
  (errors: Readonly<Record<number, string>>) =>
  (code: number | null, message: string): string => {
    const known = code === null ? undefined : errors[code];
    if (known !== undefined) return `${known} · ${code}`;
    return code === null ? message : `${message} (${code})`;
  };

const ZH_WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const EN_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const EN_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const zhNum = (n: number): string => n.toLocaleString("zh-CN");
const enNum = (n: number): string => n.toLocaleString("en-US");
// "1 message", "2 messages".
const en = (n: number, one: string, many = `${one}s`): string => `${enNum(n)} ${n === 1 ? one : many}`;

const ZH = {
  htmlLang: "zh-CN",
  // The top bar's link to this language, shown in the other one.
  langName: "中文",
  switchHere: "切换到中文",
  num: zhNum,
  // Between items of a list, after a speaker's name, between reasons.
  listSep: "、",
  colon: "：",
  semicolon: "；",

  // Dates and times, in the server's time zone. format.ts picks the shape.
  clock: (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  // This year's date in a list: "4月20日".
  monthDay: (d: Date) => `${d.getMonth() + 1}月${d.getDate()}日`,
  // Any other year's: "2025/4/20".
  date: (d: Date) => `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`,
  // A day separator: "4月10日 周五", with the year when it is not this year's.
  day: (d: Date, withYear: boolean) => `${withYear ? `${d.getFullYear()}年` : ""}${d.getMonth() + 1}月${d.getDate()}日 ${ZH_WEEKDAYS[d.getDay()] ?? ""}`,
  // A day (or "today") and a clock time: "今天 09:12", "2025/11/23 09:12".
  at: (day: string, clock: string) => `${day} ${clock}`,
  today: "今天",
  // "45秒", "3分5秒", "1小时2分".
  units: { hour: "小时", minute: "分", second: "秒", sep: "" },

  appName: "larkive",
  brandNote: "本地归档",
  toggleTheme: "切换深浅色",
  backedUpAt: (when: string) => `最近备份 ${when}`,
  // The online demo's notice, with a link to the repository.
  demoNotice: "这是演示，数据均为虚构。",
  demoInstall: "安装 larkive，备份你自己的飞书",
  // Shell and search
  searchPlaceholder: "搜索消息、妙记和云文档",
  searchIn: (name: string) => `在「${name}」中搜索`,
  searchStart: "输入关键词，搜索全部消息、妙记和云文档",
  searchInChat: "在会话中搜索",
  scopeChat: "会话",
  searchEverywhere: "搜索全部",
  keySelect: "选择",
  keyOpen: "打开",
  keyTab: "切换分类",
  keyClose: "关闭",
  searchAll: "全部",
  searchEmpty: "没有找到相关内容",
  searchMore: "加载更多",
  // "搜索" on its own until there is something to search for.
  searchTitle: (q: string) => (q === "" ? "搜索" : `搜索：${q}`),
  notFound: "找不到这个页面",
  forbidden: "请从终端重新运行 larkive open 打开工作台",
  forbiddenHint: "为了保护你的归档，每次启动的链接只在这次启动中有效。",

  // Chats
  chats: "消息",
  chatEmpty: "这个会话里没有消息",
  chatPick: "选择一个会话开始阅读",
  chatCount: (n: number) => `${zhNum(n)} 条消息`,
  chatFilter: "筛选会话",
  chatTotal: (n: number) => `${zhNum(n)} 个会话`,
  groupChat: "群聊",
  topicChat: "话题群",
  p2pChat: "单聊",
  // How many of each kind, on the backup status page.
  groupChats: "群聊",
  topicChats: "话题群",
  p2pChats: "单聊",
  untitledChat: "未命名会话",
  bot: "机器人",
  unknownPerson: "未知用户",
  anonymous: "匿名用户",
  everyone: "所有人",
  image: "图片",
  video: "视频",
  file: "文件",
  voice: "语音",
  notBackedUp: (what: string) => `${what}未备份`,
  folderNotDownloadable: "文件夹无法下载",
  sticker: "[表情]",
  hongbao: "[红包]",
  emoji: emojiWith(ZH_EMOJI),
  mergedForward: "聊天记录",
  mergedCount: (n: number) => `共 ${n} 条`,
  placeholder: (type: string) => typeLabel(ZH_TYPES, type) ?? `[暂不支持的消息类型：${type}]`,
  todo: "任务",
  due: (when: string) => `截止 ${when}`,
  sharedChat: "群名片",
  unknownChat: "不在备份中的群",
  sharedUser: "个人名片",
  videoChat: "视频会议",
  calendar: "日程",
  location: "位置",
  vote: "投票",
  recalled: "此消息已撤回",
  edited: "已编辑",
  replyTo: (name: string) => `回复 ${name}：`,
  replies: (n: number) => `${n} 条回复`,
  lastReply: (when: string) => `最后回复 ${when}`,
  close: "关闭",
  cardImage: "[卡片图片]",
  jumpLatest: "跳到最新",
  readOnly: "本地归档，只读",
  jumpToDate: "跳到日期",
  go: "跳转",
  dayCount: (n: number) => `${zhNum(n)} 条`,
  archivedLocally: "已归档到本地",
  download: "下载",
  play: "播放",
  thread: "话题",

  mediaFiles: "媒体文件",
  threads: "话题",
  mergedForwards: "合并转发",
  messageListing: "消息列表",
  messagesLabel: "消息",
  threadReplies: "话题回复",
  inChats: (n: number) => `涉及 ${n} 个会话`,
  unsynced: (names: string) => `以下会话的消息还没有完整备份：${names}`,
  noChatFailures: "所有消息、话题、合并转发和媒体文件都已备份。",
  chatFailures: "未能备份的聊天内容",
  kind: "类型",

  // Docs
  docs: "云文档",
  docsFilter: "筛选文档",
  docsTotal: (n: number) => `${zhNum(n)} 篇`,
  docsPick: "选择一篇文档",
  drive: "我的空间",
  wiki: "知识库",
  notExported: "未导出",
  notExportedLong: (type: string) => `这篇${type ? `（${type}）` : ""}文档没有导出到本地。`,
  noPreview: "这种格式无法在浏览器中预览，请打开原文件。",
  openOriginal: (ext: string) => `打开 ${ext}`,
  editedAt: (when: string) => `编辑于 ${when}`,
  searchableDocs: "可全文搜索",
  notExportedFormat: (format: string) => `${format} 未导出`,
  docFailures: "未能导出",
  format: "格式",

  // Minutes
  minutes: "妙记",
  minutesFilter: "筛选妙记",
  minutesTotal: (n: number) => `${zhNum(n)} 条`,
  minutesPick: "选择一条妙记",
  noRecording: "无录音",
  recording: "录音",
  noTranscript: "没有文字记录",
  aiSummary: "AI 纪要",
  todos: "待办",
  chapters: "章节",
  keywords: "关键词",
  minuteMeta: "妙记信息",
  generated: "自动生成",
  done: "已完成",
  notDone: "未完成",
  transcript: "文字稿",
  segments: (n: number) => `${zhNum(n)} 段`,
  playPause: "播放 / 暂停",
  back15: "后退 15 秒",
  forward15: "前进 15 秒",
  rate: "播放速度",
  mute: "静音",
  progress: "播放进度",
  speakers: (n: number) => `${n} 位发言人`,
  organizer: (name: string) => `组织者 ${name}`,
  openRecording: "打开录音文件",
  saidAt: (speaker: string, at: string) => (speaker === "" ? at : `${speaker} 在 ${at} 说`),

  // Coverage
  coverage: "备份状态",
  // The nav rail's label, under a 48px icon.
  coverageNav: "备份状态",
  archiveSince: (when: string) => `归档创建于 ${when}`,
  lastRun: (when: string) => `最近一次备份 ${when}`,
  took: (duration: string) => `用时 ${duration}`,
  runStatus: (status: string) => ({ completed: "已完成", completed_with_errors: "已完成，部分内容待下次重试", aborted: "已中止（需要重新登录）", failed: "失败" })[status] ?? status,
  skippedSteps: (steps: string) => `因缺少权限而跳过：${steps}`,
  // "chats/media（im:resource、…）".
  skippedStep: (step: string, scopes: readonly string[]) => `${step}（${scopes.join("、")}）`,
  reports: "备份报告",
  reportsLede: "备份时生成的清单，列出需要留意或手动保存的内容。",
  rows: (n: number) => `${n} 行`,
  moreRows: (n: number) => `还有 ${n} 行，请下载 CSV 查看。`,
  downloadCsv: "下载 CSV",
  withRecording: "有录音",
  withTranscript: "有文字记录",
  stage: "环节",
  reasonLabel: "原因",
  count: "数量",
  showItems: "查看条目",

  reason: reasonWith(ZH_ERRORS),
  searchSection: "查看全部",
  orSearch: "或搜索",
  goHome: "回到首页",
  reopen: "工作台需要重新打开",

  // Markdown placeholders for content the export did not keep locally.
  mdRemoteImage: "在线图片（未备份）",
  mdEmbeddedSheet: "嵌入的电子表格（未导出）",
  mdAttachment: "附件",
};

export type Text = Readonly<typeof ZH>;

const EN: Text = {
  htmlLang: "en",
  langName: "English",
  switchHere: "Switch to English",
  num: enNum,
  listSep: ", ",
  colon: ": ",
  semicolon: "; ",

  // "9:05 AM".
  clock: (d: Date) => `${d.getHours() % 12 || 12}:${pad(d.getMinutes())} ${d.getHours() < 12 ? "AM" : "PM"}`,
  monthDay: (d: Date) => `${EN_MONTHS[d.getMonth()] ?? ""} ${d.getDate()}`,
  date: (d: Date) => `${EN_MONTHS[d.getMonth()] ?? ""} ${d.getDate()}, ${d.getFullYear()}`,
  // "Fri, Apr 10" or "Fri, Apr 10, 2025".
  day: (d: Date, withYear: boolean) => `${EN_WEEKDAYS[d.getDay()] ?? ""}, ${EN_MONTHS[d.getMonth()] ?? ""} ${d.getDate()}${withYear ? `, ${d.getFullYear()}` : ""}`,
  at: (day: string, clock: string) => `${day}, ${clock}`,
  today: "Today",
  // "45 sec", "3 min 5 sec", "1 hr 2 min".
  units: { hour: " hr", minute: " min", second: " sec", sep: " " },

  appName: "larkive",
  brandNote: "Local archive",
  toggleTheme: "Toggle dark mode",
  backedUpAt: (when: string) => `Last backup: ${when}`,
  demoNotice: "This is a demo with made-up data.",
  demoInstall: "Install larkive to back up your own account",
  searchPlaceholder: "Search messages, Minutes and docs",
  searchIn: (name: string) => `Search in “${name}”`,
  searchStart: "Type to search all messages, Minutes and docs",
  searchInChat: "Search in chat",
  scopeChat: "Chat",
  searchEverywhere: "Search everything",
  keySelect: "Select",
  keyOpen: "Open",
  keyTab: "Switch tab",
  keyClose: "Close",
  searchAll: "All",
  searchEmpty: "No results",
  searchMore: "Load more",
  searchTitle: (q: string) => (q === "" ? "Search" : `Search: ${q}`),
  notFound: "Page not found",
  forbidden: "Run larkive open in the terminal for a new link.",
  forbiddenHint: "To protect your archive, a link works only for the launch that printed it.",

  chats: "Chats",
  chatEmpty: "No messages in this chat",
  chatPick: "Pick a chat to start reading",
  chatCount: (n: number) => en(n, "message"),
  chatFilter: "Filter chats",
  chatTotal: (n: number) => en(n, "chat"),
  groupChat: "Group chat",
  topicChat: "Topic group",
  p2pChat: "Direct chat",
  groupChats: "Group chats",
  topicChats: "Topic groups",
  p2pChats: "Direct chats",
  untitledChat: "Untitled chat",
  bot: "Bot",
  unknownPerson: "Unknown user",
  anonymous: "Anonymous",
  everyone: "All",
  image: "Image",
  video: "Video",
  file: "File",
  voice: "Voice message",
  notBackedUp: (what: string) => `${what} not backed up`,
  folderNotDownloadable: "Folders cannot be downloaded",
  sticker: "[Sticker]",
  hongbao: "[Red packet]",
  emoji: emojiWith(EN_EMOJI),
  mergedForward: "Chat history",
  mergedCount: (n: number) => en(n, "message"),
  placeholder: (type: string) => typeLabel(EN_TYPES, type) ?? `[Unsupported message type: ${type}]`,
  todo: "Task",
  due: (when: string) => `Due ${when}`,
  sharedChat: "Group card",
  unknownChat: "A group that is not in the backup",
  sharedUser: "Contact card",
  videoChat: "Video meeting",
  calendar: "Event",
  location: "Location",
  vote: "Poll",
  recalled: "This message was recalled",
  edited: "Edited",
  replyTo: (name: string) => `Reply to ${name}: `,
  replies: (n: number) => en(n, "reply", "replies"),
  lastReply: (when: string) => `Last reply ${when}`,
  close: "Close",
  cardImage: "[Card image]",
  jumpLatest: "Jump to latest",
  readOnly: "Local archive, read-only",
  jumpToDate: "Jump to date",
  go: "Go",
  dayCount: (n: number) => en(n, "message"),
  archivedLocally: "Archived locally",
  download: "Download",
  play: "Play",
  thread: "Thread",

  mediaFiles: "Media files",
  threads: "Threads",
  mergedForwards: "Merged forwards",
  messageListing: "Message history",
  messagesLabel: "Messages",
  threadReplies: "Thread replies",
  inChats: (n: number) => `In ${en(n, "chat")}`,
  unsynced: (names: string) => `These chats are not fully backed up yet: ${names}`,
  noChatFailures: "Every message, thread, merged forward and media file is backed up.",
  chatFailures: "Chat content that could not be backed up",
  kind: "Type",

  docs: "Docs",
  docsFilter: "Filter docs",
  docsTotal: (n: number) => en(n, "doc"),
  docsPick: "Pick a doc",
  drive: "My Space",
  wiki: "Wiki",
  notExported: "Not exported",
  notExportedLong: (type: string) => `This doc${type ? ` (${type})` : ""} was not exported to this computer.`,
  noPreview: "The browser cannot preview this format. Open the original file.",
  openOriginal: (ext: string) => `Open ${ext}`,
  editedAt: (when: string) => `Edited ${when}`,
  searchableDocs: "Full-text searchable",
  notExportedFormat: (format: string) => `${format} not exported`,
  docFailures: "Not exported",
  format: "Format",

  minutes: "Minutes",
  minutesFilter: "Filter Minutes",
  minutesTotal: (n: number) => en(n, "meeting"),
  minutesPick: "Pick a meeting",
  noRecording: "No recording",
  recording: "Recording",
  noTranscript: "No transcript",
  aiSummary: "AI summary",
  todos: "To-dos",
  chapters: "Chapters",
  keywords: "Keywords",
  minuteMeta: "Minutes details",
  generated: "Auto-generated",
  done: "Done",
  notDone: "Not done",
  transcript: "Transcript",
  segments: (n: number) => en(n, "segment"),
  playPause: "Play / pause",
  back15: "Back 15 seconds",
  forward15: "Forward 15 seconds",
  rate: "Playback speed",
  mute: "Mute",
  progress: "Playback position",
  speakers: (n: number) => en(n, "speaker"),
  organizer: (name: string) => `Organizer: ${name}`,
  openRecording: "Open the recording",
  saidAt: (speaker: string, at: string) => (speaker === "" ? at : `${speaker} at ${at}`),

  coverage: "Backup status",
  coverageNav: "Backup",
  archiveSince: (when: string) => `Archive created ${when}`,
  lastRun: (when: string) => `Last backup ${when}`,
  took: (duration: string) => `Took ${duration}`,
  runStatus: (status: string) =>
    ({ completed: "Completed", completed_with_errors: "Completed; the next backup retries what failed", aborted: "Stopped (log in again)", failed: "Failed" })[status] ?? status,
  skippedSteps: (steps: string) => `Skipped for lack of scopes: ${steps}`,
  skippedStep: (step: string, scopes: readonly string[]) => `${step} (${scopes.join(", ")})`,
  reports: "Backup reports",
  reportsLede: "Each backup writes these lists of content to check or to save by hand.",
  rows: (n: number) => en(n, "row"),
  moreRows: (n: number) => `${en(n, "more row", "more rows")}. Download the CSV to see them.`,
  downloadCsv: "Download CSV",
  withRecording: "With recording",
  withTranscript: "With transcript",
  stage: "Stage",
  reasonLabel: "Reason",
  count: "Count",
  showItems: "Show items",

  reason: reasonWith(EN_ERRORS),
  searchSection: "See all",
  orSearch: "or search",
  goHome: "Back to home",
  reopen: "Open the workbench again",

  mdRemoteImage: "Online image (not backed up)",
  mdEmbeddedSheet: "Embedded sheet (not exported)",
  mdAttachment: "Attachment",
};

const TABLES: Readonly<Record<Lang, Text>> = { zh: ZH, en: EN };

export const textFor = (lang: Lang): Text => TABLES[lang];

let launchLang: Lang = "zh";
const requestLang = new AsyncLocalStorage<Lang>();

export function setLaunchLanguage(lang: Lang): void {
  launchLang = lang;
}

// Runs one request in the language its browser chose.
export const withLanguage = <R>(lang: Lang, run: () => R): R => requestLang.run(lang, run);

export const currentLang = (): Lang => requestLang.getStore() ?? launchLang;

// The current language's table, looked up on every read. Read it when
// rendering, never at import, which runs before any language is known.
export const T: Text = new Proxy(ZH, { get: (_, key) => Reflect.get(TABLES[currentLang()], key) });
