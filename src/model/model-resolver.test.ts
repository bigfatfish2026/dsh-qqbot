import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.ts';

/**
 * ModelResolver 把宿主的 reasoningEffort 一路带到返回的 route。
 *
 * PrefsStore 不走真磁盘：偏好跟本用例无关，用假实现换掉，避免写 ~/.dsh-qqbot。
 * SettingsReader 也不读真 ~/.dsh/settings.yaml：settings.yaml 的优先级高于宿主，
 * 本机若真有 agent-default-model 会把宿主值盖掉，测试就不稳了。
 */
vi.mock('./prefs-store.ts', () => {
  class PrefsStore {
    overrides = new Map<string, unknown>();
    sessionIds = new Map<string, string>();
    presets = new Map<string, string>();
    getOverride(k: string) {
      return this.overrides.get(k);
    }
    setOverride(k: string, route: unknown) {
      this.overrides.set(k, route);
    }
    clearOverride(k: string) {
      return this.overrides.delete(k);
    }
    hasOverride(k: string) {
      return this.overrides.has(k);
    }
    getSessionId(k: string) {
      return this.sessionIds.get(k);
    }
    setSessionId(k: string, v: string) {
      this.sessionIds.set(k, v);
    }
    clearSessionId(k: string) {
      return this.sessionIds.delete(k);
    }
    getPreset(k: string) {
      return this.presets.get(k);
    }
    setPreset(k: string, v: string) {
      this.presets.set(k, v);
    }
    clearPreset(k: string) {
      return this.presets.delete(k);
    }
  }
  return { PrefsStore };
});

vi.mock('./settings-reader.ts', () => {
  class SettingsReader {
    readDefaultRoute() {
      return undefined;
    }
    readModels() {
      return [];
    }
    readProviders() {
      return [];
    }
  }
  return { SettingsReader };
});

const { ModelResolver, toRoute } = await import('./model-resolver.ts');

type Selection = { provider?: string; model?: string; reasoningEffort?: string };

/** 只提供 ctx.get 的假上下文（ModelResolver.getService 只用到这个方法） */
const ctxWith = (services: Record<string, unknown>): Context =>
  ({ get: (name: string) => services[name] }) as unknown as Context;

const hostWith = (selection: Selection | undefined) => ({ currentSelection: () => selection });

/** 宿主 llm 替身：按 provider/model 返回推理元数据；null = 该模型没有 reasoning 元数据 */
type InfoTable = Record<string, string[] | null>;

const llmWith = (table: InfoTable) => ({
  listProviders: () => [],
  listModels: async () => [],
  resolveModelInfo: vi.fn(async (provider: string, model: string) => {
    const key = `${provider}/${model}`;
    if (!(key in table)) throw new Error(`unknown route: ${key}`);
    const efforts = table[key];
    const base = { provider, id: model, name: model };
    if (efforts === null) return base;
    if (efforts === undefined) throw new Error(`unknown route: ${key}`);
    return { ...base, reasoning: { efforts: efforts.map((id) => ({ id, name: id })) } };
  }),
});

const build = (
  selection: Selection | undefined,
  config: { provider?: string; model?: string } = {},
  llm?: ReturnType<typeof llmWith>,
) =>
  new ModelResolver(
    ctxWith({ agentDefaultModel: hostWith(selection), ...(llm ? { llm } : {}) }),
    { ...config, debug: false } as unknown as ImQQBotConfig,
  );

/** 宿主默认：magpie/group/ds + high（与线上 agent-default-model 一致） */
const HOST_HIGH: Selection = { provider: 'magpie', model: 'group/ds', reasoningEffort: 'high' };

const dir = mkdtempSync(join(tmpdir(), 'dsh-model-resolver-'));

