//! AD 目錄同步(AO-1;docs/AD-OBJECT-VPN-PLAN.md §4)。不依賴 Windows API:LDAP 經 [`DirectorySource`]、HTTP 經 [`Transport`],測試用假的。
//!
//! - 在**獨立執行緒**跑([`crate::service`]),和事件收集各自有 HTTP 連線;這裡出錯只記在 `directory.lastError`,不影響事件收集
//! - 每輪([`DirectorySync::step`],約每秒一次):
//!   1. 有未送完的一次同步(`state/directory-outbox.json`)→ 退避時間到才依序重送剩下的段落,不開始新的同步
//!   2. 否則判斷要不要同步:沒有水位、`invocationId` / 網域根 / base_dn 改變、今天 `full_hour` 之後還沒做完整快照 → 完整快照;
//!      增量間隔到了、或心跳回應要求立即同步(冷卻 5 分鐘)→ 增量
//!   3. 讀 rootDSE → 分頁查詢 → 白名單轉換 → 切段(每段 ≤ 500 筆)→ 先寫 outbox 再送
//!   4. 所有段落都收到 200 才更新 `state/directory.json` 的水位(highestCommittedUSN + 1)
//! - 水位與事件的 bookmarks.json 分開

pub mod attrs;
pub mod payload;

use crate::agent::{Backoff, HttpResult, Transport, VERSION};
use crate::bookmark::write_atomic;
use crate::status::iso_ms;
pub use attrs::RawEntry;
use payload::{DirObject, DirectoryPayload, SCHEMA_VERSION, SyncInfo, SyncKind};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

pub const STATE_FILE: &str = "directory.json";
pub const OUTBOX_FILE: &str = "directory-outbox.json";
const FORMAT_VERSION: u32 = 1;
pub const ENDPOINT: &str = "/ad/v1/directory";
/// 每段最多幾筆(§4.2 第 4 點)
pub const MAX_SEGMENT_OBJECTS: usize = 500;
/// 每段 JSON(壓縮前)上限;大群組的 member 很長時提早切段
pub const MAX_SEGMENT_BYTES: usize = 3 * 1024 * 1024;
/// 「立即同步」冷卻(§4.2 第 5 點)
pub const RESYNC_COOLDOWN_MS: i64 = 5 * 60_000;
/// LDAP 讀取失敗後多久再試
pub const RETRY_AFTER_FAILURE_MS: i64 = 5 * 60_000;
/// 未送完的同步超過這個時間就丟棄重做(receiver 的 Redis Stream 只留 2 天,舊段落補送已無意義)
pub const MAX_PENDING_AGE_MS: i64 = 24 * 3_600_000;
/// 一次同步的物件上限(防呆;gsmc 約 1,600 個)
pub const MAX_OBJECTS: usize = 200_000;
/// `member;range=` 最多續取幾次(每次 1,500 筆 → 上限約 150 萬筆)
const MAX_RANGE_ROUNDS: usize = 1_000;
/// 單一屬性續取後的值數上限(防記憶體暴增;release 為 panic = abort,OOM 會連事件收集一起停)
pub const MAX_RANGE_VALUES: usize = 500_000;
/// 同一段連續被確定性拒收(4xx,429 以外)幾次後改成每 [`REJECT_HOLD_MS`] 才重送一次(要人處理)
pub const REJECT_HOLD_AFTER: u32 = 5;
pub const REJECT_HOLD_MS: i64 = 30 * 60_000;

/// 只查這四種類別(computer 也是 user 的子類別,轉換時再分)
pub const CLASS_FILTER: &str = "(|(objectClass=user)(objectClass=group)(objectClass=computer)(objectClass=organizationalUnit))";

/// rootDSE(與 NTDS Settings 的 invocationId)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootDse {
    pub default_naming_context: String,
    pub highest_committed_usn: u64,
    pub dns_host_name: String,
    /// NTDS Settings 物件(rootDSE dsServiceName)的 invocationId,GUID 字串
    pub invocation_id: String,
}

/// `member;range=<start>-*` 續取的結果
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RangeChunk {
    pub values: Vec<Vec<u8>>,
    /// 這次取到的最後序號;None = 已取完(`*`)
    pub end: Option<u32>,
}

