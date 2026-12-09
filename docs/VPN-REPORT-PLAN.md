# NetOps VPN(GlobalProtect)使用紀錄企劃(VP)

> 狀態:**已定案,開工中**(2026-12-08 Claude 撰寫;2026-12-09 依審查修正;**需求方 2026-12-09 決定 Q1–Q11,見 §10 開頭**)。SmartIT 已於 2026-12-08 上正式區並驗收。
> 需求來源:網管 Eric Zheng 2026-12-08 來信「PA VPN global protect 登入紀錄」:NetOps 做 VPN 報表,記錄遠端登入公司人員的活動時間;人資以後可能需要,內部也要統計使用人數與時間。
> 相關文件:`docs/PA-FORWARDING-SPEC.md` B.5、D.2(GlobalProtect 轉送格式)、`docs/INCIDENT-REPORT-PLAN.md` §4(管理報告 RP)、ARCHITECTURE D21、D27、D51。

## 1. 目標

1. **VPN 使用紀錄頁**:在「防火牆 PA-560」群組新增「VPN 使用紀錄」,把 GlobalProtect 的登入 / 登出事件配成**連線紀錄**(誰、何時登入、何時登出、用了多久、從哪裡連),可查詢、可匯出給人資。
2. **圖表**:使用人數、使用時數、同時在線人數、尖峰時段、來源地區,以及**登入失敗 / 撞密碼**(PA 畫面已看到大量來自 DE、PL、HK 的 `portal-auth` 失敗)。
3. **加入管理報告**:週 / 月 / 季報新增 VPN 區塊(使用人數、時數、尖峰、失敗次數與上一期比較),依 INCIDENT-REPORT-PLAN §4.7 的來源擴充介面加入。

## 2. 現況:NetOps 目前有沒有撈 GlobalProtect 與 System log

| PA log 類型 | 有沒有收 | 怎麼收 | 存在哪裡、留多久 | 能不能直接做 VPN 報表 |
| --- | --- | --- | --- | --- |
| **GlobalProtect** | **有** | ① 即時:PA HTTP Server Profile → `netops-pa` `/v1/logs/globalprotect`(PA-FORWARDING-SPEC B.5、D.2)<br>② 每日:FTP `/globalprotect` CSV,對帳後每日同步(AC1) | ① `netops-redis`,**只留 2 天**(D21)<br>② 只存**每日摘要**(KPI 與排行,例如失敗 IP、失敗帳號、成功帳號),不存逐筆;FTP 本身**只留 10 天** | **不能**:沒有長期保存的逐筆事件,無法配對登入 / 登出、算每人時數。**不進 ClickHouse**(D27、AGENT §7.2) |
| **System** | **沒有** | 沒有設定轉送,也沒有 FTP 匯出目錄;程式裡的 `show system ...` 是 SDK 輪詢 CPU / 版本,不是 System log | — | 不需要(見下) |

**欄位已齊全**:需求信要的 7 個欄位,目前 GlobalProtect 轉送格式(B.5)都有,不用請網管改 PA 設定。B.5 **沒有 `seqno`**(只有 TRAFFIC 與威脅類在 2026-11-10 加過),去重改用組合欄位,見 §4「去重」:

| 需求欄位 | PA 畫面欄位 | NetOps key(B.5) |
| --- | --- | --- |
| 1. receive time | RECEIVE TIME | `time` |
| 2. status | STATUS | `status` |
| 3. stage | STAGE | `stage` |
| 4. event | EVENT | `eventId` |
| 5. source user | SOURCE USER | `user` |
| 6. source region | SOURCE REGION | `region` |
| 7. host name | HOST NAME(Machine Name) | `machine` |

另有 `publicIp`、`privateIp`、`clientVer`、`os`、`auth`、`error`、`description`、`portal` 可用(來源 IP、配到的內網 IP、用戶端版本、失敗原因)。

**System log 的 VPN 類(第二張截圖 `subtype eq vpn`)**是 IKE / IPsec 的設定載入訊息(`ike-config-p1/p2-success`),屬於**站對站 VPN 通道**,不是人員的 GlobalProtect 連線,做人員活動報表用不到。若之後要監控站對站通道斷線,另案處理(§9)。

## 3. 連線紀錄的組法(登入 / 登出配對)

依需求信的條件:

| 事件 | 條件 |
| --- | --- |
| 登入 | `status = success` 且 `stage = login` 且 `eventId = gateway-register` |
| 登出 | `status = success` 且 `stage = logout` 且 `eventId = gateway-logout`;登出種類看 `description`:`client logout` → `endReason = logout`、`user session expired` → `expired`(逾時)、`remove previous login` → `relogin`(VP-0 核對) |

**配對規則**(VP-0 核對後定稿,2026-12-09;報告 `docs/archive/test-reports/2026-12-09-vpn-vp0.md`):

1. 以 **帳號 + 主機名稱**(`user` + `machine`)為一組;同組內依時間,一筆登入配**之後最近的一筆登出**。
2. 同一組在登出前又出現登入(斷線重連、換網路)→ 前一段記為**未正常登出**,結束時間 = 下一次登入時間,標記 `endReason = relogin`。
3. 登入後一直沒有登出 → 到**每天日結時**(次日 03:00,要排在 RP 每日統計 03:30 之前,`rollupDay` 才讀得到前一天的連線紀錄)仍沒有登出且超過 24 小時,標記 `endReason = unknown`,時數**不計入統計**,畫面列出讓網管查(PA 逾時登出的事件格式要先用實際 log 核對,V0)。
4. 跨日的連線:列表顯示完整起迄;**每日統計依實際在線時間切到各天**(例 23:00–01:00 算前一天 1 小時、當天 1 小時)。
5. 同一人同時兩台電腦:各自算一筆連線;「使用人數」以帳號去重。
6. 帳號正規化:去掉網域前綴(`網域\`)與 `@` 之後的網域(UPN 寫法 `工號@網域`)、去空白、**轉大寫**(`gsmctw\s112009`、`s112009@gsmctw…` → `S112009`),和 Gateway `gw.user.employee_no` 一致;原始字串另存 `user_raw`(需求方 2026-12-09 接受 UPN 正規化)。

**失敗事件**(不配對,另外統計):`status = failure`;VP-0 測試區實際只出現 `portal-auth`、`gateway-auth`(stage `login`),沒有 `portal-prelogin` 失敗。依來源 IP、地區、帳號統計。

## 4. 資料保存(要需求方決定,Q1、Q2)

現在的 GlobalProtect 資料最多留 10 天,做不出人資要的月 / 季紀錄,**一定要新增長期保存**。量很小(每天數百到數千筆,撞密碼期間可能上萬筆)。

| 選項 | 做法 | 優點 | 缺點 |
| --- | --- | --- | --- |
| **A(建議)** | ① **逐筆事件進 ClickHouse** 新表 `netops.pa_globalprotect`(沿用 `netops-ingest` 讀 Redis Stream 的管線,和威脅類一樣)保留 **1 年**;② **連線紀錄與每日統計寫 SQL Server** schema `netops`(`vpn_session`、沿用 RP 的 `daily_metric` / `daily_top`)保留 **N 年**(人資需求) | 原始事件可重算、可追查;人資用的連線紀錄有交易與長期保存;沿用既有兩套管線 | 修改 D27(ClickHouse 多一類)與 D51(SQL Server 多一張表),要改 ARCHITECTURE |
| B | 只寫 SQL Server:`netops-api` 每天從 Redis(只留 2 天)讀逐筆事件,算好連線紀錄寫進去;逐筆事件不另外保存 | 只改 D51 | Redis 只留 2 天,服務停超過 2 天就永久遺失;原始事件不能重算 |
| C | 只進 ClickHouse,連線紀錄查詢時才算 | 只改 D27 | 超過 TTL 就沒了;人資要的長期保存要另外歸檔 |

- **FTP 補漏**:FTP `/globalprotect` 只留 10 天,且 11 月驗收時 PA 匯出 GlobalProtect 到 FTP 沒有執行紀錄(HANDOFF「網管修 PA 匯出到 FTP 失敗」)。VP-0 要確認即時轉送與 FTP 匯出是否都正常。
- **去重**(需求方 2026-12-09 決定):GlobalProtect 轉送格式沒有 `seqno`,**不請網管加欄位**(AGENT §7.2:轉送欄位不新增,`seqno` 只是 TRAFFIC 與威脅類的例外),即時轉送與 FTP 補漏一律以 **`time + user + machine + eventId + stage + status + publicIp`** 組合欄位去重(`user` 先依 §3 第 6 點正規化;ClickHouse 用 `ReplacingMergeTree` 以這組欄位為排序鍵,查詢加 `FINAL` 或在寫入前比對)。同一秒內完全相同的事件視為同一筆;VP-0 用實際 log 確認 FTP CSV 與即時轉送的 `time` 精度一致(都到秒),不一致時改以秒為單位截斷後比對。
- **上線前的歷史拿不到**:開工前的資料只剩 FTP 10 天內與 Redis 2 天內。需求方 2026-12-08 決定照原計畫,**SmartIT 完成後才開始保存**(Q10),所以 VPN 紀錄從 VP-1 上線那天起算。
- **上線當下 Redis 內的資料**(需求方 2026-12-09 接受):`netops-ingest` 第一次啟動會把 Stream 裡已有的約 2 天一起寫入,所以紀錄可能比 VP-1 上線日早最多 2 天;FTP 補漏仍從上線日 00:00 起。

## 5. 畫面:防火牆 PA-560 › VPN 使用紀錄

路由 `/firewall/vpn`,四個分頁。期間選擇沿用其他 PA 頁(今天 / 7 天 / 30 天 / 本月 / 自訂),上方篩選:帳號或姓名、部門、地區、主機名稱。

### 5.1 總覽(建議的圖表)

| # | 圖表 | 形式 | 用途 |
| --- | --- | --- | --- |
| G1 | 重點指標 | 指標卡 6 張(附和上一期比較) | 使用人數、連線次數、總使用時數、平均每次時長、尖峰同時在線人數、登入失敗次數 |
| G2 | 目前在線 | 指標卡 + 名單(點開) | 現在有登入、還沒登出的人數,今天範圍才顯示。由**尚未結束的連線**(ClickHouse 逐筆事件中最後一筆是登入、之後沒有登出或重新登入)算,不只看 Redis,避免連線超過 2 天的人被漏掉(選項 B 只能用 Redis,會有這個限制) |
| G3 | 每日使用趨勢 | 柱狀(使用人數)+ 折線(總時數),雙軸 | 看遠端辦公的變化(颱風假、連假前後) |
| G4 | 同時在線人數 | 折線(每 15 分鐘取樣),可疊上一期 | 尖峰負載,評估 VPN 授權與頻寬 |
| G5 | 星期 × 小時熱力圖 | 熱力圖(7 × 24,值 = 平均在線人數) | 看哪些時段最常用;下班時間、假日的使用一眼看出 |
| G6 | 使用時數 Top 10 | 水平長條(帳號 + 姓名) | 內部統計;點一下進該人的連線紀錄 |
| G7 | 部門使用時數 | 甜甜圈或長條(需 Q5 姓名 / 部門對照) | 依部門統計 |
| G8 | 來源地區 | 長條(成功登入的 `region`),非 TW 以警示色 | 出國使用或帳號外洩的線索 |
| G9 | 登入成功 vs 失敗 | 堆疊柱狀(每天),失敗依 stage 分色 | 撞密碼攻擊的規模 |
| G10 | 撞密碼來源 Top 10 | 表格:來源 IP、地區、失敗次數、嘗試帳號數、是否曾成功 | **任何「失敗很多又曾成功」的 IP 以紅色標示**;可一鍵開事件單(IR) |
| G11 | 用戶端分布 | 小甜甜圈 × 2 | 作業系統、GlobalProtect 版本(找出要升級的舊版) |

### 5.2 連線紀錄

- 表格:帳號、姓名、部門、主機名稱、登入時間、登出時間、時長、來源 IP / 地區、內網 IP、用戶端、結束原因(正常 / 重連 / 未知)。
- 分頁(上限 100)、排序、篩選;匯出見 §5.5。
- 點一列展開:該次連線前後的原始事件(登入、登出、失敗)。

### 5.3 人員時間軸

- 選一個人與期間,以**甘特圖**顯示每天的在線時段(沿用 IR 時間線的圖表元件);人資查「某人某天幾點到幾點在線」最直覺。
- 多選(最多 20 人)時並排顯示,依部門篩選。

### 5.4 登入失敗

- 失敗事件清單(時間、來源 IP、地區、帳號、stage、失敗原因)與 G9、G10。
- 帳號不是公司格式(例如截圖的 `slut90`、`samtheman2`)的失敗另外標「非公司帳號」,和員工打錯密碼分開看。
- AI(沿用 `POST /ai/explanations`,新 kind `vpn`):只送統計(來源 IP 失敗數、帳號數、成功與否),請 AI 判斷是否為撞密碼並給處理建議(封鎖 IP、檢查是否有成功登入)。

### 5.5 匯出(給人資,需求方 2026-12-09)

**人資不登入系統**;由網管(`netops-admin`)依期間匯出後提供。第一版只做這兩種:

| 匯出 | 內容 | 做法 |
| --- | --- | --- |
| **Excel 統計資料**(`.xlsx`) | 工作表:① 摘要(期間、使用人數、連線次數、總時數、尖峰同時在線、登入失敗,附上一期);② 每人統計(工號、姓名、部門、連線次數、總時數、平均每次時長、最早登入 / 最晚登出、非台灣地區登入次數);③ 每日統計(日期、使用人數、總時數、尖峰同時在線、失敗次數);④ 連線明細(§5.2 欄位) | 後端 `GET /v1/vpn/export.xlsx`(期間參數,`x-audit-level: meta`)以 `exceljs` 產生(Gateway TECH-STACK 已列,版本與 overrides 比照 Gateway);期間上限 1 年;時數以小時、小數 2 位 |
| **PDF 圖表** | VPN 總覽(G1、G3–G9、G11)排成 A4 橫式 1–2 頁,抬頭寫期間與產生時間 | 沿用 RP 的瀏覽器列印(`@media print` 全域規則、`ui/print.ts` 淺色切換),**不在後端產生 PDF**;頁面加「列印 / 存 PDF」按鈕 |

- 月 / 年度用:期間選「本月 / 上個月 / 今年 / 去年 / 自訂」;年度 Excel 的每日統計改為每月一列。

## 6. 加入管理報告(RP)

依 INCIDENT-REPORT-PLAN §4.7 新增來源 `vpn`,不改既有區塊:

| 區塊 | 內容 |
| --- | --- |
| R9 VPN 使用 | 指標卡:使用人數、總時數、平均每人時數、尖峰同時在線(附上一期);小折線:每日使用人數 本期 vs 上一期 |
| R10 VPN 安全 | 登入失敗次數、撞密碼來源 IP 數、**非台灣地區成功登入次數**;失敗來源國家 Top 5 |

- **每日統計**:`rollupDay` 寫 `daily_metric`(`vpn / users`、`vpn / sessions`、`vpn / hours`、`vpn / peak_concurrent`、`vpn / fail`、`vpn / fail_ips`、`vpn / foreign_success`)與 `daily_top`(`fail_country`、`fail_ip`)。
- **報告不列帳號與姓名**(RP §4.1 原則);個人明細只在 VPN 頁與匯出。若主管要在報告看「使用時數前 5 名」,要改 RP 原則(Q7)。
- R8 重點摘要的 AI 擬稿加入 R9、R10 的數字。
- **缺漏判定加 VPN 來源**(RP §4.3「缺漏依來源分開判定」):`meta.missingBySource` 由 `{ pa, ad }` 擴充為 `{ pa, ad, vpn }`(`prevMissingBySource` 同),VPN 缺某天只有 R9、R10 標「資料不足」;報告頂端提示與 AI 擬稿提示詞一併列出 VPN 缺漏日。**VP-1 上線前的日期一律算 VPN 缺漏**(Q10 不提前保存),所以第一份完整的 VPN 月報是上線後第一個整月;已發布的舊報告沒有 `vpn` 欄位,不重算。

## 7. 權限(登記在 `deploy/gateway-rbac.yaml`;代碼依 Gateway 命名規則)

**API 權限分兩層**(個人資料和統計分開,`netops-viewer` 才能只看總覽):

| API 權限 | 範圍 | API |
| --- | --- | --- |
| `netops.vpn.read` | 只有統計,不含帳號 / 姓名 | `/v1/vpn/overview`(G6 Top 10 與 G2 名單除外)、`/v1/vpn/failures` 的統計部分 |
| `netops.vpn-session.read` | 個人明細(帳號、姓名、部門、時段) | `/v1/vpn/sessions`、`/v1/vpn/timeline`、G2 在線名單、G6 Top 10、失敗清單的帳號欄;匯出設 `x-audit-level: meta` |

```text
netops.group.firewall
└─ netops.vpn-page.read (menu)            VPN 使用紀錄(只看總覽統計)        → netops.vpn.read
   ├─ netops.vpn-page.personal (button)   看連線紀錄 / 人員時間軸 / 個人名單 → netops.vpn-session.read、netops.vpn.read
   ├─ netops.vpn-page.export (button)     匯出 Excel 統計(§5.5)              → netops.vpn-session.read
   └─ netops.vpn-page.ai (button)         AI 判斷撞密碼(§5.4)              → netops.ai.use、netops.vpn.read
```

- 沒有 `netops.vpn-page.personal` 的人:分頁只顯示「總覽」與「登入失敗」(帳號欄隱藏),G2 只顯示人數、G6 不顯示;後端依 API 權限擋,前端隱藏只是體驗(AGENT §7.1)。
- 連線紀錄含**個人上下班外的活動時間**,屬個人資料:`netops.vpn-page.personal`、`netops.vpn-page.export` **只給 `netops-admin`**;`netops-viewer` 只有 `netops.vpn-page.read`(Q6)。**人資不登入系統,不開人資角色**(需求方 2026-12-09),由網管匯出 Excel / PDF 提供(§5.5)。PDF 列印只需頁面權限,但列印的是總覽統計,不含個人明細。
- `netops.ai.use` 已給 admin 與 viewer(2026-11-05 決定);AI 只送統計,不送帳號。
- 管理報告的 R9、R10 只有統計,沿用 `netops.report.read`。

## 8. 工作項目(開工時再定分工,Q9)

| 項目 | 內容 | 完成條件 |
| --- | --- | --- |
| **VP-0** | 用正式區實際 log 核對:登出 / 逾時 / 斷線的 eventId 與 stage 有哪些、帳號格式、FTP 與即時轉送的 `time` 精度(§4 去重);確認即時轉送與 FTP 匯出都正常 | 核對報告 `docs/test-reports/YYYY-MM-DD-vpn-vp0.md`;§3 配對規則定稿 |
| **VP-1** | 保存:ClickHouse `pa_globalprotect`(migration、`netops-ingest` 寫入、TTL)+ FTP 補漏去重;改 ARCHITECTURE D27、AGENT §7.2 | 測試區連續 3 天逐筆筆數和 PA 畫面一致 |
| **VP-2** | 連線紀錄:配對程式(純函式 + 單元測試)、每日日結(03:00,在 RP 每日統計之前)寫 SQL Server `netops.vpn_session`(migration,改 D51)、回補 | 用 VP-0 的樣本驗證配對結果與人工核對一致 |
| **VP-3** | API(含 §5.5 Excel 匯出 `export.xlsx`):`/v1/vpn/overview`、`/v1/vpn/sessions`(分頁、匯出)、`/v1/vpn/timeline`、`/v1/vpn/failures`;API.md、OpenAPI `x-gherkin` | `npm test` 通過;匯出有稽核 |
| **VP-4** | 前端四個分頁(§5)與權限節點(§7) | 測試區畫面驗收 |
| **VP-5** | 管理報告 R9、R10(§6)、`missingBySource.vpn`、**年報期間**(§10)、每日統計回補 | 產生一份測試月報,數字和 VPN 頁一致 |
| **VP-6** | AI `vpn` kind(§5.4)、手冊與 PROJECT-MAP | 測試區驗收、正式區上架 |

敏感變更(ClickHouse / SQL Server migration、`gateway-rbac.yaml`)合併前需另一方 AI 的審查紀錄(AGENT「AI 分工」)。

## 9. 不在第一版

- System log 收集(站對站 IPsec 通道上下線、GlobalProtect 閘道錯誤告警)。要做時請網管在 Device > Log Settings > System 加 HTTP 轉送,`netops-pa` 新增 `/v1/logs/system`。
- 自動封鎖撞密碼 IP(寫防火牆屬 R2,D22)。
- 寄信給人資或主管(第一版只在畫面與報告)。
- 和出勤 / 打卡系統比對。

## 10. 決定事項(原待決事項)

**需求方 2026-12-09 決定**(原話:「Q1–Q9 照建議,Q11 為公司月、年度報告,人資的工作依據」):

- **Q1–Q8 照下表建議**(Q6、Q8 已由下方「人資不登入系統」修改):保存選項 A;逐筆 1 年、連線紀錄 3 年;配對照 §3(VP-0 核對後定稿);沒有登出的連線不計入統計;姓名部門經 BFF 查 Gateway(Gateway 尚無查詢 API,見 Q5);netops-admin + `netops-vpn-hr`,viewer 只看總覽;報告不列人名;先做畫面 + CSV。
- **Q9 改為 Claude 實作**(需求方 2026-12-09 另外選定,取代表中建議):主討論串依序派 Claude 子任務做 VP-0 → VP-6;ClickHouse / SQL Server migration 與 `gateway-rbac.yaml` 合併前由 Gemini 審查(敏感變更規則)。
- **分工再調整**(需求方 2026-12-09):VP-0~VP-2 由 Claude 子任務做;**VP-3~VP-5 交 Gemini**(依序堆疊分支,提示詞 `docs/archive/GEMINI-PROMPT-VP3-5.md`),Claude 審查每個 MR;VP-6 與文件統一更新由 Claude 收尾。兩邊共用本機 NetOps 目錄,不同時寫程式。
- **Q10**:SmartIT 後一起做(已完成,可開工)。
- **Q11 個資用途 = 公司月、年度報告與人資的工作依據**;保存期限依 Q2(連線紀錄 3 年)。
- **人資不登入系統,先做 Excel 統計資料與 PDF 圖表匯出**(需求方 2026-12-09 原話:「人資不會進到系統 先做excel統計資料跟PDF圖表匯出就好」):取代 Q6 的 `netops-vpn-hr` 角色與 Q8 的「畫面 + CSV」,見 §5.5、§7。
- **新增年報**(需求方 2026-12-09):VP-5 在管理報告(RP)新增「年報」期間(1/1–12/31,對照去年;每年 1/1 04:00 產生),PA / AD / VPN 所有來源都適用;期間代碼存字串,不需 migration。

下表保留原始選項與建議作為紀錄。


| # | 問題 | 選項 | 建議 |
| --- | --- | --- | --- |
| Q1 | 保存方式 | A / B / C(§4) | **A**:逐筆進 ClickHouse,連線紀錄與每日統計寫 SQL Server |
| Q2 | 保留期限 | 逐筆事件 90 天 / 1 年;連線紀錄 1 年 / 3 年 / 5 年 | 逐筆 **1 年**(量小);連線紀錄**依人資規定**,未定前先 **3 年** |
| Q3 | 登入 / 登出配對規則 | §3 第 1–6 點 | 照 §3,VP-0 用實際 log 核對後定稿 |
| Q4 | 沒有登出的連線 | 不計時數 / 以最後一筆活動或 24 小時封頂計算 | **不計入統計**,列出讓網管查 |
| Q5 | 帳號對姓名、部門 | Gateway 使用者資料(經 BFF)/ NetOps IP 對照表的工號 / 不顯示 | **經 BFF 查 Gateway 使用者**(工號 → 姓名、部門)。2026-12-09 查 Gateway 文件:**目前沒有給其他系統用的查詢 API**,只有管理端 `GET /api/admin/users`(權限 `gw.admin.user.*`,不適合讓 NetOps 服務呼叫)。選這個做法要在 Gateway(另一個 repo)新增唯讀的工號查詢 API,需先取得同意、排進 Gateway 工作;未完成前畫面只顯示工號,G7 部門圖先不做 |
| Q6 | 誰能看個人連線紀錄 | 只給 netops-admin / 加人資角色 / netops-viewer 也看 | **netops-admin + 新角色 `netops-vpn-hr`**;netops-viewer 只看總覽統計(§7 的 API 權限分兩層才做得到) |
| Q7 | 管理報告要不要列人名 | 不列(RP 原則)/ 列使用時數前 5 | **不列**,個人明細在 VPN 頁 |
| Q8 | 人資要的格式 | 畫面查詢 + CSV / 每月固定格式報表 | 先**畫面 + CSV**,人資提出格式後再加 |
| Q9 | 實作分工 | Claude / Gemini | 比照 IR / RP:**Gemini 實作、Claude 審查**;或後端 Claude、畫面 Gemini |
| Q10 | 保存要不要提前 | SmartIT 後一起做 / VP-0、VP-1 先做 | ✅ **SmartIT 後一起做**(需求方 2026-12-08);開工前的歷史只剩 FTP 10 天內與 Redis 2 天內 |
| Q11 | 個資用途與告知(要比 Q8 先定) | 開工前由人資 / 法務確認 / 先做統計、個人明細等確認後再開 | **開工前先確認**:人資使用連線紀錄的目的、保存期限依據(對應 Q2)、是否要告知員工(VPN 使用規範或公告)。連線紀錄含下班時間的活動,屬個人資料;未確認前 VP-1、VP-2 照做(保存不受影響),但 `netops.vpn-page.personal`、`netops.vpn-page.export` 先不指派給人資角色 |
