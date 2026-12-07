/*
  NetOps schema [netops] 資料表(docs/INCIDENT-REPORT-PLAN.md §3.6、§4.4、§4.5;ARCHITECTURE D51)
  2026-12-04 需求方已以 sa 在 giganexus_gw_test、giganexus_gw_poc_test、giganexus_gw 手動執行本檔(前提:01-netops-schema.sql)。
  DB-1 的 Drizzle schema 以本檔為準;初始 migration 是 baseline(表已存在時不可再建,見企劃 §6 DB-1)。
  SSMS 直接執行(不需 SQLCMD 模式);可重複執行。每個資料庫改第一行 USE 各跑一次。只用 SQL Server 2012 語法。
*/
USE [giganexus_gw_test];   -- ← 依序改 giganexus_gw_poc_test、giganexus_gw
GO
-- ===== 事件單(企劃 §3.6)=====
IF OBJECT_ID(N'netops.incident', N'U') IS NULL
CREATE TABLE netops.incident (
    id              BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT pk_incident PRIMARY KEY,
    code            VARCHAR(20)    NOT NULL CONSTRAINT uq_incident_code UNIQUE,   -- INC-2026-0001
    title           NVARCHAR(100)  NOT NULL,
    severity        VARCHAR(10)    NOT NULL,   -- critical / high / medium / low
    category        VARCHAR(30)    NOT NULL,
    status          VARCHAR(20)    NOT NULL,   -- open / investigating / resolved / false-positive
    sources         VARCHAR(100)   NOT NULL,   -- 逗號分隔,例 pa,ad
    occurred_from   DATETIME2(3)   NULL,
    occurred_to     DATETIME2(3)   NULL,
    assignee_emp    NVARCHAR(20)   NULL,
    assignee_name   NVARCHAR(50)   NULL,
    opened_at       DATETIME2(3)   NOT NULL,
    opened_by_emp   NVARCHAR(20)   NOT NULL,
    opened_by_name  NVARCHAR(50)   NOT NULL,
    resolved_at     DATETIME2(3)   NULL,
    resolution      NVARCHAR(2000) NULL,
    root_cause      VARCHAR(30)    NULL,
    updated_at      DATETIME2(3)   NOT NULL,
    updated_by_emp  NVARCHAR(20)   NOT NULL,
    row_ver         ROWVERSION
);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_incident_status_opened' AND object_id = OBJECT_ID(N'netops.incident'))
    CREATE INDEX ix_incident_status_opened ON netops.incident (status, opened_at);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_incident_opened' AND object_id = OBJECT_ID(N'netops.incident'))
    CREATE INDEX ix_incident_opened ON netops.incident (opened_at);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_incident_occurred' AND object_id = OBJECT_ID(N'netops.incident'))
    CREATE INDEX ix_incident_occurred ON netops.incident (occurred_from, occurred_to);

IF OBJECT_ID(N'netops.incident_key', N'U') IS NULL
CREATE TABLE netops.incident_key (
    incident_id BIGINT        NOT NULL CONSTRAINT fk_incident_key_incident REFERENCES netops.incident(id),
    key_type    VARCHAR(20)   NOT NULL,   -- ip / account / threat / host
    key_value   NVARCHAR(200) NOT NULL,
    CONSTRAINT pk_incident_key PRIMARY KEY (incident_id, key_type, key_value)
);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_incident_key_value' AND object_id = OBJECT_ID(N'netops.incident_key'))
    CREATE INDEX ix_incident_key_value ON netops.incident_key (key_type, key_value);

IF OBJECT_ID(N'netops.incident_evidence', N'U') IS NULL
CREATE TABLE netops.incident_evidence (
    id               BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT pk_incident_evidence PRIMARY KEY,
    incident_id      BIGINT         NOT NULL CONSTRAINT fk_incident_evidence_incident REFERENCES netops.incident(id),
    source           VARCHAR(20)    NOT NULL,   -- pa / ad / ...
    kind             VARCHAR(20)    NOT NULL,   -- log / threat / ip / account / slice / stat
    event_from       DATETIME2(3)   NULL,
    event_to         DATETIME2(3)   NULL,
    summary          NVARCHAR(500)  NOT NULL,
    data             NVARCHAR(MAX)  NOT NULL,   -- JSON 快照,應用層解析
    link             NVARCHAR(1000) NULL,
    captured_at      DATETIME2(3)   NOT NULL,
    captured_by_emp  NVARCHAR(20)   NOT NULL,
    captured_by_name NVARCHAR(50)   NOT NULL
);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_incident_evidence_incident' AND object_id = OBJECT_ID(N'netops.incident_evidence'))
    CREATE INDEX ix_incident_evidence_incident ON netops.incident_evidence (incident_id);

