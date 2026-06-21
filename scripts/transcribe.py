#!/usr/bin/env python3
"""
抖音视频语音转文字(本地零下载)

输入抖音分享链接/URL,解析出无水印视频地址后,直接把该 URL 交给
阿里云百炼 paraformer 录音文件识别服务,由阿里云云端拉取并转写,
本地不下载任何视频/音频。

环境变量:
- DASHSCOPE_API_KEY: 阿里云百炼 API 密钥(也可用 --api-key 传入)

用法:
  # 转写(默认输出纯文本到 stdout)
  python3 transcribe.py "https://v.douyin.com/xxxxx/"

  # 仅解析信息,不调用 ASR(不消耗 key),用于诊断链接解析
  python3 transcribe.py "https://v.douyin.com/xxxxx/" --info

  # 结构化 JSON 输出 {title, video_id, text}
  python3 transcribe.py "https://v.douyin.com/xxxxx/" --json
"""

import argparse
import json
import os
import re
import subprocess
import sys
import time
from http import HTTPStatus
from urllib import request as urlrequest

# 阿里云百炼 Fun-ASR 录音文件识别默认模型。
# Fun-ASR 是 Qwen3 驱动的新一代 ASR(垂直领域准确率较 paraformer 提升约 15%,
# 支持 30 国语言+中文七大方言),接口与 paraformer 完全兼容。可用 --model 回退。
DEFAULT_MODEL = "fun-asr"

# yt-dlp 解析重试间隔(秒):首次立即,失败后递增冷却。
# 抖音对 yt-dlp 有概率性 IP 风控,密集重试(固定短间隔连发)反而被降级
# 重定向到首页(Unsupported URL)。稀疏递增让单次请求命中成功窗口。
# 实测:短链/完整 URL + 单次稀疏请求成功率显著高于密集重试。
_RETRY_DELAYS = (0, 6, 15)

# 抖音短链重定向解析用的移动端 UA(短链对 UA 不敏感,带上更接近真实分享)
_MOBILE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15"


def _require(module: str):
    """按需导入第三方依赖,缺失时给出可执行的安装提示后退出。"""
    try:
        return __import__(module)
    except ImportError:
        print(f"缺少 Python 依赖: {module}", file=sys.stderr)
        print(f"请执行: pip install {module}", file=sys.stderr)
        sys.exit(6)


def _clean_ytdlp_error(stderr: str) -> str:
    """过滤 stderr 里的 Python 弃用警告等噪声,保留真正的 yt-dlp 错误。

    yt-dlp 在旧 Python 上会把 `Deprecated Feature: Support for Python
    version ...` 打到 stderr,掩盖真正的风控错误(如 Unsupported URL),
    让人误以为是 Python 版本问题。
    """
    lines = [
        ln for ln in (stderr or "").splitlines()
        if ln and not ln.startswith("Deprecated Feature")
    ]
    return ("\n".join(lines) or stderr or "").strip()[:240]


def _ytdlp_dump_json(page_url: str) -> dict:
    """用 yt-dlp 解析抖音视频页,返回 metadata(标题、无水印直链等)。

    yt-dlp 走抖音 web API,自带签名/headers 处理,比手写 iesdouyin SSR 请求
    稳定得多。抖音对 yt-dlp 请求有概率性风控(抖动,时成时败),按稀疏递增
    间隔重试以命中成功窗口——密集重试反而触发速率风控被重定向到首页。
    --dump-json --skip-download 只取元数据,不下载视频文件。
    """
    last_err = ""
    for delay in _RETRY_DELAYS:
        if delay:
            time.sleep(delay)
        result = subprocess.run(
            ["yt-dlp", "--dump-json", "--no-warnings", "--skip-download", page_url],
            capture_output=True, text=True, timeout=120,
        )
        out = (result.stdout or "").strip()
        if result.returncode == 0 and out:
            try:
                return json.loads(out.splitlines()[-1])
            except json.JSONDecodeError:
                last_err = "yt-dlp 输出 JSON 解析失败"
        else:
            last_err = _clean_ytdlp_error(result.stderr)
    raise ValueError(f"yt-dlp 解析失败(已尝试 {len(_RETRY_DELAYS)} 次): {last_err}")


def _resolve_to_video_page(raw_url: str) -> str:
    """把抖音短链(v.douyin.com)解析成完整视频页 URL,绕过短链重定向风控。

    抖音短链 v.douyin.com/xxx 会 302 重定向,这一层有独立于视频解析的
    IP 风控——IP 被"加热"后,直连短链让 yt-dlp 解析比直连完整页 URL 更易
    失败(被重定向到首页 Unsupported URL)。提前用标准库 urllib 跟一次
    重定向、提取视频 ID,转成 douyin.com/video/{ID} 再交给 yt-dlp,给后续
    单次解析更大成功窗口。已是完整页 URL 或解析失败则原样返回(不破坏原路径)。
    """
    if re.search(r'douyin\.com/video/\d+', raw_url):
        return raw_url
    if 'v.douyin.com' not in raw_url:
        return raw_url
    req = urlrequest.Request(raw_url, headers={'User-Agent': _MOBILE_UA})
    try:
        final_url = urlrequest.urlopen(req, timeout=15).geturl()
    except Exception:
        return raw_url
    m = re.search(r'/video/(\d+)', final_url)
    return f"https://www.douyin.com/video/{m.group(1)}" if m else raw_url


