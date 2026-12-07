/**
 * SessionManager 会话口径的模型路由回归用例
 *
 * 覆盖 create / resume / fork(活跃 /model 切换) / compact 四条真正建会话的异步路径：
 * 它们必须收到「按宿主 resolveModelInfo 核实过」的 route（与 ModelResolver 同一判定），
 * 而同步展示路径（getEffectiveModel / getStatus）仍返回同步值。
 *
 * host adapter 用假实现替身：本机安装的 dsh-session 没有 './fork' 子路径导出，
 * 真 adapter 的 buildForkSeed 恒为 undefined，fork 路径的 agentOptions 断言不到。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { ConfigSchema, type ImQQBotConfig } from '../config.ts';
import type { Logger, ReplyTarget } from '../types.ts';
import type { DshAgent, DshAgentHandle, DshAgentRegistry } from './types.ts';

const env = vi.hoisted(() => ({ home: '' }));

vi.mock('../shared/dirs.ts', () => ({
  get PLUGIN_HOME() { return env.home; },
  resolveAgentCwd: (cwd: string | undefined) => cwd || `${env.home}/workspace`,
}));

/** host adapter 替身共享状态：每个用例在 beforeEach 里重置 */
const host = vi.hoisted(() => ({
  events: [] as readonly unknown[],
  services: {} as Record<string, unknown>,
  header: undefined as { agentPreset?: string } | undefined,
  exists: undefined as boolean | undefined,
}));

vi.mock('../host/adapter.ts', () => ({
  createHostAdapter: () => ({
    capabilities: [],
    sessionEvents: () => host.events,
    serviceFor: async (_agent: unknown, name: string) => host.services[name],
    globalService: (name: string) => host.services[name],
    buildForkSeed: async (events: readonly unknown[], boundary: number) => events.slice(0, boundary + 1),
    sessionHeader: async () => host.header,
    sessionExists: async () => host.exists,
    attachSessionToWorkspace: async () => undefined,
  }),
}));

const { SessionManager } = await import('./session-manager.ts');
const { PrefsStore } = await import('../model/prefs-store.ts');
const { legacyDerivedSessionId } = await import('./session-id.ts');

const APP_ID = 'app1';
const PEER = 'user1';
const KEY = `qqbot:${APP_ID}:c2c:${PEER}`;
const LEGACY_ID = legacyDerivedSessionId(KEY);
const REPLY: ReplyTarget = { scope: 'c2c', targetId: PEER, msgId: 'm1' };

const notFound = (id: string): Error =>
  Object.assign(new Error(`session "${id}" not found`), { name: 'SessionPersistenceNotFoundError' });

function fakeAgent(id: string): DshAgent {
  return {
    id,
    ctx: {} as Context,
    status: 'idle',
    session: { id, snapshotEvents: () => host.events },
    cancel: vi.fn(),
    followup: vi.fn(),
    whenIdle: vi.fn(async () => {}),
    runMaintenance: vi.fn(async (task: (signal: AbortSignal) => Promise<unknown>) => task(new AbortController().signal)),
  } as unknown as DshAgent;
}

function fakeHandle(id: string): DshAgentHandle {
  return { agent: fakeAgent(id), dispose: vi.fn(async () => {}) };
}

function createRegistry(resumeImpl: (options: { resumeSessionId: string }) => Promise<DshAgentHandle>) {
  const registry = {
    get: vi.fn(() => undefined),
    resume: vi.fn(resumeImpl),
    create: vi.fn(async (options: { sessionId: string }) => fakeHandle(options.sessionId)),
  };
  return { registry };
}

function createLogger(): Logger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
}

/** 宿主默认：magpie/group/ds + high（与线上 agent-default-model 一致） */
const HOST_HIGH = { provider: 'magpie', model: 'group/ds', reasoningEffort: 'high' };

/** llm 替身：按 provider/model 返回推理元数据；null = 没有 reasoning 元数据 */
function llmWith(table: Record<string, string[] | null>) {
  return {
    listProviders: () => [],
    listModels: async () => [],
    resolveModelInfo: vi.fn(async (provider: string, model: string) => {
      const key = `${provider}/${model}`;
      if (!(key in table)) throw new Error(`unknown route: ${key}`);
      const efforts = table[key];
      const base = { provider, id: model, name: model };
      if (efforts === null || efforts === undefined) return base;
      return { ...base, reasoning: { efforts: efforts.map((id) => ({ id, name: id })) } };
    }),
  };
}

