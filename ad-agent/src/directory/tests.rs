//! 目錄同步測試(假 LDAP、假後端;AO-1:白名單、旗標、水位 / invocationId、分段與 snapshotId、payload 對 fixture、冷卻)

use super::attrs::*;
use super::payload::*;
use super::*;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

const FIXTURE: &str = include_str!("../../tests/fixtures/directory-payload.json");
const NC: &str = "DC=gsmc,DC=com,DC=tw";
const INV: &str = "6f1d2c3b-4a59-4e68-8f7a-0b1c2d3e4f50";
const INV2: &str = "11111111-2222-3333-4444-555555555555";

/// 2026-12-10 03:00:00 UTC
fn t0() -> i64 {
    chrono::NaiveDate::from_ymd_opt(2026, 12, 10)
        .unwrap()
        .and_hms_opt(3, 0, 0)
        .unwrap()
        .and_utc()
        .timestamp_millis()
}
const MIN: i64 = 60_000;
const HOUR: i64 = 60 * MIN;

/// 測試用時區 = UTC
fn utc_clock(ms: i64) -> (String, u32) {
    use chrono::Timelike;
    let t = chrono::DateTime::from_timestamp_millis(ms).unwrap();
    (t.format("%Y-%m-%d").to_string(), t.hour())
}

fn guid(n: u8) -> Vec<u8> {
    (0..16)
        .map(|i| n.wrapping_mul(16).wrapping_add(i))
        .collect()
}

fn entry(dn: &str, classes: &[&str], g: u8, usn: u64, attrs: &[(&str, &[&str])]) -> RawEntry {
    let mut e = RawEntry {
        dn: dn.into(),
        ..Default::default()
    };
    e.add("objectGUID", vec![guid(g)]);
    e.add("distinguishedName", vec![dn.as_bytes().to_vec()]);
    e.add(
        "objectClass",
        classes.iter().map(|c| c.as_bytes().to_vec()).collect(),
    );
    e.add("uSNChanged", vec![usn.to_string().into_bytes()]);
    e.add("whenCreated", vec![b"20230105020304.0Z".to_vec()]);
    e.add("whenChanged", vec![b"20261209010203.0Z".to_vec()]);
    for (k, vs) in attrs {
        e.add(k, vs.iter().map(|v| v.as_bytes().to_vec()).collect());
    }
    e
}

/// fixture 用的四筆:使用者、大群組(member 範圍取值)、電腦、OU
fn sample_entries() -> Vec<RawEntry> {
    let mut big_group = entry(
        "CN=VPN-GSMC-Notes,OU=VPN Group,DC=gsmc,DC=com,DC=tw",
        &["top", "group"],
        2,
        120_002,
        &[
            ("name", &["VPN-GSMC-Notes"]),
            ("description", &["VPN for GSMC to Notes(10.10.10.161)"]),
            ("sAMAccountName", &["VPN-GSMC-Notes"]),
            ("groupType", &["-2147483646"]),
            ("managedBy", &["CN=Admin One,OU=IT,DC=gsmc,DC=com,DC=tw"]),
        ],
    );
    big_group.add(
        "member;range=0-0",
        vec![b"CN=S112009,OU=IT,DC=gsmc,DC=com,DC=tw".to_vec()],
    );
    vec![
        entry(
            "CN=S112009,OU=IT,DC=gsmc,DC=com,DC=tw",
            &["top", "person", "organizationalPerson", "user"],
            1,
            120_001,
            &[
                ("name", &["S112009"]),
                ("description", &["IT"]),
                ("sAMAccountName", &["S112009"]),
                ("userPrincipalName", &["S112009@gsmc.com.tw"]),
                ("displayName", &["王小明"]),
                ("department", &["資訊部"]),
                ("title", &["工程師"]),
                ("mail", &["s112009@example.com"]),
                ("userAccountControl", &["66048"]),
                ("lastLogonTimestamp", &["134098560000000000"]),
                ("pwdLastSet", &["134000000000000000"]),
                ("lockoutTime", &["134098632000000000"]),
                ("accountExpires", &["9223372036854775807"]),
                (
                    "memberOf",
                    &[
                        "CN=VPN-GSMC-Notes,OU=VPN Group,DC=gsmc,DC=com,DC=tw",
                        "CN=VPNuse,OU=VPN Group,DC=gsmc,DC=com,DC=tw",
                    ],
                ),
                // 白名單以外(LDAP 實作本來就不會收;這裡確認轉換也會丟掉)
                ("unicodePwd", &["secret-should-never-appear"]),
                ("homeDirectory", &["\\\\fs\\home\\s112009"]),
            ],
        ),
        big_group,
        entry(
            "CN=PC-IT-001,OU=Computers,DC=gsmc,DC=com,DC=tw",
            &["top", "person", "organizationalPerson", "user", "computer"],
            3,
            120_003,
            &[
                ("name", &["PC-IT-001"]),
                ("sAMAccountName", &["PC-IT-001$"]),
                ("dNSHostName", &["PC-IT-001.gsmc.com.tw"]),
                ("operatingSystem", &["Windows 11 Pro"]),
                ("operatingSystemVersion", &["10.0 (26100)"]),
                ("lastLogonTimestamp", &["134097696000000000"]),
                ("userAccountControl", &["4098"]),
                ("memberOf", &["CN=Some Group,DC=gsmc,DC=com,DC=tw"]),
                ("ms-Mcs-AdmPwd", &["laps-should-never-appear"]),
            ],
        ),
        entry(
            "OU=VPN Group,DC=gsmc,DC=com,DC=tw",
            &["top", "organizationalUnit"],
            4,
            120_004,
            &[
                ("name", &["VPN Group"]),
                ("ou", &["VPN Group"]),
                (
                    "gPLink",
                    &[
                        "[LDAP://cn={31B2F340-016D-11D2-945F-00C04FB984F9},cn=policies,cn=system,DC=gsmc,DC=com,DC=tw;0]",
                    ],
                ),
            ],
        ),
    ]
}

