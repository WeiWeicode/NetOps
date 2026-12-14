# Windows 更新合規:KB 目錄、微軟連動與 ad-agent 分批派送 / 移除企劃(KB)

> 狀態:**2026-12-11 需求方決定:WSUS 暫不納管(KB-0 暫停)、派送相關(KB-2 ~ KB-5)維持暫停;KB-1 改以 SmartIT(唯讀)+ MSRC + Windows release health 為資料來源先行實作(含標記與事件單連動,不含 WSUS 指標與欄位);權限代碼改為 `netops.kb-catalog.read` / `netops.kb-catalog.write`(避開既有知識庫 `netops.kb.*`)**。前版定案紀錄(2026-12-10:§11 全部照建議;Q1、Q2、Q4 同日經 WSUS 實測確認;不使用 RustIt,由 NetOps `ad-agent` 派送:安裝走 WSUS 核准(A)、移除走 GPO + 排程工作(B))保留於下供日後重啟派送時參考。時程以 NexusPlan 甘特圖為準,本文件不列日期。
> 需求來源:需求方 2026-12-10:「SmartIT 與 Agent 新增功能,目標是能更方便使用微軟更新」(2-1 Windows 更新合規:KB 列表、微軟連動、安裝分布與適用 OS、標記與事件、分批派送;2-2 Agent:派發更新包、移除更新包)。
> 範圍:**只動 NetOps**(`backend/`、`frontend/`、`ad-agent/`、`netops-ad-receiver`);不動 RustIt、GigaItApp。WSUS 與 GPO 的一次性設定由需求方 / 網管在主控台手動做(§6.3、§7.3)。
> 相關文件:[SMARTIT-PLAN.md](SMARTIT-PLAN.md)(SI / P1–P11,已上正式區)、[AD-AGENT-PLAN.md](AD-AGENT-PLAN.md)(ad-agent、receiver,D49)、[AD-OBJECT-VPN-PLAN.md](AD-OBJECT-VPN-PLAN.md)(AD 物件同步,供「依物件分批」)、[INCIDENT-REPORT-PLAN.md](INCIDENT-REPORT-PLAN.md)(事件單 IR,D51)。

---

## 0. 建議摘要

1. **WSUS 有在運作但幾乎沒管到電腦**(2026-12-10 實測,§2.2;**主因是 WSUS 內容磁碟 E: 已滿**,861 個已核准更新沒有檔案;另有約 149 台活躍電腦所在 OU 沒套 WSUS GPO):每天同步正常、**所有更新自動核准**,但只登記 101 台、近 7 天回報只有 18 台(AD 有 372 台活躍電腦)。所以第一步是 **KB-0「WSUS 納管」**:查清楚為什麼 GPO 套了卻沒回報、把電腦接回 WSUS、關掉全自動核准改由 NetOps 分環核准;**沒接回 WSUS 的電腦,方案 A 管不到**。
2. **安裝(A)= NetOps 代替網管在 WSUS 按「核准」**:ad-agent 的 WSUS 模組依 NetOps 的派送計畫,對指定的 WSUS 電腦群組核准 KB;電腦照原本 GPO 排程自己裝。**沒核准 = 不會裝**,所以「暫緩」在 WSUS 管理的電腦上是真的擋得住。
3. **移除(B)= GPO 排程工作 + 共用資料夾的工作清單**:網管一次性建好 GPO(只套在 AD 群組 `NetOps-KB-Remove`);ad-agent 把要移除的電腦加進該群組、寫工作清單,電腦上的排程工作用 DISM 移除並回寫結果;同時在 WSUS 對該 KB 取消核准,避免裝回來。
4. **ad-agent 改成「也能收工作」**:Agent 每 30 秒向 receiver 拉工作(只接受固定幾種工作類型,參數驗證),做完回報結果;NetOps 不直接連 WSUS、不直接寫 AD。
5. **KB 狀態與分布以 WSUS 為主、SmartIT 為輔**:WSUS 知道每台電腦對每個 KB 的狀態(已裝 / 需要 / 失敗 / 不適用),比 SmartIT 的安裝紀錄準;不在 WSUS 管理的電腦才用 SmartIT 推算。微軟 CVE、嚴重度用 MSRC API,已知問題用既有 release health。
6. **分環**:試點(S18 資訊)→ 第一批 → 全部,對應 WSUS 電腦群組 `NetOps-R0/R1/R2`;前一環成功率與觀察天數達標才可放行下一環(人工按)。

