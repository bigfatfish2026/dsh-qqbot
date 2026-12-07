/**
 * ModelResolver — 统一的模型发现与路由解析
 *
 * 职责：
 *   1. 解析当前生效的默认模型路由
 *   2. 列出可用 providers 和模型
 *   3. 管理 per-peer 的模型偏好（委托 PrefsStore）
 *
 * 优先级（从高到低）：
 *   per-peer 偏好（~/.dsh-qqbot/model-prefs.json）
 *   > config 显式指定（cordis.yml 的 provider/model）
 *   > settings.yaml 的 agent-default-model（只读，作为默认兜底）
 *   > 宿主 agentDefaultModel 服务
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import type { ModelRoute, ModelEntry } from './types.ts';
import { PrefsStore } from './prefs-store.ts';
import { SettingsReader } from './settings-reader.ts';

/** ctx.llm 服务的最小接口（listProviders 同步，listModels 异步） */
interface LlmServiceLike {
  listProviders(): Array<{ id: string; name: string }> | string[];
  listModels(providerId: string): Promise<readonly { id: string; name?: string }[]>;
}

/** 宿主 resolveModelInfo 返回的最小结构（这里只关心推理档位） */
interface ModelInfoLike {
  reasoning?: { efforts: readonly { id: string }[] };
}

/**
 * 推理能力查询接口。
 *
 * `resolveModelInfo` 在旧宿主上可能不存在，所以只按最小可选形状收窄；
 * 能力真相只有它一个来源，不去读配置猜。
 */
interface ModelInfoServiceLike {
  resolveModelInfo?(provider: string, model: string): Promise<ModelInfoLike | undefined>;
}

/**
 * 把宿主交给的 provider/model/reasoningEffort 三件套裁成 ModelRoute。
 *
 * 宿主 `agentDefaultModel.currentSelection()` 与 `applyConfiguredRoute` 的口径一致：
 * reasoningEffort 为 undefined 时整个键不出现，有值就原样带上。provider/model
 * 缺一就返回 undefined（调用方按「没有宿主默认」处理）。
 */
export function toRoute(
  selection: { provider?: string; model?: string; reasoningEffort?: string } | undefined,
): ModelRoute | undefined {
  if (!selection?.provider || !selection.model) return undefined;
  return {
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
  };
}

export class ModelResolver {
  /**
   * 偏好存储。对外只读暴露给 `qqbot/prefs` 出口（PrefsReadout）用——出口必须
   * 拿这同一个实例，否则 /model、/new 写完文件后出口的内存态还是旧的。
   */
  readonly prefs: PrefsStore;
  private readonly settings: SettingsReader;
  private readonly ctx: Context;
  private readonly config: ImQQBotConfig;
  private readonly logger?: Logger;

  constructor(
    ctx: Context,
    config: ImQQBotConfig,
    logger?: Logger,
  ) {
    this.ctx = ctx;
    this.config = config;
    this.logger = logger;
    this.prefs = new PrefsStore(
      config.debug ? (msg) => this.logger?.debug(msg) : undefined,
      { onError: (msg) => this.logger?.warn(`im-qqbot: ${msg}`) },
    );
    this.settings = new SettingsReader();
  }

  /**
   * 获取指定 sessionKey 的有效模型路由（create 用）
   *
   * 优先级：per-peer 偏好 > config 显式指定 > settings.yaml > 宿主服务
   *
   * 偏好只持久化 provider/model，缺 reasoningEffort 时按默认链补（见 withDefaultEffort）。
   */
  getEffectiveRoute(sessionKey: string): ModelRoute | undefined {
    const route = this.withDefaultEffort(this.prefs.getOverride(sessionKey)) ?? this.resolveDefault();
    return route;
  }

  /**
   * 获取指定 sessionKey 的有效模型路由（会话口径）
   *
   * 与 getEffectiveRoute 同优先级、同 provider/model，差别只在补默认档位前要
   * await 宿主 resolveModelInfo 核实该模型支持该档位（见 withCheckedEffort）。
   * create / resume / fork / compact / /model 切换这些真正生成会话的异步路径走这里。
   */
  async getEffectiveRouteAsync(sessionKey: string): Promise<ModelRoute | undefined> {
    return (await this.withCheckedEffort(this.prefs.getOverride(sessionKey))) ?? (await this.resolveDefaultAsync());
  }

