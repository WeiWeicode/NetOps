//! Wldap32 實作的 [`DirectorySource`](AO-1;docs/AD-OBJECT-VPN-PLAN.md §3 方案 A、§4.2)。
//!
//! - 連本機 `localhost:389`(`LDAP_OPT_AREC_EXCLUSIVE`:不經 DNS 找 DC),`ldap_bind_s` + Negotiate、不帶帳密
//!   = 目前身分(服務以 LocalSystem 執行 → DC 電腦帳號),不需服務帳號與密碼
//! - 開啟簽章與加密(`LDAP_OPT_SIGN`、`LDAP_OPT_ENCRYPT`),不追蹤 referral
//! - 只要求白名單屬性;收到白名單以外的屬性(不應發生)直接丟棄,不存進記憶體([`attrs::is_requested`])
//! - 每頁查詢前檢查停止訊號;單次呼叫逾時 [`TIMEOUT_SEC`] 秒
//! - 出錯時中斷連線,下一次同步重新連線

use crate::directory::attrs::{self, RawEntry};
use crate::directory::{DirectorySource, RangeChunk, RootDse};
use std::ffi::c_void;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use windows_sys::Win32::Networking::Ldap::*;

/// LDAP_AUTH_NEGOTIATE(winldap.h:LDAP_AUTH_OTHERKIND | 0x0400);windows-sys 沒有定義
const LDAP_AUTH_NEGOTIATE: u32 = 0x0486;
/// winldap.h LDAP_OPT_ON / LDAP_OPT_OFF(布林選項直接以指標值傳入)
const LDAP_OPT_ON: *const c_void = std::ptr::without_provenance(1);
const LDAP_OPT_OFF: *const c_void = std::ptr::null();
pub const TIMEOUT_SEC: i32 = 60;
const HOST: &str = "localhost";
const PORT: u32 = 389;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 以 0 結尾的 UTF-16 字串 → String(null 回空字串)
///
/// SAFETY:`p` 必須是 null 或以 0 結尾的有效 UTF-16 字串
unsafe fn from_wide(p: *const u16) -> String {
    if p.is_null() {
        return String::new();
    }
    let mut n = 0usize;
    // SAFETY:呼叫端保證以 0 結尾
    unsafe {
        while *p.add(n) != 0 {
            n += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(p, n))
    }
}

fn err_text(code: u32) -> String {
    // SAFETY:ldap_err2stringW 回傳靜態字串(不需釋放)
    let s = unsafe { from_wide(ldap_err2stringW(code)) };
    format!("LDAP 錯誤 0x{code:x}:{s}")
}

/// 一個屬性的所有值(ldap_get_values_len);沒有這個屬性時 None
///
/// SAFETY:`ld`、`e` 是同一個查詢結果中有效的連線與物件,`attr` 以 0 結尾
unsafe fn values_of(ld: *mut LDAP, e: *mut LDAPMessage, attr: *const u16) -> Option<Vec<Vec<u8>>> {
    // SAFETY:見函式說明;vals 以 null 結尾,用完以 ldap_value_free_len 釋放
    unsafe {
        let vals = ldap_get_values_lenW(ld, e, attr);
        if vals.is_null() {
            return None;
        }
        let mut values = Vec::new();
        let mut i = 0usize;
        loop {
            let bv = *vals.add(i);
            if bv.is_null() {
                break;
            }
            let bv = &*bv;
            if bv.bv_val.is_null() || bv.bv_len == 0 {
                values.push(Vec::new());
            } else {
                values.push(
                    std::slice::from_raw_parts(bv.bv_val as *const u8, bv.bv_len as usize).to_vec(),
                );
            }
            i += 1;
        }
        ldap_value_free_len(vals);
        Some(values)
    }
}

/// 屬性名稱清單(以 null 結尾的指標陣列);`_bufs` 要活得比指標久
struct AttrList {
    _bufs: Vec<Vec<u16>>,
    ptrs: Vec<*const u16>,
}