/// LDAP 存取(Windows:[`crate::ldap::LdapDirectory`];測試:假的)
pub trait DirectorySource {
    fn root_dse(&mut self) -> Result<RootDse, String>;
    /// 子樹分頁查詢,只要求 `attrs`;每筆呼叫一次 `each`(回 Err 時中止查詢)
    fn search(
        &mut self,
        base: &str,
        filter: &str,
        attrs: &[&str],
        page_size: u32,
        each: &mut dyn FnMut(RawEntry) -> Result<(), String>,
    ) -> Result<(), String>;
    /// 讀 `dn` 的 `attr;range=<start>-*`
    fn read_range(&mut self, dn: &str, attr: &str, start: u32) -> Result<RangeChunk, String>;
}

/// 本機日期與小時(完整快照排程用;測試可換成固定時區)
pub type LocalClock = fn(i64) -> (String, u32);

pub fn local_clock(now_ms: i64) -> (String, u32) {
    use chrono::Timelike;
    match chrono::DateTime::from_timestamp_millis(now_ms) {
        Some(t) => {
            let l = t.with_timezone(&chrono::Local);
            (l.format("%Y-%m-%d").to_string(), l.hour())
        }
        None => (String::new(), 0),
    }
}

#[derive(Debug, Clone)]
pub struct DirectorySettings {
    pub computer: String,
    pub domain: String,
    pub state_dir: PathBuf,
    pub incremental_ms: i64,
    pub full_hour: u32,
    pub base_dn: String,
    pub page_size: u32,
}

impl DirectorySettings {
    pub fn from_config(c: &crate::config::Config) -> Self {
        Self {
            computer: c.computer.clone(),
            domain: c.domain.clone(),
            state_dir: c.state_dir.clone(),
            incremental_ms: c.directory.incremental_minutes as i64 * 60_000,
            full_hour: c.directory.full_hour,
            base_dn: c.directory.base_dn.clone(),
            page_size: c.directory.page_size,
        }
    }
}

/// 心跳 `directory` 欄位的內容
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DirStatus {
    pub last_sync_at_ms: Option<i64>,
    pub last_sync_kind: Option<SyncKind>,
    pub last_full_sync_at_ms: Option<i64>,
    pub last_error: String,
    /// 最近一次完整快照的物件數
    pub object_count: u64,
    /// 尚未送出的段落數
    pub pending_segments: usize,
    /// 最近一次同步因無法解析而略過的物件數(下一次完整快照會再讀一次)
    pub skipped_objects: u64,
}

/// 目錄執行緒與事件主迴圈共用:心跳帶狀態、心跳回應的 `directoryResync` 交給目錄執行緒
#[derive(Debug, Default)]
pub struct DirectoryShared {
    resync: AtomicBool,
    status: Mutex<DirStatus>,
}

impl DirectoryShared {
    pub fn request_resync(&self) {
        self.resync.store(true, Ordering::SeqCst);
    }

    pub fn take_resync(&self) -> bool {
        self.resync.swap(false, Ordering::SeqCst)
    }

    pub fn update(&self, f: impl FnOnce(&mut DirStatus)) {
        let mut g = self.status.lock().unwrap_or_else(|e| e.into_inner());
        f(&mut g);
    }

