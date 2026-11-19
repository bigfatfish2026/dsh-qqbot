import { describe, it, expect, vi } from 'vitest';
import { backlogCommand } from './backlog.ts';
import { isOwner } from './owner.ts';
import { buildCommandList } from './index.ts';
import {
  BACKLOG_C2C_ONLY,
  BACKLOG_DB_MISSING,
  BACKLOG_UNREADABLE,
  NO_BACKLOG,
  renderBacklog,
  foldBacklog,
} from '../backlog-view.ts';
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';

const OWNER = 'test-owner-openid-0001';

function makeCtx(senderId = OWNER, kind: 'c2c' | 'group' = 'c2c', groupOpenid?: string): SlashCommandHandlerContext {
  return {
    message: { senderId, kind, ...(groupOpenid ? { groupOpenid } : {}) },
    bot: { sendMarkdown: vi.fn(async () => ({})) },
    replyTarget: { scope: kind, targetId: senderId },
  } as unknown as SlashCommandHandlerContext;
}

const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'bl-a',
  title: '换 key',
  status: '待办',
  note: '',
  created_at: '2026-11-16T00:00:00.000Z',
  updated_at: '2026-11-16T00:00:00.000Z',
  ...over,
});

describe('/backlog 鉴权（同 /tickets：只认 owner 私聊）', () => {
  const config = { ownerOpenid: OWNER } as never;

  it('owner 放行', () => {
    expect(backlogCommand({ config }).authorized?.(makeCtx(OWNER))).toBe(true);
  });

  it('陌生人返回空串（中间件判空就不发，彻底安静）', () => {
    expect(backlogCommand({ config }).authorized?.(makeCtx('stranger'))).toBe('');
  });

  it('没配 owner 谁都不放行', () => {
    expect(backlogCommand({}).authorized?.(makeCtx(OWNER))).toBe('');
  });

  it('只在 c2c 声明', () => {
    expect(backlogCommand({}).scope).toBe('c2c');
  });

  it('isOwner 复用同一套判定', () => {
    expect(isOwner(OWNER, OWNER)).toBe(true);
    expect(isOwner('stranger', OWNER)).toBe(false);
  });
});

describe('/backlog handler', () => {
  it('空库回「工单池是空的」', async () => {
    const cmd = backlogCommand({ readBacklog: () => ({ ok: true, rows: [] }) });
    expect(await cmd.handler(makeCtx())).toBe(NO_BACKLOG);
  });

  it('库不在回「工单库还没建」，不冒充空库', async () => {
    const cmd = backlogCommand({ readBacklog: () => ({ ok: false, reason: 'missing' }) });
    expect(await cmd.handler(makeCtx())).toBe(BACKLOG_DB_MISSING);
  });

  it('库在但读不出来回读不出来', async () => {
    const cmd = backlogCommand({ readBacklog: () => ({ ok: false, reason: 'unreadable' }) });
    expect(await cmd.handler(makeCtx())).toBe(BACKLOG_UNREADABLE);
  });

  it('没有 reader 也兜成读不出来', async () => {
    const cmd = backlogCommand({});
    expect(await cmd.handler(makeCtx())).toBe(BACKLOG_UNREADABLE);
  });

  it('读的时候抛错也兜成提示', async () => {
    const cmd = backlogCommand({
      readBacklog: () => {
        throw new Error('disk gone');
      },
    });
    expect(await cmd.handler(makeCtx())).toBe(BACKLOG_UNREADABLE);
  });

  it('只列未完成：已完成条目和分组都不上屏，末尾给一句数字', async () => {
    const cmd = backlogCommand({
      readBacklog: () => ({
        ok: true,
        rows: [
          row(),
          row({ id: 'bl-b', title: '拆仓库', status: '调研中' }),
          row({ id: 'bl-c', title: '写测试', status: '已完成' }),
        ],
      }),
    });
    const out = (await cmd.handler(makeCtx())) as string;
    const lines = out.split('\n');
    expect(lines[0]).toBe('🗂 工单池 2 条');
    expect(lines).toContain('▍待办 1 条');
    expect(lines).toContain('▍调研中 1 条');
    expect(lines.some((line) => line.startsWith('▍已完成'))).toBe(false);
    expect(lines).toContain('[待办] 换 key（bl-a）');
    expect(lines).toContain('[调研中] 拆仓库（bl-b）');
    expect(out).not.toContain('[已完成]');
    expect(out).not.toContain('bl-c');
    expect(lines.at(-1)).toBe('另有 1 条已完成');
    // 不带 markdown 表格、不带备注
    expect(out).not.toContain('|');
    expect(out).not.toContain('note');
  });

  it('全部完成：一条工单都不列，只留总数和「另有 n 条已完成」', async () => {
    const cmd = backlogCommand({
      readBacklog: () => ({
        ok: true,
        rows: [
          row({ id: 'bl-a', status: '已完成' }),
          row({ id: 'bl-b', title: '拆仓库', status: '已完成' }),
          row({ id: 'bl-c', title: '写测试', status: '已完成' }),
        ],
      }),
    });
    const out = (await cmd.handler(makeCtx())) as string;
    expect(out.split('\n')).toEqual(['🗂 工单池 0 条', '另有 3 条已完成']);
    expect(out).not.toContain('[已完成]');
    expect(out).not.toContain('（bl-');
  });

  it('混合状态：未完成全在、组内顺序不变，已完成整组不出现', async () => {
    const cmd = backlogCommand({
      readBacklog: () => ({
        ok: true,
        rows: [
          row({ id: 'bl-a', status: '待办' }),
          row({ id: 'bl-b', title: '拆仓库', status: '已完成' }),
          row({ id: 'bl-c', title: '定方案', status: '已定方案' }),
          row({ id: 'bl-d', title: '再调研', status: '调研中' }),
          row({ id: 'bl-e', title: '收尾', status: '已完成' }),
        ],
      }),
    });
    const out = (await cmd.handler(makeCtx())) as string;
    const lines = out.split('\n');
    expect(lines[0]).toBe('🗂 工单池 3 条');
    // 分组顺序仍是 待办 / 调研中 / 已定方案，组内保持原顺序
    expect(lines.filter((line) => line.startsWith('['))).toEqual([
      '[待办] 换 key（bl-a）',
      '[调研中] 再调研（bl-d）',
      '[已定方案] 定方案（bl-c）',
    ]);
    expect(lines.some((line) => line.startsWith('▍已完成'))).toBe(false);
    expect(out).not.toContain('[已完成]');
    expect(lines.at(-1)).toBe('另有 2 条已完成');
  });

  it('群聊一个字都不吐', async () => {
    const cmd = backlogCommand({ readBacklog: () => ({ ok: true, rows: [row()] }) });
    expect(await cmd.handler(makeCtx(OWNER, 'group', 'g1'))).toBe(BACKLOG_C2C_ONLY);
  });

  it('超长列表按 textChunkLimit 切块发', async () => {
    const many = Array.from({ length: 30 }, (_, i) => row({ id: `bl-${i}`, title: '字'.repeat(100) }));
    const ctx = makeCtx();
    const cmd = backlogCommand({
      readBacklog: () => ({ ok: true, rows: many }),
      config: { textChunkLimit: 300 } as never,
    });
    expect(await cmd.handler(ctx)).toEqual({ kind: 'noop' });
    const send = (ctx as unknown as { bot: { sendMarkdown: ReturnType<typeof vi.fn> } }).bot.sendMarkdown;
    expect(send.mock.calls.length).toBeGreaterThan(1);
  });
});

