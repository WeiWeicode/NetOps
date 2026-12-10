# Windows 更新合規:KB 目錄、微軟連動與 Agent 分批派送 / 移除企劃(KB)

> 狀態:**草案,待需求方決定 §11**(2026-12-10 Claude 撰寫)。時程以 NexusPlan 甘特圖為準,本文件不列日期。
> 需求來源:需求方 2026-12-10:「SmartIT 與 Agent 新增功能,目標是能更方便使用微軟更新」(2-1 Windows 更新合規:KB 列表、微軟連動、安裝分布與適用 OS、標記與事件、分批派送;2-2 Agent:派發更新包、移除更新包)。
> 跨 repo:**2-1 在 NetOps**(「SmartIT 端點資訊 › Windows 更新合規」擴充);**2-2 在 RustIt**(RustAgent + ItAgentBack),並延伸 RustIt `docs/KB-UNINSTALL-DESIGN.md`(草案,尚未實作)。動 RustIt、GigaItApp、Gateway 路由前要先取得同意(工作區 AGENT.md §4-2)。
> 相關文件:[SMARTIT-PLAN.md](SMARTIT-PLAN.md)(SI / P1–P11,已上正式區)、[INCIDENT-REPORT-PLAN.md](INCIDENT-REPORT-PLAN.md)(事件單 IR)、[AD-OBJECT-VPN-PLAN.md](AD-OBJECT-VPN-PLAN.md)(AD 物件,供「依物件分批」用)、RustIt `docs/KB-UNINSTALL-DESIGN.md`、RustIt P7 軟體派送(批次、第二人核可、NAS 軟體目錄、S1 簽章)。

---

## 0. 建議摘要

1. **SmartIT 唯讀、不能派送**;派送與移除一律走 **RustIt Agent**(endpoint-server 指令通道)。所以**能派送的範圍 = 已裝 RustIt Agent 的電腦**,目前只有少數幾台。KB 目錄與合規分析可以先用 SmartIT 全公司的資料做,派送要和 RustIt 推廣一起規劃(§11 Q1)。
2. **微軟資料用官方來源自動抓**:MSRC Security Update Guide API(CVRF,每月 KB、適用產品 / 組建、CVE、嚴重度、取代關係、需不需要重開機)+ 已在用的 Windows release health(各版本更新歷程、已知問題)。主機 2、3 容器已驗證連得到 MSRC API(SMARTIT-PLAN Q5)。
3. **更新包(`.msu`)由 IT 從 Microsoft Update Catalog 下載後上傳到 RustIt 軟體目錄**(沿用 P7 的 NAS + SHA-256 + 簽章檢查);第一版不做自動下載(§11 Q3)。
4. **每個 KB 有「公司狀態」**:新發布 → 觀察中 → 核准 → 派送中 → 完成,或暫緩 / 撤回 / 不適用;新 KB 發布時自動建立「觀察中」,並可一鍵開事件單,觀察期內每天自動比對微軟已知問題,有新的就自動寫進事件單時間軸。
5. **分批派送採「環(ring)」**:試點(網通 / IT 專區 S18)→ 第一批 → 全部;每環依條件自動篩出可裝的電腦(OS 版本 / 組建適用、還沒裝、沒被更新的 KB 取代、Agent 在線、磁碟夠、沒有待重開機、沒被標「例外」),目標可以用 AD OU / 群組、NaNa 部門、SmartIT 標記或手動清單選。前一環成功率與觀察天數達標才可放行下一環(人工按)。
6. **Agent 新增 `system.update.install`,並把已設計的 `system.update.uninstall` 一起實作**;兩者都**永不自動重開機**,沿用 `system.reboot` 由 IT 決定;超過 20 台沿用第二人核可。
7. **先確認公司的 Windows Update 管理方式**(WSUS / GPO / 直接連微軟):電腦若照常自動從微軟更新,「暫緩」擋不住安裝;要真的控管就要搭配 GPO 延後更新(§11 Q2)。

