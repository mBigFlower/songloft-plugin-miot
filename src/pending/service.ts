// 待同步歌曲清单 —— 业务服务
//
// 对外只暴露「记一条」「查列表」「改状态」「导出」四类操作。
// 记录入口永远不抛错：清单是辅助功能，任何异常都不能影响语音播放。

/// <reference types="@songloft/plugin-sdk" />

import { normalizeEntityText } from '../memory/query_normalizer';
import { PendingSongStore } from './store';
import { detectTrial } from './trial';
import type {
  PendingSongQuery,
  PendingSongRecord,
  PendingSongStats,
  PendingSongStatus,
  RecordPendingArtistInput,
  RecordPendingSongInput,
} from './types';

export const OUTCOME_LABELS: Record<string, string> = {
  external_played: '本地没有，外部源代播',
  external_failed: '本地没有，外部源播放失败',
  not_found: '本地和外部都没有',
  play_failed: '本地有但播放失败',
  artist_missing: '歌手整体缺失',
};

export const TRIAL_LABELS: Record<string, string> = {
  confirmed: '试听版',
  suspected: '疑似试听',
  unknown: '无法判断',
  none: '完整',
};

export const STATUS_LABELS: Record<string, string> = {
  pending: '待补充',
  done: '已补充',
  ignored: '已忽略',
};

function buildSongId(title: string, artist: string): string {
  const name = normalizeEntityText(title || '');
  const singer = normalizeEntityText(artist || '');
  return `song:${name}|${singer}`;
}