impl AttrList {
    fn new(names: &[&str]) -> Self {
        let bufs: Vec<Vec<u16>> = names.iter().map(|n| wide(n)).collect();
        let mut ptrs: Vec<*const u16> = bufs.iter().map(|b| b.as_ptr()).collect();
        ptrs.push(std::ptr::null());
        Self { _bufs: bufs, ptrs }
    }
}

pub struct LdapDirectory {
    ld: *mut LDAP,
    stop: Arc<AtomicBool>,
}

// SAFETY:LDAP 連線只在目錄執行緒內使用(建立後整個 move 進該執行緒,不共用)
unsafe impl Send for LdapDirectory {}

impl Drop for LdapDirectory {
    fn drop(&mut self) {
        self.disconnect();
    }
}

impl LdapDirectory {
    pub fn new(stop: Arc<AtomicBool>) -> Self {
        Self {
            ld: std::ptr::null_mut(),
            stop,
        }
    }

    fn disconnect(&mut self) {
        if !self.ld.is_null() {
            // SAFETY:ld 由 ldap_initW 建立,只釋放一次
            unsafe { ldap_unbind(self.ld) };
            self.ld = std::ptr::null_mut();
        }
    }

    fn set_opt(&self, opt: u32, value: *const c_void, name: &str) -> Result<(), String> {
        // SAFETY:ld 有效;value 是 LDAP_OPT_ON/OFF 或指向 u32 的指標(呼叫端保證)
        let rc = unsafe { ldap_set_optionW(self.ld, opt as i32, value) };
        if rc != LDAP_SUCCESS as u32 {
            return Err(format!("設定 {name} 失敗:{}", err_text(rc)));
        }
        Ok(())
    }

    fn require_on(&self, opt: u32, name: &str) -> Result<(), String> {
        let mut v: u32 = 0;
        // SAFETY:ld 有效;布林選項輸出到 u32
        let rc =
            unsafe { ldap_get_optionW(self.ld, opt as i32, &mut v as *mut u32 as *mut c_void) };
        if rc != LDAP_SUCCESS as u32 {
            return Err(format!("讀取 {name} 失敗:{}", err_text(rc)));
        }
        if v == 0 {
            return Err(format!("{name} 未開啟,中止目錄查詢"));
        }
        Ok(())
    }

    fn connect(&mut self) -> Result<(), String> {
        if !self.ld.is_null() {
            return Ok(());
        }
        let host = wide(HOST);
        // SAFETY:host 以 0 結尾
        self.ld = unsafe { ldap_initW(host.as_ptr(), PORT) };
        if self.ld.is_null() {
            // SAFETY:無參數
            return Err(format!(
                "ldap_init 失敗:{}",
                err_text(unsafe { LdapGetLastError() })
            ));
        }
        let r = (|| {
            let version: u32 = 3;
            let timelimit: u32 = TIMEOUT_SEC as u32;
            self.set_opt(
                LDAP_OPT_PROTOCOL_VERSION,
                &version as *const u32 as *const c_void,
                "LDAP_OPT_PROTOCOL_VERSION",
            )?;
            self.set_opt(
                LDAP_OPT_AREC_EXCLUSIVE,
                LDAP_OPT_ON,
                "LDAP_OPT_AREC_EXCLUSIVE",
            )?;
            self.set_opt(LDAP_OPT_REFERRALS, LDAP_OPT_OFF, "LDAP_OPT_REFERRALS")?;
            self.set_opt(LDAP_OPT_SIGN, LDAP_OPT_ON, "LDAP_OPT_SIGN")?;
            self.set_opt(LDAP_OPT_ENCRYPT, LDAP_OPT_ON, "LDAP_OPT_ENCRYPT")?;
            self.set_opt(
                LDAP_OPT_TIMELIMIT,
                &timelimit as *const u32 as *const c_void,
                "LDAP_OPT_TIMELIMIT",
            )?;
            let mut tv = LDAP_TIMEVAL {
                tv_sec: 30,
                tv_usec: 0,
            };
            // SAFETY:ld 有效
            let rc = unsafe { ldap_connect(self.ld, &mut tv) };
            if rc != LDAP_SUCCESS as u32 {
                return Err(format!("連線 {HOST}:{PORT} 失敗:{}", err_text(rc)));
            }
            // dn、cred 為 null + Negotiate = 以目前身分(LocalSystem → DC 電腦帳號)驗證,不帶任何帳密
            // SAFETY:ld 有效
            let rc = unsafe {
                ldap_bind_sW(
                    self.ld,
                    std::ptr::null(),
                    std::ptr::null(),
                    LDAP_AUTH_NEGOTIATE,
                )
            };
            if rc != LDAP_SUCCESS as u32 {
                return Err(format!(
                    "LDAP bind(Negotiate,目前身分)失敗:{}",
                    err_text(rc)
                ));
            }
            // bind 後確認簽章與加密確實開啟(只看 set_option 的回傳值不夠)
            self.require_on(LDAP_OPT_SIGN, "LDAP_OPT_SIGN")?;
            self.require_on(LDAP_OPT_ENCRYPT, "LDAP_OPT_ENCRYPT")?;
            Ok(())
        })();
        if r.is_err() {
            self.disconnect();
        }
        r
    }