## 1. 目標與範圍

| 需求 | 本企劃做法 | repo |
| --- | --- | --- |
| 2-1-1 KB 列表 | 「Windows 更新合規」新增分頁「KB 目錄」:SmartIT 有的 KB 全部列出 | NetOps |
| 2-1-2 微軟連動 | 每個 KB 帶出微軟資訊:標題、發布日、種類、修補的 CVE 與最高嚴重度、取代 / 被取代、已知問題、說明文章 | NetOps |
| 2-1-3 安裝分布 | 每個 KB:已裝 / 失敗 / 適用但未裝 / 已被取代的電腦數與清單;適用的 OS 與組建 | NetOps |
| 2-1-4 標記、事件、派發紀錄 | KB 公司狀態與標記;串事件單;派發紀錄(哪一環、哪幾台、結果)寫進 KB 歷程與事件單 | NetOps |
| 2-1-5 分批派送 | 派送計畫:環、目標(物件 / 部門 / 標記 / 清單)、適用條件;經 BFF 呼叫 RustIt 批次 API | NetOps + RustIt(+ Gateway 路由) |
| 2-2-1 派發更新包 | Agent `system.update.install` | RustIt |
| 2-2-2 移除更新包 | Agent `system.update.uninstall`(實作 KB-UNINSTALL-DESIGN U1–U5) | RustIt |
| 不做 | 寫入 SmartIT;自動依條件安裝 / 移除(一律由 IT 建計畫、按放行);驅動程式、Office C2R、Defender 定義檔、Store App 更新;自動重開機 | — |

## 2. 現況與缺口

| 項目 | 現況 | 缺口 |
| --- | --- | --- |
| SmartIT `hotfix` / `hotfixlog` | 約 2.4 萬 / 6.7 萬列;NetOps 已用來算「最後 OS 更新」、失敗排行(SMARTIT-PLAN §5) | 沒有以 KB 為主體的檢視;`hotfixlog.title` 裡的 KB 要用正規表示式抽出 |
| SmartIT 修補管理 | `patch_*`、`kbid_mapping_computer`、`cve_*` **全空**;派送表全空 | SmartIT 不能派送,也沒有 KB ↔ CVE 對照 → 改用 MSRC |
| 微軟已知問題(P1) | `infra/ms-release-health.ts` 已抓 release health 7 頁,依 KB 對照 | 只用在「已裝的 KB 有沒有已知問題」,沒有存 KB 主檔 |
| RustIt Agent 已裝 KB | `security.recent_hotfixes` **只留 8 筆**(KB-UNINSTALL-DESIGN U1 要改 200) | 合規要完整清單 |
| RustIt 移除 KB | 只有設計草案(`system.update.uninstall`,未實作,§9 五題未回) | 要實作 |
| RustIt 安裝 KB | KB-UNINSTALL-DESIGN §7 寫「不做」 | **本企劃改為要做**,需求方確認後修改該文件 |
| RustIt 覆蓋率 | 測試 VM + 正式區少數電腦 | SmartIT 約 283 台在用;派送只能到 RustIt 那幾台 |
| 電腦對應 | SmartIT 以 `serial` 為主鍵;RustIt 以 device id | 用「電腦名稱 + MAC」對應,對不到的列出 |

## 3. 微軟資料來源

| 來源 | 內容 | 用法 |
| --- | --- | --- |
| **MSRC Security Update Guide API**(`api.msrc.microsoft.com/cvrf/v3.0`,免金鑰) | 每月(Patch Tuesday)一份:CVE、受影響產品(含 Windows 版本 / 組建)、修補 KB、嚴重度、取代的 KB(Supersedence)、是否需重開機、Catalog 下載連結 | 每天抓本月與上月;建立 / 更新 KB 主檔與「適用 OS」 |
| **Windows release health**(已在用,P1) | 各版本更新歷程(KB、OS 組建、發布日、Preview / OOB)、已知問題與緩解 | 補 MSRC 沒有的非安全性 / Preview / OOB 更新;已知問題每天比對 |
| Microsoft Update Catalog(`catalog.update.microsoft.com`) | `.msu` 下載 | **IT 手動下載**後上傳 RustIt 軟體目錄;畫面提供連結。沒有官方 API,不做爬取 |