#[derive(Default)]
struct Ldap {
    root: Option<RootDse>,
    entries: Vec<RawEntry>,
    /// (dn, start) → 續取結果
    ranges: HashMap<(String, u32), RangeChunk>,
    fail: Option<String>,
    /// (base, filter, attrs, page_size)
    searches: Vec<(String, String, Vec<String>, u32)>,
    range_calls: Vec<(String, String, u32)>,
}

#[derive(Clone, Default)]
struct FakeLdap(Arc<Mutex<Ldap>>);

impl FakeLdap {
    fn new(usn: u64, entries: Vec<RawEntry>) -> Self {
        let f = Self::default();
        {
            let mut g = f.0.lock().unwrap();
            g.root = Some(RootDse {
                default_naming_context: NC.into(),
                highest_committed_usn: usn,
                dns_host_name: "GSMC-DC1.gsmc.com.tw".into(),
                invocation_id: INV.into(),
            });
            g.entries = entries;
            g.ranges.insert(
                (
                    "CN=VPN-GSMC-Notes,OU=VPN Group,DC=gsmc,DC=com,DC=tw".into(),
                    1,
                ),
                RangeChunk {
                    values: vec![b"CN=Ameri1,OU=Ameri,DC=gsmc,DC=com,DC=tw".to_vec()],
                    end: Some(1),
                },
            );
            g.ranges.insert(
                (
                    "CN=VPN-GSMC-Notes,OU=VPN Group,DC=gsmc,DC=com,DC=tw".into(),
                    2,
                ),
                RangeChunk {
                    values: vec![b"CN=C113005,OU=Vendor,DC=gsmc,DC=com,DC=tw".to_vec()],
                    end: None,
                },
            );
        }
        f
    }
    fn set_usn(&self, usn: u64) {
        self.0
            .lock()
            .unwrap()
            .root
            .as_mut()
            .unwrap()
            .highest_committed_usn = usn;
    }
    fn set_invocation(&self, inv: &str) {
        self.0.lock().unwrap().root.as_mut().unwrap().invocation_id = inv.into();
    }
    fn last_filter(&self) -> String {
        self.0.lock().unwrap().searches.last().unwrap().1.clone()
    }
    fn search_count(&self) -> usize {
        self.0.lock().unwrap().searches.len()
    }
}

fn usn_of(e: &RawEntry) -> u64 {
    String::from_utf8_lossy(&e.attrs["usnchanged"][0])
        .parse()
        .unwrap()
}

impl DirectorySource for FakeLdap {
    fn root_dse(&mut self) -> Result<RootDse, String> {
        let g = self.0.lock().unwrap();
        if let Some(e) = &g.fail {
            return Err(e.clone());
        }
        Ok(g.root.clone().unwrap())
    }
    fn search(
        &mut self,
        base: &str,
        filter: &str,
        attrs: &[&str],
        page_size: u32,
        each: &mut dyn FnMut(RawEntry) -> Result<(), String>,
    ) -> Result<(), String> {
        let entries = {
            let mut g = self.0.lock().unwrap();
            g.searches.push((
                base.into(),
                filter.into(),
                attrs.iter().map(|s| s.to_string()).collect(),
                page_size,
            ));
            g.entries.clone()
        };
        let min = filter
            .split_once("(uSNChanged>=")
            .map(|(_, r)| r.split(')').next().unwrap().parse::<u64>().unwrap());
        for e in entries {
            if min.is_none_or(|m| usn_of(&e) >= m) {
                each(e)?;
            }
        }
        Ok(())
    }
    fn read_range(&mut self, dn: &str, attr: &str, start: u32) -> Result<RangeChunk, String> {
        let mut g = self.0.lock().unwrap();
        g.range_calls.push((dn.into(), attr.into(), start));
        g.ranges
            .get(&(dn.to_string(), start))
            .cloned()
            .ok_or_else(|| format!("沒有 {dn} {start}"))
    }
}

#[derive(Default)]
struct Recv {
    /// 依序回應的狀態碼(用完後 200)
    codes: std::collections::VecDeque<u16>,
    down: bool,
    /// (path, body, gzip)
    posts: Vec<(String, Value, bool)>,
}

#[derive(Clone, Default)]
struct Backend(Arc<Mutex<Recv>>);

impl Backend {
    fn bodies(&self) -> Vec<DirectoryPayload> {
        self.0
            .lock()
            .unwrap()
            .posts
            .iter()
            .map(|p| serde_json::from_value(p.1.clone()).unwrap())
            .collect()
    }
    fn clear(&self) {
        self.0.lock().unwrap().posts.clear();
    }
}

impl Transport for Backend {
    fn post(&mut self, path: &str, body: &Value) -> HttpResult {
        self.send(path, body, false)
    }
    fn post_gzip(&mut self, path: &str, body: &Value) -> HttpResult {
        self.send(path, body, true)
    }
}

impl Backend {
    fn send(&mut self, path: &str, body: &Value, gzip: bool) -> HttpResult {
        let mut g = self.0.lock().unwrap();
        if g.down {
            return HttpResult::Failed("connection refused".into());
        }
        g.posts.push((path.into(), body.clone(), gzip));
        let code = g.codes.pop_front().unwrap_or(200);
        HttpResult::Status {
            code,
            body: Some(json!({ "code": if code == 200 { "OK" } else { "NETOPS_AD_UNAVAILABLE" } })),
            retry_after_sec: None,
        }
    }
}

