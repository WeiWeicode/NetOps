/**
 * SmartIT P2: AI Windows 更新建議(K3;docs/GEMINI-PROMPT-SMARTIT-P1-P11.md §6.1):
 *   - 按按鈕觸發背景產生,立即回應 202,前端輪詢狀態;同時只允許一個產生中工作
 *   - 送給 AI 的內容**僅含彙總統計**(狀態台數、OS 分布、失敗 Top N、健康旗標台數、P1 已知問題台數),
 *     嚴格不含電腦名稱、姓名、部門、IP、帳號
 *   - 結果存 infra/store (endpoints/advice.json),保留最近 10 次;失敗保留前次結果並記錄分類錯誤;
 *     程序重啟若偵測前次為 running,明確標為中斷錯誤
 */
import { AppError } from '../../errors.js';
import { LlmError, type ChatMessage, type Llm } from '../../infra/llm/index.js';
import type { EndpointMarkStore } from '../../infra/store/endpoints.js';
import type { WinUpdateSummary } from './service.js';

export const MAX_ADVICE_HISTORY = 10;

export interface EndpointAdviceRecord {
  id: string;
  at: string;
  by: string;
  summaryGeneratedAt: string;
  text: string;
}

export interface EndpointAdviceError {
  code: string;
  message: string;
  at: string;
}

export interface EndpointAdviceFile {
  state: 'idle' | 'running' | 'error';
  runningBy: string | null;
  runningStartedAt: string | null;
  lastError: EndpointAdviceError | null;
  history: EndpointAdviceRecord[];
}

export interface EndpointAdviceStatus {
  enabled: boolean;
  state: 'idle' | 'running' | 'error';
  runningBy: string | null;
  runningStartedAt: string | null;
  lastError: EndpointAdviceError | null;
  latest: EndpointAdviceRecord | null;
  history: EndpointAdviceRecord[];
}

export interface EndpointAdviceService {
  status(): EndpointAdviceStatus;
  trigger(author: string): Promise<{ accepted: boolean; alreadyRunning: boolean; status: EndpointAdviceStatus }>;
  /** 測試用:等待目前背景工作結束 */
  waitForIdle(): Promise<void>;
}

/**
 * 純函式:僅由 WinUpdateSummary 彙總數據組出送給 AI 的 prompt。
 * 嚴禁帶入任何電腦名稱(含 knownIssues.affectedComputers)、姓名、部門、IP 或帳號。
 */