    /// 讀出一個查詢結果的所有物件(只保留白名單屬性)
    ///
    /// SAFETY:`res` 必須是這個連線 ldap_search* 回傳、尚未釋放的結果
    unsafe fn read_entries(&self, res: *mut LDAPMessage) -> Vec<RawEntry> {
        let mut out = Vec::new();
        // SAFETY:見函式說明;所有回傳的指標依 Wldap32 文件釋放
        unsafe {
            let mut e = ldap_first_entry(self.ld, res);
            while !e.is_null() {
                let mut entry = RawEntry::default();
                let dn = ldap_get_dnW(self.ld, e);
                entry.dn = from_wide(dn);
                if !dn.is_null() {
                    ldap_memfreeW(dn);
                }
                let mut ber: *mut BerElement = std::ptr::null_mut();
                let mut a = ldap_first_attributeW(self.ld, e, &mut ber);
                while !a.is_null() {
                    let name = from_wide(a);
                    // 白名單以外的屬性(不應出現)不讀值
                    if attrs::is_requested(&name)
                        && let Some(values) = values_of(self.ld, e, a)
                    {
                        entry.add(&name, values);
                    }
                    ldap_memfreeW(a);
                    a = ldap_next_attributeW(self.ld, e, ber);
                }
                if !ber.is_null() {
                    ber_free(ber, 0);
                }
                out.push(entry);
                e = ldap_next_entry(self.ld, e);
            }
        }
        out
    }

    /// 單一物件(base scope)查詢
    fn read_base(&mut self, dn: &str, attr_names: &[&str]) -> Result<Option<RawEntry>, String> {
        self.connect()?;
        let base = wide(dn);
        let filter = wide("(objectClass=*)");
        let list = AttrList::new(attr_names);
        let mut tv = LDAP_TIMEVAL {
            tv_sec: TIMEOUT_SEC,
            tv_usec: 0,
        };
        let mut res: *mut LDAPMessage = std::ptr::null_mut();
        // SAFETY:字串以 0 結尾、屬性清單以 null 結尾,res 由我們釋放
        let rc = unsafe {
            ldap_search_ext_sW(
                self.ld,
                base.as_ptr(),
                LDAP_SCOPE_BASE,
                filter.as_ptr(),
                list.ptrs.as_ptr(),
                0,
                std::ptr::null(),
                std::ptr::null(),
                &mut tv,
                0,
                &mut res,
            )
        };
        let entries = if res.is_null() {
            Vec::new()
        } else {
            // SAFETY:res 是剛才查詢的結果
            let v = unsafe { self.read_entries(res) };
            // SAFETY:只釋放一次
            unsafe { ldap_msgfree(res) };
            v
        };
        if rc != LDAP_SUCCESS as u32 {
            if rc == LDAP_SERVER_DOWN as u32 || rc == LDAP_TIMEOUT as u32 {
                self.disconnect();
            }
            return Err(format!("讀取 {dn} 失敗:{}", err_text(rc)));
        }
        Ok(entries.into_iter().next())
    }
}

