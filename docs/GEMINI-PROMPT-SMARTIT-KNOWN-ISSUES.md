# 給 Gemini(3/3):微軟已知問題對照(P1)

> 三份手冊的第 3 份。第 1 份 `GEMINI-PROMPT-SMARTIT-SI5-FIX.md`、第 2 份 `GEMINI-PROMPT-SMARTIT-HEALTH.md`。
> 分工:**Gemini 實作,Claude 審查**(需求方 2026-12-08 指定)。審查意見寫 MR 評論或 `docs/reviews/2026-12-DD-smartit-known-issues.md`。
> **共同規則(Git、範圍與紀律、功能 MR 不改文件、測試不得刪減、完成標準、回報格式)一律照第 1 份手冊 §0,本份不重複**;本份只寫差異。

## 1. 先讀

- `docs/SMARTIT-PLAN.md` §5(Windows 更新合規規則)、§9 P1、§10 Q5;`docs/smartit/SCHEMA-ASSETS.md` §6 點子 7(修補落後)。
- 程式:`backend/src/modules/endpoints/{winupdate,service,routes}.ts`(`hotfix` / `hotfixlog` 的 KB 資料如何進到清單與抽屜)、`backend/src/infra/mssql/smartit-endpoints.ts`、`backend/src/infra/store/`(快取 / 設定的存放慣例)、`frontend/src/pages/smartit/WinUpdate.vue`、`frontend/src/components/endpoints/EndpointDetailDrawer.vue`。
- 外部連線慣例:`backend/src/infra/` 內既有對外連線(FTP、AI、PA)如何設定 URL、逾時與錯誤分類;**主機位址、來源 URL 一律從設定讀,不寫死**。

## 2. 分支

- 基準:**第 2 份的分支 `feature/smartit-health`**(堆疊;若前面已合併進 `develop` 就從 `origin/develop`)。新分支:`feature/smartit-known-issues`。
- MR 目標:前一份未合併時指向前一份分支(MR 描述註明「堆疊於 !<編號>」),否則 `develop`。**只開不合併**。

## 3. 第一步(必做,不通過就停下)

**先測主機 2、3 能否連到微軟 release health(企劃 Q5,唯讀連線測試),連不到就停下回報,不寫任何程式。**

1. 候選來源(**由你確認哪個可用、記錄實測結果**;以下是候選,不保證仍有效):
   - Windows release health 網站頁面(`https://learn.microsoft.com/windows/release-health/` 下 Windows 10 / 11 / Server 的已知問題頁);
   - 微軟 Security Update Guide / MSRC 的 CVRF / API(若只需 KB 與發布資訊);
   - Microsoft Learn 提供的 release health feed(RSS / JSON),若存在優先使用結構化來源。
2. 測試方式:經 `ssh host2`、`ssh host3`(規則見 `../AGENT.md` §5:Docker 在 WSL 內,用 `wsl -u root -e docker ...`;不讀機密檔)在**容器內**對候選 URL 做 `GET` 與 DNS 解析;只讀、不送任何公司資料、**逾時 10 秒**。記錄:主機、容器網路、DNS、HTTP 狀態碼、`Content-Type`、回應大小、是否需要 Proxy。
3. 主機 3 的 WSL 曾經 DNS 不通(見 `../AGENT.md` §5),**兩台都要測**;開發機連得到不算數。
4. **判定**:
   - 兩台主機都連得到(至少一個結構化或可解析的來源)→ 繼續 §4。
   - 任一台連不到,或只能靠網頁爬取且格式不穩定 → **停止,不寫程式**;把實測結果寫在最後回報(列表:主機 × 來源 × 結果),並提出替代方案(例如 Proxy 申請、人工維護已知問題清單檔、改用只有主機 2 的測試區功能),交需求方決定。
5. 連線測試的指令與輸出貼在 MR 描述或回報中;**不要把測試腳本留在 repo**。

## 4. 通過後的範圍(P1)

目的:把微軟公布的已知問題 / 暫停推送的 KB,對照公司內**已裝或近期安裝失敗**的 KB,提示「這個 KB 有已知問題,建議先暫緩」(主管信「針對微軟更新給建議」)。

