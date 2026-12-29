<script setup lang="ts">
// 待同步歌曲清单：语音点播没能在本地曲库播出来的歌都记在这里，供后续补歌。
// 数据全部由后端一次取回（上限 800 条），筛选和搜索都在前端做，切筛选不再打接口。

import { computed, onMounted, ref } from 'vue';
import SectionCard from '../../ui/SectionCard.vue';
import SlButton from '../../ui/SlButton.vue';
import SlInput from '../../ui/SlInput.vue';
import { del, get, hostPathPrefix, messageOf, post } from '../../api';
import { notify } from '../../store';
import type { PendingSongPayload, PendingSongRecord, PendingSongStats, PendingSongStatus } from '../../types';

type FilterKey = 'pending' | 'trial' | 'done' | 'ignored' | 'all';

const OUTCOME_TEXT: Record<string, string> = {
  external_played: '本地没有，外部源代播',
  external_failed: '本地没有，外部源播放失败',
  not_found: '本地和外部都没有',
  play_failed: '本地有但播放失败',
  artist_missing: '歌手整体缺失',
};

const records = ref<PendingSongRecord[]>([]);
const stats = ref<PendingSongStats>({ total: 0, pending: 0, done: 0, ignored: 0, trial: 0, artistMissing: 0 });
const loading = ref(false);
const filter = ref<FilterKey>('pending');
const keyword = ref('');
const csvText = ref('');

const filters: Array<{ key: FilterKey; label: string }> = [
  { key: 'pending', label: '待补充' },
  { key: 'trial', label: '试听相关' },
  { key: 'done', label: '已补充' },
  { key: 'ignored', label: '已忽略' },
  { key: 'all', label: '全部' },
];