- 抓取放 `infra/ms-update-catalog.ts`(新)與既有 `infra/ms-release-health.ts`;解析與判斷是純函式。連不到時沿用上一次資料並標「資料日期」,不回 5xx(同 P1)。
- 適用判斷:**累積更新(LCU)是「每個版本只要最新那一個」**,所以「缺少」以「該電腦的 OS 版本是否已裝這個 KB 或取代它的更新 KB」計,不把舊 LCU 算成缺少。

## 4. KB 目錄資料(NetOps)

儲存:**SQL Server `netops` schema**(沿用 D51 帳號與 Drizzle;KB 狀態、標記歷程、派送紀錄需要交易與長期保存;要套 migration,屬敏感變更)。

| 表 | 內容 |
| --- | --- |
| `kb_item` | KB 主檔:`kb`(PK,`KB\d{6,8}`)、標題、種類(LCU / SSU / OOB / Preview / .NET / 其他)、發布日、來源(msrc / release-health / smartit-only)、適用產品與組建(JSON)、CVE 數、最高嚴重度、取代的 KB、被誰取代、需重開機、說明連結、Catalog 連結、最後抓取時間 |
| `kb_status` | 公司狀態:`kb`、狀態、觀察開始 / 預計結束、備註、有效到、綁定的事件單編號、版本號(樂觀鎖) |
| `kb_status_history` | 狀態 / 標記異動(只能新增):時間、人、舊 → 新、備註;**系統自動寫入**(新發布、已知問題變化、派送結果)也記在這裡,`by = system` |
| `kb_rollout` | 派送計畫:`id`、`kb`、動作(install / uninstall)、環、目標條件(JSON)、狀態(草稿 / 待核可 / 執行中 / 完成 / 取消)、建立人、RustIt 批次 id |
| `kb_rollout_target` | 計畫的電腦:SmartIT `serial`、RustIt device id、篩選結果(可裝 / 排除原因)、執行結果(成功 / 需重開機 / 失敗代碼 / 已存在) |

安裝分布(2-1-3)**不落地**:每次由 SmartIT 快照(15 分鐘快取,沿用 SI)+ RustIt 資產即時算,避免和來源不同步。

## 5. 功能(2-1,NetOps)

### 5.1 KB 目錄(2-1-1、2-1-2、2-1-3)

「SmartIT 端點資訊 › Windows 更新合規」新增分頁 **「KB 目錄」**:

- **指標卡**:本月新發布、觀察中、核准待派送、暫緩、有已知問題的已裝 KB、有失敗的 KB。
- **清單**:KB、標題、種類、發布日、適用 OS、CVE / 最高嚴重度、**已裝台數 / 失敗台數 / 適用未裝台數**、已知問題、公司狀態、標記;篩選(狀態、種類、OS、月份、有已知問題、有失敗)、排序、匯出 CSV。
- **來源範圍**:SmartIT 出現過的 KB(`hotfix` + `hotfixlog` 抽出)∪ MSRC / release health 近 12 個月適用公司現有 OS 的 KB(後者才看得到「適用未裝」與「新發布還沒人裝」)。
- **KB 明細抽屜**:
  - 微軟資訊:標題、發布日、說明連結、Catalog 連結、CVE 清單(依嚴重度)、取代 / 被取代、需重開機、已知問題(狀態、緩解方式、更新日期)。
  - 公司分布:依 OS 版本分列「已裝 / 失敗 / 適用未裝 / 已被取代 / 不適用」;點數字看電腦清單(電腦、使用者、部門、OS 組建、安裝日 / 失敗訊息、Agent 種類 SmartIT / RustIt),可直接加入派送計畫。
  - 歷程:狀態異動、自動紀錄、派送計畫與結果。