## 1. 目標與範圍

| 需求 | 本企劃做法 |
| --- | --- |
| 2-1-1 KB 列表 | 「Windows 更新合規」新增分頁「KB 目錄」:WSUS 已同步的 KB + SmartIT 出現過的 KB |
| 2-1-2 微軟連動 | 每個 KB:標題、發布日、分類、適用產品、取代關係(WSUS)+ CVE 與嚴重度(MSRC)+ 已知問題(release health) |
| 2-1-3 安裝分布 | 每個 KB:已裝 / 需要未裝 / 失敗 / 不適用 / 未受 WSUS 管理的電腦數與清單 |
| 2-1-4 標記、事件、派發紀錄 | KB 公司狀態;事件單連動;每次核准 / 移除的工作與結果寫進 KB 歷程與事件單 |
| 2-1-5 分批派送 | 派送計畫:環、目標(AD OU / 群組、部門、標記、清單)、適用條件;依環核准 |
| 2-2-1 派發更新包 | ad-agent WSUS 模組:核准 / 取消核准、管理 NetOps 電腦群組(A) |
| 2-2-2 移除更新包 | ad-agent 移除工作 + GPO 排程工作(B) |
| 不做 | 從 DC 遠端執行指令到電腦(要存網域管理員帳密);自動依條件安裝 / 移除(一律人工建計畫、按放行);自動重開機;驅動程式、Office C2R、Store App 更新;修改既有 GPO(新 GPO 由網管手動建) |

## 2. 現況

### 2.1 資料

| 項目 | 現況 |
| --- | --- |
| SmartIT `hotfix` / `hotfixlog` | 約 2.4 萬 / 6.7 萬列,NetOps 已用來算「最後 OS 更新」、失敗排行(SMARTIT-PLAN §5);修補管理表全空 |
| 微軟已知問題(P1) | `infra/ms-release-health.ts` 已抓 release health,依 KB 對照;主機 2、3 連得到 MSRC API(SMARTIT-PLAN Q5) |
| ad-agent | 只送事件與心跳(單向),沒有收工作的通道 |

### 2.2 網域與 WSUS(2026-12-10 GSMC-DC1 唯讀查詢)