const filtered = computed(() => {
  const key = keyword.value.trim().toLowerCase();
  return records.value.filter((item) => {
    if (filter.value === 'pending' && item.status !== 'pending') return false;
    if (filter.value === 'done' && item.status !== 'done') return false;
    if (filter.value === 'ignored' && item.status !== 'ignored') return false;
    if (filter.value === 'trial' && item.trial !== 'confirmed' && item.trial !== 'suspected') return false;
    if (key) {
      const haystack = `${item.title} ${item.artist} ${item.query}`.toLowerCase();
      if (haystack.indexOf(key) < 0) return false;
    }
    return true;
  });
});

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (isNaN(date.getTime())) return iso;
  const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
  return `${date.getMonth() + 1}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function trialText(item: PendingSongRecord): string {
  if (item.trial === 'confirmed') return '试听版';
  if (item.trial === 'suspected') return '疑似试听';
  if (item.kind === 'artist') return '歌手';
  if (item.imported) return '已进曲库';
  return '';
}

function trialClass(item: PendingSongRecord): string {
  if (item.trial === 'confirmed') return 'chip-warning';
  if (item.trial === 'suspected') return 'chip-warning';
  if (item.imported) return 'chip-success';
  return '';
}

function subtitle(item: PendingSongRecord): string {
  const parts = [OUTCOME_TEXT[item.outcome] || item.reason || '未知原因'];
  if (item.count > 1) parts.push(`${item.count} 次`);
  if (item.sourceName) parts.push(item.sourceName);
  parts.push(formatTime(item.lastSeenAt));
  return parts.join(' · ');
}

async function load(): Promise<void> {
  if (loading.value) return;
  loading.value = true;
  try {
    const data = await get<PendingSongPayload>('/pending-songs?status=all');
    records.value = data.records || [];
    stats.value = data.stats;
  } catch (error) {
    notify(messageOf(error), 'error');
  } finally {
    loading.value = false;
  }
}

async function mark(item: PendingSongRecord, status: PendingSongStatus): Promise<void> {
  try {
    await post('/pending-songs/status', { ids: [item.id], status });
    item.status = status;
    await load();
    notify(status === 'done' ? '已标记为补充完成' : status === 'ignored' ? '已忽略' : '已改回待补充', 'success');
  } catch (error) {
    notify(messageOf(error), 'error');
  }
}

async function remove(item: PendingSongRecord): Promise<void> {
  try {
    await del(`/pending-songs/${encodeURIComponent(item.id)}`);
    records.value = records.value.filter((record) => record.id !== item.id);
    stats.value = { ...stats.value, total: Math.max(0, stats.value.total - 1) };
    notify('已删除', 'success');
    await load();
  } catch (error) {
    notify(messageOf(error), 'error');
  }
}

function exportUrl(): string {
  const token = (window as any).SongloftPlugin?.getAuthToken?.() || '';
  const base = `${hostPathPrefix()}/api/v1/jsplugin/miot/pending-songs/export?status=all`;
  return token ? `${base}&access_token=${encodeURIComponent(token)}` : base;
}

async function exportCsv(): Promise<void> {
  try {
    const token = (window as any).SongloftPlugin?.getAuthToken?.() || '';
    const response = await fetch(exportUrl(), {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) throw new Error(`导出失败（HTTP ${response.status}）`);
    csvText.value = await response.text();
    notify('CSV 已生成，可复制或在新窗口下载', 'success');
  } catch (error) {
    notify(messageOf(error), 'error');
  }
}

async function copyCsv(): Promise<void> {
  try {
    await navigator.clipboard.writeText(csvText.value);
    notify('已复制到剪贴板', 'success');
  } catch {
    // WebF 下 navigator.clipboard 常不可用，退回老办法
    try {
      const textarea = document.createElement('textarea');
      textarea.value = csvText.value;
      textarea.style.position = 'absolute';
      textarea.style.left = '-9999px';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      notify('已复制到剪贴板', 'success');
    } catch {
      notify('复制失败，请手动选中文本复制', 'error');
    }
  }
}

function openDownload(): void {
  window.open(exportUrl(), '_blank', 'noopener,noreferrer');
}

onMounted(load);
</script>

<template>
  <SectionCard
    title="待同步歌曲"
    icon="queue_music"
    description="语音点播没能在本地曲库播出来的歌都会记在这里。外部源代播的、需要会员只能试听的、本地文件坏掉播不出的，都会写明原因。"
  >
    <div class="form-body">
      <div class="pending-stats">
        <span class="chip">待补充 {{ stats.pending }}</span>
        <span class="chip chip-warning">试听相关 {{ stats.trial }}</span>
        <span class="chip">歌手缺失 {{ stats.artistMissing }}</span>
        <span class="chip chip-success">已补充 {{ stats.done }}</span>
        <span class="chip">已忽略 {{ stats.ignored }}</span>
      </div>

      <div class="inline-fields pending-toolbar">
        <SlInput v-model="keyword" placeholder="搜索歌名、歌手或原话" aria-label="搜索待同步歌曲" />
        <SlButton :label="loading ? '刷新中' : '刷新'" icon="refresh" :disabled="loading" @click="load" />
        <SlButton label="导出 CSV" icon="download" variant="tonal" @click="exportCsv" />
      </div>

      <div class="pending-filters">
        <button
          v-for="item in filters"
          :key="item.key"
          class="pending-filter"
          :class="{ active: filter === item.key }"
          @click="filter = item.key"
        >{{ item.label }}</button>
      </div>

      <div v-for="item in filtered" :key="item.id" class="list-item">
        <div class="list-item-copy">
          <strong class="list-item-title">
            {{ item.title || '(未解析出歌名)' }}<span v-if="item.artist && item.kind !== 'artist'" class="pending-artist"> · {{ item.artist }}</span>
          </strong>
          <span class="list-item-subtitle">{{ subtitle(item) }}</span>
          <span v-if="item.trialDetail" class="list-item-subtitle pending-detail">{{ item.trialDetail }}</span>
        </div>
        <span v-if="trialText(item)" class="chip" :class="trialClass(item)">{{ trialText(item) }}</span>
        <SlButton
          v-if="item.status !== 'done'"
          icon="check"
          variant="icon"
          title="标记为已补充"
          @click="mark(item, 'done')"
        />
        <SlButton
          v-if="item.status !== 'ignored'"
          icon="close"
          variant="icon"
          title="忽略这一条"
          @click="mark(item, 'ignored')"
        />
        <SlButton
          v-if="item.status !== 'pending'"
          icon="refresh"
          variant="icon"
          title="改回待补充"
          @click="mark(item, 'pending')"
        />
        <SlButton icon="delete" variant="icon" title="删除" @click="remove(item)" />
      </div>

      <div v-if="!filtered.length" class="empty-state">
        {{ loading ? '正在读取…' : (filter === 'pending' ? '暂无待补充歌曲，本地曲库覆盖得不错' : '这一栏没有记录') }}
      </div>
    </div>
  </SectionCard>

  <SectionCard
    v-if="csvText"
    title="导出内容"
    icon="download"
    description="复制下面内容存成 .csv 文件，或点「新窗口下载」交给宿主下载。"
  >
    <div class="form-body">
      <textarea class="pending-csv" readonly :value="csvText" aria-label="CSV 内容"></textarea>
      <div class="field-actions">
        <SlButton label="复制" icon="check" @click="copyCsv" />
        <SlButton label="新窗口下载" icon="open_in_new" @click="openDownload" />
        <SlButton label="收起" icon="close" @click="csvText = ''" />
      </div>
    </div>
  </SectionCard>
</template>

<style scoped>
.pending-stats { display: flex; flex-wrap: wrap; gap: 8px; }
.pending-toolbar { margin-top: 12px; }
.pending-filters { display: flex; flex-wrap: wrap; gap: 6px; margin: 12px 0 4px; }
.pending-filter {
  padding: 6px 12px;
  border: 1px solid var(--md-outline-variant);
  border-radius: var(--md-radius-sm);
  background: transparent;
  color: var(--md-on-surface-variant);
  font-size: 12px;
  cursor: pointer;
}
.pending-filter.active {
  border-color: transparent;
  background: var(--md-secondary-container);
  color: var(--md-on-secondary-container);
}
.pending-artist { font-weight: 400; color: var(--md-on-surface-variant); }
.pending-detail { font-size: 11px; }
.pending-csv {
  width: 100%;
  min-height: 160px;
  padding: 10px;
  border: 1px solid var(--md-outline-variant);
  border-radius: var(--md-radius-sm);
  background: var(--md-surface-container-low);
  color: var(--md-on-surface);
  font-family: var(--font-mono, monospace);
  font-size: 12px;
  resize: vertical;
}
</style>
