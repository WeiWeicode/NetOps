-- migrations/006 的一次性資料修正(AC-01、AC-11;deploy/clickhouse/ad-fix-006.sh 呼叫,不要直接執行)。
-- 1. 舊資料 4776 的帳號在「登入帳戶」、原因在「錯誤碼」沒解析(account / reason 空白):從訊息補上(同 adlog.js toEvent / enrichEvent;
--    狀態碼對照同 adlog.js NT_STATUS,改一邊要同步)。值是 '-' 或 'NULL SID' 視為空白(同 adlog.js field);帳號 / 原因已有值的不改;錯誤碼 0x0 視為空白(同 adlog.js lineField)。
-- 2. 舊資料 4740 的「呼叫者電腦名稱」沒解析(workstation 空白):從訊息補上。
-- 3. 備份後清空 ad_heat_5m / 1h / 1d,從 ad_events 依 migrations/006 的定義重建(insert_deduplicate = 0:彙總表有去重視窗)。
--    執行期間 netops-ingest 必須停止(ad-fix-006.sh 會檢查),否則重建期間寫入的列會被算兩次或漏算。

ALTER TABLE netops.ad_events UPDATE
    account = if(account != '', account, if(trimBoth(extract(message, '(?m)^[ \t]*(?:登入帳戶|Logon Account)[ \t]*[:：][ \t]*([^\r\n]*)')) IN ('-', 'NULL SID'), '', trimBoth(extract(message, '(?m)^[ \t]*(?:登入帳戶|Logon Account)[ \t]*[:：][ \t]*([^\r\n]*)')))),
    reason = if(reason != '' OR if(lower(extract(message, '(?m)^[ \t]*(?:錯誤碼|Error Code)[ \t]*[:：][ \t]*(0x[0-9A-Fa-f]+)')) = '0x0', '', extract(message, '(?m)^[ \t]*(?:錯誤碼|Error Code)[ \t]*[:：][ \t]*(0x[0-9A-Fa-f]+)')) = '', reason,
                if(transform(lower(if(lower(extract(message, '(?m)^[ \t]*(?:錯誤碼|Error Code)[ \t]*[:：][ \t]*(0x[0-9A-Fa-f]+)')) = '0x0', '', extract(message, '(?m)^[ \t]*(?:錯誤碼|Error Code)[ \t]*[:：][ \t]*(0x[0-9A-Fa-f]+)'))), ['0xc000006a', '0xc0000064', '0xc0000234', '0xc0000072', '0xc0000193', '0xc0000071', '0xc0000224', '0xc000006f', '0xc0000070', '0xc000015b', '0xc000006d', '0xc0000133', '0xc0000371', '0xc000005e', '0xc0000413'], ['密碼錯誤', '帳號不存在', '帳號已鎖定', '帳號已停用', '帳號已過期', '密碼已過期', '下次登入須變更密碼', '不在允許登入的時間', '不允許從此工作站登入', '未授與此登入類型', '使用者名稱或密碼錯誤', '與 DC 時間不同步', '本機帳戶存放區沒有此帳號的認證資料', '目前沒有可處理登入要求的登入伺服器', '驗證防火牆拒絕（受保護的帳戶）'], '') = '', if(lower(extract(message, '(?m)^[ \t]*(?:錯誤碼|Error Code)[ \t]*[:：][ \t]*(0x[0-9A-Fa-f]+)')) = '0x0', '', extract(message, '(?m)^[ \t]*(?:錯誤碼|Error Code)[ \t]*[:：][ \t]*(0x[0-9A-Fa-f]+)')),
                   concat(transform(lower(if(lower(extract(message, '(?m)^[ \t]*(?:錯誤碼|Error Code)[ \t]*[:：][ \t]*(0x[0-9A-Fa-f]+)')) = '0x0', '', extract(message, '(?m)^[ \t]*(?:錯誤碼|Error Code)[ \t]*[:：][ \t]*(0x[0-9A-Fa-f]+)'))), ['0xc000006a', '0xc0000064', '0xc0000234', '0xc0000072', '0xc0000193', '0xc0000071', '0xc0000224', '0xc000006f', '0xc0000070', '0xc000015b', '0xc000006d', '0xc0000133', '0xc0000371', '0xc000005e', '0xc0000413'], ['密碼錯誤', '帳號不存在', '帳號已鎖定', '帳號已停用', '帳號已過期', '密碼已過期', '下次登入須變更密碼', '不在允許登入的時間', '不允許從此工作站登入', '未授與此登入類型', '使用者名稱或密碼錯誤', '與 DC 時間不同步', '本機帳戶存放區沒有此帳號的認證資料', '目前沒有可處理登入要求的登入伺服器', '驗證防火牆拒絕（受保護的帳戶）'], ''), '（', if(lower(extract(message, '(?m)^[ \t]*(?:錯誤碼|Error Code)[ \t]*[:：][ \t]*(0x[0-9A-Fa-f]+)')) = '0x0', '', extract(message, '(?m)^[ \t]*(?:錯誤碼|Error Code)[ \t]*[:：][ \t]*(0x[0-9A-Fa-f]+)')), '）')))
