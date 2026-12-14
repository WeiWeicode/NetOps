/**
 * 端點標記的存取(SI-3;docs/SMARTIT-PLAN.md §6):endpoints/marks.json 一份(整份寫入,含版本號),
 * endpoints/mark-history.json 保留最近 MAX_HISTORY 筆異動紀錄(誰、何時、改成什麼)。
 * 內容含電腦名稱與備註,不含姓名、部門;API 回應不帶檔名與路徑。
 */
import path from 'node:path';
import { ensureDir, readJson, writeJson } from './files.js';

export interface EndpointMarksFile<T> {
  /** 每次寫入加 1 */
  version: number;
  marks: T[];
}

export interface EndpointMarkStore {
  readMarks<T>(): EndpointMarksFile<T>;
  saveMarks<T>(data: EndpointMarksFile<T>): void;
  readHistory<T>(): T[];
  saveHistory<T>(items: T[]): void;
  readKnownIssues<T>(): T | null;
  saveKnownIssues<T>(data: T): void;
  readMsrcCatalog<T>(): T | null;
  saveMsrcCatalog<T>(data: T): void;
  readAdvice<T>(): T | null;
  saveAdvice<T>(data: T): void;
}

export function createEndpointMarkStore(root: string): EndpointMarkStore {
  const dir = path.join(root, 'endpoints');
  const marks = path.join(dir, 'marks.json');
  const history = path.join(dir, 'mark-history.json');
  const knownIssues = path.join(dir, 'known-issues.json');
  const msrcCatalog = path.join(dir, 'msrc-catalog.json');
  const advice = path.join(dir, 'advice.json');
  return {
    readMarks: <T>() => readJson<EndpointMarksFile<T>>(marks) ?? { version: 0, marks: [] },
    saveMarks: (data) => writeJson(marks, data),
    readHistory: <T>() => readJson<T[]>(history) ?? [],
    saveHistory: (items) => writeJson(history, items),
    readKnownIssues: <T>() => readJson<T>(knownIssues),
    saveKnownIssues: (data) => writeJson(knownIssues, data),
    readMsrcCatalog: <T>() => readJson<T>(msrcCatalog),
    saveMsrcCatalog: (data) => {
      ensureDir(dir);
      writeJson(msrcCatalog, data);
    },
    readAdvice: <T>() => readJson<T>(advice),
    saveAdvice: (data) => writeJson(advice, data),
  };
}