fn settings(dir: &Path) -> DirectorySettings {
    DirectorySettings {
        computer: "GSMC-DC1".into(),
        domain: "gsmc.com.tw".into(),
        state_dir: dir.to_path_buf(),
        incremental_ms: 15 * MIN,
        full_hour: 3,
        base_dn: String::new(),
        page_size: 500,
    }
}

fn sync(
    dir: &Path,
    l: &FakeLdap,
    b: &Backend,
    now: i64,
) -> (DirectorySync<FakeLdap, Backend>, Arc<DirectoryShared>) {
    let shared = Arc::new(DirectoryShared::default());
    let s = DirectorySync::new(settings(dir), l.clone(), b.clone(), shared.clone(), now)
        .with_clock(utc_clock);
    (s, shared)
}

/// 送出內容的 runId / snapshotId 帶行程 ID,與 fixture 比對前換成固定值
fn normalize(mut v: Value) -> Value {
    v["sync"]["runId"] = json!("GSMC-DC1-20261210T030000Z-F1");
    if v["sync"].get("snapshotId").is_some() {
        v["sync"]["snapshotId"] = json!("GSMC-DC1-20261210T030000Z-F1");
    }
    v
}

// ---------- 白名單與轉換 ----------

#[test]
fn 查詢白名單不含禁止屬性_禁止屬性一律拒絕() {
    for a in REQUESTED_ATTRS {
        assert!(!is_forbidden(a), "{a}");
        assert!(is_requested(a));
    }
    for a in FORBIDDEN_ATTRS {
        assert!(!is_requested(a), "{a}");
    }
    for a in [
        "unicodePwd",
        "UNICODEPWD",
        "ms-Mcs-AdmPwd",
        "msLAPS-EncryptedPassword",
        "userCertificate",
        "thumbnailPhoto",
        "msDS-KeyCredentialLink",
        "msFVE-RecoveryPassword",
        "msFVE-KeyPackage",
        "userCertificate;binary",
        "homeDirectory",
        "msDS-User-Account-Control-Computed",
    ] {
        assert!(!is_requested(a), "{a}");
    }
    assert!(is_requested("member;range=0-1499"));
    assert!(is_requested("MEMBER"));
    assert!(!allowed(ObjectKind::User, "msfve-recoverypassword"));
    // 每個類別只送 §4.3 的欄位
    assert!(allowed(ObjectKind::User, "memberof"));
    assert!(!allowed(ObjectKind::User, "member"));
    assert!(!allowed(ObjectKind::Computer, "memberof"));
    assert!(!allowed(ObjectKind::Computer, "pwdlastset"));
    assert!(!allowed(ObjectKind::Group, "useraccountcontrol"));
    assert!(!allowed(ObjectKind::OrganizationalUnit, "samaccountname"));
}

#[test]
fn 白名單以外的屬性不會出現在送出內容() {
    let mut e = sample_entries().remove(0);
    e.add("thumbnailPhoto", vec![b"JPEGDATA".to_vec()]);
    e.add("msFVE-RecoveryPassword", vec![b"123456-654321".to_vec()]);
    let o = to_object(&e).unwrap().unwrap();
    let text = serde_json::to_string(&o).unwrap();
    for bad in [
        "secret-should-never-appear",
        "JPEGDATA",
        "123456-654321",
        "fs\\\\home",
        "homeDirectory",
    ] {
        assert!(!text.contains(bad), "{bad}");
    }
    let c = to_object(&sample_entries()[2]).unwrap().unwrap();
    let text = serde_json::to_string(&c).unwrap();
    assert!(!text.contains("laps-should-never-appear"));
    assert!(c.member_of.is_none(), "computer 不送 memberOf");
    // 不是四種類別(聯絡人)→ 略過;缺 objectGUID → 錯誤
    let contact = entry(
        "CN=x,DC=gsmc,DC=com,DC=tw",
        &["top", "person", "contact"],
        9,
        1,
        &[],
    );
    assert_eq!(to_object(&contact).unwrap(), None);
    let mut no_guid = sample_entries().remove(3);
    no_guid.attrs.remove("objectguid");
    assert!(to_object(&no_guid).is_err());
}

#[test]
fn user_account_control只轉成旗標_電腦只取停用() {
    let f = user_flags(0x2 | 0x10 | 0x20 | 0x1_0000 | 0x200);
    assert_eq!(
        f,
        AccountFlags {
            disabled: true,
            password_never_expires: Some(true),
            password_not_required: Some(true)
        }
    );
    // UAC 的 LOCKOUT(0x10)不送:AD 不維護,鎖定改看 lockoutTime
    assert!(serde_json::to_value(f).unwrap().get("lockedOut").is_none());
    let f = user_flags(0x200);
    assert!(!f.disabled);
    assert_eq!(f.password_never_expires, Some(false));
    assert_eq!(f.password_not_required, Some(false));
    let c = computer_flags(0x1002 | 0x10 | 0x1_0000);
    assert_eq!(
        serde_json::to_value(c).unwrap(),
        json!({ "disabled": true }),
        "computer 只有 disabled"
    );
    // 原始 userAccountControl 數值不送
    let o = to_object(&sample_entries()[0]).unwrap().unwrap();
    let v = serde_json::to_value(&o).unwrap();
    assert!(v.get("userAccountControl").is_none());
    assert_eq!(
        v["flags"],
        json!({ "disabled": false, "passwordNeverExpires": true, "passwordNotRequired": false })
    );
}