| 項目 | 結果 |
| --- | --- |
| 網域 | `gsmc.com.tw`(子網域 `yc.gsmc.com.tw`);DC:GSMC-DC1 `10.10.130.3`(2019)、DC2 `.4`(2022)、DC3 `.5`(2022) |
| 電腦物件 | 439(啟用中 30 天內登入 372);Windows 11 專業版 209 + Pro 14、Windows 10 專業版 149、Windows 7 26(已停止支援,WSUS 也不會再有更新)、Server 數台 |
| WSUS 伺服器 | `GSMC-Wsus` `http://10.10.130.213:8530`(DC 連得到);DC 沒有 WSUS 管理模組,**同步與核准狀況未知** |
| WSUS GPO | `S05-WSUS-Apply-Lv4`、`G05-WSUS-Apply-Lv4`(`AUOptions=4` 自動安裝,每週二 12:00;重開機前提醒 30 分鐘)、`G01-WSUS-Apply-Lv3`(`AUOptions=3` 下載後通知;連結 `Computers_mnt` 各 OU);`UseWUServer=1`。連結到 `GigaSolar_Computer_List/Computers/Computers-S1300 … S6100` 等部門 OU |
| 用戶端目標 | GPO 中沒看到 `TargetGroupEnabled`;WSUS 實測為**伺服器端指派群組**(Q2 已確認) |
| **WSUS 實測(2026-12-10 GSMC-Wsus 唯讀 PowerShell)** | Windows Server 2019(WSUS 10.0.17763)、port 8530;**每天自動同步 1 次,最後同步 2026-12-09 04:13 成功**;分類:安全性更新、更新、更新彙總套件、重大更新;產品:Windows 10、Windows 11、Office 2010 / 2013 / 2016、.NET 5 / 6 / 7 |
| WSUS 電腦 | **只登記 101 台,全部在「尚未指派的電腦」**(沒有自訂群組);**近 7 天有回報只有 18 台**(S1400、S35xx、S41xx–S415x 等),83 台超過 30 天沒回報;65 台需要更新、25 台有安裝錯誤(以 WSUS 資料為準)。AD 啟用中、30 天內登入的電腦有 372 台 → **大多數電腦實際上沒有在用 WSUS**(直連微軟或 GPO 未生效),這和需求方「自行連到微軟更新」的認知一致 |
| WSUS 核准 | 自動核准規則 `update security patches` **啟用、套用所有電腦、沒有限制分類與產品** → 同步進來的更新**全部自動核准**(近 45 天 48 個全部已核准,含 2026-12 累積更新 KB5135566,12-09 同步當天核准);預設規則停用。共 19,681 個更新,已核准 7,091、拒絕 1,247 |
| **WSUS 沒接到電腦的原因(2026-12-10 排查,唯讀)** | ① **WSUS 內容磁碟 E:(`E:\WSUS`,1.32 TB)只剩約 1.6 MB**:事件 364「內容檔案下載失敗,原因:磁碟的空間不足」、10042「內容磁碟可用空間少於 200 MB」、10032「無法下載某些更新」;**861 個已核准更新缺檔案**,電腦掃得到但下載不到。全自動核准(含 Office、.NET、所有分類)把磁碟塞滿是主因。② 事件 13032「78 台超過 30 天未回報」、13001「安裝失敗率 > 10%」;抽樣 30 秒內沒有任何用戶端連到 8530。③ GPO 涵蓋:AD 30 天內活躍的用戶端 362 台中,約 **213 台所在 OU 有連結 WSUS GPO**,約 **149 台沒有**(`Certone-Computer-USB-RO` 109、`尚未歸類` 13、預設 `CN=Computers` 11、`CHT-THA` 6、`Certone-Computer-USB-RW` 5、`CA-US` 4、`it-test-gpo` 3 等)。④ WSUS 裡 101 筆中很多是舊網域 `gsc.com.tw` 的電腦名稱(舊紀錄,未清理);近 7 天回報的 18 台都是 gsmc。⑤ WSUS 主機是 **WORKGROUP**(沒加入網域),同機另有 FTP 與 `gigasolar` 網站;WSUS 網站沒有 IIS 記錄檔可查 |
| 未套 WSUS 的電腦 | 不在上述 OU 的電腦直連微軟,A 管不到(畫面列「未受 WSUS 管理」) |

## 3. 微軟資料來源

| 來源 | 內容 | 用法 |
| --- | --- | --- |
| WSUS(經 ad-agent) | WSUS 已同步的更新:KB、標題、分類(安全性 / 累積 / Feature Pack…)、適用產品、取代 / 被取代、發布日;每台電腦對每個更新的狀態 | KB 主檔與安裝分布的主要來源 |
| MSRC Security Update Guide API(`api.msrc.microsoft.com/cvrf/v3.0`) | 每月 CVE、嚴重度、修補 KB、受影響產品 | 補 CVE 與嚴重度 |
| Windows release health(已在用) | 各版本更新歷程、已知問題與緩解 | 已知問題;觀察期每天比對 |

- 新增 `infra/ms-update-catalog.ts`(MSRC);沿用 `infra/ms-release-health.ts`。連不到時沿用上一次資料並標「資料日期」,不回 5xx(同 P1)。
- 累積更新(LCU)每版本只看最新:「需要未裝」以 WSUS 的 `Needed` 狀態為準(WSUS 已處理取代關係)。

## 4. ad-agent 的工作通道(A、B 共用)

### 4.1 拉工作(pull)

receiver 不主動連 Agent。Agent 每 30 秒(可設定)呼叫:

