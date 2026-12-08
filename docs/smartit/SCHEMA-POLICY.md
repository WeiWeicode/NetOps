# SmartIT 資料庫:政策 / 稽核日誌 / 軟體 / 資安 / 派送 關聯分析

> 分析日期 2026-12-08;資料庫 SmartIT(唯讀帳號),400 張表。只做查詢,未改任何東西。
> 範例值不含人名。Windows 更新相關(hotfix、hotfixlog、patch_*、kbid_*、fix_detail)只在關聯圖標出,不深入。
> 符合率的算法:子表欄位值能在父表找到的列數 / 子表總列數(全表 JOIN 驗證,非抽樣)。

## 0. 結論重點

1. **電腦主鍵有三種寫法**:`smartit.serial`(PK,稱 `smartit_serial`)、`smartit.computer_guid`(稱 `computer_guid`)、`computername`。日誌類表兩個欄位都有,符合率 98~100%;`computer_guid` 偶有對不上(電腦重灌 / GUID 重生,`smartit_guid_change_log` 是空表,無法追蹤),建議以 `smartit_serial` 為主、`computer_guid` 為輔。
2. **organization_key / org_key 在 smartit 與所有日誌表幾乎都是空的**(smartit.organization_key 388 列全空;日誌 org_key 近期全空,history 只有 0.2~1% 有值,且對不上 organization_group)。**電腦 → 組織要走 `smartit.userid → users.domain_login_id → users.org_key → organization_group.org_key`**(userid 符合 207/388 = 53%,users.org_key 對 organization_group 304/306 = 99%)。
3. **政策是直接套到「電腦」**(`policy_apply.item_key = smartit.serial`,303/303 符合),不是套到組織;另有 1 筆 `deny_setting_type=1` 的全集團預設套用(item_key 指到一個已不存在的組織根節點)。
4. 日誌表採「current + history」兩段式,**以月為單位封存**:current 只留約 30 天,history 存更早資料(2024-10 起)。邊界在 2026-11-07 / 11-08。
5. 多數「政策開了稽核才會有資料」的表是空的:URL、列印、應用程式使用、檔案稽核、派送(itexec / software_delivery)、CVE、郵件、防毒表 `antiviruses` 全部 0 列 → 這些領域目前**沒有資料可用**,見 §5。
6. 重大資料品質問題:`imlog.starttime` 有亂格式(如 `55000012134200`),時間要改用 `modify_date`。

---

## 1. 核心關聯表(已宣告 FK + 隱含關聯)

標記:**FK** = 已宣告 FK;**驗證 x%** = 全表 JOIN 驗證;**推測** = 僅由欄位名 / 內容推斷,未能驗證。

### 1.1 電腦主表 `smartit`(388 列,105 列 isdelete=1,現行 283 列)

| 子表.欄位 | 父表.欄位 | 狀態 |
| --- | --- | --- |
| software / services / startup / usb / usb_device / security_devices / antiviruses 等 `.smartit_serial` | smartit.serial | **FK**(另驗證 100%) |
| tasklist_log.smartit_serial | smartit.serial | 驗證 100%(37,422/37,422;未宣告 FK) |
| tasklist_log.computername | smartit.computername | 驗證 99.1%(37,071/37,422;computername 有重複 1 組) |
| system_audit_log(+history).smartit_serial | smartit.serial | 驗證 100%(history 156,370/157,883 = 99.0%) |
| system_change(+history).smartit_serial | smartit.serial | 驗證 100% / 100% |
| software_change(+history).smartit_serial | smartit.serial | 驗證 100% / 100% |
| imlog(+history).smartit_serial | smartit.serial | 驗證 100% / 100% |
| im_trans_log(+history).smartit_serial | smartit.serial | 驗證 100% / 100% |
| web_upload_backup_log(+history).smartit_serial | smartit.serial | 驗證 100% / 100% |
| power_status_log(+history).smartit_serial | smartit.serial | 驗證 100% / 100% |
| violation_log.smartit_serial | smartit.serial | 驗證 100%(33/33) |
| imlog_capture.smartit_serial | smartit.serial | 推測(欄位同名;與 imlog 以 `smartit_serial + imagetimestamp` 對應,見 1.5) |
| app_store_on_shelf_apply_change.smartit_serial | smartit.serial | 驗證 100%(388/388) |
| agent_status.smartit_serial | smartit.serial | 驗證 100%(388/388) |
| nic_white_list / invdevwhite / computer_relation.smartit_serial | smartit.serial | 驗證 100%(74 / 420 / 1) |
| virtual_software_license.smartit_serial | smartit.serial | 驗證 100%(6,131/6,131) |
| *_log.computer_guid(上列各日誌表) | smartit.computer_guid | 驗證:current 100%;history 98.1%(system_audit)、98.6%(system_change)、98.5%(software_change)、100%(im / web)、98.5%(power) |
| software / services / startup / usb / usb_device.computer_guid | smartit.computer_guid | 驗證 99.4% / 98.6% / 99.3% / 99.1% / 88.7%(usb_device 較低) |
| smartit_overuse.computer_guid | smartit.computer_guid | 驗證 80%(4/5) |
| manage_change(+log_history).computer_guid | — | **不是電腦**:操作者後台稽核,computer_guid 欄位全空(0%) |
| smartit.userid | users.domain_login_id | 驗證 53%(207/388;其餘為本機帳號 / 空白 / 已刪除使用者)|
| smartit.organization_key | organization_group.org_key | 驗證 0%(388 列全空) |
| smartit.client_policy_name | policy.policy_name | 推測(名稱字串快取;與 policy_apply 實際套用吻合 242/388,85 台沒有 policy_apply;64 台現行電腦為 `_policy_unassigned`) |
| smartit.userkey | users.users_key | 推測(欄位全 NULL,無資料可驗) |
| assign / computer_relation / assets.computer_guid → smartit | — | assign.computer_guid 全空;資產線不在本領域 |

