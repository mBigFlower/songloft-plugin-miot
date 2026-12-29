// 待同步歌曲清单 —— 持久化层
//
// 存储走 songloft.storage，快照整体读写；写入串行 + 防抖，避免每个口令都落盘。
// 任何存储失败只记日志，绝不影响播放链路（与 memory 模块同一套约束）。

/// <reference types="@songloft/plugin-sdk" />

import type { PendingSongRecord, PendingSongSnapshot, PendingSongStatus } from './types';

export const PENDING_STORAGE_KEY = 'pending-songs:v1';

/** 写盘防抖窗口：一句口令可能连触两次记录（外部代播 + 后续失败），合并成一次 IO */
const SAVE_DEBOUNCE_MS = 800;
/** 快照上限，超出按「先淘汰已处理、再淘汰最久没出现」的顺序清理 */
const DEFAULT_MAX_RECORDS = 800;
/** 每条记录保留的历史原因条数 */
const REASON_HISTORY_LIMIT = 5;

function emptySnapshot(): PendingSongSnapshot {
  return { version: 1, records: [], updatedAt: new Date().toISOString() };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isStatus(value: unknown): value is PendingSongStatus {
  return value === 'pending' || value === 'done' || value === 'ignored';
}

/**
 * 宽容解析：旧版本/被手工改坏的字段一律按缺省值兜底，只丢弃连 id 都没有的条目。
 * 清单是辅助数据，不能因为一条脏记录就整体丢失。
 */
function normalizeRecord(value: unknown): PendingSongRecord | null {
  if (!isObject(value) || typeof value.id !== 'string' || !value.id) return null;
  const now = new Date().toISOString();
  const kind = value.kind === 'artist' ? 'artist' : 'song';
  return {
    id: value.id,
    kind,
    query: typeof value.query === 'string' ? value.query : '',
    title: typeof value.title === 'string' ? value.title : '',
    artist: typeof value.artist === 'string' ? value.artist : '',
    outcome: (typeof value.outcome === 'string' ? value.outcome : 'not_found') as PendingSongRecord['outcome'],
    reason: typeof value.reason === 'string' ? value.reason : '',
    reasons: Array.isArray(value.reasons)
      ? value.reasons.filter((item): item is string => typeof item === 'string')
      : [],
    trial: (value.trial === 'confirmed' || value.trial === 'suspected' || value.trial === 'unknown')
      ? value.trial
      : 'none',
    trialDetail: typeof value.trialDetail === 'string' ? value.trialDetail : undefined,
    imported: value.imported === true,
    sourceName: typeof value.sourceName === 'string' ? value.sourceName : undefined,
    sourceUrl: typeof value.sourceUrl === 'string' ? value.sourceUrl : undefined,
    durationSec: typeof value.durationSec === 'number' ? value.durationSec : undefined,
    deviceId: typeof value.deviceId === 'string' ? value.deviceId : undefined,
    count: typeof value.count === 'number' && value.count > 0 ? Math.floor(value.count) : 1,
    firstSeenAt: typeof value.firstSeenAt === 'string' ? value.firstSeenAt : now,
    lastSeenAt: typeof value.lastSeenAt === 'string' ? value.lastSeenAt : now,
    status: isStatus(value.status) ? value.status : 'pending',
  };
}

function parseSnapshot(raw: unknown): PendingSongSnapshot | null {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isObject(parsed) || !Array.isArray(parsed.records)) return null;

  const records: PendingSongRecord[] = [];
  for (const item of parsed.records) {
    const record = normalizeRecord(item);
    if (record) records.push(record);
  }
  return {
    version: 1,
    records,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
  };
}

export class PendingSongStore {
  private snapshot: PendingSongSnapshot | null = null;
  private loadPromise: Promise<void> | null = null;
  private saveTimer: unknown = null;
  private saving = false;
  private dirty = false;
  private maxRecords = DEFAULT_MAX_RECORDS;

  setMaxRecords(limit: number): void {
    if (typeof limit === 'number' && limit > 0) this.maxRecords = Math.floor(limit);
  }

  async ensureLoaded(): Promise<void> {
    if (this.snapshot) return;
    if (!this.loadPromise) this.loadPromise = this.doLoad();
    await this.loadPromise;
  }

  private async doLoad(): Promise<void> {
    let loaded: PendingSongSnapshot | null = null;
    try {
      const raw = await songloft.storage.get(PENDING_STORAGE_KEY);
      if (raw !== null && raw !== undefined && raw !== '') {
        loaded = parseSnapshot(raw);
        if (!loaded) {
          songloft.log.warn('[PendingSongs] 快照格式异常，已重置为空清单（原数据保留在存储键中）');
        }
      }
    } catch (error) {
      songloft.log.warn('[PendingSongs] 读取清单失败，本次按空清单处理: ' + String(error));
    }
    this.snapshot = loaded || emptySnapshot();
  }

  /** 只读访问：调用前必须 ensureLoaded() */
  all(): PendingSongRecord[] {
    return this.snapshot ? this.snapshot.records : [];
  }

