// 待同步歌曲清单 —— 数据模型
//
// 用途：语音点播时只要没能在本地曲库播出，就把这次失败记下来，形成一份
// 「本地没有、值得补进曲库」的清单。本地是否命中由 VoiceEngine 判定，
// 本模块只负责持久化与展示，不参与播放决策。

/** 记录类型：单曲 / 歌手整体 */
export type PendingSongKind = 'song' | 'artist';

/**
 * 记录原因。每次记录都必须写明是哪一种，页面按它分类展示。
 */
export type PendingSongOutcome =
  /** 本地没有，外部搜索源搜到并播放成功（可能推的是会员试听版） */
  | 'external_played'
  /** 本地没有，外部源搜到了但播放失败（直链失效、体检不通过等） */
  | 'external_failed'
  /** 本地没有，外部也没有 → 彻底搜不到 */
  | 'not_found'
  /** 本地命中（歌单或独立远程单曲），但推流/播放失败 */
  | 'play_failed'
  /** 歌手整体缺失：本地一首该歌手的歌都没有 */
  | 'artist_missing';

/**
 * 会员试听版判定。
 * - confirmed：URL 特征或字节数确认只有一小段
 * - suspected：只有时长偏短这一个证据
 * - unknown：无法判断（例如小爱自己接着播的、或非直链由插件代理解析的）
 * - none：不是试听（已确认是完整曲目，或压根没有可判断的流）
 */
export type PendingSongTrial = 'confirmed' | 'suspected' | 'unknown' | 'none';

/** 用户处理状态 */
export type PendingSongStatus = 'pending' | 'done' | 'ignored';

export interface PendingSongRecord {
  /** 去重键：song:<规范化歌名>|<规范化歌手> 或 artist:<规范化歌手> */
  id: string;
  kind: PendingSongKind;
  /** 触发这次记录的原话/口令参数，方便回查 AI 有没有解析错 */
  query: string;
  /** 歌名，歌手缺失记录时为歌手名 */
  title: string;
  artist: string;
  outcome: PendingSongOutcome;
  /** 可读原因，直接展示给用户 */
  reason: string;
  /** 历史原因去重保留最近若干条，用于看同一首歌失败方式的变化 */
  reasons: string[];
  trial: PendingSongTrial;
  /** 试听判定的依据说明，例如「实测 512KB / 声明 243 秒」 */
  trialDetail?: string;
  /** 外部播放后是否已被自动写入曲库（开启导入时才会） */
  imported: boolean;
  /** 命中的外部源名称 */
  sourceName?: string;
  /** 外部直链，会过期，仅作补歌线索 */
  sourceUrl?: string;
  /** 声明时长（秒，已归一化），便于人工核对 */
  durationSec?: number;
  deviceId?: string;
  count: number;
  firstSeenAt: string;
  lastSeenAt: string;
  status: PendingSongStatus;
}

export interface PendingSongSnapshot {
  version: 1;
  records: PendingSongRecord[];
  updatedAt: string;
}

/** 记录一条失败的入参（由 VoiceEngine 组装） */
export interface RecordPendingSongInput {
  query: string;
  title: string;
  artist?: string;
  outcome: PendingSongOutcome;
  reason: string;
  trial?: PendingSongTrial;
  trialDetail?: string;
  imported?: boolean;
  sourceName?: string;
  sourceUrl?: string;
  durationSec?: number;
  deviceId?: string;
}

/** 记录一位缺失歌手的入参 */
export interface RecordPendingArtistInput {
  query: string;
  artist: string;
  reason: string;
  deviceId?: string;
}

export interface PendingSongQuery {
  status?: PendingSongStatus | 'all';
  kind?: PendingSongKind | 'all';
  outcome?: PendingSongOutcome | 'all';
  keyword?: string;
}

export interface PendingSongStats {
  total: number;
  pending: number;
  done: number;
  ignored: number;
  trial: number;
  artistMissing: number;
}