  /**
   * 获取 resume 时覆盖 session 的模型路由
   *
   * 优先级：per-peer 偏好 > cordis.yml 显式配置 > 默认链（settings.yaml > host）
   *
   * 这里不返回 undefined，因为未装 installModelSelection，system-prompt 的
   * {{model}} 变量直接读 agent.options.model——若无值会抛
   * "prompt variable {{model}} has no value for this assembly"。
   * 因此兜底到默认链，确保 agent.options.model 始终有值。
   */
  getResumeRoute(sessionKey: string): ModelRoute | undefined {
    const rawOverride = this.prefs.getOverride(sessionKey);
    const override = this.withDefaultEffort(rawOverride);
    if (override) {
      return override;
    }

    if (this.config.provider && this.config.model) {
      // config 只写 provider/model；reasoningEffort 仍按「宿主默认 > settings.yaml」补，
      // 否则显式配了 provider/model 就把带 reasoningEffort 的默认选择整个盖掉了。
      const route = this.configRoute() ?? this.resolveDefault();
      return route;
    }

    const route = this.resolveDefault();
    return route;
  }

  /**
   * 获取 resume 时覆盖 session 的模型路由（会话口径）
   *
   * 与 getResumeRoute 同优先级；补默认档位前同样按宿主能力判定。
   */
  async getResumeRouteAsync(sessionKey: string): Promise<ModelRoute | undefined> {
    const override = await this.withCheckedEffort(this.prefs.getOverride(sessionKey));
    if (override) return override;
    return this.resolveDefaultAsync();
  }

  /**
   * 设置 per-peer 模型偏好并持久化到隔离文件
   */
  setOverride(sessionKey: string, route: ModelRoute): void {
    this.prefs.setOverride(sessionKey, route);
  }

  /**
   * 清除 per-peer 模型偏好并持久化
   */
  clearOverride(sessionKey: string): void {
    this.prefs.clearOverride(sessionKey);
  }

  /**
   * 是否存在指定 session 的模型偏好
   */
  hasOverride(sessionKey: string): boolean {
    return this.prefs.hasOverride(sessionKey);
  }

  /**
   * 获取指定 sessionKey 的最新 sessionId（fork 后记录，重启恢复用）
   */
  getSessionId(sessionKey: string): string | undefined {
    return this.prefs.getSessionId(sessionKey);
  }

  /** sessionId → sessionKey（prefs 的反向查找） */
  findSessionKey(sessionId: string): string | undefined {
    return this.prefs.findSessionKey(sessionId);
  }

  /**
   * 记录指定 sessionKey 的最新 sessionId（fork 后调用）并持久化
   */
  setSessionId(sessionKey: string, sessionId: string): void {
    this.prefs.setSessionId(sessionKey, sessionId);
  }

  /**
   * 清除指定 sessionKey 的 sessionId 记录
   */
  clearSessionId(sessionKey: string): void {
    this.prefs.clearSessionId(sessionKey);
  }

  /**
   * 获取指定 sessionKey 的 per-peer preset 覆盖
   */
  getPreset(sessionKey: string): string | undefined {
    return this.prefs.getPreset(sessionKey);
  }

  /**
   * 设置 per-peer preset 覆盖并持久化
   */
  setPreset(sessionKey: string, presetId: string): void {
    this.prefs.setPreset(sessionKey, presetId);
  }

  /**
   * 清除 per-peer preset 覆盖并持久化
   */
  clearPreset(sessionKey: string): boolean {
    return this.prefs.clearPreset(sessionKey);
  }

