/**
 * 工单视图公共模块
 *
 * 读数唯一来源是 dsh-backlog 自己的 sqlite（默认 ~/.dsh/backlog/backlog.db，
 * 可用 DSH_BACKLOG_DB 覆盖，见 gateway/backlog-source.ts 的 backlog 表）。
 * 本模块不建表、不缓存、不写：/backlog 每次现读现渲染。
 *
 * 和 /reminders 的差别只在数据形状：工单有状态四档，按档分组显示，
 * 每组内按创建时间升序（和 store.list() 同序）。一行一条：
 *   [状态] 标题（id）
 * note 不上屏——翻备注是详情的事，列表只给人扫一眼。
 *
 * 列表只列未完成（待办/调研中/已定方案）：已完成条目一条都不上屏，
 * 只留一句「另有 n 条已完成」，别把干完的活再铺一遍。数据层不过滤——
 * dsh-backlog 的 backlog_list 仍能查到全部。
 *
 * 条数多时不硬塞：按字符预算裁剪，最后补一句「还有 n 条（共 m 条）」，
 * 让使用者知道没列全。切块发送归 commands/backlog.ts。
 */

/** dsh-backlog 的工单表名，和 plugins/dsh-backlog/src/store.ts 的 SCHEMA 同一个 */
export const BACKLOG_TABLE = 'backlog';

/** 四档状态，顺序就是上屏顺序（和 dsh-backlog 的 BACKLOG_STATUSES 一致） */
export const BACKLOG_STATUSES = ['待办', '调研中', '已定方案', '已完成'] as const;

/** 一条工单的状态类型 */
export type BacklogStatus = (typeof BACKLOG_STATUSES)[number];

/** 不在这四档里的状态（旧数据/手写库）归到这一组，排在四档之后 */
export const OTHER_STATUS_LABEL = '其他';

/** 已完成这一档：只算数、不上屏（QQ 推送只列未完成的工单） */
export const DONE_STATUS: BacklogStatus = '已完成';

/** 渲染选项：onlyOpen 默认 true —— 列表不列已完成；要全量得显式传 false */
export interface RenderBacklogOptions {
  onlyOpen?: boolean;
}

/** 列表最多上屏的字符数（不含最后的「还有 n 条」），超了就裁 */
export const MAX_BACKLOG_CHARS = 1200;

/** 单行标题过长时的截断长度，别让一行吃掉整个预算 */
const MAX_TITLE_CHARS = 120;

/** 标题行 emoji（整个消息只有这一个） */
const TITLE_EMOJI = '🗂';

/** 没有工单时回这一句（库在、表在、确实一条没有） */
export const NO_BACKLOG = '工单池是空的';

/** 库文件不存在时回这一句（不是「空」，是还没建） */
export const BACKLOG_DB_MISSING = '工单库还没建';

/** 库在但读不出来（表没建 / 打开失败 / 查询抛错）时回这一句 */
export const BACKLOG_UNREADABLE = '工单读不出来（打不开 backlog 库）';

/** 群聊里的统一回复：工单是私事，群里一个字都不吐 */
export const BACKLOG_C2C_ONLY = '该指令仅限私聊使用';

/** sqlite 一行（字段全部未知类型，规整时安全退化） */
export interface BacklogRow {
  id?: unknown;
  title?: unknown;
  status?: unknown;
  note?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  /** 兼容驼峰命名的读数来源（测试/将来的出口） */
  createdAt?: unknown;
  updatedAt?: unknown;
}

/** 规整后的一条工单（渲染用） */
export interface BacklogItem {
  id: string;
  title: string;
  status: string;
  createdAt: string;
}

/**
 * 读数结果三态：
 *   ok:true + 空数组 = 确实没有工单
 *   ok:false, missing = 库文件不在
 *   ok:false, unreadable = 库在但读不出来
 * 三态说法不能混，命令层据此给不同的提示。
 */
export type BacklogReadResult =
  | { ok: true; rows: BacklogRow[] }
  | { ok: false; reason: 'missing' | 'unreadable' };

/** 惰性读工单：每次调用现读库 */
export type BacklogReader = () => BacklogReadResult;

