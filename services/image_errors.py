"""Stable image failure categories for tasks and legacy conversation records."""

import re

# Order matters: the timeout explanation may mention throttling as a possible cause.
_ERROR_PATTERNS = [
    ("cancelled", r"已取消|主动取消|\bcancell?ed\b"),
    ("content_rejected", r"敏感词|审核未通过|内容违规|content[_ ]policy|moderation[_ ]blocked|safety system"),
    ("reference_error", r"参考图|遮罩图|reference image|invalid_image"),
    ("timeout", r"超时|继续等待 .*仍未找到|timed? out|timeout"),
    ("no_available_account", r"(?:没有|暂无|无)可用(?:的)?(?:账号|账户)|no available (?:account|token)|no account in the pool"),
    ("quota_exhausted", r"额度(?:已)?(?:不足|用尽|耗尽|用完)|没有额度|无可用额度|没有可用的?生图额度|生图额度为零|no available (?:[\w.-]+ )*image quota|insufficient[_ ]quota|quota[_ ](?:exceeded|exhausted)"),
    ("rate_limited", r"限流|请求过于频繁|rate[_ -]?limit|too many requests|\b429\b"),
    ("network_error", r"网络|连接失败|连接中断|连接重置|failed to fetch|network|connection (?:reset|refused|aborted|failed)|could not resolve host|failed to connect|bad gateway|\b50[234]\b"),
]


def image_error_code(message: object) -> str:
    text = str(message or "")
    for code, pattern in _ERROR_PATTERNS:
        if re.search(pattern, text, re.IGNORECASE):
            return code
    return "unknown"
