import type { Lang } from "../lang.ts";

const REPO = "https://github.com/cyiao11/larkive";

interface Copy {
  readonly title: string;
  readonly heading: string;
  readonly lede: string;
  readonly folderLabel: string;
  readonly folderUnknown: string;
  readonly promptHeading: string;
  readonly dragHint: string;
  readonly copy: string;
  readonly copied: string;
  readonly note: string;
  readonly promptTemplate: string;
  readonly promptFallback: string;
  readonly toggle: string;
}

const COPY: Readonly<Record<Lang, Copy>> = {
  zh: {
    title: "如何打开这份飞书备份",
    heading: "如何打开这份飞书备份",
    lede: "这个文件夹只保存飞书原始 JSON、导出文档和媒体文件，不含任何静态聊天网页。打开本地工作台即可离线搜索和回看。",
    folderLabel: "当前归档目录",
    folderUnknown: "未自动读取到路径，请直接把当前文件夹拖进助手",
    promptHeading: "交给 AI 助手打开（无需登录飞书）",
    dragHint: "复制到 Claude Code、Cursor 或 Codex 即可。如果上方未显示路径，直接把这个文件夹拖进助手。",
    copy: "复制",
    copied: "已复制",
    note: "本页不包含任何个人数据，也不会联网。larkive open 只读此目录并在本机 127.0.0.1 启动服务，索引保存在系统缓存目录，不会改动你的备份文件。若目录在 Dropbox、iCloud 或 OneDrive 且为仅在线状态，首次建索引会按需下载文本文件，音视频在点开时才下载。",
    promptTemplate: "用 {repo} 打开我已有的飞书备份工作台，归档目录是 {dir}，按仓库里的 AGENTS.md 直接离线运行 open，不需要登录飞书或重新备份。",
    promptFallback: "用 {repo} 打开我已有的飞书备份工作台，按仓库里的 AGENTS.md 直接离线运行 open，不需要登录飞书或重新备份。",
    toggle: "English",
  },
  en: {
    title: "How to open this Feishu/Lark archive",
    heading: "How to open this Feishu/Lark archive",
    lede: "This folder holds raw Feishu or Lark JSON, exported docs, and media, with no static chat pages. Launch the local workbench offline to browse and search without logging in.",
    folderLabel: "Archive folder",
    folderUnknown: "Path unavailable, drag this folder into your assistant",
    promptHeading: "Open with an AI assistant (no login needed)",
    dragHint: "Paste into Claude Code, Cursor, or Codex. If no folder path appears above, drag this folder into your assistant.",
    copy: "Copy",
    copied: "Copied",
    note: "This page contains zero personal data and makes no network requests. larkive open reads this folder without modifying it, builds a local search index in your system cache, and serves only on 127.0.0.1. On Dropbox, iCloud, or OneDrive folders with online-only files, the first launch downloads text files on demand while media waits until opened.",
    promptTemplate: "Open my existing Feishu/Lark archive at {dir} with {repo}. Follow AGENTS.md to run open offline without logging in or backing up again.",
    promptFallback: "Open my existing Feishu/Lark archive with {repo}. Follow AGENTS.md to run open offline without logging in or backing up again.",
    toggle: "中文",
  },
};

const STYLE = [
  ":root{color-scheme:light dark}",
  "*{box-sizing:border-box}",
  'body{margin:0;min-height:100vh;padding:24px;display:grid;place-items:center;background:light-dark(#F4F5F7,#0F1114);color:light-dark(#161A22,#E6E8EC);font:14px/1.6 "PingFang SC","Microsoft YaHei","Noto Sans CJK SC",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}',
  "main{width:100%;max-width:680px;padding:28px;border:1px solid light-dark(#E3E6EB,#262A31);border-radius:14px;background:light-dark(#FFF,#17191E)}",
  ".top{display:flex;justify-content:space-between;align-items:flex-start;gap:16px}",
  "h1{margin:0;font-size:20px;line-height:1.35;font-weight:600}",
  "h2{margin:0 0 6px;font-size:15px;line-height:1.4;font-weight:600}",
  "p{margin:8px 0 0;color:light-dark(#566070,#A3AAB6)}",
  ".path{margin:16px 0 0;padding:10px 12px;border-radius:8px;background:light-dark(#F4F5F7,#101216);font-size:12px;color:light-dark(#566070,#A3AAB6)}",
  ".path code{display:block;margin-top:2px;font-size:13px;color:light-dark(#161A22,#E6E8EC);word-break:break-all}",
  "section{margin-top:18px;padding:16px;border:1px solid light-dark(#E3E6EB,#262A31);border-radius:10px}",
  ".code-row{margin-top:10px;display:flex;gap:10px;align-items:flex-start}",
  "pre{margin:0;flex:1;padding:10px 12px;border-radius:8px;background:light-dark(#F4F5F7,#101216);color:light-dark(#161A22,#E6E8EC);font:12.5px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word}",
  "button{flex:none;cursor:pointer;padding:8px 12px;border-radius:8px;border:1px solid light-dark(#D0D5DD,#333944);background:light-dark(#FFF,#20242C);color:light-dark(#161A22,#E6E8EC);font:inherit;font-size:13px;font-weight:500}",
  "button:hover{background:light-dark(#F4F5F7,#2A2F3A)}",
  "footer{margin-top:18px;font-size:12.5px;color:light-dark(#6D7482,#8C94A2)}",
].join("");

