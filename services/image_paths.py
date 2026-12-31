"""图片存储路径与公开 URL 的转换。"""

from urllib.parse import quote, unquote, urlsplit

from services.config import config


def normalize_rel(value: str) -> str:
    path = unquote(value.strip()).replace("\\", "/")
    parts = path.split("/")
    if (not path or path.startswith("/") or ".." in parts or ":" in path or "\0" in path
            or unquote(path) != path):
        return ""
    return "/".join(part for part in parts if part and part != ".")


def rel_from_public_url(value: object) -> str:
    text = str(value or "").strip().replace("\\", "/")
    if not text or text.lower().startswith("data:"):
        return ""
    base = str(config.get_image_storage_settings().get("public_base_url") or "").rstrip("/")
    try:
        url = urlsplit(text)
        public = urlsplit(base)
    except ValueError:
        return ""
    if url.scheme and url.scheme not in ("http", "https"):
        return ""
    path = unquote(url.path).replace("\\", "/")
    if ".." in path.split("/") or unquote(path) != path:
        return ""
    prefix = unquote(public.path).rstrip("/")
    if base and (prefix or public.netloc == url.netloc) and path.startswith(prefix + "/"):
        return normalize_rel(path[len(prefix) + 1:])
    _, marker, rel = ("/" + path.lstrip("/")).partition("/images/")
    return normalize_rel(rel) if marker else ""


def image_url(rel: str, base_url: str = "") -> str:
    public = config.get_image_storage_settings().get("public_base_url")
    prefix = str(public).rstrip("/") if public else (base_url or config.base_url).rstrip("/") + "/images"
    return f"{prefix}/{quote(rel)}"


def thumbnail_path(value: object) -> str:
    rel = rel_from_public_url(value)
    return f"/image-thumbnails/{quote(rel)}" if rel else ""