  findById(id: string): PendingSongRecord | undefined {
    if (!this.snapshot) return undefined;
    for (const record of this.snapshot.records) {
      if (record.id === id) return record;
    }
    return undefined;
  }

  /** 新增或更新一条，返回是否为新记录 */
  upsert(record: PendingSongRecord, reasonHistoryLimit = REASON_HISTORY_LIMIT): boolean {
    if (!this.snapshot) this.snapshot = emptySnapshot();
    const existing = this.findById(record.id);
    if (existing) {
      existing.count += record.count > 0 ? record.count : 1;
      existing.lastSeenAt = record.lastSeenAt;
      existing.outcome = record.outcome;
      existing.reason = record.reason;
      existing.trial = record.trial;
      if (record.trialDetail) existing.trialDetail = record.trialDetail;
      if (record.sourceName) existing.sourceName = record.sourceName;
      if (record.sourceUrl) existing.sourceUrl = record.sourceUrl;
      if (typeof record.durationSec === 'number') existing.durationSec = record.durationSec;
      if (record.deviceId) existing.deviceId = record.deviceId;
      // 自动导入过的痕迹一旦为真就不再抹掉：用户需要知道「这条其实已经进库了」
      existing.imported = existing.imported || record.imported;
      // 歌名/歌手以最新一次为准（AI 解析可能逐步变准）
      if (record.title) existing.title = record.title;
      if (record.artist) existing.artist = record.artist;
      if (record.query) existing.query = record.query;

      const reasons = existing.reasons || [];
      if (record.reason && reasons.indexOf(record.reason) < 0) reasons.push(record.reason);
      while (reasons.length > reasonHistoryLimit) reasons.shift();
      existing.reasons = reasons;

      // 标过「已补充」的歌又缺了 → 说明补的版本不对或没补上，重新回到待办；
      // 「已忽略」保持忽略，尊重用户明确表达过的「不想管」。
      if (existing.status === 'done') existing.status = 'pending';
      return false;
    }

    const reasons = record.reasons && record.reasons.length ? record.reasons : (record.reason ? [record.reason] : []);
    this.snapshot.records.push({ ...record, reasons });
    this.enforceLimit();
    return true;
  }

  remove(id: string): boolean {
    if (!this.snapshot) return false;
    const before = this.snapshot.records.length;
    this.snapshot.records = this.snapshot.records.filter((record) => record.id !== id);
    return this.snapshot.records.length !== before;
  }

  setStatus(ids: string[], status: PendingSongStatus): number {
    if (!this.snapshot) return 0;
    const targets = new Set(ids);
    let changed = 0;
    for (const record of this.snapshot.records) {
      if (targets.has(record.id) && record.status !== status) {
        record.status = status;
        changed += 1;
      }
    }
    return changed;
  }

  clearByStatus(status: PendingSongStatus): number {
    if (!this.snapshot) return 0;
    const before = this.snapshot.records.length;
    this.snapshot.records = this.snapshot.records.filter((record) => record.status !== status);
    return before - this.snapshot.records.length;
  }

  /**
   * 超出上限时先删「已补充/已忽略」，再按最后出现时间删最旧的。
   * 待办里最久没被触发的那条最可能是误记或已经不重要。
   */
  private enforceLimit(): void {
    if (!this.snapshot) return;
    const overflow = this.snapshot.records.length - this.maxRecords;
    if (overflow <= 0) return;

    const records = this.snapshot.records.slice();
    records.sort((a, b) => {
      const aDone = a.status === 'pending' ? 1 : 0;
      const bDone = b.status === 'pending' ? 1 : 0;
      if (aDone !== bDone) return aDone - bDone;
      return a.lastSeenAt < b.lastSeenAt ? -1 : a.lastSeenAt > b.lastSeenAt ? 1 : 0;
    });
    const drop = new Set<string>();
    for (let i = 0; i < overflow && i < records.length; i++) drop.add(records[i].id);
    this.snapshot.records = this.snapshot.records.filter((record) => !drop.has(record.id));
  }

  scheduleSave(): void {
    if (this.saveTimer !== null) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flush();
    }, SAVE_DEBOUNCE_MS);
  }

  /** 立即落盘（改状态/删除后调用，避免页面刷新丢掉操作） */
  async flushNow(): Promise<void> {
    if (this.saveTimer !== null) {
      try {
        clearTimeout(this.saveTimer as any);
      } catch {
        // 个别运行时没有 clearTimeout；定时器到点后 flush 会因快照已保存而无害重跑一次
      }
      this.saveTimer = null;
    }
    await this.flush();
  }

  private async flush(): Promise<void> {
    if (!this.snapshot) return;
    if (this.saving) {
      this.dirty = true;
      return;
    }
    this.saving = true;
    this.dirty = false;
    this.snapshot.updatedAt = new Date().toISOString();
    try {
      await songloft.storage.set(PENDING_STORAGE_KEY, JSON.stringify(this.snapshot));
    } catch (error) {
      songloft.log.warn('[PendingSongs] 保存清单失败（不影响播放）: ' + String(error));
    } finally {
      this.saving = false;
      if (this.dirty) this.scheduleSave();
    }
  }
}