function createManager(
  registry: Pick<DshAgentRegistry, 'get' | 'resume' | 'create'>,
  llm: ReturnType<typeof llmWith>,
) {
  const ctx = {
    get: (name: string) => {
      if (name === 'agentDefaultModel') return { currentSelection: () => HOST_HIGH };
      if (name === 'llm') return llm;
      return undefined;
    },
    on: vi.fn(),
  } as unknown as Context;
  const config = ConfigSchema({
    appId: APP_ID,
    appSecret: 'secret',
    provider: 'p-cfg',
    model: 'm-cfg',
    cwd: join(env.home, 'workspace'),
    sessionIdleTimeout: 0,
  } as ImQQBotConfig);
  const manager = new SessionManager(ctx, registry as DshAgentRegistry, config, createLogger());
  managers.push(manager);
  return manager;
}

const managers: Array<InstanceType<typeof SessionManager>> = [];

const createdOptions = (registry: { create: { mock: { calls: Array<[Record<string, unknown>]> } } }) =>
  registry.create.mock.calls.map(([options]) => options);

beforeEach(() => {
  env.home = mkdtempSync(join(tmpdir(), 'im-qqbot-session-route-'));
  mkdirSync(join(env.home, 'workspace'), { recursive: true });
  host.events = [];
  host.services = {};
  host.header = undefined;
  host.exists = undefined;
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.disposeAll()));
  rmSync(env.home, { recursive: true, force: true });
});

describe('create 路径收到按能力核实过的 route', () => {
  it('默认 high + 模型声明 high → create 的 agentOptions 带 high', async () => {
    const llm = llmWith({ 'p-cfg/m-cfg': ['low', 'high', 'max'] });
    const { registry } = createRegistry(async ({ resumeSessionId }) => {
      throw notFound(resumeSessionId);
    });

    await createManager(registry, llm).getOrCreate('c2c', PEER, PEER, REPLY);

    expect(createdOptions(registry)[0]?.agentOptions).toEqual({
      provider: 'p-cfg',
      model: 'm-cfg',
      reasoningEffort: 'high',
    });
  });

  it('默认 high + 模型无 reasoning 元数据 → create 的 agentOptions 不带 reasoningEffort', async () => {
    const llm = llmWith({ 'p-cfg/m-cfg': null });
    const { registry } = createRegistry(async ({ resumeSessionId }) => {
      throw notFound(resumeSessionId);
    });

    await createManager(registry, llm).getOrCreate('c2c', PEER, PEER, REPLY);

    const agentOptions = createdOptions(registry)[0]?.agentOptions as Record<string, unknown>;
    expect(agentOptions).toEqual({ provider: 'p-cfg', model: 'm-cfg' });
    expect('reasoningEffort' in agentOptions).toBe(false);
  });
});

describe('resume 路径与 create 同一判定', () => {
  it('存量会话 resume 时按模型能力补 high', async () => {
    new PrefsStore().setSessionId(KEY, 'session-current');
    host.exists = true;
    const llm = llmWith({ 'p-cfg/m-cfg': ['high'] });
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));

    await createManager(registry, llm).getOrCreate('c2c', PEER, PEER, REPLY);

    expect(registry.resume).toHaveBeenCalledWith(expect.objectContaining({
      resumeSessionId: 'session-current',
      agentOptions: { provider: 'p-cfg', model: 'm-cfg', reasoningEffort: 'high' },
    }));
  });

  it('模型不支持 high 时 resume 收到裸 provider/model', async () => {
    new PrefsStore().setSessionId(KEY, 'session-current');
    host.exists = true;
    const llm = llmWith({ 'p-cfg/m-cfg': ['low'] });
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));

    await createManager(registry, llm).getOrCreate('c2c', PEER, PEER, REPLY);

    expect(registry.resume).toHaveBeenCalledWith(expect.objectContaining({
      agentOptions: { provider: 'p-cfg', model: 'm-cfg' },
    }));
  });
});

