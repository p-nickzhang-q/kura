/**
 * PathPickerModal 的纯路径函数 (无 DOM/Vue 依赖, 可直接单测)。
 *
 * 服务端目录浏览以 POSIX 路径为主, 但桌面浏览器/Windows NAS 也可能出现盘符与反斜杠,
 * 所以这里统一兼容 `/` 与 `\`。
 */
export interface PathCrumb {
  label: string;
  path: string;
}

function stripTrailing(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  if (/^[\\/]+$/.test(trimmed)) return trimmed[0]!;
  // 盘符根保留反斜杠/斜杠, 否则面包屑会把 C:\ 显示成 C:
  if (/^[a-zA-Z]:[\\/]$/.test(trimmed)) return trimmed;
  return trimmed.replace(/[\\/]+$/, "");
}

function isWindowsStyle(path: string): boolean {
  return /^[a-zA-Z]:/.test(path);
}

function comparable(path: string): string {
  const normalized = stripTrailing(path).replaceAll("\\", "/");
  return isWindowsStyle(normalized) ? normalized.toLowerCase() : normalized;
}

function driveRootOf(path: string): string | null {
  return /^([a-zA-Z]:)[\\/]/.test(path) ? path.slice(0, 2) : null;
}

/** 两个路径是否指向同一个目录 (仅用于高亮当前根)。 */
export function isSamePath(a: string, b: string): boolean {
  return comparable(a) === comparable(b);
}

/** `path` 是否在 `root` 之内 (含根本身)。 */
export function isPathWithin(root: string, path: string): boolean {
  const r = comparable(root);
  const p = comparable(path);
  if (!r || !p) return false;
  if (p === r) return true;
  return p.startsWith(r.endsWith("/") ? r : `${r}/`);
}

/** 上一级目录; 已到文件系统根 (或盘符根) 返回 null。 */
export function parentPath(path: string): string | null {
  const raw = path.trim();
  if (!raw) return null;
  const trimmed = stripTrailing(raw);
  if (trimmed === "/" || trimmed === "\\") return null;
  if (/^[a-zA-Z]:[\\/]?$/.test(trimmed)) return null;

  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (index < 0) return null;
  if (index === 0) return trimmed[0]!;
  const parent = trimmed.slice(0, index);
  if (/^[a-zA-Z]:$/.test(parent)) {
    const sep = trimmed[index] === "\\" ? "\\" : "/";
    return `${parent}${sep}`;
  }
  return parent || null;
}

/**
 * 面包屑: 当前路径在某个允许根内时从该根开始逐级展开 (每级都可点);
 * 都在根外时退化为从文件系统根/盘符逐级展开。
 */
export function pathBreadcrumbs(current: string, roots: string[]): PathCrumb[] {
  const raw = current.trim();
  if (!raw) return [];
  const path = stripTrailing(raw);

  const cleanRoots = roots.map((root) => stripTrailing(root)).filter(Boolean);
  const matched = cleanRoots
    .filter((root) => isPathWithin(root, path))
    .sort((a, b) => comparable(b).length - comparable(a).length)[0];

  if (matched) {
    const sep = matched.includes("\\") && !matched.includes("/") ? "\\" : "/";
    const rel = comparable(path).slice(comparable(matched).length).replace(/^\/+/, "");
    // rel 从 comparable 取会丢掉原始大小写; 路径尾段用原 path 切更稳妥。
    const rawRel = stripTrailing(path).slice(stripTrailing(matched).length).replace(/^[\\/]+/, "");
    const parts = (rel ? rawRel : "").split(/[\\/]+/).filter(Boolean);
    const crumbs: PathCrumb[] = [{ label: matched, path: matched }];
    let acc = matched;
    for (const part of parts) {
      if (acc === "/" || acc === "\\") acc = `${acc}${part}`;
      else if (/[\\/]$/.test(acc)) acc = `${acc}${part}`;
      else acc = `${acc}${sep}${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  const drive = driveRootOf(path);
  if (drive) {
    const sep = path.includes("\\") ? "\\" : "/";
    const root = `${drive}${sep}`;
    const crumbs: PathCrumb[] = [{ label: root, path: root }];
    let acc = root;
    for (const part of path.slice(2).replace(/^[\\/]+/, "").split(/[\\/]+/).filter(Boolean)) {
      acc = `${acc}${part}`;
      crumbs.push({ label: part, path: acc });
      acc = `${acc}${sep}`;
    }
    return crumbs;
  }

  if (path.startsWith("/")) {
    const crumbs: PathCrumb[] = [{ label: "/", path: "/" }];
    let acc = "";
    for (const part of path.slice(1).split("/").filter(Boolean)) {
      acc = `${acc}/${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  return [{ label: path, path }];
}