def parse_share_url(share_text: str) -> dict:
    """从分享文本解析无水印视频直链 / 标题 / 视频 ID。

    直接把抖音分享链接(短链或完整 URL)交给 yt-dlp 解析。yt-dlp 走抖音
    web API,且 HTTP 层(TLS/headers 模拟)远比手写 requests 抗风控 ——
    手写请求 iesdouyin SSR 或短链重定向极易被 IP 风控降级成空壳页/首页。
    --dump-json 只取元数据,不下载视频文件。
    """
    urls = re.findall(
        r'http[s]?://(?:[a-zA-Z]|[0-9]|[$\-_@.&+/]|[!*\(\),]|(?:%[0-9a-fA-F][0-9a-fA-F]))+',
        share_text,
    )
    if not urls:
        raise ValueError("未在输入中找到有效的抖音链接")

    page_url = _resolve_to_video_page(urls[0])
    meta = _ytdlp_dump_json(page_url)
    video_url = meta.get("url")
    if not video_url:
        raise ValueError("yt-dlp 未返回视频直链")
    title = (meta.get("title") or "").strip() or "douyin_video"
    title = re.sub(r'[\\/:*?"<>|]', "_", title)
    return {"url": video_url, "title": title, "video_id": meta.get("id") or ""}


def transcribe_video_url(video_url: str, api_key: str, model: str = DEFAULT_MODEL) -> str:
    """把视频 URL 直接传给阿里云 paraformer 转写,本地不下载视频。

    逻辑对照 server.py:提交异步转写任务 → 轮询等待 → 从结果 JSON 取
    transcripts[0].text。阿里云接收公网可访问的音视频 URL,自行拉取识别。
    """
    dashscope = _require("dashscope")
    dashscope.api_key = api_key

    task_response = dashscope.audio.asr.Transcription.async_call(
        model=model,
        file_urls=[video_url],
        language_hints=["zh", "en"],
    )
    transcription = dashscope.audio.asr.Transcription.wait(
        task=task_response.output.task_id
    )

    if transcription.status_code == HTTPStatus.OK:
        results = transcription.output.get("results", []) or []
        for item in results:
            result_url = item.get("transcription_url")
            if not result_url:
                continue
            payload = json.loads(urlrequest.urlopen(result_url).read().decode("utf-8"))
            transcripts = payload.get("transcripts") or []
            if transcripts:
                return transcripts[0].get("text", "").strip()
        return ""

    # 任务失败:output 同时支持属性 / 字典访问,直接 stringify 即可拿到错误信息
    raise RuntimeError(f"阿里云转写任务失败: {transcription.output}")


def _normalize_transcript(text: str) -> str:
    """规范化 ASR 转写文本的空白与换行。

    paraformer 偶尔会在句中或任意位置插入换行符,这些断行不代表真正的
    段落边界,直接输出会造成“段落随意换行”。这里把所有换行折叠掉、合并
    多余空白,输出连续的单段文本——真正的语义分段交给下游(调用方/LLM)
    按 SKILL.md 的段落规则处理,避免依赖不可靠的 ASR 断行。
    """
    if not text:
        return text
    # 折叠所有换行(\r\n、\r、\n)及其紧邻空白
    text = re.sub(r'[ \t]*[\r\n]+[ \t]*', '', text)
    # 合并连续空格/制表符
    text = re.sub(r'[ \t]{2,}', ' ', text)
    return text.strip()


def main() -> int:
    parser = argparse.ArgumentParser(
        description="抖音视频语音转文字(本地零下载,阿里云 paraformer)",
    )
    parser.add_argument("link", help="抖音分享链接 / 短链 / 完整 URL / 含链接的文本")
    parser.add_argument("--api-key", default=None, help="阿里云百炼 API 密钥(默认读 DASHSCOPE_API_KEY 环境变量)")
    parser.add_argument("--model", default=DEFAULT_MODEL, help=f"ASR 模型(默认 {DEFAULT_MODEL})")
    parser.add_argument("--info", action="store_true", help="仅解析视频信息(标题 + 无水印 URL),不调用 ASR、不消耗 key")
    parser.add_argument("--json", action="store_true", help="输出结构化 JSON {title, video_id, text}")
    args = parser.parse_args()

    # 阶段 1:解析链接(只需 requests)
    try:
        video_info = parse_share_url(args.link)
    except Exception as e:
        print(f"解析抖音链接失败: {e}", file=sys.stderr)
        return 2

    if args.info:
        if args.json:
            print(json.dumps(video_info, ensure_ascii=False, indent=2))
        else:
            print(f"标题: {video_info['title']}")
            print(f"视频ID: {video_info['video_id']}")
            print(f"无水印URL: {video_info['url']}")
        return 0

    # 阶段 2:转写(需 dashscope + key)
    api_key = args.api_key or os.getenv("DASHSCOPE_API_KEY")
    if not api_key:
        print("未设置 DASHSCOPE_API_KEY(阿里云百炼密钥)。", file=sys.stderr)
        print("申请: https://bailian.console.aliyun.com/  然后: export DASHSCOPE_API_KEY=sk-...", file=sys.stderr)
        return 3

    try:
        text = transcribe_video_url(video_info["url"], api_key, args.model)
        text = _normalize_transcript(text)
    except Exception as e:
        print(f"阿里云转写失败: {e}", file=sys.stderr)
        print("提示:若为 URL 拉取失败,可能是抖音 CDN 防盗链导致阿里云无法访问该视频 URL。", file=sys.stderr)
        return 4

    if args.json:
        print(json.dumps(
            {"title": video_info["title"], "video_id": video_info["video_id"], "text": text},
            ensure_ascii=False, indent=2,
        ))
        return 0

    if not text:
        print("(阿里云未识别到语音内容)", file=sys.stderr)
        return 5

    print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