### 5.2 標記與事件(2-1-4)

| 公司狀態 | 意義 | 進入方式 |
| --- | --- | --- |
| 新發布 | 微軟剛發布,公司還沒評估 | 系統每天比對 MSRC / release health 自動建立 |
| 觀察中 | 觀察網路上與微軟是否回報問題 | 網管按「開始觀察」(預設 7 天,可調);或設定「新 LCU 自動進觀察中」 |
| 核准 | 可以派送 | 網管按;觀察期內出現新已知問題時要再確認一次 |
| 暫緩 | 有問題,先不裝 | 網管按,必填原因;可設有效到 |
| 撤回 | 已裝的要移除 | 網管按 → 可直接建立「移除」派送計畫 |
| 不適用 | 公司沒有適用的 OS,或已被取代 | 系統自動 / 網管手動 |
| 完成 | 派送計畫全部環完成 | 系統 |

- **事件單連動**(IR 來源擴充介面新增 `winupdate`,key 類型 `kb`):「開始觀察」時可勾「建立事件單」(類別「更新觀察」,標題預填「KB5xxxxxx 觀察」),之後這些事件**自動寫進事件單時間軸**:微軟新增 / 更新已知問題、公司內安裝失敗台數增加、每一環派送開始 / 結束與成功率、狀態變更。自動紀錄 `by = system`,沿用「只能新增」。
- **「網路上是否有問題」**:第一版只用微軟官方已知問題(release health)+ 公司內失敗率;社群來源(Reddit r/sysadmin、Patch Tuesday 社群表)不自動抓,事件單可手動貼連結(§11 Q6)。可加按鈕「AI 整理」:把已知問題 + 公司內失敗統計交給地端 AI 給暫緩 / 放行建議(沿用 P2,不送個資)。
- **派發紀錄**(Agent 做了什麼)寫在 `kb_rollout_target`,並在 KB 歷程與事件單各記一筆摘要。

### 5.3 分批派送(2-1-5)

**派送計畫**(一個 KB、一個動作、一或多環):

| 步驟 | 內容 |
| --- | --- |
| 1. 選目標 | 來源可混用:**AD OU / 群組**(AO 網域物件,電腦物件以名稱對應)、NaNa 部門(含 S18 專區)、SmartIT 標記(例:排除「例外」)、OS 版本、手動清單 |
| 2. 自動篩選 | 每台判斷:是否已裝 RustIt Agent、OS 版本 / 組建在適用清單、還沒裝且沒被取代(安裝)/ 確實有裝(移除)、Agent 在線、系統碟剩餘 ≥ 10 GB(LCU)、沒有 `REBOOT_PENDING`、沒有「例外」標記;排除的列出原因 |
| 3. 分環 | 預設三環:**R0 試點**(S18 專區 + 自選,≤ 10 台)、**R1**(自選部門 / OU,約 20%)、**R2 全部**;可自訂 |
| 4. 核可與放行 | 每環按「放行」才送出;> 20 台(含 24 小時累計)沿用 RustIt 第二人核可;**下一環放行條件**(畫面提示,可由網管覆寫並留紀錄):前一環成功率 ≥ 95%、完成後已過 N 天(預設 2)、期間沒有新的已知問題 |
| 5. 執行 | NetOps 經 BFF 呼叫 RustIt 批次 API(`/api/endpoint/...` 實際路徑以 Gateway 路由表為準),一環一個批次;同時執行台數上限(預設 10,避免 NAS / 網路被 LCU 大檔塞滿) |
| 6. 結果與重開機 | 回寫每台結果;`reboot_required` 的電腦列出,IT 決定何時下 `system.reboot`(沿用 P7「只標記、不自動重開機」) |

