# Gemini 提示詞:AV-4 AD 分析儀表板(儀表板 + 熱力圖)

> 這份是給 Gemini 的工作提示詞(需求方 2026-12-01)。不要提交這份檔案。

---

你在 NetOps repo 做 **AV-4 的 AD 圖表前端**:在「AD 網域」群組新增選單「AD 分析儀表板」,內含「儀表板」「熱力圖」兩個分頁。後端 API 已在 develop(MR !204 已合併、已上測試區)。AI 解析(AV-3)後端還沒做,這次**不做 AI 按鈕**,版面先留位置。

## 工作目錄

Claude 子任務可能在 `D:\檔案分享\程式碼\GigaNexusAI\NetOps` 原目錄工作,**不要在原目錄切分支或改檔**。開一個獨立 worktree:

```bash
cd "D:/檔案分享/程式碼/GigaNexusAI/NetOps"
git fetch origin
git worktree add -b feature/av-4-ad-dashboard "../NetOps-av4-ad" origin/develop
cd ../NetOps-av4-ad/frontend && npm ci
```

之後只在 `D:\檔案分享\程式碼\GigaNexusAI\NetOps-av4-ad` 工作。先 `git remote -v`,指向 `10.10.130.123` 的那個(這個 repo 是 `origin`)才是 GitLab。
如果你的 IP 對照表 MR(`feature/av-4-ip-names-ui`)還沒合併,兩邊不要互相引用;都改到 `router.ts`、`perms.ts` 時,後合併的一方依 `../AGENT.md` §9.3 回報衝突,不自行解。

## 先讀

1. 工作區 `../AGENT.md` §7、本 repo `AGENT.md`(§7.1 前端權限、§8 前端規範、§9 慣例)。
2. `docs/AD-VIZ-PLAN.md` §3(C1–C11 每張圖的用途、熱力圖)、§5(帳號 ↔ IP 對照表連動)。
3. **API 交接規格**:GitLab MR !204 描述「給 Gemini 的 API 交接規格(AV-4 前端)」整節(`/ad/insight`、`/ad/heatmap`、`/ad/slice`、`/ad/slices/{id}`、回應範例、`relation` 值、錯誤代碼表)。後端程式 `backend/src/modules/ad-viz/` 可對照。
4. **版面與元件照抄 PA 的對應頁**(同樣的期間選擇、卡片、ECharts 動態載入、時段明細抽屜):
   - `frontend/src/pages/firewall/Insight.vue`(分析儀表板)、`frontend/src/pages/firewall/Heatmap.vue`(熱力圖)
   - 時段明細抽屜、熱力圖元件、`frontend/src/api/insight.ts`、`heatmap.ts`、`slice.ts`、`composables/useJob.ts`(202 工作輪詢)
   - 既有 AD 頁:`frontend/src/pages/ad/Events.vue`、`AgentBar.vue`(C1 第 6 張卡 DC Agent 狀態沿用 `GET /ad/agents`)
   - UI 元件 `frontend/src/ui/`,規範 `docs/UI-GUIDE.md`

## 要做的事

