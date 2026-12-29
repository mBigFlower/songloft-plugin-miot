// 待同步歌曲清单：语音点播没能在本地曲库播出来的歌都记在这里，供后续补歌。
// 数据由后端一次取回（上限 800 条），筛选和搜索都在前端做，切筛选不再请求接口。

import {
  displayText,
  usePageState,
  NativeView,
  classes,
  renderItems,
} from '../../page-state';
import { computed, onMounted, ref, watch } from '../../page-state';
import { get, post, del } from '../../api';
import { messageOf, notify } from '../../store';
import type {
  PendingSongPayload,
  PendingSongRecord,
  PendingSongStats,
  PendingSongStatus,
} from '../../types';
import SectionCard from '../../ui/SectionCard.tsx';
import SlButton from '../../ui/SlButton.tsx';
import SlInput from '../../ui/SlInput.tsx';
import SlTextArea from '../../ui/SlTextArea.tsx';
import SlEmptyState from '../../ui/SlEmptyState.tsx';

type FilterKey = 'pending' | 'trial' | 'done' | 'ignored' | 'all';

const OUTCOME_TEXT: Record<string, string> = {
  external_played: '本地没有，外部源代播',
  external_failed: '本地没有，外部源播放失败',
  not_found: '本地和外部都没有',
  play_failed: '本地有但播放失败',
  artist_missing: '歌手整体缺失',
};

