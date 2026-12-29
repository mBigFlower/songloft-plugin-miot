// WorkBuddy 本地网关协议适配（CodeBuddy CLI --serve / WorkBuddy 本地 HTTP 服务）
//
// 它不提供 OpenAI 兼容的 /chat/completions，而是异步任务：
//   POST {base}/api/v1/runs           提交一条消息 → 返回 runId
//   GET  {base}/api/v1/runs/{runId}   轮询状态 → 终态后取回答文本
// 老版本没有 /runs 时回退到 /api/v1/jobs（智能体实例）+ /api/v1/jobs/{id}/transcript。
// 所有 /api/v1/* 请求必须带 X-CodeBuddy-Request: 1；认证走 Authorization: Bearer <password>。

import type { AIConnection, AIMessage } from './protocol';

export interface WorkBuddyOptions {
  onProgress?: (text: string) => void;
}

interface WorkBuddyResponse {
  status: number;
  ok: boolean;
  json: any;
  text: string;
}

const POLL_INTERVAL_MS = 1000;
const SINGLE_REQUEST_TIMEOUT_MS = 25000;

function wbBaseUrl(apiUrl: string): string {
  let url = (apiUrl || '').trim().replace(/\/+$/, '');
  url = url.replace(/\/api\/v1$/i, '');
  return url;
}

function wbHeaders(config: AIConnection): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-CodeBuddy-Request': '1',
  };
  const key = (config.api_key || '').trim();
  if (key) headers.Authorization = `Bearer ${key}`;
  const custom = config.custom_headers || {};
  for (const name of Object.keys(custom)) {
    const lower = name.toLowerCase();
    if (lower === 'authorization' || lower === 'content-type' || lower === 'x-codebuddy-request' || lower === 'x-fetch-timeout-ms') continue;
    headers[name] = custom[name];
  }
  return headers;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** 把多轮对话压成一段 prompt：WorkBuddy 的网关只接收一条文本消息。 */
export function buildWorkBuddyPrompt(messages: AIMessage[]): string {
  const systems = messages.filter(m => m.role === 'system').map(m => (m.content || '').trim()).filter(Boolean);
  const dialog = messages.filter(m => m.role !== 'system');
  const parts: string[] = [];
  if (systems.length) parts.push(systems.join('\n\n'));
  if (dialog.length > 1) {
    parts.push('以下是之前的对话，请结合上下文回答：');
    for (const message of dialog.slice(0, -1)) {
      parts.push(`${message.role === 'user' ? '用户' : '助手'}：${message.content}`);
    }
    parts.push('用户最新的问题：');
  }
  const last = dialog[dialog.length - 1];
  if (last) parts.push(last.content || '');
  return parts.join('\n\n');
}

