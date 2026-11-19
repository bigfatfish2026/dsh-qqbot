import { isOwner } from "./owner.js";
import { sendMarkdownChunked } from "../shared/index.js";
import { BACKLOG_C2C_ONLY, BACKLOG_DB_MISSING, BACKLOG_UNREADABLE, foldBacklog, isGroupContext, renderBacklog, } from "../backlog-view.js";
/** 长文本按宿主单条上限切块发送，短文本直接返回让 SDK 发 */
async function reply(cmdCtx, text, config) {
    if (!text)
        return { kind: 'noop' };
    const limit = Math.max(200, Math.min(config?.textChunkLimit ?? 4500, 4500));
    if (text.length <= limit)
        return text;
    await sendMarkdownChunked(cmdCtx, text, limit);
    return { kind: 'noop' };
}
/** /backlog — 按状态分组列未完成的工单（已完成只给一句数字） */
export function backlogCommand({ config, readBacklog } = {}) {
    return {
        name: 'backlog',
        category: 'qqbot',
        scope: 'c2c',
        // 白名单同 /tickets：authorized 返回非 true 时中间件把返回值当提示发出去，
        // 这里给空串 = 陌生人什么都收不到，同时消息不进 agent。
        authorized: (cmdCtx) => (isOwner(cmdCtx.message?.senderId, config?.ownerOpenid) ? true : ''),
        description: '查看未完成工单',
        usage: [
            '/backlog',
            '',
            '按状态分组列未完成的工单（待办 / 调研中 / 已定方案），一行一条：[状态] 标题（id）。',
            '已完成的只给一句「另有 n 条已完成」，不展开条目。',
            '只读，只在私聊可用。',
        ].join('\n'),
        handler: async (cmdCtx) => {
            // 兜底：群聊不读工单、不报条数
            if (isGroupContext(cmdCtx))
                return BACKLOG_C2C_ONLY;
            let text;
            try {
                const result = readBacklog?.();
                if (!result)
                    text = BACKLOG_UNREADABLE;
                else if (!result.ok)
                    text = result.reason === 'missing' ? BACKLOG_DB_MISSING : BACKLOG_UNREADABLE;
                // 列表只列未完成：onlyOpen 显式写 true，别靠默认值漂
                else
                    text = renderBacklog(foldBacklog(result.rows), undefined, { onlyOpen: true });
            }
            catch {
                // 任何意外都不许把命令打死
                text = BACKLOG_UNREADABLE;
            }
            return reply(cmdCtx, text, config);
        },
    };
}
//# sourceMappingURL=backlog.js.map