| 端點 | 說明 |
| --- | --- |
| `GET /ad/v1/jobs` | 取該 Agent(依 Token 對應)待做的工作,一次最多 10 筆;工作存 Redis `netops:ad:jobs:{computer}`,由 `netops-api` 寫入 |
| `POST /ad/v1/job-results` | 回報結果(狀態、輸出摘要、錯誤代碼),receiver 寫 Redis Stream,`netops-api` 讀取後寫 SQL Server |

### 4.2 工作類型(白名單,其餘一律拒絕)

| 類型 | 執行位置 | 參數 | 說明 |
| --- | --- | --- | --- |
| `wsus.sync-report` | WSUS 模組 | 無 | 上傳 KB 清單、電腦清單與群組、每台 × 追蹤中 KB 的狀態(每天 1 次 + 按鈕觸發) |
| `wsus.group.set-members` | WSUS 模組 | `group`(只允許 `NetOps-` 開頭)、`computers[]` | 設定 NetOps 環群組的成員 |
| `wsus.approve` | WSUS 模組 | `updateId`、`group`(只允許 `NetOps-`)、`action`(`install` / `notApproved`)、`deadline?` | 核准 / 取消核准 |
| `wsus.decline` | WSUS 模組 | `updateId` | 拒絕(整個 WSUS 都不再派);需第二人核可 |
| `ad.remove-group.set-members` | DC | `computers[]` | 設定 AD 群組 `NetOps-KB-Remove` 成員(**只能動這一個群組**) |
| `kb.remove.publish` | DC | `kb`、`computers[]`、`jobId` | 寫移除工作清單到共用資料夾(§7) |
| `kb.remove.collect` | DC | 無 | 讀回結果檔並上傳 |

- 參數由 Agent 再驗證一次(群組名稱前綴、`KB\d{6,8}`、電腦名稱格式、每筆上限 200 台);**Agent 不執行任意命令**。
- WSUS 模組執行固定的 PowerShell 腳本(隨 Agent 發佈、簽章,Agent 驗證雜湊後才執行,參數以 JSON 檔傳入,不組命令列)。
- 工作有效期限 24 小時,逾期未取走就標「逾時」;同一 Agent 串行執行。

### 4.3 WSUS 模組放在哪裡(Q3)

| 選項 | 做法 | 評估 |
| --- | --- | --- |
| **W1(建議)** | 在 **GSMC-Wsus 主機**也裝 ad-agent(`[wsus] enabled = true`、事件收集關閉),以本機 `SYSTEM` 使用 WSUS API | WSUS API 本機就有,不用額外授權;一台一把 Token |
| W2 | DC 上的 ad-agent 遠端連 WSUS | DC 要裝 WSUS 管理工具(`UpdateServices-RSAT`),且要把 `GSMC-DC1$` 加入 GSMC-Wsus 的「WSUS Administrators」 |

## 5. KB 目錄資料(NetOps)

儲存:**SQL Server `netops` schema**(沿用 D51;要套 migration,屬敏感變更)。

| 表 | 內容 |
| --- | --- |
| `kb_item` | KB 主檔:`kb`、WSUS `updateId`(一個 KB 可對應多個 updateId,依產品 / 架構分)、標題、分類、發布日、適用產品、取代 / 被取代、CVE 數、最高嚴重度、說明連結、來源、最後更新時間 |
| `kb_status` / `kb_status_history` | 公司狀態與異動(只能新增;系統自動紀錄 `by = system`) |
| `kb_endpoint_state` | 每台 × 追蹤中 KB 的最新狀態(WSUS 回報;每天覆蓋,保留最後一次) |
| `kb_rollout` / `kb_rollout_ring` / `kb_rollout_target` | 派送計畫、環、電腦與結果 |
| `ad_agent_job` | 工作佇列與結果(類型、參數、建立人、核可人、狀態、結果摘要);稽核用,保留 3 年 |

## 6. 功能(2-1、2-2-1:安裝走 WSUS)

### 6.1 KB 目錄

「SmartIT 端點資訊 › Windows 更新合規」新增分頁 **「KB 目錄」**(之後可改名「Windows 更新」群組):

