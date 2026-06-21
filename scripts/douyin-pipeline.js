#!/usr/bin/env node

const fs = require("fs");
const https = require("https");
const path = require("path");
const readline = require("readline");
const { spawn } = require("child_process");

const args = process.argv.slice(2);
const DEFAULT_OUTPUT_ROOT = "/Users/linus/Desktop/2025/newborn/douyin_output";

function getArg(name, defaultValue = null) {
  const prefix = `--${name}=`;
  const found = args.find(arg => arg.startsWith(prefix));
  return found ? found.slice(prefix.length) : defaultValue;
}

function getFlagAsBoolean(name, defaultValue = false) {
  return String(getArg(name, String(defaultValue))).toLowerCase() === "true";
}

function getFlagAsNumber(name, defaultValue) {
  const value = Number(getArg(name, defaultValue));
  return Number.isFinite(value) && value > 0 ? value : defaultValue;
}

const accountHomepageUrl = args.find(arg => !arg.startsWith("--"));

const config = {
  limit: getFlagAsNumber("limit", 0),
  maxScrollRounds: getFlagAsNumber("maxScrollRounds", 80),
  initialWaitMs: getFlagAsNumber("initialWaitMs", 5000),
  delayMs: getFlagAsNumber("delayMs", 1200),
  stableRoundsToStop: getFlagAsNumber("stableRoundsToStop", 6),
  concurrency: getFlagAsNumber("concurrency", 3),
  outputRoot: path.resolve(getArg("outputRoot", DEFAULT_OUTPUT_ROOT)),
  profileDir: path.resolve(getArg("profileDir", path.join(__dirname, "..", ".douyin-browser-profile"))),
  python: getArg("python", "python3"),
  model: getArg("model", "fun-asr"),
  semanticSegment: getFlagAsBoolean("semanticSegment", true),
  segmentModel: getArg("segmentModel", "qwen-plus"),
  headless: getFlagAsBoolean("headless", false),
  continueOnError: getFlagAsBoolean("continueOnError", true),
  viewportWidth: getFlagAsNumber("viewportWidth", 1400),
  viewportHeight: getFlagAsNumber("viewportHeight", 900)
};

function printUsageAndExit() {
  console.error(`
Usage:
  node scripts/douyin-pipeline.js <Douyin account homepage URL> --limit=<count> [options]

Example:
  node scripts/douyin-pipeline.js "https://www.douyin.com/user/MS4wLjABAAAA..." --limit=10

Options:
  --limit=10
  --outputRoot=/Users/linus/Desktop/2025/newborn/douyin_output
  --profileDir=.douyin-browser-profile
  --headless=false
  --continueOnError=true
  --model=fun-asr
  --semanticSegment=true
  --segmentModel=qwen-plus
  --python=python3
  --concurrency=3
  --maxScrollRounds=80
  --initialWaitMs=5000
  --delayMs=1200
  --stableRoundsToStop=6

Notes:
  - This collects visible public /video/{id} page URLs from a Douyin account homepage.
  - It does not download videos, extract media files, bypass login, captcha, privacy settings, or rate limits.
  - Transcription requires yt-dlp, dashscope, and DASHSCOPE_API_KEY.
  - Semantic segmentation uses DashScope OpenAI-compatible chat completions and falls back to local punctuation segmentation.
`);
  process.exit(1);
}

function validateDouyinHomepageUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (!/(^|\.)douyin\.com$/.test(url.hostname) || !url.pathname.startsWith("/user/")) {
      throw new Error("URL must look like https://www.douyin.com/user/...");
    }
    return url.href;
  } catch {
    console.error("Invalid Douyin account homepage URL.");
    console.error("Expected format: https://www.douyin.com/user/...");
    process.exit(1);
  }
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => {
    rl.question(question, answer => {
      rl.close();
      resolve(answer);
    });
  });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function sanitizeName(input, fallback = "untitled") {
  const cleaned = String(input || "")
    .replace(/#/g, "")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .trim();
  return /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : fallback;
}

function uniqueMarkdownPath(outputDir, baseName, existing = new Set()) {
  const safeBase = sanitizeName(baseName, "douyin-video");
  let filename = `${safeBase}.md`;
  let index = 2;
  while (existing.has(filename) || fs.existsSync(path.join(outputDir, filename))) {
    filename = `${safeBase}-${index}.md`;
    index += 1;
  }
  existing.add(filename);
  return path.join(outputDir, filename);
}

function formatLocalTimestamp(date = new Date()) {
  const pad = value => String(value).padStart(2, "0");
  return [
    date.getFullYear(),
    "-",
    pad(date.getMonth() + 1),
    "-",
    pad(date.getDate()),
    " ",
    pad(date.getHours()),
    ":",
    pad(date.getMinutes()),
    ":",
    pad(date.getSeconds())
  ].join("");
}

function buildIndexMarkdown(entries) {
  const lines = [
    "| 视频链接 | 标题 | 写入时间 |",
    "| --- | --- | --- |"
  ];

  for (const entry of entries) {
    const title = String(entry.title || entry.file || "未命名视频").replace(/\|/g, "\\|");
    const file = encodeURI(entry.file);
    lines.push(`| ${entry.url} | [${title}](${file}) | ${entry.writtenAt} |`);
  }

  return lines.join("\n") + "\n";
}

function fallbackSegmentText(text, maxParagraphChars = 360) {
  const normalized = String(text || "")
    .replace(/[ \t]*[\r\n]+[ \t]*/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  if (!normalized) return "";

  const sentences = normalized.match(/[^。！？!?；;]+[。！？!?；;]?/g) || [normalized];
  const paragraphs = [];
  let current = "";

  for (const sentence of sentences.map(item => item.trim()).filter(Boolean)) {
    if (current && current.length + sentence.length > maxParagraphChars) {
      paragraphs.push(current);
      current = sentence;
    } else {
      current += sentence;
    }
  }

  if (current) paragraphs.push(current);
  return paragraphs.join("\n\n");
}

function buildVideoMarkdown({ url, text, indexFile = "index.md" }) {
  return [
    "视频链接：" + url + "  ",
    "索引文档：[index.md](" + encodeURI(indexFile) + ")",
    "",
    text || "(未识别到语音内容)"
  ].join("\n") + "\n";
}

function cleanSegmentedText(text) {
  const normalized = String(text || "").trim();
  if (!normalized) return "";

  const paragraphs = normalized.split(/\n{2,}/).map(item => item.trim()).filter(Boolean);
  if (paragraphs.length > 1 && /^(以下|下面|已按|根据|这是|整理后|分段后)/.test(paragraphs[0])) {
    paragraphs.shift();
  }
  while (paragraphs[0] && /^[-—_]{3,}$/.test(paragraphs[0])) {
    paragraphs.shift();
  }
  return paragraphs.join("\n\n").trim();
}

async function runWithConcurrency(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, items.length || 1));
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await worker(items[currentIndex], currentIndex);
    }
  }

  await Promise.all(Array.from({ length: limit }, runWorker));
  return results;
}

function requestJson(url, payload, headers) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const body = JSON.stringify(payload);
    const req = https.request(
      {
        method: "POST",
        hostname: parsed.hostname,
        path: parsed.pathname,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          ...headers
        }
      },
      res => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { data += chunk; });
        res.on("end", () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error("HTTP " + res.statusCode + ": " + data.slice(0, 500)));
            return;
          }
          try {
            resolve(JSON.parse(data));
          } catch (error) {
            reject(error);
          }
        });
      }
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

async function semanticSegmentText(text) {
  const raw = String(text || "").trim();
  if (!raw) return "";
  if (!config.semanticSegment) return fallbackSegmentText(raw);

  const apiKey = process.env.DASHSCOPE_API_KEY;
  if (!apiKey) return fallbackSegmentText(raw);

  try {
    const response = await requestJson(
      "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
      {
        model: config.segmentModel,
        temperature: 0.2,
        messages: [
          {
            role: "system",
            content: "你是中文口播文案整理助手。严格保持作者原意和原话顺序。你的主要任务只是在合适的语义边界插入段落空行，方便阅读。除明显ASR错别字、明显误识别词和基础标点/空白外，不得改写、润色、扩写、总结、删减、替换表达，不得添加标题、说明、列表、横线或任何前后缀。输出只能是处理后的正文，段落之间用一个空行分隔。"
          },
          {
            role: "user",
            content: "请仅对下面这段抖音视频文案做段落优化。严格保留作者原话，只插入段落空行，并修正明显ASR错别字或误识别词。不要添加任何说明。\n\n" + raw
          }
        ]
      },
      { Authorization: "Bearer " + apiKey }
    );

    const segmented = response && response.choices && response.choices[0] && response.choices[0].message && response.choices[0].message.content;
    return segmented && segmented.trim() ? cleanSegmentedText(segmented) : fallbackSegmentText(raw);
  } catch (error) {
    console.log("  Semantic segmentation fallback: " + error.message);
    return fallbackSegmentText(raw);
  }
}