  /**
   * 解析默认模型路由（不含 per-peer 偏好）
   *
   * 优先级：config 显式指定 > settings.yaml（只读） > 宿主 agentDefaultModel
   * 最终兜底 magpie/group/ds，确保 {{model}} 变量始终有值。
   */
  resolveDefault(): ModelRoute {
    if (this.config.provider && this.config.model) {
      return this.configRoute() ?? this.resolveEffectiveDefault();
    }

    return this.resolveEffectiveDefault();
  }

  /**
   * 默认链去掉 config 段：settings.yaml > 宿主 agentDefaultModel > 内置兜底。
   */
  private resolveEffectiveDefault(): ModelRoute {
    const fromSettings = this.settings.readDefaultRoute();
    if (fromSettings) {
      return fromSettings;
    }

    const fromHost = this.readFromHost();
    if (fromHost) {
      return fromHost;
    }

    const fallback: ModelRoute = { provider: 'magpie', model: 'group/ds' };
    return fallback;
  }

  /**
   * 解析默认模型路由（会话口径）
   *
   * 与 resolveDefault 同优先级；config 段的默认档位同样先核实模型能力。
   */
  private async resolveDefaultAsync(): Promise<ModelRoute> {
    if (this.config.provider && this.config.model) {
      return (await this.configRouteAsync()) ?? this.resolveEffectiveDefault();
    }

    return this.resolveEffectiveDefault();
  }

  /**
   * config 指定了 provider/model 时的路由：模型取 config，reasoningEffort 取默认链
   * （宿主默认 > settings.yaml）里的值；默认链没有档位就只返回 provider/model，
   * 由调用方按它建会话——不能把 config 指定的模型连同档位一起丢掉。
   */
  private configRoute(): ModelRoute | undefined {
    if (!this.config.provider || !this.config.model) return undefined;
    const reasoningEffort = this.defaultEffort();
    return {
      provider: this.config.provider,
      model: this.config.model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    };
  }

  /** config 路由的会话口径：默认档位先核实目标模型是否支持 */
  private async configRouteAsync(): Promise<ModelRoute | undefined> {
    if (!this.config.provider || !this.config.model) return undefined;
    return this.applyEffortIfSupported(
      { provider: this.config.provider, model: this.config.model },
      this.defaultEffort(),
    );
  }

  /**
   * 默认链里的推理档位：宿主 agentDefaultModel > settings.yaml，都没有返回 undefined。
   */
  private defaultEffort(): string | undefined {
    return this.readFromHost()?.reasoningEffort ?? this.settings.readDefaultRoute()?.reasoningEffort;
  }

  /**
   * 给只写了 provider/model 的 per-peer 偏好补上默认链的推理档位（同步展示口径）。
   *
   * PrefsStore 只持久化 provider/model（见 prefs-store.ts：reasoningEffort 归宿主默认
   * 选择管），于是 override 命中时宿主默认的档位被整段短路吞掉，主会话永远拿不到 high。
   * 这里补回来：偏好里显式带了档位就以它为准，没有才取默认链的值；默认链也没有就
   * 保持不带该键，跟 toRoute 的口径一致。
   *
   * 只给同步展示路径用（/model、/status 只读 provider/model）；真正建会话走
   * withCheckedEffort，那里多一步能力核实。
   */
  private withDefaultEffort(override: ModelRoute | undefined): ModelRoute | undefined {
    if (!override || override.reasoningEffort !== undefined) return override;
    const reasoningEffort = this.defaultEffort();
    return reasoningEffort === undefined ? override : { ...override, reasoningEffort };
  }

  /**
   * 给只有 provider/model 的 route 补默认档位，但先向宿主核实目标模型支持该档位。
   *
   * 显式带档位的 route 原样返回（不校验）；llm 服务拿不到、resolveModelInfo 缺失、
   * 查询抛错、默认链无档位，一律返回原 route——provider/model 保留、不带 effort，
   * 不回落默认模型，也不抛错。
   */
  private async withCheckedEffort(route: ModelRoute | undefined): Promise<ModelRoute | undefined> {
    if (!route || route.reasoningEffort !== undefined) return route;
    return this.applyEffortIfSupported(route, this.defaultEffort());
  }

