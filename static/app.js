/* ============================================================
   MD 软件 · 前端逻辑
   ============================================================ */
(function () {
  "use strict";

  // ---------- 状态 ----------
  const state = {
    mode: "split",       // edit | split | read（全局视图模式偏好）
    dark: false,
    treeDir: null,       // 文件树当前目录
    treeSort: "name",    // name | mtime（文件树排序方式）
    hideDirs: false,     // 文件树是否隐藏文件夹
    rawTreeEntries: null,// 最近一次目录的原始条目（本地排序/过滤用，免重新拉取）
    treeFilter: "",      // 文件树筛选关键词（空格分隔多个，AND 匹配）
    extLinks: true,      // 预览链接是否用系统浏览器打开
    metaFold: true,      // 文档信息卡是否折叠（默认收起）
    treeRecursive: false,// 文件树递归模式：平铺显示当前目录（含子目录）全部 md
    treeView: "flat",    // 文件树视图三态：flat 平铺 / tree 树形（文件夹分层可展开）/ recursive 递归
    treeFolder: false,   // 树形模式开关（treeView === "tree" 时为 true）
    autosave: true,      // 自动保存：停止输入 1 秒后写盘（已有路径的文档）
  };

  // 后台扫描刷新回调（Python 侧 _maybe_bg_refresh 扫完会调用）：
  // 若当前仍停留在被刷新的目录且数据有变化，自动静默重载列表。
  window.__onTreeScanRefresh = function (info) {
    if (!info || !info.root) return;
    const norm = (p) => String(p || "").toLowerCase().replace(/[\\/]+/g, "/");
    if (!state.treeDir || norm(state.treeDir) !== norm(info.root)) return;
    const cur = state.rawTreeEntries || [];
    if (cur.length === info.count) {
      let mx = 0;
      cur.forEach((e) => { if ((e.mtime || 0) > mx) mx = e.mtime; });
      if (Math.abs(mx - (info.maxMtime || 0)) < 1) return;   // 数据没变，不重绘
    }
    loadTree(info.root);
  };

  // ---------- 多标签页：一个窗口内打开多个 md 文档 ----------
  // 每个 tab：{id, name, path, encoding, dirty, content, scrollTop, selStart, selEnd}
  let tabs = [];
  let activeId = null;
  let _uid = 0;
  let _newCount = 0;

  function activeTab() { return tabs.find((t) => t.id === activeId) || null; }

  // 把编辑器当前内容（含滚动/选区）写回当前激活的 tab；切换标签前务必调用
  function syncActiveFromEditor() {
    const t = activeTab();
    if (!t) return;
    t.content = editor.value;
    t.scrollTop = editor.scrollTop;
    t.selStart = editor.selectionStart;
    t.selEnd = editor.selectionEnd;
  }

  function renderTabBar() {
    const bar = $("tabBar");
    if (!bar) return;
    bar.innerHTML = "";
    let actEl = null;
    tabs.forEach((t) => {
      const el = document.createElement("div");
      el.className = "tab" + (t.id === activeId ? " active" : "") + (t.dirty ? " dirty" : "");
      if (t.id === activeId) actEl = el;
      const nm = document.createElement("span");
      nm.className = "tab-name";
      nm.textContent = t.name;
      nm.title = t.path || "(未保存的新文档)";
      el.appendChild(nm);
      const cl = document.createElement("span");
      cl.className = "tab-close";
      cl.textContent = "×";
      cl.title = "关闭此文档";
      cl.addEventListener("click", (e) => { e.stopPropagation(); closeTab(t.id); });
      el.appendChild(cl);
      el.addEventListener("click", () => activateTab(t.id));
      // 双击标签：重命名（仅已保存到磁盘的文档）
      el.addEventListener("dblclick", () => { if (t.path) showRenameModal(t.path); });
      // 右键：标签上下文菜单（关闭右侧全部）
      el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        showTabCtx(e, t.id);
      });
      bar.appendChild(el);
    });
    // 打开/切换标签后，把活动标签横向滚进可视区（标签多时会被挤出屏幕外，
    // 导致"打开的笔记和上方导航对不上"的错觉）
    if (actEl) {
      try { actEl.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (err) {
        try { bar.scrollLeft = actEl.offsetLeft; } catch (e2) {}
      }
    }
  }

  // ---------- DOM ----------
  const $ = (id) => document.getElementById(id);
  const editor = $("editor");
  const preview = $("preview");
  const fileNameEl = $("fileName");
  const dirtyDot = $("dirtyDot");
  const statusEl = $("status");
  const statsEl = $("stats");
  const encodingEl = $("encoding");
  const treeEl = $("tree");
  const treePathEl = $("treePath");
  const outlinePanel = $("outlinePanel");
  const outlineList = $("outlineList");

  // ---------- marked 配置 ----------
  if (window.marked) {
    marked.setOptions({ gfm: true, breaks: false, headerIds: false, mangle: false });
  }

  // ---------- 通信适配层 ----------
  // 桌面端（pywebview）：走原生 Python API 桥接，完全不依赖本地 HTTP 服务。
  //   桥在页面加载后才注入，需等待就绪（window.__MD_DESKTOP__ 由 gui.py 注入标记）。
  // 浏览器/回退模式：直接 fetch 调用本地服务（有域名，相对地址可用）。
  const IS_DESKTOP = !!window.__MD_DESKTOP__;

  function pyApi() {
    try {
      const a = window.pywebview && window.pywebview.api;
      // pywebview 分两步注入：骨架阶段 api 是空对象 {}，方法清单由后台线程
      // 异步填充（finish.js _createApi）。只判对象存在会偶发
      // "api.open_file is not a function"（12-02 实锤），必须等关键方法就绪。
      if (a && typeof a.open_file === "function" && typeof a.save_file === "function") return a;
    } catch (e) {}
    return null;
  }

  let _pyWait = null;
  function waitForPyApi() {
    const api = pyApi();
    if (api) return Promise.resolve(api);
    if (!_pyWait) {
      _pyWait = new Promise((resolve) => {
        const t0 = Date.now();
        const timer = setInterval(() => {
          const a = pyApi();
          if (a) { clearInterval(timer); resolve(a); return; }
          if (Date.now() - t0 > 15000) { clearInterval(timer); resolve(null); }
        }, 50);
      });
    }
    return _pyWait;
  }

  async function desktopCall(fn) {
    const api = await waitForPyApi();
    if (!api) return { ok: false, error: "桌面桥接未就绪（pywebview api 超时）" };
    return await fn(api);
  }

  const API = {
    listDir(dir) {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.list_dir(dir || null));
      }
      const url = "/api/list" + (dir ? "?dir=" + encodeURIComponent(dir) : "");
      return fetch(url).then((r) => r.json());
    },
    openFile(path) {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.open_file(path));
      }
      return fetch("/api/open?path=" + encodeURIComponent(path)).then((r) => r.json());
    },
    saveFile(path, content, encoding) {
      const enc = encoding || "utf-8";
      if (IS_DESKTOP) {
        return desktopCall((api) => api.save_file(path, content, enc));
      }
      return fetch("/api/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, content, encoding: enc }),
      }).then((r) => r.json());
    },
    pickFile() {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.pick_file());
      }
      return Promise.resolve({ ok: false, error: "仅桌面端支持" });
    },
    pickFolder() {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.pick_folder());
      }
      return Promise.resolve({ ok: false, error: "仅桌面端支持" });
    },
    searchMdFiles(root, nameFilter) {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.search_md_recursive(root, nameFilter || ""));
      }
      return Promise.resolve({ ok: false, error: "仅桌面端支持" });
    },
    searchMdText(root, textQuery, nameFilter, caseSensitive) {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.search_md_text(root, textQuery, nameFilter || "", !!caseSensitive));
      }
      return Promise.resolve({ ok: false, error: "仅桌面端支持" });
    },
    pickSaveFile(defaultName) {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.pick_save_file(defaultName || ""));
      }
      return Promise.resolve({ ok: false, error: "仅桌面端支持" });
    },
    // 用系统默认浏览器打开外部链接（桌面端走原生桥）
    openExternal(url) {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.open_external(String(url || "")));
      }
      return Promise.resolve({ ok: false, error: "仅桌面端支持" });
    },
    // 偏好读写（桌面端走原生桥存磁盘；浏览器模式退回 localStorage）
    getPrefs() {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.get_prefs());
      }
      try { return Promise.resolve({ ok: true, prefs: JSON.parse(localStorage.getItem("md-prefs") || "{}") }); }
      catch (e) { return Promise.resolve({ ok: true, prefs: {} }); }
    },
    setPrefs(prefsJson) {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.set_prefs(prefsJson));
      }
      try { localStorage.setItem("md-prefs", prefsJson); } catch (e) {}
      return Promise.resolve({ ok: true });
    },
    // 在资源管理器中打开文件所在文件夹（文件则选中它）
    revealInExplorer(path) {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.reveal_in_explorer(String(path || "")));
      }
      return Promise.resolve({ ok: false, error: "仅桌面端支持" });
    },
    // 删除文件/文件夹到回收站（FOF_ALLOWUNDO，可恢复）
    deleteToTrash(path) {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.delete_to_trash(String(path || "")));
      }
      return Promise.resolve({ ok: false, error: "仅桌面端支持" });
    },
    // 同目录内重命名
    renamePath(path, newName) {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.rename_path(String(path || ""), String(newName || "")));
      }
      return Promise.resolve({ ok: false, error: "仅桌面端支持" });
    },
    // 在指定文件夹新建空 md 文件（不覆盖已有文件，自动补 .md 扩展名）
    createFile(folder, name) {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.create_file(String(folder || ""), String(name || "")));
      }
      return Promise.resolve({ ok: false, error: "仅桌面端支持" });
    },
    // 目录不存在时，按末段名称在附近目录树里浅层模糊匹配（后端实现）
    suggestDirs(path) {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.suggest_dirs(String(path || "")));
      }
      return Promise.resolve({ ok: false, matches: [] });
    },
    // 读取本地图片并 base64 内联（桌面端专用，绕过 WebView2 对 file:// 的拦截）
    readImage(absPath) {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.read_image_base64(absPath));
      }
      return Promise.resolve({ ok: false, error: "仅桌面端支持" });
    },
    // 把剪贴板/拖入的图片存到指定目录（桌面端专用），返回相对文件名供 md 引用
    savePastedImage(folder, mime, dataB64, nameHint) {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.save_pasted_image(
          String(folder || ""), String(mime || ""), String(dataB64 || ""), String(nameHint || "")));
      }
      return Promise.resolve({ ok: false, error: "仅桌面端支持" });
    },
    // WebView2 paste 事件拿不到图片时的兜底：直接读 Windows 系统剪贴板
    pasteClipboardImage(folder) {
      if (IS_DESKTOP) {
        return desktopCall((api) => api.paste_image_from_clipboard(String(folder || "")));
      }
      return Promise.resolve({ ok: false, error: "仅桌面端支持" });
    },
  };

  function setStatus(msg) { statusEl.textContent = msg; }

  // ---------- 偏好持久化 ----------
  // 窗口是 html= 灌入的 opaque origin，WebView2 的 localStorage 不落盘，
  // 所以桌面端统一走原生桥存 %LOCALAPPDATA%\MD软件\prefs.json（浏览器模式退回 localStorage）。
  const PREFS = {};
  function prefGet(key, defVal) {
    return (key in PREFS) ? PREFS[key] : defVal;
  }
  function prefSet(key, val) {
    PREFS[key] = val;
    try { API.setPrefs(JSON.stringify(PREFS)); } catch (e) {}
  }

  // 桌面端把关键日志写到 Python 侧文件（%LOCALAPPDATA%\MD软件\md_debug.log），便于排障
  function pyLog(msg) {
    if (!IS_DESKTOP) return;
    const a = pyApi();
    if (a && typeof a.log === "function") {
      try { a.log(String(msg)); } catch (e) {}
    }
  }

  // ---------- 加载兜底层 ----------
  function hideBoot() {
    const b = document.getElementById("boot");
    if (b) b.classList.add("hidden");
  }
  function bootError(msg) {
    const b = document.getElementById("boot");
    if (!b) return;
    b.classList.remove("hidden");
    b.classList.add("error");
    b.querySelector(".boot-text").textContent = String(msg);
  }

  function setDirty(v) {
    const t = activeTab();
    if (t) t.dirty = v;
    state.dirty = v;
    dirtyDot.classList.toggle("show", v);
    renderTabBar();
  }

  // ---------- 渲染预览 ----------
  function render() {
    const src = editor.value;
    // Front matter（--- 包围的元数据块）单独解析，渲染成信息卡，不混入正文
    const fm = parseFrontMatter(src);
    const body = fm.body;
    let html = "";
    try {
      // 行内代码用三个反引号（```文字```）的写法：先转成标准单反引号再解析，
      // 只处理同一行内成对出现的情况，不影响多行 ``` 代码块
      const normalized = body.replace(/```([^`\n]+?)```/g, "`$1`");
      html = marked.parse(normalized);
    } catch (e) {
      html = "<p style='color:#c00'>解析出错: " + e.message + "</p>";
    }
    const metaHtml = fm.meta ? buildMetaCard(fm.meta) : "";
    if (window.DOMPurify) {
      html = DOMPurify.sanitize(metaHtml + html, { ADD_ATTR: ["target"] });
    } else {
      html = metaHtml + html;
    }
    preview.innerHTML = html;
    decorateCodeBlocks();
    buildOutline();
    updateStats(body);
    // 把预览里的本地图片读成 base64 内联，解决 WebView2 无法访问本地文件的问题
    processPreviewImages();
  }

  // 预览图片内联：将 <img> 中的本地（相对 / file://）路径解析为绝对路径，
  // 经原生桥读成 base64 data URI 设回 src。网络图与已内联图保持不动。
  // marked 会把含中文/空格的图片路径转成百分号编码（如 01-封面.png → 01-%E5%B0%81...png），
  // 磁盘上是真实文件名，所以解析前必须解码；同时保留原串作为回退（兼容文件名里真含 % 的情况）。
  function decodeImgPath(p) {
    try { return decodeURIComponent(p); } catch (e) { return p; }
  }
  function resolveImgSrc(src, baseDir, noDecode) {
    if (!src) return null;
    if (/^(https?:|data:|blob:)/i.test(src)) return null; // 网络 / 已内联，跳过
    let p = noDecode ? String(src) : decodeImgPath(String(src));
    if (/^file:\/\//i.test(p)) {
      p = p.replace(/^file:\/\//i, "").replace(/^\/+/, ""); // 去掉 file:// 与多余斜杠
    }
    // 已是绝对路径（Windows 盘符 或 / 开头）
    if (/^[A-Za-z]:[\\/]/.test(p) || p.charAt(0) === "/" || p.charAt(0) === "\\") {
      return p;
    }
    // 相对路径：基于 md 文件所在目录补全
    if (!baseDir) return null;
    const sep = baseDir.indexOf("\\") >= 0 ? "\\" : "/";
    return baseDir.replace(/[\\/]+$/, "") + sep + p.replace(/^\.\/+/, "");
  }

  async function processPreviewImages() {
    const t = activeTab();
    const baseDir = t && t.path ? dirname(t.path) : null;
    // 未保存文档 baseDir 为空：绝对路径图片仍可被 resolveImgSrc 解析并内联
    const imgs = preview.querySelectorAll("img");
    for (const img of imgs) {
      const src = img.getAttribute("src") || "";
      // 候选路径：解码后的真实文件名优先，原始（百分号编码）串回退
      const candidates = [...new Set([
        resolveImgSrc(src, baseDir, false),
        resolveImgSrc(src, baseDir, true),
      ].filter(Boolean))];
      if (!candidates.length) continue;
      let done = false, lastErr = "";
      for (const abs of candidates) {
        try {
          const r = await API.readImage(abs);
          if (r && r.ok) {
            img.src = "data:" + (r.mime || "image/png") + ";base64," + r.data;
            img.removeAttribute("data-img-miss");
            done = true;
            break;
          }
          lastErr = (r && r.error) || "读取失败";
        } catch (e) {
          lastErr = "调用失败: " + (e && e.message);
        }
      }
      if (!done) {
        img.setAttribute("data-img-miss", lastErr);
        pyLog("图片内联失败: " + candidates.join(" | ") + " -> " + lastErr);
      }
    }
  }

  // 给每个代码块（pre）加悬停「复制」按钮：一键复制整块内容，无需手动拖选
  function decorateCodeBlocks() {
    preview.querySelectorAll("pre").forEach((pre) => {
      if (pre.querySelector(".code-copy-btn")) return;
      pre.classList.add("code-block");
      const btn = document.createElement("button");
      btn.className = "code-copy-btn";
      btn.type = "button";
      btn.textContent = "复制";
      btn.title = "复制代码块内容";
      btn.addEventListener("mousedown", (e) => e.preventDefault()); // 不抢选区
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        // 只取 <code> 的文本（按钮是 pre 的直接子节点，若取 pre.innerText 会把"复制"二字带上）
        const codeEl = pre.querySelector("code") || pre;
        const text = (codeEl.innerText || codeEl.textContent || "").replace(/\n$/, "");
        copyText(text);
        btn.textContent = "已复制 ✓";
        setTimeout(() => { btn.textContent = "复制"; }, 1500);
      });
      pre.appendChild(btn);
    });
  }

  // ---------- 大纲 ----------
  // 把编辑框滚动到指定行（编辑模式下点大纲用）
  // 编辑模式点大纲：按"标题文本 + 第几次出现"在源码里定位行号。
  // 不能用预览标题下标对位源码行——代码块里的 # 注释、引用内标题等
  // 会让正则扫出的行数与预览标题数不一致，后面的标题全部错位（12-13 实锤）。
  function normHeadingText(s) {
    return s.replace(/\s+/g, " ").trim().replace(/[*_`\\]/g, "").trim();
  }
  function findHeadingSourceLine(text, occ) {
    const target = normHeadingText(text || "");
    if (!target) return null;
    const lines = editor.value.split("\n");
    const hits = [];
    let fallback = -1;   // 兜底：正文行本身等于标题文本（setext 样式标题无 # 前缀）
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^ {0,3}(?:>\s*)*#{1,6}\s+(.*?)\s*$/);
      if (m) {
        // 去掉 ATX 收尾的 #（"## 标题 ##"），再做归一化比较
        const t = normHeadingText(m[1].replace(/\s+#+\s*$/, ""));
        if (t === target) hits.push(i);
        continue;
      }
      if (fallback === -1 && lines[i].trim() && normHeadingText(lines[i]) === target) {
        // 确认下一行是 setext 下划线（=== 或 ---），避免正文同名句子误跳
        const nxt = (lines[i + 1] || "").trim();
        if (/^(=+|-+)\s*$/.test(nxt)) fallback = i;
      }
    }
    if (hits.length) return hits[Math.min(occ || 0, hits.length - 1)];
    return fallback >= 0 ? fallback : null;
  }

  function jumpEditorToLine(lineIdx) {
    const lines = editor.value.split("\n");
    const lh = parseFloat(getComputedStyle(editor).lineHeight) || 24;
    // 目标滚动位置：标题行约在视口上 1/3 处；超出最大滚动量则钳制（短文档滚到底即可）
    const target = Math.min(
      Math.max(0, lineIdx * lh - editor.clientHeight / 3),
      Math.max(0, editor.scrollHeight - editor.clientHeight)
    );
    const pos = lineIdx > 0 ? lines.slice(0, lineIdx).join("\n").length + 1 : 0;
    // preventScroll 聚焦，避免 focus 本身触发滚动
    try { editor.focus({ preventScroll: true }); } catch (e) { editor.focus(); }
    editor.setSelectionRange(pos, pos);
    editor.scrollTop = target;
    // Chromium 在聚焦+选区变化后的某个时刻会异步执行"光标滚入可视区"，
    // 把编辑器强制滚到光标（底边对齐），覆盖上面设置的滚动位置（12-13 实锤，
    // 且后台/失焦窗口下时机不定，固定延时补偿不可靠）。
    // 守卫方案：跳转后 600ms 内，凡把滚动拉离目标位置的 scroll 事件一律纠正；
    // 用户主动滚动（滚轮/触摸/键盘/按下编辑器）则立即解除守卫。
    let cancelled = false;
    const cleanup = () => {
      editor.removeEventListener("scroll", onScroll);
      window.removeEventListener("wheel", cancel, true);
      window.removeEventListener("touchstart", cancel, true);
      window.removeEventListener("keydown", cancel, true);
      editor.removeEventListener("mousedown", cancel, true);
      clearTimeout(timer);
    };
    const cancel = () => { cancelled = true; cleanup(); };
    const onScroll = () => {
      if (cancelled) return cleanup();
      if (Math.abs(editor.scrollTop - target) > 1) editor.scrollTop = target;
    };
    const timer = setTimeout(cleanup, 600);
    editor.addEventListener("scroll", onScroll);
    window.addEventListener("wheel", cancel, true);
    window.addEventListener("touchstart", cancel, true);
    window.addEventListener("keydown", cancel, true);
    editor.addEventListener("mousedown", cancel, true);
  }

  // 大纲折叠状态：key 为 "层级:标题文本"，跨重建保留（buildOutline 会在
  // 每次渲染/内容变化后重建 DOM）。默认全部展开，点箭头折叠/展开该节子级。
  const outlineCollapsed = new Set();
  let outlineParentKeys = [];   // 最近一次 buildOutline 收集的所有"有子级"的标题 key，供一键折叠/展开

  function buildOutline() {
    outlineList.innerHTML = "";
    outlineParentKeys = [];   // 每次重建重新收集"有子级"的标题
    const heads = Array.from(preview.querySelectorAll("h1,h2,h3,h4"));
    // 同名标题的出现序号：编辑模式按"文本+第几次出现"定位源码行（findHeadingSourceLine）
    const occCount = new Map();
    // 按层级组装树：stack 维护当前的祖先链
    const root = { level: 0, children: [] };
    const stack = [root];
    heads.forEach((h, idx) => {
      const level = +h.tagName[1];
      const hKey = h.textContent.replace(/\s+/g, " ").trim();
      const hOcc = occCount.get(hKey) || 0;
      occCount.set(hKey, hOcc + 1);
      const node = {
        level, idx, hText: hKey, hOcc: hOcc,
        text: h.textContent, children: [],
      };
      while (stack.length > 1 && stack[stack.length - 1].level >= level) stack.pop();
      stack[stack.length - 1].children.push(node);
      stack.push(node);
    });
    if (!root.children.length) return;

    // 跳转逻辑（与原平铺版一致：编辑模式滚编辑框，其余模式滚预览）
    function jump(node) {
      const h = heads[node.idx];
      if (!h) return;
      if (state.mode === "edit") {
        const line = findHeadingSourceLine(node.hText, node.hOcc);
        if (line != null) jumpEditorToLine(line);
        else setStatus("未能在正文中定位该标题");
        return;
      }
      const pane = previewPane;
      if (!pane) return;
      const pr = pane.getBoundingClientRect();
      const hr = h.getBoundingClientRect();
      const top = pane.scrollTop + (hr.top - pr.top) - 12;
      try {
        pane.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
      } catch (err) {
        pane.scrollTop = Math.max(0, top);
      }
    }

    function renderNodes(nodes, parentUl) {
      nodes.forEach((node) => {
        const li = document.createElement("li");
        li.className = "lv" + node.level;
        const row = document.createElement("div");
        row.className = "ol-row";
        // 有子标题的节点显示折叠箭头
        if (node.children.length) {
          const key = node.level + ":" + node.text;
          const collapsed = outlineCollapsed.has(key);
          const arrow = document.createElement("span");
          arrow.className = "ol-arrow" + (collapsed ? " closed" : "");
          arrow.textContent = "▾";
          arrow.title = collapsed ? "展开子标题" : "折叠子标题";
          arrow.addEventListener("click", (e) => {
            e.stopPropagation();
            if (outlineCollapsed.has(key)) outlineCollapsed.delete(key);
            else outlineCollapsed.add(key);
            buildOutline();   // 重建以应用折叠
          });
          row.appendChild(arrow);
          li.classList.add("has-kids");
          if (collapsed) li.classList.add("ol-collapsed");
          outlineParentKeys.push(key);
        } else {
          const pad = document.createElement("span");
          pad.className = "ol-arrow empty";
          row.appendChild(pad);
        }
        const lbl = document.createElement("span");
        lbl.className = "ol-lbl";
        lbl.textContent = node.text;
        lbl.title = node.text;
        row.appendChild(lbl);
        row.addEventListener("click", () => jump(node));
        li.appendChild(row);
        if (node.children.length) {
          const sub = document.createElement("ul");
          sub.className = "outline-sub";
          renderNodes(node.children, sub);
          li.appendChild(sub);
        }
        parentUl.appendChild(li);
      });
    }
    renderNodes(root.children, outlineList);
    outlineParentKeys = Array.from(new Set(outlineParentKeys));   // 同文同名去重
    // 当前可见的第一个标题高亮置顶滚动，保持原体验
  }

  // ---------- 字数统计 ----------
  function updateStats(src) {
    src = src || editor.value;
    const chars = src.replace(/\s/g, "").length;
    const lines = src.split("\n").length;
    statsEl.textContent = `字数 ${chars} · 行 ${lines}`;
  }

  // ---------- 打开文件（多标签：已开则切换，未开则新标签） ----------
  async function openFile(path, line, forceNew) {
    setStatus("正在打开…");
    const target = String(path);
    const existing = tabs.find((t) => t.path && t.path.toLowerCase() === target.toLowerCase());
    if (existing && !forceNew) {
      await activateTab(existing.id);
      if (line && line > 0) gotoLine(line);
      addRecentFile(existing.path, existing.name);
      return;
    }
    try {
      const data = await API.openFile(path);
      if (!data.ok) { pyLog("openFile 失败: " + path + " -> " + data.error); setStatus("打开失败: " + data.error); return; }
      if (existing && forceNew) {            // 已开且要求新标签：直接切过去
        await activateTab(existing.id);
        if (line && line > 0) gotoLine(line);
        return;
      }
      const t = {
        id: ++_uid,
        path: data.path,
        name: data.name,
        encoding: data.encoding && data.encoding.startsWith("cp936") ? "cp936" : "utf-8",
        content: data.content,
        dirty: false,
        scrollTop: 0, selStart: 0, selEnd: 0,
      };
      tabs.push(t);
      await activateTab(t.id);
      if (line && line > 0) gotoLine(line);
      addRecentFile(t.path, t.name);
    } catch (e) {
      pyLog("openFile 异常: " + path + " -> " + e.message);
      setStatus("打开异常: " + e.message);
    }
  }

  // 切换到指定标签：先保存当前编辑内容，再载入目标
  async function activateTab(id) {
    syncActiveFromEditor();
    const t = tabs.find((x) => x.id === id);
    if (!t) return;
    activeId = id;
    state.path = t.path;
    state.encoding = t.encoding;
    editor.value = t.content != null ? t.content : "";
    fileNameEl.textContent = t.name;
    encodingEl.textContent = "编码 " + (t.encoding || "utf-8").toUpperCase();
    setDirty(t.dirty);
    render();
    // 不再把文件树跳到该文件所在目录：保持用户当前浏览的位置，仅本地刷新高亮
    renderTree();
    renderRecentFiles();   // 同步「最近打开」列表的当前文件高亮
    // 把当前文档的高亮项滚到可见位置（就近滚动，不打乱整个列表）
    const actLi = treeEl.querySelector("li.active");
    if (actLi) { try { actLi.scrollIntoView({ block: "nearest" }); } catch (err) {} }
    if (t.scrollTop != null) editor.scrollTop = t.scrollTop;
    if (t.selStart != null) {
      try { editor.setSelectionRange(t.selStart, t.selEnd); } catch (e) {}
    }
    renderTabBar();
    setStatus("已切换到 " + t.name);
  }

  function closeTab(id) {
    const idx = tabs.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const t = tabs[idx];
    syncActiveFromEditor();
    if (t.dirty && !window.confirm(`「${t.name}」有未保存的修改，确定关闭？`)) return;
    tabs.splice(idx, 1);
    if (activeId === id) {
      if (tabs.length === 0) {
        const nt = { id: ++_uid, path: null, name: "未命名.md", encoding: "utf-8",
          content: "", dirty: false, scrollTop: 0, selStart: 0, selEnd: 0 };
        tabs.push(nt); activeId = nt.id;
        editor.value = ""; state.path = null; fileNameEl.textContent = "未命名.md";
        encodingEl.textContent = "编码 UTF-8"; setDirty(false); render(); loadTree(null);
      } else {
        const next = tabs[Math.min(idx, tabs.length - 1)];
        activateTab(next.id);
      }
    }
    renderTabBar();
  }

  function gotoLine(line) {
    if (state.mode === "read") setMode("split");
    const lines = editor.value.split("\n");
    let start = 0;
    for (let i = 0; i < line - 1 && i < lines.length; i++) start += lines[i].length + 1;
    const end = start + (lines[line - 1] || "").length;
    editor.focus();
    editor.setSelectionRange(start, end);
    editor.scrollTop = Math.max(0, (line - 4) * 20);
    setStatus(`已定位到第 ${line} 行`);
  }

  // 拖入 / 选择文件：浏览器安全限制拿不到原路径，开一个“需另存”的新标签
  function openDroppedFile(name, text) {
    syncActiveFromEditor();
    const t = { id: ++_uid, path: null, name: name + "（需另存）", encoding: "utf-8",
      content: text, dirty: true, scrollTop: 0, selStart: 0, selEnd: 0 };
    tabs.push(t);
    activateTab(t.id);
    setStatus("已载入 " + name + "，保存时请指定路径");
  }

  // ---------- 保存（保存当前活动标签；silent=true 为自动保存） ----------
  async function saveFile(silent) {
    const t = activeTab();
    if (!t) return;
    if (!t.path) {
      if (silent) return;   // 自动保存只处理已有路径的文档
      // 没有路径（新建 / 拖入）：让用户输入保存路径
      const p = window.prompt("请输入保存的绝对路径（含文件名，如 D:/notes/a.md）：", "D:/untitled.md");
      if (!p) return;
      t.path = p;
    }
    if (silent && !t.dirty) return;   // 没改过不写盘
    setStatus(silent ? "自动保存中…" : "正在保存…");
    try {
      const data = await API.saveFile(t.path, editor.value, t.encoding);
      if (!data.ok) {
        setStatus("保存失败: " + data.error);
        return;
      }
      t.path = t.path;
      t.name = basename(t.path);
      t.encoding = "utf-8";
      t.content = editor.value;
      t.dirty = false;
      fileNameEl.textContent = t.name;
      encodingEl.textContent = "编码 UTF-8";
      setDirty(false);
      renderTabBar();
      if (silent) {
        const tm = new Date();
        setStatus("已自动保存 ✓ " + t.name + " " + String(tm.getHours()).padStart(2, "0") + ":" + String(tm.getMinutes()).padStart(2, "0"));
        // 自动保存不跳转树；仅当浏览的正是该文件所在目录（且非递归模式）时静默刷新
        if (state.treeDir && !state.treeRecursive &&
            state.treeDir.toLowerCase() === dirname(t.path).toLowerCase()) {
          loadTree(state.treeDir);
        }
      } else {
        setStatus("已保存 ✓ " + t.name);
        // 手动保存也不跳目录：仅当浏览的正是该文件所在目录时原地刷新
        if (state.treeDir && !state.treeRecursive &&
            state.treeDir.toLowerCase() === dirname(t.path).toLowerCase()) {
          loadTree(state.treeDir);
        }
      }
    } catch (e) {
      setStatus("保存异常: " + e.message);
    }
  }

  // ---------- 新建（有目录上下文时在当前文件夹真正建文件，否则开空白标签） ----------
  function newFile() {
    const cur = activeTab();
    const dir = state.treeDir || (cur && cur.path ? dirname(cur.path) : null);
    if (IS_DESKTOP && dir) {
      showCreateModal(dir);   // 输入文件名 → 在 dir 下创建并打开
      return;
    }
    if (cur && cur.dirty && !window.confirm("当前文档有未保存的修改，仍要新建标签页？")) return;
    const name = "未命名 " + (++_newCount) + ".md";
    const nt = { id: ++_uid, path: null, name, encoding: "utf-8",
      content: "", dirty: false, scrollTop: 0, selStart: 0, selEnd: 0 };
    tabs.push(nt);
    activateTab(nt.id);
  }

  // ---------- 文件树 ----------
  async function loadTree(dir) {
    setStatus("加载目录…");
    try {
      // 树形模式：按文件夹分层显示，点文件夹展开看其中的 md 文件
      if (state.treeFolder) {
        let root = dir || state.treeDir;
        if (!root) {
          const d0 = await API.listDir(null);
          root = d0 && d0.dir;
        }
        if (!root) { setStatus("树形模式需要一个目录"); return; }
        const r = await API.searchMdFiles(root, "");
        if (r && r.ok) {
          state.treeDir = root;
          treePathEl.textContent = root + "（树形）";
          treePathEl.title = root + "（树形）";
          pushTreeHistory(root);
          state.rawTreeEntries = (r.files || []).map((f) => ({
            name: f.name, type: "file", path: f.path, mtime: f.mtime,
            pub_date: f.pub_date || "", relPath: f.rel,
          }));
          renderTree();
          setStatus("树形显示 " + state.rawTreeEntries.length + " 个 md 文件（含子目录）");
        } else {
          setStatus("树形列目录失败: " + (r && r.error || "未知错误"));
          state.rawTreeEntries = [];
          renderTree();
        }
        return;
      }
      // 递归模式：平铺列出当前目录（含所有子目录）的全部 md 文件
      if (state.treeRecursive) {
        let root = dir || state.treeDir;
        if (!root) {
          const d0 = await API.listDir(null);   // 未选目录时先解析默认目录
          root = d0 && d0.dir;
        }
        if (!root) { setStatus("递归模式需要一个目录"); return; }
        const r = await API.searchMdFiles(root, "");
        if (r && r.ok) {
          state.treeDir = root;
          treePathEl.textContent = root + "（含子目录）";
          treePathEl.title = root + "（含子目录）";   // 悬停显示完整路径
          pushTreeHistory(root);
          state.rawTreeEntries = (r.files || []).map((f) => ({
            name: f.name, type: "file", path: f.path, mtime: f.mtime,
            pub_date: f.pub_date || "", relPath: f.rel,
          }));
          renderTree();
          setStatus("已显示全部 " + state.rawTreeEntries.length + " 个 md 文件（含子目录）");
        } else {
          setStatus("递归列目录失败: " + (r && r.error || "未知错误"));
          state.rawTreeEntries = [];
          renderTree();
        }
        return;
      }
      const data = await API.listDir(dir);
      state.treeDir = data.dir;
      treePathEl.textContent = data.dir;
      treePathEl.title = data.dir || "";   // 悬停显示完整路径
      pushTreeHistory(data.dir);
      if (data.error) {
        setStatus("目录读取失败: " + data.error);
        state.rawTreeEntries = [];
        renderTree();
        return;
      }
      state.rawTreeEntries = data.entries || [];
      renderTree();
      setStatus("就绪");
    } catch (e) {
      setStatus("目录加载异常: " + e.message);
    }
  }

  // ---------- 最近打开的 md 文档（侧栏顶部，点击直达，跨启动记忆） ----------
  // fullHistory 全量保留（硬上限 500 条防膨胀）；列表只显示前 recentMax 条。
  // 筛选框有关键词时，改为显示历史中匹配的文件（不受 recentMax 限制，
  // recentMax=0 列表隐藏也能搜出来）。历史搜索支持空格分隔多关键词（AND）。
  const RECENT_HARD_CAP = 500;
  const RECENT_SEARCH_CAP = 50;
  let recentFiles = [];
  try { recentFiles = JSON.parse(prefGet("md-file-history", "[]")) || []; } catch (e) { recentFiles = []; }
  if (!Array.isArray(recentFiles)) recentFiles = [];
  let recentCollapsed = prefGet("md-recent-collapsed", "0") === "1";
  let recentMax = parseInt(prefGet("md-recent-max", "20"), 10);
  if (!Number.isFinite(recentMax) || recentMax < 0 || recentMax > RECENT_HARD_CAP) recentMax = 20;

  function recentMatchKeywords(r, kws) {
    const hay = (String(r.name || "") + " " + String(r.path || "")).toLowerCase();
    return kws.every((k) => hay.includes(k));
  }

  function addRecentFile(path, name) {
    if (!path) return;
    const norm = String(path).toLowerCase();
    recentFiles = recentFiles.filter((r) => String(r.path).toLowerCase() !== norm);
    recentFiles.unshift({
      path: String(path),
      name: name || String(path).split(/[\\/]/).pop(),
      ts: Date.now(),
    });
    if (recentFiles.length > RECENT_HARD_CAP) recentFiles.length = RECENT_HARD_CAP;
    try { prefSet("md-file-history", JSON.stringify(recentFiles)); } catch (e) {}
    renderRecentFiles();
  }

  function removeRecentFile(path) {
    const norm = String(path).toLowerCase();
    recentFiles = recentFiles.filter((r) => String(r.path).toLowerCase() !== norm);
    try { prefSet("md-file-history", JSON.stringify(recentFiles)); } catch (e) {}
    renderRecentFiles();
  }

  function renderRecentFiles() {
    const wrap = $("recentFiles"), list = $("recentList"), arrow = $("recentArrow"),
      titleEl = document.querySelector("#recentFiles .recent-title");
    if (!wrap || !list) return;
    // 关键词：与文件树筛选共用（空格分隔，AND 匹配文件名/路径）
    const kws = (state.treeFilter || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    let items, searching = kws.length > 0;
    if (searching) {
      items = recentFiles.filter((r) => recentMatchKeywords(r, kws)).slice(0, RECENT_SEARCH_CAP);
    } else {
      items = recentFiles.slice(0, recentMax);
    }
    // 无关键词且显示条数为 0（或用户折叠 + 无内容）→ 整块隐藏
    const noList = !searching && recentMax === 0;
    wrap.style.display = (noList || (!searching && !recentFiles.length)) ? "none" : "";
    if (noList) return;
    list.innerHTML = "";
    if (recentCollapsed && !searching) {
      list.style.display = "none";
      if (arrow) arrow.classList.add("closed");
    } else {
      list.style.display = "";
      if (arrow) arrow.classList.remove("closed");
    }
    if (titleEl) {
      titleEl.textContent = searching
        ? "最近打开（历史匹配 " + items.length + " 条" +
          (items.length >= RECENT_SEARCH_CAP ? "+" : "") + "）"
        : "最近打开";
    }
    if (searching && !items.length) {
      const li = document.createElement("li");
      li.className = "recent-empty";
      li.textContent = "历史打开记录里没有匹配的文件";
      list.appendChild(li);
      return;
    }
    const normCur = String(state.path || "").toLowerCase();
    items.forEach((r) => {
      const li = document.createElement("li");
      if (normCur && String(r.path).toLowerCase() === normCur) li.classList.add("active");
      const lbl = document.createElement("span");
      lbl.className = "recent-name";
      lbl.textContent = r.name;
      lbl.title = r.path + "\n点击打开";
      lbl.addEventListener("click", () => openFile(r.path));
      const del = document.createElement("span");
      del.className = "recent-del";
      del.textContent = "×";
      del.title = "从此列表移除（不删除文件）";
      del.addEventListener("click", (e) => { e.stopPropagation(); removeRecentFile(r.path); });
      li.appendChild(lbl);
      li.appendChild(del);
      list.appendChild(li);
    });
  }

  const recentHeadEl = $("recentHead");
  if (recentHeadEl) {
    recentHeadEl.addEventListener("click", (e) => {
      if (e.target && e.target.id === "btnRecentClear") return;
      recentCollapsed = !recentCollapsed;
      prefSet("md-recent-collapsed", recentCollapsed ? "1" : "0");
      renderRecentFiles();
    });
  }
  const btnRecentClear = $("btnRecentClear");
  if (btnRecentClear) {
    btnRecentClear.addEventListener("click", (e) => {
      e.stopPropagation();
      recentFiles = [];
      try { prefSet("md-file-history", "[]"); } catch (err) {}
      renderRecentFiles();
      setStatus("已清空「最近打开」记录");
    });
  }
  renderRecentFiles();

  // ---------- 历史文件夹 ----------
  function getTreeHistory() {    try { return JSON.parse(prefGet("md-tree-history", "[]")) || []; }
    catch (e) { return []; }
  }
  function pushTreeHistory(dir) {
    if (!dir) return;
    let hist = getTreeHistory().filter((d) => d !== dir);
    hist.unshift(dir);
    hist = hist.slice(0, 12);
    try { prefSet("md-tree-history", JSON.stringify(hist)); } catch (e) {}
  }
  function showTreeHistory(anchor) {
    const hist = getTreeHistory();
    const menu = document.createElement("div");
    menu.className = "ctx-menu tree-history-menu";
    if (!hist.length) {
      const empty = document.createElement("button");
      empty.disabled = true;
      empty.textContent = "暂无历史记录";
      menu.appendChild(empty);
    } else {
      hist.forEach((d) => {
        const row = document.createElement("div");
        row.className = "hist-row";
        const b = document.createElement("button");
        b.className = "hist-open";
        b.textContent = d;
        b.title = d;
        b.addEventListener("click", () => {
          menu.remove();
          loadTree(d);
        });
        const cp = document.createElement("button");
        cp.className = "hist-copy";
        cp.title = "复制地址";
        cp.textContent = "📋";
        cp.addEventListener("click", async (e) => {
          e.stopPropagation();
          try {
            await copyText(d);
            setStatus("已复制地址: " + d);
          } catch (err) {
            setStatus("复制失败: " + err.message);
          }
        });
        row.appendChild(b);
        row.appendChild(cp);
        menu.appendChild(row);
      });
      const clear = document.createElement("button");
      clear.className = "danger";
      clear.textContent = "清空历史";
      clear.addEventListener("click", () => {
        menu.remove();
        try { prefSet("md-tree-history", "[]"); } catch (e) {}
        setStatus("已清空文件夹历史");
      });
      menu.appendChild(clear);
    }
    document.body.appendChild(menu);
    const r = anchor.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + "px";
    menu.style.top = (r.bottom + 6) + "px";
    // 点击菜单外部关闭
    setTimeout(() => {
      const close = (ev) => {
        if (!menu.contains(ev.target)) {
          menu.remove();
          document.removeEventListener("mousedown", close);
        }
      };
      document.addEventListener("mousedown", close);
    }, 0);
  }

  // 按当前排序 / 隐藏文件夹偏好渲染文件树（纯前端，无需重新拉取目录）
  function renderTree() {
    if (!treeEl) return;
    let entries = state.rawTreeEntries || [];
    if (state.hideDirs && !state.treeFolder) entries = entries.filter((e) => e.type !== "dir");
    // 关键词筛选：空格分隔多个关键词，全部命中（AND）才显示，匹配文件名/相对路径
    const kws = (state.treeFilter || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (kws.length) {
      entries = entries.filter((e) => {
        const hay = ((e.name || "") + " " + (e.relPath || "")).toLowerCase();
        return kws.every((k) => hay.includes(k));
      });
    }
    if (kws.length) setStatus("筛选: " + entries.length + " / " + (state.rawTreeEntries || []).length + " 项");
    const keepScroll = treeEl.scrollTop;   // 重绘后保持滚动位置，避免点击后列表跳回顶部
    treeEl.innerHTML = "";
    if (state.treeFolder) {
      renderTreeHier(entries, kws.length > 0);
      treeEl.scrollTop = keepScroll;
      return;
    }
    entries = sortTreeEntries(entries);
    entries.forEach((e) => {
      const li = document.createElement("li");
      const ico = document.createElement("span");
      ico.className = "ico";
      ico.textContent = e.type === "dir" ? "📁" : "📄";
        const lbl = document.createElement("span");
        lbl.className = "lbl";
        lbl.textContent = e.name;
        if (e.relPath) lbl.title = e.relPath;   // 递归模式下悬停显示相对路径
        if (state.treeSort === "date" && e.pub_date) {
          const dt = document.createElement("span");
          dt.className = "pub-date";
          dt.textContent = e.pub_date;
          li.appendChild(dt);
        }
      li.appendChild(ico);
      li.appendChild(lbl);
      if (e.type === "dir") {
        li.addEventListener("click", () => loadTree(e.path));
      } else {
        // 当前正在看的文档高亮：路径比较忽略大小写与斜杠方向，避免匹配不上
        const norm = (p) => String(p || "").toLowerCase().replace(/[\\/]+/g, "/");
        if (norm(state.path) === norm(e.path)) li.classList.add("active");
        li.addEventListener("click", () => openFile(e.path));
      }
      // 右键：打开文件/文件夹所在位置
      li.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        showTreeCtx(ev, e.path);
      });
      treeEl.appendChild(li);
    });
    treeEl.scrollTop = keepScroll;
  }

  // 树形模式：把递归文件列表按 relPath 分层，文件夹可展开/收起
  const treeExpanded = new Set();   // 已展开的文件夹（相对路径，会话内记忆）
  function renderTreeHier(entries, filtering) {
    const normKey = (s) => String(s || "").replace(/\\/g, "/");
    const root = { dirs: new Map(), files: [] };
    const byKey = new Map([["", root]]);
    function dirNode(key) {
      if (byKey.has(key)) return byKey.get(key);
      const parts = key.split("/");
      const node = { name: parts[parts.length - 1], dirs: new Map(), files: [] };
      byKey.set(key, node);
      const parentKey = parts.slice(0, -1).join("/");
      dirNode(parentKey).dirs.set(key, node);
      return node;
    }
    entries.forEach((e) => {
      const rel = normKey(e.relPath || e.name);
      const i = rel.lastIndexOf("/");
      const dkey = i >= 0 ? rel.slice(0, i) : "";
      dirNode(dkey).files.push(e);
    });
    const fileCmp = (a, b) => {
      if (state.treeSort === "mtime") return (b.mtime || 0) - (a.mtime || 0);
      if (state.treeSort === "date") {
        const da = a.pub_date || "", db = b.pub_date || "";
        if (da && db) return da < db ? 1 : da > db ? -1 : 0;
        if (da) return -1;
        if (db) return 1;
      }
      const an = (a.name || "").toLowerCase(), bn = (b.name || "").toLowerCase();
      return an < bn ? -1 : an > bn ? 1 : 0;
    };
    const norm = (p) => String(p || "").toLowerCase().replace(/[\\/]+/g, "/");
    function renderList(node, parentUl) {
      const dirKeys = Array.from(node.dirs.keys()).sort((a, b) =>
        node.dirs.get(a).name.toLowerCase() < node.dirs.get(b).name.toLowerCase() ? -1 : 1);
      dirKeys.forEach((k) => {
        const sub = node.dirs.get(k);
        const li = document.createElement("li");
        li.className = "tree-dir";
        const open = filtering || treeExpanded.has(k);
        if (open) li.classList.add("open");
        const row = document.createElement("div");
        row.className = "tree-row";
        const ico = document.createElement("span");
        ico.className = "ico";
        ico.textContent = open ? "📂" : "📁";
        const lbl = document.createElement("span");
        lbl.className = "lbl";
        lbl.textContent = sub.name;
        row.appendChild(ico);
        row.appendChild(lbl);
        row.addEventListener("click", () => {
          if (treeExpanded.has(k)) treeExpanded.delete(k); else treeExpanded.add(k);
          li.classList.toggle("open");
          ico.textContent = li.classList.contains("open") ? "📂" : "📁";
        });
        row.addEventListener("contextmenu", (ev) => {
          ev.preventDefault();
          // 相对路径分隔符跟随当前目录（Windows \ / macOS /）
          const sep = state.treeDir.indexOf("\\") >= 0 ? "\\" : "/";
          showTreeCtx(ev, state.treeDir.replace(/[\\/]+$/, "") + sep + k.replace(/\//g, sep));
        });
        li.appendChild(row);
        const ul = document.createElement("ul");
        ul.className = "tree-sub";
        li.appendChild(ul);
        renderList(sub, ul);
        parentUl.appendChild(li);
      });
      node.files.sort(fileCmp).forEach((e) => {
        const li = document.createElement("li");
        const ico = document.createElement("span");
        ico.className = "ico";
        ico.textContent = "📄";
        const lbl = document.createElement("span");
        lbl.className = "lbl";
        lbl.textContent = e.name;
        if (e.relPath) lbl.title = e.relPath;
        if (state.treeSort === "date" && e.pub_date) {
          const dt = document.createElement("span");
          dt.className = "pub-date";
          dt.textContent = e.pub_date;
          li.appendChild(dt);
        }
        li.appendChild(ico);
        li.appendChild(lbl);
        if (norm(state.path) === norm(e.path)) li.classList.add("active");
        li.addEventListener("click", () => openFile(e.path));
        li.addEventListener("contextmenu", (ev) => {
          ev.preventDefault();
          showTreeCtx(ev, e.path);
        });
        parentUl.appendChild(li);
      });
    }
    renderList(root, treeEl);
  }

  function sortTreeEntries(entries) {
    const arr = entries.slice();
    if (state.treeSort === "mtime") {
      arr.sort((a, b) => {
        if (a.type !== b.type) return a.type === "dir" ? -1 : 1; // 文件夹置顶
        return (b.mtime || 0) - (a.mtime || 0); // 修改时间：最新在前
      });
    } else if (state.treeSort === "date") {
      // 按文档 front matter 里的发布日期排序（最新在前，无日期的按名称垫底）
      arr.sort((a, b) => {
        if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
        const da = a.pub_date || "", db = b.pub_date || "";
        if (da && db) return da < db ? 1 : da > db ? -1 : 0;
        if (da) return -1;
        if (db) return 1;
        const an = (a.name || "").toLowerCase(), bn = (b.name || "").toLowerCase();
        return an < bn ? -1 : an > bn ? 1 : 0;
      });
    } else {
      arr.sort((a, b) => {
        if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
        const an = (a.name || "").toLowerCase(), bn = (b.name || "").toLowerCase();
        return an < bn ? -1 : an > bn ? 1 : 0;
      });
    }
    return arr;
  }

  function updateTreeSortBtn() {
    const b = $("btnTreeSort");
    if (!b) return;
    const labels = { name: "⇅ 名称", mtime: "⇅ 时间", date: "⇅ 日期" };
    b.textContent = labels[state.treeSort] || "⇅ 名称";
  }

  function updateTreeRecurseBtn() {
    const b = $("btnTreeRecurse");
    if (!b) return;
    const label = state.treeView === "tree" ? "树形" : (state.treeRecursive ? "递归✓" : "递归");
    b.textContent = label;
    b.classList.toggle("on", state.treeView !== "flat");
    b.title = "点击循环切换视图：平铺 → 树形 → 递归（当前：" + label + "）";
  }

  function saveTreePrefs() {
    try {
      prefSet("md-tree-sort", state.treeSort);
      prefSet("md-hide-dirs", state.hideDirs ? "1" : "0");
    } catch (e) {}
  }

  // ---------- 工具函数 ----------
  function dirname(p) { return p.replace(/[\\/][^\\/]*$/, ""); }
  function basename(p) { return p.replace(/^.*[\\/]/, ""); }

  // ---------- 视图模式 ----------
  function setMode(mode) {
    state.mode = mode;
    document.body.classList.remove("mode-edit", "mode-split", "mode-read");
    document.body.classList.add("mode-" + mode);
    document.querySelectorAll(".vmode").forEach((b) => {
      b.classList.toggle("active", b.dataset.mode === mode);
    });
    // 阅读模式：只读（仍可选中复制），不弹格式化工具条
    editor.readOnly = (mode === "read");
    hideSelToolbar();
    try { prefSet("md-mode", mode); } catch (e) {}
  }

  // ---------- 主题 ----------
  function applyTheme() {
    document.body.classList.toggle("dark", state.dark);
    $("btnTheme").textContent = state.dark ? "☀️" : "🌙";
    try { prefSet("md-dark", state.dark ? "1" : "0"); } catch (e) {}
  }

  // ---------- 事件绑定 ----------
  editor.addEventListener("input", () => {
    setDirty(true);
    render();
    scheduleAutosave();
  });

  // ---------- 自动保存：停止输入 1 秒后写盘（仅对已有路径的文档；设置里可关） ----------
  let _asTimer = null;
  function scheduleAutosave() {
    if (!state.autosave) return;
    clearTimeout(_asTimer);
    _asTimer = setTimeout(() => {
      const t = activeTab();
      if (t && t.path && t.dirty) saveFile(true);
    }, 1000);
  }

  $("btnSave").addEventListener("click", saveFile);
  $("btnNew").addEventListener("click", newFile);
  $("btnOpen").addEventListener("click", async () => {
    if (IS_DESKTOP) {
      // 桌面端用原生文件对话框：能拿到真实绝对路径，保存时可原路径写回
      const r = await API.pickFile();
      if (r && r.ok && r.path) { openFile(r.path, null, true); return; }
      if (r && r.error && r.error !== "cancel") setStatus(r.error);
      return;
    }
    $("fileInput").click();
  });
  $("fileInput").addEventListener("change", (ev) => {
    const f = ev.target.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => openDroppedFile(f.name, String(reader.result));
    reader.readAsText(f);
  });

  $("btnTheme").addEventListener("click", () => { state.dark = !state.dark; applyTheme(); });
  $("btnOutline").addEventListener("click", () => {
    outlinePanel.hidden = !outlinePanel.hidden;
    try { prefSet("md-outline", outlinePanel.hidden ? "0" : "1"); } catch (e) {}
  });
  $("btnOutlineClose").addEventListener("click", () => {
    outlinePanel.hidden = true;
    try { prefSet("md-outline", "0"); } catch (e) {}
  });
  // 大纲一键折叠/展开全部层级（两个独立按钮，任何时候都可见）
  $("btnOutlineCollapseAll").addEventListener("click", () => {
    outlineParentKeys.forEach((k) => outlineCollapsed.add(k));
    buildOutline();
  });
  $("btnOutlineExpandAll").addEventListener("click", () => {
    outlineCollapsed.clear();
    buildOutline();
  });
  $("btnSidebar").addEventListener("click", () => {
    document.body.classList.toggle("sidebar-collapsed");
    try { prefSet("md-sidebar", document.body.classList.contains("sidebar-collapsed") ? "0" : "1"); } catch (e) {}
  });
  $("btnTreeUp").addEventListener("click", () => {
    if (state.treeDir) loadTree(dirname(state.treeDir));
  });
  // 历史文件夹下拉：选择之前打开过的目录
  $("btnTreeHistory").addEventListener("click", (e) => showTreeHistory(e.currentTarget));
  // 侧栏宽度拖拽：拉宽/收窄目录树，宽度持久化
  const sbResizer = $("sbResizer");
  let sbDragging = false;
  sbResizer.addEventListener("mousedown", (e) => {
    if (document.body.classList.contains("sidebar-collapsed")) return;
    sbDragging = true;
    sbResizer.classList.add("dragging");
    e.preventDefault();
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  });
  document.addEventListener("mousemove", (e) => {
    if (!sbDragging) return;
    const lr = $("layout").getBoundingClientRect();
    const w = Math.max(160, Math.min(640, e.clientX - lr.left));
    document.documentElement.style.setProperty("--sbw", w + "px");
  });
  document.addEventListener("mouseup", () => {
    if (!sbDragging) return;
    sbDragging = false;
    sbResizer.classList.remove("dragging");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    const w = getComputedStyle(document.documentElement).getPropertyValue("--sbw").trim();
    if (w) { try { prefSet("md-sidebar-w", w); } catch (err) {} }
  });
  // 文件树筛选框：实时过滤（防抖，大目录下每键全量重建树 DOM 会卡），Esc 清空
  const treeFilterEl = $("treeFilter");
  let treeFilterTimer = null;
  treeFilterEl.addEventListener("input", () => {
    clearTimeout(treeFilterTimer);
    treeFilterTimer = setTimeout(() => {
      state.treeFilter = treeFilterEl.value;
      renderTree();
      renderRecentFiles();   // 关键词同时搜历史打开记录（列表隐藏也能搜出）
    }, 150);
  });
  treeFilterEl.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      treeFilterEl.value = "";
      state.treeFilter = "";
      renderTree();
      renderRecentFiles();
    }
    if (e.key === "Enter") {
      // 回车：支持「路径 + 关键词」一次性打开并筛选，如 F:\docs 闲鱼；
      // 也支持纯路径（跳转）或纯关键词（实时筛选已生效）。
      // 规则：按空格分词，包含 \ / 或盘符的 token 属于路径部分；路径部分逐个候选校验存在性。
      const v = treeFilterEl.value.trim();
      if (!v) return;
      const toks = v.split(/\s+/).filter(Boolean);
      const sepIdx = [];
      toks.forEach((t, i) => { if (/[\\/:]/.test(t)) sepIdx.push(i); });
      if (!sepIdx.length) return;   // 无路径 token：仅关键词，交给实时筛选
      // 候选切分点：整串作为路径优先，其次按含分隔符 token 的位置切分（k 大者优先）
      const ks = [toks.length].concat(sepIdx.map((i) => i + 1)).sort((a, b) => b - a)
        .filter((k, i, arr) => arr.indexOf(k) === i);
      (async () => {
        for (const k of ks) {
          let cand = toks.slice(0, k).join(" ").replace(/[\\/]+$/, "");
          if (!/^[a-zA-Z]:[\\/]/.test(cand) && !cand.startsWith("\\\\") && state.treeDir) {
            // 相对路径基于当前目录；分隔符跟随当前目录（Windows \ / macOS /）
            const sep = state.treeDir.indexOf("\\") >= 0 ? "\\" : "/";
            cand = state.treeDir.replace(/[\\/]+$/, "") + sep + cand.replace(/\\/g, sep);
          }
          try {
            const d = await API.listDir(cand);
            if (d && d.dir && !d.error) {
              const kws = toks.slice(k).join(" ");
              treeFilterEl.value = kws;
              state.treeFilter = kws;
              renderRecentFiles();   // 剩余关键词同步到历史搜索
              // 打开的目录默认含子文件夹：平铺视图时自动开启递归（树形视图保持树形）
              if (!state.treeRecursive && !state.treeFolder) {
                state.treeRecursive = true;
                prefSet("md-tree-recursive", "1");
                updateTreeRecurseBtn();
              }
              loadTree(d.dir);
              setStatus(kws ? "已打开 " + d.dir + "，筛选: " + kws : "已打开 " + d.dir);
              return;
            }
          } catch (err) { /* 尝试下一个切分点 */ }
        }
        // 全部候选失败：明确报错 + 模糊提示相似目录（自动填入输入框，回车即跳）
        setStatus("目录不存在: " + v);
        try {
          const pathPart = toks.slice(0, Math.max(...ks)).join(" ");
          const s = await API.suggestDirs(pathPart);
          if (s && s.matches && s.matches.length) {
            setStatus("目录不存在: " + pathPart + "  →  相似目录: " + s.matches.join("  /  "));
            treeFilterEl.value = s.matches[0] + (toks.slice(Math.max(...ks)).length ? " " + toks.slice(Math.max(...ks)).join(" ") : "");
          }
        } catch (err) {}
      })();
    }
  });
  // ---------- 图片点击放大（灯箱：滚轮缩放 / 拖动移动 / 双击放大复原） ----------
  // 缩放用「设置实际渲染宽高」而不是 transform:scale——后者会按布局尺寸先栅格化
  // 再拉伸，放大后模糊；改渲染尺寸则浏览器按原图像素重采样，放大依然清晰。
  const imgLightbox = $("imgLightbox");
  const lightboxImg = $("lightboxImg");
  let lbScale = 1, lbTx = 0, lbTy = 0, lbFit = null;
  let lbDragOn = false, lbDragX = 0, lbDragY = 0;
  function lbApply() {
    if (lbFit) {
      lightboxImg.style.maxWidth = "none";
      lightboxImg.style.maxHeight = "none";
      lightboxImg.style.width = Math.round(lbFit.w * lbScale) + "px";
      lightboxImg.style.height = "auto";
    }
    lightboxImg.style.transform = "translate(" + lbTx + "px," + lbTy + "px)";
  }
  function lbReset() {
    lbScale = 1; lbTx = 0; lbTy = 0; lbFit = null;
    lightboxImg.style.maxWidth = "";
    lightboxImg.style.maxHeight = "";
    lightboxImg.style.width = "";
    lightboxImg.style.height = "";
    lightboxImg.style.transform = "";
  }
  function lbComputeFit() {
    const natW = lightboxImg.naturalWidth, natH = lightboxImg.naturalHeight;
    if (!natW || !natH) { lbFit = null; return; }
    const vw = window.innerWidth * 0.94, vh = window.innerHeight * 0.94;
    const k = Math.min(vw / natW, vh / natH);
    lbFit = { w: natW * k, h: natH * k };
    lbApply();
  }
  function hideLightbox() {
    imgLightbox.hidden = true;
    lightboxImg.removeAttribute("src");
    lbReset();
  }
  lightboxImg.addEventListener("load", () => {
    if (!imgLightbox.hidden) lbComputeFit();
  });
  preview.addEventListener("click", (e) => {
    const img = e.target && e.target.closest ? e.target.closest("img") : null;
    if (!img || !img.getAttribute("src")) return;
    lightboxImg.src = img.src;
    lbReset();
    imgLightbox.hidden = false;
    if (lightboxImg.complete && lightboxImg.naturalWidth) lbComputeFit();
  });
  // 点击空白处关闭（点图片本身不关闭，避免拖动/缩放时误关）
  imgLightbox.addEventListener("click", (e) => {
    if (e.target === imgLightbox) hideLightbox();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !imgLightbox.hidden) hideLightbox();
  });
  // 滚轮缩放（0.2x ~ 8x）
  imgLightbox.addEventListener("wheel", (e) => {
    if (imgLightbox.hidden) return;
    e.preventDefault();
    const f = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    lbScale = Math.max(0.2, Math.min(8, lbScale * f));
    lbApply();
  }, { passive: false });
  // 按住图片拖动查看细节
  lightboxImg.addEventListener("mousedown", (e) => {
    e.preventDefault();
    lbDragOn = true;
    lbDragX = e.clientX - lbTx;
    lbDragY = e.clientY - lbTy;
    lightboxImg.classList.add("lb-grabbing");
  });
  document.addEventListener("mousemove", (e) => {
    if (!lbDragOn || imgLightbox.hidden) return;
    lbTx = e.clientX - lbDragX;
    lbTy = e.clientY - lbDragY;
    lbApply();
  });
  document.addEventListener("mouseup", () => {
    if (!lbDragOn) return;
    lbDragOn = false;
    lightboxImg.classList.remove("lb-grabbing");
  });
  // 双击：放大 2.5x / 复原
  lightboxImg.addEventListener("dblclick", (e) => {
    e.preventDefault();
    if (lbScale > 1.2) { lbReset(); }
    else { lbScale = 2.5; lbTx = 0; lbTy = 0; lbApply(); }
  });
  $("btnTreeSort").addEventListener("click", () => {
    // 三态循环：名称 → 时间 → 日期（文档里的发布日期）
    const order = ["name", "mtime", "date"];
    state.treeSort = order[(order.indexOf(state.treeSort) + 1) % order.length];
    saveTreePrefs();
    updateTreeSortBtn();
    renderTree();
  });
  // 视图三态开关：平铺 → 树形（文件夹分层可展开）→ 递归 → 平铺
  $("btnTreeRecurse").addEventListener("click", () => {
    const seq = ["flat", "tree", "recursive"];
    state.treeView = seq[(seq.indexOf(state.treeView) + 1) % seq.length];
    state.treeFolder = state.treeView === "tree";
    state.treeRecursive = state.treeView === "recursive";
    prefSet("md-tree-view", state.treeView);
    updateTreeRecurseBtn();
    loadTree(state.treeDir);
  });
  const settingsModal = $("settingsModal");
  $("btnSettings").addEventListener("click", () => { settingsModal.hidden = false; });
  $("setClose").addEventListener("click", () => { settingsModal.hidden = true; });
  settingsModal.addEventListener("mousedown", (e) => { if (e.target === settingsModal) settingsModal.hidden = true; });
  $("setHideDirs").addEventListener("change", (e) => {
    state.hideDirs = e.target.checked;
    saveTreePrefs();
    renderTree();
  });
  // 预览链接：是否跳系统浏览器（持久化，默认开）
  function saveExtLinkPref() {
    try { prefSet("md-ext-links", state.extLinks ? "1" : "0"); } catch (e) {}
  }
  $("setExtLinks").addEventListener("change", (e) => {
    state.extLinks = e.target.checked;
    saveExtLinkPref();
  });
  $("setAutosave").addEventListener("change", (e) => {
    state.autosave = e.target.checked;
    try { prefSet("md-autosave", state.autosave ? "1" : "0"); } catch (err) {}
    if (state.autosave) scheduleAutosave();
  });
  // 最近打开显示条数（0 = 隐藏列表；历史仍全量记录并支持筛选框搜索）
  const setRecentMax = $("setRecentMax");
  if (setRecentMax) {
    setRecentMax.addEventListener("change", (e) => {
      let v = parseInt(e.target.value, 10);
      if (!Number.isFinite(v) || v < 0 || v > RECENT_HARD_CAP) v = 20;
      e.target.value = v;
      recentMax = v;
      try { prefSet("md-recent-max", String(v)); } catch (err) {}
      renderRecentFiles();
      setStatus(v === 0 ? "「最近打开」列表已隐藏（历史仍可在筛选框搜索）" : "「最近打开」显示条数: " + v);
    });
  }

  document.querySelectorAll(".vmode").forEach((b) => {
    b.addEventListener("click", () => setMode(b.dataset.mode));
  });

  // 键盘快捷键
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      clearTimeout(_asTimer);   // 手动保存后无需再自动保存
      saveFile();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "p") {
      e.preventDefault();
      doPrint();
      return;
    }
    // Ctrl/Cmd+C：选区在预览区（阅读/分屏）时，双保险——
    // 不拦截浏览器默认复制（div 内选区 WebView2 本身可复制），
    // 同时再调一次原生桥作为备用；桥失败也不影响默认复制。
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
      const sel = window.getSelection ? window.getSelection() : null;
      const text = sel ? sel.toString() : "";
      const node = sel ? sel.anchorNode : null;
      if (text && text.trim() && node && previewPane && previewPane.contains(node)) {
        // 预览区的复制统一交给 copyText（桌面端走原生剪贴板桥）。
        // 同时阻止 WebView2 再执行自己的网页复制，避免原生复制与异步桥接
        // 同时写剪贴板时发生竞态，导致 Ctrl+C 偶尔仍拿到空内容。
        e.preventDefault();
        pyLog("Ctrl+C 触发预览区复制, 选中长度=" + text.length);
        copyText(text);
      }
    }
  });

  // ---------- 打印当前文档 ----------
  // 方案：把预览渲染好的 HTML（含 base64 内联图片）写进隐藏 iframe，
  // 配一套独立打印排版样式后调 iframe 的 window.print()——
  // 只打印正文，不带工具栏/侧栏/标签页，深色主题下也强制黑字白底。
  function printCss() {
    return [
      "@page { margin: 18mm 15mm; }",
      "body { font-family: 'Microsoft YaHei','PingFang SC',-apple-system,'Segoe UI',sans-serif;",
      "  font-size: 12pt; line-height: 1.75; color: #111; margin: 0; }",
      "h1 { font-size: 21pt; margin: .7em 0 .4em; } h2 { font-size: 16pt; margin: .7em 0 .4em; }",
      "h3 { font-size: 14pt; margin: .6em 0 .3em; } h4,h5,h6 { font-size: 12.5pt; margin: .6em 0 .3em; }",
      "p { margin: .45em 0; } ul,ol { margin: .45em 0; padding-left: 2em; }",
      "li { margin: .15em 0; } hr { border: none; border-top: 1px solid #bbb; margin: 1em 0; }",
      "pre { background: #f6f8fa; border: 1px solid #ddd; border-radius: 4px;",
      "  padding: 8px 10px; white-space: pre-wrap; word-break: break-all; overflow-wrap: anywhere; }",
      "code,pre { font-family: Consolas,Menlo,'Courier New',monospace; font-size: 10.5pt; }",
      "code { background: #f2f2f2; padding: 1px 4px; border-radius: 3px; }",
      "pre code { background: none; padding: 0; }",
      "table { border-collapse: collapse; width: 100%; margin: .8em 0; }",
      "th,td { border: 1px solid #999; padding: 4px 8px; text-align: left; vertical-align: top; }",
      "th { background: #f0f0f0; }",
      "img { max-width: 100%; max-height: 100mm; }",
      "blockquote { border-left: 3px solid #bbb; margin: .6em 0; padding: 2px 12px; color: #444; }",
      "a { color: #0366d6; text-decoration: none; }",
    ].join("\n");
  }

  function doPrint() {
    const t = activeTab();
    const title = (t && (t.name || (t.path ? t.path.split(/[\\/]/).pop() : ""))) || "文档";
    const content = preview.innerHTML;
    if (!content || !content.replace(/<[^>]*>/g, "").trim()) {
      setStatus("当前文档是空的，没有可打印的内容");
      return;
    }
    const iframe = document.createElement("iframe");
    iframe.setAttribute("aria-hidden", "true");
    // 0 尺寸 + hidden：iframe 必须在 DOM 里 print() 才生效，但不能闪现在界面上
    iframe.style.cssText = "position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none;";
    document.body.appendChild(iframe);
    const doc = iframe.contentDocument;
    if (!doc) { setStatus("打印初始化失败"); iframe.remove(); return; }
    doc.open();
    doc.write("<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><style>"
      + printCss() + "</style></head><body>" + content + "</body></html>");
    doc.close();
    doc.title = title;   // 打印任务名显示文档名
    const cleanup = () => setTimeout(() => { if (iframe.parentNode) iframe.remove(); }, 500);
    iframe.contentWindow.addEventListener("afterprint", cleanup);
    // 留 300ms 让图片/样式就绪，再拉起系统打印对话框
    setTimeout(() => {
      try {
        iframe.contentWindow.focus();
        iframe.contentWindow.print();
      } catch (e) {
        setStatus("打印失败: " + (e && e.message || e));
      }
      setTimeout(() => { if (iframe.parentNode) iframe.remove(); }, 60000); // 兜底清理
    }, 300);
  }
  $("btnPrint").addEventListener("click", doPrint);

  // ---------- 图片粘贴 / 拖入：存成文件并插入 Markdown 引用 ----------
  // 保存目录优先级：当前文档所在目录 > 侧栏当前目录 > 默认浏览目录
  function imageSaveDir() {
    const t = activeTab();
    if (t && t.path) return dirname(t.path);
    if (state.treeDir) return state.treeDir;
    return "";   // 后端回退到 DEFAULT_BROWSE_DIR
  }

  // 在编辑框当前光标处插入文本，并触发 input 让渲染/自动保存正常走
  function insertIntoEditor(text) {
    const s = editor.selectionStart, e = editor.selectionEnd;
    const v = editor.value;
    editor.value = v.slice(0, s) + text + v.slice(e);
    const pos = s + text.length;
    try { editor.setSelectionRange(pos, pos); } catch (err) {}
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    try { editor.focus(); } catch (err) {}
  }

  // 把后端落盘结果插入为 ![](引用)
  function insertImageResult(r) {
    if (!r || !r.ok) throw new Error((r && r.error) || "保存失败");
    // 已保存文档用相对文件名（便于整目录搬运）；未保存文档用绝对路径，避免另存后失效
    const t = activeTab();
    const ref = (t && t.path) ? r.name : (r.path || r.name);
    const before = editor.selectionStart > 0 &&
      !/\n\n$/.test(editor.value.slice(0, editor.selectionStart)) ? "\n\n" : "";
    insertIntoEditor(before + "![" + r.name + "](" + ref + ")\n\n");
    setStatus("图片已保存: " + r.name);
  }

  // 把一个图片 File 落盘并插入引用
  async function insertImageFile(file) {
    if (!file) return;
    const mime = file.type || "";
    if (!/^image\//i.test(mime)) return;
    setStatus("正在保存图片…");
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result || ""));
        fr.onerror = () => reject(new Error("读取图片失败"));
        fr.readAsDataURL(file);
      });
      const comma = dataUrl.indexOf(",");
      if (comma < 0) throw new Error("图片数据格式异常");
      const b64 = dataUrl.slice(comma + 1);
      insertImageResult(await API.savePastedImage(imageSaveDir(), mime, b64, file.name || ""));
    } catch (e) {
      pyLog("图片粘贴失败(JS): " + e.message);
      setStatus("图片粘贴失败: " + e.message);
    }
  }

  // 兜底：WebView2 没把图片放进 clipboardData 时，直接读系统剪贴板
  async function pasteClipboardImageFallback() {
    setStatus("正在读取剪贴板图片…");
    try {
      const r = await API.pasteClipboardImage(imageSaveDir());
      if (r && r.ok) { insertImageResult(r); return true; }
      return false;
    } catch (e) {
      pyLog("图片粘贴失败(剪贴板兜底): " + e.message);
      return false;
    }
  }

  // 粘贴：纯文本走 textarea 默认行为；截图/图片若 WebView 拿不到则走 Python 读剪贴板
  editor.addEventListener("paste", async (e) => {
    if (!IS_DESKTOP) return;   // 浏览器模式：保持默认
    const cd = e.clipboardData || window.clipboardData;
    const hasText = cd && (cd.getData("text/plain") || "").length > 0;
    if (hasText) return;       // 有文本 → 让 textarea 正常粘贴，不拦截

    // 无文本：可能是图片。先看 WebView 是否给了图片 File
    let imgFile = null;
    if (cd && cd.items) {
      for (const it of cd.items) {
        if (it.kind === "file" && /^image\//i.test(it.type || "")) {
          imgFile = it.getAsFile();
          break;
        }
      }
    }
    if (imgFile) {
      e.preventDefault();
      insertImageFile(imgFile);
      return;
    }
    // WebView2 没给图片：拦截默认行为，交 Python 读系统剪贴板
    e.preventDefault();
    const ok = await pasteClipboardImageFallback();
    if (!ok) setStatus("剪贴板里没有图片（文本请用普通粘贴）");
  });

  // 拖放文件：图片 → 落盘并插入引用；md/txt → 保持原来的"打开为新标签"
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    const files = e.dataTransfer && e.dataTransfer.files;
    if (!files || !files.length) return;
    const f = files[0];
    if (/^image\//i.test(f.type || "") || /\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name || "")) {
      insertImageFile(f);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => openDroppedFile(f.name, String(reader.result));
    reader.readAsText(f);
  });

  // ---------- 格式工具条（顶部常驻） ----------
  // 固定在编辑框上方，随时可点；不再跟随选区浮动
  const editorPane = $("editorPane");
  const selBar = document.createElement("div");
  selBar.className = "sel-toolbar pinned";

  const ACTS = [
    { act: "bold",     label: "B",   title: "加粗 **" },
    { act: "italic",   label: "I",   title: "斜体 *" },
    { act: "strike",   label: "S",   title: "删除线 ~~" },
    { act: "icode",    label: "</>", title: "行内代码 ```" },
    { act: "h1",       label: "H1",  title: "一级标题" },
    { act: "h2",       label: "H2",  title: "二级标题" },
    { act: "h3",       label: "H3",  title: "三级标题" },
    { act: "quote",    label: "❝",   title: "引用 >" },
    { act: "ul",       label: "• 列表", title: "无序列表 -" },
    { act: "ol",       label: "1.",  title: "有序列表 1." },
    { act: "task",     label: "☑",   title: "任务清单 - [ ]" },
    { act: "link",     label: "🔗",  title: "链接 [文字](url)" },
    { act: "codeblock",label: "{ }", title: "代码块 ```" },
    { act: "hr",       label: "─",   title: "分割线 ---" },
    { act: "copy",     label: "⧉",   title: "复制选中内容" },
  ];
  ACTS.forEach(({ act, label, title }) => {
    const b = document.createElement("button");
    b.textContent = label;
    b.title = title;
    b.addEventListener("mousedown", (e) => e.preventDefault()); // 不抢选区焦点
    b.addEventListener("click", () => doAct(act));
    selBar.appendChild(b);
  });
  editorPane.insertBefore(selBar, editor);   // 顶部常驻：插到编辑框前面

  function afterEdit() {
    setDirty(true);
    render();
  }

  function applyWrap(before, after, placeholder) {
    const s = editor.selectionStart, e = editor.selectionEnd;
    const sel = editor.value.slice(s, e) || placeholder;
    editor.value = editor.value.slice(0, s) + before + sel + after + editor.value.slice(e);
    editor.focus();
    editor.setSelectionRange(s + before.length, s + before.length + sel.length);
    afterEdit();
  }

  function applyLinePrefix(prefix) {
    const s = editor.selectionStart, e = editor.selectionEnd;
    const val = editor.value;
    const lineStart = val.lastIndexOf("\n", s - 1) + 1;
    let lineEnd = val.indexOf("\n", e);
    if (lineEnd === -1) lineEnd = val.length;
    const lines = val.slice(lineStart, lineEnd).split("\n");
    const all = lines.every((l) => l.startsWith(prefix));
    const out = lines.map((l) => (all ? l.slice(prefix.length) : prefix + l)).join("\n");
    editor.value = val.slice(0, lineStart) + out + val.slice(lineEnd);
    editor.focus();
    editor.setSelectionRange(lineStart, lineStart + out.length);
    afterEdit();
  }

  function applyInsert(text) {
    const s = editor.selectionStart, e = editor.selectionEnd;
    editor.value = editor.value.slice(0, s) + text + editor.value.slice(e);
    editor.focus();
    const p = s + text.length;
    editor.setSelectionRange(p, p);
    afterEdit();
  }

  function doAct(act) {
    if (editor.readOnly) return;
    switch (act) {
      case "bold":      return applyWrap("**", "**", "粗体文字");
      case "italic":    return applyWrap("*", "*", "斜体文字");
      case "strike":    return applyWrap("~~", "~~", "删除文字");
      case "icode":     return applyWrap("```", "```", "代码");
      case "h1":        return applyLinePrefix("# ");
      case "h2":        return applyLinePrefix("## ");
      case "h3":        return applyLinePrefix("### ");
      case "quote":     return applyLinePrefix("> ");
      case "ul":        return applyLinePrefix("- ");
      case "ol":        return applyLinePrefix("1. ");
      case "task":      return applyLinePrefix("- [ ] ");
      case "link":      return applyWrap("[", "](url)", "链接文字");
      case "codeblock": return applyWrap("\n```\n", "\n```\n", "代码块内容");
      case "hr":        return applyInsert("\n\n---\n\n");
      case "copy": {
        const t = editor.value.slice(editor.selectionStart, editor.selectionEnd);
        copyText(t);
        return;
      }
    }
  }

  // 计算光标像素坐标（镜像 div 法）
  function getCaretCoords(el, pos) {
    const st = getComputedStyle(el);
    const div = document.createElement("div");
    for (const p of ["fontFamily","fontSize","fontWeight","lineHeight","letterSpacing",
      "textIndent","padding","border","boxSizing","whiteSpace","wordWrap","overflowWrap",
      "textTransform","tabSize"]) {
      div.style[p] = st[p];
    }
    div.style.position = "absolute";
    div.style.visibility = "hidden";
    div.style.whiteSpace = "pre-wrap";
    div.style.wordWrap = "break-word";
    div.style.width = el.clientWidth + "px";
    div.textContent = el.value.substring(0, pos);
    const span = document.createElement("span");
    span.textContent = el.value.substring(pos) || ".";
    div.appendChild(span);
    document.body.appendChild(div);
    const coords = {
      left: span.offsetLeft,
      top: span.offsetTop + parseFloat(st.borderTopWidth || 0),
    };
    document.body.removeChild(div);
    return coords;
  }

  function positionSelBar() {
    if (selBar.classList.contains("pinned")) return;   // 顶部常驻模式无需定位/显隐
    if (editor.selectionStart === editor.selectionEnd || editor.readOnly) {
      selBar.classList.remove("show");
      return;
    }
    const c = getCaretCoords(editor, editor.selectionEnd);
    const taTop = editor.offsetTop - editor.scrollTop;
    const taLeft = editor.offsetLeft - editor.scrollLeft;
    const paneW = editorPane.clientWidth, paneH = editorPane.clientHeight;
    const barW = selBar.offsetWidth || 300, barH = selBar.offsetHeight || 34;
    let x = taLeft + c.left - barW / 2;
    let y = taTop + c.top - barH - 10;
    if (y < 6) y = taTop + c.top + 28;           // 放不下就放到选区下方
    x = Math.max(6, Math.min(x, paneW - barW - 6));
    selBar.style.left = x + "px";
    selBar.style.top = y + "px";
    selBar.classList.add("show");
  }

  function hideSelToolbar() {
    if (selBar.classList.contains("pinned")) return;   // 常驻条不隐藏
    selBar.classList.remove("show");
  }

  // ---------- Front Matter（文档头部元数据块）----------
  // 识别 md 开头的 --- ... --- 块，解析成键值对，渲染成信息卡而不是正文
  const META_LABELS = {
    title: "标题", author: "作者", created: "发布日期", date: "日期",
    category: "分类", tags: "标签", source: "来源", source_url: "原文链接",
    url: "链接", collected_at: "收藏时间",
  };
  function parseFrontMatter(src) {
    const m = /^---\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/.exec(src);
    if (!m) return { meta: null, body: src };
    const meta = {};
    m[1].split(/\r?\n/).forEach((line) => {
      const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line.trim());
      if (kv) {
        let v = kv[2].trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1);
        }
        if (v) meta[kv[1]] = v;
      }
    });
    return { meta: Object.keys(meta).length ? meta : null, body: src.slice(m[0].length) };
  }
  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function buildMetaCard(meta) {
    let rows = "";
    for (const k of Object.keys(meta)) {
      const label = escapeHtml(META_LABELS[k] || k);
      const raw = meta[k];
      let val;
      if (/^https?:\/\//i.test(raw)) {
        const shown = raw.length > 64 ? raw.slice(0, 64) + "…" : raw;
        val = '<a href="' + escapeHtml(raw) + '" target="_blank">' + escapeHtml(shown) + "</a>";
      } else {
        val = escapeHtml(raw);
      }
      rows += '<div class="dm-row"><span class="dm-key">' + label +
              '</span><span class="dm-val">' + val + "</span></div>";
    }
    // 可折叠：默认收起（点标题栏展开），状态持久化
    return '<div class="doc-meta' + (state.metaFold ? " folded" : "") + '">' +
           '<div class="dm-head"><span class="dm-title">文档信息 · ' +
           Object.keys(meta).length + ' 项</span><span class="dm-arrow">▾</span></div>' +
           '<div class="dm-body">' + rows + "</div></div>";
  }

  // ---------- 复制（WebView2 原生桥优先，彻底绕过浏览器剪贴板拦截） ----------
  const copyPop = document.getElementById("copyPop");
  const btnCopySel = document.getElementById("btnCopySel");
  const previewPane = document.getElementById("previewPane");
  let posPopTimer = null;

  // 通过 pywebview 原生桥写入系统剪贴板（最可靠，不受安全上下文限制）
  async function copyViaNative(text) {
    pyLog("copyViaNative 开始, 长度=" + (text ? text.length : 0));
    try {
      const api = await waitForPyApi();
      if (!api) { pyLog("copyViaNative: pywebview api 超时未就绪"); return false; }
      if (typeof api.copy_to_clipboard !== "function") { pyLog("copyViaNative: api 无 copy_to_clipboard 方法"); return false; }
      const r = await api.copy_to_clipboard(text);
      pyLog("copyViaNative 桥返回: " + JSON.stringify(r));
      if (r && r.ok) return true;
      return false;
    } catch (e) {
      pyLog("copyViaNative 异常: " + (e && e.message || e));
      return false;
    }
  }

  // 统一复制入口：桌面端优先原生桥，失败再降级浏览器方案
  async function copyText(text) {
    if (text == null) text = "";
    text = String(text);
    if (!text.trim()) { pyLog("copyText: 空文本，放弃"); setStatus("没有选中内容"); return; }
    if (IS_DESKTOP) {
      const ok = await copyViaNative(text);
      if (ok) { setStatus("已复制选中内容"); return; }
      pyLog("copyText: 原生桥失败，降级浏览器方案");
    }
    // 回退：浏览器剪贴板 API
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        setStatus("已复制选中内容");
        return;
      } catch (e) { /* 继续降级 */ }
    }
    fallbackCopy(text);
  }

  function fallbackCopy(text) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.top = "-1000px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus(); ta.select();
    try {
      document.execCommand("copy");
      setStatus("已复制选中内容");
    } catch (e) {
      setStatus("复制失败，请手动 Ctrl+C");
    }
    document.body.removeChild(ta);
  }
  function copyTextSelection() {
    const text = (window.getSelection() || "").toString();
    pyLog("复制按钮点击, 选中长度=" + text.length);
    copyText(text);
  }
  function positionCopyPop() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.toString().trim()) { if (copyPop) copyPop.hidden = true; return; }
    const node = sel.anchorNode;
    // 仅当选区落在预览区（阅读/分屏模式）时弹出；编辑器内选区由 selBar 处理
    if (!node || !previewPane || !previewPane.contains(node)) { if (copyPop) copyPop.hidden = true; return; }
    const r = sel.getRangeAt(0).getBoundingClientRect();
    copyPop.hidden = false;
    const w = copyPop.offsetWidth, h = copyPop.offsetHeight;
    let x = r.left + r.width / 2 - w / 2;
    let y = r.top - h - 8;
    if (y < 8) y = r.bottom + 8;
    x = Math.max(8, Math.min(x, window.innerWidth - w - 8));
    copyPop.style.left = x + "px";
    copyPop.style.top = y + "px";
  }
  function hideCopyPop() { if (copyPop) copyPop.hidden = true; }

  if (btnCopySel) {
    btnCopySel.addEventListener("mousedown", (e) => e.preventDefault()); // 点击时保住选区
    btnCopySel.addEventListener("click", () => { copyTextSelection(); hideCopyPop(); });
  }
  // 预览区选中即弹「复制」浮层
  document.addEventListener("mouseup", () => setTimeout(positionCopyPop, 0));
  document.addEventListener("mousedown", (e) => { if (copyPop && !copyPop.contains(e.target)) hideCopyPop(); });
  window.addEventListener("resize", hideCopyPop);
  document.addEventListener("selectionchange", () => {
    const s = window.getSelection();
    if (s && s.isCollapsed) { hideCopyPop(); return; }
    // 键盘（Shift+方向键等）选择时也跟随弹出复制按钮
    clearTimeout(posPopTimer);
    posPopTimer = setTimeout(positionCopyPop, 120);
  });

  // ---------- 预览区右键菜单（补齐“右键复制”入口） ----------
  const previewCtx = document.getElementById("previewCtx");
  const ctxCopySel = document.getElementById("ctxCopySel");
  const ctxCopyAll = document.getElementById("ctxCopyAll");

  function hidePreviewCtx() { if (previewCtx) previewCtx.hidden = true; }

  if (previewPane) {
    previewPane.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (!previewCtx) return;
      const sel = window.getSelection();
      const hasSel = sel && !sel.isCollapsed && sel.toString().trim();
      previewCtx.hidden = false;
      // 无选中时隐藏“复制选中”，只留“复制全文”
      if (ctxCopySel) ctxCopySel.style.display = hasSel ? "" : "none";
      const w = previewCtx.offsetWidth, h = previewCtx.offsetHeight;
      let x = e.clientX, y = e.clientY;
      if (x + w > window.innerWidth - 8) x = window.innerWidth - w - 8;
      if (y + h > window.innerHeight - 8) y = window.innerHeight - h - 8;
      previewCtx.style.left = x + "px";
      previewCtx.style.top = y + "px";
    });
  }
  document.addEventListener("mousedown", (e) => {
    if (previewCtx && !previewCtx.contains(e.target)) hidePreviewCtx();
  });
  window.addEventListener("resize", hidePreviewCtx);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hidePreviewCtx(); });
  if (ctxCopySel) {
    ctxCopySel.addEventListener("click", () => { copyTextSelection(); hidePreviewCtx(); });
  }
  if (ctxCopyAll) {
    ctxCopyAll.addEventListener("click", () => {
      // 复制预览区纯文本全文（阅读模式下最常用的兜底）
      if (preview) copyText(preview.innerText || preview.textContent || "");
      hidePreviewCtx();
    });
  }

  // ---------- 标签页右键菜单：定位左侧栏 / 关闭右侧全部 ----------
  const tabCtx = document.getElementById("tabCtx");
  const tabCtxCloseRight = document.getElementById("tabCtxCloseRight");
  const tabCtxRevealTree = document.getElementById("tabCtxRevealTree");
  let tabCtxId = null;   // 右键时按住的标签 id

  function showTabCtx(e, tabId) {
    if (!tabCtx) return;
    tabCtxId = tabId;
    const idx = tabs.findIndex((t) => t.id === tabId);
    // 最右边的标签没有"右侧"，隐藏该项
    if (tabCtxCloseRight) tabCtxCloseRight.style.display = (idx >= 0 && idx < tabs.length - 1) ? "" : "none";
    tabCtx.hidden = false;
    const w = tabCtx.offsetWidth, h = tabCtx.offsetHeight;
    let x = e.clientX, y = e.clientY;
    if (x + w > window.innerWidth - 8) x = window.innerWidth - w - 8;
    if (y + h > window.innerHeight - 8) y = window.innerHeight - h - 8;
    tabCtx.style.left = x + "px";
    tabCtx.style.top = y + "px";
  }
  function hideTabCtx() { if (tabCtx) tabCtx.hidden = true; }

  // 把某标签对应的文件定位到左侧栏：必要时把文件树切到其所在目录，
  // 树形模式自动展开各级父文件夹，最后滚动到高亮项并短暂闪烁提示。
  async function revealTabInTree(tabId) {
    const t = tabs.find((x) => x.id === tabId);
    if (!t || !t.path) { setStatus("未保存的文档没有位置"); return; }
    const norm = (p) => String(p || "").toLowerCase().replace(/[\\/]+/g, "/");
    const target = norm(t.path);
    let entry = (state.rawTreeEntries || []).find((e2) => norm(e2.path) === target);
    if (!entry) {
      // 左侧栏当前列表里没有该文件：把文件树切到文件所在目录（保持当前视图模式）
      await loadTree(dirname(t.path));
      entry = (state.rawTreeEntries || []).find((e2) => norm(e2.path) === target);
    }
    if (!entry) { setStatus("未能在左侧栏找到该文件"); return; }
    if (state.treeFolder && entry.relPath) {
      // 树形模式：把该文件的各级父文件夹预先展开，否则目标藏在折叠节点里
      const rel = String(entry.relPath).replace(/\\/g, "/");
      const i = rel.lastIndexOf("/");
      if (i > 0) {
        const parts = rel.slice(0, i).split("/");
        for (let j = 1; j <= parts.length; j++) treeExpanded.add(parts.slice(0, j).join("/"));
      }
    }
    if (activeId !== tabId) await activateTab(tabId);
    else renderTree();
    const actLi = treeEl.querySelector("li.active");
    if (actLi) {
      try { actLi.scrollIntoView({ block: "center" }); } catch (err) {}
      actLi.classList.add("flash");
      setTimeout(() => actLi.classList.remove("flash"), 1600);
    }
    setStatus("已在左侧栏定位: " + t.name);
  }

  function closeRightTabs(startId) {
    const idx = tabs.findIndex((t) => t.id === startId);
    if (idx < 0) return;
    // 从最右往左逐个关；用户在"未保存"确认里取消则停止
    for (let i = tabs.length - 1; i > idx; i--) {
      const before = tabs.length;
      closeTab(tabs[i].id);
      if (tabs.length === before) break;
    }
  }

  document.addEventListener("mousedown", (e) => {
    if (tabCtx && !tabCtx.contains(e.target)) hideTabCtx();
  });
  window.addEventListener("resize", hideTabCtx);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideTabCtx(); });
  if (tabCtxCloseRight) {
    tabCtxCloseRight.addEventListener("click", () => {
      if (tabCtxId != null) closeRightTabs(tabCtxId);
      hideTabCtx();
    });
  }
  if (tabCtxRevealTree) {
    tabCtxRevealTree.addEventListener("click", () => {
      const id = tabCtxId;
      hideTabCtx();
      if (id != null) revealTabInTree(id);
    });
  }

  // ---------- 文件树右键菜单：打开所在文件夹 ----------
  const treeCtx = document.getElementById("treeCtx");
  const treeCtxReveal = document.getElementById("treeCtxReveal");
  let treeCtxPath = null;

  function showTreeCtx(e, path) {
    if (!treeCtx) return;
    treeCtxPath = path;
    treeCtx.hidden = false;
    const w = treeCtx.offsetWidth, h = treeCtx.offsetHeight;
    let x = e.clientX, y = e.clientY;
    if (x + w > window.innerWidth - 8) x = window.innerWidth - w - 8;
    if (y + h > window.innerHeight - 8) y = window.innerHeight - h - 8;
    treeCtx.style.left = x + "px";
    treeCtx.style.top = y + "px";
  }
  function hideTreeCtx() { if (treeCtx) treeCtx.hidden = true; }

  document.addEventListener("mousedown", (e) => {
    if (treeCtx && !treeCtx.contains(e.target)) hideTreeCtx();
  });
  window.addEventListener("resize", hideTreeCtx);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideTreeCtx(); });
  if (treeCtxReveal) {
    treeCtxReveal.addEventListener("click", async () => {
      if (treeCtxPath) {
        const r = await API.revealInExplorer(treeCtxPath);
        if (r && r.ok) setStatus("已在资源管理器中打开: " + treeCtxPath);
        else setStatus("打开文件夹失败: " + (r && r.error || "未知错误"));
      }
      hideTreeCtx();
    });
  }

  // 复制文件完整路径（树菜单 / 标签菜单共用）
  async function copyFullPath(path) {
    if (!path) return;
    const ok = await copyViaNative(path);
    setStatus(ok ? "已复制完整路径" : "复制失败: " + path);
  }
  const treeCtxCopyPath = document.getElementById("treeCtxCopyPath");
  if (treeCtxCopyPath) {
    treeCtxCopyPath.addEventListener("click", () => {
      copyFullPath(treeCtxPath);
      hideTreeCtx();
    });
  }
  const tabCtxCopyPath = document.getElementById("tabCtxCopyPath");
  if (tabCtxCopyPath) {
    tabCtxCopyPath.addEventListener("click", () => {
      const t = tabs.find((x) => x.id === tabCtxId);
      copyFullPath(t && t.path);
      hideTabCtx();
    });
  }

  // ---------- 右键删除文件（进回收站/废纸篓，可恢复） ----------
  const TRASH_LABEL = /Mac|iPhone|iPad/i.test(navigator.platform || "") ? "废纸篓" : "回收站";
  async function deleteFileByPath(path) {
    if (!path) return;
    const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
    if (!window.confirm(`确定把「${name}」删除到${TRASH_LABEL}？\n（可在${TRASH_LABEL}还原）`)) return;
    const r = await API.deleteToTrash(path);
    if (!r || !r.ok) {
      setStatus("删除失败: " + (r && r.error || "未知错误"));
      return;
    }
    setStatus("已删除到" + TRASH_LABEL + ": " + name);
    // 关闭对应标签页；有未保存修改的标签保留并提示（避免丢编辑）
    let keptDirty = false;
    tabs.slice().forEach((t) => {
      if (t.path && t.path.toLowerCase() === path.toLowerCase()) {
        if (t.dirty) { keptDirty = true; }
        else { closeTab(t.id); }
      }
    });
    if (keptDirty) setStatus("文件已进" + TRASH_LABEL + "；有未保存修改的标签页已保留，可另存或手动关闭");
    // 刷新文件树（普通/递归模式都重新加载当前目录）
    if (state.treeDir) loadTree(state.treeDir);
  }
  const treeCtxDelete = document.getElementById("treeCtxDelete");
  if (treeCtxDelete) {
    treeCtxDelete.addEventListener("click", () => {
      deleteFileByPath(treeCtxPath);
      hideTreeCtx();
    });
  }
  const tabCtxDelete = document.getElementById("tabCtxDelete");
  if (tabCtxDelete) {
    tabCtxDelete.addEventListener("click", () => {
      const t = tabs.find((x) => x.id === tabCtxId);
      deleteFileByPath(t && t.path);
      hideTabCtx();
    });
  }

  // ---------- 右键重命名（文件树 / 标签页，双击标签页同效） ----------
  const renameModal = $("renameModal");
  const rnName = $("rnName"), rnHint = $("rnHint"), rnTitle = $("rnTitle");
  let renameOldPath = null;
  let rnMode = "rename";     // rename | create
  let rnCreateDir = null;    // create 模式的目标文件夹

  function baseName(p) {
    return String(p || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop();
  }
  function showRenameModal(path) {
    if (!path) return;
    rnMode = "rename";
    renameOldPath = path;
    rnCreateDir = null;
    rnTitle.textContent = "重命名";
    rnName.value = baseName(path);
    rnHint.textContent = "";
    renameModal.hidden = false;
    // 全选主名（不含扩展名），方便直接改
    const dot = rnName.value.lastIndexOf(".");
    rnName.focus();
    rnName.setSelectionRange(0, dot > 0 ? dot : rnName.value.length);
  }
  function showCreateModal(dir) {
    if (!dir) return;
    rnMode = "create";
    renameOldPath = null;
    rnCreateDir = dir;
    rnTitle.textContent = "新建文件";
    rnName.value = "未命名.md";
    rnHint.textContent = "将创建到: " + dir;
    renameModal.hidden = false;
    rnName.focus();
    rnName.setSelectionRange(0, 3);   // 选中"未命名"三个字
  }
  function hideRenameModal() { renameModal.hidden = true; }

  async function doRename() {
    const nn = rnName.value.trim();
    if (!nn) return;
    if (rnMode === "create") {
      if (!rnCreateDir) return;
      const r = await API.createFile(rnCreateDir, nn);
      if (!r || !r.ok) {
        rnHint.textContent = "✗ " + (r && r.error || "创建失败");
        return;
      }
      hideRenameModal();
      setStatus("已创建 " + r.name + "（" + rnCreateDir + "）");
      await openFile(r.path);          // 直接打开新文件
      if (state.treeDir) loadTree(state.treeDir);
      return;
    }
    if (!renameOldPath) return;
    if (nn === baseName(renameOldPath)) { hideRenameModal(); return; }
    const r = await API.renamePath(renameOldPath, nn);
    if (!r || !r.ok) {
      rnHint.textContent = "✗ " + (r && r.error || "重命名失败");
      return;
    }
    // 同步已打开的标签页（路径、标题、dirty 无关，内容不变）
    tabs.forEach((t) => {
      if (t.path && t.path.toLowerCase() === renameOldPath.toLowerCase()) {
        t.path = r.path;
        t.name = r.name;
      }
    });
    renderTabBar();
    setStatus("已重命名为 " + r.name);
    hideRenameModal();
    if (state.treeDir) loadTree(state.treeDir);   // 刷新文件树
  }

  $("rnOk").addEventListener("click", doRename);
  $("rnClose").addEventListener("click", hideRenameModal);
  renameModal.addEventListener("mousedown", (e) => { if (e.target === renameModal) hideRenameModal(); });
  rnName.addEventListener("keydown", (e) => {
    if (e.key === "Enter") doRename();
    else if (e.key === "Escape") hideRenameModal();
  });

  const treeCtxRename = document.getElementById("treeCtxRename");
  if (treeCtxRename) {
    treeCtxRename.addEventListener("click", () => {
      showRenameModal(treeCtxPath);
      hideTreeCtx();
    });
  }
  const treeCtxNew = document.getElementById("treeCtxNew");
  if (treeCtxNew) {
    treeCtxNew.addEventListener("click", () => {
      // 右键文件夹 → 在该文件夹内建；右键文件 → 在其所在目录建
      const dir = treeCtxPath ? (state.rawTreeEntries || []).some((e) => e.path === treeCtxPath && e.type === "dir")
        ? treeCtxPath : dirname(treeCtxPath) : state.treeDir;
      showCreateModal(dir || state.treeDir);
      hideTreeCtx();
    });
  }
  const tabCtxRename = document.getElementById("tabCtxRename");
  if (tabCtxRename) {
    tabCtxRename.addEventListener("click", () => {
      const t = tabs.find((x) => x.id === tabCtxId);
      showRenameModal(t && t.path);
      hideTabCtx();
    });
  }

  // ---------- 正文一键到顶 / 到底 ----------
  // 按当前视图模式作用于可见面板：编辑→textarea；阅读→预览 pane；分屏→两者
  function jumpPanes(toBottom) {
    const mode = state.mode;
    const targets = [];
    if (mode === "edit" || mode === "split") targets.push(editor);
    if (mode === "read" || mode === "split") targets.push(previewPane);
    targets.forEach((el) => {
      if (!el) return;
      el.scrollTop = toBottom ? el.scrollHeight : 0;
    });
  }
  $("btnJumpTop").addEventListener("click", () => jumpPanes(false));
  $("btnJumpBottom").addEventListener("click", () => jumpPanes(true));

  // ---------- 预览链接：跳系统浏览器（可在设置里关掉） ----------
  async function openExternalUrl(url) {
    if (IS_DESKTOP) {
      try {
        const api = await waitForPyApi();
        if (api && typeof api.open_external === "function") {
          const r = await api.open_external(url);
          if (r && r.ok) { setStatus("已在浏览器打开链接"); return; }
          setStatus("浏览器打开失败: " + (r && r.error || "未知错误"));
        }
      } catch (e) { /* 继续走兜底 */ }
    }
    // 浏览器模式兜底（新开标签页）
    try { window.open(url, "_blank"); } catch (e) { setStatus("无法打开链接"); }
  }

  preview.addEventListener("click", (e) => {
    const a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!a) return;
    const href = (a.getAttribute("href") || "").trim();
    if (!href || href.charAt(0) === "#") return;   // 页内锚点保持默认滚动
    if (!state.extLinks) return;                    // 开关关闭：维持软件内打开的原行为
    if (/^https?:\/\//i.test(href)) {
      e.preventDefault();
      openExternalUrl(href);
    }
    // 其它协议（mailto 等）与相对路径暂不干预
  });

  // 文档信息卡：点标题栏折叠/展开（状态持久化）
  preview.addEventListener("click", (e) => {
    if (!e.target.closest || !e.target.closest(".dm-head")) return;
    const card = preview.querySelector(".doc-meta");
    if (!card) return;
    card.classList.toggle("folded");
    state.metaFold = card.classList.contains("folded");
    try { prefSet("md-meta-fold", state.metaFold ? "1" : "0"); } catch (err) {}
  });
  // 快捷键：Ctrl+Home / Ctrl+End（不干扰 textarea 内的原生 Home/End 光标移动）
  document.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    if (e.key === "Home") { e.preventDefault(); jumpPanes(false); }
    else if (e.key === "End") { e.preventDefault(); jumpPanes(true); }
  });

  editor.addEventListener("mouseup", () => setTimeout(positionSelBar, 0));
  editor.addEventListener("keyup", (e) => {
    // 方向键/Shift 选择时也触发
    if (["Shift","ArrowLeft","ArrowRight","ArrowUp","ArrowDown","Home","End"].includes(e.key)) {
      setTimeout(positionSelBar, 0);
    } else if (editor.selectionStart === editor.selectionEnd) {
      hideSelToolbar();
    }
  });
  editor.addEventListener("scroll", hideSelToolbar);
  editor.addEventListener("blur", () => setTimeout(() => {
    if (!selBar.contains(document.activeElement)) hideSelToolbar();
  }, 120));
  document.addEventListener("mousedown", (e) => {
    if (!selBar.contains(e.target) && e.target !== editor) hideSelToolbar();
  });
  window.addEventListener("resize", hideSelToolbar);

  // ---------- 文件夹 md 文件搜索 ----------
  const fsModal = $("fileSearchModal");
  const fsRoot = $("fsRoot"), fsFilter = $("fsFilter"), fsList = $("fsList"), fsStatus = $("fsStatus"), fsContent = $("fsContent"), fsCase = $("fsCase");
  // 缓存最近一次搜索结果，供「复制全部」/「保存为 md」导出
  let lastSearchData = null, lastSearchMode = "name";
  $("btnSearchFiles").addEventListener("click", () => {
    // 默认自动选中当前浏览的文件夹：文件树目录优先，其次当前打开文件所在目录
    if (!fsRoot.value.trim()) {
      if (state.treeDir) fsRoot.value = state.treeDir;
      else if (state.path) fsRoot.value = dirname(state.path);
    } else if (state.treeDir) {
      fsRoot.value = state.treeDir;
    }
    fsModal.hidden = false;
  });
  $("fsClose").addEventListener("click", () => { fsModal.hidden = true; });
  fsModal.addEventListener("mousedown", (e) => { if (e.target === fsModal) fsModal.hidden = true; });
  $("fsPick").addEventListener("click", async () => {
    const r = await API.pickFolder();
    if (r && r.ok && r.path) fsRoot.value = r.path;
  });
  $("fsSearch").addEventListener("click", doFileSearch);
  fsFilter.addEventListener("keydown", (e) => { if (e.key === "Enter") doFileSearch(); });

  // 从一行文本里提取 http/https 链接（用于内容搜索结果只展示链接）
  function extractUrls(text) {
    const re = /https?:\/\/[^\s）)，。、)\]]+/gi;
    return text.match(re) || [];
  }

  async function doFileSearch() {
    const root = fsRoot.value.trim();
    if (!root) { fsStatus.textContent = "请先点「选择文件夹」"; return; }
    const contentQ = fsContent.value.trim();
    const nameF = fsFilter.value.trim();
    const caseSens = fsCase.checked;
    fsStatus.textContent = "搜索中…";
    fsList.innerHTML = "";
    try {
      let data;
      if (contentQ) {
        data = await API.searchMdText(root, contentQ, nameF, caseSens);
      } else {
        data = await API.searchMdFiles(root, nameF);
      }
      if (!data.ok) { fsStatus.textContent = "错误: " + data.error; return; }

      if (contentQ) {
        // 内容全文搜索：列出命中文件 + 每个文件下的命中行
        if (data.capped) {
          fsStatus.textContent = `命中过多已截断。扫描 ${data.total_files} 个 md，命中 ${data.matched_files} 个文件、共 ${data.total_hits} 处`;
        } else {
          fsStatus.textContent = `扫描 ${data.total_files} 个 md 文件，命中 ${data.matched_files} 个文件、共 ${data.total_hits} 处`;
        }
        if (!data.files.length) {
          const li = document.createElement("li");
          li.className = "fs-empty";
          li.textContent = `没有包含「${data.query}」的 md 文件`;
          fsList.appendChild(li);
          return;
        }
        data.files.forEach((f) => {
          const li = document.createElement("li");
          li.className = "fs-file";
          const head = document.createElement("div");
          head.className = "fs-name";
          head.textContent = f.name;
          head.title = f.path + "\n点击打开文件";
          head.addEventListener("click", () => { fsModal.hidden = true; openFile(f.path); });
          li.appendChild(head);
          const hitsUl = document.createElement("ul");
          hitsUl.className = "fs-hits";
          f.hits.forEach((h) => {
            const urls = extractUrls(h.text);
            const shown = urls.length ? urls.join("  ") : h.text;
            const hl = document.createElement("li");
            hl.className = "fs-hit";
            const tx = document.createElement("span");
            tx.className = "fs-line-text"; tx.textContent = shown;
            hl.appendChild(tx);
            hl.title = `第 ${h.line} 行，点击打开并定位`;
            hl.addEventListener("click", (ev) => {
              ev.stopPropagation();
              fsModal.hidden = true;
              openFile(f.path, h.line);
            });
            hitsUl.appendChild(hl);
          });
          li.appendChild(hitsUl);
          fsList.appendChild(li);
        });
        lastSearchData = data; lastSearchMode = "content";
      } else {
        // 文件名搜索（原逻辑）
        if (data.capped) {
          fsStatus.textContent = `结果过多，仅显示前 ${data.matched} 个（该目录下共 ${data.total} 个 md 文件）`;
        } else {
          fsStatus.textContent = `该目录下共 ${data.total} 个 md 文件，匹配 ${data.matched} 个`;
        }
        if (!data.files.length) {
          const li = document.createElement("li");
          li.className = "fs-empty";
          li.textContent = "没有匹配的 md 文件";
          fsList.appendChild(li);
          return;
        }
        data.files.forEach((f) => {
          const li = document.createElement("li");
          const name = document.createElement("div");
          name.className = "fs-name"; name.textContent = f.name;
          const path = document.createElement("div");
          path.className = "fs-path"; path.textContent = f.rel;
          li.appendChild(name); li.appendChild(path);
          li.title = f.path;
          li.addEventListener("click", () => { fsModal.hidden = true; openFile(f.path); });
          fsList.appendChild(li);
        });
        lastSearchData = data; lastSearchMode = "name";
      }
    } catch (e) {
      fsStatus.textContent = "搜索异常: " + e.message;
    }
  }

  // ---------- 搜索结果导出：复制全部 / 保存为 md ----------
  function buildResultsMd() {
    const data = lastSearchData;
    if (!data) return "";
    const L = [];
    L.push("# 搜索结果", "");
    if (lastSearchMode === "content") {
      L.push(`> 关键词：\`${data.query}\``);
      L.push(`> 根目录：\`${data.root}\` · 扫描 ${data.total_files} 个 md 文件，命中 ${data.matched_files} 个文件、共 ${data.total_hits} 处`);
    } else {
      L.push(`> 根目录：\`${data.root}\` · 共 ${data.total} 个 md 文件，匹配 ${data.matched} 个`);
    }
    L.push("");
    data.files.forEach((f) => {
      L.push(`## ${f.name}`, "");
      if (lastSearchMode === "content") {
        f.hits.forEach((h) => {
          const urls = extractUrls(h.text);
          L.push(`- ${urls.length ? urls.join("  ") : h.text}`);
        });
      } else {
        L.push(`- \`${f.rel}\``);
      }
      L.push("");
    });
    return L.join("\n");
  }

  $("fsCopyAll").addEventListener("click", async () => {
    if (!lastSearchData) { fsStatus.textContent = "请先执行一次搜索"; return; }
    const md = buildResultsMd();
    let ok = false;
    if (IS_DESKTOP) ok = await copyViaNative(md);
    if (!ok) fallbackCopy(md);
    fsStatus.textContent = `已复制全部结果（${lastSearchData.files.length} 个文件）到剪贴板`;
  });

  $("fsSaveAll").addEventListener("click", async () => {
    if (!lastSearchData) { fsStatus.textContent = "请先执行一次搜索"; return; }
    const md = buildResultsMd();
    let defName = "搜索结果.md";
    if (lastSearchMode === "content" && lastSearchData.query) {
      defName = "搜索结果-" + lastSearchData.query.replace(/[\\/:*?"<>|\r\n]/g, "_").slice(0, 40) + ".md";
    }
    fsStatus.textContent = "选择保存位置…";
    const r = await API.pickSaveFile(defName);
    if (!r || !r.ok) {
      fsStatus.textContent = (r && r.error && r.error !== "cancel") ? ("保存取消: " + r.error) : "已取消保存";
      return;
    }
    const s = await API.saveFile(r.path, md, "utf-8");
    if (s && s.ok) fsStatus.textContent = "已保存 ✓ " + r.path;
    else fsStatus.textContent = "保存失败: " + ((s && s.error) || "未知错误");
  });

  // ---------- 查找 / 替换（当前文件正文） ----------
  const findModal = $("findModal");
  const findInput = $("findInput"), replaceInput = $("replaceInput");
  const findCase = $("findCase"), findRegex = $("findRegex"), findStatus = $("findStatus");
  let findMatches = [], findIdx = -1;

  $("btnFind").addEventListener("click", () => { findModal.hidden = false; findInput.focus(); });
  $("findClose").addEventListener("click", () => { findModal.hidden = true; clearPreviewMarks(); });
  findModal.addEventListener("mousedown", (e) => {
    if (e.target === findModal) { findModal.hidden = true; clearPreviewMarks(); }
  });
  // Ctrl+F / Cmd+F 全局唤起查找（阅读模式下即在预览正文中查找）
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === "f" || e.key === "F")) {
      e.preventDefault();
      findModal.hidden = false;
      findInput.focus();
      try { findInput.select(); } catch (err) {}
    }
    if (e.key === "Escape" && !findModal.hidden) { findModal.hidden = true; clearPreviewMarks(); }
  });

  function computeMatches() {
    const text = editor.value;
    const term = findInput.value;
    if (!term) { findStatus.textContent = "请输入查找内容"; return null; }
    const matches = [];
    if (findRegex.checked) {
      let flags = "g";
      if (!findCase.checked) flags += "i";
      let re;
      try { re = new RegExp(term, flags); } catch (e) { findStatus.textContent = "正则错误: " + e.message; return null; }
      let m;
      while ((m = re.exec(text)) !== null) {
        if (m.index === re.lastIndex) re.lastIndex++;
        matches.push([m.index, m.index + m[0].length]);
        if (matches.length > 200000) break;
      }
    } else {
      const t = findCase.checked ? term : term.toLowerCase();
      const tt = findCase.checked ? text : text.toLowerCase();
      let idx = 0;
      while ((idx = tt.indexOf(t, idx)) !== -1) {
        matches.push([idx, idx + term.length]);
        idx += term.length;
      }
    }
    return matches;
  }

  function selectMatch(i) {
    if (!findMatches.length) return;
    findIdx = (i + findMatches.length) % findMatches.length;
    const [s, e] = findMatches[findIdx];
    if (state.mode === "read") setMode("split");
    editor.focus();
    editor.setSelectionRange(s, e);
    const line = editor.value.slice(0, s).split("\n").length;
    editor.scrollTop = Math.max(0, (line - 3) * 20);
    findStatus.textContent = `第 ${findIdx + 1} / ${findMatches.length} 个`;
  }

  function refreshFind(scrollDir) {
    // 阅读模式：直接在预览 DOM 里查找高亮，不切回编辑视图
    if (state.mode === "read") { refreshPreviewFind(scrollDir); return; }
    findMatches = computeMatches();
    if (!findMatches) return;
    if (!findMatches.length) { findStatus.textContent = "未找到"; findIdx = -1; return; }
    selectMatch(scrollDir >= 0 ? findIdx + 1 : findIdx - 1);
  }

  // —— 阅读模式预览查找：把命中文字包上 <mark>，可下一个/上一个跳转 ——
  let pfMarks = [], pfCur = -1, pfLastTerm = null;
  function clearPreviewMarks() {
    // 先解除已记录的 mark，再兜底清扫预览中残留的查找标记，最后合并相邻文本节点
    pfMarks.forEach((m) => {
      const p = m.parentNode;
      if (!p) return;
      p.replaceChild(document.createTextNode(m.textContent), m);
    });
    preview.querySelectorAll("mark.pf-hit").forEach((m) => {
      const p = m.parentNode;
      if (!p) return;
      p.replaceChild(document.createTextNode(m.textContent), m);
      try { p.normalize(); } catch (err) {}
    });
    pfMarks = []; pfCur = -1; pfLastTerm = null;
  }
  function buildPreviewMatches(term, caseSensitive, useRegex) {
    clearPreviewMarks();
    let re;
    try {
      re = new RegExp(useRegex ? term : term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        caseSensitive ? "g" : "gi");
    } catch (e) { findStatus.textContent = "正则错误: " + e.message; return; }
    const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT, null);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach((node) => {
      const text = node.nodeValue;
      if (!text || !text.trim()) return;
      let last = 0, m, frag = null;
      while ((m = re.exec(text)) !== null) {
        if (!m[0]) { re.lastIndex++; continue; }   // 防空匹配死循环
        if (!frag) frag = document.createDocumentFragment();
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        const mark = document.createElement("mark");
        mark.className = "pf-hit";
        mark.textContent = m[0];
        frag.appendChild(mark);
        pfMarks.push(mark);
        last = m.index + m[0].length;
      }
      if (frag) {
        frag.appendChild(document.createTextNode(text.slice(last)));
        node.parentNode.replaceChild(frag, node);
      }
    });
  }
  function pfSelect(i) {
    if (!pfMarks.length) return;
    if (pfCur >= 0 && pfMarks[pfCur]) pfMarks[pfCur].classList.remove("pf-cur");
    pfCur = ((i % pfMarks.length) + pfMarks.length) % pfMarks.length;
    const el = pfMarks[pfCur];
    if (!el || !document.contains(el)) return;   // 预览已重绘，标记失效
    el.classList.add("pf-cur");
    const pane = previewPane;
    if (pane) {
      const pr = pane.getBoundingClientRect();
      const hr = el.getBoundingClientRect();
      pane.scrollTop = Math.max(0, pane.scrollTop + (hr.top - pr.top) - pane.clientHeight / 3);
    }
    findStatus.textContent = `第 ${pfCur + 1} / ${pfMarks.length} 个`;
  }
  function refreshPreviewFind(scrollDir) {
    const term = findInput.value;
    if (!term) { findStatus.textContent = "请输入查找内容"; return; }
    // 预览被重绘过（编辑/自动保存）则标记已失效，强制重建
    if (pfMarks.length && !document.contains(pfMarks[0])) { pfMarks = []; pfCur = -1; pfLastTerm = null; }
    const key = term + "|" + findCase.checked + "|" + findRegex.checked;
    if (pfLastTerm !== key) {
      buildPreviewMatches(term, findCase.checked, findRegex.checked);
      pfLastTerm = key;
      pfCur = -1;
    }
    if (!pfMarks.length) { findStatus.textContent = "未找到"; return; }
    pfSelect(pfCur === -1 ? (scrollDir >= 0 ? 0 : pfMarks.length - 1) : pfCur + scrollDir);
  }

  $("findNext").addEventListener("click", () => refreshFind(1));
  $("findPrev").addEventListener("click", () => refreshFind(-1));
  findInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); refreshFind(e.shiftKey ? -1 : 1); }
  });

  $("findReplace").addEventListener("click", () => {
    findMatches = computeMatches();
    if (!findMatches || !findMatches.length) { findStatus.textContent = "未找到"; return; }
    const s = editor.selectionStart, e2 = editor.selectionEnd;
    const cur = findMatches.find(([a, b]) => a === s && b === e2);
    if (!cur) { findStatus.textContent = "请先用「上一个/下一个」定位到一个匹配"; return; }
    const [a, b] = cur;
    const repl = replaceInput.value;
    let newVal;
    if (findRegex.checked) {
      const re = new RegExp(findInput.value, findCase.checked ? "g" : "gi");
      newVal = editor.value.slice(0, a) + editor.value.slice(a, b).replace(re, repl) + editor.value.slice(b);
    } else {
      newVal = editor.value.slice(0, a) + repl + editor.value.slice(b);
    }
    editor.value = newVal;
    afterEdit();
    findStatus.textContent = "已替换 1 处";
    findMatches = computeMatches() || [];
    selectMatch(findIdx);
  });

  $("findReplaceAll").addEventListener("click", () => {
    const text = editor.value;
    const term = findInput.value;
    if (!term) { findStatus.textContent = "请输入查找内容"; return; }
    let newVal, count = 0;
    if (findRegex.checked) {
      const re = new RegExp(term, findCase.checked ? "g" : "gi");
      newVal = text.replace(re, () => { count++; return replaceInput.value; });
    } else {
      const repl = replaceInput.value;
      const t = findCase.checked ? term : term.toLowerCase();
      const src = findCase.checked ? text : text.toLowerCase();
      let idx = 0, last = 0, out = "";
      while ((idx = src.indexOf(t, idx)) !== -1) {
        out += text.slice(last, idx) + repl;
        last = idx + term.length;
        idx = last;
        count++;
      }
      out += text.slice(last);
      newVal = out;
    }
    if (!count) { findStatus.textContent = "未找到"; return; }
    editor.value = newVal;
    afterEdit();
    findStatus.textContent = `已替换 ${count} 处`;
    findMatches = computeMatches() || [];
    findIdx = -1;
  });

  // ---------- 启动 ----------
  async function init() {
    // 任何未捕获错误都显示在兜底层，避免纯白屏
    window.addEventListener("error", (e) => {
      bootError("页面脚本出错：\n" + (e.message || e.error || "未知错误"));
      pyLog("JS错误: " + (e.message || e.error) + " @" + (e.filename || "") + ":" + (e.lineno || ""));
    });

    // 先加载持久化偏好（原生桥读 prefs.json），再应用各项设置
    try {
      const pr = await API.getPrefs();
      if (pr && pr.ok && pr.prefs && typeof pr.prefs === "object") Object.assign(PREFS, pr.prefs);
    } catch (e) { pyLog("读取偏好失败: " + (e && e.message || e)); }

    state.dark = prefGet("md-dark", "0") === "1";
    if (prefGet("md-sidebar", "1") === "0") document.body.classList.add("sidebar-collapsed");
    // 恢复上次的侧栏宽度
    const sbw = prefGet("md-sidebar-w", "");
    if (sbw) document.documentElement.style.setProperty("--sbw", sbw);
    state.treeSort = prefGet("md-tree-sort", "name");
    state.hideDirs = prefGet("md-hide-dirs", "0") === "1";
    state.extLinks = prefGet("md-ext-links", "1") !== "0";
    state.metaFold = prefGet("md-meta-fold", "1") !== "0";
    const tv0 = prefGet("md-tree-view", "");
    const tv = ["flat", "tree", "recursive"].includes(tv0)
      ? tv0
      : (prefGet("md-tree-recursive", "0") === "1" ? "recursive" : "flat");   // 兼容旧偏好
    state.treeView = tv;
    state.treeFolder = tv === "tree";
    state.treeRecursive = tv === "recursive";
    state.autosave = prefGet("md-autosave", "1") !== "0";
    // 大纲面板：上次打开过则启动时保持显示
    if (prefGet("md-outline", "0") === "1") outlinePanel.hidden = false;
    updateTreeSortBtn();
    updateTreeRecurseBtn();
    const sd = $("setHideDirs"); if (sd) sd.checked = state.hideDirs;
    const sa = $("setAutosave"); if (sa) sa.checked = state.autosave;
    const se = $("setExtLinks"); if (se) se.checked = state.extLinks;
    const sr = $("setRecentMax"); if (sr) sr.value = String(recentMax);
    applyTheme();
    // 默认阅读模式（可复制不可改）；若用户曾切换过视图则恢复上次选择
    let initMode = "read";
    const m = prefGet("md-mode", "");
    if (m) initMode = m;
    setMode(initMode);
    render();
    hideBoot();

    const params = new URLSearchParams(location.search);
    const fromUrl = params.get("open");
    // 浏览器模式 ?open= 才需要解码；桌面端 __MD_OPEN__ 是明文路径，
    // decodeURIComponent 会破坏含 % 的路径（导致双击打开失败/空白）
    const openParam = fromUrl ? decodeURIComponent(fromUrl) : (window.__MD_OPEN__ || "");
    if (openParam) {
      // 双击关联的 .md 文件启动：作为首个标签页打开
      openFile(openParam);
    } else {
      // 起始一个空白标签页
      const t = { id: ++_uid, path: null, name: "未命名.md", encoding: "utf-8",
        content: "", dirty: false, scrollTop: 0, selStart: 0, selEnd: 0 };
      tabs.push(t); activeId = t.id;
      editor.value = ""; fileNameEl.textContent = "未命名.md";
      encodingEl.textContent = "编码 UTF-8"; setDirty(false); render();
      loadTree(null);
      setStatus("就绪 — 点「打开」选择 .md 文件，或拖入文件");
    }
    renderTabBar();
    hideBoot();
  }

  // 供桌面端单实例 IPC 调用：外部双击 .md 时，在已运行窗口里开新标签页
  window.__openExternal = function (p) { openFile(p, null, true); };

  init();
})();