export function buildEndpointAdvicePrompt(s: WinUpdateSummary): ChatMessage[] {
  const osLines = s.osRows
    .slice(0, 15)
    .map(
      (r) =>
        `- ${r.product}${r.version ? ` ${r.version}` : ''}: ${r.count} 台(停止支援 ${r.byStatus.eol}、即將到期 ${r.byStatus.expiring}、落後 ${r.byStatus.behind}、正常 ${r.byStatus.ok}${r.supportEnd ? `、支援期限 ${r.supportEnd}` : ''}${r.olderBuild ? `、組建較舊 ${r.olderBuild} 台` : ''})`,
    );

  const failLines = s.topFailed
    .slice(0, 10)
    .map((f) => `- [${f.category}] ${f.title}: ${f.pcs} 台失敗`);

  const kiActive = (s.knownIssues?.items ?? []).filter((k) => k.affectedPcs > 0 || k.status !== 'resolved').slice(0, 10);
  const kiLines = kiActive.map(
    (k) =>
      `- [${k.status}] ${k.title} (KB: ${k.kbs.join(', ') || '無'}; 影響版本: ${k.affectedVersions.join(', ')}; 公司受影響台數: ${k.affectedPcs} 台)`,
  );

  const lines: string[] = [
    `資料基準日：${s.today}（總台數：${s.total} 台）`,
    '',
    '## 一、Windows 更新合規狀態',
    `- 停止支援 (eol)：${s.byStatus.eol} 台（其中可能已購 ESU：${s.esuLikely} 台）`,
    `- 即將停止支援 (expiring，${s.rules.expiringDays} 天內)：${s.byStatus.expiring} 台`,
    `- 更新落後 (behind，逾 ${s.rules.behindDays} 天)：${s.byStatus.behind} 台`,
    `- 正常 (ok)：${s.byStatus.ok} 台`,
    `- 無法判斷 (unknown)：${s.byStatus.unknown} 台`,
    `- 近 ${s.rules.failedDays} 天 OS 更新失敗且未補裝：${s.osFailedPcs} 台`,
    `- 需處理且尚未有效標記：${s.unmarkedAttention} 台`,
    `- Agent 逾 ${s.rules.staleDays} 天未回報：${s.agentStale} 台；完整盤點逾期：${s.inventoryStale} 台`,
    '',
    '## 二、端點健康摘要',
    `- 防毒狀態：標準 ${s.antivirus.ok} 台、非標準 ${s.antivirus.nonstandard} 台（含僅 Windows Defender ${s.antivirus.defender} 台）、沒有防毒 ${s.antivirus.none} 台`,
    `- 硬體健康：系統碟剩餘 < ${s.healthRules.diskLowPct}% 共 ${s.hardwareHealth.diskLow} 台、記憶體不足 ${s.hardwareHealth.memoryLow} 台、SSD 健康度低 ${s.hardwareHealth.ssdLow} 台`,
    `- Agent 與政策：舊版 Agent ${s.agentHealth.outdated} 台、未套用政策 ${s.agentHealth.noPolicy} 台`,
    `- 重開機與機齡：久未重開機 ${s.lifecycle.longUptime} 台、機齡汰換評估 ${s.lifecycle.replaceAge} 台`,
    ...(s.zone.configured ? [`- 網通／IT 專區：共 ${s.zone.total} 台，其中需處理未更新 ${s.zone.needsAttention} 台`] : []),
    '',
    '## 三、OS 版本分布（前 15 項）',
    ...(osLines.length ? osLines : ['- 無資料']),
    '',
    '## 四、近期更新失敗排行（前 10 項）',
    ...(failLines.length ? failLines : ['- 近期無失敗更新']),
  ];

  if (s.knownIssues && (s.knownIssues.state === 'ready' || kiLines.length > 0)) {
    lines.push(
      '',
      '## 五、微軟已知問題對照（僅列受影響台數與 KB）',
      `- 公司內命中微軟已知問題總台數：${s.knownIssues.matchedPcs} 台`,
      ...(kiLines.length ? kiLines : ['- 無命中項目']),
    );
  }

  return [
    {
      role: 'system',
      content:
        '你是企業 IT 網通與端點維運顧問。請根據提供的 Windows 更新與端點健康統計數據，以繁體中文撰寫精簡、可執行的「本週端點更新與維運建議」（Markdown 格式，含：1. 本週優先處理清單 2. 風險與暫緩建議〔若有微軟已知問題〕 3. 健康與汰換追蹤建議）。只依據數據作答，不臆測個別主機或人員。',
    },
    {
      role: 'user',
      content: lines.join('\n'),
    },
  ];
}

function classifyAdviceError(err: unknown, at: string): EndpointAdviceError {
  if (err instanceof AppError) return { code: err.code, message: err.message, at };
  if (err instanceof LlmError) return { code: 'NETOPS_AI_UNAVAILABLE', message: `AI 服務無法使用：${err.message}`, at };
  return { code: 'NETOPS_ENDPOINT_ADVICE_FAILED', message: '產生更新建議失敗（細節見服務日誌）', at };
}