    pub fn snapshot(&self) -> DirStatus {
        self.status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 心跳的 `directory` 物件(receiver 尚未支援時整份存進心跳 data,不影響其他欄位)
    pub fn heartbeat_json(&self) -> Value {
        let s = self.snapshot();
        json!({
            "enabled": true,
            "lastSyncAt": s.last_sync_at_ms.map(iso_ms).unwrap_or_default(),
            "lastSyncKind": s.last_sync_kind.map(SyncKind::as_str).unwrap_or_default(),
            "lastFullSyncAt": s.last_full_sync_at_ms.map(iso_ms).unwrap_or_default(),
            "lastError": s.last_error,
            "objectCount": s.object_count,
            "pendingSegments": s.pending_segments,
            "skippedObjects": s.skipped_objects,
        })
    }
}

/// `state/directory.json`:已確認送達的水位
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirState {
    pub format_version: u32,
    pub invocation_id: String,
    pub dns_host_name: String,
    pub naming_context: String,
    pub base_dn: String,
    /// 下一次增量查詢 `uSNChanged >= usnWatermark`
    pub usn_watermark: u64,
    /// 最近一次完整快照的本機日期(YYYY-MM-DD)
    pub last_full_date: String,
    pub last_full_at_ms: i64,
    pub last_sync_at_ms: i64,
    pub last_sync_kind: SyncKind,
    pub object_count: u64,
}

/// `state/directory-outbox.json`:讀完但還沒全部送達的一次同步
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRun {
    pub format_version: u32,
    pub created_at_ms: i64,
    /// 已送達的段數
    pub sent: usize,
    /// 剩下要送的段落(第一個是下一段)
    pub segments: Vec<DirectoryPayload>,
    /// 全部送達後寫進 directory.json 的內容
    pub commit: DirState,
}

fn load_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Result<Option<T>, String> {
    let text = match std::fs::read(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("無法讀取 {}:{e}", path.display())),
    };
    serde_json::from_slice(&text)
        .map(Some)
        .map_err(|e| format!("{} 格式錯誤:{e}", path.display()))
}

/// 壞掉的水位檔改名保留(`.corrupt`,只有水位、不含目錄資料),從頭開始
fn quarantine(path: &Path, why: &str) {
    let mut bad = path.as_os_str().to_owned();
    bad.push(".corrupt");
    let _ = std::fs::rename(path, PathBuf::from(bad));
    log::warn!("{why};已改名為 .corrupt 保留,目錄同步改做完整快照");
}

/// 刪除 outbox(含姓名、部門、群組成員等目錄資料,不保留壞檔;目錄同步關閉時也呼叫,不留殘檔)
pub fn remove_outbox(state_dir: &Path) -> Result<(), String> {
    let path = state_dir.join(OUTBOX_FILE);
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("無法刪除 {}:{e}", path.display())),
    }
}

/// base_dn 是否在網域根之下(不分大小寫);空白 = 網域根
pub fn resolve_base(base_dn: &str, naming_context: &str) -> Result<String, String> {
    if base_dn.is_empty() {
        return Ok(naming_context.to_string());
    }
    let b = base_dn.to_ascii_lowercase();
    let nc = naming_context.to_ascii_lowercase();
    if b == nc || b.ends_with(&format!(",{nc}")) {
        Ok(base_dn.to_string())
    } else {
        Err(format!(
            "directory.base_dn 不在網域根 {naming_context} 之下"
        ))
    }
}

pub fn search_filter(kind: SyncKind, usn_from: u64) -> String {
    match kind {
        SyncKind::Full => CLASS_FILTER.to_string(),
        SyncKind::Incremental => format!("(&(uSNChanged>={usn_from}){CLASS_FILTER})"),
    }
}

/// 依筆數與大小切段;完整快照至少一段(沒有物件也送,receiver 才知道這次快照完成)
pub fn split_segments(objects: Vec<DirObject>, kind: SyncKind) -> Vec<Vec<DirObject>> {
    let mut out: Vec<Vec<DirObject>> = Vec::new();
    let mut cur: Vec<DirObject> = Vec::new();
    let mut bytes = 0usize;
    for o in objects {
        let size = serde_json::to_vec(&o).map(|v| v.len() + 1).unwrap_or(0);
        if !cur.is_empty() && (cur.len() >= MAX_SEGMENT_OBJECTS || bytes + size > MAX_SEGMENT_BYTES)
        {
            out.push(std::mem::take(&mut cur));
            bytes = 0;
        }
        bytes += size;
        cur.push(o);
    }
    if !cur.is_empty() || (out.is_empty() && kind == SyncKind::Full) {
        out.push(cur);
    }
    out
}