- 權限雙重檢查:使用者要有 NetOps 派送按鈕權限,**而且** BFF 對 RustIt 批次 API 仍會檢查 `endpoint.command.admin`;NetOps 不另外保存可下指令的 Token。
- RustIt 還沒有對應批次 API 能力時(§9 KB-4 之前),計畫可以「匯出電腦清單」讓 IT 到 GigaItApp 批次頁手動下指令,結果之後同步回來。

## 6. Agent(2-2,RustIt)

### 6.1 `system.update.install`(新)

| 項目 | 設計 |
| --- | --- |
| 參數 | `{ "kb": "KB5xxxxxx", "package_id": "<軟體目錄套件 id>" }`;套件必須是軟體目錄內已上傳、SHA-256 與**微軟 Authenticode 簽章**檢查通過的 `.msu`(一個 KB 可含多個檔,例如 Windows 11 24H2 的 checkpoint 累積更新要依序安裝) |
| 等級 / 逾時 | admin;有效 24 小時、逾時 120 分鐘;與 `software.*`、`system.update.uninstall` 共用串行鎖;每台上限 1 |
| 流程 | 驗參數 → `REBOOT_PENDING` 拒絕 → 已裝就回 `already_present` → 下載(沿用 P7 下載與雜湊驗證)→ 驗 Authenticode(簽署者必須是 Microsoft)→ 等 TrustedInstaller 空閒 → `Dism.exe /Online /Add-Package /PackagePath:<msu> /Quiet /NoRestart /LogPath:<記錄>`(多檔依序)→ 再查狀態 → 回報、觸發資產蒐集 |
| 結果 | `exit_code`、`reboot_required`(3010)、`already_present`、`duration_ms`、`log_tail`(遮罩);錯誤:`UPDATE_NOT_APPLICABLE`(0x800f081e 等)、`INSTALL_FAILED`、`INSTALL_TIMEOUT`、`INSTALL_BUSY`、`DETECT_FAILED`、`CHECKSUM_MISMATCH` / `SIGNATURE_INVALID`(沿用 P7 代碼) |
| 安全 | 只接受軟體目錄內的套件 id,不接受路徑或網址;命令列由 Agent 寫死;不經 `cmd /c` |
| 已知要實測 | DISM 安裝 `.msu` 的支援版本(Win10 22H2、Win11 23H2 / 24H2)、checkpoint 更新順序;DISM 不支援時改用 `wusa.exe /quiet /norestart`(VM 驗收決定) |

**替代方案(不建議第一版)**:Agent 呼叫 Windows Update Agent API(`IUpdateSearcher` 依 KB 搜尋並安裝),不用管理 `.msu`,但電腦要能連微軟或 WSUS、速度慢、結果受 WU 設定影響(§11 Q3)。

### 6.2 `system.update.uninstall`(實作既有設計)

照 RustIt `docs/KB-UNINSTALL-DESIGN.md` U1–U5(DISM `/Remove-Package`、永久套件回 `UNINSTALL_NOT_SUPPORTED`、不自動重開機)。本企劃補充:NetOps KB 狀態「撤回」可直接建立移除計畫並分環;該設計 §9 五題併入本文件 §11 Q7 一起決定。

### 6.3 資產蒐集

- U1:已裝 KB 上限 8 → 200(合規與派送前檢查都需要)。
- 新增 `security.update_state`:`REBOOT_PENDING`、WU 服務狀態、暫停更新到期日、是否由 WSUS 管理(讀 `HKLM\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate`),讓 NetOps 知道這台的更新是誰在管。

## 7. 架構

