//! 屬性白名單與轉換(docs/AD-OBJECT-VPN-PLAN.md §4.3)。
//!
//! - LDAP 查詢只要求 [`REQUESTED_ATTRS`];LDAP 實作收到白名單以外的屬性直接丟棄([`is_requested`])
//! - 轉換時再依物件類別過濾([`allowed`]):例如 computer 的 `memberOf` 不送、user 的 `member` 不送
//! - **絕不讀** [`FORBIDDEN_ATTRS`] 與 `msFVE-*`(測試確保白名單不含它們)
//! - `userAccountControl` 只轉成旗標(不含鎖定;鎖定改送 `lockoutTime`);`gPLink` 只送有無;原始值不送

use super::payload::{AccountFlags, DirObject, GroupScope, ObjectKind};
use std::collections::BTreeMap;

/// 查詢時要求的屬性(§4.3 白名單的聯集)。**新增屬性前先改企劃 §4.3 並經需求方同意**
pub const REQUESTED_ATTRS: &[&str] = &[
    // 共通
    "objectGUID",
    "distinguishedName",
    "objectClass",
    "name",
    "description",
    "whenCreated",
    "whenChanged",
    "uSNChanged",
    // user / group / computer
    "sAMAccountName",
    // user
    "userPrincipalName",
    "displayName",
    "department",
    "title",
    "mail",
    "userAccountControl",
    "lastLogonTimestamp",
    "pwdLastSet",
    "lockoutTime",
    "accountExpires",
    "memberOf",
    // group
    "groupType",
    "member",
    "managedBy",
    // computer
    "dNSHostName",
    "operatingSystem",
    "operatingSystemVersion",
    // OU
    "ou",
    "gPLink",
];

/// 絕不讀取的屬性(防禦:白名單誤加時測試會擋下;LDAP 實作收到也丟棄)
pub const FORBIDDEN_ATTRS: &[&str] = &[
    "unicodePwd",
    "userPassword",
    "dBCSPwd",
    "ntPwdHistory",
    "lmPwdHistory",
    "supplementalCredentials",
    "ms-Mcs-AdmPwd",
    "ms-Mcs-AdmPwdExpirationTime",
    "msLAPS-Password",
    "msLAPS-EncryptedPassword",
    "msLAPS-EncryptedPasswordHistory",
    "msLAPS-EncryptedDSRMPassword",
    "msLAPS-EncryptedDSRMPasswordHistory",
    "msLAPS-PasswordExpirationTime",
    "userCertificate",
    "thumbnailPhoto",
    "jpegPhoto",
    "msDS-KeyCredentialLink",
];
/// BitLocker 復原資訊等(`msFVE-RecoveryPassword`、`msFVE-KeyPackage`…)
pub const FORBIDDEN_PREFIX: &str = "msfve-";

/// 字串欄位長度上限(字元);DN 另計
const MAX_TEXT: usize = 1024;
const MAX_DN: usize = 2048;

// userAccountControl 旗標(MS-ADTS 2.2.16)
pub const UAC_ACCOUNTDISABLE: u32 = 0x2;
pub const UAC_PASSWD_NOTREQD: u32 = 0x20;
pub const UAC_DONT_EXPIRE_PASSWORD: u32 = 0x1_0000;

/// LDAP 回傳的一筆物件:屬性名稱(小寫)→ 原始值(位元組)
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RawEntry {
    pub dn: String,
    pub attrs: BTreeMap<String, Vec<Vec<u8>>>,
}

impl RawEntry {
    /// 加入屬性(名稱轉小寫;同名合併)
    pub fn add(&mut self, name: &str, values: Vec<Vec<u8>>) {
        self.attrs
            .entry(name.to_ascii_lowercase())
            .or_default()
            .extend(values);
    }
}

fn base_name(attr: &str) -> &str {
    attr.split(';').next().unwrap_or(attr)
}

pub fn is_forbidden(attr: &str) -> bool {
    let b = base_name(attr).to_ascii_lowercase();
    b.starts_with(FORBIDDEN_PREFIX) || FORBIDDEN_ATTRS.iter().any(|f| f.eq_ignore_ascii_case(&b))
}

/// 屬性(可帶 `;range=` 等選項)是否在查詢白名單內
pub fn is_requested(attr: &str) -> bool {
    let b = base_name(attr);
    !is_forbidden(attr) && REQUESTED_ATTRS.iter().any(|a| a.eq_ignore_ascii_case(b))
}