/** 把读数规整成 BacklogItem[]；不是数组、缺字段一律安全退化 */
export function foldBacklog(payload: unknown): BacklogItem[] {
  if (!Array.isArray(payload)) return [];
  const out: BacklogItem[] = [];
  for (const raw of payload) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as BacklogRow;
    const id = String(row.id ?? '').trim();
    if (!id) continue;
    const title = String(row.title ?? '').trim();
    out.push({
      id,
      title: title || id,
      status: String(row.status ?? '').trim(),
      createdAt: String(row.created_at ?? row.createdAt ?? '').trim(),
    });
  }
  return out;
}

/** 单行：`[状态] 标题（id）`，标题过长按字符截断（不破 id） */
export function formatBacklogLine(item: BacklogItem): string {
  const chars = [...item.title];
  const title = chars.length > MAX_TITLE_CHARS ? `${chars.slice(0, MAX_TITLE_CHARS).join('')}…` : item.title;
  const status = item.status || OTHER_STATUS_LABEL;
  return `[${status}] ${title}（${item.id}）`;
}

/** 分组：四档按固定顺序，其余状态按出现顺序缀在后面 */
export function groupBacklog(items: BacklogItem[]): Array<{ label: string; items: BacklogItem[] }> {
  const buckets = new Map<string, BacklogItem[]>();
  for (const label of BACKLOG_STATUSES) buckets.set(label, []);
  for (const item of items) {
    const label = (BACKLOG_STATUSES as readonly string[]).includes(item.status)
      ? item.status
      : OTHER_STATUS_LABEL;
    const bucket = buckets.get(label);
    if (bucket) bucket.push(item);
    else buckets.set(label, [item]);
  }
  return [...buckets.entries()]
    .filter(([, list]) => list.length > 0)
    .map(([label, list]) => ({ label, items: list }));
}

/** 已完成只露个数字：一行，不展开条目 */
export function formatDoneNote(count: number): string {
  return `另有 ${count} 条已完成`;
}

/**
 * 渲染整张表：标题一行（未完成条数），然后按状态分组，一行一条。
 * 空表给 NO_BACKLOG；已完成只在末尾留一句「另有 n 条已完成」。
 * onlyOpen 默认 true（QQ 推送走这个）；传 false 才把已完成也列出来（排查用）。
 * 超出 budget 就在能放下的地方停，补一句「还有 n 条（共 m 条）」。
 * budget 可注入，测试用；线上走 MAX_BACKLOG_CHARS。
 */
export function renderBacklog(
  items: BacklogItem[],
  budget: number = MAX_BACKLOG_CHARS,
  options: RenderBacklogOptions = {},
): string {
  if (items.length === 0) return NO_BACKLOG;
  const onlyOpen = options.onlyOpen !== false;
  const visible = onlyOpen ? items.filter((item) => item.status !== DONE_STATUS) : items;
  const doneCount = items.length - visible.length;
  const doneLine = doneCount > 0 ? formatDoneNote(doneCount) : '';
  // 全是已完成：不列分组、不列条目，只给总数口径和一句数字
  if (visible.length === 0) return [`${TITLE_EMOJI} 工单池 0 条`, doneLine].filter(Boolean).join('\n');

  const total = visible.length;
  const lines: string[] = [`${TITLE_EMOJI} 工单池 ${total} 条`];
  let used = lines[0]!.length;
  let shown = 0;
  // 给「还有 n 条（共 m 条）」和「另有 n 条已完成」留位置，别让尾巴顶出预算
  const reserve =
    `…还有 ${total} 条（共 ${total} 条）`.length + 1 + (doneLine ? doneLine.length + 1 : 0);
  let truncated = false;

  for (const group of groupBacklog(visible)) {
    const heading = `▍${group.label} ${group.items.length} 条`;
    if (used + heading.length + 1 + reserve > budget && shown > 0) {
      truncated = true;
      break;
    }
    lines.push(heading);
    used += heading.length + 1;
    for (const item of group.items) {
      const line = formatBacklogLine(item);
      if (shown > 0 && used + line.length + 1 + reserve > budget) {
        truncated = true;
        break;
      }
      lines.push(line);
      used += line.length + 1;
      shown += 1;
    }
    if (truncated) break;
  }

  if (shown < total) lines.push(`…还有 ${total - shown} 条（共 ${total} 条）`);
  if (doneLine) lines.push(doneLine);
  return lines.join('\n');
}

/** 群聊兜底判定：群消息一律不读工单、不报条数 */
export function isGroupContext(cmdCtx: { message?: { kind?: string; groupOpenid?: string } }): boolean {
  const message = cmdCtx?.message;
  return message?.kind === 'group' || Boolean(message?.groupOpenid);
}