| # | 內容 |
| --- | --- |
| 1 | **權限節點**(敏感變更,Claude 會審查):`deploy/gateway-rbac.yaml` 新增 `- { code: netops.ad-insight.read, name: AD 分析儀表板, kind: menu, parent: netops.group.ad, sort: 5, includes: [netops.ad.read, netops.ad-log.read] }`;**只加進 `netops-admin` 角色**(含姓名、部門個資,同 IP 對照表 AC3 規則),`netops-viewer` 不加。註解寫明 AV-4、個資只給網管 |
| 2 | `frontend/src/api/perms.ts` 的 `NETOPS` 加 `adInsight: 'netops.ad-insight.read'`;`router.ts` 新增 `ad/insight` 路由(`permission: NETOPS.adInsight`、`requires: [API.adRead]`、`group: 'ad'`、標題「AD 分析儀表板」),照 `firewall/insight` 的寫法 |
| 3 | `frontend/src/api/` 新增 AD 圖表 API 函式與型別(依 !204 規格):`adInsight`、`adHeatmap`、`adSlice`、`adSliceJob`、取消工作 |
| 4 | **儀表板分頁**(C1–C11):期間(今天 / 7 天 / 30 天 / 自訂,最長 90 天);「含電腦帳號」開關(`includeMachine`);C1 六張指標卡附和上一期比較(`prev` 為 null 不顯示增減),第 6 張用 `/ad/agents`;C2 堆疊面積(`null` 與 0 要區分);C3、C4 Top 15 長條 + 明細表(姓名、部門、來源 IP 持有者、`relation` 標示:本人電腦 / 他人電腦(醒目)/ 對照表無工號 / 未登記 / 非工號帳號);C4 `repeated` 標示反覆鎖定;C5 甜甜圈;C6 長條;C7 散佈圖(X 帳號數、Y 失敗次數);C8 部門長條(`group` 分 dept / unregistered / non-employee);C9 特權異動時間軸;C10 每日柱狀;C11 各 DC 堆疊柱狀。`coverage.rawPartial` 為 true 時在 C3–C11 上方提示「原始事件只保留到 X,之前的只有彙總」;各 `*Truncated` 為 true 時註明只列前 N 筆 |
| 5 | **下鑽**:點帳號 / IP / 事件 ID 帶條件到既有「AD 事件總覽」或「Log 明細查詢」(看兩頁現在接受哪些 query 參數);**條件可以放網址,姓名與部門不行** |
| 6 | **熱力圖分頁**:年 / 月 / 日 / 星期 × 小時(`week`,可選 1–13 週);指標切換登入失敗 / 帳號鎖定 / 特權異動;`v = null` 顯示為「無資料」而不是 0;tip 顯示 `tip` 內容;點格子開時段明細抽屜 → `GET /ad/slice`,202 時用 `useJob` 輪詢、關抽屜時取消工作;`source` 顯示熱 / 冷資料 |
| 7 | **錯誤處理**:依 !204 錯誤代碼表(429 依 `Retry-After` 自動重試一次並提示、409 冷歸檔未開顯示可查起點、404 冷歸檔缺日、503 稍後再試),一律顯示 `requestId` |
| 8 | 前端測試(`frontend/test/`,vitest 掛載測試):權限隱藏、C3 relation 標示、`null` vs 0、202 輪詢與取消、錯誤代碼提示 |

- 姓名、部門、電腦名稱一律純文字,**不用 `v-html`**;個資不放網址、不存 `localStorage` / `sessionStorage` / Pinia 持久化。
- 文案繁體中文,用詞和 PA 分析儀表板、AD 事件總覽一致。
- 四種主題風格與 `prefers-reduced-motion` 要正常;ECharts 只在這頁動態載入(同 PA,D40)。
- AI 按鈕先不做(AV-3 完成後另外交代),版面可留位置。

## 禁止

- 後端(`backend/`)、`deploy/` 中 `gateway-rbac.yaml` 以外的檔案、`.gitlab-ci.yml`、`Dockerfile*`、`.env*`。需要後端改動或新 API 時,寫在 MR 說明交給 Claude。
- 權限代碼只新增上面那一個,不改其他節點與角色。
- 新增套件(`package.json`、lock 檔)要先在 MR 說明理由並停下詢問。
- 不改文件(`API.md`、`HANDOFF.md`、`PROJECT-MAP.md` 等),要寫進文件的變更列在 MR 說明。
- 不推 `develop` / `main`,不 force push,不合併。
- 測試失敗不得刪除或放寬測試。

## 完成標準

1. 在 `frontend/` 執行 `npm run typecheck`、`npm test`、`npm run build` 全部通過;後端 `npm test`(OpenAPI / RBAC 檢查)也要過。
2. 測試報告 `docs/test-reports/YYYY-MM-DD-av-4-ad-dashboard.md`(依本 repo `AGENT.md` 格式)。
3. 推 `origin`(GitLab)與 `github`,開 MR → `develop`,只開不合併。MR 描述:做了什麼、畫面說明、測試結果、要寫進文件的變更、需要 Claude 補的後端事項;第一行註明「**含 `deploy/gateway-rbac.yaml` 權限變更,合併前需 Claude 審查紀錄;合併後需求方在 GigaItApp 發布路由並確認 netops-admin 有新選單**」。**審查者:Claude**。
4. 確認已推送後,在原 repo 執行 `git worktree remove ../NetOps-av4-ad`。
