import type { Db } from "./driver";
import { backfillActors, repairActorData } from "./actors";
import { AppError, EXIT } from "../exit";

/**
 * 迁移用 `pragma user_version` 递增, 不引入迁移框架。
 * 规则: 只追加、不改已发布条目; 每条必须在旧库上幂等。
 *
 * v1 是脚手架时期的占位(以文件路径为主键), 已被 v2 的域模型取代。
 * 保留 v1 而不是删掉, 是为了让 v1 时期建过库的人也能线性升上来。
 */
const MIGRATIONS: string[] = [
  // v1 — 占位, 勿改
  `
  create table if not exists items (
    path     text primary key,
    size     integer not null,
    mtime_ms integer not null,
    sha256   text not null,
    seen_at  integer not null default (unixepoch())
  );
  `,

  // v2 — 真正的域模型: 条目以番号为身份, 文件是索引, 快照按 (条目, 来源) 存
  `
  drop table if exists items;

  create table libraries (
    id         integer primary key autoincrement,
    name       text not null unique,
    root       text not null,
    template   text not null default '{content_type}/{studio}/{number}',
    created_at integer not null default (unixepoch())
  );

  create table items (
    number        text primary key,
    content_type  text not null,
    title         text,
    plot          text,
    release_date  text,
    duration_min  integer,
    studio        text,
    label         text,
    series        text,
    directors     text,
    actors        text,
    tags          text,
    poster_urls   text,
    cover_urls    text,
    thumb_urls    text,
    field_sources text,
    pinned        text,
    updated_at    integer not null default (unixepoch())
  );

  create table media_files (
    path       text primary key,
    library_id integer not null references libraries(id) on delete cascade,
    number     text references items(number) on delete set null,
    size       integer not null,
    mtime_ms   integer not null,
    sha256     text,
    phase      text,
    seen_at    integer not null default (unixepoch())
  );
  create index if not exists media_files_number on media_files(number);
  create index if not exists media_files_library on media_files(library_id);

  create table snapshots (
    number     text not null,
    site       text not null,
    fields     text not null,
    fetched_at integer not null default (unixepoch()),
    primary key (number, site)
  );
  `,

  // v3 — 图片资源的本地缓存 (URL → 文件)。DB 是源, 文件是产物, 与 NFO 同一方向。
  `
  create table resources (
    url          text primary key,
    path         text not null,
    content_type text,
    size         integer not null,
    fetched_at   integer not null default (unixepoch())
  );
  `,

  // v4 — 库级"不整理"开关: 旧成品库只索引, 不允许移动/改名/写 NFO
  `
  alter table libraries add column organize_enabled integer not null default 1;
  `,

  // v5 — 翻译: 覆盖 title/plot 前先把原文存下来 (NFO originaltitle 与目录名都要用)
  `
  alter table items add column title_original text;
  alter table items add column plot_original text;
  `,

  // v6 — 持久化任务: 关掉软件后仍能看到"上次跑到 37/200, 中断了"
  `
  create table tasks (
    id          integer primary key autoincrement,
    type        text not null,
    status      text not null,
    payload     text not null default '{}',
    total       integer not null default 0,
    processed   integer not null default 0,
    failed      integer not null default 0,
    error       text,
    created_at  integer not null default (unixepoch()),
    started_at  integer,
    finished_at integer,
    owner_pid   integer
  );
  create index if not exists tasks_status on tasks(status, id);
  `,

  // v7 — 失败重试计数: 没抓到标题的条目不能永远躺在待刮队列里被反复重试
  `
  alter table items add column scrape_attempts integer not null default 0;
  alter table items add column last_error text;
  `,

  // v8 — 演员一等实体: items.actors 仍是快照(JSON), 这里是它派生出的索引
  `
  create table actors (
    id         integer primary key autoincrement,
    name       text not null,
    normalized text not null unique
  );

  create table item_actors (
    number   text not null references items(number) on delete cascade,
    actor_id integer not null references actors(id) on delete cascade,
    position integer not null default 0,
    primary key (number, actor_id)
  );
  create index if not exists item_actors_actor on item_actors(actor_id);
  `,

  // v9 — 影视域 (ADR 0008): 域挂在库上, 条目冗余一列省 join; 剧的集自成一表;
  // 演员按域标记(同一个演员两边都会出现, 但 [演员] 维度只对 av 有意义)。
  // 纯加法: 老库升级后所有行 domain 都是 'av', av 域行为逐字不变。
  `
  alter table libraries add column domain text not null default 'av';
  alter table items add column domain text not null default 'av';
  alter table actors add column domain text not null default 'av';
  alter table media_files add column season integer;
  alter table media_files add column episode integer;

  create table episodes (
    number       text not null references items(number) on delete cascade,
    season       integer not null default 1,
    episode      integer not null,
    title        text,
    plot         text,
    air_date     text,
    duration_min integer,
    field_sources text,
    primary key (number, season, episode)
  );
  `,

  // v10 — 修演员索引的两处历史漂移 (纯数据修复, 不改表结构):
  //  1. 占位文本 (未知演员 / N/A) 被当成演员存进了 items.actors
  //  2. 0.6.11 从 nfo 读演员时只写了 JSON 没建索引, 那些条目的演员在筛选里不存在
  // 升级即自愈, 不需要用户跑任何命令。
  // 纯数据修复, 没有 SQL: 具体动作在 AFTER_MIGRATIONS[10]
  ``,

  // v11 — 库域合并 (ADR 0009): 电影与剧集合成一个 video 域。
  // 条目类型(电影/剧集)已经在身份键里(tmdb:movie: / tmdb:tv:), 库不必再分两种 ——
  // 而且 media_files.path 是主键, 一个文件只能属于一个库, 同根两库本来就做不到。
  `
  update libraries set domain = 'video' where domain in ('movie', 'tv');
  `,

  // v12 — 影视条目的演员没进索引 (刮削时直接写了 items.actors 的 JSON)。
  // 症状是"演员筛选里搜不到这些剧的演员"。修复动作与 v10 相同: 重建全部索引。
  ``,

  // v13 — 纯数据修复: 清理绑定时误写进 episodes 的"文件行"(动作在 AFTER_MIGRATIONS[13])
  ``,

  // v14 — 库记住自己绑在哪块盘上(卷指纹)。
  // 移动硬盘的盘符是谁插上谁占: 两块盘轮流套 E:\视频 时路径一模一样、内容全换,
  // 光看路径分不出"原来那块盘"和"插错盘了"。老库这一列为 NULL, 下次扫描时补记。
  `
  alter table libraries add column volume_id text;
  `,

  // v15 — 库在侧栏里的顺序由人拖出来, 不再按名字排。
  // 排序以前是 `order by name`: 改了名就跳位置, 也没法把常用的库放最上面。
  // 老库这一列为 NULL, 读的时候按名字兜底 —— 升级前后看到的顺序一样。
  `
  alter table libraries add column sort_order integer;
  `,

  // v16 — 待办页那两行贵数字(可整理 / NFO 待回写)算一次要遍历全库 + 读遍 nfo。
  // 以前每次切库都重算, 移动硬盘上 12 秒。现在算完存一份, 进页面先拿旧的顶着,
  // 后台再算新的。payload 是整个 TodoPlans 的 JSON —— 它只给界面看, 没有查询需求。
  `
  create table todo_cache (
    key         text primary key,
    payload     text not null,
    computed_at integer not null
  );
  `,

  // v17 — 翻页卡死的真因: 按库限定条目那条 exists 选错了索引 (已知问题 #1)。
  //
  // `exists (… where m.number = items.number and m.library_id = ?)` 里优化器挑了只有
  // library_id 的 media_files_library, 于是 items 的每一行都要把这个库的全部
  // media_files 扫一遍找 number —— 复杂度 n×n。实测 2 万条目时 countPending 要
  // 10.6 秒(用户嘴里的"假死"), 而同样条件的 `in (子查询)` 写法只要 15ms。
  //
  // 复合索引让它变成一次索引查找: 10,685ms → 8.8ms。
  // 旧的 media_files_library 是这个复合索引的前缀, 冗余, 一并删掉(前面的查询
  // 照样走它 —— 前缀列能用)。
  `
  create index if not exists media_files_library_number on media_files(library_id, number);
  drop index if exists media_files_library;
  `,

  // v18 — 收藏: 人给条目打的单个标记。
  //
  // 不用片单/分组表: 需求是「标一下, 之后能只看这些」, 没有「一个条目进多个片单」的需求。
  // 放 items 上是纯加法 —— 合并条目、删库、nfo 往返都不用维护第三张表的关系。
  // 存时间而不是布尔: 以后要「按收藏时间排」时不用再加列。
  `
  alter table items add column favorited_at integer;
  create index if not exists items_favorited on items(favorited_at) where favorited_at is not null;
  `,

  // v19 — 破解版识别: 靠**原始文件名**里有没有「破解/无码/UC/LTX…」这类关键字。
  //
  // 为什么要单独存 `orig_name`: 扫描每次都是拿**当前路径**重算 phase, 而整理会把文件改名
  // 成 `演员/番号/番号.mp4` —— 关键字当场就没了(真机 4604 个文件 mosaic 全是 null)。
  // 第一次扫到时记下原始文件名, 之后不管怎么搬怎么改都还记得住。
  //
  // `cracked` 是 0/1 的判定结果, 一并存下来是为了筛选能走部分索引 —— 每次查询都去
  // 重解析 orig_name 等于把这张表当文本扫描。
  `
  alter table media_files add column orig_name text;
  alter table media_files add column cracked integer;
  create index if not exists media_files_cracked on media_files(number) where cracked = 1;
  `,

  // v20 — 局域网播放进度 (ADR 0014): 只记本机 SQLite, 不写 NFO / 不同步 Emby。
  //
  // 按 file_id 主键: 一个视频文件一条进度, 覆盖写 (续播只关心最新位置)。
  // number 冗余存一份是为了列表按条目聚合时不用先 join media_files 才能过滤,
  // 也方便文件被重新扫描后仍按条目查; 文件被删时这里是垃圾行 (无外键级联:
  // media_files 主键是 path, 不是 rowid, 而 rowid 可能复用, 见 ADR 0014)。
  `
  create table if not exists playback_progress (
    file_id      integer primary key,
    number       text not null,
    position_sec real not null default 0,
    duration_sec real not null default 0,
    finished     integer not null default 0,
    updated_at   integer not null
  );
  create index if not exists idx_playback_progress_number on playback_progress(number);
  `,

  // v21 — 跨进程长任务锁 (ADR 0017 决策 4): 桌面 / 服务端 / CLI 可以同时开同一个库,
  // 而 organize 是唯一不可逆的动作 —— 进程内的 exclusive() 变量拦不住另一个进程。
  //
  // 一张租约表, 一把全局锁 (name 只有 'long-task'):
  //  - 抢不到 → 调用方回 EXIT.RETRYABLE (退出码 3), 不排队不阻塞;
  //  - 持有者每 15s 写一次 heartbeat_at, 超过 60s 没心跳视为过期, 别人可接管;
  //  - 同一台机器上 owner_pid 已经不在时也算过期 (不用等 60 秒), 与
  //    tasks.owner_pid / recoverInterrupted 的兜底口径一致。
  `
  create table if not exists locks (
    name         text primary key,
    owner_pid    integer not null,
    host         text not null,
    acquired_at  integer not null,
    heartbeat_at integer not null
  );
  `,
];

