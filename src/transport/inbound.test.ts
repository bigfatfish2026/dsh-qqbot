/**
 * inbound 发言人标签测试：群聊按 openid 标「owner / guest」。
 *
 * 测试用合成 openid，不抄任何真实 openid。
 */
import { describe, it, expect, vi } from 'vitest';
import { senderTag, assembleAgentBody } from './inbound.ts';
import type { Logger } from '../types.ts';

/** 合成的 owner openid（大写，32 位，故意不是 hex 以免被当成真实值） */
const OWNER_ID = 'OWNEROPENID00000000000000000001';
/** 合成的陌生人 openid */
const OTHER_ID = 'OTHEROPENID00000000000000000002';
/** 合成的群 openid */
const GROUP_ID = 'GROUPOPENID00000000000000000003';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/** 最小可用的 ProcessedMessage 形状（字段与 inbound.ts 内部一致） */
function createMessage(overrides: Record<string, unknown> = {}) {
  return {
    rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    kind: 'group' as 'c2c' | 'group',
    senderId: OTHER_ID,
    senderName: '某人',
    content: '在吗',
    messageId: 'msg-1',
    timestamp: '2026-11-25T12:00:00+08:00',
    groupOpenid: GROUP_ID,
    ...overrides,
  };
}

function createState(overrides: Record<string, unknown> = {}) {
  return {
    mention: { wasMentioned: true },
    ...overrides,
  };
}

describe('senderTag', () => {
  it('owner openid → owner标记', () => {
    expect(senderTag(OWNER_ID, '深雪', OWNER_ID)).toBe(`[深雪 (${OWNER_ID}) owner]`);
  });

  it('大小写不敏感：小写 senderId 仍算owner', () => {
    expect(senderTag(OWNER_ID.toLowerCase(), '深雪', OWNER_ID)).toBe(
      `[深雪 (${OWNER_ID.toLowerCase()}) owner]`,
    );
  });

  it('非 owner openid → guest标记（昵称叫深雪也不作数）', () => {
    expect(senderTag(OTHER_ID, '深雪', OWNER_ID)).toBe(`[深雪 (${OTHER_ID}) guest]`);
  });

  it('ownerOpenid 为空串 → 一律guest（fail-closed）', () => {
    expect(senderTag(OWNER_ID, '深雪', '')).toBe(`[深雪 (${OWNER_ID}) guest]`);
  });

  it('ownerOpenid 为 undefined → 一律guest（fail-closed）', () => {
    expect(senderTag(OWNER_ID, '深雪', undefined)).toBe(`[深雪 (${OWNER_ID}) guest]`);
  });

  it('无昵称时用 openid 前 8 位兜底', () => {
    expect(senderTag(OWNER_ID, undefined, OWNER_ID)).toBe(
      `[${OWNER_ID.slice(0, 8)} (${OWNER_ID}) owner]`,
    );
  });
});

describe('assembleAgentBody 发言人标记', () => {
  it('群聊当前消息：owner 带「owner」、陌生人带「guest」', () => {
    const ownerBody = assembleAgentBody(
      createMessage({ senderId: OWNER_ID, senderName: '深雪' }),
      createState(),
      'group',
      OWNER_ID,
      createLogger(),
    );
    expect(ownerBody).toContain(`[深雪 (${OWNER_ID}) owner] 在吗`);

    const otherBody = assembleAgentBody(
      createMessage({ senderId: OTHER_ID, senderName: 'Anri' }),
      createState(),
      'group',
      OWNER_ID,
      createLogger(),
    );
    expect(otherBody).toContain(`[Anri (${OTHER_ID}) guest] 在吗`);
  });

  it('群聊历史行同样带标记（owner与guest各一条）', () => {
    const body = assembleAgentBody(
      createMessage({ senderId: OWNER_ID, senderName: '深雪', content: '现在' }),
      createState({
        history: [
          { senderId: OTHER_ID, senderName: 'Anri', content: '午饭吃啥', timestamp: 1, messageId: 'm2' },
          { senderId: OWNER_ID, senderName: '深雪', content: '吃鱼', timestamp: 2, messageId: 'm3' },
        ],
      }),
      'group',
      OWNER_ID,
      createLogger(),
    );
    expect(body).toContain(`[Anri (${OTHER_ID}) guest] 午饭吃啥`);
    expect(body).toContain(`[深雪 (${OWNER_ID}) owner] 吃鱼`);
  });

  it('私聊不加标记（对面就是owner）', () => {
    const body = assembleAgentBody(
      createMessage({ kind: 'c2c', senderId: OWNER_ID, senderName: '深雪', groupOpenid: undefined }),
      createState(),
      'c2c',
      OWNER_ID,
      createLogger(),
    );
    expect(body).toBe('在吗');
    expect(body).not.toContain('owner');
    expect(body).not.toContain('guest');
  });

  it('ownerOpenid 为空时群聊历史行也一律guest', () => {
    const body = assembleAgentBody(
      createMessage({ senderId: OWNER_ID, senderName: '深雪', content: '现在' }),
      createState({
        history: [
          { senderId: OWNER_ID, senderName: '深雪', content: '吃鱼', timestamp: 1, messageId: 'm3' },
        ],
      }),
      'group',
      '',
      createLogger(),
    );
    expect(body).toContain(`[深雪 (${OWNER_ID}) guest] 吃鱼`);
    // 用 ") owner]" 而不是 "owner]"：后者会命中「guest]」
    expect(body).not.toContain(`(${OWNER_ID}) owner]`);
  });
});