export function createEndpointAdviceService({
  getSummary,
  llm,
  store,
  now = Date.now,
  log,
}: {
  getSummary: () => Promise<WinUpdateSummary>;
  llm: Pick<Llm, 'chatOnce'> | null;
  store: Pick<EndpointMarkStore, 'readAdvice' | 'saveAdvice'>;
  now?: () => number;
  log?: { warn(obj: unknown, msg: string): void; info?(obj: unknown, msg: string): void };
}): EndpointAdviceService {
  let activeRun: Promise<void> | null = null;
  let lastRuntimeError: EndpointAdviceError | null = null;

  function loadFile(): EndpointAdviceFile {
    try {
      const f = store.readAdvice<EndpointAdviceFile>();
      if (f && Array.isArray(f.history)) return f;
    } catch {
      // 忽略損壞快取，回到初始空狀態
    }
    return { state: 'idle', runningBy: null, runningStartedAt: null, lastError: null, history: [] };
  }

  function saveFile(f: EndpointAdviceFile) {
    store.saveAdvice(f);
  }

  function safeLogWarn(obj: unknown, msg: string) {
    try {
      log?.warn(obj, msg);
    } catch {
      // 日誌寫入失敗不得導致 unhandledRejection
    }
  }

  function safeLogInfo(obj: unknown, msg: string) {
    try {
      log?.info?.(obj, msg);
    } catch {
      // ignore
    }
  }

  // 啟動時檢查:若檔案仍停在 running,表示前一次程序重啟中斷,明確記成錯誤並保留歷史
  {
    const init = loadFile();
    if (init.state === 'running') {
      init.state = 'error';
      init.lastError = {
        code: 'NETOPS_AI_INTERRUPTED',
        message: '前一次建議產生因服務重新啟動而中斷，請重新點擊產生建議',
        at: new Date(now()).toISOString(),
      };
      init.runningBy = null;
      init.runningStartedAt = null;
      try {
        saveFile(init);
      } catch {
        // 啟動期寫檔失敗不阻擋服務啟動
      }
    }
  }

  function toStatus(f: EndpointAdviceFile): EndpointAdviceStatus {
    const err = f.lastError ?? lastRuntimeError;
    return {
      enabled: Boolean(llm),
      state: activeRun ? 'running' : lastRuntimeError && f.state === 'running' ? 'error' : f.state,
      runningBy: activeRun ? f.runningBy : null,
      runningStartedAt: activeRun ? f.runningStartedAt : null,
      lastError: err,
      latest: f.history[0] ?? null,
      history: f.history,
    };
  }

  return {
    status() {
      return toStatus(loadFile());
    },

    async trigger(author) {
      if (!llm) throw new AppError(409, 'NETOPS_AI_DISABLED', 'AI 服務未啟用（主機尚未設定 LLM_URL）');
      if (activeRun) {
        return { accepted: true, alreadyRunning: true, status: toStatus(loadFile()) };
      }

      const startedAt = new Date(now()).toISOString();
      const cur = loadFile();
      const runningFile: EndpointAdviceFile = {
        state: 'running',
        runningBy: author,
        runningStartedAt: startedAt,
        lastError: cur.lastError,
        history: cur.history,
      };
      lastRuntimeError = null;
      saveFile(runningFile);

      activeRun = (async () => {
        try {
          const summary = await getSummary();
          const messages = buildEndpointAdvicePrompt(summary);
          const text = (await llm.chatOnce({ messages, maxTokens: 2500, temperature: 0.2 })).trim();
          if (!text) throw new LlmError('AI 服務回傳空白內容', 'bad-response');
          const finishedAt = new Date(now()).toISOString();
          const record: EndpointAdviceRecord = {
            id: `adv-${now().toString(36)}`,
            at: finishedAt,
            by: author,
            summaryGeneratedAt: summary.generatedAt,
            text,
          };
          const latestFile = loadFile();
          saveFile({
            state: 'idle',
            runningBy: null,
            runningStartedAt: null,
            lastError: null,
            history: [record, ...latestFile.history].slice(0, MAX_ADVICE_HISTORY),
          });
          lastRuntimeError = null;
          safeLogInfo({ id: record.id }, 'AI 端點更新建議產生完成');
        } catch (err) {
          const failedAt = new Date(now()).toISOString();
          const classified = classifyAdviceError(err, failedAt);
          lastRuntimeError = classified;
          safeLogWarn({ code: classified.code }, 'AI 端點更新建議產生失敗');
          let history: EndpointAdviceRecord[] = [];
          try {
            history = loadFile().history;
          } catch (loadErr) {
            safeLogWarn({ err: String(loadErr) }, '讀取 AI 更新建議歷史檔失敗');
          }
          try {
            saveFile({
              state: 'error',
              runningBy: null,
              runningStartedAt: null,
              lastError: classified,
              history,
            });
          } catch (saveErr) {
            safeLogWarn({ err: String(saveErr) }, '儲存 AI 更新建議錯誤狀態失敗');
          }
        } finally {
          activeRun = null;
        }
      })().catch((unexpectedErr) => {
        // 防禦性外層 catch：確保任何情況絕不產生 unhandledRejection
        activeRun = null;
        safeLogWarn({ err: String(unexpectedErr) }, 'AI 端點更新建議背景工作發生未預期錯誤');
      });

      return { accepted: true, alreadyRunning: false, status: toStatus(runningFile) };
    },

    async waitForIdle() {
      if (activeRun) await activeRun;
    },
  };
}