#[test]
fn group_type_gplink_時間與guid轉換() {
    assert_eq!(group_scope(-2147483646), (GroupScope::Global, true));
    assert_eq!(group_scope(-2147483644), (GroupScope::DomainLocal, true));
    assert_eq!(group_scope(-2147483643), (GroupScope::BuiltinLocal, true));
    assert_eq!(group_scope(8), (GroupScope::Universal, false));
    assert_eq!(group_scope(2), (GroupScope::Global, false));
    assert_eq!(filetime_iso(0), None);
    assert_eq!(filetime_iso(i64::MAX), None);
    assert_eq!(
        filetime_iso(116_444_736_000_000_000).as_deref(),
        Some("1970-01-01T00:00:00Z")
    );
    assert_eq!(
        generalized_iso("20231015083000.0Z").as_deref(),
        Some("2023-10-15T08:30:00Z")
    );
    assert_eq!(generalized_iso("2023"), None);
    assert_eq!(
        format_guid(&guid(0)).as_deref(),
        Some("03020100-0504-0706-0809-0a0b0c0d0e0f")
    );
    assert_eq!(format_guid(&[1, 2, 3]), None);
    let ou = to_object(&sample_entries()[3]).unwrap().unwrap();
    assert_eq!(ou.has_gp_link, Some(true));
    let v = serde_json::to_string(&ou).unwrap();
    assert!(!v.contains("LDAP://"), "gPLink 只送有無");
    let mut no_link = sample_entries().remove(3);
    no_link.attrs.remove("gplink");
    assert_eq!(
        to_object(&no_link).unwrap().unwrap().has_gp_link,
        Some(false)
    );
}

#[test]
fn member範圍取值續取到星號為止() {
    assert_eq!(
        parse_range_attr("member;range=0-1499"),
        Some(("member".into(), 0, Some(1499)))
    );
    assert_eq!(
        parse_range_attr("Member;Range=1500-*"),
        Some(("member".into(), 1500, None))
    );
    assert_eq!(parse_range_attr("member"), None);
    let l = FakeLdap::new(1, vec![]);
    let mut src = l.clone();
    let mut e = sample_entries().remove(1);
    complete_ranges(&mut src, &mut e).unwrap();
    assert!(!e.attrs.keys().any(|k| k.contains(";range=")));
    assert_eq!(e.attrs["member"].len(), 3);
    assert_eq!(
        l.0.lock()
            .unwrap()
            .range_calls
            .iter()
            .map(|c| c.2)
            .collect::<Vec<_>>(),
        vec![1, 2]
    );
    // 伺服器回傳沒有前進 → 錯誤(不會無限迴圈)
    l.0.lock().unwrap().ranges.insert(
        (
            "CN=VPN-GSMC-Notes,OU=VPN Group,DC=gsmc,DC=com,DC=tw".into(),
            1,
        ),
        RangeChunk {
            values: vec![],
            end: Some(0),
        },
    );
    let mut e = sample_entries().remove(1);
    assert!(complete_ranges(&mut src, &mut e).is_err());
    // 沒有成員的群組送空陣列
    let mut empty = sample_entries().remove(1);
    empty.attrs.remove("member;range=0-0");
    assert_eq!(to_object(&empty).unwrap().unwrap().member, Some(vec![]));
}

// ---------- payload 與 fixture ----------

#[test]
fn payload序列化與fixture一致() {
    let d = tempfile::tempdir().unwrap();
    let (l, b) = (FakeLdap::new(120_010, sample_entries()), Backend::default());
    let (mut s, _) = sync(d.path(), &l, &b, t0());
    s.step(t0());
    let posts = b.0.lock().unwrap().posts.clone();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0].0, "/ad/v1/directory");
    assert!(posts[0].2, "目錄段落以 gzip 送出");
    let expected: Value = serde_json::from_str(FIXTURE).unwrap();
    let mut got = normalize(posts[0].1.clone());
    got["agentVersion"] = json!("0.2.0");
    assert_eq!(
        got,
        expected,
        "\n實際:{}",
        serde_json::to_string_pretty(&got).unwrap()
    );
    // fixture 可依型別讀回(deny_unknown_fields:沒有多餘欄位)
    let p: DirectoryPayload = serde_json::from_str(FIXTURE).unwrap();
    assert_eq!(p.schema_version, SCHEMA_VERSION);
    assert_eq!(p.objects.len(), 4);
    assert_eq!(serde_json::to_value(&p).unwrap(), expected);
    assert_eq!(VERSION, "0.2.0", "AO-1 版本 0.2.0");
}

// ---------- 排程、水位、分段 ----------

