import { createHash, randomUUID } from 'node:crypto'

/**
 * 给 OpenCode Go 算一个稳定的会话 id(`x-opencode-session`)。
 *
 * 为什么是"算"而不是"存":Go 要的只是"同一个对话每次都报同一个号",好把请求
 * 路由到同一处并复用提示词缓存。对话本来就是墨问自己的主键(conversationId),
 * 拿它散列一下就已经满足这件事,不必再落一份状态——不落状态就没有"文件丢了、
 * 号变了、缓存白建"这一类问题,也不会有第二个地方需要跟着迁移。
 *
 * 为什么散列:这个头会发到第三方服务器上,不该把库里的原始主键直接交出去。
 * 散列带上固定前缀,同一次对话在任何一次启动、任何一台机器上算出来都一样。
 *
 * 前缀 `ses_` 是 OpenCode 文档里示例的形状(`ses_...`)。
 */
export function opencodeSessionId(scope: string): string {
  const digest = createHash('sha256').update(`mowen-reader/session/${scope}`).digest('hex')
  return `ses_${digest.slice(0, 32)}`
}

/**
 * 一次请求的范围键:属于某个对话就用对话 id,没有(设置页的连通性测试这类
 * 不属于任何对话的请求)就每次一个新号——它们本来就无处复用缓存,给它们
 * 共用一个固定号只会互相顶掉对方的位置。
 */
export function opencodeSessionScope(conversationId: string | null | undefined): string {
  return conversationId ? `conversation:${conversationId}` : `one-off:${randomUUID()}`
}