**來源與解析(寫清楚、可設定)**

- 來源 URL 清單、解析方式(JSON 欄位 / RSS 欄位 / HTML 選擇器)、重新抓取間隔、逾時、最大回應大小,全部放**設定**(環境變數 + `infra` 內的具名常數預設值),並在程式註解與回報說明;**不寫死在散落的程式裡**。
- 抓取只用 `GET`、唯讀、帶逾時與大小上限;**不送任何公司資料**(KB 編號比對在本機做,不把電腦清單傳出去)。
- 抓取結果快取到 `infra/store`(新檔,例如 `endpoints/known-issues.json`,含抓取時間與來源);抓取失敗保留舊快取並標示「已知問題資料更新失敗(最後成功時間)」,**不得因此讓端點頁回 5xx**(BFF 斷路器規則,見 `AGENT.md` §7.3)。
- 解析要防禦:欄位缺漏、格式變動時略過該筆並計數,不丟例外;解析器寫成純函式,附樣本檔測試(樣本放 `backend/test/fixtures/`,內容為公開資料節錄)。
- 內容輸出前端時一律當純文字或經 DOMPurify,不用 `v-html` 直出外部內容。

**對照**

- 內部 KB:`hotfix`(已安裝,`installon`)與 `hotfixlog`(安裝紀錄含失敗);抽取 KB 編號(`KB\d{6,8}`)。
- 對到「已知問題」的條件:KB 編號出現在某個已知問題的受影響更新清單,或問題頁明確列出該 OS 版本 + 組建範圍內的問題(**只在來源結構化提供 KB 時用 KB 對照;不要用模糊文字猜**)。
- 輸出每個問題:標題、狀態(調查中 / 已緩解 / 已解決 / 暫停推送)、影響版本、相關 KB、來源連結、公司內受影響台數(只出台數與電腦名稱,不出個資以外內容)。

**畫面**

- 「Windows 更新合規」頁新增區塊「微軟已知問題」(依受影響台數排序;點列套用 `knownIssue=<id>` 篩選清單);更新排行旁標示已知問題 KB;資料時間與失敗提示;抽屜的安裝紀錄 / 已安裝更新標示「有已知問題」。
- 沒連到來源或尚無資料時顯示明確提示,不顯示看起來正常的空清單(`AGENT.md` §5)。

**API**:擴充 `GET /endpoint-winupdate-summary`(已知問題摘要)與 `GET /endpoints`(`knownIssue` 篩選);必要時新增 `GET /endpoint-known-issues`,**先查 Gateway 既有路由**;權限沿用 `netops.endpoint.read`;稽核 `x-audit-level: meta`;錯誤代碼若需新增,以 `NETOPS_` 開頭並先在回報提出。

## 5. 共通要求

1. 不影響既有狀態判斷、指標卡數字、「需處理未標記」。
2. 單元測試:解析(正常、缺欄位、亂格式、超大回應)、KB 抽取、對照、抓取失敗退回舊快取、設定缺漏;前端掛載測試:無資料 / 失敗 / 有資料三態。
3. 抓取排程在程序內執行、**只跑單一容器**(`AGENT.md` §7.3);啟動時不得因抓取失敗而啟動失敗。
4. 若來源連線需要 Proxy 或新增防火牆規則,**不自行處理**,列為待需求方 / 網管事項。

## 6. 驗收(由 Claude 在測試區重驗)

- 測試區主機 2 實際抓得到;主機 3 連線結果記錄在報告;故意讓來源失效(測試設定)時頁面顯示更新失敗而不報錯;抽樣 2 個已知問題與微軟頁面核對受影響版本與 KB;既有卡片數字不變。

## 7. 回報時要列「待需求方提供 / 決定」

- 連線不通時的替代方案(Proxy、人工維護清單、只在測試區使用)。
- 已知問題建議文案(例如「建議暫緩」)的用語與是否要接 P2 的 AI 建議。
- 正式區(主機 3)是否也要抓外部來源。
