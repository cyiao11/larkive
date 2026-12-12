import assert from "node:assert/strict";
import { test } from "node:test";
import { markdownToText, renderMarkdown } from "../src/workbench/markdown.ts";
import { T } from "../src/workbench/text.ts";

const md = (source: string, resolveImage?: (src: string) => string | undefined): string => renderMarkdown(source, { resolveImage }).text;

// Every "<" in the output opens a well-formed tag the renderer chose, with
// only double-quoted attributes, no event handlers, and http(s), mailto or
// relative URLs. Archive text is left with no raw < > or ".
function assertSafe(out: string): void {
  const text = out.replace(/<\/?([a-z][a-z0-9]*)((?:\s[a-z-]+(?:="[^"<>]*")?)*)>/g, (_, name: string, attrs: string) => {
    assert.ok(ALLOWED.has(name), `unexpected <${name}> in ${out}`);
    for (const [, attr = "", value = ""] of attrs.matchAll(/\s([a-z-]+)(?:="([^"]*)")?/g)) {
      assert.doesNotMatch(attr, /^on/, out);
      if (attr === "href" || attr === "src") assert.match(value.replace(/&amp;/g, "&"), /^(?:https?:|mailto:|[^:]*$)/i, out);
    }
    return "";
  });
  assert.doesNotMatch(text, /[<>"]/, out);
}
const ALLOWED = new Set(
  "p h1 h2 h3 h4 h5 h6 strong em del code pre a img br hr ul ol li input blockquote table colgroup col thead tbody tr th td div span figure".split(" "),
);

test("paragraphs, emphasis, strike, inline code", () => {
  assert.equal(md("one\n\ntwo"), "<p>one</p><p>two</p>");
  assert.equal(md("a **b** *c* ~~d~~ `e*f`"), "<p>a <strong>b</strong> <em>c</em> <del>d</del> <code>e*f</code></p>");
  assert.equal(md("**bold *and italic***"), "<p><strong>bold <em>and italic</em></strong></p>");
  assert.equal(md("2 * 3 * 4 and ~single~"), "<p>2 * 3 * 4 and ~single~</p>");
  assert.equal(md("line one\nline two"), "<p>line one<br>line two</p>");
  assert.equal(md("a<br/>b"), "<p>a<br>b</p>");
  assert.equal(md("\\*not em\\* &amp; &lt;b&gt;"), "<p>*not em* &amp; &lt;b&gt;</p>");
});

test("headings get stable deduplicated ids", () => {
  assert.equal(md("# Hello World\n## Hello World\n### 会议 纪要!"), '<h1 id="hello-world">Hello World</h1><h2 id="hello-world-1">Hello World</h2><h3 id="会议-纪要">会议 纪要!</h3>');
  assert.equal(md("#nohash"), "<p>#nohash</p>");
  assert.equal(md("<title>Demo Doc</title>\n# Demo Doc"), '<h1 class="md-title" id="demo-doc">Demo Doc</h1><h1 id="demo-doc-1">Demo Doc</h1>');
});

test("bullet lists nest by 2 or 4 spaces", () => {
  assert.equal(md("- a\n  - b\n    - c\n- d"), "<ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li><li>d</li></ul>");
  assert.equal(md("- a\n    - b\n- c"), "<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>");
  assert.equal(md("- a\n\n- b\n\nafter"), "<ul><li>a</li><li>b</li></ul><p>after</p>");
  assert.equal(md("1. one\n2. two\n- bullet"), "<ol><li>one</li><li>two</li></ol><ul><li>bullet</li></ul>");
  assert.equal(md("3. three\n4. four"), '<ol start="3"><li>three</li><li>four</li></ol>');
  assert.equal(md("- a\n  more text"), "<ul><li>a<br>more text</li></ul>");
});

test("task items", () => {
  assert.equal(
    md("- [ ] todo\n- [x] done"),
    '<ul><li class="md-task"><input type="checkbox" disabled> todo</li><li class="md-task"><input type="checkbox" disabled checked> done</li></ul>',
  );
});

test("quotes, rules, fenced code", () => {
  assert.equal(md("> quoted **bold**\n> - item"), "<blockquote><p>quoted <strong>bold</strong></p><ul><li>item</li></ul></blockquote>");
  assert.equal(md("a\n\n---\n\nb"), "<p>a</p><hr><p>b</p>");
  assert.equal(md("```ts\nconst a = 1 < 2;\n**not bold**\n```"), '<pre class="md-code"><code class="md-lang-ts">const a = 1 &lt; 2;\n**not bold**</code></pre>');
  assert.equal(md("~~~\nunclosed <b>"), '<pre class="md-code"><code>unclosed &lt;b&gt;</code></pre>');
});

test("pipe tables with alignment", () => {
  assert.equal(
    md("| a | b |\n| :-- | --: |\n| 1 | **2** |\n| 3 |"),
    '<table class="md-table"><thead><tr><th class="md-align-left">a</th><th class="md-align-right">b</th></tr></thead>' +
      '<tbody><tr><td class="md-align-left">1</td><td class="md-align-right"><strong>2</strong></td></tr><tr><td class="md-align-left">3</td><td class="md-align-right"></td></tr></tbody></table>',
  );
});

test("links: safe schemes only, external ones open in a new tab", () => {
  assert.equal(md("[site](https://example.com/a?b=1&c=2)"), '<p><a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noreferrer noopener">site</a></p>');
  assert.equal(md("[mail](mailto:demo@example.com)"), '<p><a href="mailto:demo@example.com" target="_blank" rel="noreferrer noopener">mail</a></p>');
  assert.equal(md("[sec](#intro) [doc](../docs/x.md)"), '<p><a href="#intro">sec</a> <a href="../docs/x.md">doc</a></p>');
  assert.equal(md("see https://example.com/x, then"), '<p>see <a href="https://example.com/x" target="_blank" rel="noreferrer noopener">https://example.com/x</a>, then</p>');
  assert.equal(md("<https://example.com>"), '<p><a href="https://example.com" target="_blank" rel="noreferrer noopener">https://example.com</a></p>');
  assert.equal(md("[wiki](https://example.com/Foo_(bar))"), '<p><a href="https://example.com/Foo_(bar)" target="_blank" rel="noreferrer noopener">wiki</a></p>');
  assert.equal(md("[a [b] c](https://example.com)"), "<p>[a [b] c](" + '<a href="https://example.com" target="_blank" rel="noreferrer noopener">https://example.com</a>)</p>');
});

test("images never load remotely", () => {
  const remote = md("![a cat](https://example.com/cat.png)");
  assert.equal(
    remote,
    `<p><a class="md-img-remote" href="https://example.com/cat.png" target="_blank" rel="noreferrer noopener"><span class="md-img-label">${T.mdRemoteImage}</span> <span class="md-img-alt">a cat</span></a></p>`,
  );
  assert.doesNotMatch(md("![x](//example.com/a.png)"), /<img/);
  assert.equal(md("![local](media/a.png)", (src) => `/media/${src}`), '<p><img class="md-img" src="/media/media/a.png" alt="local" loading="lazy"></p>');
  const placeholder = `<p><span class="md-img-remote"><span class="md-img-label">${T.mdRemoteImage}</span> <span class="md-img-alt">local</span></span></p>`;
  assert.equal(md("![local](media/a.png)"), placeholder);
  assert.equal(md("![local](media/a.png)", () => undefined), placeholder);
  // A resolver may only hand back a same-origin path.
  assert.equal(md("![local](media/a.png)", () => "https://example.com/a.png"), placeholder);
  assert.equal(md("![local](data:image/png;base64,AAAA)", () => "/never"), placeholder);
});

test("Feishu tags: callout, grid columns, figure, cite, readonly block", () => {
  assert.equal(md('<callout emoji="bulb">\n**tip** text\n</callout>'), '<div class="md-callout" data-emoji="bulb"><p><strong>tip</strong> text</p></div>');
  assert.equal(
    md('<grid>\n<column width-ratio="30">\nleft\n</column>\n<column width-ratio="70">\nright\n</column>\n</grid>'),
    '<div class="md-grid"><div class="md-column" style="flex-grow:30"><p>left</p></div><div class="md-column" style="flex-grow:70"><p>right</p></div></div>',
  );
  assert.equal(md('<column width-ratio="50;color:red">x</column>'), '<div class="md-column"><p>x</p></div>');
  assert.equal(md('<figure view-type="card">\ninside\n</figure>'), '<figure class="md-figure" data-view-type="card"><p>inside</p></figure>');
  assert.equal(md("<cite>\nsaid\n</cite>"), '<div class="md-cite"><p>said</p></div>');
  assert.equal(md('<readonly-block type="okr" token="demo_tok">\n- goal\n</readonly-block>'), '<div class="md-readonly" data-type="okr"><ul><li>goal</li></ul></div>');
  assert.equal(md("<callout>one line</callout>\nafter"), '<div class="md-callout"><p>one line</p></div><p>after</p>');
});

test("nesting: a list inside a callout inside a grid column", () => {
  const out = md('<grid>\n<column width-ratio="50">\n<callout emoji="star">\n- outer\n  - **inner**\n</callout>\n</column>\n</grid>');
  assert.equal(
    out,
    '<div class="md-grid"><div class="md-column" style="flex-grow:50"><div class="md-callout" data-emoji="star"><ul><li>outer<ul><li><strong>inner</strong></li></ul></li></ul></div></div></div>',
  );
  assert.equal(md("<callout>\n<callout>\nin\n</callout>\nout\n</callout>"), '<div class="md-callout"><div class="md-callout"><p>in</p></div><p>out</p></div>');
});

test("placeholders for content the export did not keep", () => {
  assert.equal(md('<sheet sheet-id="demo_s" token="demo_t"/>'), `<p><span class="md-sheet">${T.mdEmbeddedSheet}</span></p>`);
  assert.equal(
    md('<source name="report.pdf" size="2048" token="demo_t"/>'),
    `<p><span class="md-attachment">${T.mdAttachment} <span class="md-attachment-name">report.pdf</span> <span class="md-attachment-size">2.0 KB</span></span></p>`,
  );
  assert.equal(md('<img name="demo_img" alt="chart"/>'), `<p><span class="md-img-remote"><span class="md-img-label">${T.mdRemoteImage}</span> <span class="md-img-alt">chart</span></span></p>`);
});

test("raw HTML tables keep structure and only numeric spans", () => {
  const out = md('<table>\n<colgroup><col width="100"/><col/></colgroup>\n<tr><td colspan="2" style="x" onclick="y">**a**</td></tr>\n<tr>\n<td rowspan="x">\n- b\n</td>\n</tr>\n</table>');
  assert.equal(
    out,
    '<table class="md-table"><colgroup><col><col></colgroup><tr><td colspan="2"><strong>a</strong></td></tr><tr><td><ul><li>b</li></ul></td></tr></table>',
  );
});

test("XSS attempts render as inert text", () => {
  const cases = [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    '<a href="javascript:alert(1)">x</a>',
    "[click](javascript:alert(1))",
    "[click](JaVa\tScRiPt:alert(1))",
    "[click]( javascript:alert(1))",
    "[click](&#106;avascript:alert(1))",
    "[click](data:text/html,<script>alert(1)</script>)",
    '[x](https://example.com/"onmouseover="alert(1))',
    '![x"onerror="alert(1)](https://example.com/a.png)',
    '<callout emoji="x&quot; onload=&quot;alert(1)">hi</callout>',
    '<callout emoji="bulb"><script>alert(1)',
    "<div><iframe src=//evil>",
    "<grid>\n<column>\nunclosed",
    "`<script>`",
  ];
  for (const source of cases) {
    const out = md(source);
    assertSafe(out);
  }
  assert.equal(md("[click](javascript:alert(1))"), "<p>click</p>");
  assert.equal(md("<script>alert(1)</script>"), "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>");
  assert.match(md('[x](https://example.com/"onmouseover="alert(1))'), /href="https:\/\/example\.com\/&quot;onmouseover=&quot;alert\(1\)"/);
  assert.equal(md('<callout emoji="x&quot; onload=&quot;y">hi</callout>'), '<div class="md-callout" data-emoji="x&quot; onload=&quot;y"><p>hi</p></div>');
});

test("markdownToText drops syntax and keeps words", () => {
  const text = markdownToText(
    [
      "<title>Plan</title>",
      "# Heading **one**",
      "Some *em* and [a link](https://example.com/hidden) and `code`.",
      "- [x] task done",
      "  - nested ~~gone~~",
      "| h1 | h2 |",
      "| --- | --- |",
      "| c1 | c2 |",
      '<callout emoji="bulb">',
      "inside callout",
      "</callout>",
      '<source name="notes.docx" size="10"/>',
      "![diagram](https://example.com/d.png)",
      "---",
      "<script>x</script>",
    ].join("\n"),
  );
  assert.equal(
    text,
    ["Plan", "Heading one", "Some em and a link and code.", "task done", "nested gone", "h1 h2", "c1 c2", "inside callout", "notes.docx", "diagram", "<script>x</script>"].join("\n"),
  );
});

test("a 100 KB document renders in linear time", () => {
  const section = [
    "## Section **title**",
    "Paragraph with *em*, `code`, [link](https://example.com) and https://example.com/bare.",
    "- item one",
    "  - nested [ ] two",
    "    - deeper ~~three~~",
    "| a | b |",
    "| - | - |",
    "| 1 | 2 |",
    '<callout emoji="bulb">',
    "> quoted",
    "</callout>",
    "",
  ].join("\n");
  const doc = section.repeat(Math.ceil(100_000 / section.length));
  // Pathological input: unmatched markers and unclosed tags everywhere.
  const hostile = "*[`<callout>**~~![](".repeat(5_000) + "\n" + "- ".repeat(5_000) + "\n" + "<grid>\n".repeat(3_000);
  for (const source of [doc, hostile]) {
    renderMarkdown(source);
    // The fastest of three runs, so a busy machine (tests run in parallel) does not fail it.
    let ms = Infinity;
    for (let run = 0; run < 3; run++) {
      const start = performance.now();
      renderMarkdown(source);
      markdownToText(source);
      ms = Math.min(ms, performance.now() - start);
    }
    assert.ok(ms < 500, `${source.length} chars took ${ms.toFixed(1)} ms`);
  }
});