function scriptFor(fixedLang: Lang | undefined): string {
  const dict = fixedLang === "en" ? { en: { ...COPY.en, toggle: "" } } : COPY;
  const initLang = fixedLang ?? "auto";
  return `(function(){
var REPO=${JSON.stringify(REPO)};
var COPY=${JSON.stringify(dict)};
var INIT=${JSON.stringify(initLang)};
function archiveDir(){
  if(typeof location==="undefined"||location.protocol!=="file:")return null;
  var raw=location.pathname||"";
  try{raw=decodeURIComponent(raw);}catch(e){}
  var dir=raw.replace(/\\/[^\\/]*$/,"")||"/";
  var host=location.host||"";
  if(host&&host!=="localhost")return "\\\\\\\\"+host+dir.replace(/\\//g,"\\\\");
  var win=/^\\/([A-Za-z]:)(?:\\/(.*))?$/.exec(dir);
  if(win)return win[1]+"\\\\"+(win[2]?win[2].replace(/\\//g,"\\\\"):"");
  return dir;
}
var dir=archiveDir();
var lang=INIT==="auto"?((typeof navigator!=="undefined"&&/^zh/i.test(navigator.language||""))?"zh":"en"):INIT;
if(!COPY[lang])lang="en";
function promptFor(t){
  if(dir===null)return t.promptFallback.replace("{repo}",REPO);
  return t.promptTemplate.replace("{repo}",REPO).replace("{dir}",function(){return dir;});
}
function setText(sel,val){
  var el=document.querySelector(sel);
  if(el)el.textContent=val;
}
function render(){
  var t=COPY[lang];
  document.documentElement.lang=lang;
  document.title=t.title;
  setText('[data-i18n="heading"]',t.heading);
  setText('[data-i18n="lede"]',t.lede);
  setText('[data-i18n="folderLabel"]',t.folderLabel);
  setText('[data-i18n="promptHeading"]',t.promptHeading);
  setText('[data-i18n="dragHint"]',t.dragHint);
  setText('[data-i18n="note"]',t.note);
  setText('[data-action="lang"]',t.toggle);
  setText('[data-role="dir"]',dir===null?t.folderUnknown:dir);
  setText('[data-role="prompt"]',promptFor(t));
  var btns=document.querySelectorAll("[data-copy]");
  for(var i=0;i<btns.length;i++)btns[i].textContent=t.copy;
}
function fallbackCopy(text){
  var ta=document.createElement("textarea");
  ta.value=text;
  ta.setAttribute("readonly","");
  ta.style.position="fixed";
  ta.style.opacity="0";
  document.body.appendChild(ta);
  ta.select();
  try{document.execCommand("copy");}catch(e){}
  document.body.removeChild(ta);
}
function copyRole(role,btn){
  var target=document.querySelector('[data-role="'+role+'"]');
  if(!target)return;
  var text=target.textContent||"";
  var done=function(){
    btn.textContent=COPY[lang].copied;
    setTimeout(function(){btn.textContent=COPY[lang].copy;},1500);
  };
  if(typeof navigator!=="undefined"&&navigator.clipboard&&navigator.clipboard.writeText){
    navigator.clipboard.writeText(text).then(done,function(){fallbackCopy(text);done();});
  }else{
    fallbackCopy(text);
    done();
  }
}
var langBtn=document.querySelector('[data-action="lang"]');
if(langBtn)langBtn.addEventListener("click",function(){
  if(COPY.zh&&COPY.en){lang=lang==="zh"?"en":"zh";render();}
});
var copyBtns=document.querySelectorAll("[data-copy]");
for(var i=0;i<copyBtns.length;i++){
  (function(btn){
    btn.addEventListener("click",function(){copyRole(btn.getAttribute("data-copy"),btn);});
  })(copyBtns[i]);
}
render();
})();`;
}

export function entryPageHtml(lang?: Lang): string {
  const initial: Lang = lang === "en" ? "en" : "zh";
  const t = COPY[initial];
  const toggleButton = lang === "en" ? "" : `<button type="button" data-action="lang">${t.toggle}</button>`;
  const defaultPrompt = t.promptFallback.replace("{repo}", REPO);
  return `<!doctype html>
<html lang="${initial}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>${t.title}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
  <div class="top">
    <div>
      <h1 data-i18n="heading">${t.heading}</h1>
      <p data-i18n="lede">${t.lede}</p>
    </div>
    ${toggleButton}
  </div>
  <div class="path">
    <span data-i18n="folderLabel">${t.folderLabel}</span>
    <code data-role="dir">${t.folderUnknown}</code>
  </div>
  <section>
    <h2 data-i18n="promptHeading">${t.promptHeading}</h2>
    <p data-i18n="dragHint">${t.dragHint}</p>
    <div class="code-row">
      <pre data-role="prompt">${defaultPrompt}</pre>
      <button type="button" data-copy="prompt">${t.copy}</button>
    </div>
  </section>
  <footer data-i18n="note">${t.note}</footer>
</main>
<script>${scriptFor(lang)}</script>
</body>
</html>
`;
}