```mermaid
flowchart LR
  MSRC["MSRC CVRF API"] --> API
  RH["Windows release health"] --> API
  SM[("SmartIT 190<br/>hotfix / hotfixlog(唯讀)")] --> API
  subgraph NetOps
    API["netops-api<br/>KB 目錄 · 合規 · 派送計畫"]
    DB[("SQL Server netops<br/>kb_item / kb_status / kb_rollout")]
    UI["Windows 更新合規<br/>KB 目錄 · 派送計畫"]
  end
  API <--> DB
  UI --> BFF["Gateway BFF<br/>RBAC"] --> API
  API -->|"經 BFF:建立批次 / 查結果"| EPS["RustIt endpoint-server<br/>批次 · 核可 · 指令"]
  EPS -->|"WebSocket 指令"| AG["RustIt Agent<br/>system.update.install / uninstall"]
  NAS[("NAS 軟體目錄<br/>.msu + SHA-256")] --> AG
  IT["IT 從 Update Catalog 下載 .msu"] --> NAS
  API -->|"自動紀錄"| IR["事件單 IR"]
```

## 8. 權限與 API(NetOps 部分)

| 節點 | 種類 | includes | 角色 |
| --- | --- | --- | --- |
| `netops.winupdate-kb.read`(KB 目錄分頁) | 沿用 `netops.winupdate-page.read` 選單 | `netops.endpoint.read`、`netops.kb.read` | admin |
| `netops.winupdate-kb.mark` 標記 / 改狀態 | button | `netops.kb.write` | admin |
| `netops.winupdate-kb.rollout` 建立派送計畫 | button | `netops.kb-rollout.write` | admin |

| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| GET | `/kbs`、`/kbs/{kb}`、`/kbs/export` | 目錄、明細(含分布)、CSV |
| GET | `/kbs/{kb}/endpoints` | 依分類(已裝 / 失敗 / 適用未裝…)列電腦 |
| PUT | `/kbs/{kb}/status` | 改狀態 / 標記(帶 `version`) |
| GET | `/kbs/{kb}/history` | 歷程 |
| POST | `/kb-catalog-refreshes` | 立即重抓微軟資料(冷卻 10 分鐘) |
| GET / POST | `/kb-rollouts`、`/kb-rollouts/{id}` | 派送計畫清單 / 建立 / 明細 |
| POST | `/kb-rollouts/{id}/previews` | 依目標條件算出可裝 / 排除清單(不寫入) |
| POST | `/kb-rollouts/{id}/rings/{ring}/releases` | 放行一環(呼叫 RustIt) |

錯誤代碼草案(新增前對 Gateway `docs/`):`NETOPS_KB_NOT_FOUND`(404)、`NETOPS_KB_CATALOG_UNAVAILABLE`(424)、`NETOPS_ROLLOUT_RING_BLOCKED`(409,前一環未完成或條件未達且未覆寫)、`NETOPS_ENDPOINT_SERVICE_UNAVAILABLE`(424,RustIt 連不到)。

## 9. 工作分批

| 批 | 內容 | repo | 依賴 |
| --- | --- | --- | --- |
| KB-0 | 確認:WU 管理方式(WSUS / GPO / 直連)、MSRC API 欄位抽樣、SmartIT `hotfixlog.title` KB 抽取率、RustIt ↔ SmartIT 電腦對應率 | — | 需求方 / 網管 |
| KB-1 | 微軟資料抓取(`infra/ms-update-catalog.ts`)、KB 主檔、migration | NetOps | KB-0 |
| KB-2 | KB 目錄 API + 分頁(清單、明細、分布) | NetOps | KB-1 |
| KB-3 | 公司狀態、標記、歷程、事件單連動(IR 來源 `winupdate`)、自動紀錄 | NetOps | KB-1、IR |
| RU-1 | Agent 蒐集 U1(KB 200 筆)+ `security.update_state` | RustIt | — |
| RU-2 | `system.update.uninstall`(U2 + U3) | RustIt | Q7 |
| RU-3 | `system.update.install`(主機端 kind、Agent、軟體目錄接受 `.msu` + Authenticode 檢查) | RustIt | Q3 |
| RU-4 | VM 驗收(安裝 / 移除 / 重開機 / 中斷 / 舊版 Agent)、Agent 發版與 S1 簽章 | RustIt | RU-1~3 |
| KB-4 | 派送計畫(目標、篩選、分環、放行、結果回寫);Gateway 登記 NetOps → RustIt 批次 API 路由 | NetOps(+ Gateway、RustIt) | KB-3、RU-4、AO-2(依 AD 物件分批時) |
| KB-5 | 測試區驗收、文件(API、DATABASE、ARCHITECTURE 新決策、RUNBOOK、手冊)、正式區上架 | NetOps、RustIt | 全部 |