/// 把 `attr;range=a-b` 續取完並合併成 `attr`(大群組 member,§4.3)
pub fn complete_ranges<S: DirectorySource + ?Sized>(
    source: &mut S,
    e: &mut RawEntry,
) -> Result<(), String> {
    let ranged: Vec<String> = e
        .attrs
        .keys()
        .filter(|k| k.contains(";range="))
        .cloned()
        .collect();
    for key in ranged {
        let values = e.attrs.remove(&key).unwrap_or_default();
        let Some((attr, _, mut end)) = attrs::parse_range_attr(&key) else {
            return Err(format!("無法解析範圍屬性 {key}"));
        };
        let mut all = values;
        let mut rounds = 0;
        while let Some(last) = end {
            rounds += 1;
            if rounds > MAX_RANGE_ROUNDS {
                return Err(format!("{attr} 範圍取值超過 {MAX_RANGE_ROUNDS} 次"));
            }
            let start = last
                .checked_add(1)
                .ok_or_else(|| format!("{attr} 範圍序號溢位"))?;
            let chunk = source.read_range(&e.dn, &attr, start)?;
            if chunk.end.is_some_and(|n| n < start) {
                return Err(format!("{attr} 範圍取值沒有前進"));
            }
            all.extend(chunk.values);
            if all.len() > MAX_RANGE_VALUES {
                return Err(format!("{attr} 超過 {MAX_RANGE_VALUES} 個值,中止"));
            }
            end = chunk.end;
        }
        e.attrs.entry(attr).or_default().extend(all);
    }
    Ok(())
}

/// ISO 8601 UTC(毫秒,`...Z`);payload 的時間一律 UTC
pub fn utc_iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|t| t.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
        .unwrap_or_default()
}