- **指標卡**:本月新發布、觀察中、核准派送中、暫緩、有已知問題、有失敗、**未受 WSUS 管理的電腦數**、**WSUS 最後同步時間**(超過 2 天標紅)。
- **清單**:KB、標題、分類、發布日、CVE / 嚴重度、已裝 / 需要 / 失敗 / 不適用台數、已知問題、公司狀態;篩選、排序、匯出 CSV。
- **KB 明細抽屜**:微軟資訊、依 OS 版本的分布(點數字看電腦清單,可直接加入派送計畫)、歷程(狀態異動、自動紀錄、派送與移除結果)。

### 6.2 標記與事件(2-1-4)

| 公司狀態 | 意義 | 對 WSUS 的影響 |
| --- | --- | --- |
| 新發布 | WSUS 同步到新 KB,系統自動建立 | 不核准 |
| 觀察中 | 觀察微軟與公司內是否有問題(預設 7 天) | 只核准 R0 試點(若網管選擇在觀察期試點) |
| 核准 | 可派送 | 依環核准 |
| 暫緩 | 有問題先不裝(必填原因、可設有效到) | 對所有 `NetOps-` 群組取消核准 |
| 撤回 | 已裝的要移除 | 取消核准 + 建立移除計畫(§7) |
| 不適用 / 已取代 | 公司沒有適用電腦或已被新 KB 取代 | 無 |

- **事件單**(IR 來源新增 `winupdate`,key 類型 `kb`):「開始觀察」可勾「建立事件單」;之後自動寫入時間軸:微軟新增 / 更新已知問題、公司內失敗台數增加、每一環核准 / 移除的開始與結果、狀態變更。
- 「網路上是否有問題」第一版用微軟已知問題 + 公司失敗率;社群連結手動貼進事件單;可按「AI 整理」(沿用 P2,只送統計)。

### 6.3 分批派送(2-1-5)

| 步驟 | 內容 |
| --- | --- |
| 0. 一次性準備(網管) | 在 WSUS 主控台建電腦群組 `NetOps-R0`、`NetOps-R1`、`NetOps-R2`;確認 WSUS 是「伺服器端指派群組」;確認沒有自動核准規則會繞過 NetOps(Q4) |
| 1. 選目標 | AD OU / 群組(AO 網域物件)、NaNa 部門(S18 專區)、SmartIT 標記(排除「例外」)、OS 版本、手動清單 |
| 2. 自動篩選 | 該電腦在 WSUS 有登記、WSUS 狀態為「需要」、最近 7 天有向 WSUS 回報、沒有「例外」標記;排除的列出原因(例:未受 WSUS 管理) |
| 3. 分環 | 預設 R0 試點(S18,≤ 10 台)→ R1(約 20%)→ R2(其餘);各環成員由 `wsus.group.set-members` 寫入 |
| 4. 放行 | 每環按「放行」→ `wsus.approve` 對該環群組核准;可設**期限**(WSUS deadline,到期強制安裝);> 20 台或含 `wsus.decline` 需第二人核可 |
| 5. 進度 | 每天 `wsus.sync-report`(可按鈕立即)更新每台狀態;電腦依原 GPO 排程安裝(Lv4 週二 12:00、Lv3 要使用者按) |
| 6. 下一環條件 | 前一環成功率 ≥ 95%、完成後過 N 天(預設 2)、期間沒有新的已知問題;網管可覆寫並留紀錄 |

- 一台電腦同時只能在一個 `NetOps-` 群組;WSUS 原本的群組不動(電腦可同時在原群組,核准以聯集計,所以**原群組若已核准,NetOps 擋不住**,畫面要提示)。
- 安裝速度受 GPO 排程影響,不是即時;要更快可設 deadline。

## 7. 功能(2-2-2:移除走 GPO + 排程工作)

### 7.1 流程

