---
name: douyin_pipeline
description: "Use when the user provides a Douyin account homepage URL and a target count, and wants a self-contained pipeline that exports visible public video links from that account, transcribes each video, and writes one Markdown transcript file per video under a folder named after the account author."
---

# Douyin Pipeline

## 输入

必需：

- `account_homepage_url`：抖音账号主页 URL，例如 `https://www.douyin.com/user/MS4wLjABAAAA...`
- `limit`：需要提取的视频数量，例如 `10`

## 输出

默认输出目录：

~~~text
/Users/linus/Desktop/2025/newborn/douyin_output/<作者名>/
├── <视频标题>.md
├── <视频标题-2>.md
├── index.md
├── video_urls.json
└── summary.json
~~~

每个视频 Markdown 文件内容：

~~~md
视频链接：<video_url>
索引文档：[index.md](index.md)

<按语义分段后的转写文案>
~~~

`index.md` 内容为表格：

~~~md
| 视频链接 | 标题 | 写入时间 |
| --- | --- | --- |
| <video_url> | [<视频标题>](<视频标题.md>) | <YYYY-MM-DD HH:mm:ss> |
~~~

## 运行方式

首次使用：

~~~bash
cd ~/.claude/skills/douyin_pipeline
npm install
npm run install-browser
~~~

执行管线：

~~~bash
cd ~/.claude/skills/douyin_pipeline
node scripts/douyin-pipeline.js "https://www.douyin.com/user/MS4wLjABAAAA..." --limit=10
~~~

可选参数：

- `--outputRoot=/Users/linus/Desktop/2025/newborn/douyin_output`：输出根目录。
- `--profileDir=.douyin-browser-profile`：Playwright 持久浏览器 profile，用于保留正常登录态。
- `--headless=false`：默认显示浏览器，便于用户手动完成正常登录或验证。
- `--continueOnError=true`：单个视频转写失败时继续处理后续视频，并在对应 md 中写入失败原因。
- `--model=fun-asr`：阿里云百炼 ASR 模型。
- `--semanticSegment=true`：默认调用大模型对文案做语义分段；失败时回退到本地标点分段。
- `--segmentModel=qwen-plus`：语义分段使用的大模型。
- `--python=python3`：Python 解释器。
- `--concurrency=3`：多个视频文案并行提取的并发数。

## 文案分段要求

- 每份视频文案直接输出正文，不添加“以下是……”“整理如下”等任何前缀铺垫。
- 严格保持作者原意、原话顺序和表达方式。
- 只做段落优化、基础空白/标点整理，以及明显 ASR 错别字或误识别词修正。
- 不总结、不扩写、不改写、不添加标题、列表、横线或解释说明。

## 依赖

- Node.js
- npm 包：`playwright`
- Python 命令行工具：`yt-dlp`
- Python 包：`dashscope`
- 环境变量：`DASHSCOPE_API_KEY`

安装 Python 依赖：

~~~bash
pip install yt-dlp dashscope
~~~

## 行为边界

- 只处理用户浏览器中正常可见的公开视频页面链接。
- 不下载视频文件。
- 不提取媒体直链到本地文件。
- 不绕过登录、验证码、权限、隐私设置、访问控制或平台限流。
- 若抖音页面结构变化导致作者名无法识别，输出文件夹会回退为 `douyin-account`。

## 验证

修改本 skill 后运行：

~~~bash
cd ~/.claude/skills/douyin_pipeline
npm test
npm run check
python3 -m py_compile scripts/transcribe.py
~~~
