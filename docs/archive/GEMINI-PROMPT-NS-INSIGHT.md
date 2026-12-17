# Gemini 提示詞:群暉 NAS 分析儀表板與選單調整

> 整份貼給 Gemini。需求方 2026-12-16 提出,NS-11 驗收之後的一批。

## 0. 開工前

- repo:NetOps。先讀 `AGENT.md`;`git fetch` 後從最新 `origin/develop` 開 `feature/nas-insight`。
- 必讀:`docs/NAS-SYSLOG-PLAN.md` §5、§6、NQ8、NQ26、`docs/UI-GUIDE.md`、`docs/archive/test-reports/2026-12-16-ns-11-acceptance.md`(若 !340 未合併,從分支 `docs/ns-11-acceptance` 讀)。
- 樣板(版面、互動、時間範圍、AI 摘要都比照,優先重用既有元件與寫法):`frontend/src/pages/firewall/Insight.vue`、`frontend/src/pages/ad/Insight.vue`。

## 1. 需求方原話

- 「menu NAS發現 改 分析儀表版,裡面增加圖表:檔案操作趨勢與排行、勒索軟體監看、存取與登入、發現與接收品質」
- 「群暉NAS menu 前面都有NAS XXX,不用顯示前面的NAS」
- 「把分析儀表板放第二順位」

## 2. 選單改名與排序

改完後的選單,由上到下:

| 順位 | 路由(不變) | 權限代碼(不變) | 現在 | 改成 |
| ---: | --- | --- | --- | --- |
| 1 | `/nas/overview` | `netops.nas-overview.read` | NAS 總覽 | 總覽 |
| **2** | `/nas/findings` | `netops.nas-findings.read` | NAS 發現(原第 4) | **分析儀表板** |
| 3 | `/nas/heatmap` | `netops.nas-heatmap.read` | NAS 熱力圖 | 熱力圖 |
| 4 | `/nas/events` | `netops.nas-events.read` | NAS 事件查詢 | 事件查詢 |
| 5 | `/nas/settings` | `netops.nas-settings.read` | NAS 設定 | 設定 |

- 要改的地方:`deploy/gateway-rbac.yaml` 選單節點的 `name` 與 `sort`、`frontend/src/router.ts` 的 `meta.title` 與路由順序、各頁 `GPageHeader` 標題、麵包屑,以及畫面內指向這些頁的文字與測試。群組名稱「群暉 NAS」不變,麵包屑因此是「群暉 NAS / 總覽」。
- 側邊選單若是吃 Gateway 的節點名稱與排序,要確認 `rbac-test` 部署後測試區選單真的變了,不要只改前端。
- 搜尋 / 最近使用等**脫離群組顯示**的地方若只剩「總覽」「設定」會和 PA、AD 的項目混淆,請檢查;有混淆就在該處帶上群組名,並在 MR 說明。
- 路由、權限代碼、角色綁定一律不改。viewer 仍只看得到總覽與熱力圖。

## 3. 「分析儀表板」頁(`/nas/findings`)

原「NAS 發現」的功能**全部保留**:發現清單、30 條規則目錄、證據抽屜、AI 分析此發現、開事件單、404 重新整理提示、`dataComplete` / `notes` / `stale` 的呈現。頁面改為頁籤,第一個頁籤為預設:

### 頁籤 A:檔案操作

- 刪除 / 改名 / 搬移時間趨勢(依範圍自動選 5 分鐘 / 1 小時 / 1 天粒度)
- Top 10 帳號(可切 刪除 / 改名 / 搬移)
- Top 10 部門(帳號經 AD 目錄在**回應當下**對應,D50 ① 不快取姓名與部門;對不到的歸「未對應」,查詢失敗要標示,不可當成 0)
- Top 10 共用資料夾
- 資料來源:`nas_file_5m`、`nas_heat_*`、必要時 `nas_file_ops`(`deploy/clickhouse/migrations/008-ns7-nas-syslog.sql`)

### 頁籤 B:勒索軟體監看

- 「改了副檔名」的筆數趨勢,與改名 / 搬移總筆數疊在一起,並顯示比例
- Top 10 改名後副檔名(筆數、涉及帳號數、涉及共用資料夾數)
- 改副檔名最多的 Top 10 帳號(筆數、比例、第一次與最後一次時間)
- NF-1、NF-2 在此範圍內的發現,可直接開既有證據抽屜
- Office 存檔會產生 `.tmp` ↔ 文件副檔名的互換,量很大:畫面要能區分「暫存檔互換」與「其他改副檔名」,預設看後者
- **本批只做呈現**。新的勒索副檔名偵測規則(已知清單、慢速加密、通知)是另一批,不要在這裡改 `rules.ts` 的研判或門檻