/** 当前 schema 版本 = MIGRATIONS 条数 (镜像标签 `kura.schema-version` 与 `/healthz` 以此为准)。 */
export const SCHEMA_VERSION = MIGRATIONS.length;

/**
 * 迁移之后需要跑代码的步骤 (SQL 做不了的: NFKC 规范化)。
 * 键是**目标版本号**, 只在该版本刚被应用时执行一次。
 */
const AFTER_MIGRATIONS: Record<number, (db: Db) => void> = {
  8: (db) => backfillActors(db),
  10: (db) => repairActorData(db),
  12: (db) => repairActorData(db),
  13: (db) => cleanFilePlantedEpisodes(db),
};

/**
 * 删掉"由文件生成"的集行。
 *
 * 绑定目录时曾经顺手把 `(number, season, episode)` 插进 episodes —— 那张表应该只装
 * 来源声明的集列表。污染后果: 成长的烦恼真声明 166 集, 加上 165 个文件行报出 310 集。
 * 文件行没有 field_sources (刮削写入的都有), 据此可精确清理。
 */
function cleanFilePlantedEpisodes(db: Db): void {
  const columns = db.all<{ name: string }>("pragma table_info(episodes)");
  if (columns.length === 0) return;
  db.run("delete from episodes where field_sources is null");
}

export function migrate(db: Db): number {
  const row = db.get<{ user_version: number }>("pragma user_version");
  const from = row?.user_version ?? 0;

  // 降级: 装了旧版去开新版建的库。旧代码不认识新列, 继续跑会写出半残数据 —— 宁可拒绝。
  if (from > SCHEMA_VERSION) {
    throw new AppError(
      `数据库是这个程序更新的版本建的 (schema v${from}, 当前支持到 v${SCHEMA_VERSION})。请装回新版, 不要用旧版打开。`,
      EXIT.NEEDS_INPUT,
      { schemaVersion: from, supported: SCHEMA_VERSION },
    );
  }

  for (let v = from; v < SCHEMA_VERSION; v++) {
    db.exec("begin");
    try {
      // 只有代码动作的版本 (纯数据修复) 没有 SQL, 空串不能丢给 exec
      const sql = MIGRATIONS[v] ?? "";
      if (sql.trim() !== "") db.exec(sql);
      AFTER_MIGRATIONS[v + 1]?.(db);
      db.exec(`pragma user_version = ${v + 1}`);
      db.exec("commit");
    } catch (err) {
      db.exec("rollback");
      throw err;
    }
  }
  return SCHEMA_VERSION;
}