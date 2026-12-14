# 2026-12-14 AO-3 ~ AO-7 正式區上架驗收

**結論:正式區唯讀驗收通過,PA 流量已恢復。** 另回報 1 個畫面問題(OU 樹邊框),修正在 `fix/ad-ou-tree-overflow`。

## 1. 環境
- `main` `f2f92cc`(MR !310);pipeline 1719:check、build-prod、deploy-prod、rbac-prod 全部成功
- 正式區 `https://giganexus.gigasolar.com.tw/netops/`;需求方登入(`netops-admin`),並回覆網通已重新 Commit PA-560 Syslog、GigaItApp 路由已發佈
- 只看畫面與 `GET /api/netops/*`;沒有執行任何寫入動作

## 2. 結果
通過 8、失敗 1、未驗 3。

| 項目 | 結果 | 實測 |
| --- | --- | --- |
| 新路由發佈 | 通過 | vpn-groups、consistency、usage-audit、directory-status、health-checks、permission-review 皆 200 |
| PA 流量恢復 | 通過 | 09:53:38 收集器 `ok`;Syslog 最後 09:53:12,traffic 最新 09:53:46;dropped / rejected / malformed 0 |
| VPN 群組對應 PA 規則 | 通過 | gsmc 25 / 26;未對到 `VPN-GSMC-Certone_FileServer`(2 人) |
| V6 | 通過 | 授權群組 24;未使用 243、從未命中 16、Deny 39;原始流量保留 30 天 |
| V7 | 通過 | 無啟用規則 1、說明不符 5、停用規則仍有成員 0;Group Mapping 兩組(27、11 筆) |
| 健康檢查「說明欄疑似含密碼」 | 通過 | 4 筆(APEX、SOLAR-S、4000、LYNCUSER5) |
| 姓名部門來源 | 通過 | 534 人:NaNa 445、AD 無部門 79、無來源 10 |
| 熱力圖星期列日期 | 通過 | 7 天期間顯示「週六 12/12」等 |
| 網域物件 OU 樹 | **失敗** | 見 §3 |
| 立即同步倒數、事件單時間 | 未驗 | 屬寫入動作;測試區已通過 |
| 權限盤點 ④ 事件單按鈕 | 未驗 | 正式區目前 ④ 0 筆 |

## 3. 失敗項目
**OU 樹超出卡片邊框**(需求方回報):捲動 OU 樹時,玻璃邊框跟著內容上移,看起來清單超出卡片。

## 4. 可能問題
- 原因:`frontend/src/pages/ad/Objects.vue` 的 `.ou-pane` 讓卡片本身捲動,`.glass-edge::before`(`ui/styles/base.css`)隨內容移動。
- 重現:AD 網域 › 網域物件,捲動左側 OU 樹。只影響外觀。
- VPN 總覽顯示「缺漏 1 天」(12-08,正式區紀錄自 12-09 起),② 逾 90 天未使用僅供參考。

## 5. 建議的處理項目
1. 合併 `fix/ad-ou-tree-overflow`,下次上架帶到正式區。
2. 網通確認 `VPN-GSMC-Certone_FileServer` 沒有 PA 規則、`vpn-gsmc-mail release` 在 AD 找不到。

## 6. 補記:OU 樹修正上架
- `main` `f2cab6f`(MR !313),pipeline 1724:build-prod、deploy-prod 成功。
- 需求方在正式區畫面測試通過;Claude 唯讀確認卡片不捲動、內層捲動,10:45 收集器 `ok`、dropped / rejected / malformed 0。
- §2 的「網域物件 OU 樹」失敗項目結案。