WHERE event_id = 4776 AND (account = '' OR reason = '')
SETTINGS mutations_sync = 2;

ALTER TABLE netops.ad_events UPDATE
    workstation = if(trimBoth(extract(message, '(?m)^[ \t]*(?:呼叫者電腦名稱|Caller Computer Name)[ \t]*[:：][ \t]*([^\r\n]*)')) = '-', '', trimBoth(extract(message, '(?m)^[ \t]*(?:呼叫者電腦名稱|Caller Computer Name)[ \t]*[:：][ \t]*([^\r\n]*)')))
WHERE event_id = 4740 AND workstation = ''
SETTINGS mutations_sync = 2;

-- 清空前先備份(ad_heat_*_bak006;ad-fix-006.sh 確認沒有同名備份表才執行)。驗證重建結果後由需求方 DROP(RUNBOOK-ad §5.1)
CREATE TABLE netops.ad_heat_5m_bak006 AS netops.ad_heat_5m;
CREATE TABLE netops.ad_heat_1h_bak006 AS netops.ad_heat_1h;
CREATE TABLE netops.ad_heat_1d_bak006 AS netops.ad_heat_1d;
INSERT INTO netops.ad_heat_5m_bak006 SETTINGS insert_deduplicate = 0 SELECT * FROM netops.ad_heat_5m;
INSERT INTO netops.ad_heat_1h_bak006 SETTINGS insert_deduplicate = 0 SELECT * FROM netops.ad_heat_1h;
INSERT INTO netops.ad_heat_1d_bak006 SETTINGS insert_deduplicate = 0 SELECT * FROM netops.ad_heat_1d;

TRUNCATE TABLE netops.ad_heat_5m;
TRUNCATE TABLE netops.ad_heat_1h;
TRUNCATE TABLE netops.ad_heat_1d;

INSERT INTO netops.ad_heat_5m (bucket, total_events, issue_events, fail_logons, lockouts, priv_changes, account_changes, top_fail_src, top_fail_account) SETTINGS insert_deduplicate = 0
SELECT toStartOfFiveMinutes(l.event_time) AS bucket, count() AS total_events, countIf(l.is_issue = 1) AS issue_events,
       countIf((l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != ''))) AS fail_logons, countIf(l.event_id = 4740) AS lockouts,
       countIf(l.privileged = 1 OR l.event_id IN (1102, 4794)) AS priv_changes,
       countIf(l.event_id IN (4720, 4722, 4725, 4726, 4724, 4738, 4781, 4767, 4741, 4743, 4727, 4731, 4754, 4728, 4729, 4732, 4733, 4756, 4757, 4704, 4794)) AS account_changes,
       topKIfState(3)(l.src_ip, (l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != '')) AND l.src_ip != toIPv6('::')) AS top_fail_src,
       topKIfState(3)(l.account, (l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != '')) AND l.account != '') AS top_fail_account
FROM netops.ad_events AS l GROUP BY bucket;
INSERT INTO netops.ad_heat_1h (bucket, total_events, issue_events, fail_logons, lockouts, priv_changes, account_changes, top_fail_src, top_fail_account) SETTINGS insert_deduplicate = 0
SELECT toStartOfHour(l.event_time) AS bucket, count() AS total_events, countIf(l.is_issue = 1) AS issue_events,
       countIf((l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != ''))) AS fail_logons, countIf(l.event_id = 4740) AS lockouts,
       countIf(l.privileged = 1 OR l.event_id IN (1102, 4794)) AS priv_changes,
       countIf(l.event_id IN (4720, 4722, 4725, 4726, 4724, 4738, 4781, 4767, 4741, 4743, 4727, 4731, 4754, 4728, 4729, 4732, 4733, 4756, 4757, 4704, 4794)) AS account_changes,
       topKIfState(3)(l.src_ip, (l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != '')) AND l.src_ip != toIPv6('::')) AS top_fail_src,
       topKIfState(3)(l.account, (l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != '')) AND l.account != '') AS top_fail_account
FROM netops.ad_events AS l GROUP BY bucket;
INSERT INTO netops.ad_heat_1d (bucket, total_events, issue_events, fail_logons, lockouts, priv_changes, account_changes, top_fail_src, top_fail_account) SETTINGS insert_deduplicate = 0
SELECT toStartOfDay(l.event_time) AS bucket, count() AS total_events, countIf(l.is_issue = 1) AS issue_events,
       countIf((l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != ''))) AS fail_logons, countIf(l.event_id = 4740) AS lockouts,
       countIf(l.privileged = 1 OR l.event_id IN (1102, 4794)) AS priv_changes,
       countIf(l.event_id IN (4720, 4722, 4725, 4726, 4724, 4738, 4781, 4767, 4741, 4743, 4727, 4731, 4754, 4728, 4729, 4732, 4733, 4756, 4757, 4704, 4794)) AS account_changes,
       topKIfState(3)(l.src_ip, (l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != '')) AND l.src_ip != toIPv6('::')) AS top_fail_src,
       topKIfState(3)(l.account, (l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != '')) AND l.account != '') AS top_fail_account
FROM netops.ad_events AS l GROUP BY bucket;
