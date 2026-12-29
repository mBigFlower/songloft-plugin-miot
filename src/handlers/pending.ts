// MIoT 智能音箱插件 —— 待同步歌曲清单 Handler
//
// 这份清单来自语音点播的失败记录：本地曲库没播出、外部源也没兜住、或者本地有但推流失败。
// 接口只做增删改查与导出，记录写入由 VoiceEngine 在播放链路里完成。

import { jsonResponse, parseQuery } from '@songloft/plugin-sdk';
import type { Router, HTTPRequest } from '@songloft/plugin-sdk';
import { PendingSongService } from '../pending';
import type { PendingSongKind, PendingSongOutcome, PendingSongStatus } from '../pending';

const STATUSES: PendingSongStatus[] = ['pending', 'done', 'ignored'];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseBody(req: HTTPRequest): Record<string, unknown> {
  if (!req.body) return {};
  try {
    const text = typeof req.body === 'string'
      ? req.body
      : String.fromCharCode.apply(null, Array.from(req.body as Uint8Array));
    const parsed = JSON.parse(text);
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function asStatus(value: unknown): PendingSongStatus | null {
  return typeof value === 'string' && (STATUSES as string[]).indexOf(value) >= 0
    ? value as PendingSongStatus
    : null;
}

export function registerPendingSongHandlers(router: Router, pendingService: PendingSongService): void {
  router.get('/pending-songs', async (req: HTTPRequest) => {
    try {
      const params = parseQuery(req.query || '');
      const statusParam = params.status || 'all';
      const result = await pendingService.list({
        status: statusParam === 'all' ? 'all' : (asStatus(statusParam) || 'all'),
        kind: (params.kind || 'all') as PendingSongKind | 'all',
        outcome: (params.outcome || 'all') as PendingSongOutcome | 'all',
        keyword: params.keyword || '',
      });
      return jsonResponse({
        success: true,
        data: {
          stats: result.stats,
          count: result.records.length,
          records: result.records,
        },
      });
    } catch (error) {
      return jsonResponse({ success: false, error: '读取待同步清单失败: ' + String(error) }, 500);
    }
  });

  router.post('/pending-songs/status', async (req: HTTPRequest) => {
    const body = parseBody(req);
    const ids = Array.isArray(body.ids)
      ? body.ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
    const status = asStatus(body.status);
    if (ids.length === 0) return jsonResponse({ success: false, error: '缺少要更新的记录 id' }, 400);
    if (!status) return jsonResponse({ success: false, error: 'status 只能是 pending / done / ignored' }, 400);
    try {
      const changed = await pendingService.setStatus(ids, status);
      return jsonResponse({ success: true, data: { changed } });
    } catch (error) {
      return jsonResponse({ success: false, error: '更新状态失败: ' + String(error) }, 500);
    }
  });

  router.post('/pending-songs/clear', async (req: HTTPRequest) => {
    const body = parseBody(req);
    const status = asStatus(body.status);
    if (!status) return jsonResponse({ success: false, error: '需要指定要清空的状态' }, 400);
    if (status === 'pending') {
      return jsonResponse({ success: false, error: '不允许一次性清空全部待补充记录' }, 400);
    }
    try {
      const removed = await pendingService.clearByStatus(status);
      return jsonResponse({ success: true, data: { removed } });
    } catch (error) {
      return jsonResponse({ success: false, error: '清空失败: ' + String(error) }, 500);
    }
  });

  router.delete('/pending-songs/:id', async (_req: HTTPRequest, params: Record<string, string>) => {
    const id = params.id ? decodeURIComponent(params.id) : '';
    if (!id) return jsonResponse({ success: false, error: '缺少记录 id' }, 400);
    try {
      const removed = await pendingService.remove(id);
      return jsonResponse({ success: true, data: { removed } });
    } catch (error) {
      return jsonResponse({ success: false, error: '删除失败: ' + String(error) }, 500);
    }
  });

  router.get('/pending-songs/export', async (req: HTTPRequest) => {
    try {
      const params = parseQuery(req.query || '');
      const status = params.status && params.status !== 'all' ? asStatus(params.status) : 'all';
      const csv = await pendingService.exportCsv(status || 'all');
      const stamp = new Date().toISOString().slice(0, 10);
      const filename = `pending-songs-${stamp}.csv`;
      // 前端（Lynx）只能走宿主 apiRequest 拿 JSON，因此支持 format=json 返回文本内容
      if (params.format === 'json') {
        return jsonResponse({ success: true, data: { filename, csv } });
      }
      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-store',
        },
        body: csv,
      };
    } catch (error) {
      return jsonResponse({ success: false, error: '导出失败: ' + String(error) }, 500);
    }
  });
}