```mermaid
sequenceDiagram
  participant UI as NetOps 畫面
  participant API as netops-api
  participant AG as ad-agent(DC)
  participant WS as ad-agent(WSUS)
  participant SH as 共用資料夾 NetOps$
  participant PC as 電腦(GPO 排程工作)
  UI->>API: 建立移除計畫(KB、電腦、環)
  API->>WS: wsus.approve notApproved(避免裝回)
  API->>AG: ad.remove-group.set-members + kb.remove.publish
  AG->>SH: 寫 jobs/remove.json(KB、電腦、jobId、雜湊)
  Note over PC: GPO 套用後(最多約 90–120 分鐘)<br/>開機與每 4 小時執行一次
  PC->>SH: 讀 remove.json,本機名稱在清單內才執行
  PC->>PC: DISM 找 KB 套件 → /Remove-Package /NoRestart
  PC->>SH: 寫 results/<電腦>-<jobId>.json
  API->>AG: kb.remove.collect
  AG->>API: 結果(成功 / 需重開機 / 不支援 / 失敗)
```

### 7.2 電腦端腳本 `kb-remove.ps1`

- 放共用資料夾,**簽章**;GPO 執行原則只允許已簽章腳本。只做一件事:讀清單 → 驗證 `KB\d{6,8}` 與本機名稱 → DISM 找套件(`/Get-Packages`、比對 `KBxxxxxxx`)→ 永久套件回 `UNINSTALL_NOT_SUPPORTED` → `/Remove-Package /Quiet /NoRestart` → 回寫結果(`exit_code`、`reboot_required`、套件名稱、DISM 記錄最後 20 行)。
- **不自動重開機**;需重開機的電腦在畫面列出,由 IT 通知使用者。
- 同一 `jobId` 已有結果檔就不重做(冪等)。

### 7.3 一次性準備(網管手動)

| 項目 | 內容 |
| --- | --- |
| AD 群組 | `NetOps-KB-Remove`(全域安全性群組),放在網管指定的 OU |
| 共用資料夾 | 例 `\\GSMC-DC1\NetOps$`(或 NAS):`jobs\`(Domain Computers 唯讀、DC / 管理員可寫)、`results\`(Domain Computers 只能建立檔案、不能讀別人的)、`scripts\`(唯讀) |
| GPO | `NetOps-KB-Remove`:電腦設定 › 喜好設定 › 排程工作(SYSTEM、開機時與每 4 小時,執行 `scripts\kb-remove.ps1`);**安全性篩選只給 `NetOps-KB-Remove` 群組**;連結到電腦所在 OU |
| ad-agent 權限 | DC 上 `SYSTEM` 本來就能改 AD 群組;Agent 程式內只允許改 `NetOps-KB-Remove` 這一個群組 |

### 7.4 限制

- 累積更新(LCU)的移除常要 10–40 分鐘且需重開機;SSU 等永久套件移不掉。
- 移除後若 WSUS 原群組仍核准該 KB,下次排程會裝回 → 撤回時畫面要列出「其他群組仍核准」。
- 未受 WSUS 管理(直連微軟)的電腦移除後也會被 Windows Update 裝回,只能暫停更新或改套 WSUS GPO。

## 8. 架構

```mermaid
flowchart LR
  MSRC["MSRC API"] --> API
  RH["release health"] --> API
  SM[("SmartIT(唯讀)")] --> API
  subgraph NetOps
    API["netops-api<br/>KB 目錄 · 計畫 · 工作佇列"]
    DB[("SQL Server netops")]
    RC["netops-ad-receiver<br/>/ad/v1/jobs · job-results"]
    UI["Windows 更新合規"]
  end
  API <--> DB
  UI --> BFF["Gateway BFF"] --> API
  API -->|"Redis 工作佇列"| RC
  RC <-->|"pull 每 30 秒"| WSA["ad-agent(GSMC-Wsus)<br/>WSUS 模組"]
  RC <-->|"pull 每 30 秒"| DCA["ad-agent(GSMC-DC1)<br/>AD 群組 · 工作清單"]
  WSA --> WSUS[("WSUS 10.10.130.213")]
  WSUS -->|"GPO:UseWUServer"| PCS["員工電腦"]
  DCA --> SH[("NetOps$ 共用資料夾")]
  SH -->|"GPO 排程工作:kb-remove.ps1"| PCS