### 1.2 政策 `policy`(8 列,153 欄)與子表

| 子表.欄位 | 父表.欄位 | 狀態 |
| --- | --- | --- |
| policy_apply.policy_key | policy.serial | **FK**(驗證 100%) |
| policy_apply.item_key | smartit.serial | 驗證 100%(deny_setting_type=0:303/303) |
| policy_apply.item_key(type=1,1 列) | (組織根 / 預設群組) | 推測:在 organization_group 與 security_groups 都找不到;該列套用「預設全集團USB RO Wifi Deny」,同一 key 出現在 policy_priority.priority_item_key |
| policy_apply.deny_setting_type | deny_setting.deny_setting_type | 推測(deny_setting 只有 1 列:type=0, rule_type=1;0=電腦 / 1=預設群組) |
| policy_priority.item_key | smartit.serial | 驗證 100%(1/1) |
| policy_priority.priority_item_key | policy_apply.item_key(type=1) | 推測(值相同) |
| policy_apply_history.item_key | smartit.serial | 驗證 55.8%(387/693;其餘 306 列為 type=1 預設群組 key 或已移除電腦) |
| policy_apply_change.item_key / policy_apply_change_section.item_key | smartit.serial | 驗證 96.9%(93/97)/ 100%(221/221);item_type 區分類別(未能確認各值意義) |
| policy_url.policy_key | policy.serial | **FK** |
| policy_url.url_key | url.url_key | 驗證 100%(41/41,全部 always_deny=Y) |
| policy_usb_devices.policy_key | policy.serial | **FK** |
| policy_usb_devices.usb_key | usb_device.serial | 驗證 100%(3/3;不是 invdevwhite 也不是 usb) |
| policy.deny_usb_devices(逗號分隔 GUID) | usb_device.serial | 驗證 100%(3/3 個 GUID 都在 usb_device) |
| policy_ssid.policy_key / ssid_key | policy.serial / ssid.serial | FK / 驗證 90.9%(20/22) |
| policy_deny_im_transfer / policy_web_upload_backup / policy_web_upload_backup_whitelist / policy_web_upload_whitelist / policy_im_filetran_backup_log / policy_enable_violation / policy_src_watermark* / policy_water_mark_exception / policy_nic_white_list / policy_portable_devices / policy_screencapture_app / policy_gateway / policy_firewall_rules / policy_deny_app / policy_audit_files_detail / policy_usb_encrypt_file_type .policy_key | policy.serial(或 serial_ck) | **FK**(有資料的:policy_deny_im_transfer 6、policy_web_upload_backup 8、policy_enable_violation 46、policy_im_filetran_backup_log 8、policy_web_upload_whitelist 8) |
| policy_web_upload_whitelist.whitelist_key | web_upload_whitelist.serial | 推測(web_upload_whitelist 0 列) |
| policy.application_key / url_key / whitelist_key / ssid_key / item_key | application / url / web_upload_*whitelist / ssid | 8 個政策的 application_key、url_key、whitelist_key 全空,實際以子表(policy_url 等)取代 → 驗證 0% 無意義 |
| policy.captuer_application_key | application.application_key | 推測 |
| security_controls... | 見 1.3 | |

### 1.3 組織與資安群組(後台權限)