describe('ModelResolver reasoningEffort 透传', () => {
  it('toRoute：selection 带 reasoningEffort 才带上该键', () => {
    expect(toRoute({ provider: 'p-syn', model: 'm-syn', reasoningEffort: 'effort-syn' })).toEqual({
      provider: 'p-syn',
      model: 'm-syn',
      reasoningEffort: 'effort-syn',
    });
    expect(toRoute({ provider: 'p-syn', model: 'm-syn' })).toEqual({ provider: 'p-syn', model: 'm-syn' });
    expect(toRoute({ provider: 'p-syn' })).toBeUndefined();
    expect(toRoute(undefined)).toBeUndefined();
  });

  it('宿主 selection 的 reasoningEffort 透传到 resolveDefault / getEffectiveRoute / getResumeRoute', () => {
    const resolver = build({ provider: 'p-syn', model: 'm-syn', reasoningEffort: 'effort-syn' });

    const expected = { provider: 'p-syn', model: 'm-syn', reasoningEffort: 'effort-syn' };
    expect(resolver.resolveDefault()).toEqual(expected);
    expect(resolver.getEffectiveRoute('scope:peer')).toEqual(expected);
    expect(resolver.getResumeRoute('scope:peer')).toEqual(expected);
  });

  it('宿主 selection 没有 reasoningEffort 时返回的 route 不含该键', () => {
    const resolver = build({ provider: 'p-syn', model: 'm-syn' });

    expect(resolver.resolveDefault()).toEqual({ provider: 'p-syn', model: 'm-syn' });
    expect('reasoningEffort' in resolver.resolveDefault()).toBe(false);
    expect(resolver.getResumeRoute('scope:peer')).toEqual({ provider: 'p-syn', model: 'm-syn' });
  });

  it('config 只写 provider/model 时，reasoningEffort 仍取宿主默认', () => {
    const resolver = build(
      { provider: 'p-host', model: 'm-host', reasoningEffort: 'effort-syn' },
      { provider: 'p-cfg', model: 'm-cfg' },
    );

    const expected = { provider: 'p-cfg', model: 'm-cfg', reasoningEffort: 'effort-syn' };
    expect(resolver.resolveDefault()).toEqual(expected);
    expect(resolver.getResumeRoute('scope:peer')).toEqual(expected);
  });

  it('宿主没有任何默认选择时兜底 route 不带 reasoningEffort', () => {
    expect(build(undefined).resolveDefault()).toEqual({ provider: 'magpie', model: 'group/ds' });
  });

  it('per-peer override 缺 reasoningEffort 时用默认链补，自带的不被覆盖', () => {
    const resolver = build({ provider: 'p-syn', model: 'm-syn', reasoningEffort: 'effort-syn' });
    resolver.setOverride('scope:peer', { provider: 'p-ovr', model: 'm-ovr', reasoningEffort: 'effort-ovr' });
    resolver.setOverride('scope:plain', { provider: 'p-ovr', model: 'm-ovr' });

    // 偏好自己带了档位：原样返回，默认链不插手
    expect(resolver.getEffectiveRoute('scope:peer')).toEqual({
      provider: 'p-ovr',
      model: 'm-ovr',
      reasoningEffort: 'effort-ovr',
    });
    // 偏好只存 provider/model：档位从默认链补回来，provider/model 仍是偏好的
    expect(resolver.getEffectiveRoute('scope:plain')).toEqual({
      provider: 'p-ovr',
      model: 'm-ovr',
      reasoningEffort: 'effort-syn',
    });
    expect(resolver.getResumeRoute('scope:plain')).toEqual({
      provider: 'p-ovr',
      model: 'm-ovr',
      reasoningEffort: 'effort-syn',
    });
  });

  it('默认链也没有 reasoningEffort 时，override 保持不带该键', () => {
    const resolver = build(undefined);
    resolver.setOverride('scope:plain', { provider: 'p-ovr', model: 'm-ovr' });

    expect(resolver.getEffectiveRoute('scope:plain')).toEqual({ provider: 'p-ovr', model: 'm-ovr' });
    expect(resolver.getResumeRoute('scope:plain')).toEqual({ provider: 'p-ovr', model: 'm-ovr' });
  });
});