#[test]
fn 第一次完整快照_送達後才寫水位_之後增量只查usn_changed() {
    let d = tempfile::tempdir().unwrap();
    let (l, b) = (FakeLdap::new(120_010, sample_entries()), Backend::default());
    let (mut s, shared) = sync(d.path(), &l, &b, t0());
    s.step(t0());
    {
        let g = l.0.lock().unwrap();
        let (base, filter, attrs, page) = &g.searches[0];
        assert_eq!(base, NC);
        assert_eq!(filter, CLASS_FILTER);
        assert_eq!(
            attrs,
            &REQUESTED_ATTRS
                .iter()
                .map(|s| s.to_string())
                .collect::<Vec<_>>()
        );
        assert_eq!(*page, 500);
    }
    let st = s.state().unwrap().clone();
    assert_eq!(st.usn_watermark, 120_011);
    assert_eq!(st.invocation_id, INV);
    assert_eq!(st.last_full_date, "2026-12-10");
    assert_eq!(st.object_count, 4);
    assert!(s.pending().is_none());
    assert!(!d.path().join(OUTBOX_FILE).exists());
    assert!(d.path().join(STATE_FILE).exists());
    let hb = shared.heartbeat_json();
    assert_eq!(hb["lastSyncKind"], "full");
    assert_eq!(hb["objectCount"], 4);
    assert_eq!(hb["lastError"], "");
    assert_eq!(hb["pendingSegments"], 0);

    // 15 分鐘內不再同步
    b.clear();
    s.step(t0() + 14 * MIN);
    assert_eq!(l.search_count(), 1);
    // 增量:只有 uSNChanged >= 水位的物件
    let mut changed = sample_entries().remove(0);
    changed
        .attrs
        .insert("usnchanged".into(), vec![b"120015".to_vec()]);
    l.0.lock().unwrap().entries.push(changed);
    l.set_usn(120_020);
    s.step(t0() + 15 * MIN);
    assert_eq!(
        l.last_filter(),
        format!("(&(uSNChanged>=120011){CLASS_FILTER})")
    );
    let p = b.bodies();
    assert_eq!(p.len(), 1);
    assert_eq!(p[0].sync.kind, SyncKind::Incremental);
    assert_eq!(p[0].sync.usn_from, Some(120_011));
    assert_eq!(p[0].sync.snapshot_id, None);
    assert_eq!(p[0].sync.total_objects, 1);
    assert_eq!(p[0].objects[0].usn_changed, Some(120_015));
    let st = s.state().unwrap();
    assert_eq!(st.usn_watermark, 120_021);
    assert_eq!(st.last_full_date, "2026-12-10", "增量不改完整快照日期");
    assert_eq!(st.object_count, 4, "objectCount 是最近一次完整快照的物件數");
    assert_eq!(st.last_sync_kind, SyncKind::Incremental);

    // 沒有異動的增量:不送,水位照樣前進
    b.clear();
    l.set_usn(120_030);
    s.step(t0() + 30 * MIN);
    assert!(b.bodies().is_empty());
    assert_eq!(s.state().unwrap().usn_watermark, 120_031);
}

#[test]
fn invocation_id改變時自動改做完整快照() {
    let d = tempfile::tempdir().unwrap();
    let (l, b) = (FakeLdap::new(500, sample_entries()), Backend::default());
    let (mut s, _) = sync(d.path(), &l, &b, t0());
    s.step(t0());
    b.clear();
    // 換成另一台 DC(或還原):USN 比原水位小
    l.set_invocation(INV2);
    l.set_usn(200);
    s.step(t0() + 15 * MIN);
    assert_eq!(l.last_filter(), CLASS_FILTER);
    let p = b.bodies();
    assert_eq!(p[0].sync.kind, SyncKind::Full);
    assert_eq!(p[0].sync.invocation_id, INV2);
    assert!(p[0].sync.snapshot_id.is_some());
    assert_eq!(s.state().unwrap().usn_watermark, 201);
    assert_eq!(s.state().unwrap().invocation_id, INV2);
    // 同一個 invocationId 但 USN 倒退(水位大於 highestCommittedUSN + 1)也做完整快照
    b.clear();
    l.set_usn(100);
    s.step(t0() + 30 * MIN);
    assert_eq!(b.bodies()[0].sync.kind, SyncKind::Full);
}

#[test]
fn 每天full_hour之後做一次完整快照() {
    let d = tempfile::tempdir().unwrap();
    let (l, b) = (FakeLdap::new(100, sample_entries()), Backend::default());
    // 12-10 02:00 第一次(沒有水位)→ 完整快照
    let start = t0() - HOUR;
    let (mut s, _) = sync(d.path(), &l, &b, start);
    s.step(start);
    assert_eq!(b.bodies()[0].sync.kind, SyncKind::Full);
    assert_eq!(s.state().unwrap().last_full_date, "2026-12-10");
    // 12-10 03:00:同一天已做過 → 增量
    b.clear();
    l.set_usn(200);
    l.0.lock().unwrap().entries[0]
        .attrs
        .insert("usnchanged".into(), vec![b"150".to_vec()]);
    s.step(t0());
    assert_eq!(b.bodies()[0].sync.kind, SyncKind::Incremental);
    // 12-11 02:45:還沒到 3 點 → 增量
    b.clear();
    l.set_usn(300);
    l.0.lock().unwrap().entries[0]
        .attrs
        .insert("usnchanged".into(), vec![b"250".to_vec()]);
    s.step(t0() + 23 * HOUR + 45 * MIN);
    assert_eq!(b.bodies()[0].sync.kind, SyncKind::Incremental);
    // 12-11 03:00 → 完整快照(不等增量間隔)
    b.clear();
    s.step(t0() + 24 * HOUR);
    assert_eq!(b.bodies()[0].sync.kind, SyncKind::Full);
    assert_eq!(s.state().unwrap().last_full_date, "2026-12-11");
    // 12-11 03:15 → 增量
    b.clear();
    l.set_usn(400);
    l.0.lock().unwrap().entries[0]
        .attrs
        .insert("usnchanged".into(), vec![b"350".to_vec()]);
    s.step(t0() + 24 * HOUR + 15 * MIN);
    assert_eq!(b.bodies()[0].sync.kind, SyncKind::Incremental);
}

fn many_users(n: usize) -> Vec<RawEntry> {
    (0..n)
        .map(|i| {
            let dn = format!("CN=U{i:05},OU=Users,DC=gsmc,DC=com,DC=tw");
            let mut e = entry(&dn, &["top", "user"], 0, 10 + i as u64, &[]);
            let mut g = guid(0);
            g[12..16].copy_from_slice(&(i as u32).to_be_bytes());
            e.attrs.insert("objectguid".into(), vec![g]);
            e
        })
        .collect()
}

