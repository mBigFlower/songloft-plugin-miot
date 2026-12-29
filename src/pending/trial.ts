// 待同步歌曲清单 —— 会员试听版判定
//
// 只针对「外部搜索源给出的直链」做判定，不探测自家服务端 URL（那会触发服务端缓存未命中
// 的整曲下载，engine 的 isCandidateUrlHealthy 里踩过这个坑）。
//
// 判据优先级：URL 试听特征 > 实测字节数与声明时长的码率比对 > 声明时长过短。
// 拿不到证据就老实返回 unknown，不硬猜。

/// <reference types="@songloft/plugin-sdk" />

import type { PendingSongTrial } from './types';

const PROBE_TIMEOUT_MS = 3000;
/** 声明时长低于这个秒数，单独作为「疑似试听」的弱证据 */
const SHORT_TRACK_SEC = 45;
/** 声明时长至少这么长，字节数比对才有意义（短歌本来文件就小） */
const MIN_COMPARE_SEC = 90;
/** 平均码率低于此值说明文件远小于所声明的时长（完整曲目最低也有 56kbps 级别） */
const SUSPECT_AVG_KBPS = 56;
/** 没有声明时长时，文件小于这个体积按疑似片段处理（约 30 秒 240k） */
const SMALL_FILE_BYTES = 900 * 1024;

/** QQ 音乐试听文件路径常见 rs02 前缀；其余是各家常见的 try/trial 标记 */
const TRIAL_URL_PATTERN = /\/rs0\d|[?&](try|trial|free)[=\/]|free-?trial|试听/i;

export interface TrialVerdict {
  trial: PendingSongTrial;
  detail?: string;
}

/** duration 在不同源里有秒/毫秒两种口径，按歌曲不可能超过 3600 秒来区分 */
export function toDurationSeconds(value: number | undefined): number {
  if (typeof value !== 'number' || !isFinite(value) || value <= 0) return 0;
  return value > 3600 ? value / 1000 : value;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  return `${Math.round(bytes / 1024)}KB`;
}

/**
 * 用 Range 请求拿文件总字节数。
 * 206 的 content-length 只是那 1 个字节，必须读 content-range 的总量；
 * 服务器忽略 Range 返回 200 时，content-length 才是全长。
 */
async function probeTotalBytes(url: string): Promise<number> {
  try {
    const response = await Promise.race([
      fetch(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-0', 'X-Fetch-Timeout-Ms': String(PROBE_TIMEOUT_MS) },
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('probe timeout')), PROBE_TIMEOUT_MS)),
    ]);

    try {
      const contentRange = response.headers.get('content-range');
      if (contentRange) {
        const match = /\/(\d+)\s*$/.exec(contentRange);
        if (match) {
          const total = Number(match[1]);
          if (isFinite(total) && total > 0) return total;
        }
      }
      const contentLength = response.headers.get('content-length');
      if (response.status === 200 && contentLength) {
        const total = Number(contentLength);
        if (isFinite(total) && total > 1) return total;
      }
    } catch {
      // 某些 WebF/QuickJS 版本对 headers 的读取不稳定，读不到就按未知处理
    }
    return 0;
  } catch {
    return 0;
  }
}

/**
 * 判定一条外部直链是不是会员试听片段。
 * @param url       外部搜索返回的直链（相对路径或空表示由插件代理解析，无法判定）
 * @param duration  外部搜索返回的时长，秒或毫秒均可
 */
export async function detectTrial(url: string | undefined, duration: number | undefined): Promise<TrialVerdict> {
  const rawUrl = (url || '').trim();
  const durationSec = toDurationSeconds(duration);

  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
    return { trial: 'unknown', detail: '插件代理播放，无法从直链判断' };
  }

  if (TRIAL_URL_PATTERN.test(rawUrl)) {
    return { trial: 'confirmed', detail: '直链路径带试听标记' };
  }

  const totalBytes = await probeTotalBytes(rawUrl);

  if (totalBytes > 0 && durationSec >= MIN_COMPARE_SEC) {
    const avgKbps = (totalBytes * 8) / durationSec / 1000;
    if (avgKbps < SUSPECT_AVG_KBPS) {
      return {
        trial: 'confirmed',
        detail: `实测 ${formatBytes(totalBytes)}，按声明 ${Math.round(durationSec)} 秒推算仅 ${Math.round(avgKbps)}kbps`,
      };
    }
  }

  if (durationSec > 0 && durationSec < SHORT_TRACK_SEC) {
    return { trial: 'suspected', detail: `声明时长仅 ${Math.round(durationSec)} 秒` };
  }

  if (totalBytes > 0 && totalBytes < SMALL_FILE_BYTES && durationSec === 0) {
    return { trial: 'suspected', detail: `文件仅 ${formatBytes(totalBytes)}，可能是片段` };
  }

  if (totalBytes > 0) {
    return { trial: 'none', detail: `文件 ${formatBytes(totalBytes)}，体积与时长匹配` };
  }

  return { trial: 'unknown', detail: '探测失败，无法判断' };
}