fn first_text(e: &RawEntry, attr: &str) -> String {
    e.attrs
        .get(&attr.to_ascii_lowercase())
        .and_then(|v| v.first())
        .map(|v| String::from_utf8_lossy(v).trim().to_string())
        .unwrap_or_default()
}

impl DirectorySource for LdapDirectory {
    fn root_dse(&mut self) -> Result<RootDse, String> {
        // rootDSE 的屬性不在物件白名單內,直接以 base 查詢讀取(read_entries 只留白名單,這裡另外處理)
        let root = self.read_root_attrs()?;
        let nc = root.0;
        let usn = root
            .1
            .parse::<u64>()
            .map_err(|_| "rootDSE highestCommittedUSN 格式錯誤".to_string())?;
        let ds_service = root.3;
        if ds_service.is_empty() {
            return Err("rootDSE 沒有 dsServiceName".into());
        }
        // invocationId 在 NTDS Settings 物件上(rootDSE dsServiceName 指向它)
        let inv = self.read_invocation_id(&ds_service)?;
        Ok(RootDse {
            default_naming_context: nc,
            highest_committed_usn: usn,
            dns_host_name: root.2,
            invocation_id: inv,
        })
    }

    fn search(
        &mut self,
        base: &str,
        filter: &str,
        attr_names: &[&str],
        page_size: u32,
        each: &mut dyn FnMut(RawEntry) -> Result<(), String>,
    ) -> Result<(), String> {
        self.connect()?;
        let base_w = wide(base);
        let filter_w = wide(filter);
        let list = AttrList::new(attr_names);
        // SAFETY:字串以 0 結尾、屬性清單以 null 結尾;回傳的 handle 由 ldap_search_abandon_page 釋放
        let h = unsafe {
            ldap_search_init_pageW(
                self.ld,
                base_w.as_ptr(),
                LDAP_SCOPE_SUBTREE,
                filter_w.as_ptr(),
                list.ptrs.as_ptr(),
                0,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                TIMEOUT_SEC as u32,
                0,
                std::ptr::null_mut(),
            )
        };
        if h == 0 {
            // SAFETY:無參數
            let rc = unsafe { LdapGetLastError() };
            self.disconnect();
            return Err(format!("分頁查詢初始化失敗:{}", err_text(rc)));
        }
        let result = (|| {
            loop {
                if self.stop.load(Ordering::SeqCst) {
                    return Err("服務停止中,中止目錄查詢".to_string());
                }
                let mut tv = LDAP_TIMEVAL {
                    tv_sec: TIMEOUT_SEC,
                    tv_usec: 0,
                };
                let mut total = 0u32;
                let mut res: *mut LDAPMessage = std::ptr::null_mut();
                // SAFETY:h 有效;res 由我們釋放
                let rc = unsafe {
                    ldap_get_next_page_s(self.ld, h, &mut tv, page_size, &mut total, &mut res)
                };
                if !res.is_null() {
                    // SAFETY:res 是剛才查詢的結果
                    let entries = unsafe { self.read_entries(res) };
                    // SAFETY:只釋放一次
                    unsafe { ldap_msgfree(res) };
                    for e in entries {
                        each(e)?;
                    }
                }
                if rc == LDAP_NO_RESULTS_RETURNED as u32 {
                    return Ok(());
                }
                if rc != LDAP_SUCCESS as u32 {
                    return Err(format!("分頁查詢失敗:{}", err_text(rc)));
                }
            }
        })();
        // SAFETY:h 只釋放一次(查完或中止都要呼叫)
        unsafe { ldap_search_abandon_page(self.ld, h) };
        if result.is_err() {
            self.disconnect();
        }
        result
    }