describe('会话口径：补默认档位前核实模型能力', () => {
  const FABLE = { provider: 'magpie-anthropic', model: 'sub2api/claude-fable-5-2' };
  const DS = { provider: 'magpie-grp', model: 'group/ds' };

  it('默认 high + 无 reasoning 元数据的模型 → 不带 reasoningEffort', async () => {
    const llm = llmWith({ 'magpie-anthropic/sub2api/claude-fable-5-2': null });
    const resolver = build(HOST_HIGH, {}, llm);
    resolver.setOverride('scope:fable', FABLE);

    const effective = await resolver.getEffectiveRouteAsync('scope:fable');
    expect(effective).toEqual(FABLE);
    expect(effective && 'reasoningEffort' in effective).toBe(false);
    const resume = await resolver.getResumeRouteAsync('scope:fable');
    expect(resume).toEqual(FABLE);
    expect(resume && 'reasoningEffort' in resume).toBe(false);
  });

  it('默认 high + 声明 low/high/max 的模型 → 带 high，且查的是目标 route', async () => {
    const llm = llmWith({ 'magpie-grp/group/ds': ['low', 'high', 'max'] });
    const resolver = build(HOST_HIGH, {}, llm);
    resolver.setOverride('scope:ds', DS);

    expect(await resolver.getEffectiveRouteAsync('scope:ds')).toEqual({ ...DS, reasoningEffort: 'high' });
    expect(llm.resolveModelInfo).toHaveBeenCalledWith('magpie-grp', 'group/ds');
  });

  it('同 model id 不同 provider 各自查，互不影响', async () => {
    const llm = llmWith({
      'magpie/group/ds': ['low', 'high', 'max'],
      'other/group/ds': ['low'],
    });
    const resolver = build(HOST_HIGH, {}, llm);
    resolver.setOverride('scope:a', { provider: 'magpie', model: 'group/ds' });
    resolver.setOverride('scope:b', { provider: 'other', model: 'group/ds' });

    expect(await resolver.getEffectiveRouteAsync('scope:a')).toEqual({
      provider: 'magpie',
      model: 'group/ds',
      reasoningEffort: 'high',
    });
    expect(await resolver.getEffectiveRouteAsync('scope:b')).toEqual({ provider: 'other', model: 'group/ds' });
  });

  it('模型只声明 low → 不拼默认的 high', async () => {
    const llm = llmWith({ 'magpie-anthropic/sub2api/claude-fable-5-2': ['low'] });
    const resolver = build(HOST_HIGH, {}, llm);
    resolver.setOverride('scope:fable', FABLE);

    expect(await resolver.getEffectiveRouteAsync('scope:fable')).toEqual(FABLE);
  });

  it('偏好显式带 effort → 原样返回，不查能力也不覆盖', async () => {
    const llm = llmWith({ 'magpie-grp/group/ds': ['low', 'high', 'max'] });
    const resolver = build(HOST_HIGH, {}, llm);
    resolver.setOverride('scope:low', { ...DS, reasoningEffort: 'low' });

    expect(await resolver.getEffectiveRouteAsync('scope:low')).toEqual({ ...DS, reasoningEffort: 'low' });
    expect(llm.resolveModelInfo).not.toHaveBeenCalled();
  });

  it('llm 服务缺失 → 保留 provider/model、不带 effort，不回落到默认模型', async () => {
    const resolver = build(HOST_HIGH);
    resolver.setOverride('scope:fable', FABLE);

    expect(await resolver.getEffectiveRouteAsync('scope:fable')).toEqual(FABLE);
    expect(await resolver.getResumeRouteAsync('scope:fable')).toEqual(FABLE);
  });

  it('resolveModelInfo 方法缺失 → 目标不变且不抛', async () => {
    const resolver = build(HOST_HIGH, {}, { listProviders: () => [], listModels: async () => [] } as never);
    resolver.setOverride('scope:fable', FABLE);

    await expect(resolver.getEffectiveRouteAsync('scope:fable')).resolves.toEqual(FABLE);
  });

  it('resolveModelInfo 拒绝 → 目标不变且不抛', async () => {
    const llm = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: vi.fn(async () => {
        throw new Error('adapter boom');
      }),
    };
    const resolver = build(HOST_HIGH, {}, llm as never);
    resolver.setOverride('scope:fable', FABLE);

    await expect(resolver.getEffectiveRouteAsync('scope:fable')).resolves.toEqual(FABLE);
  });

  it('默认链没有档位 → 偏好保持不带该键', async () => {
    const llm = llmWith({ 'magpie-grp/group/ds': ['low', 'high', 'max'] });
    const resolver = build(undefined, {}, llm);
    resolver.setOverride('scope:ds', DS);

    expect(await resolver.getEffectiveRouteAsync('scope:ds')).toEqual(DS);
  });

  it('config 路由走同一判定：支持才补，且 provider/model 不被默认链顶掉', async () => {
    const withEffort = build(HOST_HIGH, { provider: 'p-cfg', model: 'm-cfg' }, llmWith({ 'p-cfg/m-cfg': ['high'] }));
    const bare = build(HOST_HIGH, { provider: 'p-cfg', model: 'm-cfg' }, llmWith({ 'p-cfg/m-cfg': null }));

    expect(await withEffort.getEffectiveRouteAsync('scope:x')).toEqual({
      provider: 'p-cfg',
      model: 'm-cfg',
      reasoningEffort: 'high',
    });
    expect(await withEffort.getResumeRouteAsync('scope:x')).toEqual({
      provider: 'p-cfg',
      model: 'm-cfg',
      reasoningEffort: 'high',
    });
    expect(await bare.getEffectiveRouteAsync('scope:x')).toEqual({ provider: 'p-cfg', model: 'm-cfg' });
    expect(await bare.getResumeRouteAsync('scope:x')).toEqual({ provider: 'p-cfg', model: 'm-cfg' });
  });

  it('config 没有默认档位时仍返回 config 的 provider/model（不再丢给默认模型）', async () => {
    const resolver = build(undefined, { provider: 'p-cfg', model: 'm-cfg' });

    expect(resolver.resolveDefault()).toEqual({ provider: 'p-cfg', model: 'm-cfg' });
    expect(await resolver.getEffectiveRouteAsync('scope:x')).toEqual({ provider: 'p-cfg', model: 'm-cfg' });
  });

  it('同步展示路径仍是同步值（不查能力、不变 Promise）', () => {
    const llm = llmWith({ 'magpie-grp/group/ds': ['low', 'high', 'max'] });
    const resolver = build(HOST_HIGH, {}, llm);
    resolver.setOverride('scope:ds', DS);

    const shown = resolver.getEffectiveRoute('scope:ds');
    expect(shown).not.toBeInstanceOf(Promise);
    expect(shown).toEqual({ ...DS, reasoningEffort: 'high' });
    expect(resolver.getResumeRoute('scope:ds')).toEqual({ ...DS, reasoningEffort: 'high' });
    expect(llm.resolveModelInfo).not.toHaveBeenCalled();
  });
});