```

## 9. 權限與 API

| 節點 | 種類 | includes | 角色 |
| --- | --- | --- | --- |
| KB 目錄分頁 | 沿用 `netops.winupdate-page.read` | `netops.endpoint.read`、`netops.kb.read` | admin |
| `netops.winupdate-kb.mark` 改狀態 / 標記 | button | `netops.kb.write` | admin |
| `netops.winupdate-kb.rollout` 建立派送 / 移除計畫、放行 | button | `netops.kb-rollout.write` | admin |
| `netops.winupdate-kb.approve2` 第二人核可 | button | `netops.kb-rollout.approve` | admin(與建立人不同人) |

| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| GET | `/kbs`、`/kbs/{kb}`、`/kbs/export`、`/kbs/{kb}/endpoints`、`/kbs/{kb}/history` | 目錄、明細、CSV、電腦清單、歷程 |
| PUT | `/kbs/{kb}/status` | 改狀態(帶 `version`) |
| POST | `/kb-catalog-refreshes` | 立即重抓(MSRC + `wsus.sync-report`,冷卻 10 分鐘) |
| GET / POST | `/kb-rollouts`、`/kb-rollouts/{id}` | 計畫清單 / 建立 / 明細(`action` = `install` / `remove`) |
| POST | `/kb-rollouts/{id}/previews` | 算出可做 / 排除清單(不寫入) |
| POST | `/kb-rollouts/{id}/rings/{ring}/releases`、`/approvals` | 放行一環 / 第二人核可 |
| GET | `/ad-agent-jobs` | 工作與結果(稽核) |

錯誤代碼草案(新增前對 Gateway `docs/`):`NETOPS_KB_NOT_FOUND`(404)、`NETOPS_KB_CATALOG_UNAVAILABLE`(424)、`NETOPS_ROLLOUT_RING_BLOCKED`(409)、`NETOPS_ROLLOUT_APPROVAL_REQUIRED`(409)、`NETOPS_AD_AGENT_OFFLINE`(424,對應的 Agent 離線,工作不送出)。

## 10. 工作分批

> **2026-12-11 範圍調整**:需求方決定 **KB-0(WSUS 納管)暫停**、**派送相關(KB-2 ~ KB-5)維持暫停**;**KB-1 改以 SmartIT(唯讀)+ MSRC + Release Health 為資料來源**,並提前納入 §6.2 標記與事件單連動(本次不建 `kb_endpoint_state`、`kb_rollout*`、`ad_agent_job`,畫面不放 WSUS 指標與欄位,且於「核准 / 暫緩 / 撤回」旁註明「目前只記錄,派送功能上線後才會作用」)。權限改用 `netops.kb-catalog.read` / `netops.kb-catalog.write`(避開既有知識庫的 `netops.kb.read` / `netops.kb.write`)。

| 批 | 內容 | 依賴 |
| --- | --- | --- |
| KB-0 | **〔2026-12-11 暫停〕WSUS 納管**(現況與原因已於 2026-12-10 查明,§2.2):① **先救磁碟**:WSUS 主控台「伺服器清理精靈」(拒絕已取代與過期更新、刪除不需要的更新檔案)、自動核准規則限縮產品與分類(先拿掉不需要的 Office 2010 / 2013、.NET 5 / 6 / 7 等)、必要時擴充 E: 或改「只在核准後才下載」,清到缺檔 861 → 0;② 清掉 WSUS 中 `gsc.com.tw` 舊紀錄;WSUS GPO 連到還沒涵蓋的 OU(`Certone-Computer-*`、`尚未歸類`、`CHT-THA`、`CA-US`;放在預設 `CN=Computers` 的 11 台要先移到 OU);抽 2–3 台「有 GPO 卻沒回報」的電腦跑 `gpresult /r`、看 WindowsUpdate 原則機碼與 `Get-WindowsUpdateLog`;③ 目標:近 7 天回報台數接近 AD 活躍電腦數;④ 建 `NetOps-R0/R1/R2` 群組;⑤ 在 KB-4 上線前把 `update security patches` 規則改為只核准定義檔等非品質更新(或停用),品質更新改由 NetOps 分環核准 | 需求方 / 網管(暫停) |
| KB-1 | **〔進行中,改以 SmartIT + MSRC 為資料來源〕**微軟資料(MSRC)、KB 主檔 / 狀態 / 歷程 migration(`kb_item`、`kb_status`、`kb_status_history`);KB 目錄分頁與抽屜(SmartIT 推算安裝分布 + MSRC + Release Health + Win7 停止支援區)、公司狀態標記與事件單連動(不含派送與 WSUS) | 無(改依既有 SmartIT / Release Health / IR) |
| KB-2 | **〔暫停〕**ad-agent 工作通道(receiver `/ad/v1/jobs`、`job-results`;Agent pull、白名單、驗證);WSUS 模組 `wsus.sync-report`(唯讀) | KB-0、AD-AGENT 現有架構 |
| KB-3 | **〔暫停〕**KB 目錄接入 WSUS 狀態(`kb_endpoint_state`) | KB-1、KB-2 |
| KB-4 | **〔暫停〕**安裝(A):`wsus.group.set-members`、`wsus.approve`;派送計畫、分環、放行、第二人核可 | KB-3、網管建 `NetOps-R*` 群組 |
| KB-5 | **〔暫停〕**移除(B):`ad.remove-group.set-members`、`kb.remove.publish / collect`、`kb-remove.ps1`(簽章)、GPO 設定手冊 | KB-2、網管建 GPO 與共用資料夾 |
| KB-6 | 測試區驗收、文件(API、DATABASE、ARCHITECTURE 新決策、RUNBOOK-ad、手冊)、正式區上架 | 各批對應驗收 |

- KB-1 唯讀可先上;KB-2 起動 ad-agent,要改版、S1 簽章、需求方在 DC 與 WSUS 主機升級。
- 分工建議:Agent、後端、migration、腳本由 Claude;前端可交 Gemini;migration、compose、RBAC、CI、GPO 設定手冊互相審查。

## 11. 待決事項

**需求方 2026-12-10 決定:Q3、Q5–Q11 全部照建議;Q1、Q2、Q4 同日經 GSMC-Wsus 唯讀實測確認(見下表與 §2.2)。**

| # | 問題 | 建議 |
| --- | --- | --- |
| Q1 | WSUS 現況 | **已確認**:同步與核准正常,但只登記 101 台、近 7 天回報 18 台 → 先做 KB-0 WSUS 納管 |
| Q2 | WSUS 群組指派方式 | **已確認:伺服器端指派**,NetOps 可用 API 把電腦移到 `NetOps-R*` |
| Q3 | WSUS 模組裝在哪 | **W1**:GSMC-Wsus 主機另裝一份 ad-agent |
| Q4 | 現有自動核准規則 | **已確認**:`update security patches` 對所有電腦自動核准全部更新;KB-4 上線前改為只核准非品質更新(或停用),品質更新由 NetOps 分環核准。調整時機由需求方決定(改了之後,沒被 NetOps 核准的更新就不會裝) |
| Q5 | 移除用的共用資料夾位置 | DC 的 `NetOps$`(只放小檔);或 NAS(要確認 Domain Computers 可讀) |
| Q6 | 觀察天數、環、放行條件 | 觀察 7 天;R0 S18 ≤ 10 台 / R1 20% / R2 其餘;成功率 ≥ 95% 且過 2 天 |
| Q7 | 第二人核可門檻 | 安裝 > 20 台、所有移除、所有 `wsus.decline` |
| Q8 | 未受 WSUS 管理的電腦 | 只列清單;要納管就由網管把 WSUS GPO 連到那些 OU |
| Q9 | Windows 7(26 台) | 不派送,列在「停止支援」與汰換建議 |
| Q10 | KB 資料存 SQL Server `netops` | 是(沿用 D51,要套 migration) |
| Q11 | 新 LCU 自動進「觀察中」、事件單 | 自動進觀察中;事件單由網管勾選才開 |