    fn read_range(&mut self, dn: &str, attr: &str, start: u32) -> Result<RangeChunk, String> {
        if !attrs::is_requested(attr) {
            return Err(format!("{attr} 不在白名單內"));
        }
        let want = format!("{attr};range={start}-*");
        let Some(e) = self.read_base(dn, &[&want])? else {
            return Ok(RangeChunk::default());
        };
        for (name, values) in e.attrs {
            if let Some((base, s, end)) = attrs::parse_range_attr(&name)
                && base.eq_ignore_ascii_case(attr)
            {
                if s != start {
                    return Err(format!("{attr} 範圍起點不符(要求 {start},回傳 {s})"));
                }
                return Ok(RangeChunk { values, end });
            }
            // 伺服器回傳不帶 range 的整個屬性(剩下的值少於上限時)
            if name.eq_ignore_ascii_case(attr) {
                return Ok(RangeChunk { values, end: None });
            }
        }
        Ok(RangeChunk::default())
    }
}

impl LdapDirectory {
    /// rootDSE:(defaultNamingContext, highestCommittedUSN, dnsHostName, dsServiceName)
    fn read_root_attrs(&mut self) -> Result<(String, String, String, String), String> {
        const ROOT_ATTRS: [&str; 4] = [
            "defaultNamingContext",
            "highestCommittedUSN",
            "dnsHostName",
            "dsServiceName",
        ];
        let e = self
            .read_base_raw("", &ROOT_ATTRS)?
            .ok_or("讀不到 rootDSE")?;
        Ok((
            first_text(&e, ROOT_ATTRS[0]),
            first_text(&e, ROOT_ATTRS[1]),
            first_text(&e, ROOT_ATTRS[2]),
            first_text(&e, ROOT_ATTRS[3]),
        ))
    }

    fn read_invocation_id(&mut self, ntds_settings_dn: &str) -> Result<String, String> {
        let e = self
            .read_base_raw(ntds_settings_dn, &["invocationId"])?
            .ok_or("讀不到 NTDS Settings")?;
        e.attrs
            .get("invocationid")
            .and_then(|v| v.first())
            .and_then(|b| attrs::format_guid(b))
            .ok_or_else(|| "NTDS Settings 沒有 invocationId".to_string())
    }

    /// rootDSE / NTDS Settings 專用:只取 `names` 指定的屬性(不經物件白名單;這些屬性不含機密)
    fn read_base_raw(&mut self, dn: &str, names: &[&str]) -> Result<Option<RawEntry>, String> {
        self.connect()?;
        let base = wide(dn);
        let filter = wide("(objectClass=*)");
        let list = AttrList::new(names);
        let mut tv = LDAP_TIMEVAL {
            tv_sec: TIMEOUT_SEC,
            tv_usec: 0,
        };
        let mut res: *mut LDAPMessage = std::ptr::null_mut();
        // SAFETY:同 read_base
        let rc = unsafe {
            ldap_search_ext_sW(
                self.ld,
                base.as_ptr(),
                LDAP_SCOPE_BASE,
                filter.as_ptr(),
                list.ptrs.as_ptr(),
                0,
                std::ptr::null(),
                std::ptr::null(),
                &mut tv,
                0,
                &mut res,
            )
        };
        let mut out = None;
        if !res.is_null() {
            // SAFETY:res 是剛才查詢的結果,只釋放一次
            unsafe {
                let e = ldap_first_entry(self.ld, res);
                if !e.is_null() {
                    let mut entry = RawEntry::default();
                    for n in names {
                        let w = wide(n);
                        if let Some(values) = values_of(self.ld, e, w.as_ptr()) {
                            entry.add(n, values);
                        }
                    }
                    out = Some(entry);
                }
                ldap_msgfree(res);
            }
        }
        if rc != LDAP_SUCCESS as u32 {
            self.disconnect();
            return Err(format!(
                "讀取 rootDSE / NTDS Settings 失敗:{}",
                err_text(rc)
            ));
        }
        Ok(out)
    }
}
