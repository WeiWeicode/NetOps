/**
 * 資料存取邊界(ARCHITECTURE D8、§4):核心與路由只呼叫這裡的具名函式,不自行組資料目錄路徑。
 * 第一版存檔案(位置與格式與舊版 uploads/ 相同,切換時可直接複製,D14);未來改資料庫時只換這一層,API 與核心不動。
 *
 *   palogs/index.json、summaries/、flows/、events/   PA 分析狀態、摘要、連線組合統計、其他類型 log 摘要(B2)
 *   adlogs/yyyyMMdd.json                             AD 事件(B2)
 *   knowledge/*.md、_knowledge-all.md               知識庫(B2)
 *   ipnames/ip-names.json                           IP 對照表(AC3;姓名、部門是個資)
 *   warroom/warroom.json                            戰情室網段對照與儀表滿格值(WR-1;網通提供)
 *   papolicy/index.json、versions/                  PA 安全規則版本歷史(PR-2;保留 50 份)
 *   pa-signature/index.json、history/、latest-index PA 威脅特徵碼版本歷史(TS-2;保留 90 份)
 *   endpoints/marks.json、mark-history.json         端點標記與異動紀錄(SI-3)
 *
 * 第一版不自動清除資料(D16)。API 回應不可帶出這裡的路徑或檔案結構(§4.2 第 3 點)。
 */
import fs from 'node:fs';
import path from 'node:path';
import { EVENT_DIR_ENV } from '../../config.js';
import { ensureDir, removeFile, writeAtomic } from './files.js';
import { createAdStore, type AdStore } from './ad.js';
import { createKbStore, type KbStore } from './kb.js';
import { createPaStore, type PaStore } from './pa.js';
import { createIpNameStore, type IpNameStore } from './ip-names.js';
import { createWarroomStore, type WarroomStore } from './warroom.js';
import { createPaPolicyStore, type PaPolicyStore } from './pa-policy.js';
import { createPaSignatureStore, type PaSignatureStore } from './pa-signature.js';
import { createEndpointMarkStore, type EndpointMarkStore } from './endpoints.js';
import { createNasStore, type NasStore } from './nas.js';

export type { AdStore } from './ad.js';
export type { KbStore } from './kb.js';
export type { PaIndex, PaStore } from './pa.js';
export type { IpNameStore, IpNamesFile } from './ip-names.js';
export type { WarroomStore } from './warroom.js';
export type { EndpointMarkStore, EndpointMarksFile } from './endpoints.js';
export type { NasConfigFile, NasConfigHistoryItem, NasConfigReader, NasIngestLists, NasOffHoursConfig, NasStore } from './nas.js';
export { createNasConfigReader, createNasStore, EMPTY_NAS_INGEST_LISTS, extractNasIngestLists } from './nas.js';
export type { PaPolicyStore, PaPolicyVersionMeta } from './pa-policy.js';
export type {
  CompactSigEntry,
  LatestSigIndex,
  PaSigHistoryIndex,
  PaSignatureStore,
  PaSigVersionDiffFile,
  PaSigVersionMeta,
  SigDiffChangedItem,
  SigDiffFieldChange,
  SigDiffSummaryItem,
  SigFirstSeen,
  SigKind,
} from './pa-signature.js';

/** 各資料的子目錄(相對資料目錄;與舊版 uploads/ 相同) */
export const LAYOUT = {
  pa: 'palogs',
  ad: 'adlogs',
  kb: 'knowledge',
  ipNames: 'ipnames',
  warroom: 'warroom',
  paPolicy: 'papolicy',
  paSignature: 'pa-signature',
  endpoints: 'endpoints',
  nas: 'nas',
} as const;

export interface Store {
  /** 資料目錄可寫入才回 true(/readyz 使用;不回傳路徑) */
  ready(): Promise<boolean>;
  /** PA TRAFFIC 與其他類型 log 的分析結果 */
  pa: PaStore;
  /** AD 事件(一天一份) */
  ad: AdStore;
  /** 知識庫筆記與匯整檔 */
  kb: KbStore;
  /** IP 對照表(AC3) */
  ipNames: IpNameStore;
  /** 戰情室設定(WR-1) */
  warroom: WarroomStore;
  /** PA 安全規則版本歷史(PR-2) */
  paPolicy: PaPolicyStore;
  /** PA 威脅特徵碼版本歷史(TS-2) */
  paSignature: PaSignatureStore;
  /** 端點標記(SI-3) */
  endpoints: EndpointMarkStore;
  /** 群暉 NAS 監控設定(NS-7 / NS-8) */
  nas: NasStore;
}

export function createStore(dataDir: string): Store {
  const root = path.resolve(dataDir);
  ensureDir(root);
  for (const sub of Object.values(LAYOUT)) ensureDir(path.join(root, sub));

  return {
    pa: createPaStore(root, Object.keys(EVENT_DIR_ENV)),
    ad: createAdStore(root),
    kb: createKbStore(root),
    ipNames: createIpNameStore(root),
    warroom: createWarroomStore(root),
    paPolicy: createPaPolicyStore(root),
    paSignature: createPaSignatureStore(root),
    endpoints: createEndpointMarkStore(root),
    nas: createNasStore(root),
    async ready() {
      const probe = path.join(root, `.ready-${process.pid}`);
      try {
        writeAtomic(probe, String(Date.now()));
        removeFile(probe);
        await fs.promises.access(root, fs.constants.R_OK | fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    },
  };
}