  /** 候选档位被目标模型声明支持时才拼进 route，否则原样返回 */
  private async applyEffortIfSupported(target: ModelRoute, candidate: string | undefined): Promise<ModelRoute> {
    if (candidate === undefined) return target;
    const info = await this.resolveModelInfo(target.provider, target.model);
    const supported = info?.reasoning?.efforts.some((effort) => effort.id === candidate) ?? false;
    return supported ? { ...target, reasoningEffort: candidate } : target;
  }

  /**
   * 向宿主查精确模型的推理能力。
   *
   * 能力真相只来自 resolveModelInfo（dsh-llm 的 adapter 元数据）；任何失败都按
   * 「查不到能力」处理，让调用方退回不带 effort 的裸 provider/model。
   */
  private async resolveModelInfo(provider: string, model: string): Promise<ModelInfoLike | undefined> {
    try {
      const llm = this.getService('llm') as ModelInfoServiceLike | undefined;
      if (!llm || typeof llm.resolveModelInfo !== 'function') return undefined;
      return (await llm.resolveModelInfo(provider, model)) ?? undefined;
    } catch (err) {
      this.logger?.debug(
        `ModelResolver: resolveModelInfo(${provider}/${model}) 失败，按无推理档位处理: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return undefined;
    }
  }

  /**
   * 列出所有可用模型
   *
   * 优先走 ctx.llm 服务动态发现，服务不可用或失败时回退 settings.yaml 静态配置。
   */
  async listModels(): Promise<ModelEntry[]> {
    const llm = this.getLlmService();
    if (!llm) return this.settings.readModels();

    try {
      const providers = llm.listProviders();
      const entries: ModelEntry[] = [];
      for (const provider of providers) {
        const providerId = typeof provider === 'string' ? provider : provider.id;
        try {
          const models = await llm.listModels(providerId);
          for (const model of models) {
            entries.push({ provider: providerId, id: model.id, name: model.name });
          }
        } catch (err) {
          // 单个 provider 失败，跳过
          this.logger?.debug(
            `ModelResolver: provider ${providerId} 模型列表获取失败: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (entries.length > 0) return entries;
    } catch (err) {
      this.logger?.warn(
        `ModelResolver: 动态发现模型失败，回退 settings.yaml: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return this.settings.readModels();
  }

  /**
   * 列出可用 provider 名称
   */
  listProviders(): string[] {
    const llm = this.getLlmService();
    if (llm) {
      const providers = llm.listProviders();
      if (providers.length > 0) {
        const first = providers[0];
        if (typeof first === 'string') return providers as string[];
        return (providers as Array<{ id: string; name: string }>).map((p) => p.id);
      }
    }

    return this.settings.readProviders();
  }

  // ── 私有方法 ──

  private readFromHost(): ModelRoute | undefined {
    try {
      const agentDefaultModel = this.getService('agentDefaultModel') as
        | { currentSelection(): { provider?: string; model?: string; reasoningEffort?: string } | undefined }
        | undefined;

      if (agentDefaultModel && typeof agentDefaultModel.currentSelection === 'function') {
        const selection = agentDefaultModel.currentSelection();
        return toRoute(selection);
      }
    } catch (err) {
      if (this.config.debug) {
        this.logger?.debug(`ModelResolver: host service failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return undefined;
  }

  /** 统一的 Cordis 服务访问（可选获取：服务未注入时静默返回 undefined，避免 Proxy 抛错） */
  private getService(name: string): unknown {
    try {
      const ctxAny = this.ctx as unknown as { get?: (key: string) => unknown };
      return typeof ctxAny.get === 'function' ? ctxAny.get(name) : undefined;
    } catch {
      return undefined;
    }
  }

  /** 获取 ctx.llm 服务（最小接口收窄，不可用时返回 undefined） */
  private getLlmService(): LlmServiceLike | undefined {
    try {
      const llm = this.getService('llm') as LlmServiceLike | undefined;
      if (llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
        return llm;
      }
    } catch (err) {
      this.logger?.warn(
        `ModelResolver: ctx.llm 服务访问失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return undefined;
  }
}