function deriveAuthorNameFromCandidates(candidates) {
  for (const raw of candidates) {
    const value = String(raw || "")
      .replace(/的主页.*$/, "")
      .replace(/[\-_ ]?抖音.*$/, "")
      .replace(/主页.*$/, "")
      .replace(/的$/, "")
      .trim();
    const safe = sanitizeName(value, "");
    if (safe && safe.length <= 40 && !/^抖音$/.test(safe)) return safe;
  }
  return "douyin-account";
}

function cleanTitle(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^置顶\s*/, "")
    .replace(/^(?:\d+(?:\.\d+)?万?|\d+)\s+/, "")
    .trim();
}

function normalizeVideoUrl(rawHref) {
  try {
    const url = new URL(rawHref, "https://www.douyin.com");
    const clean = `${url.origin}${url.pathname}`
      .replace(/\/$/, "")
      .replace(/^http:\/\//, "https://");
    return /^https:\/\/(?:www\.)?douyin\.com\/video\/\d+$/.test(clean) ? clean : null;
  } catch {
    return null;
  }
}

async function collectVisibleDouyinItems(page) {
  return await page.$$eval("a[href]", links => {
    function isVisibleElement(element) {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return (
        rect.width > 1 &&
        rect.height > 1 &&
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < window.innerHeight &&
        rect.left < window.innerWidth &&
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity) !== 0
      );
    }

    function normalize(rawHref) {
      try {
        const url = new URL(rawHref, location.origin);
        const clean = `${url.origin}${url.pathname}`
          .replace(/\/$/, "")
          .replace(/^http:\/\//, "https://");
        return /^https:\/\/(?:www\.)?douyin\.com\/video\/\d+$/.test(clean) ? clean : null;
      } catch {
        return null;
      }
    }

    const seen = new Set();
    return links
      .filter(link => isVisibleElement(link))
      .map(link => ({
        url: normalize(link.getAttribute("href")),
        title: (link.innerText || link.textContent || "").replace(/\s+/g, " ").trim()
      }))
      .filter(item => item.url)
      .filter(item => {
        if (seen.has(item.url)) return false;
        seen.add(item.url);
        return true;
      });
  });
}

async function getPageHeight(page) {
  return await page.evaluate(() => {
    const scrollables = [document.documentElement, document.body, ...document.querySelectorAll("body *")];
    return Math.max(...scrollables.map(element => element.scrollHeight || 0));
  });
}

async function scrollDown(page) {
  await page.evaluate(() => {
    const scrollables = [document.documentElement, document.body, ...document.querySelectorAll("body *")]
      .filter(element => element.scrollHeight > element.clientHeight + 50)
      .sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight));

    const target = scrollables[0];
    if (target) {
      target.scrollBy({ top: Math.max(target.clientHeight * 0.85, 600), behavior: "smooth" });
    } else {
      window.scrollBy({ top: Math.max(window.innerHeight * 0.85, 600), behavior: "smooth" });
    }
  });
}

function appendUnique(targetItems, itemsToAdd) {
  const seen = new Set(targetItems.map(item => item.url));
  for (const item of itemsToAdd) {
    if (!seen.has(item.url)) {
      targetItems.push({ url: item.url, title: cleanTitle(item.title) });
      seen.add(item.url);
    }
  }
}

async function extractAuthorName(page) {
  const candidates = await page.evaluate(() => {
    const values = [];
    const title = document.title || "";
    const ogTitle = document.querySelector('meta[property="og:title"]')?.content || "";
    const description = document.querySelector('meta[name="description"]')?.content || "";
    values.push(title, ogTitle, description);
    for (const selector of ["h1", "[data-e2e='user-title']", "[class*='user'] [class*='name']"]) {
      for (const node of document.querySelectorAll(selector)) {
        values.push(node.textContent || "");
      }
    }
    return values;
  });

  return deriveAuthorNameFromCandidates(candidates);
}

async function collectAccountVideos(page, limit) {
  let lastHeight = 0;
  let lastCount = 0;
  let stableRounds = 0;
  let items = [];

  for (let round = 1; round <= config.maxScrollRounds; round += 1) {
    appendUnique(items, await collectVisibleDouyinItems(page));

    const currentHeight = await getPageHeight(page);
    const currentCount = items.length;
    console.log(`Round ${round}: collected ${currentCount} URL(s), page height ${currentHeight}`);

    if (limit > 0 && currentCount >= limit) break;

    if (currentHeight === lastHeight && currentCount === lastCount) {
      stableRounds += 1;
    } else {
      stableRounds = 0;
    }

    lastHeight = currentHeight;
    lastCount = currentCount;

    if (stableRounds >= config.stableRoundsToStop) break;

    await scrollDown(page);
    await sleep(config.delayMs);
  }

  return limit > 0 ? items.slice(0, limit) : items;
}

