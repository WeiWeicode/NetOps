/**
 * IP 對照表的存取(IMPL-PLAN AC3):ipnames/ip-names.json 一份,整份寫入(以最新為準,不記歷史)。
 * 內容含姓名、部門(個資),視同機密:不寫日誌、不外送;API 回應不帶檔名與路徑(§4.2)。
 * AV-1:SmartIT 比對的待確認結果(smartit-pending.json,同樣含個資)與比對狀態(smartit-status.json,不含個資)也放這裡。
 */
import path from 'node:path';
import { mtimeMs, readJson, removeFile, writeJson } from './files.js';

export interface IpNamesFile<T> {
  /** 每次寫入加 1(匯入預覽與確認之間被改過時拒絕確認) */
  version: number;
  entries: T[];
}

export interface IpNameStore {
  /** 全部對照表;還沒有資料時 version 0 */
  listIpNames<T>(): IpNamesFile<T>;
  saveIpNames<T>(data: IpNamesFile<T>): void;
  /** 檔案修改時間(快取判斷;沒有檔案回 null) */
  mtime(): number | null;
  /** SmartIT 比對的待確認結果(AV-1;沒有回 null) */
  readSmartItPending<T>(): T | null;
  saveSmartItPending(value: unknown): void;
  removeSmartItPending(): void;
  /** SmartIT 比對狀態(最後成功 / 失敗時間與原因;沒有回 null) */
  readSmartItStatus<T>(): T | null;
  saveSmartItStatus(value: unknown): void;
}

export function createIpNameStore(root: string): IpNameStore {
  const dir = path.join(root, 'ipnames');
  const file = path.join(dir, 'ip-names.json');
  const pending = path.join(dir, 'smartit-pending.json');
  const status = path.join(dir, 'smartit-status.json');
  return {
    listIpNames: <T>() => readJson<IpNamesFile<T>>(file) ?? { version: 0, entries: [] },
    saveIpNames: (data) => writeJson(file, data),
    mtime: () => mtimeMs(file),
    readSmartItPending: <T>() => readJson<T>(pending),
    saveSmartItPending: (value) => writeJson(pending, value),
    removeSmartItPending: () => removeFile(pending),
    readSmartItStatus: <T>() => readJson<T>(status),
    saveSmartItStatus: (value) => writeJson(status, value),
  };
}
