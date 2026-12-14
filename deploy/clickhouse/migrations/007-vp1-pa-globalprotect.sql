-- VP-1(2026-12-09;docs/VPN-REPORT-PLAN.md §4 選項 A、需求方 2026-12-09 決定 Q1、Q2):GlobalProtect 逐筆事件長期保存。
--   netops-ingest(netops_writer)從 Redis Stream netops:pa:log:globalprotect 批次寫入(source = 'http'),
--   並從 FTP /globalprotect 補漏(source = 'ftp',只補保留期內、VP-1 上線當天起的列;Q10)。
--   VP-2 起 netops-api 以 netops_reader 查詢(配對連線紀錄);查詢一律加 FINAL(見下「去重」)。
--   apply-schema.sh 代入 TTL:
--     {{TTL_GP}}  pa_globalprotect  測試區 3 DAY(只驗功能)、正式區 1 YEAR(Q2)
--   TTL 之後要改由 apply-schema.sh 的 modify 處理(只改中繼資料)。
-- 去重(需求方 2026-12-09:B.5 沒有 seqno,不請網管加欄位):
--   鍵 = (event_time, user, machine, event_id, stage, status, public_ip);user 是正規化後的帳號
--   (去網域前綴與 @ 之後的網域、去空白、轉大寫;VP-0 報告 docs/archive/test-reports/2026-12-09-vpn-vp0.md §2.5),原始字串存 user_raw。
--   用 ReplacingMergeTree,排序鍵就是去重鍵:即時轉送與 FTP 補漏是兩條獨立的寫入路徑(ingest 停機時 Stream 裡未寫的列,
--   可能晚於 FTP 補漏才寫入),寫入前比對擋不住這種先後;合併時同鍵只留一列,查詢加 FINAL 立即生效。
--   這張表沒有物化檢視(和 ad_events 不同:ad_events 維持 MergeTree 是為了 ad_heat_* 的計數),不會有彙總重複計數的問題。
--   FTP 補漏另外在寫入前查已有的鍵、只寫缺的列(ingest/gp-backfill.ts),補寫筆數才準、也少產生待合併的重複列。
--   ingest 重啟重讀(INSERT 後、XACK 前):同一批同一個 insert_deduplication_token(non_replicated_deduplication_window)。
--   同一秒內完全相同的事件視為同一筆(需求方決定);VP-0 在 2 天 13,740 筆中沒有發現同鍵的列。
--   沒有版本欄位:同鍵的 http 與 ftp 兩列合併後留哪一列不保證(source、received_at 等非鍵欄位可能是任一列的值)。
--   IPv6 來源 IP 的寫法若不是標準壓縮格式,FTP 補漏比對不到、會多寫一列,合併與 FINAL 仍會去重(只影響補寫筆數)。
-- 量:每天約 7,000–18,000 筆(撞密碼期間),1 年約 300–600 萬筆,壓縮後數百 MB 內。
-- 可重複執行:CREATE … IF NOT EXISTS。

CREATE TABLE IF NOT EXISTS netops.pa_globalprotect
(
    event_time    DateTime('Asia/Taipei')        CODEC(DoubleDelta, ZSTD(1)),  -- PA $receive_time(秒)
    received_at   DateTime64(3, 'Asia/Taipei')   CODEC(DoubleDelta, ZSTD(1)),  -- 寫進 Stream 的時間;FTP 補漏 = event_time
    user          String CODEC(ZSTD(1)),         -- 正規化帳號(去重鍵),例 S000001;沒有帳號為空字串
    user_raw      String CODEC(ZSTD(1)),         -- PA 原始帳號字串,例 corp\S000001、S000001@corp.example.com
    machine       String CODEC(ZSTD(1)),         -- $machinename
    event_id      LowCardinality(String),        -- gateway-register、gateway-logout、portal-auth…
    stage         LowCardinality(String),        -- login、logout、before-login…
    status        LowCardinality(String),        -- success、failure
    public_ip     IPv6,                          -- 來源 IP(IPv4 存 ::ffff:a.b.c.d;空白或不合法為 ::)
    private_ip    IPv6,                          -- 配到的內網 IP
    auth          LowCardinality(String),
    region        LowCardinality(String),
    client_ver    LowCardinality(String),
    os            LowCardinality(String),
    portal        LowCardinality(String),
    error         String CODEC(ZSTD(3)),
    description   String CODEC(ZSTD(3)),         -- $opaque;登出種類(client logout、user session expired、remove previous login)
    repeat_count  UInt32,
    source        LowCardinality(String),        -- 'http'(即時轉送)| 'ftp'(補漏)

    INDEX idx_user      user      TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_public_ip public_ip TYPE bloom_filter(0.01) GRANULARITY 1
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (event_time, user, machine, event_id, stage, status, public_ip)
TTL event_time + INTERVAL {{TTL_GP}} DELETE
SETTINGS index_granularity = 8192, non_replicated_deduplication_window = 1000;
