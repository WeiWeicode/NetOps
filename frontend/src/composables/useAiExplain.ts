/**
 * AI 解讀的狀態與串流(docs/API.md §10.3):AC4 時段明細「AI 解讀這個時段」、分析儀表板「AI 摘要本期異常」;
 *   AC5 威脅「AI 說明這個威脅與處理建議」、熱力圖「AI 指出異常格」(anomalyChips:異常時段按鈕);AC6 安全事件頁「AI 摘要安全事件」。
 *   POST /api/netops/ai/explanations(SSE);後端依參數自己取資料,畫面只送條件(不送統計)
 *   phase:idle → preparing(取資料 / 等時段明細工作)→ thinking → writing → done;error 保留已收到的內容並標示不完整
 *   換了條件(key 改變)時清掉舊的回答;元件卸載時中斷串流
 */
import { computed, getCurrentScope, onScopeDispose, ref, shallowRef } from 'vue';
import { ai, AiStreamError, type ExplainCell, type ExplainEventType, type ExplainInput, type ExplainMeta } from '@/api/ai';
import { ApiError, describeError } from '@/api/gateway';

export type ExplainPhase = 'idle' | 'preparing' | 'thinking' | 'writing' | 'done' | 'error';

/** 條件的比對鍵(同條件才沿用回答) */
export const explainKey = (input: ExplainInput | null) => (input ? JSON.stringify([input.kind, input.params]) : '');