IF OBJECT_ID(N'netops.incident_entry', N'U') IS NULL
CREATE TABLE netops.incident_entry (
    id          BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT pk_incident_entry PRIMARY KEY,
    incident_id BIGINT         NOT NULL CONSTRAINT fk_incident_entry_incident REFERENCES netops.incident(id),
    [at]        DATETIME2(3)   NOT NULL,
    by_emp      NVARCHAR(20)   NOT NULL,
    by_name     NVARCHAR(50)   NOT NULL,
    [type]      VARCHAR(20)    NOT NULL,   -- note / action / status / assign / evidence / reopen
    [text]      NVARCHAR(2000) NULL,
    meta        NVARCHAR(MAX)  NULL
);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_incident_entry_incident_at' AND object_id = OBJECT_ID(N'netops.incident_entry'))
    CREATE INDEX ix_incident_entry_incident_at ON netops.incident_entry (incident_id, [at]);

IF OBJECT_ID(N'netops.incident_seq', N'U') IS NULL
CREATE TABLE netops.incident_seq (
    [year]  SMALLINT NOT NULL CONSTRAINT pk_incident_seq PRIMARY KEY,
    last_no INT      NOT NULL
);

-- ===== 每日統計(企劃 §4.4)=====
IF OBJECT_ID(N'netops.daily_metric', N'U') IS NULL
CREATE TABLE netops.daily_metric (
    [day]   DATE        NOT NULL,
    source  VARCHAR(20) NOT NULL,
    metric  VARCHAR(50) NOT NULL,
    value   BIGINT      NOT NULL,
    CONSTRAINT pk_daily_metric PRIMARY KEY ([day], source, metric)
);

IF OBJECT_ID(N'netops.daily_top', N'U') IS NULL
CREATE TABLE netops.daily_top (
    [day]     DATE          NOT NULL,
    source    VARCHAR(20)   NOT NULL,
    dimension VARCHAR(30)   NOT NULL,   -- threat_name / src_country
    rank_no   SMALLINT      NOT NULL,
    name      NVARCHAR(200) NOT NULL,
    value     BIGINT        NOT NULL,
    extra     NVARCHAR(400) NULL,
    CONSTRAINT pk_daily_top PRIMARY KEY ([day], source, dimension, rank_no)
);

IF OBJECT_ID(N'netops.daily_rollup_status', N'U') IS NULL
CREATE TABLE netops.daily_rollup_status (
    [day]          DATE          NOT NULL,
    source         VARCHAR(20)   NOT NULL,
    rollup_version INT           NOT NULL,
    status         VARCHAR(10)   NOT NULL,   -- ok / failed / nodata
    error          NVARCHAR(500) NULL,
    computed_at    DATETIME2(3)  NOT NULL,
    CONSTRAINT pk_daily_rollup_status PRIMARY KEY ([day], source)
);

-- ===== 報告(企劃 §4.5)=====
IF OBJECT_ID(N'netops.report', N'U') IS NULL
CREATE TABLE netops.report (
    id                BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT pk_report PRIMARY KEY,
    [type]            VARCHAR(10)    NOT NULL,   -- weekly / monthly / quarterly
    period_key        VARCHAR(10)    NOT NULL,   -- 2026-W49 / 2026-12 / 2026-Q4
    status            VARCHAR(10)    NOT NULL,   -- draft / published
    summary           NVARCHAR(2000) NULL,
    content           NVARCHAR(MAX)  NOT NULL,
    missing_days      NVARCHAR(400)  NULL,
    generated_at      DATETIME2(3)   NOT NULL,
    published_at      DATETIME2(3)   NULL,
    published_by_emp  NVARCHAR(20)   NULL,
    published_by_name NVARCHAR(50)   NULL,
    row_ver           ROWVERSION,
    CONSTRAINT uq_report_type_period UNIQUE ([type], period_key)
);

IF OBJECT_ID(N'netops.report_history', N'U') IS NULL
CREATE TABLE netops.report_history (
    id           BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT pk_report_history PRIMARY KEY,
    report_id    BIGINT         NOT NULL CONSTRAINT fk_report_history_report REFERENCES netops.report(id),
    summary      NVARCHAR(2000) NULL,
    content      NVARCHAR(MAX)  NOT NULL,
    published_at DATETIME2(3)   NULL,
    archived_at  DATETIME2(3)   NOT NULL
);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_report_history_report' AND object_id = OBJECT_ID(N'netops.report_history'))
    CREATE INDEX ix_report_history_report ON netops.report_history (report_id);
GO

-- ===== 處理紀錄與證據只能新增,不能改或刪(稽核)=====
DENY UPDATE, DELETE ON OBJECT::netops.incident_entry    TO [netops_app_role];
DENY UPDATE, DELETE ON OBJECT::netops.incident_evidence TO [netops_app_role];
PRINT DB_NAME() + N':netops 資料表建立完成';
GO
