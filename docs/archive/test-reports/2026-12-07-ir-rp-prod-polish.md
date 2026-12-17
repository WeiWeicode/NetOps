# IR / RP 正式區上線後改善（P1–P5）測試報告

## 1. 環境

- 分支：`fix/ir-rp-prod-polish`（基底：`origin/develop` `2066855`；程式碼 commit：`f25f65a`、`a73899c`、`ec8e217`）
- 部署區：本機開發環境（未寫入測試區或正式區）
- 執行指令：
  - 後端（`backend/`）：`npm run typecheck`、`npm run db:check-2012`、`npm test`、`npm run build`
  - 前端（`frontend/`）：`npm run typecheck`、`npm test`、`npm run build`

## 2. 結果

| 範圍 | 項目 | 通過 | 失敗 | 略過 | 備註 |
| --- | --- | ---: | ---: | ---: | --- |
| `backend/` | `npm run typecheck` | 通過 | 0 | 0 | `tsc -p tsconfig.json --noEmit` |
| `backend/` | `npm run db:check-2012` | 通過 | 0 | 0 | 已檢查 1 個檔案，未發現 SQL Server 2012 不相容語法或 schema 越界 |
| `backend/` | `npm test` | 754 | 0 | 0 | 195 suites，含新增 P3（`nodata` / `failed` 區分、不重試、仍算缺漏）與 P4（排除私有/保留網段後取 Top 5 與 AI 擬稿同步生效）測試 |
| `backend/` | `npm run build` | 通過 | 0 | 0 | `tsc -p tsconfig.build.json` |
| `frontend/` | `npm run typecheck` | 通過 | 0 | 0 | `vue-tsc --noEmit -p tsconfig.json` |
| `frontend/` | `npm test` | 464 | 0 | 0 | 58 檔，含新增 P1（ISO 跨年週、閏年 2 月、12 週/12 月/4 季已結束期間下拉）、P2（統計期間與對照前期日期範圍與舊報告相容）、P3（每日統計狀態無資料中性呈現）測試 |
| `frontend/` | `npm run build` | 通過 | 0 | 0 | `vite build` 12.82s |

## 3. 失敗項目

無。

## 4. 可能問題與觀察到的潛在風險

1. **P3 既有 `failed` 舊紀錄**：資料庫中先前因「早於 AD 最早資料」或「超過保留期」已寫成 `status = 'failed'` 的歷史列不會自動轉成 `nodata`，需於合併部署後執行一次帶 `force: true` 的回補（或等排程重算）才會更新為 `nodata`。
2. **P4 已產出草稿 / 已發布報告**：既有已固化的報告內容（如正式區 W49 草稿）仍保有舊 R5 陣列，需重新產生草稿（或等下期自動產生）才會套用新過濾規則。
3. **敏感變更提醒**：`deploy/db/02-netops-tables.sql` 第 115 行僅更新 `status` 欄位註解（`ok / failed` → `ok / failed / nodata`），無 schema 或約束異動，亦未新增 migration；依 `AGENT.md` §7 屬 `deploy/` 敏感變更，合併前須完成另一方 AI 審查紀錄。
4. **既有測試環境觀察（非本次引入）**：
   - `frontend/test/policyRuleDrawerPages.mount.test.ts` 有既有 `[Vue warn]: Failed to resolve component: RouterLink` 警告。
   - `frontend/test/warroom.mount.test.ts` 有既有 `localhost:3000` `ECONNREFUSED` 輸出（元件已攔截處理）。
   - `frontend/` `vite build` 有既有 `echarts` chunk 大於 500 kB 提示（969 kB / gzip 323 kB）。

## 5. 建議的處理項目

合併本 MR（`fix/ir-rp-prod-polish` → `develop`）上測試區後建議重驗：
1. **P1**：管理報告頁切換週 / 月 / 季報，確認「產生草稿」旁為下拉選單（非手打輸入框），選項附日期範圍且不含尚未結束期間。
2. **P2**：確認報告抬頭「統計期間」與「對照前期」均顯示 `週期代碼（YYYY-MM-DD ~ YYYY-MM-DD）`。
3. **P3**：在測試區執行一次 `force: true` 回補後，查看「每日統計狀態」對話框，確認超出保留期或早於最早資料的日子歸為「無資料」（中性色、不進 `lastError`），且報告仍將該日計為缺漏（資料不足）。
4. **P4**：重新產生一份含私有網段威脅來源的報告草稿，確認 R5 外部來源國家圖不再出現 `10.0.0.0-…`、`172.16.0.0-…` 等私有網段。
5. **P5（調查結論交需求方決定）**：確認正式區是否需要手動按「回補近 89 天」補齊 PA 威脅 90 天內統計，或維持 30 天並對齊上架文件說明。