/** meta → 要提示使用者的資料限制(資料不完整要明確標示,AGENT.md §5) */
export function explainNotices(m: ExplainMeta | null): { tone: 'warning' | 'info'; text: string }[] {
  if (!m) return [];
  const out: { tone: 'warning' | 'info'; text: string }[] = [];
  if (m.kind === 'events') return [...eventNotices(m), ...common(m)];
  if (m.kind === 'pa-policy') {
    // PR-5:規則快照過期、含無法精準比對條件的規則(結果只能人工確認)
    if (m.stale) out.push({ tone: 'warning', text: '規則快照超過 2 小時沒有更新,AI 看到的可能不是 PA 上的最新規則' });
    if (m.imprecise) out.push({ tone: 'info', text: `${m.imprecise} 條規則含應用群組 / 動態位址群組 / FQDN / 使用者 / negate 等條件,相關判斷需人工確認` });
    if (m.clipped) out.push({ tone: 'info', text: '檢查項目較多,只送前面(依嚴重度)的部分給 AI' });
    return out;
  }
  if (m.kind === 'pa-signature') {
    // TS-3:特徵碼快照過期、索引重建、歷史不足 since、高危超過 50 筆截斷、ClickHouse / 規則覆蓋不可用
    if (m.stale) out.push({ tone: 'warning', text: '威脅特徵碼快照超過 2 小時沒有更新,AI 看到的可能不是 PA 上的最新內容版本' });
    if (m.rebuilt) out.push({ tone: 'warning', text: '本期間有版本因精簡索引遺失或損壞而重建,該版差異無法計算' });
    if (m.since) out.push({ tone: 'info', text: `自 ${m.since} 起統計(歷史不足 ${m.days ?? 30} 天)` });
    if (m.truncatedSignatures) {
      out.push({
        tone: 'info',
        text: `新增高危特徵共 ${(m.totalHighRiskNew ?? 0).toLocaleString()} 筆,依有命中優先與嚴重度僅送前 ${(m.sentSignatures ?? 50).toLocaleString()} 筆給 AI`,
      });
    }
    if (m.hitsAvailable === false) out.push({ tone: 'warning', text: 'ClickHouse 暫時無法連線,本次未取得命中比對統計' });
    if (m.appsAvailable === false) out.push({ tone: 'info', text: 'ClickHouse 暫時無法連線,本次未取得近 30 天本環境 App 統計' });
    if (m.coverageAvailable === false) out.push({ tone: 'info', text: '尚未取得 PA 安全規則快照,本次未包含規則覆蓋缺口統計' });
    if (m.clipped) out.push({ tone: 'info', text: '統計資料過長,後面部分已省略' });
    return out;
  }
  if (m.kind === 'ad-insight') {
    if (m.partial) {
      out.push({
        tone: 'warning',
        text: m.rawFrom
          ? `資料不完整:排行與明細只含原始事件保留期限內(${m.rawFrom.slice(0, 10)} 起)的資料,之前的部分沒有資料`
          : '資料不完整:部分期間早於 AD 原始事件保留期限',
      });
    }
    if (m.prev === false) out.push({ tone: 'info', text: '前一期資料不足,這次不和前一期比較' });
    return [...out, ...common(m)];
  }
  if (m.kind === 'ad-account') {
    const rawClipped = Boolean(m.rawFrom && m.from && m.rawFrom.slice(0, 10) > m.from);
    if (rawClipped) {
      out.push({
        tone: 'warning',
        text: `資料不完整:只含原始事件保留期限內(${m.rawFrom!.slice(0, 10)} 起)的資料,之前的部分沒有資料`,
      });
    }
    if (m.truncated) {
      out.push({
        tone: 'warning',
        text: m.countsLowerBound
          ? '事件數量超過上限,時間分布與來源僅依最近事件計算,總次數僅為下限(實際可能更多)'
          : '事件數量超過上限,時間分布與來源僅依最近事件計算',
      });
    }
    if (m.partial && !rawClipped && !m.truncated) {
      out.push({
        tone: 'warning',
        text: m.rawFrom ? `資料不完整(僅含 ${m.rawFrom.slice(0, 10)} 起的原始事件)` : '資料不完整,AI 看到的數量可能少於實際',
      });
    }
    return [...out, ...common(m)];
  }
  if (m.kind === 'ad-slice') {
    if (m.partial) out.push({ tone: 'warning', text: '此時段資料不完整,AI 看到的數量可能少於實際' });
    return [...out, ...common(m)];
  }
  if (m.kind === 'vpn') {
    if (m.partial) out.push({ tone: 'warning', text: '查詢期間包含未定案、缺漏或無原始資料的日期,AI 看到的統計可能不完整' });
    if (m.totalFailures === 0) out.push({ tone: 'info', text: '這段期間沒有 VPN 登入失敗紀錄' });
    return [...out, ...common(m)];
  }
  if (m.kind === 'nas-insight' || m.kind === 'nas-finding') {
    if (m.partial || m.dataComplete === false) out.push({ tone: 'warning', text: '資料不完整，AI 看到的統計可能涵蓋部分時段或缺少部分關聯來源' });
    return [...out, ...common(m)];
  }
  if (m.partial) out.push({ tone: 'warning', text: '資料落在已知缺口內(FTP 對帳發現少資料),AI 看到的數量可能少於實際' });
  else if (m.gapsKnown === false) out.push({ tone: 'info', text: '這段資料尚未完成每日 FTP 對帳檢查' });
  if (m.kind === 'insight' && m.prev === false) out.push({ tone: 'info', text: '前一期資料不足,這次不和前一期比較' });
  if (m.kind === 'threat' && m.skipped) out.push({ tone: 'warning', text: `${fmtStart(m.skipped.from)} ~ ${fmtStart(m.skipped.to)} 超過威脅 log 保留期限,沒有查(不代表沒有發生)` });
  if (m.kind === 'threat' && m.count === 0) out.push({ tone: 'info', text: '這段期間沒有這個威脅的紀錄' });
  if (m.kind === 'heatmap' && m.nulls) out.push({ tone: 'info', text: `有 ${m.nulls.toLocaleString()} 格沒有資料(不是 0),沒有算進統計` });
  return [...out, ...common(m)];
}
function common(m: ExplainMeta) {
  const out: { tone: 'warning' | 'info'; text: string }[] = [];
  if (m.clipped) out.push({ tone: 'info', text: '排行較多,只送前面的部分給 AI' });
  if (m.vectorError) out.push({ tone: 'info', text: '知識庫語意搜尋失敗,筆記改用關鍵字比對' });
  return out;
}

/** AC6 安全事件的類型名稱(同安全事件頁) */
export const EVENT_TYPE_LABELS: Record<ExplainEventType['type'], string> = { threat: '威脅', url: 'URL 過濾', data: '資料過濾', wildfire: 'WildFire' };
/** AC6:四類各自的資料限制(安全事件沒有 FTP 對帳缺口,不提示對帳) */
function eventNotices(m: ExplainMeta) {
  const out: { tone: 'warning' | 'info'; text: string }[] = [];
  const names = (f: (t: ExplainEventType) => boolean) => (m.types ?? []).filter(f).map((t) => EVENT_TYPE_LABELS[t.type] ?? t.type);
  const partial = names((t) => t.partial);
  const empty = names((t) => t.empty);
  if (partial.length) out.push({ tone: 'warning', text: `${partial.join('、')} 的統計不完整(期間早於最早的資料或統計還沒建好),AI 看到的數量可能少於實際` });
  if (empty.length) out.push({ tone: 'info', text: `${empty.join('、')} 這段期間沒有資料(還沒收到這類 log 或超過保留期限),不代表沒有發生` });
  return out;
}