| 子表.欄位 | 父表.欄位 | 狀態 |
| --- | --- | --- |
| organization_group.up_org_key | organization_group.org_key | 驗證 72%(70/97);27 筆為最上層 OU(來自 AD:org_serial 為 `OU=...,DC=...`) |
| users.org_key | organization_group.org_key | 驗證 99.3%(304/306) |
| users.agent_org_key | organization_group.org_key | 推測 |
| security_group_organization.security_group_key | security_groups.security_group_key | 推測(驗證:security_groups 僅 1 列 |
| security_group_organization.organization_key | organization_group.org_key | 驗證 50%(1/2;另 1 列空字串=全部組織) |
| security_group_member.users_key | users.users_key | 驗證 100%(6/6) |
| security_group_member.security_group_key | security_groups.security_group_key | 驗證 100% |
| security_controls.security_group_key | security_groups.security_group_key | 驗證 90%(157/174;17 列孤兒) |
| security_controls.security_program_key | security_program.security_program_key | 驗證 100%(174/174) |

`security_*` 是**主控台管理者的功能權限**(哪個安全群組可對哪個功能 program 做 add/del/edit/view/execute),不是端點資安政策。目前只有 1 個群組「管理群」、6 位成員。

### 1.4 軟體、授權、弱點

| 子表.欄位 | 父表.欄位 | 狀態 |
| --- | --- | --- |
| software.smartit_serial | smartit.serial | **FK**(100%) |
| software.is_antivirus / antivirus_sort | (旗標) | Y 者代表防毒軟體;sort 19/20/22=趨勢科技系列、30=Windows Defender、2=其他 |
| virtual_software_mapping.virtual_software_key | virtual_software.virtual_software_key | 驗證 100%(1,931/1,931) |
| virtual_software_mapping.software_name | software.software | 驗證 90%(1,736/1,931)。軟體名稱字串比對;software 有 26,975/27,981 = 96.4% 列能對到 mapping |
| virtual_software_license.virtual_software_key / _assign | virtual_software.virtual_software_key | 驗證 100% / 100%(兩個 key 不同時代表授權被指派到另一個虛擬軟體) |
| virtual_software_license.serial | software.serial | 推測不成立:驗證 0%(不是 software.serial 也不是 smartit.serial;為自身流水號) |
| software_change.software_name | software.software | **字串格式不同**:software_change 是「名稱(版本)」,software 是名稱與版本分欄 → 完全比對 0%;需用 LIKE 前綴 |
| cpe_common_software.software | software.software | 驗證 41%(142/344);cpetitle/cpe23 大多是 `N/A`(對應尚未完成) |
| cpe_vendor_mapping.smartit_vendor | software.publisher | 推測(廠商字串轉 CPE vendor) |
| cve_mapping / cve_mapping_computer / cve_list / cve_patch / cpe_dictionary | — | 全空(0 列) |
| application.application_key | policy.application_key / policy_deny_app | 推測;application 287 列為應用程式分類目錄(名稱如「影像處理軟體 / IM軟體」) |
| app_store_lists | app_store_on_shelf_* | 推測;app_store_lists 1 列、on_shelf_apply_change 388 列(每台電腦一列 change_code) |

### 1.5 日誌之間 / 其他關聯

| 子表.欄位 | 父表.欄位 | 狀態 |
| --- | --- | --- |
| imlog_capture(smartit_serial, imagetimestamp) | imlog / imlog_history(smartit_serial, imagetimestamp) | 驗證 99.3%(22,932 中 22,770 對到 history,162 對到 current)——截圖附於 IM 對話 |
| violation_log_device.violation_log_key | violation_log.violation_log_key | 驗證 100%(33/33) |
| event_audit_log / event_audit_criteria.event_setting_key | event_setting.event_setting_key | **FK**(三表全空) |
| itexec_group_detail.group_serial / itexec_package_detail.package_serial | itexec_group.serial / itexec_package.serial | **FK**(全空) |
| system_change.usbid | usb_device.usbid | 驗證 52.8%(USB / Portable 類事件 3,035 筆中 1,604 對到);另有 volserial 欄位兩邊都有 |
| files_audit_computer(files_audit_key, computer_guid) | files_audit / smartit.computer_guid | 推測(全空) |
| url_audit / url_audit_history / url_deny_queue / url_ignore* / deny_url | url.url_key | 推測(全空) |
| netflowlog_detail.netflowlog_key | netflowlog_history.serial | 推測(各 1 列) |
| log_cleanup_task.table_name | (要清理的表名) | 只有 `appusage` 一列,last_run_month=202612 |
| patch_*/hotfix/hotfixlog/kbid_*/fix_detail | smartit.serial | **Windows 更新(另有人處理)**:hotfix 與 hotfixlog 有資料(24,287 / 66,611 列),hotfix 已宣告 FK;patch_log、patch_log_detail 為空 |

---

## 2. 政策怎麼套用

```
policy (8 個政策範本;153 欄是設定旗標,例如 deny_external=USB 唯讀(R)/禁止(Y)、audit_setting_im=Y)
  │  policy_key (FK)
  ├─ policy_apply  ── item_key ──▶ smartit.serial   (303 列,每台電腦最多 1 個政策;type=0)
  │                └─ item_key(type=1)=全集團預設(1 列,「預設全集團USB RO Wifi Deny」)
  ├─ policy_priority(1 列):某台電腦(item_key)覆蓋到另一個預設群組
  ├─ 子表:policy_url(41 條禁止網址)、policy_usb_devices(3 台例外 USB)、policy_ssid(22 條 WiFi 白名單)、
  │        policy_deny_im_transfer(6 種 IM 禁傳)、policy_web_upload_backup(8)、policy_enable_violation(46)
  └─ smartit.client_policy_name 快取目前被套用的政策名稱
```

套用結果(policy_apply 303 列):預設全集團USB RO Wifi Deny 265、碩通專用 24、資訊部網通 10、其餘 4 個政策各 1。現行 283 台電腦中有 64 台 `_policy_unassigned`(沒有 policy_apply,按預設群組處理);**政策沒有掛在組織(organization_group)上**——組織只用於報表與權限,不影響政策。

流程相關表:
- `policy_apply_history`(693 列)、`policy_apply_change` / `policy_apply_change_section`(97 / 221):套用記錄與傳給 Agent 的變更清單(hash / hash_received 可比對 Agent 是否已收到)。
- `smartit.policy_apply_switch`、`ever_policy_apply`:這台電腦是否啟用過政策。

**組織與資安群組**:`organization_group` 97 列,AD OU 來源(`org_serial` 為 DN),`org_pathkey` 是整條路徑(以 `\` 分隔的 org_key),可一次查出所有下層組織。`security_groups → security_controls → security_program` 是後台功能權限;`security_group_organization`(可管理哪些組織)、`security_group_member`(成員)。與端點政策無關。

---

## 3. 日誌表分流規則與時間範圍

**規則(實測)**:`xxx_log` 或 `xxx`(current)只放近期(約 30 天);`xxx_history` 放更早資料(2024-10 起)。**月度封存**:history 的 `modify_date` 最大值約 2026-11-10,current 最早為 2026-11-08 → 上次封存在 11-08~11-10 之間,12-08 當天尚未再封存(下次預期近日)。日期欄位型別都是字串(nvarchar / varchar),格式見下表。`modify_date` 是資料庫寫入時間(datetime,UTC,`...Z`),格式一致,最適合排序。

| 表 | 記錄什麼 | 時間欄位與格式 | 資料範圍(MIN ~ MAX) | 筆數 | 約每天 |
| --- | --- | --- | --- | --- | --- |
| system_audit_log | 電腦登入 / 使用者登入記錄(誰在哪台、IP、WAN IP) | audit_date `yyyyMMdd`、audit_time(12 碼) | 20261108 ~ 20261208 | 2,390 | 約 80 |
| system_audit_log_history | 同上,舊資料 | 同上 | 20241022 ~ 20261107 | 157,883 | 約 210 |
| system_change | 硬體 / 環境變更:`User ID`(登入帳號變更 1,942)、`IP`(409)、`USB ADD/Remove`、`Portable ADD/Remove/Initial`(隨身碟、手機) | audit_date `yyyyMMdd` + audit_time | 20261108 ~ 20261208 | 5,445 | 約 180 |
| system_change_history | 同上 | 同上 | 20241023 ~ 20261107 | 213,017 | 約 290 |
| software_change | 軟體安裝 / 移除(`SOFTWARE_CHANGE_TYPE_ADD` 1,449 / `REMOVE` 1,416);software_name 為「名稱(版本)」 | change_date `yyyyMMdd` + change_time | 20261108 ~ 20261208 | 2,855 | 約 95 |
| software_change_history | 同上 | 同上 | 20241023 ~ 20261107 | 313,888 | 約 420 |
| manage_change | **後台操作稽核**(主控台誰登入、搜尋、套用政策、看 IM 記錄等;login_id、source_ip) | inventory_change_date `yyyyMMdd` + manage_change_time | 20261109 ~ 20261207 | 607 | 約 21 |
| manage_change_log_history | 同上 | 同上 | 20241022 ~ 20261104 | 6,001 | 約 8 |
| imlog | IM 對話記錄(WeChat 5,804、MSTeams 1,243、LINE 81;含標題、對話內容) | starttime / endtime 14 碼 `yyyyMMddHHmmss`,**含亂值**(6 列如 `55000012134200`、`20262025000000`)→ 改用 modify_date | modify_date 2026-06-02 ~ 2026-12-08;starttime 20260721 起(有效值) | 7,128 | 約 240(近 5 日 5~408) |
| imlog_history | 同上 | starttime 14 碼(此表無亂值) | starttime 10000120133000(亂值)~ 20261107;modify_date 2024-11-04 ~ 2026-12-07 | 162,044 | 約 210 |
| imlog_capture | IM 截圖(base64) | imagetimestamp(bigint,epoch 毫秒) | 無日期欄位 | 22,905 | – |
| im_trans_log | IM 傳檔(upload / download:WeChat 4,263、LINE 583;檔名、大小、備份路徑) | audit_date `yyyyMMdd`、audit_time 9 碼 | 20261108 ~ 20261208 | 4,846 | 約 160 |
| im_trans_log_history | 同上 | 同上 | 20241104 ~ 20261107 | 19,960 | 約 27 |
| web_upload_backup_log | 網頁上傳檔案(瀏覽器 chrome 6,823 / edge 1,457;含 URL、標題、檔案路徑、大小、備份路徑) | audit_date 17 碼 `yyyyMMddHHmmssfff` | 20261108 ~ 20261207 | 8,284 | 約 280 |
| web_upload_backup_log_history | 同上 | 同上 | 20260515 ~ 20261107(只有約 6 個月,更早已清) | 47,404 | 約 270 |
| power_status_log | 開關機 / 電源狀態(status 碼 0~10:出現過 0、1、2、3、4、5、10,含義未見文件;10 最多) | audit_datetime 17 碼、status_datetime | 20261108 ~ 20261208 | 26,968 | 約 900 |
| power_status_log_history | 同上 | 同上;audit_datetime 最小值 2015 為亂值,以 modify_date 為準 | modify_date 2024-10-22 ~ 2026-11-07 | 749,514 | 約 1,000 |
| tasklist_log | 各電腦行程(process)快照,每台約 30~179 筆(平均 96) | audit_datetime 17 碼 | 20241125 ~ 20261208(87 個不同日期;近 5 日量:12/08 10,761、12/07 6,863、12/05 144)| 37,422 | 不規則,近日偏多 |
| violation_log | 違規事件(USB / portable / USB Initial / device_wireless;含政策名稱) | audit_datetime 17 碼、violation_datetime | 20241028 ~ 20251125(modify_date 2024-10-28 ~ 2025-11-26) | 33 | **已一年多沒新資料** |
| violation_log_device | 違規裝置明細(名稱、ID) | 無(隨 violation_log_key) | 同上 | 33 | – |
| netflowlog_history / netflowlog_detail | 網路流量(進出量) | start_datetime 14 碼 | 20261002(只有 1 列) | 1 | 實質未啟用 |
| policy_apply_history | 政策套用歷史 | 無時間欄位(只有 policy_apply_memo,全空) | – | 693 | – |
| appusage / appusage_history | 應用程式使用 | — | 空;log_cleanup_task 有 `appusage` 的清理記錄(202612 跑過)但表是空的 → 可能功能被關閉 / 資料每月被清空 | 0 | – |

空表(0 列,政策未開或功能未使用):url_audit(+history)、web_audit_log、print_log(+history、print_log_file)、files_audit_log(+history)、files_audit_detail、event_audit_log(+detail)、file_trans_log(+history)、file_encrypt*、mail_sent_log、email_audit*、alert、op_alert、system_alert、wifi_log(+history)、unusual_log*(含 device / interfer / watermark)、violation_log_history / violation_log_url / violation_log_software、hardware_monitor_log*、recentlylog*、itexec_*、software_delivery_*、antitheft_log、sms_log。

---

## 4. 日誌覆蓋與資料新鮮度

| 項目 | 數值 |
| --- | --- |
| smartit 總數 / 現行(isdelete=0) | 388 / 283 |
| 現行電腦最近 7 日(audit_date ≥ 20261201)有回報清冊 | 71 台(audit_date 是盤點時間,不是在線時間) |
| agent_status(現行電腦):is_online=Y / last_check_time 在 7 日內 | 248 / 222 台(共 283) |
| 各日誌近 6 日每日量 | 皆有持續寫入(週末降低),12-03~12-07 均有資料;12-08 為當日部分 |
| tasklist_log、software 平均每台 | 96 行程 / 72 套軟體 |

結論:**目前持續有記錄**的是:登入(system_audit_log)、硬體 / USB 變更(system_change)、軟體增減(software_change)、IM 對話與傳檔(imlog、im_trans_log)、網頁上傳備份(web_upload_backup_log)、電源開關機(power_status_log)、後台操作(manage_change)、行程快照(tasklist_log)、已安裝軟體 / 服務 / 啟動項(software、services、startup)。

---

## 5. 資訊點子(IT / 資安管理)

資料品質欄:**可用** = 有資料且持續更新;**部分** = 有資料但有限制;**無資料** = 表為空。

| # | 點子 | 用到的表與欄位 | 資料品質 |
| --- | --- | --- | --- |
| 1 | **未裝防毒 / 防毒不是公司標準** | smartit(isdelete=0)LEFT JOIN software(is_antivirus='Y', antivirus_sort)。antivirus_sort 19/20/22 = 趨勢科技 OfficeScan / Apex One,30 = Windows Defender。實測:現行 283 台中沒有任何防毒 2 台、沒有趨勢科技 10 台(含已刪除共 23 台) | **可用**(software 為最新盤點快照,388 台都有資料)。`antiviruses` 表是空的,不能用 |
| 2 | **防毒過期 / 病毒碼版本** | antiviruses(7 欄) | **無資料**(0 列);只能用 software.version 判斷防毒程式版本 |
| 3 | **高風險 CVE 軟體** | cve_mapping_computer、cve_mapping、cve_list、cpe_common_software(+cpe_vendor_mapping 對應廠商) | **無資料**:cve_* 全空;cpe_common_software 344 列且 cpe23 多為 `N/A`;需要匯入 NVD 才能做,目前不可行 |
| 4 | **違規 USB / 隨身碟 / 手機** | system_change(change_type = `USB ADD` 736 / `Portable ADD` 741 / `USB Remove`...、devicename、usbid、volserial、userid、computer_name)+ usb_device(name、usbid、volserial)+ policy.deny_external(R=唯讀、Y=禁止)+ policy_usb_devices(例外清單) | **可用**(約每天 180 筆含其他類型,持續寫入)。usbid 只有 52.8% 能對到 usb_device,volserial 較完整。violation_log 已 1 年多無資料,不要依賴 |
| 5 | **大量外傳檔案(IM + 瀏覽器上傳)** | im_trans_log(trans_action='upload'、filesize、trans_file、imname、userid、audit_date)+ web_upload_backup_log(browser、url_address、filesize、filepath、audit_date)(各含 _history 做趨勢) | **可用**。IM 傳檔近 30 天約 4,800 筆、網頁上傳約 8,300 筆;可依人 / 台 / 日加總 filesize 排行。是否真有備份檔看 filebakpath 與政策 policy_web_upload_backup(8 個政策中 3 個 enable_backup=Y) |
| 6 | **IM 軟體使用與違規(WeChat / LINE / Teams)** | imlog(imname、title、records、modify_date)、policy_deny_im_transfer(baidunetdisk、dingtalk、line、teams、webex、wechat 的 Out 禁傳)、policy.audit_setting_im | **可用**,注意 starttime 有亂值 |
| 7 | **非授權 / 非標準軟體** | software(software、publisher、version、installdate)→ virtual_software_mapping(software_name)→ virtual_software(authorize_type:CopyrightSoftware 38 / FreeSoftware 15 / OtherSoftware 41、is_audit)→ virtual_software_license(授權指派);沒對應到 mapping 的軟體 = 未歸類(約 1,006 筆 / 3.6%) | **可用**。虛擬軟體僅 96 筆,授權(virtual_software.softwareLicense_count)是否有維護需再確認 |
| 8 | **軟體安裝 / 移除稽核(誰裝了什麼)** | software_change(change_type、software_name、publisher、change_date、userid、computer_name) | **可用**(約每天 95 筆;名稱含版本,需 LIKE 前綴對 software) |
| 9 | **異常程式 / 黑名單行程** | tasklist_log(process、smartit_serial、audit_datetime)+ startup(startup_name、startup_command、startup_type)+ services(services_type = 服務顯示名稱) | **部分**:tasklist_log 有 1,415 種行程,只有近日(12-07、12-08)量大;services 只有名稱,**沒有啟動狀態(執行 / 停用)欄位**,「停用服務」做不到,只能檢查「某服務是否存在」 |
| 10 | **登入帳號變更 / 多人共用電腦** | system_audit_log(login_id、userid、smartit_serial、ip_address、wan_ip)、system_change(change_type='User ID'、old_resource、new_resource)、smartit.last_userid / multi_login_account / user_account_list | **可用**(約每天 80 筆登入) |
| 11 | **電腦長期離線 / 沒開機 / 沒政策** | agent_status(is_online、last_check_time)、smartit(audit_date、isdelete、client_policy_name = `_policy_unassigned`、policy_apply_switch)、power_status_log(status、alivetime) | **可用**:現行 283 台中 64 台沒套政策;現行 283 台中 61 台 agent 已超過 7 日未檢查 |
| 12 | **開機時間 / 電源使用** | power_status_log(+history)(status、status_datetime、alivetime、computer_name) | **可用**,資料量最大(75 萬+ 列);status 碼含義未查證,需對照原廠說明 |
| 13 | **政策覆蓋 / 例外盤點** | policy、policy_apply、policy_url(41 條禁止網址)、policy_ssid(22 條 WiFi 白名單)、policy_usb_devices(3 台例外)、policy.audit_setting_* | **可用**,但 policy 主表有 4 個稽核旗標為 N(見下) |
| 14 | **後台管理者操作稽核** | manage_change(+log_history)(login_id、change_type、operate、source_ip、modify_date)、security_controls | **可用**;可看誰查 IM 記錄、誰改政策 |
| 15 | **瀏覽器 / 網址稽核(上網紀錄、被擋網站)** | url_audit(+history)、web_audit_log、url_deny_queue、policy_url | **無資料**(0 列):policy.audit_setting_url 在 8 個政策全為 N。只剩 policy_url 的禁止清單與網頁上傳記錄 |
| 16 | **列印稽核** | print_log、print_log_file | **無資料**:audit_setting_printer 全為 N |
| 17 | **應用程式使用時間 / 黑名單程式** | appusage(+history)、application、policy_deny_app | **無資料**:audit_setting_app_usage 全為 N、enable_appdeny 全為 N |
| 18 | **檔案稽核 / 外洩(新增、刪除、改名)** | files_audit_log(+history)、files_audit*、policy_audit_files_detail | **無資料**:enable_files_audit 全為 N |
| 19 | **軟體派送結果 / 失敗清單** | itexec_*、software_delivery_*(setting、computer、check_condition) | **無資料**(全空);app_store_* 只有 1 個商店項目 |
| 20 | **通知 / 報表** | alert、op_alert、mail_sent_log、reports(179 列 = 內建報表清單)、reports_subscription* | **無資料**(alert、mail 全空);reports 只是報表清單,不是結果 |
| 21 | **違規事件** | violation_log(+device) | **失效**:僅 33 筆,最後 2025-11-26。policy_enable_violation 設 violation_usb 等(8 個政策)但近一年沒有新紀錄,懷疑 Agent 端未回報或功能被關 |
| 22 | **網路流量異常** | netflowlog_history、netflowlog_detail | **無資料**(各 1 列,2026-10-02);enable_network_flow 全為 N |
| 23 | **Windows 防火牆規則** | firewall_rules(1 列)、policy_firewall_rules(0)、policy.is_firewall_enable | **無資料** |
| 24 | **WiFi 白名單** | policy_ssid(ssid、mac)→ ssid(8 列);wifi_log(+history) | 政策設定可用;**wifi_log 為空**,無法知道誰連了非白名單 WiFi |
| 25 | **TPM / 資安硬體** | security_devices(smartit_serial、tpm)、inventory_smartcard / fingerprint / camera | **可用**(security_devices 313 列) |

### 稽核旗標現況(policy 8 個範本)

| 旗標 | 現況 | 影響 |
| --- | --- | --- |
| audit_setting_im | 7 個為 Y | imlog、im_trans_log 有資料 |
| policy_web_upload_backup(enable=Y 5 個,audit+backup=Y 3 個) | 見左 | web_upload_backup_log 有資料 |
| audit_setting_url / app_usage / printer | 全為 N | 對應 url_audit、appusage、print_log 為空 |
| enable_files_audit / enable_capture | 全為 N | files_audit_log 為空(imlog_capture 的截圖則由 IM 稽核產生) |
| enable_appdeny / enable_device_deny / is_firewall_enable / enable_network_flow | 幾乎全為 N | 對應表為空 |
| deny_external(USB) | R(唯讀)4 個、Y 1 個、N 3 個 | USB 事件由 system_change 與 policy_enable_violation 偵測 |

> 想使用 URL / 列印 / 應用程式使用 / 檔案稽核這幾項,不是改資料庫,而是要在 SmartIT 主控台的政策中先開啟對應稽核,Agent 才會開始回報。

---

## 6. 主要關聯圖(mermaid)

```mermaid
erDiagram
    smartit ||--o{ software : "smartit_serial (FK)"
    smartit ||--o{ services : "smartit_serial (FK)"
    smartit ||--o{ startup : "smartit_serial (FK)"
    smartit ||--o{ usb_device : "smartit_serial (FK)"
    smartit ||--o{ security_devices : "smartit_serial (FK)"
    smartit ||--o{ antiviruses : "smartit_serial (FK,空)"
    smartit ||--o{ hotfix : "smartit_serial (FK, Windows更新)"
    smartit ||--o{ hotfixlog : "smartit_serial (Windows更新,不深入)"
    smartit ||--o{ tasklist_log : "smartit_serial (驗證100%)"
    smartit ||--o{ system_audit_log : "smartit_serial 100%"
    smartit ||--o{ system_change : "smartit_serial 100%"
    smartit ||--o{ software_change : "smartit_serial 100%"
    smartit ||--o{ imlog : "smartit_serial 100%"
    smartit ||--o{ im_trans_log : "smartit_serial 100%"
    smartit ||--o{ web_upload_backup_log : "smartit_serial 100%"
    smartit ||--o{ power_status_log : "smartit_serial 100%"
    smartit ||--o{ violation_log : "smartit_serial 100%"
    smartit ||--o{ agent_status : "smartit_serial 100%"
    smartit ||--o{ virtual_software_license : "smartit_serial 100%"
    smartit ||--o{ policy_apply : "item_key = serial 100%"
    policy ||--o{ policy_apply : "policy_key (FK)"
    policy ||--o{ policy_url : "policy_key (FK)"
    policy ||--o{ policy_usb_devices : "policy_key (FK)"
    policy ||--o{ policy_ssid : "policy_key (FK)"
    policy ||--o{ policy_deny_im_transfer : "policy_key (FK)"
    policy ||--o{ policy_web_upload_backup : "policy_key (FK)"
    policy ||--o{ policy_enable_violation : "policy_key (FK)"
    url ||--o{ policy_url : "url_key 100%"
    usb_device ||--o{ policy_usb_devices : "usb_key=serial 100%"
    ssid ||--o{ policy_ssid : "ssid_key=serial 91%"
    users }o--|| organization_group : "org_key 99%"
    smartit }o..o| users : "userid=domain_login_id 53%"
    organization_group ||--o{ organization_group : "up_org_key 72%"
    security_groups ||--o{ security_controls : "security_group_key 90%"
    security_program ||--o{ security_controls : "security_program_key 100%"
    security_groups ||--o{ security_group_member : "security_group_key"
    users ||--o{ security_group_member : "users_key 100%"
    security_groups ||--o{ security_group_organization : "security_group_key"
    virtual_software ||--o{ virtual_software_mapping : "virtual_software_key 100%"
    virtual_software ||--o{ virtual_software_license : "virtual_software_key 100%"
    software }o..o{ virtual_software_mapping : "software=software_name 90% (字串)"
    imlog ||--o{ imlog_capture : "smartit_serial+imagetimestamp 99%"
    violation_log ||--o{ violation_log_device : "violation_log_key 100%"
    event_setting ||--o{ event_audit_log : "event_setting_key (FK,空)"
    system_audit_log ||..o| system_audit_log_history : "封存(同結構)"
    system_change ||..o| system_change_history : "封存(同結構)"
    software_change ||..o| software_change_history : "封存(同結構)"
```

> 備註:`*_history` 與 current 表同結構、無 FK,只靠月度封存搬移;`imlog`/`im_trans_log`/`web_upload_backup_log`/`power_status_log`/`manage_change` 同樣有 history 表(圖省略)。

---

## 7. 注意事項(給後續開發者)

1. **JOIN 一律用 `smartit_serial`**;只有 `computer_guid` 的表(manage_change 例外,它根本不是電腦)要接受 1~2% 遺失。
2. **現行電腦要加 `smartit.isdelete = 0`**:388 列中 105 列已刪除,若漏加會把已除役電腦算進未裝防毒等統計。
3. **電腦的組織**要經由 users 取得(§0 第 2 點),約 47% 的電腦 userid 對不上 users,需允許「組織未知」。
4. **軟體名稱比對**:software_change 帶括號版本;virtual_software_mapping 比對 software 要用完整名稱字串。
5. **日期欄位全是字串**:`yyyyMMdd`(8)、`yyyyMMddHHmmss`(14)、`yyyyMMddHHmmssfff`(17)混用;跨表篩選時取 `LEFT(欄位, 8)`;imlog 的 starttime 不可信,用 modify_date。
6. 查詢 current + history 要 UNION ALL;近 30 天的查詢通常只需 current,但封存日前後(約每月 8~10 日)current 會短暫偏長 / 偏短,邊界用 `modify_date` 判斷更穩。
7. 大表(power_status_log_history 75 萬、software_change_history 31 萬、system_change_history 21 萬)建議必加日期條件;`modify_date` 無索引資訊(未查證)。
8. 敏感內容:imlog.records / title(IM 對話內容)、web_upload_backup_log.url_address / filepath、policy 的 account / password 欄位(policy、policy_web_upload_backup、policy_im_filetran_backup_log)、users.login_password*、software.productkey、os_product_key 都是敏感資料,做報表時不要輸出。