describe('模型解析的既有行为', () => {
  it('宿主 selection 缺 provider 时不算命中，回落到内置兜底', () => {
    expect(build({ model: 'm-syn', reasoningEffort: 'effort-syn' }).resolveDefault()).toEqual({
      provider: 'magpie',
      model: 'group/ds',
    });
  });

  it('宿主服务不可用时静默回落到内置兜底', () => {
    const resolver = new ModelResolver(
      ctxWith({}),
      { debug: false } as unknown as ImQQBotConfig,
    );
    expect(resolver.resolveDefault()).toEqual({ provider: 'magpie', model: 'group/ds' });
  });

  it('sessionId / preset 读写与清理', () => {
    const resolver = build(undefined);
    resolver.setSessionId('k', 'sid-1');
    expect(resolver.getSessionId('k')).toBe('sid-1');
    resolver.clearSessionId('k');
    expect(resolver.getSessionId('k')).toBeUndefined();

    resolver.setPreset('k', 'preset-1');
    expect(resolver.getPreset('k')).toBe('preset-1');
    expect(resolver.clearPreset('k')).toBe(true);
  });

  it('hasOverride 反映 setOverride / clearOverride', () => {
    const resolver = build(undefined);
    expect(resolver.hasOverride('k')).toBe(false);
    resolver.setOverride('k', { provider: 'p', model: 'm' });
    expect(resolver.hasOverride('k')).toBe(true);
    resolver.clearOverride('k');
    expect(resolver.hasOverride('k')).toBe(false);
  });
});

// 模块顶层建的临时目录在文件结束时清掉（同进程其它用例不受影响）
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