#[test]
fn 完整快照分段_每段最多500筆_帶同一個snapshot_id與總筆數() {
    let d = tempfile::tempdir().unwrap();
    let (l, b) = (FakeLdap::new(5_000, many_users(1201)), Backend::default());
    let (mut s, _) = sync(d.path(), &l, &b, t0());
    s.step(t0());
    let p = b.bodies();
    assert_eq!(
        p.iter().map(|x| x.objects.len()).collect::<Vec<_>>(),
        vec![500, 500, 201]
    );
    let run = &p[0].sync.run_id;
    for (i, x) in p.iter().enumerate() {
        assert_eq!(x.sync.segment, i as u32 + 1);
        assert_eq!(x.sync.segment_count, 3);
        assert_eq!(x.sync.total_objects, 1201);
        assert_eq!(&x.sync.run_id, run);
        assert_eq!(x.sync.snapshot_id.as_ref(), Some(run));
        assert_eq!(x.sync.highest_committed_usn, 5_000);
    }
    assert!(run.starts_with("GSMC-DC1-20261210T030000Z-F"));
    // 空的完整快照也送一段;空的增量不送
    assert_eq!(split_segments(vec![], SyncKind::Full).len(), 1);
    assert!(split_segments(vec![], SyncKind::Incremental).is_empty());
}

#[test]
fn 大群組依大小提早切段() {
    let members: Vec<String> = (0..25_000)
        .map(|i| format!("CN=Member Number {i:06},OU=Somewhere Deep,OU=Users,DC=gsmc,DC=com,DC=tw"))
        .collect();
    let big = DirObject {
        object_guid: "x".into(),
        object_class: ObjectKind::Group,
        dn: "CN=Big,DC=gsmc,DC=com,DC=tw".into(),
        member: Some(members),
        ..Default::default()
    };
    let segs = split_segments(vec![big.clone(), big.clone(), big], SyncKind::Full);
    assert_eq!(segs.len(), 3, "每個約 1.85 MB,兩個就超過 3 MB");
}

// ---------- Outbox 重送 ----------

#[test]
fn 送出失敗進outbox_重啟後接著送剩下的段落_全部送達才更新水位() {
    let d = tempfile::tempdir().unwrap();
    let (l, b) = (FakeLdap::new(5_000, many_users(1201)), Backend::default());
    // 第 1 段 200、第 2 段 503
    b.0.lock().unwrap().codes = [200, 503].into();
    let (mut s, shared) = sync(d.path(), &l, &b, t0());
    s.step(t0());
    assert!(s.state().is_none(), "沒送完不寫水位");
    assert_eq!(s.pending().unwrap().segments.len(), 2);
    assert!(d.path().join(OUTBOX_FILE).exists());
    let hb = shared.heartbeat_json();
    assert_eq!(hb["pendingSegments"], 2);
    assert!(hb["lastError"].as_str().unwrap().contains("503"));
    // 退避中不重送、不重新查 LDAP
    s.step(t0() + 1_000);
    assert_eq!(b.0.lock().unwrap().posts.len(), 2);
    // 服務重啟:從 outbox 接著送第 2、3 段,不重新查 LDAP
    drop(s);
    b.clear();
    let (mut s2, shared2) = sync(d.path(), &l, &b, t0() + 5 * MIN);
    assert_eq!(shared2.snapshot().pending_segments, 2);
    s2.step(t0() + 5 * MIN);
    let p = b.bodies();
    assert_eq!(
        p.iter().map(|x| x.sync.segment).collect::<Vec<_>>(),
        vec![2, 3]
    );
    assert_eq!(l.search_count(), 1);
    assert_eq!(s2.state().unwrap().usn_watermark, 5_001);
    assert!(!d.path().join(OUTBOX_FILE).exists());
    assert_eq!(shared2.heartbeat_json()["lastError"], "");
}

#[test]
fn 後端連不上時退避重送_超過24小時的outbox丟棄重做() {
    let d = tempfile::tempdir().unwrap();
    let (l, b) = (FakeLdap::new(100, sample_entries()), Backend::default());
    b.0.lock().unwrap().down = true;
    let (mut s, shared) = sync(d.path(), &l, &b, t0());
    s.step(t0());
    assert!(s.pending().is_some());
    assert!(shared.snapshot().last_error.contains("連線失敗"));
    b.0.lock().unwrap().down = false;
    // 25 小時後:丟棄舊的,重新做完整快照(還沒做過完整快照)
    s.step(t0() + 25 * HOUR);
    assert!(s.pending().is_none());
    assert_eq!(l.search_count(), 2);
    let p = b.bodies();
    assert_eq!(p.len(), 1);
    assert_eq!(p[0].sync.kind, SyncKind::Full);
    assert_eq!(s.state().unwrap().last_full_date, "2026-12-11");
}

#[test]
fn 壞掉的水位檔改名保留並做完整快照() {
    let d = tempfile::tempdir().unwrap();
    std::fs::write(d.path().join(STATE_FILE), "oops").unwrap();
    std::fs::write(d.path().join(OUTBOX_FILE), "{").unwrap();
    let (l, b) = (FakeLdap::new(100, sample_entries()), Backend::default());
    let (mut s, _) = sync(d.path(), &l, &b, t0());
    assert!(d.path().join("directory.json.corrupt").exists());
    assert!(
        !d.path().join("directory-outbox.json.corrupt").exists()
            && !d.path().join(OUTBOX_FILE).exists(),
        "outbox 含目錄資料:壞檔直接刪除,不保留"
    );
    s.step(t0());
    assert_eq!(b.bodies()[0].sync.kind, SyncKind::Full);
}

// ---------- 立即同步與錯誤 ----------

