-- NS-7(2026-12-15;docs/NAS-SYSLOG-PLAN.md §4.2–§4.3、docs/NAS-SYSLOG-PARSING.md §5、ARCHITECTURE D53):
--   群暉 NAS Syslog 資料表、5 分鐘檔案彙總表、熱力圖彙總 5m / 1h / 1d 與 11 個物化檢視。
--   netops-ingest(netops_writer)從 Redis Stream netops:nas:log:{events,files} 批次寫入;netops-api(NS-8 起)以 netops_reader 查詢。
--   帳號權限:deploy/host2-set-clickhouse-secrets.sh 已授權 netops_writer(SELECT/INSERT/ALTER DELETE ON netops.*)、
--     netops_reader(SELECT ON netops.*)、netops_cold(SELECT ON netops.* + READ ON FILE),本資料庫新建表自動套用。
--   apply-schema.sh 代入 TTL:
--     {{TTL_NAS_EVENTS}}    nas_events    測試區 3 DAY、正式區 90 DAY(NQ1)
--     {{TTL_NAS_FILE_OPS}}  nas_file_ops  測試區 2 DAY(需求方 2026-12-15 改 2 天,!333)、正式區 30 DAY(NQ1)
--     {{TTL_NAS_FILE_5M}}   nas_file_5m   測試區 3 DAY、正式區 1 YEAR(NQ1)
--     {{TTL_HEAT_5M}}       nas_heat_5m   測試區 3 DAY、正式區 1 YEAR(NQ1)
--     {{TTL_HEAT_1H}}       nas_heat_1h   測試區 3 DAY、正式區 5 YEAR(NQ1)
--     {{TTL_HEAT_1D}}       nas_heat_1d   測試區 3 DAY、正式區 5 YEAR(NQ1)
--   NQ4 選項 A(非敏感資料夾 Read 只進彙總、不存原始明細):
--     - Delete / Rename / Move / Write / Create / Other 與「敏感共用資料夾的 Read」寫入 netops.nas_file_ops。
--     - 「非敏感共用資料夾的 Read」不寫入 nas_file_ops,改寫入短 TTL 暫存表 netops.nas_file_read_stage(保留 1 小時,每小時分區自動丟棄),
--       透過 nas_file_5m_read_mv 與 nas_heat_*_read_mv 即時併入彙總表;兩表皆為 MergeTree + non_replicated_deduplication_window = 1000,
--       確保 insert_deduplication_token 與 deduplicate_blocks_in_dependent_materialized_views=1 精確去重、不重複計數。
--   與規劃書 §4.2 草稿的差異(依 NAS-SYSLOG-PARSING.md §5 實測樣本補充):
--     - nas_events 新增 event_id(Connection 的 0x0015 / 0x0014 / 0x0004 等)、seq_id([meta sequenceId]);action 新增 share_access、user_modify。
--     - nas_file_ops 新增 received_at、account_type、is_dir(Folder=1/File=0)、file_size_bytes(NA=-1)、seq_id。
--     - nas_file_5m 新增 uniq_dirs(不同資料夾數,NF-3 需要)與 top_ext_to(rename 後 Top 副檔名,NF-1 需要)。
--   可重複執行:CREATE … IF NOT EXISTS。
--   手動回滾(若需撤銷本 migration,先停 netops-ingest 再依序執行):
--     DROP VIEW IF EXISTS netops.nas_heat_1d_read_mv;
--     DROP VIEW IF EXISTS netops.nas_heat_1h_read_mv;
--     DROP VIEW IF EXISTS netops.nas_heat_5m_read_mv;
--     DROP VIEW IF EXISTS netops.nas_heat_1d_files_mv;
--     DROP VIEW IF EXISTS netops.nas_heat_1h_files_mv;
--     DROP VIEW IF EXISTS netops.nas_heat_5m_files_mv;
--     DROP VIEW IF EXISTS netops.nas_heat_1d_events_mv;
--     DROP VIEW IF EXISTS netops.nas_heat_1h_events_mv;
--     DROP VIEW IF EXISTS netops.nas_heat_5m_events_mv;
--     DROP VIEW IF EXISTS netops.nas_file_5m_read_mv;
--     DROP VIEW IF EXISTS netops.nas_file_5m_ops_mv;
--     DROP TABLE IF EXISTS netops.nas_heat_1d;
--     DROP TABLE IF EXISTS netops.nas_heat_1h;
--     DROP TABLE IF EXISTS netops.nas_heat_5m;
--     DROP TABLE IF EXISTS netops.nas_file_5m;
--     DROP TABLE IF EXISTS netops.nas_file_read_stage;
--     DROP TABLE IF EXISTS netops.nas_file_ops;
--     DROP TABLE IF EXISTS netops.nas_events;