/** ISO +08:00 → 'yyyy/MM/dd HH:mm'(和送 AI 的資料寫法相同,回答提到的時段才比對得到) */
const fmtStart = (iso: string) => iso.slice(0, 16).replace(/-/g, '/').replace('T', ' ');

export interface AnomalyChip extends ExplainCell {
  /** 開始時間:yyyy/MM/dd HH:mm(年視圖 yyyy/MM/dd) */
  start: string;
  /** 按鈕文字 */
  label: string;
  /** AI 回答有提到這個時段 */
  mentioned: boolean;
}

/**
 * AC5 熱力圖:meta.cells → 異常時段按鈕(點了開時段明細,再用 AC4 的時段解讀)。
 * 回答有提到的時段排前面(其餘照系統挑選的順序);只比對開始時間的文字,不解析 AI 的回答
 */
export function anomalyChips(m: ExplainMeta | null, text: string): AnomalyChip[] {
  if (m?.kind !== 'heatmap' || !m.cells?.length) return [];
  const year = m.granularity === 'year';
  const chips = m.cells.map((c) => {
    const start = year ? fmtStart(c.t).slice(0, 10) : fmtStart(c.t);
    const label = year ? start : `${start}–${fmtStart(c.end).slice(11)}`;
    return { ...c, start, label, mentioned: !!text && text.includes(start) };
  });
  return [...chips.filter((c) => c.mentioned), ...chips.filter((c) => !c.mentioned)];
}

/** PA 安全規則判讀(kind pa-policy)回答後的驗證標註(後端 verify 事件;2026-11-19 驗收 AI 幻覺) */
export interface AiFlag {
  /** unknown:引用的 #編號 不在送出的資料內;mismatch:這條規則不在程式檢查的這一類;user:資料沒有標它有使用者條件 */
  kind: 'unknown' | 'mismatch' | 'user';
  position: number;
  /** mismatch 時回答講的檢查類別(CHECK_LABELS 的 key) */
  code?: string;
  /** mismatch 時程式檢查對這條規則列出的類別 */
  actual?: string[];
  /** 簡短原因,例「#135:AI 歸為遮蔽,程式檢查為過寬規則位置過前」 */
  reason: string;
}
export const AI_FLAG_LABELS: Record<AiFlag['kind'], string> = {
  unknown: '資料中沒有這條規則',
  mismatch: '程式檢查沒有把這條規則列在這一類',
  user: '資料沒有標示這條規則有使用者條件',
};

/** AI 解讀錯誤訊息(400 / 404 NETOPS_AD_NO_DATA / 409 NETOPS_AI_DISABLED / 429 Retry-After / 503 一律附 requestId) */
export function describeExplainError(err: unknown, kind?: ExplainInput['kind']): string {
  if (err instanceof AiStreamError) return err.message;
  if (err instanceof ApiError) {
    const reqId = err.requestId ? `(requestId ${err.requestId.slice(0, 12)})` : '';
    // NS-9 單獨部署尚未含 NS-10 AI 後端時，POST /ai/explanations 對 nas-* kind 回 400 VALIDATION_FAILED 或 404 ROUTE_NOT_FOUND
    if ((kind === 'nas-insight' || kind === 'nas-finding') && ((err.status === 400 && err.code === 'VALIDATION_FAILED') || err.code === 'ROUTE_NOT_FOUND' || err.status === 501)) {
      return `AI 功能尚未提供${reqId}`;
    }
    if (err.code === 'NETOPS_AD_NO_DATA') return `這段期間沒有登入失敗或鎖定${reqId}`;
    if (err.code === 'NETOPS_AI_DISABLED') return `${err.message || '尚未設定 AI 服務,無法使用 AI 功能'}${reqId}`;
    if (err.status === 429 || err.code === 'NETOPS_INSIGHT_BUSY' || err.code === 'NETOPS_STREAM_BUSY') {
      const retrySec = Math.max(0, Math.ceil(Number((err.details as { retryAfter?: number } | undefined)?.retryAfter) || 0));
      const base = err.message || '目前 AI 查詢較多';
      if (retrySec > 0 && !base.includes(`${retrySec} 秒`) && !base.includes(`${retrySec}秒`)) {
        return `${base},請 ${retrySec} 秒後再試${reqId}`;
      }
      return `${base}${reqId}`;
    }
    return describeError(err);
  }
  return describeError(err);
}

