import type { Lang } from "../src/lang.ts";
import { escapeHtml } from "../src/workbench/html.ts";

export interface Intro {
  title: string;
  tagline: string;
}

export function readIntro(markdown: string): Intro {
  const match = /^# ([^\r\n]+)\r?\n\r?\n([^\r\n]+)/m.exec(markdown);
  if (!match?.[1] || !match[2]) throw new Error("Expected a README heading and an introductory sentence");
  return { title: match[1], tagline: match[2] };
}

export function overview(lang: Lang, chat: string, intro?: Intro): string {
  const [docs, messages, minutes] = lang === "zh" ? ["云文档", "聊天附件", "妙记录音"] : ["Docs", "Chat files", "Minutes"];
  const wave = [8, 24, 43, 27, 12, 34, 20, 8, 16, 38, 46, 19, 31, 11, 7, 14, 28, 17, 6];
  const header = intro ? `<header><h1>${escapeHtml(intro.title)}</h1><p>${escapeHtml(intro.tagline)}</p></header>` : "";
  return `<!doctype html><html lang="${lang}"><meta charset="utf-8"><style>
* { box-sizing:border-box }
body { margin:0; color:#101b32; font:600 22px system-ui,"PingFang SC","Microsoft YaHei",sans-serif;
  background:radial-gradient(ellipse at 98% 127%,#81a8fc 0%,transparent 64%),linear-gradient(120deg,#fbfcff,#d6e6ff); overflow:hidden }
header { text-align:center; height:143px; padding:36px 34px 0 }
h1 { margin:0; font-size:42px; line-height:1.3 }
p { margin:12px 0 0; color:#3b5074; font-size:21px; font-weight:500 }
main { position:relative; width:1280px; height:550px }
header + main { transform:scale(.91); transform-origin:top center }
main:before { content:""; position:absolute; inset:211px -500px -490px -230px; border:2px solid #ffffff90;
  border-radius:50%; background:linear-gradient(#ffffff60,transparent 40%); transform:rotate(-14deg);
  box-shadow:0 -41px 0 #ffffff28,0 -82px 0 #ffffff30,0 -123px 0 #ffffff28 }
img { position:absolute; right:46px; width:748px; top:41px; border-radius:17px; outline:1px solid #16367522;
  box-shadow:0 2px 4px #162c5314,0 16px 42px #22417b33,0 50px 44px -33px #2c4d9344 }
aside { position:absolute; top:75px; left:56px; width:384px; height:380px; transform:rotate(-6deg) }
aside:before { content:""; position:absolute; inset:118px 17px 0; border-radius:25px; background:linear-gradient(120deg,#5086ff,#0533b2);
  box-shadow:0 43px 36px -15px #15398770,0 20px 16px -12px #14388450 }
section { position:absolute; width:182px; height:207px; padding:18px; border-radius:14px; color:#233858;
  background:linear-gradient(160deg,#fff,#f1f5ff); box-shadow:0 0 0 1px #143e8317,0 4px 12px #12244a21 }
.doc { top:6px; right:37px; transform:rotate(10deg) }
.doc:after { content:""; display:block; margin-top:16px; height:54px; background:repeating-linear-gradient(#b1c8ff 0 4px,transparent 4px 15px) }
.chat { top:44px; left:14px; transform:rotate(-7deg) }
.chat:after { content:""; display:block; margin-top:15px; height:73px; border-radius:7px;
  background:radial-gradient(circle at 75% 28%,white 7%,transparent 8%),linear-gradient(145deg,transparent 47%,#527ef8 48%),
    linear-gradient(39deg,#80b2ff 42%,#d8e7ff 43%) }
.audio { top:96px; right:12px; transform:rotate(9deg) }
.wave { height:70px; display:flex; gap:3px; align-items:center }
i { width:4px; border-radius:3px; background:#2f5bff }
footer { position:absolute; inset:164px 0 0; padding:96px 0 0 39px; color:white; font:700 46px "Helvetica Neue",Arial,sans-serif; letter-spacing:-1.9px;
  background:linear-gradient(157deg,#accaffed,#3e76ffef 32%,#1748eff5 65%,#0d32c1);
  border-radius:22px; box-shadow:inset 0 0 0 2px #ffffff57,inset 0 5px 22px #ffffff21; backdrop-filter:blur(6px);
  clip-path:path("M0 20 Q0 0 20 0 H140 Q150 0 157 7 L173 22 Q179 28 190 28 H363 Q384 28 384 49 L374 194 Q373 216 352 216 H32 Q11 216 10 195 Z") }
footer:before,footer:after { content:""; position:absolute; top:65px; left:42px; width:34px; height:6px; background:white; border-radius:6px }
footer:after { top:78px; width:22px; opacity:.68 }
</style><body>${header}<main>
<aside>
<section class="doc">${docs}</section><section class="chat">${messages}</section>
<section class="audio">${minutes}<div class="wave">${wave.map((n) => `<i style="height:${n}px"></i>`).join("")}</div></section>
<footer>Larkive</footer>
</aside>
<img alt="" src="data:image/png;base64,${chat}">
</main></body></html>`;
}