### 頁籤 C:存取與登入

- 共用資料夾存取(`share_access`)趨勢與 Top 10 共用資料夾、Top 10 帳號
- Top 10 來源 IP(帶既有的電腦名稱 / 部門對照)
- 登入失敗趨勢、Top 來源與帳號
- 外部網域帳號(NQ15 的判斷沿用 `correlation.ts`,不另寫一份)
- Read / Write / Create 依 NQ26 不收集:**不要畫讀取或寫入的圖**

### 頁籤 D:發現與接收品質

- 原發現清單與規則目錄放這裡(或獨立成第 5 個頁籤「發現清單」,擇一,MR 說明)
- 發現數依規則、依嚴重度分布
- 每小時收到的事件數與檔案操作筆數
- 目前接收狀態:最後收到時間、主機 `dropped` / `rateLimited`、`globalDropped`、ingest lag。**主機層級丟棄 > 0 要顯示警告**(NS-11 驗收 P1:測試區曾丟 3,986 筆而畫面顯示「全域丟棄:0」)
- 丟棄筆數目前只有 Redis 累計值,**沒有時間序列**:顯示累計與最後丟棄時間即可,不要畫出推估或假的趨勢線

### 共通

- 時間範圍選擇(預設 24 小時、3 天、7 天、自訂起訖),**目前區間隨時看得到、可清除**(NS-11 驗收 P2 就是事件頁看不到區間,不要重犯)。範圍超過保留期時標示最早有資料的時間,不補 0。
- 點圖表下鑽到事件查詢頁時帶上區間與條件。
- 頁首「AI 摘要」沿用 `POST /api/netops/ai/explanations` 的 `kind: nas-insight`;若要讓它吃新的範圍參數,維持白名單:不送路徑、檔名、syslog 原文。
- 四種主題、`prefers-reduced-motion`、空資料與載入失敗狀態都要處理。畫面文字不放 NQ26、D50 這類內部代號。

## 4. 後端

- 新增唯讀彙總 API(建議 `GET /v1/nas/insight`,可依頁籤拆多支),`x-permission` 與既有 `GET /v1/nas/findings` 相同;帳號、IP 屬個資,viewer 不可取得。
- SQL 只寫在 `backend/src/infra/clickhouse/nas-reader.ts`,條件一律 `query_params`、表名用常數;彙總優先走 `nas_file_5m` / `nas_heat_*`,不要掃全表明細。
- 單支 < 10 秒(D6);某一塊查詢失敗時該塊標示資料不完整,不回看起來正常的空結果。
- 補 OpenAPI(含 `x-gherkin`)、`docs/API.md` §19、`docs/PROJECT-MAP.md`。
- 不加 migration。如果你認為非加不可,先停下來問需求方。

## 5. 不在本批範圍

- NS-11 報告 P1(接收端限速丟 log)的修正:另一批,且優先度比本批高。本批只負責把丟棄數「顯示出來」。
- NS-11 報告 P2(事件查詢頁區間欄位)、P3(其他頁文案):若同批順手做要獨立 commit 並在 MR 註明。
- 勒索副檔名偵測新規則與通知。

## 6. 完成條件

1. 後端 `typecheck`、`npm test`、`build`;前端 `typecheck`、`npm test`、`build` 全過,不放寬既有測試。
2. 新測試至少涵蓋:insight API 權限與參數、部門對應失敗、部分查詢失敗、超過保留期、暫存檔互換的區分、四個頁籤掛載、選單新名稱與順序、原發現頁功能未退化。
3. 測試報告 `docs/test-reports/YYYY-MM-DD-nas-insight.md`。
4. 推 origin 與 github,開 MR → `develop`(squash),**不合併**。`deploy/gateway-rbac.yaml` 屬敏感變更,MR 描述留給另一個 AI 審查的欄位。
5. MR 描述提醒:新 API 路徑合併部署後,要到 GigaItApp 發佈 Gateway 草稿,否則測試區會 404。
6. 不讀 `.env` 或機密檔;真實帳號、IP、路徑不進程式、測試與報告。
