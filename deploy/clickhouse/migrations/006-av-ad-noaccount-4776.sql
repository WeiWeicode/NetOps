-- AC-01(2026-12-02,docs/reviews/2026-12-02-av-acceptance.md;需求方決定「4776 帳號空白的獨立一類,不算登入失敗」):
--   ad_heat_* 的 fail_logons / top_fail_* 改為:4625、4771,以及帳號不空白的 4776。帳號空白的 4776 另由 API 從原始表列「無帳號的驗證失敗」。
--   表結構不變(沒有新增欄位);只換物化檢視。新名稱 ad_heat_*_mv2,舊的 ad_heat_*_mv 刪除(005 已不再建立舊的)。
-- 可重複執行:DROP … IF EXISTS / CREATE … IF NOT EXISTS。
-- 第一次套用(需求方手動,合併前):
--   1. 先停 netops-ingest(事件留在 Redis Stream,不會遺失):刪舊 MV 到建新 MV 之間寫入的列不會進彙總
--   2. 套用本檔,接著執行 deploy/clickhouse/ad-fix-006.sh(補舊資料的 4776 帳號 / 原因、4740 工作站,並從原始表重建 ad_heat_*)
--   3. 啟動 netops-ingest
-- 事件分類要和 backend/src/infra/clickhouse/ad-charts.ts 的 FAIL_WHERE 一致(改一邊要同步);帳號 / 群組異動清單同 005。

DROP VIEW IF EXISTS netops.ad_heat_5m_mv;
DROP VIEW IF EXISTS netops.ad_heat_1h_mv;
DROP VIEW IF EXISTS netops.ad_heat_1d_mv;

CREATE MATERIALIZED VIEW IF NOT EXISTS netops.ad_heat_5m_mv2 TO netops.ad_heat_5m AS
SELECT toStartOfFiveMinutes(l.event_time) AS bucket, count() AS total_events, countIf(l.is_issue = 1) AS issue_events,
       countIf((l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != ''))) AS fail_logons, countIf(l.event_id = 4740) AS lockouts,
       countIf(l.privileged = 1 OR l.event_id IN (1102, 4794)) AS priv_changes,
       countIf(l.event_id IN (4720, 4722, 4725, 4726, 4724, 4738, 4781, 4767, 4741, 4743, 4727, 4731, 4754, 4728, 4729, 4732, 4733, 4756, 4757, 4704, 4794)) AS account_changes,
       topKIfState(3)(l.src_ip, (l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != '')) AND l.src_ip != toIPv6('::')) AS top_fail_src,
       topKIfState(3)(l.account, (l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != '')) AND l.account != '') AS top_fail_account
FROM netops.ad_events AS l GROUP BY bucket;

CREATE MATERIALIZED VIEW IF NOT EXISTS netops.ad_heat_1h_mv2 TO netops.ad_heat_1h AS
SELECT toStartOfHour(l.event_time) AS bucket, count() AS total_events, countIf(l.is_issue = 1) AS issue_events,
       countIf((l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != ''))) AS fail_logons, countIf(l.event_id = 4740) AS lockouts,
       countIf(l.privileged = 1 OR l.event_id IN (1102, 4794)) AS priv_changes,
       countIf(l.event_id IN (4720, 4722, 4725, 4726, 4724, 4738, 4781, 4767, 4741, 4743, 4727, 4731, 4754, 4728, 4729, 4732, 4733, 4756, 4757, 4704, 4794)) AS account_changes,
       topKIfState(3)(l.src_ip, (l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != '')) AND l.src_ip != toIPv6('::')) AS top_fail_src,
       topKIfState(3)(l.account, (l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != '')) AND l.account != '') AS top_fail_account
FROM netops.ad_events AS l GROUP BY bucket;

CREATE MATERIALIZED VIEW IF NOT EXISTS netops.ad_heat_1d_mv2 TO netops.ad_heat_1d AS
SELECT toStartOfDay(l.event_time) AS bucket, count() AS total_events, countIf(l.is_issue = 1) AS issue_events,
       countIf((l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != ''))) AS fail_logons, countIf(l.event_id = 4740) AS lockouts,
       countIf(l.privileged = 1 OR l.event_id IN (1102, 4794)) AS priv_changes,
       countIf(l.event_id IN (4720, 4722, 4725, 4726, 4724, 4738, 4781, 4767, 4741, 4743, 4727, 4731, 4754, 4728, 4729, 4732, 4733, 4756, 4757, 4704, 4794)) AS account_changes,
       topKIfState(3)(l.src_ip, (l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != '')) AND l.src_ip != toIPv6('::')) AS top_fail_src,
       topKIfState(3)(l.account, (l.event_id IN (4625, 4771) OR (l.event_id = 4776 AND l.account != '')) AND l.account != '') AS top_fail_account
FROM netops.ad_events AS l GROUP BY bucket;