describe('活跃 /model 切换（fork）与重开同口径', () => {
  it('/model 切到声明 high 的模型：fork 出的会话立即带 high', async () => {
    const llm = llmWith({ 'magpie-grp/group/ds': ['low', 'high', 'max'] });
    const { registry } = createRegistry(async ({ resumeSessionId }) => {
      throw notFound(resumeSessionId);
    });
    const manager = createManager(registry, llm);

    await manager.getOrCreate('c2c', PEER, PEER, REPLY);
    host.events = [{ type: 'turn/end', seq: 0 }];
    await manager.setModelOverride('c2c', PEER, { provider: 'magpie-grp', model: 'group/ds' });

    const forked = createdOptions(registry)[1]?.agentOptions;
    expect(forked).toEqual({ provider: 'magpie-grp', model: 'group/ds', reasoningEffort: 'high' });
  });

  it('/model 切到无 reasoning 元数据的模型：fork 出的会话不带 reasoningEffort', async () => {
    const llm = llmWith({ 'magpie-anthropic/sub2api/claude-fable-5-2': null });
    const { registry } = createRegistry(async ({ resumeSessionId }) => {
      throw notFound(resumeSessionId);
    });
    const manager = createManager(registry, llm);

    await manager.getOrCreate('c2c', PEER, PEER, REPLY);
    host.events = [{ type: 'turn/end', seq: 0 }];
    await manager.setModelOverride('c2c', PEER, { provider: 'magpie-anthropic', model: 'sub2api/claude-fable-5-2' });

    const forked = createdOptions(registry)[1]?.agentOptions as Record<string, unknown>;
    expect(forked).toEqual({ provider: 'magpie-anthropic', model: 'sub2api/claude-fable-5-2' });
    expect('reasoningEffort' in forked).toBe(false);
  });
});

describe('compact 路径与 create 同一判定', () => {
  it('压缩时 agentCtx.options 带按能力核实过的 high', async () => {
    const llm = llmWith({ 'p-cfg/m-cfg': ['high'] });
    const { registry } = createRegistry(async ({ resumeSessionId }) => {
      throw notFound(resumeSessionId);
    });
    const manager = createManager(registry, llm);
    let seen: Record<string, unknown> | undefined;
    host.services = {
      compaction: {
        compactNow: async (agentCtx: { options: Record<string, unknown> }) => {
          seen = agentCtx.options;
          return { shadowedSeqs: [], shadowedTokenCount: 0 };
        },
      },
    };

    await manager.getOrCreate('c2c', PEER, PEER, REPLY);
    await manager.compact('c2c', PEER);

    expect(seen).toEqual({ provider: 'p-cfg', model: 'm-cfg', reasoningEffort: 'high' });
  });

  it('模型不支持 high 时压缩的 agentCtx.options 不带 reasoningEffort', async () => {
    const llm = llmWith({ 'p-cfg/m-cfg': null });
    const { registry } = createRegistry(async ({ resumeSessionId }) => {
      throw notFound(resumeSessionId);
    });
    const manager = createManager(registry, llm);
    let seen: Record<string, unknown> | undefined;
    host.services = {
      compaction: {
        compactNow: async (agentCtx: { options: Record<string, unknown> }) => {
          seen = agentCtx.options;
          return { shadowedSeqs: [], shadowedTokenCount: 0 };
        },
      },
    };

    await manager.getOrCreate('c2c', PEER, PEER, REPLY);
    await manager.compact('c2c', PEER);

    expect(seen).toEqual({ provider: 'p-cfg', model: 'm-cfg' });
    expect(seen && 'reasoningEffort' in seen).toBe(false);
  });
});

describe('同步展示路径', () => {
  it('getEffectiveModel / getStatus 仍是同步值，不受异步判定影响', () => {
    const llm = llmWith({ 'p-cfg/m-cfg': ['high'] });
    const { registry } = createRegistry(async ({ resumeSessionId }) => {
      throw notFound(resumeSessionId);
    });
    const manager = createManager(registry, llm);

    const shown = manager.getEffectiveModel('c2c', PEER);
    expect(shown).not.toBeInstanceOf(Promise);
    expect(shown).toEqual({ provider: 'p-cfg', model: 'm-cfg', reasoningEffort: 'high' });

    const status = manager.getStatus('c2c', PEER);
    expect(status).not.toBeInstanceOf(Promise);
    expect(status.provider).toBe('p-cfg');
    expect(status.model).toBe('m-cfg');
  });
});
