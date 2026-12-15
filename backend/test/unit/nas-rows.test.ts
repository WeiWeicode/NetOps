/**
 * NS-7 單元測試:parseNasSyslog() 解析純函式與 nas/config.json 設定讀取。
 * 所有測試資料皆為假值(不含任何真實帳號、IP、主機名稱、路徑或權杖)。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  createNasConfigReader,
  createNasStore,
  EMPTY_NAS_INGEST_LISTS,
  extractNasIngestLists,
  type NasIngestLists,
} from '../../src/infra/store/nas.js';
import {
  extractNasExt,
  MAX_NAS_MESSAGE_LEN,
  NAS_PARSE_VER,
  normalizeNasAccount,
  parseNasFileSize,
  parseNasSyslog,
  splitNasFname,
} from '../../src/ingest/nas-rows.js';

const RECEIVED_MS = Date.parse('2026-12-15T02:05:00.000Z'); // 台北 10:05:00
const LISTS: NasIngestLists = {
  sensitiveShares: new Set(['finance-secret', 'hr-private']),
  adminAccounts: new Set(['testadmin', 'gsmctw\\itadmin']),
};

describe('NS-7: parseNasSyslog() Connection 類別', () => {
  it('0x0015 DSM 登入失敗', () => {
    const raw =
      '<12>1 2026-12-15T10:00:00+08:00 GSMC-NAS Connection - - ' +
      '[synolog@6574 event_id="0x0015" synotype="Connection" username="nas-test01" luser="nas-test01" ' +
      'event="User [nas-test01\\] from [192.0.2.10\\] failed to sign in to [DSM\\] via [password\\] due to authorization failure." ' +
      'arg_1="nas-test01" arg_2="1036" arg_3="192.0.2.10" arg_4="DSM" arg_5="" arg_6="" arg_7="password"]' +
      '[meta sequenceId="101"] \uFEFFUser [nas-test01] from [192.0.2.10] failed to sign in to [DSM] via [password] due to authorization failure.';

    const res = parseNasSyslog({ raw, host: 'GSMC-NAS', receivedMs: RECEIVED_MS, stream: 'events', lists: LISTS });
    assert.equal(res.kind, 'event');
    assert.equal(res.parseError, false);
    assert.equal(res.badTime, false);
    assert.equal(res.row.event_time, '2026-12-15 10:00:00');
    assert.equal(res.row.severity, 4);
    assert.equal(res.row.category, 'auth');
    assert.equal(res.row.action, 'login_fail');
    assert.equal(res.row.protocol, 'dsm');
    assert.equal(res.row.event_id, '0x0015');
    assert.equal(res.row.seq_id, '101');
    assert.equal(res.row.account, 'nas-test01');
    assert.equal(res.row.account_type, 'local');
    assert.equal(res.row.is_admin, 0);
    assert.equal(res.row.src_ip, '::ffff:192.0.2.10');
    assert.equal(res.row.target, '');
    assert.equal(res.row.result, 'failure');
    assert.ok(!res.row.message.startsWith('\uFEFF'), '已剝除 BOM');
    assert.ok(!res.row.message.includes('synolog@6574'), '不含 SD 原文');
    assert.equal(res.row.parse_ver, NAS_PARSE_VER);
  });

  it('0x0014 DSM 登入成功:NQ19 縱深防禦丟棄 arg_5 權杖,任何輸出欄位皆不含假權杖', () => {
    const fakeToken = 'FAKE_DSM_SESSION_TOKEN_9876543210_DO_NOT_LEAK';
    const raw =
      '<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS Connection - - ' +
      `[synolog@6574 event_id="0x0014" synotype="Connection" username="testadmin" luser="testadmin" ` +
      `event="User [testadmin\\] from [192.0.2.10\\] signed in to [DSM\\] successfully via [password\\]." ` +
      `arg_1="testadmin" arg_2="1024" arg_3="192.0.2.10" arg_4="DSM" arg_5="${fakeToken}" arg_6="Mozilla/5.0" arg_7="NO" arg_8="password"]` +
      '[meta sequenceId="102"] \uFEFFUser [testadmin] from [192.0.2.10] signed in to [DSM] successfully via [password].';

    const res = parseNasSyslog({ raw, host: 'GSMC-NAS', receivedMs: RECEIVED_MS, stream: 'events', lists: LISTS });
    assert.equal(res.kind, 'event');
    assert.equal(res.row.action, 'login_ok');
    assert.equal(res.row.protocol, 'dsm');
    assert.equal(res.row.result, 'success');
    assert.equal(res.row.is_admin, 1);
    assert.equal(res.row.event_id, '0x0014');
    assert.equal(res.row.seq_id, '102');
    assert.ok(!JSON.stringify(res).includes(fakeToken), '任何輸出絕不可含假權杖');
  });

  it('0x0014 截斷或參數順序顛倒(arg_5 在 event_id 前):fail-closed 絕不洩漏假權杖', () => {
    const fakeToken = 'FAKE_TRUNCATED_TOKEN_ABCDEF123456';
    const rawTrunc =
      '<14>1 2026-12-15T10:00:05+08:00 GSMC-NAS Connection - - ' +
      `[synolog@6574 arg_5="${fakeToken}`;

    const res = parseNasSyslog({ raw: rawTrunc, host: 'GSMC-NAS', receivedMs: RECEIVED_MS, stream: 'events' });
    assert.equal(res.kind, 'event');
    assert.equal(res.parseError, true);
    assert.ok(!JSON.stringify(res).includes(fakeToken), '截斷訊息也不得洩漏假權杖');
  });

  it('0x0004 SMB 共用資料夾存取(本機與 AD 帳號,保留 arg_5="CIFS" 轉 smb)', () => {
    const rawLocal =
      '<14>1 2026-12-15T10:01:00+08:00 GSMC-NAS Connection - - ' +
      '[synolog@6574 event_id="0x0004" synotype="Connection" username="nas-test01" luser="nas-test01" ' +
      'event="User [nas-test01\\] from [HOST01(192.0.2.10)\\] via [CIFS(SMB3)\\] accessed shared folder [netops-test\\]." ' +
      'arg_1="nas-test01" arg_2="1036" arg_3="192.0.2.10" arg_4="HOST01" arg_5="CIFS" arg_6="SMB3" arg_7="netops-test"]' +
      '[meta sequenceId="103"] \uFEFFUser [nas-test01] from [HOST01(192.0.2.10)] via [CIFS(SMB3)] accessed shared folder [netops-test].';

    const r1 = parseNasSyslog({ raw: rawLocal, host: 'GSMC-NAS', receivedMs: RECEIVED_MS, stream: 'events' });
    assert.equal(r1.kind, 'event');
    assert.equal(r1.row.action, 'share_access');
    assert.equal(r1.row.protocol, 'smb');
    assert.equal(r1.row.target, 'netops-test');
    assert.equal(r1.row.account, 'nas-test01');
    assert.equal(r1.row.account_type, 'local');

    const rawAd =
      '<14>1 2026-12-15T10:01:10+08:00 GSMC-NAS Connection - - ' +
      '[synolog@6574 event_id="0x0004" synotype="Connection" username="gsmctw\\\\ITAdmin" luser="gsmctw\\\\ITAdmin" ' +
      'event="User [gsmctw\\\\ITAdmin\\] from [192.0.2.11(192.0.2.11)\\] via [CIFS(SMB2.1)\\] accessed shared folder [SHARE01\\]." ' +
      'arg_1="gsmctw\\\\ITAdmin" arg_2="3460000000" arg_3="192.0.2.11" arg_4="192.0.2.11" arg_5="CIFS" arg_6="SMB2.1" arg_7="SHARE01"]' +
      '[meta sequenceId="104"] \uFEFFUser [gsmctw\\ITAdmin] from [192.0.2.11(192.0.2.11)] via [CIFS(SMB2.1)] accessed shared folder [SHARE01].';

    const r2 = parseNasSyslog({ raw: rawAd, host: 'GSMC-NAS', receivedMs: RECEIVED_MS, stream: 'events', lists: LISTS });
    assert.equal(r2.kind, 'event');
    assert.equal(r2.row.account, 'GSMCTW\\itadmin');
    assert.equal(r2.row.account_type, 'ad');
    assert.equal(r2.row.is_admin, 1);
    assert.equal(r2.row.target, 'SHARE01');
  });

  it('Connection 未知 event_id 進 other,且不把未知 arg_5 寫進 protocol', () => {
    const raw =
      '<14>1 2026-12-15T10:01:30+08:00 GSMC-NAS Connection - - ' +
      '[synolog@6574 event_id="0x9999" synotype="Connection" luser="user01" arg_3="192.0.2.20" arg_5="SOME_UNKNOWN_VAL"]' +
      '[meta sequenceId="105"] \uFEFFUnknown connection event.';

    const res = parseNasSyslog({ raw, host: 'GSMC-NAS', receivedMs: RECEIVED_MS, stream: 'events' });
    assert.equal(res.kind, 'event');
    assert.equal(res.row.category, 'auth');
    assert.equal(res.row.action, 'other');
    assert.equal(res.row.protocol, '');
    assert.equal(res.row.event_id, '0x9999');
    assert.equal(res.row.src_ip, '::ffff:192.0.2.20');
  });
});

describe('NS-7: parseNasSyslog() System 類別', () => {
  it('已知訊息:修改使用者描述 → config / user_modify / target', () => {
    const raw =
      '<14>1 2026-12-15T10:03:00+08:00 GSMC-NAS System - - ' +
      '[synolog@6574 synotype="System" luser="testadmin" event="The description of the user [nas-test01\\] was changed to [demo note\\]."]' +
      '[meta sequenceId="301"] \uFEFFtestadmin:\tThe description of the user [nas-test01] was changed to [demo note].';

    const res = parseNasSyslog({ raw, host: 'GSMC-NAS', receivedMs: RECEIVED_MS, stream: 'events', lists: LISTS });
    assert.equal(res.kind, 'event');
    assert.equal(res.row.category, 'config');
    assert.equal(res.row.action, 'user_modify');
    assert.equal(res.row.result, 'success');
    assert.equal(res.row.account, 'testadmin');
    assert.equal(res.row.is_admin, 1);
    assert.equal(res.row.target, 'nas-test01');
    assert.equal(res.row.src_ip, '::');
    assert.equal(res.row.seq_id, '301');
  });

  it('未知 System 訊息 → system / other', () => {
    const raw =
      '<14>1 2026-12-15T10:03:10+08:00 GSMC-NAS System - - ' +
      '[synolog@6574 synotype="System" luser="SYSTEM" event="Detected low storage space on Volume [1\\]."]' +
      '[meta sequenceId="302"] \uFEFFSYSTEM:\tDetected low storage space on Volume [1].';

    const res = parseNasSyslog({ raw, host: 'GSMC-NAS', receivedMs: RECEIVED_MS, stream: 'events' });
    assert.equal(res.kind, 'event');
    assert.equal(res.row.category, 'system');
    assert.equal(res.row.action, 'other');
    assert.equal(res.row.account, 'system');
    assert.equal(res.row.target, '');
  });
});

describe('NS-7: parseNasSyslog() WinFileService 類別(含假設格式的 write/create/move/read)', () => {
  const mkFileRaw = (event: string, isdir: string, fsize: string, fname: string, luser = 'GSMCTW\\\\user01', seq = '201') =>
    `<14>1 2026-12-15T10:02:00+08:00 GSMC-NAS WinFileService - - ` +
    `[synolog@6574 synotype="WinFileService" ip="192.0.2.10" luser="${luser}" event="${event}" isdir="${isdir}" fsize="${fsize}" fname="${fname}"]` +
    `[meta sequenceId="${seq}"] \uFEFFEvent: ${event}, Path: ${fname}`;

  it('delete (File) 與 rename (File / Folder / Office 改副檔名)', () => {
    const del = parseNasSyslog({
      raw: mkFileRaw('delete', 'File', '1.49 KB', '/SHARE01/dir1/report01.tmp'),
      host: 'GSMC-NAS',
      receivedMs: RECEIVED_MS,
      stream: 'files',
    });
    assert.equal(del.kind, 'file');
    assert.equal(del.storeDetail, true);
    assert.equal(del.row.action, 'delete');
    assert.equal(del.row.account, 'GSMCTW\\user01');
    assert.equal(del.row.account_type, 'ad');
    assert.equal(del.row.share, 'SHARE01');
    assert.equal(del.row.path, 'dir1/report01.tmp');
    assert.equal(del.row.ext, 'tmp');
    assert.equal(del.row.is_dir, 0);
    assert.equal(del.row.file_size_bytes, Math.round(1.49 * 1024));

    const renFile = parseNasSyslog({
      raw: mkFileRaw('rename', 'File', '2.09 MB', '/SHARE01/dir1/report01.xlsx -> /SHARE01/dir1/report01.locked'),
      host: 'GSMC-NAS',
      receivedMs: RECEIVED_MS,
      stream: 'files',
    });
    assert.equal(renFile.kind, 'file');
    assert.equal(renFile.storeDetail, true);
    assert.equal(renFile.row.action, 'rename');
    assert.equal(renFile.row.path, 'dir1/report01.xlsx');
    assert.equal(renFile.row.path_to, 'dir1/report01.locked');
    assert.equal(renFile.row.ext, 'xlsx');
    assert.equal(renFile.row.ext_to, 'locked');
    assert.equal(renFile.row.file_size_bytes, Math.round(2.09 * 1024 * 1024));

    const renDir = parseNasSyslog({
      raw: mkFileRaw('rename', 'Folder', 'NA', '/SHARE01/v1.2 -> /SHARE01/v1.3'),
      host: 'GSMC-NAS',
      receivedMs: RECEIVED_MS,
      stream: 'files',
    });
    assert.equal(renDir.kind, 'file');
    assert.equal(renDir.row.is_dir, 1);
    assert.equal(renDir.row.file_size_bytes, -1);
    assert.equal(renDir.row.ext, '');
    assert.equal(renDir.row.ext_to, '');
  });

  it('【假設格式,與 delete/rename 同結構】write / create / move / read 與 NQ4 敏感過濾', () => {
    for (const act of ['write', 'create'] as const) {
      const r = parseNasSyslog({
        raw: mkFileRaw(act, 'File', '25 Bytes', '/SHARE01/doc.docx'),
        host: 'GSMC-NAS',
        receivedMs: RECEIVED_MS,
        stream: 'files',
        lists: LISTS,
      });
      assert.equal(r.kind, 'file');
      assert.equal(r.row.action, act);
      assert.equal(r.storeDetail, true);
      assert.equal(r.row.file_size_bytes, 25);
    }

    const mv = parseNasSyslog({
      raw: mkFileRaw('move', 'File', '512 KB', '/SHARE01/a.pdf -> /SHARE02/b.pdf'),
      host: 'GSMC-NAS',
      receivedMs: RECEIVED_MS,
      stream: 'files',
      lists: LISTS,
    });
    assert.equal(mv.kind, 'file');
    assert.equal(mv.row.action, 'move');
    assert.equal(mv.storeDetail, true);
    assert.equal(mv.row.share, 'SHARE01');
    assert.equal(mv.row.path_to, '/SHARE02/b.pdf');

    // NQ4: 非敏感資料夾的 read → storeDetail=false, 進 readStageRow
    const readNonSensitive = parseNasSyslog({
      raw: mkFileRaw('read', 'File', '10 KB', '/PUBLIC/manual.pdf'),
      host: 'GSMC-NAS',
      receivedMs: RECEIVED_MS,
      stream: 'files',
      lists: LISTS,
    });
    assert.equal(readNonSensitive.kind, 'file');
    assert.equal(readNonSensitive.row.sensitive, 0);
    assert.equal(readNonSensitive.storeDetail, false);
    assert.ok(readNonSensitive.readStageRow !== null);
    assert.equal(readNonSensitive.readStageRow?.share, 'PUBLIC');

    // NQ4: 敏感資料夾的 read(大小寫不敏感) → storeDetail=true, sensitive=1
    const readSensitive = parseNasSyslog({
      raw: mkFileRaw('read', 'File', '10 KB', '/FINANCE-SECRET/q4.xlsx'),
      host: 'GSMC-NAS',
      receivedMs: RECEIVED_MS,
      stream: 'files',
      lists: LISTS,
    });
    assert.equal(readSensitive.kind, 'file');
    assert.equal(readSensitive.row.sensitive, 1);
    assert.equal(readSensitive.storeDetail, true);
    assert.equal(readSensitive.readStageRow, null);

    // 清單為空 → read 一律不存明細
    const readEmptyLists = parseNasSyslog({
      raw: mkFileRaw('read', 'File', '10 KB', '/FINANCE-SECRET/q4.xlsx'),
      host: 'GSMC-NAS',
      receivedMs: RECEIVED_MS,
      stream: 'files',
      lists: EMPTY_NAS_INGEST_LISTS,
    });
    assert.equal(readEmptyLists.kind, 'file');
    assert.equal(readEmptyLists.row.sensitive, 0);
    assert.equal(readEmptyLists.storeDetail, false);
  });

  it('S2(需求方決定):rename / move 來源或目的任一方屬敏感共用資料夾皆算 sensitive = 1', () => {
    // 1. 移入敏感資料夾: 非敏感 → 敏感 → sensitive = 1
    const moveIn = parseNasSyslog({
      raw: mkFileRaw('move', 'File', '10 KB', '/PUB/a.docx -> /FINANCE-SECRET/a.docx'),
      host: 'GSMC-NAS',
      receivedMs: RECEIVED_MS,
      stream: 'files',
      lists: LISTS,
    });
    assert.equal(moveIn.kind, 'file');
    assert.equal(moveIn.row.share, 'PUB');
    assert.equal(moveIn.row.path_to, '/FINANCE-SECRET/a.docx');
    assert.equal(moveIn.row.sensitive, 1);

    // 2. 移出敏感資料夾: 敏感 → 非敏感 → sensitive = 1
    const moveOut = parseNasSyslog({
      raw: mkFileRaw('move', 'File', '10 KB', '/HR-PRIVATE/b.docx -> /PUB/b.docx'),
      host: 'GSMC-NAS',
      receivedMs: RECEIVED_MS,
      stream: 'files',
      lists: LISTS,
    });
    assert.equal(moveOut.kind, 'file');
    assert.equal(moveOut.row.share, 'HR-PRIVATE');
    assert.equal(moveOut.row.path_to, '/PUB/b.docx');
    assert.equal(moveOut.row.sensitive, 1);

    // 3. 同敏感資料夾內改名 → sensitive = 1
    const sameShare = parseNasSyslog({
      raw: mkFileRaw('rename', 'File', '10 KB', '/FINANCE-SECRET/a.docx -> /FINANCE-SECRET/b.docx'),
      host: 'GSMC-NAS',
      receivedMs: RECEIVED_MS,
      stream: 'files',
      lists: LISTS,
    });
    assert.equal(sameShare.kind, 'file');
    assert.equal(sameShare.row.share, 'FINANCE-SECRET');
    assert.equal(sameShare.row.path_to, 'b.docx');
    assert.equal(sameShare.row.sensitive, 1);

    // 4. 跨兩個非敏感資料夾 → sensitive = 0
    const bothNonSensitive = parseNasSyslog({
      raw: mkFileRaw('move', 'File', '10 KB', '/PUB1/c.docx -> /PUB2/c.docx'),
      host: 'GSMC-NAS',
      receivedMs: RECEIVED_MS,
      stream: 'files',
      lists: LISTS,
    });
    assert.equal(bothNonSensitive.kind, 'file');
    assert.equal(bothNonSensitive.row.share, 'PUB1');
    assert.equal(bothNonSensitive.row.path_to, '/PUB2/c.docx');
    assert.equal(bothNonSensitive.row.sensitive, 0);
  });
});

describe('NS-7: 欄位正規化、fname 切分、fsize、跳脫、超長與 ReDoS 耗時上限', () => {
  it('帳號正規化(AD / 本機 / 空值)', () => {
    assert.deepEqual(normalizeNasAccount('gsmctw\\User01'), { account: 'GSMCTW\\user01', accountType: 'ad' });
    assert.deepEqual(normalizeNasAccount('  Nas-Test01 '), { account: 'nas-test01', accountType: 'local' });
    assert.deepEqual(normalizeNasAccount('-'), { account: '', accountType: '' });
    assert.deepEqual(normalizeNasAccount(''), { account: '', accountType: '' });
  });

  it('fname 切分邊界:檔名含 " -> "、資料夾結尾含 " ->"、跨共用資料夾、找不到 " -> /"', () => {
    const withArrowInName = splitNasFname('/SHARE01/a -> b.txt -> /SHARE01/c.txt', 'rename', false);
    assert.deepEqual(withArrowInName, { share: 'SHARE01', destShare: '', path: 'a -> b.txt', pathTo: 'c.txt', ext: 'txt', extTo: 'txt' });

    const dirEndsArrow = splitNasFname('/SHARE01/dir ->/a.txt -> /SHARE01/dir ->/b.txt', 'rename', false);
    assert.deepEqual(dirEndsArrow, { share: 'SHARE01', destShare: '', path: 'dir ->/a.txt', pathTo: 'dir ->/b.txt', ext: 'txt', extTo: 'txt' });

    const crossShare = splitNasFname('/SHARE01/x.doc -> /SHARE02/y.pdf', 'rename', false);
    assert.deepEqual(crossShare, { share: 'SHARE01', destShare: 'SHARE02', path: 'x.doc', pathTo: '/SHARE02/y.pdf', ext: 'doc', extTo: 'pdf' });

    const noSep = splitNasFname('/SHARE01/single.txt', 'rename', false);
    assert.deepEqual(noSep, { share: 'SHARE01', destShare: '', path: 'single.txt', pathTo: '', ext: 'txt', extTo: '' });
  });

  it('extractNasExt 邊界(.env、結尾點、超長副檔名、Folder)', () => {
    assert.equal(extractNasExt('dir/.env', false), '');
    assert.equal(extractNasExt('dir/file.', false), '');
    assert.equal(extractNasExt('dir/file.XLSX', false), 'xlsx');
    assert.equal(extractNasExt('dir/file.abcdefghijklmnopqrstuvwxyz', false), 'abcdefghijklmnop');
    assert.equal(extractNasExt('dir/v1.2', true), '');
  });

  it('parseNasFileSize 支援 Bytes/KB/MB/GB/TB 與 NA / 無效值', () => {
    assert.equal(parseNasFileSize('25 Bytes'), 25);
    assert.equal(parseNasFileSize('1 Byte'), 1);
    assert.equal(parseNasFileSize('1.49 KB'), Math.round(1.49 * 1024));
    assert.equal(parseNasFileSize('2.09 MB'), Math.round(2.09 * 1024 ** 2));
    assert.equal(parseNasFileSize('1.5 GB'), Math.round(1.5 * 1024 ** 3));
    assert.equal(parseNasFileSize('1 TB'), 1024 ** 4);
    assert.equal(parseNasFileSize('NA'), -1);
    assert.equal(parseNasFileSize('invalid'), -1);
    assert.equal(parseNasFileSize(''), -1);
  });

  it('SD 跳脫字元(\\] \\\\ \\")、超長 MSG 截斷 2000、無法解析訊息不丟棄進 other', () => {
    const longBody = 'A'.repeat(3000);
    const raw =
      '<14>1 2026-12-15T10:00:00+08:00 GSMC-NAS System - - ' +
      '[synolog@6574 synotype="System" luser="u\\"1" event="val [x\\] \\\\ ok"][meta sequenceId="401"] \uFEFF' +
      longBody;

    const r = parseNasSyslog({ raw, host: 'GSMC-NAS', receivedMs: RECEIVED_MS, stream: 'events' });
    assert.equal(r.kind, 'event');
    assert.equal(r.row.account, 'u"1');
    assert.equal(r.row.message.length, MAX_NAS_MESSAGE_LEN);

    const garbage = parseNasSyslog({
      raw: 'not a valid syslog line at all',
      host: 'GSMC-NAS',
      receivedMs: RECEIVED_MS,
      stream: 'events',
    });
    assert.equal(garbage.kind, 'event');
    assert.equal(garbage.parseError, true);
    assert.equal(garbage.row.category, 'other');
    assert.equal(garbage.row.action, 'other');
    assert.equal(garbage.row.message, 'not a valid syslog line at all');
  });

  it('惡意超長輸入耗時有上限(< 100 ms,無 ReDoS)', () => {
    const evilFname = '/S/' + 'a -> '.repeat(5000) + 'b.txt';
    const evilRaw =
      '<14>1 2026-12-15T10:00:00+08:00 GSMC-NAS WinFileService - - ' +
      `[synolog@6574 synotype="WinFileService" ip="192.0.2.1" luser="u" event="rename" isdir="File" fsize="10 Bytes" fname="${evilFname}"]` +
      '[meta sequenceId="999"] \uFEFF' +
      '['.repeat(5000);

    const t0 = performance.now();
    const res = parseNasSyslog({ raw: evilRaw, host: 'GSMC-NAS', receivedMs: RECEIVED_MS, stream: 'files' });
    const elapsed = performance.now() - t0;
    assert.equal(res.kind, 'file');
    assert.ok(elapsed < 100, `惡意輸入解析耗時過長: ${elapsed.toFixed(1)} ms`);
  });
});

describe('NS-7: infra/store/nas.ts 讀取與熱更新', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'netops-nas-store-'));
  after(() => rmSync(tmp, { recursive: true, force: true }));

  it('檔案不存在或空陣列 → 空清單(不編造預設值);更新檔案後依 mtime 熱更新;損壞 JSON 沿用上次', () => {
    const store = createNasStore(tmp);
    const warnings: string[] = [];
    let clock = 100_000;
    const reader = createNasConfigReader(store, { pollMs: 5_000, now: () => clock, onWarn: (m) => warnings.push(m) });

    // 不存在 → 空集合
    const l0 = reader.getLists();
    assert.equal(l0.sensitiveShares.size, 0);
    assert.equal(l0.adminAccounts.size, 0);

    // 寫入設定
    mkdirSync(path.join(tmp, 'nas'), { recursive: true });
    const cfgPath = path.join(tmp, 'nas', 'config.json');
    store.saveConfig({ version: 1, sensitiveShares: ['Finance', '/HR/'], adminAccounts: ['Admin01', 'GSMCTW\\ItAdmin'] }, 0);
    clock += 6_000;
    const l1 = reader.getLists();
    assert.equal(l1.sensitiveShares.has('finance'), true);
    assert.equal(l1.sensitiveShares.has('hr'), true);
    assert.equal(l1.adminAccounts.has('admin01'), true);
    assert.equal(l1.adminAccounts.has('gsmctw\\itadmin'), true);

    // 檔案損壞 → 記 warn 並沿用上次有效清單
    writeFileSync(cfgPath, '{bad json');
    const future = new Date(Date.now() + 10_000);
    utimesSync(cfgPath, future, future);
    clock += 6_000;
    const l2 = reader.getLists();
    assert.equal(l2.sensitiveShares.has('finance'), true);
    assert.equal(warnings.length, 1);

    // extractNasIngestLists 對異常型別回空集合
    assert.equal(extractNasIngestLists(null).sensitiveShares.size, 0);
    assert.equal(extractNasIngestLists({ sensitiveShares: [] }).sensitiveShares.size, 0);
  });
});