- KB-1~KB-3 只讀,可以先做先上,馬上有「KB 目錄 + 微軟連動 + 觀察 / 事件」的價值;派送(KB-4)要等 RustIt RU 系列與 RustIt 推廣。
- 分工建議:後端、Agent、migration 由 Claude;前端可交 Gemini;敏感變更互相審查。

## 10. 風險與限制

- **RustIt 覆蓋率**是派送的天花板;派送畫面要明顯標出「目標 N 台,其中只有 M 台裝 RustIt Agent」。
- **WU 仍自動更新**時,「暫緩」只是公司標記,擋不住電腦自己從微軟裝;移除後也可能被重新裝回(KB-UNINSTALL-DESIGN §7)。
- **LCU 檔案大**(數百 MB 到 1 GB 以上):限制同時台數、建議分環在下班時段放行;NAS 頻寬要觀察。
- **產線機台**:預設排除有「例外」標記的電腦;放行前畫面列出被納入的產線部門電腦提醒。
- **錯裝風險**:只接受軟體目錄內、雜湊與微軟簽章都通過的套件;適用性由 Agent 與 DISM 再判斷一次(不適用回 `UPDATE_NOT_APPLICABLE`,不會硬裝)。
- **SmartIT 資料延遲**:完整盤點逾 30 天的電腦(約 201 台)OS 組建可能比實際舊,適用判斷要標示資料日期;派送前以 RustIt 即時資產為準。

## 11. 待決事項

| # | 問題 | 建議 |
| --- | --- | --- |
| Q1 | 派送只能到裝 RustIt Agent 的電腦,RustIt 推廣是否要和本功能一起排 | KB-1~3(唯讀)先做;派送等 RustIt 推廣到至少 S18 專區再上 |
| Q2 | 公司 Windows Update 管理方式(WSUS / GPO 延後 / 直連微軟) | 先由網管確認(KB-0);若直連,另議是否用 GPO 延後品質更新 N 天,讓「觀察 → 放行」有意義 |
| Q3 | 安裝方式:`.msu` 由 IT 上傳(A)或 Agent 呼叫 WU API(B) | **A**;IT 手動下載,不做自動爬 Catalog |
| Q4 | 觀察期預設天數、環的切法與放行條件 | 觀察 7 天;R0 試點 S18(≤ 10 台)/ R1 約 20% / R2 全部;成功率 ≥ 95% 且過 2 天 |
| Q5 | 新 LCU 是否自動進「觀察中」並自動開事件單 | 自動進觀察中;事件單由網管勾選才開(避免每月大量單) |
| Q6 | 「網路上的問題」要不要抓社群來源 | 第一版只用微軟已知問題 + 公司失敗率;社群連結手動貼進事件單 |
| Q7 | KB-UNINSTALL-DESIGN §9 五題(重裝處理、核可門檻、不可移除清單、KB 上限 200、入口) | (a)只移除、封鎖交 WSUS / GPO;門檻沿用 > 20 台;清單預設空;200 筆;入口 NetOps 計畫 + GigaItApp 單台 |
| Q8 | KB 資料存 SQL Server `netops` schema | 是(沿用 D51,要套 migration) |
| Q9 | 派送權限給誰 | 只給 `netops-admin` 且同時具 RustIt `endpoint.command.admin` 的人 |
| Q10 | 跨 repo 同意:RustIt(RU-1~4)、Gateway 路由(KB-4)、GigaItApp(單台移除入口) | 需求方同意後各 repo 開分支,MR 互相引用 |
