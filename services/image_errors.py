"""Stable image failure categories for tasks and legacy conversation records."""

import re

# Order matters: the timeout explanation may mention throttling as a possible cause.
_ERROR_PATTERNS = [
    ("cancelled", r"已取消|主动取消|用户终止|\bcancell?ed\b"),
    ("content_rejected", r"敏感词|审核未通过|内容违规|内容政策|内容策略|违反.{0,12}使用政策|content[_ -]polic(?:y|ies)|moderation[_ -]blocked|safety system|rejected by upstream policy"),
    ("reference_error", r"参考图|遮罩图|reference image|invalid_image"),
    ("upstream_failure", r"gateway timeout|(?:^\s*|(?:HTTP(?:/[\d.]+)?|status(?:[_ ]code)?|响应码|状态码|请求失败|HTTP错误|error)\s*[:：=]?\s*)5\d\d\b"),
    ("timeout", r"超时|继续等待 .*仍未找到|timed? out|timeout"),
    ("no_available_account", r"(?:没有|暂无|无)可用(?:的)?(?:账号|账户)|no available (?:account|token)|no account in the pool"),
    ("quota_exhausted", r"额度(?:已)?(?:不足|用尽|耗尽|用完)|没有额度|无可用额度|没有可用的?生图额度|生图额度为零|no available (?:[\w.-]+ )*image quota|insufficient[_ ]quota|quota[_ ](?:exceeded|exhausted)"),
    ("rate_limited", r"限流|请求过于频繁|频率限制|频次限制|速率限制|生成次数限制|rate[_ -]?limit|frequency[_ -]?limit|too many requests|(?:^\s*|(?:HTTP(?:/[\d.]+)?|status(?:[_ ]code)?|响应码|状态码|请求失败|HTTP错误|error)\s*[:：=]?\s*)429\b"),
    ("image_fetch_failed", r"图片\s*(?:URL|链接|地址)\s*解析失败|图片下载失败|下载图片失败|(?:获取|读取)图片结果失败|image_download|download url not found|failed to download (?:the )?image|result could not be retrieved"),
    ("no_image_generated", r"未生成图片|未返回图片|没有生成图片|(?:只|仅)返回(?:了)?(?:纯)?(?:文本|文字)|no image result found|without generating images|instead of generating an image|(?:only )?returned (?:a )?text (?:reply|description)"),
    ("upstream_failure", r"上游(?:服务|服务器|内部)(?:异常|错误|不可用)|internal server error|service unavailable|upstream.{0,60}response was incomplete|bad gateway"),
    ("network_error", r"网络|连接失败|连接中断|连接重置|failed to fetch|network|connection (?:reset|refused|aborted|failed)|could not resolve host|failed to connect"),
]


# 调用方保存的是稳定分类，协议层可能传入更具体的上游错误码。
_CATEGORIES = {category for category, _ in _ERROR_PATTERNS}
_CODE_ALIASES = {
    "content_policy_violation": "content_rejected",
    "moderation_blocked": "content_rejected",
    "upstream_text_reply": "no_image_generated",
    "image_download_failed": "image_fetch_failed",
    "server_error": "upstream_failure",
    "internal_server_error": "upstream_failure",
    "invalid_image": "reference_error",
    "insufficient_quota": "quota_exhausted",
    "rate_limit_exceeded": "rate_limited",
}


def _match_error_text(message: object) -> str:
    text = str(message or "")
    for matched, pattern in _ERROR_PATTERNS:
        if re.search(pattern, text, re.IGNORECASE):
            return matched
    return "unknown"


def image_error_code(message: object, code: object = None) -> str:
    raw = str(code or "").strip().lower()
    category = _CODE_ALIASES.get(raw, raw)
    text_category = _match_error_text(message)
    # 历史记录曾因“无法生成”把频率限制/额度不足误标为 content_rejected，按文本纠偏
    if category == "content_rejected" and text_category in {"rate_limited", "quota_exhausted"}:
        return text_category
    if category in _CATEGORIES:
        return category
    if text_category != "unknown":
        return text_category
    # upstream_error 也是协议包装其他错误时的默认值，先识别文本中的具体原因。
    return "upstream_failure" if raw == "upstream_error" else "unknown"
