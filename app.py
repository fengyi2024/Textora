#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
MD 软件 —— 本地 Markdown 读写器
零第三方依赖，仅用 Python 标准库。

功能：
  - 打开 / 保存本地 .md 文件（原路径写回）
  - 目录浏览（侧边栏文件树）
  - 静态前端服务

运行：
  python app.py                # 默认 127.0.0.1:8777，初始目录为脚本所在目录
  python app.py --port 9000 --dir D:/notes
  python app.py --file D:/notes/readme.md
"""

import argparse
import atexit
import json
import mimetypes
import os
import re
import sys
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, unquote

# 冻结（PyInstaller 单文件）后，资源会被解压到 sys._MEIPASS 临时目录
_IS_FROZEN = hasattr(sys, "_MEIPASS")
if _IS_FROZEN:
    BASE_DIR = sys._MEIPASS
    EXE_DIR = os.path.dirname(sys.executable)
else:
    BASE_DIR = os.path.dirname(os.path.abspath(__file__))
    EXE_DIR = BASE_DIR
STATIC_DIR = os.path.join(BASE_DIR, "static")


def _default_browse_dir():
    """文件树默认起始目录：冻结后不要用临时解压目录，改用用户文档/主目录。"""
    if _IS_FROZEN:
        docs = os.path.join(os.path.expanduser("~"), "Documents")
        if os.path.isdir(docs):
            return docs
        return os.path.expanduser("~")
    return BASE_DIR


DEFAULT_BROWSE_DIR = _default_browse_dir()

# 允许作为初始目录 / 文件树根的安全基目录（None 表示不限制，本地工具放宽）
ALLOW_ROOT = None

# 读取文件时尝试的编码顺序（中文 Windows 常见 GBK）
READ_ENCODINGS = ["utf-8", "utf-8-sig", "cp936", "gbk", "latin-1"]


def safe_join_allowed(path: str) -> str | None:
    """规整路径，返回绝对路径；ALLOW_ROOT 存在时限制在根内。

    注意：不做 URL 解码（unquote）。HTTP 侧 parse_qs 已解码过一次，
    原生桥传来的是真实路径；对真实路径 unquote 会破坏含 % 的目录/文件名。
    """
    if not path:
        return None
    p = os.path.abspath(path)
    if ALLOW_ROOT is not None:
        root = os.path.abspath(ALLOW_ROOT)
        if not (p == root or p.startswith(root + os.sep)):
            return None
    return p


def read_text_file(path: str) -> tuple[str, str]:
    """读取文本文件，自动探测编码。返回 (内容, 实际编码)。"""
    with open(path, "rb") as f:
        raw = f.read()
    for enc in READ_ENCODINGS:
        try:
            return raw.decode(enc), enc
        except (UnicodeDecodeError, LookupError):
            continue
    return raw.decode("utf-8", errors="replace"), "utf-8(replace)"


def save_text_file(path: str, content: str, encoding: str = "utf-8") -> dict:
    """写入文本文件，返回结果 dict。GBK 原文件按原编码回写。"""
    abs_p = safe_join_allowed(path or "")
    if not abs_p:
        return {"ok": False, "error": "无效路径"}
    try:
        parent = os.path.dirname(abs_p)
        if parent and not os.path.isdir(parent):
            os.makedirs(parent, exist_ok=True)
        if encoding in ("cp936", "gbk"):
            data = content.encode("gbk", errors="replace")
        else:
            data = content.encode("utf-8")
        with open(abs_p, "wb") as f:
            f.write(data)
        return {
            "ok": True,
            "path": abs_p,
            "mtime": os.path.getmtime(abs_p),
            "size": len(data),
        }
    except Exception as e:
        return {"ok": False, "error": f"保存失败: {e}"}


_PUB_DATE_CACHE = {}

# 发布日期缓存磁盘持久化：跨进程复用，冷启动后第一次扫描大目录
# 不必再逐个 open 几千个文件读头（冷盘 I/O 是扫描慢的主因）。
def _data_dir() -> str:
    """跨平台应用数据目录（缓存/偏好/日志统一存放处）。

    Windows : %LOCALAPPDATA%\\MD软件
    macOS   : ~/Library/Application Support/MD软件
    Linux   : $XDG_DATA_HOME/MD软件（默认 ~/.local/share/MD软件）
    """
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA", os.path.expanduser("~"))
    elif sys.platform == "darwin":
        base = os.path.join(os.path.expanduser("~"), "Library", "Application Support")
    else:
        base = os.environ.get(
            "XDG_DATA_HOME", os.path.join(os.path.expanduser("~"), ".local", "share"))
    return os.path.join(base, "MD软件")


_PUB_DATE_PERSIST_PATH = os.path.join(_data_dir(), "pubdate_cache.json")
_PUB_DATE_PERSIST_MAX = 60000
_pub_date_disk = None          # 懒加载：{"path|mtime": date}
_pub_date_dirty = False
_pub_date_lock = threading.Lock()


def _pub_date_disk_load():
    global _pub_date_disk
    if _pub_date_disk is not None:
        return _pub_date_disk
    with _pub_date_lock:
        if _pub_date_disk is not None:
            return _pub_date_disk
        d = {}
        try:
            with open(_PUB_DATE_PERSIST_PATH, encoding="utf-8") as f:
                d = json.load(f)
            if not isinstance(d, dict):
                d = {}
        except Exception:
            d = {}
        _pub_date_disk = d
        return d


def flush_pub_date_cache():
    """把新增的发布日期缓存原子写盘（供扫描结束后调用 / atexit 兜底）。"""
    global _pub_date_dirty
    if not _pub_date_dirty or _pub_date_disk is None:
        return
    with _pub_date_lock:
        if not _pub_date_dirty:
            return
        d = _pub_date_disk
        if len(d) > _PUB_DATE_PERSIST_MAX:
            # 超限直接重置，避免缓存文件无限膨胀
            d.clear()
        try:
            os.makedirs(os.path.dirname(_PUB_DATE_PERSIST_PATH), exist_ok=True)
            tmp = _PUB_DATE_PERSIST_PATH + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(d, f, ensure_ascii=False)
            os.replace(tmp, _PUB_DATE_PERSIST_PATH)
            _pub_date_dirty = False
        except Exception:
            pass


atexit.register(flush_pub_date_cache)


def read_pub_date(path: str, mtime: float) -> str:
    """从 md 文件头部 front matter 提取发布日期（YYYY-MM-DD 字符串，取不到返回 ""）。

    只读文件头几百字节，结果按 (路径, mtime) 缓存（内存 + 磁盘持久化），
    文件没变不重复读。"""
    global _pub_date_dirty
    key = (path, mtime)
    if key in _PUB_DATE_CACHE:
        return _PUB_DATE_CACHE[key]
    skey = f"{path}|{mtime!r}"
    disk = _pub_date_disk_load()
    date = disk.get(skey)
    if date is None:
        date = ""
        try:
            with open(path, encoding="utf-8", errors="ignore") as f:
                head = f.read(400)
        except OSError:
            head = ""
        m = re.match(r"\s*---\s*\r?\n(.*?)\r?\n---", head, re.S)
        if m:
            km = re.search(
                r"^(?:created|date|published|pub_date|发布日期)\s*:\s*\"?(\d{4}-\d{1,2}-\d{1,2})",
                m.group(1), re.M,
            )
            if km:
                y, mo, d = km.group(1).split("-")
                date = "%s-%02d-%02d" % (y, int(mo), int(d))
        if len(disk) > _PUB_DATE_PERSIST_MAX:
            disk.clear()
        disk[skey] = date
        _pub_date_dirty = True
    if len(_PUB_DATE_CACHE) > 20000:
        _PUB_DATE_CACHE.clear()
    _PUB_DATE_CACHE[key] = date
    return date


def list_dir(path: str) -> dict:
    """列出目录内容：子目录 + .md 文件（按名称排序）。

    目录不存在时返回明确 error，绝不静默回退——否则前端「路径回车跳转」
    会把无效路径当成成功，列表跳到错误目录，用户看起来像"没反应"。"""
    abs_path = safe_join_allowed(path) or DEFAULT_BROWSE_DIR
    if not os.path.isdir(abs_path):
        return {"dir": str(path or ""), "error": "目录不存在: %s" % path, "entries": []}
    entries = []
    try:
        for name in os.listdir(abs_path):
            full = os.path.join(abs_path, name)
            try:
                if os.path.isdir(full):
                    try:
                        mt = os.path.getmtime(full)
                    except OSError:
                        mt = 0
                    entries.append({"name": name, "type": "dir", "path": full, "mtime": mt})
                elif name.lower().endswith((".md", ".markdown", ".txt")):
                    try:
                        mt = os.path.getmtime(full)
                    except OSError:
                        mt = 0
                    entries.append({
                        "name": name, "type": "file", "path": full, "mtime": mt,
                        "pub_date": read_pub_date(full, mt),
                    })
            except OSError:
                continue
    except OSError as e:
        return {"dir": abs_path, "error": str(e), "entries": []}
    entries.sort(key=lambda e: (e["type"] != "dir", e["name"].lower()))
    return {"dir": abs_path, "error": None, "entries": entries}


class Handler(BaseHTTPRequestHandler):
    server_version = "MDApp/1.0"

    def _send_json(self, obj, status=200):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(data)

    def _send_file(self, fs_path: str):
        try:
            with open(fs_path, "rb") as f:
                body = f.read()
        except OSError as e:
            self.send_error(404, str(e))
            return
        ctype, _ = mimetypes.guess_type(fs_path)
        ctype = ctype or "application/octet-stream"
        if ctype.startswith("text/") or ctype in (
            "application/javascript",
            "application/json",
        ):
            ctype += "; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        if path == "/" or path == "/index.html":
            self._send_file(os.path.join(STATIC_DIR, "index.html"))
            return

        if path.startswith("/static/"):
            rel = path[len("/static/"):]
            fs = os.path.normpath(os.path.join(STATIC_DIR, rel))
            if fs.startswith(STATIC_DIR) and os.path.isfile(fs):
                self._send_file(fs)
                return
            self.send_error(404, "Not found")
            return

        if path == "/api/open":
            p = qs.get("path", [None])[0]
            abs_p = safe_join_allowed(p or "")
            if not abs_p or not os.path.isfile(abs_p):
                self._send_json({"ok": False, "error": "文件不存在"}, status=404)
                return
            content, enc = read_text_file(abs_p)
            self._send_json({
                "ok": True,
                "path": abs_p,
                "name": os.path.basename(abs_p),
                "content": content,
                "encoding": enc,
                "mtime": os.path.getmtime(abs_p),
                "size": os.path.getsize(abs_p),
            })
            return

        if path == "/api/list":
            d = qs.get("dir", [DEFAULT_BROWSE_DIR])[0]
            self._send_json(list_dir(d))
            return

        if path == "/api/save-as":
            # 占位，实际保存走 POST
            self._send_json({"ok": False, "error": "请用 POST /api/save"}, status=405)
            return

        self.send_error(404, "Not found")

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path != "/api/save":
            self.send_error(404, "Not found")
            return
        try:
            length = int(self.headers.get("Content-Length", 0))
            raw = self.rfile.read(length) if length else b""
            payload = json.loads(raw.decode("utf-8"))
        except Exception as e:
            self._send_json({"ok": False, "error": f"请求解析失败: {e}"}, status=400)
            return

        p = payload.get("path")
        content = payload.get("content", "")
        abs_p = safe_join_allowed(p or "")
        if not abs_p:
            self._send_json({"ok": False, "error": "无效路径"}, status=400)
            return

        try:
            result = save_text_file(abs_p, content, payload.get("encoding", "utf-8"))
            self._send_json(result, status=200 if result["ok"] else 500)
        except Exception as e:
            self._send_json({"ok": False, "error": f"保存失败: {e}"}, status=500)

    def log_message(self, fmt, *args):
        # 简化日志，避免刷屏
        sys.stderr.write("[MD] " + (fmt % args) + "\n")


def create_server(host="127.0.0.1", port=8777):
    """创建 HTTP 服务实例（供 CLI 与 GUI 入口共用）。"""
    os.makedirs(STATIC_DIR, exist_ok=True)
    return ThreadingHTTPServer((host, port), Handler)


def main():
    parser = argparse.ArgumentParser(description="本地 Markdown 读写器")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8777)
    parser.add_argument("--dir", default=DEFAULT_BROWSE_DIR, help="初始目录")
    parser.add_argument("--file", default=None, help="启动时直接打开的文件")
    parser.add_argument("--no-browser", action="store_true", help="不自动打开浏览器")
    args = parser.parse_args()

    global ALLOW_ROOT
    # 本地工具：不限制根，仅做路径规整
    ALLOW_ROOT = None

    httpd = create_server(args.host, args.port)
    url = f"http://{args.host}:{args.port}/"
    print("=" * 48)
    print("  MD 软件 已启动")
    print(f"  地址: {url}")
    print(f"  初始目录: {os.path.abspath(args.dir)}")
    if args.file:
        print(f"  打开文件: {os.path.abspath(args.file)}")
    print("  按 Ctrl+C 退出")
    print("=" * 48)

    if not args.no_browser:
        # 延迟一点再开浏览器，确保服务已就绪
        def open_browser():
            target = url
            if args.file:
                target = f"{url}?open={requests_path_quote(os.path.abspath(args.file))}"
            webbrowser.open(target)
        threading.Timer(0.8, open_browser).start()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n正在关闭…")
        httpd.shutdown()


def requests_path_quote(p: str) -> str:
    from urllib.parse import quote
    return quote(p)


if __name__ == "__main__":
    main()
