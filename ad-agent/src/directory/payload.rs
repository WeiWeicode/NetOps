//! `POST /ad/v1/directory` 的內容(AO-1 定義,AO-2 receiver 照此實作;範例 `tests/fixtures/directory-payload.json`)。
//!
//! - 一次同步(完整快照或增量)切成多段,每段 ≤ [`super::MAX_SEGMENT_OBJECTS`] 筆;送出時 gzip(`Content-Encoding: gzip`)
//! - 每段都帶同一個 `sync.runId`、`sync.segment`(1 起算)、`sync.segmentCount`、`sync.totalObjects`,receiver 收齊才算完成;
//!   完整快照另帶 `sync.snapshotId`(= `runId`),後端以它比對出被刪除的物件
//! - 欄位只出現在對應的類別;值不存在(未設定、0、永不過期)時整個欄位省略。
//!   例外:user 的 `lockoutTime` 為 0 或沒有這個屬性時仍送出,值為 null(見欄位說明)
//! - `deny_unknown_fields`:fixture 測試確保 Agent 不會多送白名單以外的欄位

use serde::{Deserialize, Deserializer, Serialize};

/// 欄位存在但為 null → Some(None);欄位不存在 → None(`#[serde(default)]`)
fn nullable<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

/// 內容格式版本;欄位有不相容變更才加 1
pub const SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncKind {
    /// 完整快照(每天 `full_hour`、第一次、`invocationId` 改變、`base_dn` 改變)
    Full,
    /// 增量:`uSNChanged >= usnFrom`
    Incremental,
}

impl SyncKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Incremental => "incremental",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ObjectKind {
    #[default]
    User,
    Group,
    Computer,
    OrganizationalUnit,
}

/// 群組範圍(`groupType` 的範圍位元)
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GroupScope {
    /// 0x1 內建本機(Builtin 容器)
    BuiltinLocal,
    /// 0x2 全域
    Global,
    /// 0x4 網域本機
    DomainLocal,
    /// 0x8 萬用
    Universal,
    /// 以上都不是(不應出現)
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DirectoryPayload {
    pub schema_version: u32,
    pub computer: String,
    pub domain: String,
    pub agent_version: String,
    pub sync: SyncInfo,
    pub objects: Vec<DirObject>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SyncInfo {
    pub kind: SyncKind,
    /// 一次同步的識別碼(各段相同)
    pub run_id: String,
    /// 只有完整快照才有(= runId)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_id: Option<String>,
    /// 這次同步開始讀 LDAP 的時間(ISO 8601 UTC)
    pub started_at: String,
    /// 網域根(rootDSE defaultNamingContext)
    pub naming_context: String,
    /// 這次查詢的起點(= namingContext 或 agent.toml directory.base_dn)
    pub base_dn: String,
    /// 讀取的 DC(rootDSE dnsHostName)
    pub dc_dns_host_name: String,
    /// DC 的 invocationId(USN 只在同一個 invocationId 內有意義)
    pub invocation_id: String,
    /// 增量的下限(含);完整快照省略
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usn_from: Option<u64>,
    /// 開始查詢前讀到的 highestCommittedUSN;下一次增量從它 + 1 開始
    pub highest_committed_usn: u64,
    /// 第幾段(1 起算)
    pub segment: u32,
    pub segment_count: u32,
    /// 這次同步的物件總數(各段相同)
    pub total_objects: u32,
}

/// `userAccountControl` 只轉成這幾個旗標(§4.3);computer 只有 `disabled`。
/// 不送「鎖定」:AD 不維護 UAC 的 LOCKOUT 位元,鎖定狀態改送 `lockoutTime`,由後端依網域鎖定時間判斷(需求方 2026-12-10)
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccountFlags {
    /// ACCOUNTDISABLE 0x2
    pub disabled: bool,
    /// DONT_EXPIRE_PASSWORD 0x10000
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password_never_expires: Option<bool>,
    /// PASSWD_NOTREQD 0x20
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password_not_required: Option<bool>,
}

/// 一個 AD 物件。時間一律 ISO 8601 UTC(`...Z`)
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DirObject {
    /// objectGUID(小寫,`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`),主鍵
    pub object_guid: String,
    pub object_class: ObjectKind,
    /// distinguishedName
    pub dn: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when_created: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when_changed: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usn_changed: Option<u64>,

    // user / group / computer
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sam_account_name: Option<String>,

    // user
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_principal_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub department: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mail: Option<String>,
    /// user:停用、密碼永不過期、不需密碼三個旗標;computer:只有 disabled
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flags: Option<AccountFlags>,
    /// user / computer;精度 9–14 天
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_logon_timestamp: Option<String>,
    /// 0(下次登入須變更密碼)時省略
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pwd_last_set: Option<String>,
    /// user 才有:最近一次被鎖定的時間;0(未鎖定)時為 **null**(欄位仍送出,增量時 receiver 才知道已解除鎖定)。
    /// 鎖定時間過了網域的鎖定期間後 AD 不會自動歸零,「目前是否鎖定」由後端依網域鎖定時間判斷
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "nullable"
    )]
    pub lockout_time: Option<Option<String>>,
    /// 0 或 0x7FFFFFFFFFFFFFFF(永不到期)時省略
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_expires: Option<String>,
    /// 所屬群組 DN(不含主要群組)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_of: Option<Vec<String>>,

    // group
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_scope: Option<GroupScope>,
    /// true = 安全性群組;false = 發布群組
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_security: Option<bool>,
    /// 成員 DN(大群組已以 `member;range=` 取完整)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed_by: Option<String>,

    // computer
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dns_host_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operating_system: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operating_system_version: Option<String>,

    // organizationalUnit
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ou: Option<String>,
    /// gPLink 只送「有無」
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_gp_link: Option<bool>,
}
