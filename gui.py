#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
MD 软件 · 桌面入口（打包用）

设计：桌面窗口**不依赖本地 HTTP 服务**——把 HTML/CSS/JS 全部内联进窗口，
文件读写通过 pywebview 的原生 Python API 桥接（window.pywebview.api）。
这样彻底规避 WebView2 访问 127.0.0.1 偶发被拦、首屏竞态、CORS 等导致白屏的问题。

回退：若 pywebview / WebView2 不可用，则启动本地 HTTP 服务并用默认浏览器打开。
"""

import base64
import ctypes
import json
import mimetypes
import os
import subprocess
import sys
import threading
import time
import webbrowser
from concurrent.futures import ThreadPoolExecutor

import app
from app import (
    DEFAULT_BROWSE_DIR,
    STATIC_DIR,
    _data_dir,
    create_server,
    flush_pub_date_cache,
    list_dir,
    read_pub_date,
    read_text_file,
    safe_join_allowed,
    save_text_file,
)

HOST = "127.0.0.1"
PORT = 8777

# 递归扫描时直接跳过的垃圾目录（不进栈，省大量无效遍历；含 Windows/macOS 各自的系统目录）
_SKIP_DIR_NAMES = {
    ".git", ".svn", ".hg", ".idea", ".vscode", ".pytest_cache", ".mypy_cache",
    "node_modules", "__pycache__", ".venv", "venv",
    "$recycle.bin", "system volume information",
    ".trash", ".trashes", ".spotlight-v100", ".fseventsd", "lost+found",
}

# 目录扫描结果缓存：root -> (扫描时刻, 完整文件列表, total, capped)。
# 内存缓存 + 磁盘快照双层：
#   - 内存命中（无论新旧）都立即返回，绝不阻塞；过期则后台静默重扫，
#     扫完后通过 evaluate_js 通知前端按需刷新。
#   - 磁盘快照跨进程复用：重启后第一次打开目录也是秒出（仅第一次可能旧几秒）。
_TREE_SCAN_CACHE = {}
_TREE_SCAN_CACHE_LOCK = threading.Lock()
_TREE_SCAN_TTL = 5.0          # 超过该时长视为"可能过期"，触发后台刷新
_TREE_REFRESHING = set()      # 正在后台刷新的 root_key，防重复起线程
_TREE_REFRESHING_LOCK = threading.Lock()

# 磁盘快照：数据目录下 tree_scan_cache.json（Windows %LOCALAPPDATA% /
# macOS ~/Library/Application Support），按 root 存最近 8 个
_TREE_DISK_PATH = os.path.join(_data_dir(), "tree_scan_cache.json")
_TREE_DISK_MAX_ROOTS = 8
_tree_disk = None
_tree_disk_dirty = False
_tree_disk_lock = threading.Lock()


def _tree_disk_load():
    global _tree_disk
    if _tree_disk is not None:
        return _tree_disk
    with _tree_disk_lock:
        if _tree_disk is not None:
            return _tree_disk
        d = {}
        try:
            with open(_TREE_DISK_PATH, encoding="utf-8") as f:
                d = json.load(f)
            if not isinstance(d, dict) or not isinstance(d.get("roots"), dict):
                d = {}
        except Exception:
            d = {}
        _tree_disk = d
        return d


def _tree_disk_snapshot(root_key):
    """取某目录的磁盘快照，返回 (扫描时刻, files, total, capped) 或 None。"""
    d = _tree_disk_load()
    snap = d.get("roots", {}).get(root_key)
    if not snap:
        return None
    try:
        files, total, capped, ts = snap["files"], snap["total"], snap["capped"], snap["ts"]
        if not isinstance(files, list):
            return None
        return (ts, files, total, capped)
    except (KeyError, TypeError):
        return None


def _tree_disk_store(root_key, files, total, capped):
    """写入/更新某目录的快照并原子落盘（超限按扫描时刻淘汰最旧）。"""
    global _tree_disk_dirty
    d = _tree_disk_load()
    with _tree_disk_lock:
        roots = d.setdefault("roots", {})
        roots[root_key] = {
            "ts": time.time(), "total": total, "capped": capped, "files": files,
        }
        while len(roots) > _TREE_DISK_MAX_ROOTS:
            oldest = min(roots, key=lambda k: roots[k].get("ts", 0))
            del roots[oldest]
        _tree_disk_dirty = True
        try:
            os.makedirs(os.path.dirname(_TREE_DISK_PATH), exist_ok=True)
            tmp = _TREE_DISK_PATH + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(d, f, ensure_ascii=False)
            os.replace(tmp, _TREE_DISK_PATH)
            _tree_disk_dirty = False
        except Exception:
            pass


def _prune_junk_dirs(dirnames):
    """原地剪掉 os.walk 的垃圾子目录（dirnames[:] 切片写回）。"""
    dirnames[:] = [
        d for d in dirnames
        if d.lower() not in _SKIP_DIR_NAMES and not d.startswith(".")
    ]


def _dbg_log(msg):
    """追加调试日志到数据目录 md_debug.log（排障用，失败静默）。"""
    try:
        from datetime import datetime
        d = _data_dir()
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "md_debug.log"), "a", encoding="utf-8") as f:
            f.write(f"[{datetime.now():%m-%d %H:%M:%S}] {msg}\n")
    except Exception:
        pass


def _save_image_bytes(folder, raw, ext):
    """把图片字节写到目标目录，时间戳命名+序号防覆盖，返回给前端的引用信息。"""
    abs_dir = safe_join_allowed(str(folder or "").strip()) if folder else DEFAULT_BROWSE_DIR
    if not abs_dir or not os.path.isdir(abs_dir):
        return {"ok": False, "error": "目标目录不存在: " + str(abs_dir or folder)}
    MAX_BYTES = 20 * 1024 * 1024
    if len(raw) > MAX_BYTES:
        return {"ok": False, "error": "图片过大（>20MB）"}
    from datetime import datetime
    stem = datetime.now().strftime("paste-%Y%m%d-%H%M%S")
    name = stem + ext
    i = 1
    while os.path.exists(os.path.join(abs_dir, name)):
        name = "%s-%d%s" % (stem, i, ext)
        i += 1
    abs_p = os.path.join(abs_dir, name)
    with open(abs_p, "wb") as f:
        f.write(raw)
    _dbg_log(f"save_image: {abs_p} ({len(raw)} bytes)")
    return {"ok": True, "name": name, "path": abs_p, "rel": name,
            "folder": abs_dir, "size": len(raw)}


# ---------------------------------------------------------------------------
# 原生 API 桥接：前端通过这些方法直接读写本地文件
# ---------------------------------------------------------------------------
class Api:
    def list_dir(self, d=None):
        return list_dir(d or DEFAULT_BROWSE_DIR)

    def suggest_dirs(self, path):
        """输入的目录不存在时，按末段名称在附近的目录树里浅层模糊匹配。

        例：输入 F:/codex/生财贴子（不存在），能提示出 F:/ben/codex/生财。
        只向上找最多 3 层作为起点、向下扫 2 层、总扫描 800 个目录封顶，保证秒回。"""
        try:
            raw = str(path or "").strip().rstrip("\\/")
            name = os.path.basename(raw).lower()
            if not name:
                return {"ok": True, "matches": []}
            roots = []
            p = os.path.dirname(raw)
            for _ in range(3):          # 从父目录逐级向上到盘符根
                if p and os.path.isdir(p) and p not in roots:
                    roots.append(p)
                np = os.path.dirname(p)
                if np == p:
                    break
                p = np
            matches = []
            scanned = 0

            def scan(d, depth):
                nonlocal scanned
                if depth > 2 or scanned > 800 or len(matches) >= 5:
                    return
                try:
                    with os.scandir(d) as it:
                        for e in it:
                            if not e.is_dir(follow_symlinks=False):
                                continue
                            scanned += 1
                            en = e.name.lower()
                            if (en in name or name in en) and e.path.lower() != raw.lower():
                                matches.append(e.path)
                                if len(matches) >= 5:
                                    return
                            if depth < 2:
                                scan(e.path, depth + 1)
                            if len(matches) >= 5:
                                return
                except OSError:
                    pass

            for r in roots:
                scan(r, 0)
                if len(matches) >= 5:
                    break
            return {"ok": True, "matches": matches}
        except Exception:
            return {"ok": True, "matches": []}

    def open_file(self, path):
        _dbg_log(f"open_file 收到: {path!r}")
        abs_p = safe_join_allowed(path or "")
        if not abs_p or not os.path.isfile(abs_p):
            _dbg_log(f"open_file 拒绝: abs={abs_p!r} isfile={os.path.isfile(abs_p) if abs_p else False}")
            return {"ok": False, "error": "文件不存在"}
        try:
            content, enc = read_text_file(abs_p)
        except Exception as e:
            return {"ok": False, "error": f"读取失败: {e}"}
        return {
            "ok": True,
            "path": abs_p,
            "name": os.path.basename(abs_p),
            "content": content,
            "encoding": enc,
            "mtime": os.path.getmtime(abs_p),
            "size": os.path.getsize(abs_p),
        }

    def open_external(self, url):
        """用系统默认浏览器打开外部链接（仅允许 http/https）"""
        try:
            url = str(url or "").strip()
            if not url:
                return {"ok": False, "error": "链接为空"}
            if not (url.startswith("http://") or url.startswith("https://")):
                return {"ok": False, "error": "仅支持 http/https 链接"}
            webbrowser.open(url)
            return {"ok": True}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def reveal_in_explorer(self, path):
        """在系统文件管理器中打开文件所在文件夹（文件则选中它，文件夹则直接打开）。

        平台分支：Windows = explorer（/select 的怪癖：逗号与路径必须合成一个
        shell 命令，拆成两个独立参数时含空格/中文的路径经常不弹窗也不报错）；
        macOS = `open -R` 在 Finder 中反显；Linux = xdg-open 打开父目录。"""
        try:
            abs_p = safe_join_allowed(str(path or ""))
            if not abs_p or not os.path.exists(abs_p):
                return {"ok": False, "error": "路径不存在"}
            if sys.platform == "darwin":
                subprocess.Popen(["open", "-R", abs_p])
                return {"ok": True}
            if sys.platform != "win32":
                d = abs_p if os.path.isdir(abs_p) else os.path.dirname(abs_p)
                subprocess.Popen(["xdg-open", d])
                return {"ok": True}
            # Windows
            if os.path.isdir(abs_p):
                subprocess.Popen('explorer "%s"' % abs_p, shell=True)
            else:
                subprocess.Popen('explorer /select,"%s"' % abs_p, shell=True)
            return {"ok": True}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def delete_to_trash(self, path):
        """把文件/文件夹移入回收站/废纸篓（可恢复），不做永久删除。

        Windows 用 SHFileOperationW(FOF_ALLOWUNDO)；macOS 交给 Finder
        （osascript）；Linux 尝试 gio trash。"""
        try:
            abs_p = safe_join_allowed(str(path or ""))
            if not abs_p or not os.path.exists(abs_p):
                return {"ok": False, "error": "路径不存在"}
            if sys.platform == "darwin":
                script = (
                    'tell application "Finder" to delete '
                    '(POSIX file "%s" as alias)' % abs_p.replace('"', '\\"')
                )
                ret = subprocess.run(["osascript", "-e", script],
                                     capture_output=True, timeout=15)
                if ret.returncode == 0:
                    return {"ok": True}
                return {"ok": False, "error": "删除失败: "
                        + ret.stderr.decode("utf-8", "replace")[:200]}
            if sys.platform != "win32":
                ret = subprocess.run(["gio", "trash", abs_p],
                                     capture_output=True, timeout=15)
                if ret.returncode == 0:
                    return {"ok": True}
                return {"ok": False, "error": "删除失败（需要 gio trash 支持）"}
            # Windows：SHFILEOPSTRUCTW：hwnd, wFunc, pFrom(双\0结尾), pTo, fFlags,
            #          fAnyOperationsAborted, hNameMappings, lpszProgressTitle
            buf = ctypes.create_unicode_buffer(abs_p)
            class SHFILEOPSTRUCTW(ctypes.Structure):
                _fields_ = [
                    ("hwnd", ctypes.c_void_p),
                    ("wFunc", ctypes.c_uint),
                    ("pFrom", ctypes.c_wchar_p),
                    ("pTo", ctypes.c_wchar_p),
                    ("fFlags", ctypes.c_uint16),
                    ("fAnyOperationsAborted", ctypes.c_int),
                    ("hNameMappings", ctypes.c_void_p),
                    ("lpszProgressTitle", ctypes.c_wchar_p),
                ]
            FO_DELETE = 3
            FOF_ALLOWUNDO = 0x40        # 进回收站
            FOF_NOCONFIRMATION = 0x10   # 不弹系统确认（确认在应用内做）
            FOF_SILENT = 0x4            # 不显示进度对话框
            FOF_NOERRORUI = 0x400       # 出错不弹系统 UI
            op = SHFILEOPSTRUCTW()
            op.hwnd = None
            op.wFunc = FO_DELETE
            op.pFrom = buf.value + "\0"   # pFrom 必须双 \0 结尾
            op.pTo = None
            op.fFlags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI
            ret = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op))
            if ret == 0 and not op.fAnyOperationsAborted:
                return {"ok": True}
            return {"ok": False, "error": "删除失败（错误码 %d）" % ret}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def rename_path(self, path, new_name):
        """在同目录内重命名文件/文件夹。new_name 为纯文件名（可含扩展名）。"""
        try:
            abs_p = safe_join_allowed(str(path or ""))
            if not abs_p or not os.path.exists(abs_p):
                return {"ok": False, "error": "路径不存在"}
            name = str(new_name or "").strip()
            if not name:
                return {"ok": False, "error": "名称不能为空"}
            if name in (".", "..") or any(c in name for c in '\\/:*?"<>|'):
                return {"ok": False, "error": "名称含非法字符 \\ / : * ? \" < > |"}
            parent = os.path.dirname(abs_p)
            new_p = os.path.join(parent, name)
            if os.path.exists(new_p):
                return {"ok": False, "error": "同名文件已存在: " + name}
            os.rename(abs_p, new_p)
            return {"ok": True, "path": new_p, "name": name}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def create_file(self, folder, name):
        """在指定文件夹新建空 md 文件（不覆盖已存在文件）。"""
        try:
            abs_dir = safe_join_allowed(str(folder or ""))
            if not abs_dir or not os.path.isdir(abs_dir):
                return {"ok": False, "error": "目录不存在"}
            name = str(name or "").strip()
            if not name:
                return {"ok": False, "error": "名称不能为空"}
            if name in (".", "..") or any(c in name for c in '\\/:*?"<>|'):
                return {"ok": False, "error": "名称含非法字符 \\ / : * ? \" < > |"}
            if not name.lower().endswith((".md", ".markdown", ".txt")):
                name += ".md"   # 自动补扩展名
            new_p = os.path.join(abs_dir, name)
            if os.path.exists(new_p):
                return {"ok": False, "error": "同名文件已存在: " + name}
            with open(new_p, "w", encoding="utf-8") as f:
                f.write("")
            return {"ok": True, "path": new_p, "name": name}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def save_file(self, path, content, encoding="utf-8"):
        return save_text_file(path, content, encoding)

    def log(self, msg):
        """前端 JS 侧日志上报（排障用）。"""
        _dbg_log(f"[JS] {msg}")
        return {"ok": True}

    def get_prefs(self):
        """读取持久化偏好（JSON 文件）。

        窗口由 html= 直接灌入、无真实站点源（opaque origin），WebView 的
        localStorage 不落盘，进程退出即丢失。所以所有"记住的设置"统一走
        原生桥存到数据目录 prefs.json（Windows %LOCALAPPDATA%\\MD软件 /
        macOS ~/Library/Application Support/MD软件）。"""
        try:
            d = _data_dir()
            with open(os.path.join(d, "prefs.json"), encoding="utf-8") as f:
                return {"ok": True, "prefs": json.load(f)}
        except FileNotFoundError:
            return {"ok": True, "prefs": {}}
        except Exception as e:
            return {"ok": False, "error": str(e), "prefs": {}}

    def set_prefs(self, prefs_json):
        """整体写入偏好（前端每次传全量 JSON 字符串，原子替换写入）。"""
        try:
            data = json.loads(prefs_json or "{}")
            if not isinstance(data, dict):
                return {"ok": False, "error": "prefs 必须是 JSON 对象"}
            d = _data_dir()
            os.makedirs(d, exist_ok=True)
            tmp = os.path.join(d, "prefs.json.tmp")
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=1)
            os.replace(tmp, os.path.join(d, "prefs.json"))
            return {"ok": True}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def default_dir(self):
        return DEFAULT_BROWSE_DIR

    def pick_file(self):
        """原生文件选择框：返回所选文件的真实绝对路径（浏览器模式做不到）。"""
        try:
            import webview
            result = webview.windows[0].create_file_dialog(
                webview.OPEN_DIALOG,
                allow_multiple=False,
                file_types=(
                    "Markdown (*.md;*.markdown;*.txt)",
                    "所有文件 (*.*)",
                ),
            )
            if result:
                return {"ok": True, "path": result[0]}
            return {"ok": False, "error": "cancel"}
        except Exception as e:
            return {"ok": False, "error": f"选择失败: {e}"}

    def copy_to_clipboard(self, text):
        """原生写入系统剪贴板（绕过 WebView 对网页剪贴板的拦截）。
        平台分支：Windows 用 Win32 API（ctypes，零依赖，最可靠）；
        macOS 用系统自带 pbcopy；其他平台回退 tkinter。"""
        if text is None:
            text = ""
        text = str(text)
        if not text:
            return {"ok": True}
        err = ""
        if sys.platform == "win32":
            # 优先 Win32 原生方案
            try:
                ok, e = _win32_clipboard_write(text)
                if ok:
                    return {"ok": True}
                # 偶发被别的进程占用，err 里记录，但不致命
                err = e or ""
            except Exception as e:
                err = f"{type(e).__name__}: {e}"
        elif sys.platform == "darwin":
            # macOS 自带 pbcopy，UTF-8 文本最可靠
            try:
                ret = subprocess.run(["pbcopy"], input=text.encode("utf-8"), timeout=5)
                if ret.returncode == 0:
                    return {"ok": True}
                err = "pbcopy 返回非零"
            except Exception as e:
                err = f"{type(e).__name__}: {e}"
        # 回退：tkinter（标准库，装了 Tk 的系统均可用）
        try:
            import tkinter as tk
            root = tk.Tk()
            root.withdraw()
            root.clipboard_clear()
            root.clipboard_append(text)
            root.update()
            root.destroy()
            return {"ok": True}
        except Exception as e2:
            return {"ok": False, "error": f"{err or 'win32 失败'}; tkinter 回退: {type(e2).__name__}: {e2}"}

    def pick_folder(self):
        """原生文件夹选择框：返回所选目录的绝对路径。"""
        try:
            import webview
            result = webview.windows[0].create_file_dialog(webview.FOLDER_DIALOG)
            if result:
                return {"ok": True, "path": result}
            return {"ok": False, "error": "cancel"}
        except Exception as e:
            return {"ok": False, "error": f"选择失败: {e}"}

    def pick_save_file(self, default_name=""):
        """原生保存对话框：返回用户选择的保存路径（用于导出搜索结果等）。
        若用户未输入扩展名，自动补 .md。"""
        try:
            import webview
            name = (default_name or "").strip() or "搜索结果.md"
            try:
                result = webview.windows[0].create_file_dialog(
                    webview.SAVE_DIALOG,
                    directory=DEFAULT_BROWSE_DIR,
                    save_filename=name,
                    file_types=("Markdown (*.md)", "所有文件 (*.*)"),
                )
            except TypeError:
                # 旧版 pywebview 不支持 save_filename 参数
                result = webview.windows[0].create_file_dialog(
                    webview.SAVE_DIALOG,
                    directory=DEFAULT_BROWSE_DIR,
                    file_types=("Markdown (*.md)", "所有文件 (*.*)"),
                )
            if not result:
                return {"ok": False, "error": "cancel"}
            path = result[0] if isinstance(result, (tuple, list)) else result
            if not path:
                return {"ok": False, "error": "cancel"}
            if not str(path).lower().endswith((".md", ".markdown", ".txt")):
                path = str(path) + ".md"
            return {"ok": True, "path": path}
        except Exception as e:
            return {"ok": False, "error": f"选择失败: {e}"}

    def _scan_tree(self, root):
        """同步递归扫描 root 下全部 .md/.markdown/.mdown（跳过垃圾目录）。
        返回 (files, total, capped)；发布日期并行读取。上限 5000。"""
        exts = (".md", ".markdown", ".mdown")
        raw = []   # (path, name, rel, mtime, size)
        total = 0
        capped = False
        MAX = 5000
        for dirpath, dirnames, filenames in os.walk(root):
            _prune_junk_dirs(dirnames)
            for fn in filenames:
                if fn.lower().endswith(exts):
                    total += 1
                    full = os.path.join(dirpath, fn)
                    try:
                        st = os.stat(full)
                        mtime, size = st.st_mtime, st.st_size
                    except OSError:
                        mtime, size = 0, 0
                    raw.append((full, fn, os.path.relpath(full, root), mtime, size))
                    if len(raw) >= MAX:
                        capped = True
                        break
            if capped:
                break
        # 发布日期并行读取（I/O 密集，线程池收益明显）
        if raw:
            with ThreadPoolExecutor(max_workers=16) as pool:
                dates = list(pool.map(
                    lambda t: read_pub_date(t[0], t[3]), raw))
        else:
            dates = []
        files = [
            {
                "path": t[0], "name": t[1], "rel": t[2],
                "mtime": t[3], "size": t[4], "pub_date": d,
            }
            for t, d in zip(raw, dates)
        ]
        files.sort(key=lambda x: x["rel"].lower())
        return files, total, capped

    def _maybe_bg_refresh(self, root, root_key):
        """后台静默重扫某目录：绝不阻塞当前请求。扫完后更新双层缓存，
        并通知前端（若前端仍停留在该目录则自动重载列表）。"""
        with _TREE_REFRESHING_LOCK:
            if root_key in _TREE_REFRESHING:
                return
            _TREE_REFRESHING.add(root_key)

        def worker():
            try:
                files, total, capped = self._scan_tree(root)
                with _TREE_SCAN_CACHE_LOCK:
                    if len(_TREE_SCAN_CACHE) > 16:
                        _TREE_SCAN_CACHE.clear()
                    _TREE_SCAN_CACHE[root_key] = (time.time(), files, total, capped)
                _tree_disk_store(root_key, files, total, capped)
                flush_pub_date_cache()
                max_mtime = max((f.get("mtime") or 0) for f in files) if files else 0
                payload = json.dumps({
                    "root": root, "total": total, "count": len(files),
                    "maxMtime": max_mtime,
                }, ensure_ascii=False)
                try:
                    import webview
                    if webview.windows:
                        webview.windows[0].evaluate_js(
                            "window.__onTreeScanRefresh && window.__onTreeScanRefresh("
                            + payload + ")")
                except Exception:
                    pass
            except Exception:
                pass
            finally:
                with _TREE_REFRESHING_LOCK:
                    _TREE_REFRESHING.discard(root_key)

        threading.Thread(target=worker, daemon=True).start()

    def search_md_recursive(self, root, name_filter=""):
        """递归列出 root 下全部 .md/.markdown/.mdown 文件（含子目录），
        可选按文件名过滤（子串，忽略大小写）。结果按相对路径排序，上限 5000。

        性能策略（保证"除首次外永远秒回"）：
        1. 内存缓存命中 → 立即返回；超过 TTL 则同时触发后台静默刷新，
           刷新完成后通知前端自动更新列表。
        2. 内存未命中但磁盘快照存在（跨进程/重启复用）→ 立即返回快照，
           同时触发后台刷新。
        3. 两者皆无（该目录应用史上第一次访问）→ 同步扫描（仅此一次慢），
           结果写入内存 + 磁盘。
        另：跳过常见垃圾目录；发布日期读取并行化。"""
        root = (root or "").strip()
        if not root or not os.path.isdir(root):
            return {"ok": False, "error": "目录不存在", "files": []}
        try:
            flt = name_filter.strip().lower()
            root_key = os.path.normcase(os.path.abspath(root))

            # 1) 取完整扫描列表：内存 → 磁盘快照 → 同步扫描
            with _TREE_SCAN_CACHE_LOCK:
                cached = _TREE_SCAN_CACHE.get(root_key)
            if cached is None:
                cached = _tree_disk_snapshot(root_key)
                if cached is not None:
                    with _TREE_SCAN_CACHE_LOCK:
                        _TREE_SCAN_CACHE[root_key] = cached
            if cached is not None:
                all_files, total_out, capped_out = cached[1], cached[2], cached[3]
                if time.time() - cached[0] > _TREE_SCAN_TTL:
                    self._maybe_bg_refresh(root, root_key)   # 旧了：后台刷新
            else:
                all_files, total_out, capped_out = self._scan_tree(root)
                with _TREE_SCAN_CACHE_LOCK:
                    if len(_TREE_SCAN_CACHE) > 16:
                        _TREE_SCAN_CACHE.clear()
                    _TREE_SCAN_CACHE[root_key] = (time.time(), all_files, total_out, capped_out)
                _tree_disk_store(root_key, all_files, total_out, capped_out)
                flush_pub_date_cache()   # 新读的文件头日期落盘，下次冷启动复用

            # 2) 按文件名过滤（在缓存列表上做，瞬间完成）
            if flt:
                files = [f for f in all_files if flt in f["name"].lower()]
            else:
                files = all_files
            return {
                "ok": True, "files": files, "total": total_out,
                "matched": len(files), "capped": capped_out, "root": root,
            }
        except Exception as e:
            return {"ok": False, "error": f"搜索失败: {e}", "files": []}

    def read_image_base64(self, path):
        """读取本地图片并以 base64 返回，供前端内联显示。

        预览渲染用 WebView2 加载内联 HTML，相对路径无基准 URL 可解析，且
        WebView2 默认禁止网页访问 file:// 本地文件。把本地图片读成 base64
        data URI 内联到 <img>，即可离线、单文件正常显示，不受上述限制影响。
        带大小上限（12MB），防止超大图撑爆内存。"""
        MAX_BYTES = 12 * 1024 * 1024
        abs_p = safe_join_allowed(path or "")
        if not abs_p or not os.path.isfile(abs_p):
            return {"ok": False, "error": "图片不存在"}
        try:
            size = os.path.getsize(abs_p)
            if size > MAX_BYTES:
                return {"ok": False, "error": f"图片过大（>12MB，实际 {size // 1024 // 1024}MB）"}
            with open(abs_p, "rb") as f:
                data = f.read()
            mime = mimetypes.guess_type(abs_p)[0] or "application/octet-stream"
            return {
                "ok": True,
                "data": base64.b64encode(data).decode("ascii"),
                "mime": mime,
            }
        except Exception as e:
            return {"ok": False, "error": f"读取失败: {e}"}

    def save_pasted_image(self, folder, mime, data_b64, name_hint=""):
        """把剪贴板/拖入的图片（base64）存到 folder，返回相对文件名供 md 引用。"""
        try:
            raw = base64.b64decode(str(data_b64 or ""))
            if not raw:
                return {"ok": False, "error": "图片数据为空"}
            mt = str(mime or "").lower()
            ext_map = {
                "image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg",
                "image/gif": ".gif", "image/webp": ".webp", "image/bmp": ".bmp",
            }
            ext = ext_map.get(mt, "")
            if not ext:
                hint = str(name_hint or "").lower()
                for e in (".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"):
                    if hint.endswith(e):
                        ext = ".jpg" if e == ".jpeg" else e
                        break
            if not ext:
                ext = ".png"
            return _save_image_bytes(folder, raw, ext)
        except Exception as e:
            return {"ok": False, "error": "保存图片失败: %s" % e}

    def paste_image_from_clipboard(self, folder):
        """直接从 Windows 系统剪贴板读取图片并落盘（前端 paste 事件兜底）。

        WebView2 的 clipboardData.items 有时拿不到图片（尤其系统截图 Ctrl+V），
        此时前端 preventDefault 后调本接口，用 Win32 剪贴板读图，绕过 WebView 限制。"""
        try:
            from PIL import ImageGrab
            img = ImageGrab.grabclipboard()
            if img is None:
                return {"ok": False, "error": "剪贴板里没有图片"}
            import io
            bio = io.BytesIO()
            if isinstance(img, (list, tuple)):   # 复制的是图片文件：取第一个存在的
                for p in img:
                    if os.path.isfile(str(p)):
                        with open(str(p), "rb") as f:
                            raw = f.read()
                        ext = os.path.splitext(str(p))[1].lower() or ".png"
                        if ext not in (".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"):
                            ext = ".png"
                        return _save_image_bytes(folder, raw, ext)
                return {"ok": False, "error": "剪贴板里没有图片文件"}
            if not hasattr(img, "save"):
                return {"ok": False, "error": "剪贴板内容不是图片"}
            img.save(bio, format="PNG")
            return _save_image_bytes(folder, bio.getvalue(), ".png")
        except Exception as e:
            _dbg_log(f"paste_image_from_clipboard 失败: {e}")
            return {"ok": False, "error": "读取剪贴板图片失败: %s" % e}

    def search_md_text(self, root, text_query, name_filter="", case_sensitive=False):
        """递归扫描 root 下全部 .md/.markdown/.mdown（含子目录），按内容关键词
        全文匹配。返回每个命中文件的相对路径、命中行号与行内容，支持可选文件名
        过滤与区分大小写。封顶以避免极端目录拖垮：文件 5000 / 每文件命中行 100 /
        总命中行 20000。"""
        root = (root or "").strip()
        q = (text_query or "").strip()
        if not root or not os.path.isdir(root):
            return {"ok": False, "error": "目录不存在", "files": []}
        if not q:
            return {"ok": False, "error": "请输入要搜索的内容关键词", "files": []}
        try:
            flt = name_filter.strip().lower()
            exts = (".md", ".markdown", ".mdown")
            hits = []
            total_files = 0
            matched_files = 0
            capped = False
            MAX_FILES = 5000
            MAX_HITS_PER_FILE = 100
            MAX_TOTAL_HITS = 20000
            needle = q if case_sensitive else q.lower()
            for dirpath, dirnames, filenames in os.walk(root):
                _prune_junk_dirs(dirnames)
                if capped:
                    break
                for fn in filenames:
                    if not fn.lower().endswith(exts):
                        continue
                    total_files += 1
                    if flt and flt not in fn.lower():
                        continue
                    full = os.path.join(dirpath, fn)
                    try:
                        try:
                            with open(full, encoding="utf-8") as fh:
                                content = fh.read()
                        except UnicodeDecodeError:
                            with open(full, encoding="gbk", errors="replace") as fh:
                                content = fh.read()
                    except OSError:
                        continue
                    file_hits = []
                    for i, line_text in enumerate(content.split("\n"), 1):
                        hay = line_text if case_sensitive else line_text.lower()
                        if needle in hay:
                            file_hits.append({"line": i, "text": line_text})
                            if len(file_hits) >= MAX_HITS_PER_FILE:
                                break
                    if file_hits:
                        matched_files += 1
                        hits.append({
                            "path": full,
                            "name": fn,
                            "rel": os.path.relpath(full, root),
                            "hit_count": len(file_hits),
                            "hits": file_hits,
                        })
                    if total_files >= MAX_FILES:
                        capped = True
                        break
                    if sum(len(h["hits"]) for h in hits) >= MAX_TOTAL_HITS:
                        capped = True
                        break
            hits.sort(key=lambda x: x["rel"].lower())
            return {
                "ok": True, "files": hits, "root": root,
                "total_files": total_files, "matched_files": matched_files,
                "total_hits": sum(len(h["hits"]) for h in hits),
                "capped": capped, "query": q,
            }
        except Exception as e:
            return {"ok": False, "error": f"搜索失败: {e}", "files": []}


# ---------------------------------------------------------------------------
# 单实例 + 外部打开：双击 .md 文件时，若程序已在运行，则把文件路径通过本地
# TCP 交给已有窗口（开新标签页），而不是再启动一个 exe 窗口。
# ---------------------------------------------------------------------------
_IPC_PORT = 18777
_IPC_TOKEN = b"MD_SOFTWARE_IPC_V1\n"


def _ipc_try_send(path):
    """若已有实例在监听，则把文件路径发过去并等待对方确认。

    返回：
      "ok"  —— 对方确认已打开（本进程应直接退出，不重复开窗口）
      "no"  —— 对方存在但窗口已不可用的僵死实例（未确认打开），本进程应自行打开
      None  —— 没有任何实例在监听，本进程应自行打开
    """
    import socket
    try:
        s = socket.create_connection(("127.0.0.1", _IPC_PORT), timeout=1.0)
    except OSError:
        return None
    try:
        s.sendall(_IPC_TOKEN + path.encode("utf-8", "replace") + b"\n")
        # 等待对方 ACK（最多 2 秒），确认其确实打开了文件
        s.settimeout(2.0)
        try:
            ack = b""
            while not ack.endswith(b"\n"):
                chunk = s.recv(256)
                if not chunk:
                    break
                ack += chunk
            if ack.startswith(b"OK"):
                return "ok"
        except socket.timeout:
            pass
        return "no"
    finally:
        s.close()


def _ipc_start_server(on_open):
    """启动监听线程；收到带 token 的文件路径后回调 on_open(path)。

    仅当 pywebview 仍有活动窗口时才真正打开文件并回 ACK "OK"；
    若窗口已不存在（僵死实例），则静默丢弃并关闭连接，让发送方自行打开，
    避免「发了路径就退出，结果什么都没开」的空白问题。"""
    import socket
    import threading
    import webview

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        srv.bind(("127.0.0.1", _IPC_PORT))
    except OSError:
        return None
    srv.listen(8)
    srv.settimeout(1.0)

    def loop():
        while True:
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            try:
                conn.settimeout(2.0)
                data = b""
                while not data.endswith(b"\n"):
                    chunk = conn.recv(4096)
                    if not chunk:
                        break
                    data += chunk
                if data.startswith(_IPC_TOKEN):
                    payload = data[len(_IPC_TOKEN):].strip()
                    if payload and webview.windows:
                        try:
                            on_open(payload.decode("utf-8", "replace"))
                            try:
                                conn.sendall(b"OK\n")
                            except OSError:
                                pass
                        except Exception:
                            pass
            except OSError:
                pass
            finally:
                try:
                    conn.close()
                except OSError:
                    pass

    t = threading.Thread(target=loop, daemon=True)
    t.start()
    return srv


def _win32_clipboard_write(text):
    """返回 (成功?, 错误信息)。用 GlobalAlloc 分配可移动内存后交给系统托管。

    关键：必须显式声明 64 位原型（argtypes/restype），否则 ctypes 默认把
    句柄/指针按 32 位传递会被截断，在 64 位 Windows 上 GlobalLock /
    SetClipboardData 必然失败（表现为复制无效）。
    """
    import time
    from ctypes import wintypes
    CF_UNICODETEXT = 13
    GMEM_MOVEABLE = 0x0002
    kernel32 = ctypes.windll.kernel32
    user32 = ctypes.windll.user32

    # 显式声明 64 位原型，避免句柄/指针被截断
    kernel32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
    kernel32.GlobalAlloc.restype = ctypes.c_void_p
    kernel32.GlobalLock.argtypes = [ctypes.c_void_p]
    kernel32.GlobalLock.restype = ctypes.c_void_p
    kernel32.GlobalUnlock.argtypes = [ctypes.c_void_p]
    kernel32.GlobalUnlock.restype = wintypes.BOOL
    kernel32.GlobalFree.argtypes = [ctypes.c_void_p]
    kernel32.GlobalFree.restype = ctypes.c_void_p
    user32.OpenClipboard.argtypes = [ctypes.c_void_p]
    user32.OpenClipboard.restype = wintypes.BOOL
    user32.EmptyClipboard.restype = wintypes.BOOL
    user32.SetClipboardData.argtypes = [wintypes.UINT, ctypes.c_void_p]
    user32.SetClipboardData.restype = ctypes.c_void_p
    user32.CloseClipboard.restype = wintypes.BOOL

    nbytes = (len(text) + 1) * ctypes.sizeof(ctypes.c_wchar)
    hmem = kernel32.GlobalAlloc(GMEM_MOVEABLE, nbytes)
    if not hmem:
        return False, "GlobalAlloc 失败"
    try:
        lock = kernel32.GlobalLock(hmem)
        if not lock:
            kernel32.GlobalFree(hmem)
            return False, "GlobalLock 失败"
        try:
            src = ctypes.create_unicode_buffer(text)
            ctypes.memmove(lock, src, nbytes)
        finally:
            kernel32.GlobalUnlock(hmem)

        opened = False
        for _ in range(5):  # 剪贴板可能被其他进程短暂占用，重试几次
            if user32.OpenClipboard(0):
                opened = True
                break
            time.sleep(0.01)
        if not opened:
            kernel32.GlobalFree(hmem)
            return False, "OpenClipboard 失败（被占用）"

        try:
            user32.EmptyClipboard()
            if not user32.SetClipboardData(CF_UNICODETEXT, hmem):
                return False, "SetClipboardData 失败"
            # 成功后系统接管 hmem，不要再 GlobalFree
            return True, None
        finally:
            user32.CloseClipboard()
    except Exception as e:
        try:
            kernel32.GlobalFree(hmem)
        except Exception:
            pass
        return False, f"{type(e).__name__}: {e}"


# ---------------------------------------------------------------------------
# 构建自包含 HTML：把 style.css / 两个 JS 库 / app.js 内联进 index.html
# ---------------------------------------------------------------------------
def build_html(initial_file: str = "") -> str:
    def read(name):
        with open(os.path.join(STATIC_DIR, name), encoding="utf-8") as f:
            return f.read()

    html = read("index.html")
    css = read("style.css")
    purify = read("purify.min.js")
    marked = read("marked.min.js")
    appjs = read("app.js")

    # 防止内联 JS 中的 </script> 截断标签
    def safe_js(s):
        return s.replace("</script>", "<\\/script>")

    # 启动参数（双击 .md 关联文件时资源管理器会传绝对路径进来）
    open_js = json.dumps(initial_file or "", ensure_ascii=False)

    html = html.replace(
        '<link rel="stylesheet" href="/static/style.css" />',
        f"<style>\n{css}\n</style>",
    )
    html = html.replace(
        '<script src="/static/purify.min.js"></script>',
        f"<script>\n{safe_js(purify)}\n</script>",
    )
    html = html.replace(
        '<script src="/static/marked.min.js"></script>',
        f"<script>\n{safe_js(marked)}\n</script>",
    )
    html = html.replace(
        '<script src="/static/app.js"></script>',
        # 先注入桌面模式标记与待打开文件，再加载 app.js：
        # app.js 据此走 pywebview 原生桥（等待就绪），而不是 fetch 相对地址
        f'<script>window.__MD_DESKTOP__ = true; window.__MD_OPEN__ = {open_js};</script>\n'
        f"<script>\n{safe_js(appjs)}\n</script>",
    )
    return html


def _show_error(msg):
    if sys.platform == "win32":
        try:
            ctypes.windll.user32.MessageBoxW(0, msg, "MD 软件", 0)
            return
        except Exception:
            pass
    print(msg)


def main():
    # 双击关联的 .md 文件时，资源管理器以 `MD软件.exe "C:\path\file.md"` 启动
    initial_file = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else ""
    _dbg_log(f"启动: argv={sys.argv[1:]!r} initial={initial_file!r}")
    # 单实例：若已有「可用」实例在运行，把要打开的文件传给它并直接退出（不新开窗口）。
    #   - 对方已确认打开（返回 "ok"）→ 退出；
    #   - 对方是僵死实例（窗口没了、无法确认，返回 "no"）或根本没实例（None）
    #     → 不退出，本进程自己打开文件（避免出现「打开了却空白」的情况）。
    if initial_file:
        res = _ipc_try_send(initial_file)
        _dbg_log(f"IPC 结果: {res!r}")
        if res == "ok":
            return
    try:
        import webview

        html = build_html(initial_file)
        webview.create_window(
            "MD 软件", html=html, js_api=Api(),
            width=1200, height=800, min_size=(900, 600),
        )

        # 启动 IPC 服务器：接收后续双击的 .md 文件，在已有窗口里开新标签页
        def on_open(path):
            try:
                w = webview.windows[0]
                _dbg_log(f"IPC on_open: {path!r} windows={len(webview.windows)}")
                try:
                    w.restore()
                except Exception:
                    pass
                try:
                    w.show()
                except Exception:
                    pass
                try:
                    w.focus()
                except Exception:
                    pass
                w.evaluate_js(
                    "window.__openExternal && window.__openExternal(%s)"
                    % json.dumps(path, ensure_ascii=False)
                )
                _dbg_log("IPC evaluate_js 已调用")
            except Exception as e:
                _dbg_log(f"IPC on_open 失败: {type(e).__name__}: {e}")

        _ipc_start_server(on_open)

        webview.start()
    except Exception as e:
        # pywebview / WebView2 不可用：回退为本地服务 + 浏览器
        httpd = create_server(HOST, PORT)
        threading_serve(httpd)
        url = f"http://{HOST}:{PORT}/"
        webbrowser.open(url)
        _show_error(
            f"未能创建原生窗口（{type(e).__name__}: {e}）。\n\n"
            f"已改用浏览器模式打开：\n{url}\n\n"
            f"关闭此窗口将退出程序。"
        )
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass


def threading_serve(httpd):
    import threading
    threading.Thread(target=httpd.serve_forever, daemon=True).start()


if __name__ == "__main__":
    main()
