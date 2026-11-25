/**
 * 模型路由层类型定义
 */

/** 模型路由 */
export interface ModelRoute {
  provider: string;
  model: string;
  /**
   * 推理强度。宿主 `agentDefaultModel.currentSelection()` 带出来就原样透传，
   * 来源没有这个字段时整个键不出现（不塞默认值，让宿主沿用会话已存的选择）。
   */
  reasoningEffort?: string;
}

/** 模型信息条目 */
export interface ModelEntry {
  provider: string;
  id: string;
  name?: string;
}