/// 依物件類別的白名單(§4.3);`attr` 為小寫、不含選項
pub fn allowed(kind: ObjectKind, attr: &str) -> bool {
    const COMMON: &[&str] = &[
        "objectguid",
        "distinguishedname",
        "objectclass",
        "name",
        "description",
        "whencreated",
        "whenchanged",
        "usnchanged",
    ];
    const USER: &[&str] = &[
        "samaccountname",
        "userprincipalname",
        "displayname",
        "department",
        "title",
        "mail",
        "useraccountcontrol",
        "lastlogontimestamp",
        "pwdlastset",
        "lockouttime",
        "accountexpires",
        "memberof",
    ];
    const GROUP: &[&str] = &["samaccountname", "grouptype", "member", "managedby"];
    const COMPUTER: &[&str] = &[
        "samaccountname",
        "dnshostname",
        "operatingsystem",
        "operatingsystemversion",
        "lastlogontimestamp",
        "useraccountcontrol",
    ];
    const OU: &[&str] = &["ou", "gplink"];
    if is_forbidden(attr) {
        return false;
    }
    let specific = match kind {
        ObjectKind::User => USER,
        ObjectKind::Group => GROUP,
        ObjectKind::Computer => COMPUTER,
        ObjectKind::OrganizationalUnit => OU,
    };
    COMMON.contains(&attr) || specific.contains(&attr)
}

/// objectClass(多值,含繼承鏈)→ 類別;computer 也帶 user,所以先判斷 computer
pub fn kind_of(object_classes: &[String]) -> Option<ObjectKind> {
    let has = |c: &str| object_classes.iter().any(|v| v.eq_ignore_ascii_case(c));
    if has("computer") {
        Some(ObjectKind::Computer)
    } else if has("user") {
        Some(ObjectKind::User)
    } else if has("group") {
        Some(ObjectKind::Group)
    } else if has("organizationalUnit") {
        Some(ObjectKind::OrganizationalUnit)
    } else {
        None
    }
}

/// `member;range=0-1499` → ("member", 0, Some(1499));`member;range=1500-*` → ("member", 1500, None)
pub fn parse_range_attr(attr: &str) -> Option<(String, u32, Option<u32>)> {
    let lower = attr.to_ascii_lowercase();
    let (base, opt) = lower.split_once(";range=")?;
    let (start, end) = opt.split_once('-')?;
    let start = start.parse().ok()?;
    let end = if end == "*" {
        None
    } else {
        Some(end.parse().ok()?)
    };
    Some((base.to_string(), start, end))
}

/// objectGUID(16 位元組,前三段 little-endian)→ `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`
pub fn format_guid(b: &[u8]) -> Option<String> {
    let b: &[u8; 16] = b.try_into().ok()?;
    Some(format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[3],
        b[2],
        b[1],
        b[0],
        b[5],
        b[4],
        b[7],
        b[6],
        b[8],
        b[9],
        b[10],
        b[11],
        b[12],
        b[13],
        b[14],
        b[15]
    ))
}

/// FILETIME(1601-01-01 起的 100 奈秒)→ ISO 8601 UTC;0 與 0x7FFFFFFFFFFFFFFF(未設定 / 永不)回 None
pub fn filetime_iso(v: i64) -> Option<String> {
    const EPOCH_DIFF_MS: i64 = 11_644_473_600_000;
    if v <= 0 || v == i64::MAX {
        return None;
    }
    let ms = v / 10_000 - EPOCH_DIFF_MS;
    chrono::DateTime::from_timestamp_millis(ms).map(|t| t.format("%Y-%m-%dT%H:%M:%SZ").to_string())
}

/// LDAP GeneralizedTime(`20231015083000.0Z`)→ `2023-10-15T08:30:00Z`
pub fn generalized_iso(v: &str) -> Option<String> {
    let d = v.as_bytes();
    if d.len() < 15 || !d[..14].iter().all(u8::is_ascii_digit) || !v.ends_with('Z') {
        return None;
    }
    Some(format!(
        "{}-{}-{}T{}:{}:{}Z",
        &v[0..4],
        &v[4..6],
        &v[6..8],
        &v[8..10],
        &v[10..12],
        &v[12..14]
    ))
}

pub fn group_scope(group_type: i64) -> (GroupScope, bool) {
    let gt = group_type as u32;
    let scope = if gt & 0x1 != 0 {
        GroupScope::BuiltinLocal
    } else if gt & 0x2 != 0 {
        GroupScope::Global
    } else if gt & 0x4 != 0 {
        GroupScope::DomainLocal
    } else if gt & 0x8 != 0 {
        GroupScope::Universal
    } else {
        GroupScope::Unknown
    };
    (scope, gt & 0x8000_0000 != 0)
}

pub fn user_flags(uac: u32) -> AccountFlags {
    AccountFlags {
        disabled: uac & UAC_ACCOUNTDISABLE != 0,
        password_never_expires: Some(uac & UAC_DONT_EXPIRE_PASSWORD != 0),
        password_not_required: Some(uac & UAC_PASSWD_NOTREQD != 0),
    }
}

pub fn computer_flags(uac: u32) -> AccountFlags {
    AccountFlags {
        disabled: uac & UAC_ACCOUNTDISABLE != 0,
        password_never_expires: None,
        password_not_required: None,
    }
}

fn clip(s: String, n: usize) -> String {
    if s.chars().count() <= n {
        s
    } else {
        s.chars().take(n).collect()
    }
}