fn trunc(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

pub struct DirectorySync<L: DirectorySource, T: Transport> {
    cfg: DirectorySettings,
    source: L,
    transport: T,
    shared: std::sync::Arc<DirectoryShared>,
    clock: LocalClock,
    state: Option<DirState>,
    pending: Option<PendingRun>,
    backoff: Backoff,
    reject_streak: u32,
    next_incremental_ms: i64,
    /// LDAP 失敗後的下一次嘗試
    retry_at_ms: i64,
    /// 上一次開始同步的時間(冷卻用)
    last_run_ms: Option<i64>,
    resync_pending: bool,
    /// 連續確定性拒收後,這個時間之前不重送
    hold_until_ms: i64,
    seq: u32,
}

impl<L: DirectorySource, T: Transport> DirectorySync<L, T> {
    pub fn new(
        cfg: DirectorySettings,
        source: L,
        transport: T,
        shared: std::sync::Arc<DirectoryShared>,
        now_ms: i64,
    ) -> Self {
        let state_path = cfg.state_dir.join(STATE_FILE);
        let state = match load_json::<DirState>(&state_path) {
            Ok(s) => s.filter(|s| s.format_version == FORMAT_VERSION),
            Err(e) => {
                quarantine(&state_path, &e);
                None
            }
        };
        let outbox_path = cfg.state_dir.join(OUTBOX_FILE);
        let pending = match load_json::<PendingRun>(&outbox_path) {
            Ok(p) => p.filter(|p| p.format_version == FORMAT_VERSION),
            Err(e) => {
                log::warn!("{e};刪除後重讀目錄");
                if let Err(e) = remove_outbox(&cfg.state_dir) {
                    log::warn!("{e}");
                }
                None
            }
        };
        let s = Self {
            cfg,
            source,
            transport,
            shared,
            clock: local_clock,
            state,
            pending,
            backoff: Backoff::default(),
            reject_streak: 0,
            next_incremental_ms: now_ms,
            retry_at_ms: now_ms,
            last_run_ms: None,
            resync_pending: false,
            hold_until_ms: 0,
            seq: 0,
        };
        s.publish();
        s
    }

    pub fn with_clock(mut self, clock: LocalClock) -> Self {
        self.clock = clock;
        self
    }

    pub fn state(&self) -> Option<&DirState> {
        self.state.as_ref()
    }

    pub fn pending(&self) -> Option<&PendingRun> {
        self.pending.as_ref()
    }

    fn publish(&self) {
        let st = self.state.clone();
        let pending = self.pending.as_ref().map_or(0, |p| p.segments.len());
        self.shared.update(|d| {
            if let Some(s) = st {
                d.last_sync_at_ms = Some(s.last_sync_at_ms);
                d.last_sync_kind = Some(s.last_sync_kind);
                d.last_full_sync_at_ms = Some(s.last_full_at_ms);
                d.object_count = s.object_count;
            }
            d.pending_segments = pending;
        });
    }

    fn set_error(&self, e: &str) {
        let e = trunc(e, 300);
        self.shared.update(|d| d.last_error = e);
    }

    fn save_outbox(&self) -> Result<(), String> {
        let path = self.cfg.state_dir.join(OUTBOX_FILE);
        match &self.pending {
            Some(p) => {
                let text = serde_json::to_vec(p).map_err(|e| e.to_string())?;
                write_atomic(&path, &text)
            }
            None => remove_outbox(&self.cfg.state_dir),
        }
    }

    fn save_state(&self) -> Result<(), String> {
        let Some(s) = &self.state else {
            return Ok(());
        };
        let text = serde_json::to_vec_pretty(s).map_err(|e| e.to_string())?;
        write_atomic(&self.cfg.state_dir.join(STATE_FILE), &text)
    }

    /// 一輪
    pub fn step(&mut self, now_ms: i64) {
        if self.shared.take_resync() {
            log::info!("後端要求立即同步目錄");
            self.resync_pending = true;
        }
        if let Some(p) = &self.pending {
            let age = now_ms.saturating_sub(p.created_at_ms);
            if !(-60_000..=MAX_PENDING_AGE_MS).contains(&age) {
                log::warn!(
                    "目錄同步 {} 超過 24 小時仍未送完,丟棄重做",
                    p.commit.last_sync_kind.as_str()
                );
                self.pending = None;
                self.backoff.reset();
                if let Err(e) = self.save_outbox() {
                    self.set_error(&e);
                }
                self.publish();
            } else {
                if self.backoff.ready(now_ms) && now_ms >= self.hold_until_ms {
                    self.send_pending(now_ms);
                }
                return;
            }
        }
        let (today, hour) = (self.clock)(now_ms);
        let full_due = match &self.state {
            None => true,
            Some(s) => hour >= self.cfg.full_hour && s.last_full_date != today,
        };
        let incremental_due = now_ms >= self.next_incremental_ms;
        let resync_due = self.resync_pending
            && self
                .last_run_ms
                .is_none_or(|t| now_ms - t >= RESYNC_COOLDOWN_MS);
        if !(full_due || incremental_due || resync_due) || now_ms < self.retry_at_ms {
            return;
        }
        self.last_run_ms = Some(now_ms);
        self.next_incremental_ms = now_ms + self.cfg.incremental_ms;
        self.resync_pending = false;
        match self.collect(now_ms, &today, full_due) {
            Ok(()) => {
                self.retry_at_ms = now_ms;
                if self.pending.is_some() {
                    self.send_pending(now_ms);
                }
            }
            Err(e) => {
                // 讀 LDAP 失敗:5 分鐘後再試(增量與完整快照都是);「立即同步」要求保留到下次
                self.retry_at_ms = now_ms + RETRY_AFTER_FAILURE_MS;
                self.next_incremental_ms = self.retry_at_ms;
                self.resync_pending |= resync_due;
                log::warn!("目錄同步失敗:{e}");
                self.set_error(&e);
            }
        }
    }

    fn next_run_id(&mut self, kind: SyncKind, now_ms: i64) -> String {
        self.seq = self.seq.wrapping_add(1);
        let t = chrono::DateTime::from_timestamp_millis(now_ms)
            .map(|t| t.format("%Y%m%dT%H%M%SZ").to_string())
            .unwrap_or_default();
        let k = match kind {
            SyncKind::Full => 'F',
            SyncKind::Incremental => 'I',
        };
        format!(
            "{}-{t}-{k}{:x}{:x}",
            self.cfg.computer,
            std::process::id(),
            self.seq
        )
    }

    /// 讀 LDAP 並建立 outbox(增量沒有異動時直接更新水位)
    fn collect(&mut self, now_ms: i64, today: &str, full_due: bool) -> Result<(), String> {
        let root = self.source.root_dse()?;
        if root.default_naming_context.is_empty() || root.invocation_id.is_empty() {
            return Err("rootDSE 缺少 defaultNamingContext 或 invocationId".into());
        }
        let base = resolve_base(&self.cfg.base_dn, &root.default_naming_context)?;
        let kind = match &self.state {
            Some(s)
                if !full_due
                    && s.invocation_id == root.invocation_id
                    && s.naming_context
                        .eq_ignore_ascii_case(&root.default_naming_context)
                    && s.base_dn.eq_ignore_ascii_case(&base)
                    && s.usn_watermark <= root.highest_committed_usn.saturating_add(1) =>
            {
                SyncKind::Incremental
            }
            Some(s) if s.invocation_id != root.invocation_id => {
                log::warn!(
                    "DC invocationId 改變({} → {}),USN 水位失效,改做完整快照",
                    s.invocation_id,
                    root.invocation_id
                );
                SyncKind::Full
            }
            _ => SyncKind::Full,
        };
        let usn_from = self.state.as_ref().map_or(0, |s| s.usn_watermark);
        let filter = search_filter(kind, usn_from);
        let started_at = utc_iso(now_ms);
        let mut raws: Vec<RawEntry> = Vec::new();
        self.source.search(
            &base,
            &filter,
            attrs::REQUESTED_ATTRS,
            self.cfg.page_size,
            &mut |e| {
                if raws.len() >= MAX_OBJECTS {
                    return Err(format!("物件超過 {MAX_OBJECTS} 筆,中止"));
                }
                raws.push(e);
                Ok(())
            },
        )?;
        let mut objects = Vec::with_capacity(raws.len());
        let mut skipped = 0usize;
        for mut e in raws {
            complete_ranges(&mut self.source, &mut e)?;
            match attrs::to_object(&e) {
                Ok(Some(o)) => objects.push(o),
                Ok(None) => {}
                Err(err) => {
                    skipped += 1;
                    if skipped <= 3 {
                        log::warn!("略過一筆目錄物件:{err}");
                    }
                }
            }
        }
        if skipped > 0 {
            log::warn!("這次目錄同步共略過 {skipped} 筆無法解析的物件(心跳 skippedObjects)");
        }
        self.shared.update(|d| d.skipped_objects = skipped as u64);
        let total = objects.len();
        let commit = DirState {
            format_version: FORMAT_VERSION,
            invocation_id: root.invocation_id.clone(),
            dns_host_name: root.dns_host_name.clone(),
            naming_context: root.default_naming_context.clone(),
            base_dn: base.clone(),
            usn_watermark: root.highest_committed_usn.saturating_add(1),
            last_full_date: match (kind, &self.state) {
                (SyncKind::Full, _) => today.to_string(),
                (_, Some(s)) => s.last_full_date.clone(),
                _ => String::new(),
            },
            last_full_at_ms: match (kind, &self.state) {
                (SyncKind::Full, _) => now_ms,
                (_, Some(s)) => s.last_full_at_ms,
                _ => 0,
            },
            last_sync_at_ms: now_ms,
            last_sync_kind: kind,
            object_count: match (kind, &self.state) {
                (SyncKind::Full, _) => total as u64,
                (_, Some(s)) => s.object_count,
                _ => 0,
            },
        };
        let groups = split_segments(objects, kind);
        log::info!(
            "目錄{}:{total} 筆,{} 段(usn {} → {})",
            if kind == SyncKind::Full {
                "完整快照"
            } else {
                "增量"
            },
            groups.len(),
            if kind == SyncKind::Full { 0 } else { usn_from },
            root.highest_committed_usn
        );
        if groups.is_empty() {
            // 增量沒有異動:直接前進水位
            self.state = Some(commit);
            self.save_state()?;
            self.shared.update(|d| d.last_error.clear());
            self.publish();
            return Ok(());
        }
        let run_id = self.next_run_id(kind, now_ms);
        let count = groups.len() as u32;
        let segments = groups
            .into_iter()
            .enumerate()
            .map(|(i, objs)| DirectoryPayload {
                schema_version: SCHEMA_VERSION,
                computer: self.cfg.computer.clone(),
                domain: self.cfg.domain.clone(),
                agent_version: VERSION.to_string(),
                sync: SyncInfo {
                    kind,
                    run_id: run_id.clone(),
                    snapshot_id: (kind == SyncKind::Full).then(|| run_id.clone()),
                    started_at: started_at.clone(),
                    naming_context: root.default_naming_context.clone(),
                    base_dn: base.clone(),
                    dc_dns_host_name: root.dns_host_name.clone(),
                    invocation_id: root.invocation_id.clone(),
                    usn_from: (kind == SyncKind::Incremental).then_some(usn_from),
                    highest_committed_usn: root.highest_committed_usn,
                    segment: i as u32 + 1,
                    segment_count: count,
                    total_objects: total as u32,
                },
                objects: objs,
            })
            .collect();
        self.pending = Some(PendingRun {
            format_version: FORMAT_VERSION,
            created_at_ms: now_ms,
            sent: 0,
            segments,
            commit,
        });
        self.backoff.reset();
        self.reject_streak = 0;
        // 寫不進 outbox 仍照送(只是重啟後要重讀);錯誤記在 lastError
        if let Err(e) = self.save_outbox() {
            log::warn!("{e}");
            self.set_error(&e);
        }
        self.publish();
        Ok(())
    }

    fn describe(code: u16, body: &Option<Value>) -> String {
        let server_code = body
            .as_ref()
            .and_then(|b| b.get("code"))
            .and_then(Value::as_str)
            .map(|c| format!(" {}", trunc(c, 64)))
            .unwrap_or_default();
        format!("目錄同步:後端回應 HTTP {code}{server_code}")
    }

    /// 依序送剩下的段落;失敗就停,等退避
    fn send_pending(&mut self, now_ms: i64) {
        loop {
            let Some(p) = self.pending.as_mut() else {
                return;
            };
            let Some(seg) = p.segments.first() else {
                self.finish();
                return;
            };
            let body = match serde_json::to_value(seg) {
                Ok(b) => b,
                Err(e) => {
                    self.set_error(&format!("目錄段落無法序列化:{e}"));
                    return;
                }
            };
            let (segment, count) = (seg.sync.segment, seg.sync.segment_count);
            match self.transport.post_gzip(ENDPOINT, &body) {
                HttpResult::Status { code: 200, .. } => {
                    p.segments.remove(0);
                    p.sent += 1;
                    self.backoff.reset();
                    self.reject_streak = 0;
                    self.hold_until_ms = 0;
                    if self.pending.as_ref().is_some_and(|p| p.segments.is_empty()) {
                        self.finish();
                        return;
                    }
                    if let Err(e) = self.save_outbox() {
                        log::warn!("{e}");
                    }
                    self.publish();
                }
                HttpResult::Status {
                    code,
                    body,
                    retry_after_sec,
                } => {
                    let mut msg = Self::describe(code, &body);
                    if (400..500).contains(&code) && code != 429 {
                        self.reject_streak = self.reject_streak.saturating_add(1);
                        msg = format!(
                            "{msg}(第 {segment}/{count} 段連續拒收 {} 次)",
                            self.reject_streak
                        );
                        if self.reject_streak >= REJECT_HOLD_AFTER {
                            // 確定性拒收重送也不會成功:降低頻率,等人處理(receiver 未支援、內容超過上限等)
                            self.hold_until_ms = now_ms.saturating_add(REJECT_HOLD_MS);
                            msg = format!("{msg},需人工處理,每 30 分鐘重試一次");
                        }
                    }
                    let delay = self
                        .backoff
                        .fail(now_ms, if code == 429 { retry_after_sec } else { None });
                    log::warn!("{msg},{} 秒後重送", delay / 1000);
                    self.set_error(&msg);
                    return;
                }
                HttpResult::Failed(e) => {
                    let delay = self.backoff.fail(now_ms, None);
                    log::warn!("目錄同步送出失敗:{e},{} 秒後重送", delay / 1000);
                    self.set_error(&format!("目錄同步連線失敗:{e}"));
                    return;
                }
            }
        }
    }

    /// 全部段落送達:更新水位、刪除 outbox
    fn finish(&mut self) {
        let Some(p) = self.pending.take() else {
            return;
        };
        log::info!(
            "目錄{}送達({} 段)",
            p.commit.last_sync_kind.as_str(),
            p.sent
        );
        self.state = Some(p.commit);
        let mut err = None;
        if let Err(e) = self.save_state() {
            err = Some(e);
        }
        if let Err(e) = self.save_outbox() {
            err = Some(e);
        }
        match err {
            Some(e) => {
                log::error!("{e}");
                self.set_error(&e);
            }
            None => self.shared.update(|d| d.last_error.clear()),
        }
        self.publish();
    }
}

#[cfg(test)]
mod tests;