describe('renderBacklog 截断', () => {
  const many = Array.from({ length: 50 }, (_, i) => ({
    id: `bl-${i}`,
    title: `工单 ${i}`,
    status: '待办',
    createdAt: '2026-11-16T00:00:00.000Z',
  }));

  it('超预算就停，末尾标「还有 n 条（共 m 条）」', () => {
    const out = renderBacklog(many, 200);
    const lines = out.split('\n');
    expect(lines[0]).toBe('🗂 工单池 50 条');
    expect(out).toMatch(/…还有 \d+ 条（共 50 条）$/);
    expect(out.length).toBeLessThanOrEqual(260);
    expect(lines.length).toBeLessThan(15);
  });

  it('预算够时全列，不出现省略尾巴', () => {
    const out = renderBacklog(many);
    expect(out).toContain('（bl-49）');
    expect(out).not.toContain('…还有');
  });

  it('foldBacklog 缺 id 的行直接丢掉，标题空用 id 顶', () => {
    const items = foldBacklog([{ title: '没 id' }, { id: 'bl-x', title: '' }]);
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toBe('bl-x');
  });

  it('onlyOpen: false 才把已完成也列出来（排查用，QQ 推送不走这条）', () => {
    const items = [
      { id: 'bl-a', title: '换 key', status: '待办', createdAt: '2026-11-16T00:00:00.000Z' },
      { id: 'bl-b', title: '写测试', status: '已完成', createdAt: '2026-11-16T00:01:00.000Z' },
    ];
    const out = renderBacklog(items, undefined, { onlyOpen: false });
    expect(out.split('\n')[0]).toBe('🗂 工单池 2 条');
    expect(out).toContain('[已完成] 写测试（bl-b）');
    expect(out).not.toContain('另有');
  });
});

describe('注册进指令表', () => {
  it('buildCommandList 带上 /backlog，归 qqbot 类', () => {
    const list = buildCommandList({} as never);
    const cmd = list.find((c) => c.name === 'backlog');
    expect(cmd?.category).toBe('qqbot');
    expect(cmd?.description).toBe('查看未完成工单');
    expect(cmd?.scope).toBe('c2c');
  });
});
