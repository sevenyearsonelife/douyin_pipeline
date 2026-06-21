const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildIndexMarkdown,
  buildVideoMarkdown,
  cleanSegmentedText,
  deriveAuthorNameFromCandidates,
  fallbackSegmentText,
  runWithConcurrency,
  sanitizeName,
  uniqueMarkdownPath
} = require("../scripts/douyin-pipeline.js");

test("sanitizeName removes filesystem-unsafe characters and keeps topic text", () => {
  assert.equal(
    sanitizeName(' 示例博主/#AI #科技: 2026? "机会" ', "fallback"),
    "示例博主_AI 科技_ 2026_ _机会_"
  );
});

test("sanitizeName returns fallback when input has no usable characters", () => {
  assert.equal(sanitizeName("///###***", "fallback"), "fallback");
});

test("uniqueMarkdownPath appends a stable numeric suffix for duplicate filenames", () => {
  const existing = new Set(["视频标题.md", "视频标题-2.md"]);

  assert.equal(
    uniqueMarkdownPath("/tmp/out", "视频标题", existing),
    "/tmp/out/视频标题-3.md"
  );
});

test("deriveAuthorNameFromCandidates removes Douyin homepage suffixes", () => {
  assert.equal(
    deriveAuthorNameFromCandidates(["示例博主的抖音 - 抖音", "示例博主的主页 - 抖音"]),
    "示例博主"
  );
});

test("buildIndexMarkdown renders video link, title link, and write time table", () => {
  const markdown = buildIndexMarkdown([
    {
      url: "https://www.douyin.com/video/123",
      title: "标题 A",
      file: "标题 A.md",
      writtenAt: "2026-06-21 16:00:00"
    }
  ]);

  assert.match(markdown, /\| 视频链接 \| 标题 \| 写入时间 \|/);
  assert.match(markdown, /\| https:\/\/www\.douyin\.com\/video\/123 \| \[标题 A\]\(%E6%A0%87%E9%A2%98%20A\.md\) \| 2026-06-21 16:00:00 \|/);
});

test("fallbackSegmentText creates readable paragraphs from long transcript text", () => {
  const text = "第一句。第二句。第三句。第四句。第五句。";
  const segmented = fallbackSegmentText(text, 8);

  assert.match(segmented, /第一句。第二句。\n\n第三句。第四句。/);
});

test("buildVideoMarkdown starts with video link and index link before body", () => {
  const markdown = buildVideoMarkdown({
    url: "https://www.douyin.com/video/123",
    text: "第一段。\n\n第二段。"
  });

  assert.match(markdown, /^视频链接：https:\/\/www\.douyin\.com\/video\/123  \n索引文档：\[index\.md\]\(index\.md\)\n\n第一段。/);
});

test("cleanSegmentedText removes model preface and markdown separator", () => {
  const cleaned = cleanSegmentedText("以下是按语义分段后的正文：\n\n---\n\n第一段。\n\n第二段。");

  assert.equal(cleaned, "第一段。\n\n第二段。");
});

test("runWithConcurrency limits parallel workers and preserves result order", async () => {
  let active = 0;
  let maxActive = 0;
  const results = await runWithConcurrency([1, 2, 3, 4], 2, async item => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active -= 1;
    return item * 10;
  });

  assert.equal(maxActive, 2);
  assert.deepEqual(results, [10, 20, 30, 40]);
});