#[test]
fn 立即同步冷卻5分鐘() {
    let d = tempfile::tempdir().unwrap();
    let (l, b) = (FakeLdap::new(100, sample_entries()), Backend::default());
    let (mut s, shared) = sync(d.path(), &l, &b, t0());
    s.step(t0());
    assert_eq!(l.search_count(), 1);
    // 1 分鐘後要求立即同步:冷卻中,先不做
    shared.request_resync();
    s.step(t0() + MIN);
    assert_eq!(l.search_count(), 1);
    s.step(t0() + 4 * MIN);
    assert_eq!(l.search_count(), 1);
    // 冷卻結束(距上次 5 分鐘)→ 做一次增量,不等 15 分鐘間隔
    s.step(t0() + 5 * MIN);
    assert_eq!(l.search_count(), 2);
    assert!(l.last_filter().starts_with("(&(uSNChanged>=101)"));
    // 只做一次
    s.step(t0() + 11 * MIN);
    assert_eq!(l.search_count(), 2);
    // 增量間隔從立即同步起算
    s.step(t0() + 20 * MIN);
    assert_eq!(l.search_count(), 3);
}

#[test]
fn ldap失敗時記錄錯誤_5分鐘後再試() {
    let d = tempfile::tempdir().unwrap();
    let (l, b) = (FakeLdap::new(100, sample_entries()), Backend::default());
    l.0.lock().unwrap().fail = Some("LDAP 錯誤 0x51:Server Down".into());
    let (mut s, shared) = sync(d.path(), &l, &b, t0());
    s.step(t0());
    assert!(shared.snapshot().last_error.contains("Server Down"));
    assert!(s.state().is_none());
    l.0.lock().unwrap().fail = None;
    s.step(t0() + 4 * MIN);
    assert_eq!(l.search_count(), 0);
    s.step(t0() + 5 * MIN);
    assert_eq!(l.search_count(), 1);
    assert_eq!(shared.snapshot().last_error, "");
}

#[test]
fn base_dn必須在網域根之下() {
    assert_eq!(resolve_base("", NC).unwrap(), NC);
    assert_eq!(
        resolve_base("OU=VPN Group,dc=GSMC,DC=com,DC=tw", NC).unwrap(),
        "OU=VPN Group,dc=GSMC,DC=com,DC=tw"
    );
    assert!(resolve_base("OU=x,DC=wholesun,DC=com,DC=tw", NC).is_err());
    assert!(resolve_base("DC=xgsmc,DC=com,DC=tw", NC).is_err());
    let d = tempfile::tempdir().unwrap();
    let (l, b) = (FakeLdap::new(100, sample_entries()), Backend::default());
    let mut cfg = settings(d.path());
    cfg.base_dn = "OU=VPN Group,DC=gsmc,DC=com,DC=tw".into();
    let mut s = DirectorySync::new(
        cfg,
        l.clone(),
        b.clone(),
        Arc::new(DirectoryShared::default()),
        t0(),
    )
    .with_clock(utc_clock);
    s.step(t0());
    assert_eq!(
        l.0.lock().unwrap().searches[0].0,
        "OU=VPN Group,DC=gsmc,DC=com,DC=tw"
    );
    assert_eq!(
        b.bodies()[0].sync.base_dn,
        "OU=VPN Group,DC=gsmc,DC=com,DC=tw"
    );
}

#[test]
fn 格式異常的輸入不panic() {
    // release 為 panic = abort:任何 panic 都會讓事件收集一起停
    for t in [
        "",
        "2023",
        "２０２３１０１５０８３０００.0Z",
        "2023101508300é.0Z",
        "20231015083000",
        "abcdefghijklmnZ",
    ] {
        let _ = generalized_iso(t);
    }
    for n in [i64::MIN, -1, 1, i64::MAX - 1] {
        let _ = filetime_iso(n);
    }
    let _ = group_scope(i64::MIN);
    let _ = parse_range_attr("member;range=-");
    let _ = parse_range_attr("member;range=99999999999-*");
    assert_eq!(format_guid(&[0; 17]), None);
    let mut e = sample_entries().remove(0);
    e.attrs.insert("objectguid".into(), vec![vec![0xff; 15]]);
    assert!(to_object(&e).is_err());
    let mut e = sample_entries().remove(0);
    for k in [
        "displayname",
        "usnchanged",
        "useraccountcontrol",
        "whencreated",
        "lastlogontimestamp",
    ] {
        e.attrs
            .insert(k.into(), vec![vec![0xff, 0xfe, 0xe4, 0xb8], vec![]]);
    }
    let o = to_object(&e).unwrap().unwrap();
    assert_eq!(o.usn_changed, None);
    assert_eq!(o.flags, None);
    assert_eq!(o.when_created, None);
    // 多位元組字元的長字串截斷在字元邊界
    let mut e = sample_entries().remove(0);
    e.attrs
        .insert("description".into(), vec!["說".repeat(5000).into_bytes()]);
    assert_eq!(
        to_object(&e)
            .unwrap()
            .unwrap()
            .description
            .unwrap()
            .chars()
            .count(),
        1024
    );
    // 壞掉的 outbox(時間極端值)不 panic
    let d = tempfile::tempdir().unwrap();
    let (l, b) = (FakeLdap::new(100, sample_entries()), Backend::default());
    b.0.lock().unwrap().down = true;
    let (mut s, _) = sync(d.path(), &l, &b, t0());
    s.step(t0());
    let path = d.path().join(OUTBOX_FILE);
    let mut v: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    v["createdAtMs"] = json!(i64::MIN);
    std::fs::write(&path, serde_json::to_vec(&v).unwrap()).unwrap();
    b.0.lock().unwrap().down = false;
    let (mut s2, _) = sync(d.path(), &l, &b, t0());
    s2.step(t0() + 400 * 24 * HOUR);
    assert!(s2.pending().is_none());
}