/// 白名單過濾後的屬性讀取器
struct View<'a> {
    kind: ObjectKind,
    attrs: &'a BTreeMap<String, Vec<Vec<u8>>>,
}

impl View<'_> {
    fn values(&self, attr: &str) -> Option<&Vec<Vec<u8>>> {
        if !allowed(self.kind, attr) {
            return None;
        }
        self.attrs.get(attr).filter(|v| !v.is_empty())
    }
    fn text(&self, attr: &str) -> Option<String> {
        let v = self.values(attr)?.first()?;
        let s = String::from_utf8_lossy(v).trim().to_string();
        (!s.is_empty()).then(|| clip(s, MAX_TEXT))
    }
    fn dn_list(&self, attr: &str) -> Option<Vec<String>> {
        self.values(attr).map(|vs| {
            vs.iter()
                .map(|v| clip(String::from_utf8_lossy(v).into_owned(), MAX_DN))
                .collect()
        })
    }
    fn int(&self, attr: &str) -> Option<i64> {
        self.text(attr)?.parse().ok()
    }
    fn filetime(&self, attr: &str) -> Option<String> {
        filetime_iso(self.int(attr)?)
    }
    fn gtime(&self, attr: &str) -> Option<String> {
        generalized_iso(&self.text(attr)?)
    }
}

/// user 的 lockoutTime:0 或沒有這個屬性(從未鎖定過的帳號)→ Some(None) 送 null;有值 → 時間;
/// 值無法解析 → None(整個欄位省略,不把壞值當成「已解除鎖定」)
fn lockout_time(v: &View) -> Option<Option<String>> {
    let Some(text) = v.text("lockouttime") else {
        return Some(None);
    };
    let n: i64 = text.parse().ok()?;
    Some(filetime_iso(n))
}

/// 一筆 LDAP 物件 → 送出的物件。不是四種類別之一時回 Ok(None)(略過);缺 objectGUID 或格式錯誤時回 Err
/// (`member;range=` 必須已由呼叫端取完並合併成 `member`)
pub fn to_object(e: &RawEntry) -> Result<Option<DirObject>, String> {
    let classes: Vec<String> = e
        .attrs
        .get("objectclass")
        .map(|vs| {
            vs.iter()
                .map(|v| String::from_utf8_lossy(v).into_owned())
                .collect()
        })
        .unwrap_or_default();
    let Some(kind) = kind_of(&classes) else {
        return Ok(None);
    };
    let v = View {
        kind,
        attrs: &e.attrs,
    };
    let guid = v
        .values("objectguid")
        .and_then(|g| g.first())
        .and_then(|g| format_guid(g))
        .ok_or_else(|| format!("{} 缺少或無法解析 objectGUID", clip(e.dn.clone(), 200)))?;
    let dn = v.text("distinguishedname").unwrap_or_else(|| e.dn.clone());
    let mut o = DirObject {
        object_guid: guid,
        object_class: kind,
        dn: clip(dn, MAX_DN),
        name: v.text("name"),
        description: v.text("description"),
        when_created: v.gtime("whencreated"),
        when_changed: v.gtime("whenchanged"),
        usn_changed: v.int("usnchanged").and_then(|n| u64::try_from(n).ok()),
        sam_account_name: v.text("samaccountname"),
        ..Default::default()
    };
    let uac = v.int("useraccountcontrol").map(|n| n as u32);
    match kind {
        ObjectKind::User => {
            o.user_principal_name = v.text("userprincipalname");
            o.display_name = v.text("displayname");
            o.department = v.text("department");
            o.title = v.text("title");
            o.mail = v.text("mail");
            o.flags = uac.map(user_flags);
            o.last_logon_timestamp = v.filetime("lastlogontimestamp");
            o.pwd_last_set = v.filetime("pwdlastset");
            o.lockout_time = lockout_time(&v);
            o.account_expires = v.filetime("accountexpires");
            // 沒有群組時送空陣列(同 member)
            o.member_of = Some(v.dn_list("memberof").unwrap_or_default());
        }
        ObjectKind::Group => {
            if let Some(gt) = v.int("grouptype") {
                let (scope, security) = group_scope(gt);
                o.group_scope = Some(scope);
                o.group_security = Some(security);
            }
            // 沒有成員的群組 LDAP 不回 member:送空陣列,receiver 才能區分「沒有成員」
            o.member = Some(v.dn_list("member").unwrap_or_default());
            o.managed_by = v.text("managedby");
        }
        ObjectKind::Computer => {
            o.dns_host_name = v.text("dnshostname");
            o.operating_system = v.text("operatingsystem");
            o.operating_system_version = v.text("operatingsystemversion");
            o.last_logon_timestamp = v.filetime("lastlogontimestamp");
            o.flags = uac.map(computer_flags);
        }
        ObjectKind::OrganizationalUnit => {
            o.ou = v.text("ou");
            o.has_gp_link = Some(v.text("gplink").is_some());
        }
    }
    Ok(Some(o))
}
