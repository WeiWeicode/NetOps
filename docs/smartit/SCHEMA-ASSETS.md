# SmartIT 資料庫:資產 / 硬體盤點 / 人員組織 / Agent / Helpdesk / 採購庫存 關聯分析

資料來源:SmartIT(SQL Server,唯讀帳號)。查詢日 2026-12-08。符合率為實際 JOIN 計算;「推測」代表只靠欄位名,未驗證。
全文不含人名、密碼;範例值中的人名以 `<姓名>` 表示。

## 0. 重點結論

1. **鍵的核心是 `smartit.serial`(GUID 字串)**,不是 `computer_guid`。所有硬體盤點子表的 `smartit_serial` 對 `smartit.serial` 符合率 **100%**;`computer_guid` 符合率略低(98.5%~100%),因為重灌 / 換 GUID 後(見 `smartit_guid_change_log`、`agent_itsetup.old_computer_guid`)子表仍留舊 GUID。整合時一律用 `smartit_serial`。
2. **電腦對人**:`smartit.userid`(員工編號,如 `S0xxxxx`)→ `users.employee_id`(= `users.domain_login_id`)。全表符合 207/388(53%),未刪除的 283 台中 161 台(57%)。對不到的原因:共用帳號(`<部門>user`)、`SYSTEM`、尚未匯入 users 的帳號。`smartit.last_userid`、`multi_login_account` 為輔助(last_userid 對 users 符合 233/388)。
3. **電腦對部門 / 組織**:`smartit.organization_key`、`userkey`、`department`、`office`、`asset` 在此庫**全為空**(0/388,僅 1 筆 userkey)。只能走 `smartit.userid → users.employee_id → users.org_key → organization_group.org_key`(users.org_key 對 org 符合 304/306)。`power_status_log.org_key`、`system_change.org_key` 也全空,只有文字欄 `organization_name`(如 `S2100\S2180`,以 `\` 分隔的部門代碼路徑)。另一條文字線索:`computername` 命名慣例為 `<部門>-<員工編號>`(如 `<部門代碼>-<員工編號>`)。
4. **`assets`(390 列)多為自動產生的空殼**:`asset_id`、價格、保固、採購日、驗收日、維護到期日、折舊年限、保管人 / 保管單位**全部為空**(0/390);只有 `equipment_name`、`ip_address`、`mac`、`equipment_type_key`(→ product_type:電腦 388、軟體 2)、`status_key`(都是 `Normal`)有值。`assets.smartit_serial` 有值 268 列,全部對得上 smartit;其餘 122 列沒有對到電腦。
5. **Helpdesk、採購、庫存、折舊、報廢、指派(assign*)、department / company / contact / operator / agentsetting / agentinstall / agenthealthy 等表全部 0 列**。這些功能 SmartIT 沒有使用,資訊要靠 `smartit` + 子表 + `users` / `organization_group` + `assets`(幾乎沒資料)。400 張表中真正有資料的約 100 張。

## 1. 資料量概況(領域內有資料的表)

| 表 | 列數 | 說明 |
|---|---|---|
| smartit | 388(未刪 283) | 主表,一台電腦一列 |
| assets | 390 | 資產空殼 |
| users | 306 | AD 匯入的人員(isdelete=1 僅 1 筆) |
| organization_group | 97 | 組織樹(多為 AD OU) |
| agent_status | 388 | Agent 連線狀態(每台一列) |
| regional_settings | 388 | 地區 / 時區(每台一列) |
| clients | 192 | 另一種 client 類型標記 |
| agent_itsetup / _detail | 818 / 89067 | Agent 安裝 / 更新紀錄與檔案版本 |
| power_status_log / _history | 26906 / 749514 | 開關機 / 電源狀態事件 |
| physical_disk / logical_disk | 464 / 1466 | 實體 / 邏輯磁碟 |
| memorybank | 584 | 記憶體條 |
| display_card / monitor | 455 / 451 | 顯卡 / 螢幕 |
| network_interface_card / tcpips / ip / mac | 3236 / 884 / 617 / 1162 | 網路 |
| printer | 3037 | 印表機 |
| inventory_battery / hid / usb / camera / fingerprint / port / softwaredevice ... | 345 / 2926 / 2046 / 188 / 141 / 534 / 1041 | 周邊盤點 |
| software / hotfix / software_change | 27981 / 24287 / 2855 | 軟體、修補、軟體異動 |
| system_change / _history | 5445 / 213017 | 硬體 / 使用者 / IP / USB 異動 |
| manage_change | 607 | 管理端操作紀錄 |
| 空表(0 列) | -- | helpdesk*、hd_*、product、product_status、purchase_orders、stocks、not_use_stock、depreciation_rec、assign*、asset(單數)、asset_relation、asset_check_*、scrap*、finances、department、company、contact、operator、agentsetting、agentinstall、agenthealthy、license_type、help_desk_relate_asset、hd_related_assets ... |

## 2. 關聯總表

標記:**FK** = 已宣告外鍵;**已驗證(x%)** = 以資料實測符合率;**推測** = 僅欄位名推論。符合率分母為子表總列數。

### 2.1 電腦(smartit)與子表

此領域的 77 個宣告 FK 大多屬 policy / hd,**電腦子表全部沒有宣告 FK**,下列都是隱含關聯。

| 子表.欄位 | 父表.欄位 | 狀態 | 備註 |
|---|---|---|---|
| agent_status.smartit_serial | smartit.serial | 已驗證(388/388=100%) | 一台一列,另有 status_code(全為 2)、is_online(Y 348 / L 40)、last_check_time |
| regional_settings.smartit_serial / computer_guid | smartit.serial / computer_guid | 已驗證(100%) | regional_settings 主鍵就是 computer_guid |
| clients.smartit_serial | smartit.serial | 已驗證(192/192) | clients_type 為客戶端類型 |
| physical_disk.smartit_serial | smartit.serial | 已驗證(464/464=100%) | guid 462/464 |
| logical_disk.smartit_serial | smartit.serial | 已驗證(1466/1466) | guid 1464 |
| memorybank.smartit_serial | smartit.serial | 已驗證(584/584) | guid 580 |
| display_card / monitor | smartit.serial | 已驗證(455/455、451/451) | guid 453、450 |
| network_interface_card / tcpips / ip / mac | smartit.serial | 已驗證(100%) | NIC guid 3215/3236(99.4%)、mac guid 1154/1162 |
| printer | smartit.serial | 已驗證(3037/3037) | guid 3002(98.8%) |
| inventory_battery / hid / usb / softwaredevice / port / camera / fingerprint / smartcard / sensor / nfc | smartit.serial | 已驗證(100%) | 只有 smartit_serial,沒有 computer_guid |
| software / hotfix / software_change / system_change / startup / media / usb / bluetooths / network_drive / scsi / keyboard / mouse / cdrom / usb_device | smartit.serial | 已驗證(100%) | guid 較低者:software 99.4%、usb_device 88.7%、startup 99.3% |
| power_status_log.smartit_serial / computer_guid | smartit.serial / computer_guid | 已驗證(26963/26963 = 100%) | 兩欄都 100% |
| virtual_software_license | smartit.serial | 已驗證(6131/6131) | 虛擬軟體授權對應 |
| agent_itsetup.smartit_serial | smartit.serial | 已驗證(有值者 413/413;405 筆為空) | 405 筆空值多為新機首次安裝;此時可改用 computer_guid(804/818) |
| agent_itsetup_detail.agent_itsetup_key | agent_itsetup.serial | 推測未驗證(大表未查) | 一次更新對應多個檔案版本 |
| smartit_overuse.computer_guid | smartit.computer_guid | 已驗證(4/5) | 超額授權的電腦 |
| computer_relation(asset_key, smartit_serial, computer_guid) | assets / smartit | 已驗證(1 列,三者皆對得上) | 幾乎沒用 |
| assets.smartit_serial | smartit.serial | 已驗證(268/268 有值者 100%;122 列為空) | 資產對電腦的主要鍵 |
| assets.mac ↔ smartit.mac | 值比對 | 已驗證(268/390 同值) | 可作無 smartit_serial 時的備援對照 |
| assets.serial_number ↔ smartit.smbios_serialnumber | 值比對 | 已驗證(0%) | assets.serial_number 全空,無法用 |
| hd_ticket_title.smartit_serial(uniqueidentifier) | smartit.serial(nvarchar) | 推測未驗證(表為空) | 型別不一致,JOIN 需轉型 |
| hd_related_assets.asset_key | assets.asset_key | 推測未驗證(表為空) | |
| assign.asset_key / computer_guid / users_key / organization_key | assets / smartit / users / org | 推測未驗證(表為空) | 原設計的「資產指派」 |
| depreciation_rec.item_key、not_use_stock.item_key | purchase_orders / assets | 推測未驗證(表為空) | |

### 2.2 人員 / 組織

| 子欄位 | 父欄位 | 狀態 | 備註 |
|---|---|---|---|
| smartit.userid | users.employee_id(= domain_login_id) | 已驗證(207/388=53%;未刪除 161/283=57%) | 主要的電腦到人;employee_id 有 3 組重複值需注意 |
| smartit.userid | users.system_login_id | 已驗證(4/388) | 幾乎沒用 |
| smartit.userid | users.users_key | 已驗證(0/388) | users_key 是 GUID,與 userid 不是同一種鍵 |
| smartit.last_userid | users.employee_id | 已驗證(233/388=60%) | 比 userid 稍高(userid 會變成 SYSTEM) |
| power_status_log.userid | users.employee_id | 已驗證(13330/26967=49%) | |
| power_status_log.loginid | users.domain_login_id | 已驗證(15911/26967=59%) | |
| smartit.organization_key / userkey | organization_group.org_key / users.users_key | 欄位全空(0/388) | 此庫不可用 |
| power_status_log.org_key、system_change.org_key | organization_group.org_key | 欄位全空 | 只有 organization_name 文字 |
| manage_change.org_key | organization_group.org_key | 已驗證(51/607;556 筆為空) | |
| users.org_key | organization_group.org_key | 已驗證(304/306=99%) | **人到部門**的鍵 |
| users.agent_org_key / agent_user_key | org / users | 欄位全空 | |
| users.manager_key | users.users_key | 已驗證(1 筆) | 主管欄幾乎沒填 |
| organization_group.up_org_key | organization_group.org_key | 已驗證(70/97 有上層;其餘 27 為頂層,up_org_key 為空字串) | 組織樹;`org_serial` 存 AD DN(`OU=...,DC=...`),`org_name` 為部門代碼(如 S1500);`org_pathkey`、`serial_name` 為空 |
| users.ldap | AD DN | 文字資訊 | 可由 DN 的 OU 還原部門路徑(如 `OU=Dept-S3130,OU=S3100`) |
| security_group_member.users_key | users.users_key | 已驗證(6/6) | 權限群組成員 |
| security_group_organization.organization_key | organization_group.org_key | 已驗證(1/2) | |
| op_organization.org_key | organization_group.org_key | 推測未驗證(表為空) | 操作者管轄組織 |

### 2.3 資產、產品、狀態

| 子欄位 | 父欄位 | 狀態 | 備註 |
|---|---|---|---|
| assets.equipment_type_key | product_type.product_type_key | 已驗證(390/390) | 電腦 388、軟體 2 |
| assets.status_key | product_status.status_key | 不成立(0/390;product_status 為空) | status_key 為文字 `Normal` |
| assets_status_change.asset_key | assets.asset_key | 已驗證(4/4) | 狀態異動只有 4 筆 |
| assets.last_updated_user_key | users.users_key | 已驗證(3/390) | |
| assets.custodian_userkey / custodian_orgkey | users / organization_group | 已驗證(userkey 1 筆可對;orgkey 0 筆有值) | 保管人制度未使用 |
| asset_relation.asset_root_key / asset_key | assets.asset_key | 推測未驗證(表為空) | 資產母子關係 |
| product.product_type_key | product_type | 推測未驗證(表為空) | |
| purchase_orders.product_key | product.product_key | 推測未驗證(表為空) | |
| stocks / vstocks | product | 推測(view,表為空) | |
| license_type.soft_type | software / purchase_orders.software_type | 推測未驗證(表為空) | |

### 2.4 已宣告 FK(此領域相關)

77 個 FK 中屬此領域者僅:

- `hd_ticket_title` → `hd_attch_list`、`hd_category_type`、`hd_priority_type`、`hd_ticket_status`(及 `_history` 對應)、`hd_ticket_detail` → `hd_ticket_status`
- `policy_*` → `policy.serial` / `serial_ck`(政策子表,約 30 個)
- `itexec_group_detail` → `itexec_group`、`itexec_package_detail` → `itexec_package`
- `event_audit_*` → `event_setting`

smartit 與 assets / users 之間**沒有任何宣告 FK**(原文 fks.tsv 中的 `xxx.smartit_serial → smartit.serial` 屬其他領域的表)。

### 2.5 View(定義讀不到,以下為依名稱與欄位的推測)

| View | 推測內容 |
|---|---|
| vsmartit_data | smartit + assets/users 的彙整檢視 |
| vpc_org_user | 電腦 ↔ 組織 ↔ 使用者(smartit.userid → users.employee_id → org) |
| vuserorg / vusers_data / vorg | users ⋈ organization_group |
| vstocks / vstocks_no_org | product / purchase_orders 庫存彙總(資料表為空) |
| vorders_assign* / vorders_not_assign* | purchase_orders 對 assign 的指派狀況(空) |
| vsystem_change / vsystem_audit_log / vpatch_log / vappusage / vurl_audit(+_history) | 對應基礎表加上 org / user 名稱的檢視 |

## 3. 電腦如何對到人與部門

```
smartit.serial (電腦)
  ├─ smartit.userid        ──► users.employee_id (= domain_login_id) ──► users.org_key ──► organization_group.org_key
  │                                                                                          └─ up_org_key 往上找部門樹
  ├─ smartit.last_userid   ──► 同上(備援,對得上的比例較高 60%)
  ├─ smartit.computername  = "<部門代碼>-<員工編號>"(命名慣例,可用字串切分作備援)
  ├─ power_status_log.organization_name = "S2100\S2180"(文字部門路徑,歷史事件快照)
  └─ assets.smartit_serial ◄─ assets(資產空殼;custodian_* 全空,不能拿來找人)
```

建議實作:`LEFT JOIN users u ON u.employee_id = COALESCE(NULLIF(s.userid,'SYSTEM'), s.last_userid)`;`u.isdelete=0`;employee_id 有 3 組重複,取 `status='Y'` 者;對不到的用 computername 前綴補部門。org 由 `users.org_key` 取,需遞迴 `up_org_key`;因 `org_name` 為部門代碼,若要顯示中文部門名需另外對照(此庫 `department_name`、`company_name` 為空)。

## 4. smartit 主表 164 欄分組

範例值取自 2026-12-08 兩筆實際資料,僅列格式。所有 nvarchar。`audit_date` 類欄位為字串 `yyyyMMddHHmmss`。

### 4.1 識別(10)
| 欄位 | 範例格式 |
|---|---|
| serial | GUID 小寫(PK,子表 smartit_serial 指向它) |
| computer_guid | GUID(重灌 / 換 GUID 會變) |
| lsid | `GUID|MAC|MAC|`(多值以 | 分隔) |
| machine_id | GUID(大寫) |
| smartit_uuid | GUID(大寫,另一種識別) |
| svr_guid | 通常 NULL |
| sid / sidmachine / sidmachinedomain | `S-1-5-21-...` |
| vans_identifier | 數字串 |
| cpu_id | `0xBFEBFBFF000306C3` |

### 4.2 電腦名稱 / 使用者 / 組織(**使用者與組織相關**)
| 欄位 | 範例格式 / 備註 |
|---|---|
| computername | `<部門代碼>-<員工編號>`、`NB001-<部門>`、`<員工編號>-PC` |
| userid | 員工編號 `S0xxxxx`(也會出現 `SYSTEM`、共用帳號 `<部門>user`) |
| last_userid | 最後登入的員工編號 |
| multi_login_account / user_account_list | 多帳號登入清單 |
| login_domain / nt_domain | `gsmc.com.tw`、`gigasolar.com.cn` |
| organization_key、userkey、office、department、asset、location、finance_serial、etc、computer_description | **全空** |
| user_assign_type | NULL |
| user_field1~12、test01~10 | 空 / 預留 |
| branchid | `GSMC-ASSET`(分公司 / 資產群組) |
| os_reg_user / os_reg_org | 空 |

### 4.3 作業系統(**OS 相關**)
| 欄位 | 範例格式 |
|---|---|
| os | `Windows 10 Pro`、`Windows 11 Pro`、`Windows Server 2019 Standard`、`Windows 7 Professional` |
| os_display_version | `22H2`、`25H2`、`26H2`(Win7 / Server 2012 為空) |
| os_version | `10.0`(Win10 / 11 都是 10.0;不可用來分辨) |
| os_servicepack | `Service Pack 0` |
| os_build | `19045.6456`、`26200.9974`(Win7 為 `7601`)**判斷 Win10 / Win11 與修補等級用** |
| os_iswow64 | `Y` / `N`(64 位元) |
| os_product_id、os_product_key | 序號類(敏感,不取用) |
| 安裝日 | smartit 主表**沒有 OS 安裝日欄位**;可用 `first_write_date`(首次回報)近似,或 `hotfix.installon` |
| 實測分佈(未刪 283 台) | Win10 22H2 153、Win11 25H2 66、Win11 26H2 9、Win7 13、Server 2012 R2 8、其他 Win10 舊版約 20 |

### 4.4 硬體(CPU / 記憶體 / 磁碟 / 主機板 / BIOS / 顯示)
| 欄位 | 範例格式(單位) |
|---|---|
| cpu_count / cpu_logicalcount / cpu_corecount / cpu_socketcount | 整數 1、12、6、1 |
| cpu_processor | `12th Gen Intel(R) Core(TM) i5-12400` |
| cpu_speed | 3300(MHz) |
| cpu_vendor、cpu_family、cpu_model、cpu_stepping、cpu_family2、cpu_familyname | 文字 |
| memory_physical_total / memory_physical_free | 8117 / 6238(**MB**) |
| memory_pagefile_total/free、memory_virtual_total/free、memory_total、memory_free | MB |
| hdd / hdd_free | 591093 / 427826(**MB**,所有磁碟總和) |
| bios_name / bios_date / bios_copyright / bios_extendinfo | `AMI` / `09/28/2015`(`MM/dd/yyyy`) |
| smbios_model / smbios_manufacturer / smbios_serialnumber / smbios_version | `Veriton X2690G` / `Acer` / 序號 |
| system_board_manufacturer / model / version / serial | 主機板資訊 |
| system_enclosure_manufacturer / version / serial | 機殼資訊(序號可當資產序號,**保固查詢用**) |
| system_dmi_version | 空 |
| video_adapter / chipset / dac / memory / bios / resolution / driverversion / driverdate | `Intel(R) UHD Graphics 730`、`1920 x 1080 - 32 bits` |
| have_floppy / have_cdrom | 旗標 |
| hosttype | 0=Server、1=PC、2=Notebook、6=Virtual Machine(對照表 `hosttype`) |

### 4.5 網路
| 欄位 | 範例格式 |
|---|---|
| ip | `10.10.x.x`(可能含多個,字串) |
| mac | `48-0F-CF-3A-38-70` |
| lan_card | `Realtek PCIe GbE Family Controller` |
| winsock_desc / winsock_version、proxyserver、defaultbrowser、defaultmailclient | 文字 |
| serverip、servercomputername | Agent 回報的伺服器 |

### 4.6 時間 / 回報 / Agent(**Agent 版本、開機、回報**)
| 欄位 | 範例格式 |
|---|---|
| audit_date | `20261208080829`(盤點時間,本機時間 yyyyMMddHHmmss) |
| audit_date_utc | `20261208000829`(UTC) |
| write_date | `20261208080836`(寫入 DB 時間,14 碼) |
| first_write_date | `20241203120158`(首次回報,可近似 OS 安裝 / 加入管理日) |
| systemlastboottime | `20261208080338000`(**最後開機**,17 碼含毫秒) |
| shutdownorreboottime | `20261207172951000`(上次關機 / 重開機) |
| systemuptime | 869(單位未確認,推測為分鐘;長期開機者可達 26269) |
| version | **Agent 版本** `10.1(10.1.26.0508_20260720)`;分佈 0508 版 154、0429_20260521 版 81、舊 24.1016 版 38、0429_20260506 版 10 |
| itsetup_name / itsetup_result / itsetup_audittime | 最近一次安裝程式結果(多為空,time 為 17 碼) |
| client_policy_name | `預設全集團USB RO Wifi Deny`(套用的管制政策) |
| policy_apply_switch、ever_policy_apply | `Y` / `N` 旗標 |
| recorddisable / recorddisable_type | `N` 旗標 |
| isdelete | 0=使用中、1=已刪除(283 / 105) |
| command1~10、command1_text~10_text | 遠端指令欄位,幾乎不用 |
| default_execute_path | 空 |
| **最後回報判斷**:`agent_status.last_check_time`(心跳,最準:`20261208083029`)優於 `smartit.write_date`。實測未刪 283 台中 write_date 近 7 日僅 71 台、超過 30 日 201 台,**盤點不是每天更新,不能用來判斷離線**。 |

## 5. 其他重點子表欄位格式

| 表 | 重要欄位 | 備註 |
|---|---|---|
| agent_status | is_online(Y 348 / L 40)、status_code(全 2)、last_check_time(14 碼) | L 的意義未確認(推測為被鎖定 / 登出,待向 SmartIT 文件確認) |
| physical_disk | isssd(Y/N)、ssdhealth(0–100,數字字串,143 筆空)、ssdtotalwrites、usagehours(通電時數)、capacity(MB)、bustype、modelnumber、driveletters | SSD 健康度可直接用 |
| logical_disk | mapping_drive、total_space、free_space(MB)、disk_type(Local / Remote)、issysdisk | 網路磁碟 total=4194303 為上限值 |
| memorybank | memory_size(MB)、memory_type(DDR4 / LPDDR4)、memory_speed、memory_manufacturer、memory_bank | 可算插槽使用數 |
| inventory_battery | battery 只有名稱文字 | **無電池健康度(容量 / 循環次數)**,只能判斷有無電池(筆電) |
| monitor | year、week、inch、manufacturer、model | 可推出廠年份 |
| tcpips | ip、mac、gateway、dhcpenable、net_status(`已啟用`)、leaseexpires | 每張網卡一列 |
| software | software、version、publisher、installdate、is_antivirus、antivirus_sort | 可做軟體清單 / 防毒覆蓋 |
| hotfix | hotfix、installon(`yyyyMMdd`) | 修補更新日期 |
| power_status_log | status(0–5、10)、status_datetime(17 碼)、alivetime(開機持續時間,單位秒推測)、organization_name、custodian、custodian_org | status 代碼意義推測(0~5:開機 / 登入 / 登出 / 關機 / 睡眠等),需對照確認 |
| system_change | change_type:User ID 1942、USB ADD 736、USB Remove 724、Portable ADD 741、IP 409、Video Adapter 52、HDD Free 7、HDD 2、CDROM 6 | 異動稽核 |
| agent_itsetup | old_version、new_version、modify_date、loginid、computername | Agent 升級歷程 |
| agent_itsetup_detail | agent_file、agent_version(如 ITExecTask.exe 0.0.0.30) | 各模組檔案版本 |

## 6. IT 管理資訊點子(可直接用現有資料做)

| # | 點子 | 用到的表與欄位 | 備註 |
|---|---|---|---|
| 1 | 硬碟快滿 | smartit.hdd、hdd_free(MB);logical_disk.free_space/total_space + issysdisk | 實測未刪電腦剩餘 <10% 有 2 台;系統磁碟另用 logical_disk |
| 2 | 記憶體不足 / 升級建議 | smartit.memory_physical_total;memorybank.memory_size/bank | 實測 <4GB 有 25 台 |
| 3 | SSD 壽命 / 健康度預警 | physical_disk.ssdhealth、ssdtotalwrites、usagehours、isssd、modelnumber + smartit_serial → smartit.computername、userid | ssdhealth 低於 80 者列為更換候選;最低約 15 |
| 4 | 長期未回報 / 離線 | agent_status.last_check_time、is_online;smartit.write_date | 用 last_check_time,不要用 write_date |
| 5 | Agent 版本分佈 / 待升級清單 | smartit.version;agent_itsetup.old_version/new_version/modify_date;agent_itsetup_detail.agent_version | 舊 24.1016 版 38 台 |
| 6 | OS 版本 / 末版風險 | smartit.os、os_display_version、os_build、hosttype | Win7 13 台、Server 2012 R2 8 台、Win10 舊版(21H1 以下)約 20 台;Win10 已停止支援需換機規劃 |
| 7 | 修補落後(以 build 比對) | smartit.os_build 與同 os_display_version 的最大值;hotfix.installon | 以最大 build 為基準,落後者列表 |
| 8 | 開機時間過長 / 久未重啟 | smartit.systemlastboottime、shutdownorreboottime、systemuptime | |
| 9 | 汰換評估(機齡) | smartit.bios_date、first_write_date;monitor.year;smbios_manufacturer/model | bios_date 近似出廠日(MM/dd/yyyy) |
| 10 | 保固 / 折舊到期 | assets.warranty、maintenance_due_date、depreciation_years、date_purchase;purchase_orders.warranty;depreciation_rec | **此庫全空,無法做**;可改用 bios_date 推機齡 + smbios_serialnumber 或 system_enclosure_serial 到廠商網站查保固 |
| 11 | 電池健康度 | inventory_battery.battery | 只有名稱,**無健康度**;僅能判斷筆電有無電池,健康度需 Agent 另蒐集 |
| 12 | 資產與盤點對不上 | assets.smartit_serial 為空 122 列;smartit 無對應 assets 者;assets.mac vs smartit.mac | 清理孤兒資產 |
| 13 | 使用者 / 部門清冊 | smartit.userid → users.employee_id → users.org_key → organization_group(含 up_org_key 樹) | 對不到者(SYSTEM、共用帳號)列為待補 |
| 14 | 一人多機、共用機 | smartit.userid / multi_login_account;system_change(change_type='User ID') | 1942 筆登入帳號異動 |
| 15 | USB / 周邊異動稽核 | system_change.change_type(USB ADD/Remove、Portable ADD)、devicename、usbid、userid;inventory_usb;inventory_hid | |
| 16 | 防毒覆蓋率 | software.is_antivirus、antivirus_sort、software、version | 未裝防毒者列表 |
| 17 | 軟體授權 / 黑名單 | software、virtual_software_license、virtual_software_mapping | |
| 18 | 開關機 / 使用時段統計 | power_status_log.status、status_datetime、alivetime、userid | status 代碼意義需先確認 |
| 19 | 重灌 / GUID 變動追蹤 | agent_itsetup.old_computer_guid ≠ computer_guid;smartit_guid_change_log | |
| 20 | 網路:IP / 網段、DHCP / 固定 IP | tcpips.ip、gateway、dhcpenable、leaseexpires;smartit.ip | 網段歸屬 |
| 21 | 螢幕 / 周邊盤點 | monitor、printer、inventory_camera/fingerprint | |
| 22 | 離職 / 帳號失效但仍有電腦 | users.isdelete、status;smartit.userid | 目前 users.isdelete=1 僅 1 筆,AD 失效需另判 |

## 7. 資料品質注意事項

- smartit 有 105 筆 isdelete=1(同一台重灌後舊紀錄),查詢要加 `isdelete=0`;同一 `computername` 可能出現多筆。
- hdd / memory 單位為 MB,但邏輯磁碟網路磁碟 total_space 上限 4194303(MB,即 4 TB 上限),不能當真實容量。
- users.employee_id 有 3 組重複值;userid 為 `SYSTEM` 的電腦要改用 last_userid。
- smartit.write_date 不是心跳。要看在線請用 agent_status。
- power_status_log_history 749514 列,查詢請加 smartit_serial 與時間範圍。
- 此庫沒有 Helpdesk / 採購 / 庫存 / 折舊 / 保固資料,這些功能若要做需自建。

## 8. ER 圖(只畫主要表)

```mermaid
erDiagram
    smartit ||--o| agent_status : "smartit_serial"
    smartit ||--o| regional_settings : "smartit_serial"
    smartit ||--o{ physical_disk : "smartit_serial"
    smartit ||--o{ logical_disk : "smartit_serial"
    smartit ||--o{ memorybank : "smartit_serial"
    smartit ||--o{ display_card : "smartit_serial"
    smartit ||--o{ monitor : "smartit_serial"
    smartit ||--o{ network_interface_card : "smartit_serial"
    smartit ||--o{ tcpips : "smartit_serial"
    smartit ||--o{ printer : "smartit_serial"
    smartit ||--o{ inventory_battery : "smartit_serial"
    smartit ||--o{ software : "smartit_serial"
    smartit ||--o{ hotfix : "smartit_serial"
    smartit ||--o{ power_status_log : "smartit_serial"
    smartit ||--o{ system_change : "smartit_serial"
    smartit ||--o{ agent_itsetup : "smartit_serial"
    assets }o--o| smartit : "smartit_serial (268/390)"
    assets }o--|| product_type : "equipment_type_key"
    assets ||--o{ assets_status_change : "asset_key"
    smartit }o--o| users : "userid = employee_id (57%)"
    users }o--o| organization_group : "org_key"
    organization_group }o--o| organization_group : "up_org_key"
    users ||--o{ security_group_member : "users_key"
    agent_itsetup ||--o{ agent_itsetup_detail : "serial = agent_itsetup_key (推測)"
    hd_ticket_title }o--o| smartit : "smartit_serial (空表)"
    assign }o--o| assets : "asset_key (空表,推測)"
```

## 9. 已知限制

- View 定義讀不到,第 2.5 節為推測。
- `power_status_log.status` 代碼、`agent_status.is_online='L'`、`smartit.systemuptime` 單位未經官方文件確認。
- agent_itsetup_detail、power_status_log_history 等大表只查了結構與抽樣,未做全表符合率。