async function wbFetch(url: string, method: string, body: unknown, headers: Record<string, string>, timeoutMs: number): Promise<WorkBuddyResponse> {
  const ms = Math.max(1000, Math.min(timeoutMs, SINGLE_REQUEST_TIMEOUT_MS));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const request = (async () => {
      const response = await fetch(url, {
        method,
        headers: { ...headers, 'X-Fetch-Timeout-Ms': String(ms) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      } as any);
      const text = await response.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON 响应保留原文 */ }
      return { status: response.status, ok: response.ok, json, text } as WorkBuddyResponse;
    })();
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`WorkBuddy 请求超时（${ms}ms）`)), ms + 500);
    });
    return await Promise.race([request, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function payloadOf(json: any): any {
  if (json && typeof json === 'object' && 'data' in json && json.data !== undefined) return json.data;
  return json;
}

function pickId(json: any): string {
  const data = payloadOf(json);
  if (!data || typeof data !== 'object') return '';
  const id = data.runId ?? data.run_id ?? data.id ?? data.jobId ?? data.job_id ?? data.sessionId ?? '';
  return typeof id === 'string' || typeof id === 'number' ? String(id) : '';
}

function textOfContent(content: any, depth = 0): string {
  if (depth > 6 || content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(item => textOfContent(item, depth + 1)).filter(Boolean).join('');
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
    if (content.content !== undefined) return textOfContent(content.content, depth + 1);
    if (content.parts !== undefined) return textOfContent(content.parts, depth + 1);
  }
  return '';
}

function pickDirectText(node: any, depth = 0): string {
  if (!node || typeof node !== 'object' || depth > 5) return '';
  const keys = ['answer', 'finalText', 'final_answer', 'result', 'output', 'reply', 'response', 'text', 'content'];
  for (const key of keys) {
    const value = node[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (value && typeof value === 'object') {
      const nested = pickDirectText(value, depth + 1);
      if (nested) return nested;
    }
  }
  return '';
}

function collectAssistantTexts(node: any, out: string[], depth = 0): void {
  if (!node || depth > 7) return;
  if (Array.isArray(node)) {
    for (const item of node) collectAssistantTexts(item, out, depth + 1);
    return;
  }
  if (typeof node !== 'object') return;
  const kind = [node.role, node.type, node.sessionUpdate, node.kind, node.event, node.author]
    .filter((value: unknown) => typeof value === 'string')
    .join(' ')
    .toLowerCase();
  if (/assistant|agent/.test(kind) && !/user/.test(kind)) {
    const text = textOfContent(node.content ?? node.message ?? node.text ?? node);
    if (text && text.trim()) out.push(text.trim());
    return;
  }
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (value && typeof value === 'object') collectAssistantTexts(value, out, depth + 1);
  }
}

/**
 * 从网关响应里尽力取出回答文本。
 * 不同版本字段名不完全一致（answer/result/output/text…），按常见字段 + 对话消息结构兜底。
 */
export function extractWorkBuddyAnswer(json: any): string {
  const data = payloadOf(json);
  if (!data || typeof data !== 'object') return '';

  // 1) 直接字段
  const direct = pickDirectText(data);
  if (direct) return direct;

  // 2) messages / turns 里最后一条 assistant 文本
  for (const key of ['messages', 'turns', 'items', 'updates', 'events', 'transcript']) {
    const list = data[key];
    if (!Array.isArray(list)) continue;
    const collected: string[] = [];
    collectAssistantTexts(list, collected);
    if (collected.length) return collected.join('\n').trim();
  }

  // 3) 整个 data 里递归找 assistant/agent 片段
  const collected: string[] = [];
  collectAssistantTexts(data, collected);
  if (collected.length) return collected.join('\n').trim();
  return '';
}

function terminalState(value: unknown): 'done' | 'failed' | 'running' | '' {
  const state = String(value || '').toLowerCase();
  if (!state) return '';
  if (['completed', 'complete', 'succeeded', 'success', 'done', 'finished', 'stopped', 'idle'].includes(state)) return 'done';
  if (['failed', 'error', 'cancelled', 'canceled', 'timeout', 'aborted', 'interrupted'].includes(state)) return 'failed';
  if (['accepted', 'queued', 'pending', 'running', 'working', 'busy', 'generating', 'in_progress', 'active'].includes(state)) return 'running';
  return '';
}

function jobStateOf(data: any): 'done' | 'failed' | 'running' | '' {
  if (!data || typeof data !== 'object') return '';
  if (data.settled === true) {
    const state = String(data.state || '').toLowerCase();
    return state === 'failed' || state === 'stopped' ? 'failed' : 'done';
  }
  const byState = terminalState(data.state);
  if (byState) return byState;
  return terminalState(data.status);
}

async function readJobTranscript(base: string, jobId: string, headers: Record<string, string>, deadline: number): Promise<string> {
  const remaining = Math.max(1000, deadline - Date.now());
  const response = await wbFetch(`${base}/api/v1/jobs/${encodeURIComponent(jobId)}/transcript`, 'GET', undefined, headers, remaining);
  if (!response.ok) return '';
  return extractWorkBuddyAnswer(response.json);
}

async function waitForRun(base: string, runId: string, headers: Record<string, string>, deadline: number, options: WorkBuddyOptions): Promise<string> {
  let lastText = '';
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const response = await wbFetch(`${base}/api/v1/runs/${encodeURIComponent(runId)}`, 'GET', undefined, headers, remaining);
    if (!response.ok) {
      if (response.status === 404) throw new Error('WorkBuddy 执行记录不存在（可能已过期）');
      continue;
    }
    const data = payloadOf(response.json);
    const answer = extractWorkBuddyAnswer(response.json);
    if (answer && answer !== lastText) {
      lastText = answer;
      options.onProgress?.(answer);
    }
    const state = terminalState(data?.status ?? data?.state ?? data?.phase);
    if (state === 'failed') {
      throw new Error(`WorkBuddy 执行失败：${String(data?.error || data?.message || data?.status || '')}`.trim());
    }
    if (state === 'done' && answer) return answer;
    if (state === 'done' && !answer) break;
    if (!state && answer) return answer;
  }
  if (lastText) return lastText;
  throw new Error('WorkBuddy 执行超时或未返回回答');
}

async function waitForJob(base: string, jobId: string, headers: Record<string, string>, deadline: number, options: WorkBuddyOptions): Promise<string> {
  let lastText = '';
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const response = await wbFetch(`${base}/api/v1/jobs/${encodeURIComponent(jobId)}`, 'GET', undefined, headers, remaining);
    if (!response.ok) {
      if (response.status === 404) throw new Error('WorkBuddy 任务不存在（可能已结束）');
      continue;
    }
    const data = payloadOf(response.json);
    const state = jobStateOf(data);
    const answer = extractWorkBuddyAnswer(response.json);
    if (answer && answer !== lastText) {
      lastText = answer;
      options.onProgress?.(answer);
    }
    if (state === 'failed') {
      throw new Error(`WorkBuddy 任务失败：${String(data?.error || data?.state || '')}`.trim());
    }
    if (state === 'done') {
      const transcript = await readJobTranscript(base, jobId, headers, deadline);
      const finalText = transcript || answer || lastText;
      if (finalText) {
        if (finalText !== lastText) options.onProgress?.(finalText);
        return finalText;
      }
      break;
    }
  }
  if (lastText) return lastText;
  throw new Error('WorkBuddy 任务超时或未返回回答');
}