function buildArtistId(artist: string): string {
  return `artist:${normalizeEntityText(artist || '')}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function formatLocalTime(iso: string): string {
  const date = new Date(iso);
  if (isNaN(date.getTime())) return iso;
  const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function csvCell(value: string | number | undefined): string {
  const text = value === undefined || value === null ? '' : String(value);
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export class PendingSongService {
  private store = new PendingSongStore();

  async init(): Promise<void> {
    try {
      await this.store.ensureLoaded();
    } catch (error) {
      songloft.log.warn('[PendingSongs] 初始化失败: ' + String(error));
    }
  }

  /**
   * 记录一次「本地没播出来」。engine 用 void 调用，不阻塞语音响应。
   * @param input 记录内容
   * @param probeUrl 需要判定试听时探测的直链（不传则不探测）
   * @param probeDuration 声明时长，交给 detectTrial 归一化
   */
  async recordSong(
    input: RecordPendingSongInput,
    probeUrl?: string,
    probeDuration?: number,
  ): Promise<void> {
    try {
      await this.store.ensureLoaded();
      const id = buildSongId(input.title, input.artist || '');
      // 歌名歌手都空的情况下记下去没意义，直接丢弃
      if (id === 'song:|') return;

      const timestamp = nowIso();
      const record: PendingSongRecord = {
        id,
        kind: 'song',
        query: input.query || '',
        title: input.title || '',
        artist: input.artist || '',
        outcome: input.outcome,
        reason: input.reason,
        reasons: [],
        trial: input.trial || 'unknown',
        trialDetail: input.trialDetail,
        imported: input.imported === true,
        sourceName: input.sourceName,
        sourceUrl: input.sourceUrl,
        durationSec: input.durationSec,
        deviceId: input.deviceId,
        count: 1,
        firstSeenAt: timestamp,
        lastSeenAt: timestamp,
        status: 'pending',
      };
      this.store.upsert(record);
      this.store.scheduleSave();

      if (!input.trial && probeUrl) {
        void this.probeTrialLater(id, probeUrl, probeDuration, input.sourceUrl);
      }
    } catch (error) {
      songloft.log.warn('[PendingSongs] 记录歌曲失败（不影响播放）: ' + String(error));
    }
  }

  async recordArtist(input: RecordPendingArtistInput): Promise<void> {
    try {
      await this.store.ensureLoaded();
      const id = buildArtistId(input.artist);
      if (id === 'artist:') return;
      const timestamp = nowIso();
      this.store.upsert({
        id,
        kind: 'artist',
        query: input.query || '',
        title: input.artist || '',
        artist: input.artist || '',
        outcome: 'artist_missing',
        reason: input.reason,
        reasons: [],
        trial: 'none',
        imported: false,
        deviceId: input.deviceId,
        count: 1,
        firstSeenAt: timestamp,
        lastSeenAt: timestamp,
        status: 'pending',
      });
      this.store.scheduleSave();
    } catch (error) {
      songloft.log.warn('[PendingSongs] 记录歌手失败（不影响播放）: ' + String(error));
    }
  }

  /**
   * 试听判定是网络探测，可能耗时数秒。先按 unknown 落库，结果回来再补写，
   * 这样用户打开页面时不会看到一条「空着」的记录。
   */
  private async probeTrialLater(
    id: string,
    url: string,
    duration: number | undefined,
    sourceUrl: string | undefined,
  ): Promise<void> {
    try {
      const verdict = await detectTrial(url, duration);
      if (verdict.trial === 'unknown') return;
      const record = this.store.findById(id);
      if (!record) return;
      record.trial = verdict.trial;
      if (verdict.detail) record.trialDetail = verdict.detail;
      if (!record.sourceUrl && sourceUrl) record.sourceUrl = sourceUrl;
      this.store.scheduleSave();
      songloft.log.info(`[PendingSongs] 试听判定 ${id} → ${verdict.trial}（${verdict.detail || ''}）`);
    } catch (error) {
      songloft.log.warn('[PendingSongs] 试听判定失败: ' + String(error));
    }
  }

  async list(query: PendingSongQuery = {}): Promise<{ records: PendingSongRecord[]; stats: PendingSongStats }> {
    await this.store.ensureLoaded();
    const all = this.store.all();
    const status = query.status || 'all';
    const kind = query.kind || 'all';
    const outcome = query.outcome || 'all';
    const keyword = (query.keyword || '').trim().toLowerCase();

    const records = all.filter((record) => {
      if (status !== 'all' && record.status !== status) return false;
      if (kind !== 'all' && record.kind !== kind) return false;
      if (outcome !== 'all' && record.outcome !== outcome) return false;
      if (keyword) {
        const haystack = `${record.title} ${record.artist} ${record.query}`.toLowerCase();
        if (haystack.indexOf(keyword) < 0) return false;
      }
      return true;
    });

    records.sort((a, b) => {
      const aPending = a.status === 'pending' ? 0 : 1;
      const bPending = b.status === 'pending' ? 0 : 1;
      if (aPending !== bPending) return aPending - bPending;
      if (a.count !== b.count) return b.count - a.count;
      return a.lastSeenAt < b.lastSeenAt ? 1 : a.lastSeenAt > b.lastSeenAt ? -1 : 0;
    });

    return { records, stats: this.statsFrom(all) };
  }

  private statsFrom(records: PendingSongRecord[]): PendingSongStats {
    const stats: PendingSongStats = {
      total: records.length,
      pending: 0,
      done: 0,
      ignored: 0,
      trial: 0,
      artistMissing: 0,
    };
    for (const record of records) {
      if (record.status === 'pending') stats.pending += 1;
      else if (record.status === 'done') stats.done += 1;
      else if (record.status === 'ignored') stats.ignored += 1;
      if (record.trial === 'confirmed' || record.trial === 'suspected') stats.trial += 1;
      if (record.kind === 'artist') stats.artistMissing += 1;
    }
    return stats;
  }

  async setStatus(ids: string[], status: PendingSongStatus): Promise<number> {
    await this.store.ensureLoaded();
    const changed = this.store.setStatus(ids, status);
    if (changed > 0) await this.store.flushNow();
    return changed;
  }

  async remove(id: string): Promise<boolean> {
    await this.store.ensureLoaded();
    const removed = this.store.remove(id);
    if (removed) await this.store.flushNow();
    return removed;
  }

  async clearByStatus(status: PendingSongStatus): Promise<number> {
    await this.store.ensureLoaded();
    const removed = this.store.clearByStatus(status);
    if (removed > 0) await this.store.flushNow();
    return removed;
  }

  /** 导出 CSV（带 BOM，Excel 打开中文不乱码） */
  async exportCsv(status: PendingSongStatus | 'all' = 'all'): Promise<string> {
    const { records } = await this.list({ status });
    const header = ['歌名', '歌手', '类型', '状态', '原因', '试听', '次数', '首次出现', '最后出现', '外部源', '直链', '备注'];
    const lines: string[] = [header.join(',')];
    for (const record of records) {
      lines.push([
        csvCell(record.title),
        csvCell(record.artist),
        csvCell(record.kind === 'artist' ? '歌手' : '单曲'),
        csvCell(STATUS_LABELS[record.status] || record.status),
        csvCell(OUTCOME_LABELS[record.outcome] || record.outcome),
        csvCell(TRIAL_LABELS[record.trial] || record.trial),
        csvCell(record.count),
        csvCell(formatLocalTime(record.firstSeenAt)),
        csvCell(formatLocalTime(record.lastSeenAt)),
        csvCell(record.sourceName),
        csvCell(record.sourceUrl),
        csvCell(record.trialDetail || ''),
      ].join(','));
    }
    return `\uFEFF${lines.join('\r\n')}\r\n`;
  }
}
