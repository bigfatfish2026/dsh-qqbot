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

/**
 * 临时打点辅助：把 route 的三件套压成一行文本。
 * 打点删掉时连同各调用点一起删（搜 `[effort-probe]`）。
 */
export function probeRoute(route: ModelRoute | undefined): string {
  if (!route) return 'none';
  return `${route.provider}/${route.model}/effort=${route.reasoningEffort ?? 'absent'}`;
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
    console.error(`[effort-probe] effectiveRoute key=${sessionKey} route=${probeRoute(route)}`);
    return route;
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
    console.error(`[effort-probe] resumeOverride key=${sessionKey} override=${probeRoute(rawOverride)}`);

    const override = this.withDefaultEffort(rawOverride);
    if (override) {
      console.error(`[effort-probe] resumeRoute key=${sessionKey} route=${probeRoute(override)} source=override`);
      return override;
    }

    if (this.config.provider && this.config.model) {
      // config 只写 provider/model；reasoningEffort 仍按「宿主默认 > settings.yaml」补，
      // 否则显式配了 provider/model 就把带 reasoningEffort 的默认选择整个盖掉了。
      const route = this.configRoute() ?? this.resolveDefault();
      console.error(`[effort-probe] resumeRoute key=${sessionKey} route=${probeRoute(route)} source=config`);
      return route;
    }

    const route = this.resolveDefault();
    console.error(`[effort-probe] resumeRoute key=${sessionKey} route=${probeRoute(route)} source=default`);
    return route;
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
      console.error(`[effort-probe] effectiveDefault=${probeRoute(fromSettings)} source=settings`);
      return fromSettings;
    }

    const fromHost = this.readFromHost();
    if (fromHost) {
      console.error(`[effort-probe] effectiveDefault=${probeRoute(fromHost)} source=host`);
      return fromHost;
    }

    const fallback: ModelRoute = { provider: 'magpie', model: 'group/ds' };
    console.error(`[effort-probe] effectiveDefault=${probeRoute(fallback)} source=builtin`);
    return fallback;
  }

  /**
   * config 指定了 provider/model 时的路由：模型取 config，reasoningEffort 取默认链
   * （宿主默认 > settings.yaml）里的值；都没有就返回 undefined，由调用方走完整默认链。
   */
  private configRoute(): ModelRoute | undefined {
    if (!this.config.provider || !this.config.model) return undefined;
    const reasoningEffort = this.defaultEffort();
    if (reasoningEffort === undefined) return undefined;
    return { provider: this.config.provider, model: this.config.model, reasoningEffort };
  }

  /**
   * 默认链里的推理档位：宿主 agentDefaultModel > settings.yaml，都没有返回 undefined。
   */
  private defaultEffort(): string | undefined {
    return this.readFromHost()?.reasoningEffort ?? this.settings.readDefaultRoute()?.reasoningEffort;
  }

  /**
   * 给只写了 provider/model 的 per-peer 偏好补上默认链的推理档位。
   *
   * PrefsStore 只持久化 provider/model（见 prefs-store.ts：reasoningEffort 归宿主默认
   * 选择管），于是 override 命中时宿主默认的档位被整段短路吞掉，主会话永远拿不到 high。
   * 这里补回来：偏好里显式带了档位就以它为准，没有才取默认链的值；默认链也没有就
   * 保持不带该键，跟 toRoute 的口径一致。
   */
  private withDefaultEffort(override: ModelRoute | undefined): ModelRoute | undefined {
    if (!override || override.reasoningEffort !== undefined) return override;
    const reasoningEffort = this.defaultEffort();
    return reasoningEffort === undefined ? override : { ...override, reasoningEffort };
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
        const route = toRoute(selection);
        console.error(
          `[effort-probe] readFromHost route=${probeRoute(route)} selection=${JSON.stringify(selection ?? null)}`,
        );
        return route;
      }
      console.error('[effort-probe] readFromHost route=none reason=service-missing');
    } catch (err) {
      console.error(
        `[effort-probe] readFromHost route=none reason=threw error=${err instanceof Error ? err.message : String(err)}`,
      );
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