-- 1. 驗證、組態、備份、系統事件(量小)
CREATE TABLE IF NOT EXISTS netops.nas_events
(
    event_time    DateTime('Asia/Taipei')        CODEC(DoubleDelta, ZSTD(1)),
    received_at   DateTime64(3, 'Asia/Taipei')   CODEC(DoubleDelta, ZSTD(1)),
    host          LowCardinality(String),        -- NAS 主機名稱(接收端白名單正規化名稱)
    app           LowCardinality(String),        -- Syslog APP-NAME(Connection / System / 其他)
    severity      UInt8,                         -- Syslog severity 0–7
    category      LowCardinality(String),        -- 'auth' | 'config' | 'backup' | 'system' | 'other'
    action        LowCardinality(String),        -- 'login_fail' | 'login_ok' | 'share_access' | 'user_modify' | 'autoblock' | ... | 'other'
    protocol      LowCardinality(String),        -- 'dsm' | 'ssh' | 'smb' | 'afp' | 'ftp' | 'webdav' | ''
    event_id      LowCardinality(String) DEFAULT '', -- [synolog@6574 event_id](例 0x0015 / 0x0014 / 0x0004;PARSING §5)
    seq_id        UInt64 DEFAULT 0,              -- [meta sequenceId](R4 觀測去重可行性;PARSING §5)
    account       String CODEC(ZSTD(1)),         -- 正規化帳號(AD: DOMAIN\user;本機: 小寫)
    account_type  LowCardinality(String),        -- 'ad' | 'local' | ''
    is_admin      UInt8 DEFAULT 0,               -- 1 = 屬 nas/config.json 管理員清單
    src_ip        IPv6,                          -- IPv4 轉 ::ffff:a.b.c.d;無 IP 時 '::'
    target        String CODEC(ZSTD(1)),         -- 被異動對象或共用資料夾名稱
    result        LowCardinality(String),        -- 'success' | 'failure' | ''
    message       String CODEC(ZSTD(3)),         -- 剝除 BOM 後的 MSG(上限 2,000 字,不含 SD 原文與權杖)
    parse_ver     UInt16,                        -- 解析器版本

    INDEX idx_account account TYPE tokenbf_v1(4096, 2, 0) GRANULARITY 2,
    INDEX idx_src_ip  src_ip  TYPE bloom_filter(0.01)     GRANULARITY 1
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (toStartOfHour(event_time), category, action, host)
TTL event_time + INTERVAL {{TTL_NAS_EVENTS}} DELETE
SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1,
         non_replicated_deduplication_window = 1000;

-- 2. 檔案操作明細(量大;NQ4 選項 A:Delete/Rename/Move/Write/Create/Other 全存,Read 只存敏感共用資料夾)
CREATE TABLE IF NOT EXISTS netops.nas_file_ops
(
    event_time       DateTime('Asia/Taipei')        CODEC(DoubleDelta, ZSTD(1)),
    received_at      DateTime64(3, 'Asia/Taipei')   CODEC(DoubleDelta, ZSTD(1)), -- 排查時間差與延遲(PARSING §5)
    host             LowCardinality(String),
    protocol         LowCardinality(String),        -- 'smb'(WinFileService)
    action           LowCardinality(String),        -- 'delete' | 'rename' | 'move' | 'write' | 'create' | 'read' | 'other'
    account          String CODEC(ZSTD(1)),
    account_type     LowCardinality(String) DEFAULT '', -- 'ad' | 'local' | ''(PARSING §5)
    src_ip           IPv6,
    share            LowCardinality(String),        -- 共用資料夾名稱
    path             String CODEC(ZSTD(3)),         -- 共用資料夾內相對路徑
    path_to          String CODEC(ZSTD(3)),         -- rename / move 目的路徑(跨共用資料夾保留完整 /<share>/...)
    ext              LowCardinality(String),        -- 副檔名(小寫,上限 16 字,Folder 為 '')
    ext_to           LowCardinality(String),        -- rename / move 後副檔名
    is_dir           UInt8 DEFAULT 0,               -- 1 = Folder, 0 = File(PARSING §5)
    file_size_bytes  Int64 DEFAULT -1,              -- 檔案大小位元組(-1 = NA 或未知;PARSING §5)
    seq_id           UInt64 DEFAULT 0,              -- [meta sequenceId](R4)
    sensitive        UInt8 DEFAULT 0,               -- 1 = 屬敏感共用資料夾清單(nas/config.json)
    parse_ver        UInt16,

    INDEX idx_account account TYPE tokenbf_v1(4096, 2, 0) GRANULARITY 2,
    INDEX idx_src_ip  src_ip  TYPE bloom_filter(0.01)     GRANULARITY 1
)
ENGINE = MergeTree
PARTITION BY toYYYYMMDD(event_time)
ORDER BY (toStartOfFiveMinutes(event_time), account, share, action)
TTL event_time + INTERVAL {{TTL_NAS_FILE_OPS}} DELETE
SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1,
         non_replicated_deduplication_window = 1000;

-- 3. 非敏感共用資料夾 Read 的短 TTL 暫存表(NQ4 選項 A):
--    不進入 nas_file_ops,只作為 MV 來源將筆數 / 不同檔案數 / 不同資料夾數 / Top 副檔名併入 nas_file_5m 與 nas_heat_*。
--    以小時分區(toStartOfHour) + TTL 1 HOUR + ttl_only_drop_parts = 1,過期整顆 part 直接刪除;具去重視窗,重啟重送不重複計數。
CREATE TABLE IF NOT EXISTS netops.nas_file_read_stage
(
    event_time  DateTime('Asia/Taipei') CODEC(DoubleDelta, ZSTD(1)),
    host        LowCardinality(String),
    account     String CODEC(ZSTD(1)),
    src_ip      IPv6,
    share       LowCardinality(String),
    path        String CODEC(ZSTD(3)),
    ext         LowCardinality(String),
    is_dir      UInt8 DEFAULT 0
)
ENGINE = MergeTree
PARTITION BY toStartOfHour(event_time)
ORDER BY (toStartOfFiveMinutes(event_time), account, share)
TTL event_time + INTERVAL 1 HOUR DELETE
SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1,
         non_replicated_deduplication_window = 1000;

-- 4. 5 分鐘檔案操作彙總表(涵蓋全部操作,含非敏感 Read;供 NF-1 ~ NF-7 與排行查詢)
--    AggregatingMergeTree 查詢一律用 sum() / uniqMerge() / topKIfMerge(5) + GROUP BY。
CREATE TABLE IF NOT EXISTS netops.nas_file_5m
(
    bucket       DateTime('Asia/Taipei'),
    host         LowCardinality(String),
    account      String,
    src_ip       IPv6,
    share        LowCardinality(String),
    action       LowCardinality(String),
    op_count     SimpleAggregateFunction(sum, UInt64),            -- 總筆數
    uniq_paths   AggregateFunction(uniq, String),                 -- 不同檔案路徑數
    uniq_dirs    AggregateFunction(uniq, String),                 -- 不同資料夾數(NF-3)
    ext_changed  SimpleAggregateFunction(sum, UInt64),            -- rename / move 改副檔名筆數(ext != ext_to)
    top_exts     AggregateFunction(topKIf(5), String, UInt8),     -- Top 來源副檔名
    top_ext_to   AggregateFunction(topKIf(5), String, UInt8)      -- Top 改名後副檔名(NF-1)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(bucket)
ORDER BY (bucket, host, account, src_ip, share, action)
TTL bucket + INTERVAL {{TTL_NAS_FILE_5M}} DELETE
SETTINGS non_replicated_deduplication_window = 1000;

CREATE MATERIALIZED VIEW IF NOT EXISTS netops.nas_file_5m_ops_mv TO netops.nas_file_5m AS
SELECT
    toStartOfFiveMinutes(l.event_time) AS bucket,
    l.host AS host,
    l.account AS account,
    l.src_ip AS src_ip,
    l.share AS share,
    l.action AS action,
    count() AS op_count,
    uniqState(l.path) AS uniq_paths,
    uniqState(arrayStringConcat(arrayPopBack(splitByChar('/', l.path)), '/')) AS uniq_dirs,
    countIf(l.action IN ('rename', 'move') AND l.ext != l.ext_to) AS ext_changed,
    topKIfState(5)(toString(l.ext), l.ext != '') AS top_exts,
    topKIfState(5)(toString(l.ext_to), l.ext_to != '') AS top_ext_to
FROM netops.nas_file_ops AS l
GROUP BY bucket, host, account, src_ip, share, action;

CREATE MATERIALIZED VIEW IF NOT EXISTS netops.nas_file_5m_read_mv TO netops.nas_file_5m AS
SELECT
    toStartOfFiveMinutes(l.event_time) AS bucket,
    l.host AS host,
    l.account AS account,
    l.src_ip AS src_ip,
    l.share AS share,
    toLowCardinality('read') AS action,
    count() AS op_count,
    uniqState(l.path) AS uniq_paths,
    uniqState(arrayStringConcat(arrayPopBack(splitByChar('/', l.path)), '/')) AS uniq_dirs,
    topKIfState(5)(toString(l.ext), l.ext != '') AS top_exts
FROM netops.nas_file_read_stage AS l
GROUP BY bucket, host, account, src_ip, share;

-- 5. 熱力圖彙總(結構對齊 pa_heat_* / ad_heat_*):不分維度,每個時間格一列。
--    AggregatingMergeTree 只在背景合併:查詢一定要 sum() / -Merge + GROUP BY bucket。
CREATE TABLE IF NOT EXISTS netops.nas_heat_5m
(
    bucket            DateTime('Asia/Taipei'),
    total_events      SimpleAggregateFunction(sum, UInt64),  -- nas_events 總筆數
    fail_logins       SimpleAggregateFunction(sum, UInt64),  -- action = 'login_fail'
    autoblocks        SimpleAggregateFunction(sum, UInt64),  -- action = 'autoblock'
    admin_logins      SimpleAggregateFunction(sum, UInt64),  -- action = 'login_ok' AND is_admin = 1
    config_changes    SimpleAggregateFunction(sum, UInt64),  -- category = 'config'
    backup_issues     SimpleAggregateFunction(sum, UInt64),  -- category = 'backup' 異常 / 失敗 / 快照刪除
    file_total        SimpleAggregateFunction(sum, UInt64),  -- 檔案操作總筆數(含非敏感 Read)
    file_delete       SimpleAggregateFunction(sum, UInt64),  -- action = 'delete'
    file_rename       SimpleAggregateFunction(sum, UInt64),  -- action IN ('rename', 'move')
    file_write        SimpleAggregateFunction(sum, UInt64),  -- action IN ('write', 'create')
    file_read         SimpleAggregateFunction(sum, UInt64),  -- action = 'read'(含非敏感 Read)
    top_fail_src      AggregateFunction(topKIf(3), IPv6, UInt8),
    top_fail_account  AggregateFunction(topKIf(3), String, UInt8)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(bucket)
ORDER BY bucket
TTL bucket + INTERVAL {{TTL_HEAT_5M}} DELETE
SETTINGS non_replicated_deduplication_window = 1000;

CREATE TABLE IF NOT EXISTS netops.nas_heat_1h AS netops.nas_heat_5m
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(bucket)
ORDER BY bucket
TTL bucket + INTERVAL {{TTL_HEAT_1H}} DELETE
SETTINGS non_replicated_deduplication_window = 1000;

CREATE TABLE IF NOT EXISTS netops.nas_heat_1d AS netops.nas_heat_5m
ENGINE = AggregatingMergeTree
PARTITION BY toYear(bucket)
ORDER BY bucket
TTL bucket + INTERVAL {{TTL_HEAT_1D}} DELETE
SETTINGS non_replicated_deduplication_window = 1000;

-- 熱力圖 MV(來源:nas_events)
CREATE MATERIALIZED VIEW IF NOT EXISTS netops.nas_heat_5m_events_mv TO netops.nas_heat_5m AS
SELECT
    toStartOfFiveMinutes(l.event_time) AS bucket,
    count() AS total_events,
    countIf(l.action = 'login_fail') AS fail_logins,
    countIf(l.action = 'autoblock') AS autoblocks,
    countIf(l.action = 'login_ok' AND l.is_admin = 1) AS admin_logins,
    countIf(l.category = 'config') AS config_changes,
    countIf(l.category = 'backup' AND (l.result = 'failure' OR l.action IN ('snapshot_delete', 'snapshot_disable', 'backup_fail'))) AS backup_issues,
    topKIfState(3)(l.src_ip, l.action = 'login_fail' AND l.src_ip != toIPv6('::')) AS top_fail_src,
    topKIfState(3)(l.account, l.action = 'login_fail' AND l.account != '') AS top_fail_account
FROM netops.nas_events AS l
GROUP BY bucket;

CREATE MATERIALIZED VIEW IF NOT EXISTS netops.nas_heat_1h_events_mv TO netops.nas_heat_1h AS
SELECT
    toStartOfHour(l.event_time) AS bucket,
    count() AS total_events,
    countIf(l.action = 'login_fail') AS fail_logins,
    countIf(l.action = 'autoblock') AS autoblocks,
    countIf(l.action = 'login_ok' AND l.is_admin = 1) AS admin_logins,
    countIf(l.category = 'config') AS config_changes,
    countIf(l.category = 'backup' AND (l.result = 'failure' OR l.action IN ('snapshot_delete', 'snapshot_disable', 'backup_fail'))) AS backup_issues,
    topKIfState(3)(l.src_ip, l.action = 'login_fail' AND l.src_ip != toIPv6('::')) AS top_fail_src,
    topKIfState(3)(l.account, l.action = 'login_fail' AND l.account != '') AS top_fail_account
FROM netops.nas_events AS l
GROUP BY bucket;

CREATE MATERIALIZED VIEW IF NOT EXISTS netops.nas_heat_1d_events_mv TO netops.nas_heat_1d AS
SELECT
    toStartOfDay(l.event_time) AS bucket,
    count() AS total_events,
    countIf(l.action = 'login_fail') AS fail_logins,
    countIf(l.action = 'autoblock') AS autoblocks,
    countIf(l.action = 'login_ok' AND l.is_admin = 1) AS admin_logins,
    countIf(l.category = 'config') AS config_changes,
    countIf(l.category = 'backup' AND (l.result = 'failure' OR l.action IN ('snapshot_delete', 'snapshot_disable', 'backup_fail'))) AS backup_issues,
    topKIfState(3)(l.src_ip, l.action = 'login_fail' AND l.src_ip != toIPv6('::')) AS top_fail_src,
    topKIfState(3)(l.account, l.action = 'login_fail' AND l.account != '') AS top_fail_account
FROM netops.nas_events AS l
GROUP BY bucket;

-- 熱力圖 MV(來源:nas_file_ops)
CREATE MATERIALIZED VIEW IF NOT EXISTS netops.nas_heat_5m_files_mv TO netops.nas_heat_5m AS
SELECT
    toStartOfFiveMinutes(l.event_time) AS bucket,
    count() AS file_total,
    countIf(l.action = 'delete') AS file_delete,
    countIf(l.action IN ('rename', 'move')) AS file_rename,
    countIf(l.action IN ('write', 'create')) AS file_write,
    countIf(l.action = 'read') AS file_read
FROM netops.nas_file_ops AS l
GROUP BY bucket;

CREATE MATERIALIZED VIEW IF NOT EXISTS netops.nas_heat_1h_files_mv TO netops.nas_heat_1h AS
SELECT
    toStartOfHour(l.event_time) AS bucket,
    count() AS file_total,
    countIf(l.action = 'delete') AS file_delete,
    countIf(l.action IN ('rename', 'move')) AS file_rename,
    countIf(l.action IN ('write', 'create')) AS file_write,
    countIf(l.action = 'read') AS file_read
FROM netops.nas_file_ops AS l
GROUP BY bucket;

CREATE MATERIALIZED VIEW IF NOT EXISTS netops.nas_heat_1d_files_mv TO netops.nas_heat_1d AS
SELECT
    toStartOfDay(l.event_time) AS bucket,
    count() AS file_total,
    countIf(l.action = 'delete') AS file_delete,
    countIf(l.action IN ('rename', 'move')) AS file_rename,
    countIf(l.action IN ('write', 'create')) AS file_write,
    countIf(l.action = 'read') AS file_read
FROM netops.nas_file_ops AS l
GROUP BY bucket;

-- 熱力圖 MV(來源:nas_file_read_stage,補上非敏感 Read 計數)
CREATE MATERIALIZED VIEW IF NOT EXISTS netops.nas_heat_5m_read_mv TO netops.nas_heat_5m AS
SELECT
    toStartOfFiveMinutes(l.event_time) AS bucket,
    count() AS file_total,
    count() AS file_read
FROM netops.nas_file_read_stage AS l
GROUP BY bucket;

CREATE MATERIALIZED VIEW IF NOT EXISTS netops.nas_heat_1h_read_mv TO netops.nas_heat_1h AS
SELECT
    toStartOfHour(l.event_time) AS bucket,
    count() AS file_total,
    count() AS file_read
FROM netops.nas_file_read_stage AS l
GROUP BY bucket;

CREATE MATERIALIZED VIEW IF NOT EXISTS netops.nas_heat_1d_read_mv TO netops.nas_heat_1d AS
SELECT
    toStartOfDay(l.event_time) AS bucket,
    count() AS file_total,
    count() AS file_read
FROM netops.nas_file_read_stage AS l
GROUP BY bucket;