/**
 * 以 WorkBuddy 本地网关完成一次问答。
 * @param timeoutMs 总等待预算（轮询 + 执行），由配置的 timeout 秒换算
 */
export async function requestWorkBuddy(
  config: AIConnection,
  messages: AIMessage[],
  current: () => boolean,
  timeoutMs: number,
  options: WorkBuddyOptions = {},
): Promise<string> {
  const base = wbBaseUrl(config.api_url);
  if (!base) throw new Error('AI 配置不完整');
  const headers = wbHeaders(config);
  const prompt = buildWorkBuddyPrompt(messages);
  if (!prompt.trim()) throw new Error('问题为空');
  const deadline = Date.now() + Math.max(5000, timeoutMs);
  const messageId = `miot-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  // 优先 /api/v1/runs（轻量、异步执行）；老版本 404/405/501 时回退 /api/v1/jobs
  let fallbackToJobs = false;
  let submitError = '';
  try {
    const response = await wbFetch(`${base}/api/v1/runs`, 'POST', {
      id: messageId,
      type: 'message',
      version: '1.0',
      source: {
        platform: 'songloft',
        sender: { id: 'songloft-miot', name: 'Songloft' },
        conversation: { id: messageId, type: 'direct' },
      },
      payload: { text: prompt },
      timeoutMs: Math.max(5000, deadline - Date.now()),
    }, headers, Math.max(1000, Math.min(deadline - Date.now(), 15000)));
    if (response.ok) {
      const runId = pickId(response.json);
      if (!runId) {
        const answer = extractWorkBuddyAnswer(response.json);
        if (answer) return answer;
        songloft.log.warn('[WorkBuddy] /api/v1/runs 响应中没有 runId: ' + response.text.slice(0, 300));
        throw new Error('WorkBuddy 未返回任务 ID');
      }
      songloft.log.info('[WorkBuddy] run submitted: ' + runId);
      return await waitForRun(base, runId, headers, deadline, options);
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error('WorkBuddy 认证失败：请检查密钥（password / token）');
    }
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      fallbackToJobs = true;
    } else {
      submitError = `WorkBuddy 提交失败（HTTP ${response.status}）：${response.text.slice(0, 200)}`;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/认证失败|任务 ID|超时/.test(message) || !/fetch|network|Failed/i.test(message)) throw error;
    fallbackToJobs = true;
    submitError = message;
  }

  if (!fallbackToJobs) {
    throw new Error(submitError || 'WorkBuddy 提交失败');
  }

  if (!current()) throw new Error('任务已取消');
  songloft.log.info('[WorkBuddy] /api/v1/runs 不可用，回退 /api/v1/jobs');
  const jobResponse = await wbFetch(`${base}/api/v1/jobs`, 'POST', {
    prompt,
    name: 'Songloft 问答',
    permissionMode: 'plan',
  }, headers, Math.max(1000, Math.min(deadline - Date.now(), 15000)));
  if (!jobResponse.ok) {
    if (jobResponse.status === 401 || jobResponse.status === 403) throw new Error('WorkBuddy 认证失败：请检查密钥（password / token）');
    throw new Error(`WorkBuddy 提交失败（HTTP ${jobResponse.status}）：${jobResponse.text.slice(0, 200)}`);
  }
  const jobId = pickId(jobResponse.json);
  if (!jobId) {
    const answer = extractWorkBuddyAnswer(jobResponse.json);
    if (answer) return answer;
    throw new Error('WorkBuddy 未返回任务 ID');
  }
  songloft.log.info('[WorkBuddy] job submitted: ' + jobId);
  return await waitForJob(base, jobId, headers, deadline, options);
}