const FILTERS: Array<{ key: FilterKey; label: string }> = [
  { key: 'pending', label: '待补充' },
  { key: 'trial', label: '试听相关' },
  { key: 'done', label: '已补充' },
  { key: 'ignored', label: '已忽略' },
  { key: 'all', label: '全部' },
];

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (isNaN(date.getTime())) return iso;
  const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
  return `${date.getMonth() + 1}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const pageState = {
  name: 'PendingSettings',
  createState(input: any, {}: any) {
    const records = ref<PendingSongRecord[]>([]);
    const stats = ref<PendingSongStats>({
      total: 0,
      pending: 0,
      done: 0,
      ignored: 0,
      trial: 0,
      artistMissing: 0,
    });
    const loading = ref(false);
    const filter = ref<FilterKey>('pending');
    const keyword = ref('');
    const csvText = ref('');

    const filtered = computed(() => {
      const key = keyword.value.trim().toLowerCase();
      const list = records.value || [];
      return list.filter((item) => {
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

    function trialText(item: PendingSongRecord): string {
      if (item.trial === 'confirmed') return '试听版';
      if (item.trial === 'suspected') return '疑似试听';
      if (item.kind === 'artist') return '歌手';
      if (item.imported) return '已进曲库';
      return '';
    }

    function trialClass(item: PendingSongRecord): string {
      if (item.trial === 'confirmed' || item.trial === 'suspected') return 'warning';
      if (item.imported) return 'success';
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
        notify(
          status === 'done' ? '已标记为补充完成' : status === 'ignored' ? '已忽略' : '已改回待补充',
          'success',
        );
        await load();
      } catch (error) {
        notify(messageOf(error), 'error');
      }
    }

    async function remove(item: PendingSongRecord): Promise<void> {
      try {
        await del(`/pending-songs/${encodeURIComponent(item.id)}`);
        notify('已删除', 'success');
        await load();
      } catch (error) {
        notify(messageOf(error), 'error');
      }
    }

    async function exportCsv(): Promise<void> {
      try {
        const data = await get<{ filename: string; csv: string }>(
          '/pending-songs/export?format=json&status=all',
        );
        csvText.value = data.csv || '';
        notify('CSV 已生成，可复制下方内容', 'success');
      } catch (error) {
        notify(messageOf(error), 'error');
      }
    }

    onMounted(() => {
      void load();
    });
    watch(
      () => input.active,
      (active) => {
        if (active !== false) void load();
      },
    );

    const bindings = {
      records,
      stats,
      loading,
      filter,
      keyword,
      csvText,
      filtered,
      trialText,
      trialClass,
      subtitle,
      load,
      mark,
      remove,
      exportCsv,
      SectionCard,
      SlButton,
      SlInput,
      SlTextArea,
      SlEmptyState,
    };
    return bindings;
  },
};

export default function PendingSettings(props: any) {
  const vm = usePageState(pageState, props);
  return (
    <>
      <SectionCard
        title="待同步歌曲"
        icon="queue_music"
        description="语音点播没能在本地曲库播出来的歌都会记在这里。外部源代播的、需要会员只能试听的、本地文件坏掉播不出的，都会写明原因。"
      >
        <NativeView className="form-body">
          <NativeView className="pending-stats">
            <text className="chip">待补充 {displayText(vm.stats.pending)}</text>
            <text className="chip warning">试听相关 {displayText(vm.stats.trial)}</text>
            <text className="chip">歌手缺失 {displayText(vm.stats.artistMissing)}</text>
            <text className="chip success">已补充 {displayText(vm.stats.done)}</text>
            <text className="chip">已忽略 {displayText(vm.stats.ignored)}</text>
          </NativeView>

          <NativeView className="inline-fields pending-toolbar">
            <SlInput
              modelValue={vm.keyword}
              onUpdateModelValue={($event: any) => {
                vm.keyword = $event;
              }}
              placeholder="搜索歌名、歌手或原话"
              aria-label="搜索待同步歌曲"
            ></SlInput>
            <SlButton
              label={vm.loading ? '刷新中' : '刷新'}
              icon="refresh"
              disabled={vm.loading}
              onClick={() => {
                void vm.load();
              }}
            ></SlButton>
            <SlButton
              label="导出 CSV"
              icon="download"
              onClick={() => {
                void vm.exportCsv();
              }}
            ></SlButton>
          </NativeView>

          <NativeView className="pending-filters">
            {renderItems(FILTERS, (item: { key: FilterKey; label: string }) => (
              <NativeView
                key={item.key}
                className={classes([
                  'chip',
                  'pending-filter',
                  vm.filter === item.key && 'success',
                ])}
                bindtap={() => {
                  vm.filter = item.key;
                }}
              >
                <text>{displayText(item.label)}</text>
              </NativeView>
            ))}
          </NativeView>

          {renderItems(vm.filtered, (item: PendingSongRecord) => (
            <NativeView key={item.id} className="list-item">
              <NativeView className="list-item-copy">
                <NativeView className="list-item-title">
                  <text>
                    {displayText(item.title || '(未解析出歌名)')}
                    {item.artist && item.kind !== 'artist'
                      ? ` · ${item.artist}`
                      : ''}
                  </text>
                </NativeView>
                <NativeView className="list-item-subtitle">
                  <text>{displayText(vm.subtitle(item))}</text>
                </NativeView>
                {item.trialDetail ? (
                  <NativeView className="list-item-subtitle">
                    <text>{displayText(item.trialDetail)}</text>
                  </NativeView>
                ) : null}
              </NativeView>
              {vm.trialText(item) ? (
                <text className={classes(['chip', vm.trialClass(item)])}>
                  {displayText(vm.trialText(item))}
                </text>
              ) : null}
              {item.status !== 'done' ? (
                <SlButton
                  icon="check"
                  variant="icon"
                  title="标记为已补充"
                  aria-label="标记为已补充"
                  onClick={() => {
                    void vm.mark(item, 'done');
                  }}
                ></SlButton>
              ) : null}
              {item.status !== 'ignored' ? (
                <SlButton
                  icon="close"
                  variant="icon"
                  title="忽略这一条"
                  aria-label="忽略这一条"
                  onClick={() => {
                    void vm.mark(item, 'ignored');
                  }}
                ></SlButton>
              ) : null}
              {item.status !== 'pending' ? (
                <SlButton
                  icon="refresh"
                  variant="icon"
                  title="改回待补充"
                  aria-label="改回待补充"
                  onClick={() => {
                    void vm.mark(item, 'pending');
                  }}
                ></SlButton>
              ) : null}
              <SlButton
                icon="delete"
                variant="icon"
                title="删除"
                aria-label="删除"
                onClick={() => {
                  void vm.remove(item);
                }}
              ></SlButton>
            </NativeView>
          ))}

          {!vm.filtered.length ? (
            <SlEmptyState
              compact
              icon="queue_music"
              title={vm.loading ? '正在读取…' : vm.filter === 'pending' ? '暂无待补充歌曲' : '这一栏没有记录'}
              description={
                vm.loading
                  ? ''
                  : vm.filter === 'pending'
                    ? '语音点播没能在本地播出来的歌会出现在这里。'
                    : ''
              }
            ></SlEmptyState>
          ) : null}
        </NativeView>
      </SectionCard>

      {vm.csvText ? (
        <SectionCard
          title="导出内容"
          icon="download"
          description="复制下面内容存成 .csv 文件即可导入或整理。"
        >
          <NativeView className="form-body">
            <SlTextArea
              modelValue={vm.csvText}
              maxlength={20000}
              aria-label="CSV 内容"
            ></SlTextArea>
            <NativeView className="field-actions">
              <SlButton
                label="收起"
                icon="close"
                onClick={() => {
                  vm.csvText = '';
                }}
              ></SlButton>
            </NativeView>
          </NativeView>
        </SectionCard>
      ) : null}
    </>
  );
}
