/**
 * 报文回放 API（P0-1b：后端已具备，前端只做接线）
 *
 * GET    /api/protocol-tools/packet-replay/sessions          会话列表（含可见的持久化会话）
 * GET    /api/protocol-tools/packet-replay/sessions/:id      单个会话（不可见按不存在处理）
 * POST   /api/protocol-tools/packet-replay/sessions          整体 upsert，body 为完整会话
 * DELETE /api/protocol-tools/packet-replay/sessions/:id      删除（预置会话不可删）
 * POST   /api/protocol-tools/packet-replay/sessions/:id/execute
 *   - 阻塞模式（缺省）：一次性返回 ReplayExecuteResult
 *   - 流式模式（Accept: text/event-stream）：SSE 逐帧推送
 *     （started → frame×N → summary / aborted / failed）
 *
 * 归属（DD-26）由服务端按调用者盖章：body 里的 owner 被忽略，非管理员只能看到/管理
 * 自己的会话。`web.demo_replay_sessions` 只控制「预置演示会话」是否注入列表，
 * 真实落盘会话始终可用——因此前端**不能**用该开关把整个回放入口关掉。
 */
import { request } from '../index'
import { canUseSseStream, postSseStream } from './sse'
import type { ReplayExecuteResult, ReplayFrameResult, ReplaySession } from './types'
import type {
  ReplayExecuteResult as ReplayExecuteResultRaw,
  ReplayFrameResult as ReplayFrameResultRaw,
  ReplaySession as ReplaySessionRaw,
} from '../generated'
import {
  fromReplaySession,
  toReplayExecuteResult,
  toReplayFrameResult,
  toReplaySession,
} from './types'

const BASE = '/api/protocol-tools/packet-replay/sessions'

/** 会话列表 */
export function listReplaySessions(): Promise<ReplaySession[]> {
  return request<ReplaySessionRaw[]>({ url: BASE, method: 'GET' })
    .then((arr) => (arr ?? []).map(toReplaySession))
}

/** 单个会话；不存在或无权查看时返回 null（后端按不存在处理，不泄露他人会话） */
export function getReplaySession(id: string): Promise<ReplaySession | null> {
  return request<ReplaySessionRaw | null>({ url: `${BASE}/${encodeURIComponent(id)}`, method: 'GET' })
    .then((s) => (s ? toReplaySession(s) : null))
}

/** 保存或更新会话（id 已存在则替换；预置会话不可覆盖，后端返回 400） */
export function saveReplaySession(session: ReplaySession): Promise<ReplaySession> {
  return request<ReplaySessionRaw>({ url: BASE, method: 'POST', data: fromReplaySession(session) })
    .then(toReplaySession)
}

/** 删除会话（预置会话不可删，后端返回 400） */
export function deleteReplaySession(id: string): Promise<void> {
  return request<void>({ url: `${BASE}/${encodeURIComponent(id)}`, method: 'DELETE' })
}

/**
 * 回放执行入参。
 *
 * 会话本身不带总线（录制时未必绑定），因此 `bus` 必填：执行时按它抢总线租约。
 * 其余项留空走后端默认：timeout_ms=1500（上限 10000）、interval_ms=200（下限 20）、
 * stop_on_mismatch=false。
 */
export interface ReplayExecuteOptions {
  bus: string
  timeoutMs?: number
  intervalMs?: number
  stopOnMismatch?: boolean
}

function executeBody(options: ReplayExecuteOptions): Record<string, unknown> {
  return {
    bus: options.bus,
    timeout_ms: options.timeoutMs,
    interval_ms: options.intervalMs,
    stop_on_mismatch: options.stopOnMismatch,
  }
}

/** 阻塞模式：整场跑完一次性返回结果（终端不可用时调用方回落本模式） */
export function executeReplay(sessionId: string, options: ReplayExecuteOptions): Promise<ReplayExecuteResult> {
  return request<ReplayExecuteResultRaw>({
    url: `${BASE}/${encodeURIComponent(sessionId)}/execute`,
    method: 'POST',
    data: executeBody(options),
  }).then(toReplayExecuteResult)
}

/** 流式回放事件回调（契约 §3：started → frame×N → summary / aborted / failed） */
export interface ReplayStreamHandlers {
  /** 租约建立后首发：total 为计划下发帧数，用于初始化进度 */
  onStarted?: (info: { sessionId: string; bus: string; total: number; startedAtMs: number }) => void
  /** 单帧完成（无论匹配与否） */
  onFrame?: (frame: ReplayFrameResult) => void
  /** 正常结束（含 stop_on_mismatch 提前收尾）：终态以 result.terminal 为准 */
  onSummary?: (result: ReplayExecuteResult) => void
  /** 服务端主动停止（5 分钟硬上限） */
  onAborted?: (info: { reason: string; completed: number; total: number }) => void
  /** 总线中途不可用等致命错误 */
  onFailed?: (info: { error: string; message: string; completed: number; total: number }) => void
  /** 用户中断（AbortController）：后端在下一帧开始前停止，本函数正常 resolve 不 reject */
  signal?: AbortSignal
}

/** 当前环境是否可用流式回放（不可用时调用方回落阻塞 executeReplay） */
export function canStreamReplay(): boolean {
  return canUseSseStream()
}

/**
 * 流式回放：逐帧推送结果，前端可实时点亮进度。
 * 传输层（鉴权头 / 解析 / 中断语义）见 sse.ts `postSseStream`；
 * 准入失败（总线忙 / 离线 / 会话不存在）在流建立前抛出中文 message。
 */
export async function executeReplayStream(
  sessionId: string,
  options: ReplayExecuteOptions,
  handlers: ReplayStreamHandlers,
): Promise<void> {
  await postSseStream(
    `${BASE}/${encodeURIComponent(sessionId)}/execute`,
    executeBody(options),
    {
      signal: handlers.signal,
      onEvent: (event, json) => {
        switch (event) {
          case 'started': {
            const j = json as unknown as { session_id: string; bus: string; total: number; started_at_ms: number }
            handlers.onStarted?.({
              sessionId: j.session_id,
              bus: j.bus,
              total: j.total,
              startedAtMs: Number(j.started_at_ms),
            })
            break
          }
          case 'frame':
            handlers.onFrame?.(toReplayFrameResult(json as unknown as ReplayFrameResultRaw))
            break
          case 'summary':
            handlers.onSummary?.(toReplayExecuteResult(json as unknown as ReplayExecuteResultRaw))
            break
          case 'aborted': {
            const j = json as unknown as { reason: string; completed: number; total: number }
            handlers.onAborted?.({ reason: j.reason, completed: j.completed, total: j.total })
            break
          }
          case 'failed': {
            const j = json as unknown as { error: string; message: string; completed: number; total: number }
            handlers.onFailed?.({ error: j.error, message: j.message, completed: j.completed, total: j.total })
            break
          }
        }
      },
    },
    '回放请求失败',
  )
}