export function useAiExplain() {
  const phase = ref<ExplainPhase>('idle');
  const text = ref('');
  const error = ref('');
  const meta = shallowRef<ExplainMeta | null>(null);
  const thinkingChars = ref(0);
  const truncated = ref(false);
  /** pa-policy 判讀的驗證標註;null = 沒有驗證(其他 kind,或回答未完成) */
  const flags = shallowRef<AiFlag[] | null>(null);
  /** 正在等時段明細查完(scan waiting) */
  const waiting = ref(false);
  const elapsed = ref(0);
  /** 目前回答對應的條件 */
  const answeredKey = ref('');
  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** 每次 start / reset 加一:被 reset 中斷的舊回答不再改狀態 */
  let runId = 0;

  const running = computed(() => phase.value === 'preparing' || phase.value === 'thinking' || phase.value === 'writing');
  const statusText = computed(() => {
    if (phase.value === 'preparing') return waiting.value ? '時段明細還在查詢,查完後交給 AI...' : '整理統計、等待 AI 回應...';
    if (phase.value === 'thinking') return `AI 思考中...(已思考 ${thinkingChars.value.toLocaleString()} 字)`;
    if (phase.value === 'writing') return 'AI 撰寫中...';
    return '';
  });
  const notices = computed(() => explainNotices(meta.value));

  /** 清掉回答;進行中的回答一併中斷(換了條件時用) */
  function reset() {
    runId++;
    controller?.abort();
    controller = null;
    clearInterval(timer);
    timer = undefined;
    phase.value = 'idle';
    text.value = '';
    error.value = '';
    meta.value = null;
    thinkingChars.value = 0;
    truncated.value = false;
    flags.value = null;
    waiting.value = false;
    elapsed.value = 0;
    answeredKey.value = '';
  }

  async function start(input: ExplainInput, opts: { think?: boolean } = {}) {
    if (running.value) return;
    reset();
    const id = ++runId;
    const live = () => id === runId;
    answeredKey.value = explainKey(input);
    phase.value = 'preparing';
    const ctl = new AbortController();
    controller = ctl;
    const t0 = Date.now();
    timer = setInterval(() => (elapsed.value = Math.round((Date.now() - t0) / 1000)), 1000);
    try {
      await ai.explain(
        { ...input, think: opts.think === true },
        (e) => {
          if (!live()) return;
          const p = (e.data ?? {}) as Record<string, unknown>;
          if (e.event === 'meta') {
            meta.value = p as unknown as ExplainMeta;
            waiting.value = false;
          } else if (e.event === 'scan') waiting.value = p.waiting === true;
          else if (e.event === 'thinking') {
            phase.value = 'thinking';
            thinkingChars.value = Number(p.chars) || 0;
          } else if (e.event === 'content') {
            phase.value = 'writing';
            text.value += String(p.text ?? '');
          } else if (e.event === 'verify') flags.value = Array.isArray(p.flags) ? (p.flags as AiFlag[]) : [];
          else if (e.event === 'done') truncated.value = p.truncated === true;
        },
        ctl.signal,
      );
      if (!live()) return;
      phase.value = text.value ? 'done' : 'error';
      if (!text.value) error.value = 'AI 沒有產生內容,請再試一次';
    } catch (err) {
      if (!live()) return;
      if ((err as Error).name === 'AbortError') {
        phase.value = text.value ? 'done' : 'idle';
        if (text.value) error.value = '已停止,回答不完整';
      } else {
        // 連線中斷(沒有收到 done)時保留已收到的內容,並標示不完整
        if (text.value) truncated.value = true;
        phase.value = 'error';
        error.value = describeExplainError(err, input.kind);
      }
    } finally {
      if (live()) {
        clearInterval(timer);
        timer = undefined;
        controller = null;
        waiting.value = false;
      }
    }
  }

  const stop = () => controller?.abort();
  if (getCurrentScope())
    onScopeDispose(() => {
      runId++;
      stop();
      clearInterval(timer);
    });

  return { phase, text, error, meta, thinkingChars, truncated, flags, waiting, elapsed, running, statusText, notices, answeredKey, start, stop, reset };
}