#[test]
fn 無法解析的物件略過並在心跳計數() {
    let d = tempfile::tempdir().unwrap();
    let mut entries = sample_entries();
    entries[0].attrs.remove("objectguid");
    let (l, b) = (FakeLdap::new(100, entries), Backend::default());
    let (mut s, shared) = sync(d.path(), &l, &b, t0());
    s.step(t0());
    assert_eq!(b.bodies()[0].sync.total_objects, 3);
    assert_eq!(shared.heartbeat_json()["skippedObjects"], 1);
    // 下一次沒有略過時歸零
    l.0.lock().unwrap().entries = sample_entries();
    s.step(t0() + 15 * MIN);
    assert_eq!(shared.heartbeat_json()["skippedObjects"], 0);
}

#[test]
fn 連續確定性拒收5次後每30分鐘才重送() {
    let d = tempfile::tempdir().unwrap();
    let (l, b) = (FakeLdap::new(100, sample_entries()), Backend::default());
    b.0.lock().unwrap().codes = vec![404; 100].into();
    let (mut s, shared) = sync(d.path(), &l, &b, t0());
    let mut now = t0();
    s.step(now);
    // 退避 2、4、8、16 秒後重送,第 5 次拒收後改成 30 分鐘
    for _ in 0..200 {
        now += 1_000;
        s.step(now);
        if b.0.lock().unwrap().posts.len() >= 5 {
            break;
        }
    }
    assert_eq!(b.0.lock().unwrap().posts.len(), 5);
    assert!(shared.snapshot().last_error.contains("需人工處理"));
    s.step(now + 29 * MIN);
    assert_eq!(b.0.lock().unwrap().posts.len(), 5);
    b.0.lock().unwrap().codes.clear();
    s.step(now + 30 * MIN);
    assert_eq!(b.0.lock().unwrap().posts.len(), 6);
    assert!(s.pending().is_none());
    assert!(s.state().is_some());
}

#[test]
fn ldap失敗時保留立即同步要求_增量也等5分鐘() {
    let d = tempfile::tempdir().unwrap();
    let (l, b) = (FakeLdap::new(100, sample_entries()), Backend::default());
    let (mut s, shared) = sync(d.path(), &l, &b, t0());
    s.step(t0());
    l.0.lock().unwrap().fail = Some("LDAP 錯誤 0x51".into());
    shared.request_resync();
    s.step(t0() + 5 * MIN);
    assert!(shared.snapshot().last_error.contains("0x51"));
    l.0.lock().unwrap().fail = None;
    s.step(t0() + 9 * MIN);
    assert_eq!(l.search_count(), 1, "失敗後 5 分鐘內不重試");
    s.step(t0() + 10 * MIN);
    assert_eq!(l.search_count(), 2, "立即同步要求保留到重試");
}

#[test]
fn member續取超過上限時中止() {
    let l = FakeLdap::new(1, vec![]);
    let dn = "CN=VPN-GSMC-Notes,OU=VPN Group,DC=gsmc,DC=com,DC=tw".to_string();
    l.0.lock().unwrap().ranges.insert(
        (dn, 1),
        RangeChunk {
            values: vec![vec![b'x']; MAX_RANGE_VALUES],
            end: Some(MAX_RANGE_VALUES as u32 + 1),
        },
    );
    let mut src = l.clone();
    let mut e = sample_entries().remove(1);
    assert!(
        complete_ranges(&mut src, &mut e)
            .unwrap_err()
            .contains("超過")
    );
}

#[test]
fn lockout_time轉utc_0或缺少時送null_只有user有() {
    let o = to_object(&sample_entries()[0]).unwrap().unwrap();
    assert_eq!(o.lockout_time, Some(Some("2025-12-10T18:00:00Z".into())));
    let mut e = sample_entries().remove(0);
    e.attrs.insert("lockouttime".into(), vec![b"0".to_vec()]);
    let o = to_object(&e).unwrap().unwrap();
    assert_eq!(o.lockout_time, Some(None));
    let v = serde_json::to_value(&o).unwrap();
    assert_eq!(
        v["lockoutTime"],
        Value::Null,
        "未鎖定時欄位仍送出,值為 null"
    );
    assert!(v.as_object().unwrap().contains_key("lockoutTime"));
    // null 讀回仍是 Some(None)(receiver 照 fixture 實作時區分「未鎖定」與「沒送」)
    let back: DirObject = serde_json::from_value(v).unwrap();
    assert_eq!(back.lockout_time, Some(None));
    e.attrs.remove("lockouttime");
    assert_eq!(to_object(&e).unwrap().unwrap().lockout_time, Some(None));
    // 無法解析的值:整個欄位省略(不當成未鎖定);i64::MAX / 負數 → null
    e.attrs
        .insert("lockouttime".into(), vec![b"garbage".to_vec()]);
    let o = to_object(&e).unwrap().unwrap();
    assert_eq!(o.lockout_time, None);
    assert!(
        serde_json::to_value(&o)
            .unwrap()
            .get("lockoutTime")
            .is_none()
    );
    for raw in [i64::MAX.to_string(), "-5".to_string()] {
        e.attrs.insert("lockouttime".into(), vec![raw.into_bytes()]);
        assert_eq!(to_object(&e).unwrap().unwrap().lockout_time, Some(None));
    }
    // 其他類別沒有這個欄位(電腦帶了也不送)
    let mut c = sample_entries().remove(2);
    c.add("lockoutTime", vec![b"134098632000000000".to_vec()]);
    let v = serde_json::to_value(to_object(&c).unwrap().unwrap()).unwrap();
    assert!(v.get("lockoutTime").is_none());
    let g = serde_json::to_value(to_object(&sample_entries()[1]).unwrap().unwrap()).unwrap();
    assert!(g.get("lockoutTime").is_none());
}