function transcribeItem(item) {
  const scriptPath = path.join(__dirname, "transcribe.py");
  return new Promise((resolve, reject) => {
    const child = spawn(config.python, [scriptPath, item.url, "--json", "--model", config.model], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) {
        reject(new Error((stderr || stdout || "exit code " + code).trim()));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(error);
      }
    });
  });
}

function writeMarkdown(outputDir, item, transcript, existingNames) {
  const title = transcript.title || item.title || item.url.match(/\/video\/(\d+)/)?.[1] || "douyin-video";
  const mdPath = uniqueMarkdownPath(outputDir, title, existingNames);
  fs.writeFileSync(mdPath, buildVideoMarkdown({ url: item.url, text: transcript.text }), "utf-8");
  return { mdPath, title: sanitizeName(title, "douyin-video") };
}

async function main() {
  if (!accountHomepageUrl || config.limit <= 0) printUsageAndExit();

  const { chromium } = require("playwright");
  const validatedUrl = validateDouyinHomepageUrl(accountHomepageUrl);
  ensureDir(config.outputRoot);
  ensureDir(config.profileDir);

  console.log("Douyin Pipeline Skill");
  console.log("---------------------");
  console.log(`Account URL       : ${validatedUrl}`);
  console.log(`Video limit       : ${config.limit}`);
  console.log(`Output root       : ${config.outputRoot}`);
  console.log(`Profile directory : ${config.profileDir}`);
  console.log("");

  const context = await chromium.launchPersistentContext(config.profileDir, {
    headless: config.headless,
    viewport: { width: config.viewportWidth, height: config.viewportHeight }
  });

  const page = await context.newPage();
  page.setDefaultTimeout(60000);

  try {
    await page.goto(validatedUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    await sleep(config.initialWaitMs);

    if (!config.headless) {
      console.log("Please complete normal login or verification in the browser window if needed.");
      await ask("Press Enter after the public account page is normally visible: ");
    }

    const author = await extractAuthorName(page);
    const outputDir = path.join(config.outputRoot, author);
    ensureDir(outputDir);

    const items = await collectAccountVideos(page, config.limit);
    const urlsPath = path.join(outputDir, "video_urls.json");
    fs.writeFileSync(urlsPath, JSON.stringify(items, null, 2) + "\n", "utf-8");

    console.log("");
    console.log(`Author       : ${author}`);
    console.log(`Output folder: ${outputDir}`);
    console.log(`Collected    : ${items.length} video URL(s)`);
    console.log("");

    const existingNames = new Set();

    console.log(`Concurrency  : ${config.concurrency}`);
    const summary = await runWithConcurrency(items, config.concurrency, async (item, index) => {
      console.log(`[${index + 1}/${items.length}] Transcribing ${item.url}`);
      try {
        const transcript = await transcribeItem(item);
        transcript.text = await semanticSegmentText(transcript.text);
        const { mdPath, title } = writeMarkdown(outputDir, item, transcript, existingNames);
        const writtenAt = formatLocalTimestamp();
        console.log(`  OK: ${mdPath}`);
        return { url: item.url, title, file: path.basename(mdPath), writtenAt, status: "ok" };
      } catch (error) {
        if (!config.continueOnError) throw error;
        const fallbackTitle = item.title || item.url.match(/\/video\/(\d+)/)?.[1] || `video-${index + 1}`;
        const mdPath = uniqueMarkdownPath(outputDir, fallbackTitle, existingNames);
        const title = sanitizeName(fallbackTitle, "douyin-video");
        const writtenAt = formatLocalTimestamp();
        fs.writeFileSync(mdPath, buildVideoMarkdown({ url: item.url, text: "转写失败：" + error.message }), "utf-8");
        console.log(`  FAILED: ${error.message}`);
        return { url: item.url, title, file: path.basename(mdPath), writtenAt, status: "failed", error: error.message };
      }
    });

    fs.writeFileSync(path.join(outputDir, "index.md"), buildIndexMarkdown(summary), "utf-8");
    fs.writeFileSync(path.join(outputDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf-8");
    console.log("");
    console.log(`Pipeline complete: ${outputDir}`);
  } finally {
    await context.close();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error("");
    console.error("Run failed:");
    console.error(error && error.stack ? error.stack : error);
    process.exit(1);
  });
}

module.exports = {
  buildIndexMarkdown,
  buildVideoMarkdown,
  cleanSegmentedText,
  fallbackSegmentText,
  formatLocalTimestamp,
  runWithConcurrency,
  sanitizeName,
  uniqueMarkdownPath,
  deriveAuthorNameFromCandidates,
  normalizeVideoUrl
};
