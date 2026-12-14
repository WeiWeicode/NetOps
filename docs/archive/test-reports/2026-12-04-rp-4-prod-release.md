# 測試報告：RP-4 正式區上架清單與全系列收尾

## 1. 測試範圍與環境

- **工作項目**：RP-4（`docs/INCIDENT-REPORT-PLAN.md` §6）。
- **分支**：`feature/rp-4-prod-release`（基於 `feature/rp-3-report-ui` 堆疊）。

## 2. 測試項目與結果

| 檢查項目 | 結果 | 說明 |
| --- | --- | --- |
| 正式區上架清單完整性（`docs/archive/PROD-RELEASE-IR-RP.md`） | 通過 | 涵蓋開發機 `netops_prod_migrate` baseline migration、主機 3 `netops_prod_app` 與 `netops_db_password` 核對、Gateway 路由發佈與 `rbac-prod`、近 89 天回補、上線驗證與回滾步驟 |
| 文件同步（`HANDOFF.md`、`IMPL-PLAN.md`、`PROJECT-MAP.md`） | 通過 | 全系列 DB-0 ~ RP-4 狀態與待審 MR 順序已完整登記 |

## 3. 發現問題與修正

- **修正 1（MR !233 審查 M1 與建議 1–2）**：修正 §2.2 開發機 migration 指令環境變數為 `NETOPS_MIGRATE_USER` / `NETOPS_MIGRATE_PASSWORD` 並以 `try / finally` 清除全部暫時環境變數；§0 第 5 點調整為「回補到原始資料保留期內的最早一天，更早的日期報告顯示『資料不足』」；§3 第 5 步補上 `rbac-prod` 若早於路由註冊執行需重跑的提醒。

## 4. 驗收項目對照（企劃 §6 RP-4）

- [x] 依 `docs/PROD-RELEASE-*` 慣例撰寫 `docs/archive/PROD-RELEASE-IR-RP.md`，明確標註不將 `netops_prod_migrate` 密碼放任何主機、正式區不重建 `netops-pa`、上線後回補 89 天每日統計。

## 5. 限制與後續待辦

- 待下週 Claude 依序審查 `!227` ~ RP-4 MR 並於測試區驗收完成後，由需求方 / Maintainer 依 `docs/archive/PROD-RELEASE-IR-RP.md` 合併至 `main` 上架正式區。
