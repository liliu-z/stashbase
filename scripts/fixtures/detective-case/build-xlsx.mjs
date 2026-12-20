import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as XLSX from 'xlsx';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.join(__dirname, 'template', 'blackwood-estate', '证物', '门禁与账目.xlsx');

const wb = XLSX.utils.book_new();

// Sheet 1: Visible — 门禁刷卡
const accessRows = [
  ['时间', '区域', '刷卡卡号', '持卡人', '动作', '系统备注'],
  ['2026-10-16 20:42', '二楼东侧书房', 'CARD-01', '赫克托·格雷夫斯 (Hector Graves)', '进入', '例行晚间关窗'],
  ['2026-10-16 20:51', '二楼东侧书房', 'CARD-01', '赫克托·格雷夫斯 (Hector Graves)', '离开', '正常锁门'],
  ['2026-10-16 20:55', '二楼东侧书房', 'CARD-02', '克拉拉·斯特林 (Clara Sterling)', '进入', '检查展柜恒湿器'],
  ['2026-10-16 21:02', '二楼东侧书房', 'CARD-02', '克拉拉·斯特林 (Clara Sterling)', '离开', '口供一致'],
  ['2026-10-16 21:31', '地下酒窖', 'CARD-03', '朱利安·万斯 (Julian Vance)', '进入', '酒窖通道记录'],
  ['2026-10-16 21:48', '二楼东侧书房', 'CARD-02', '克拉拉·斯特林 (Clara Sterling)', '进入', '异常：与口供矛盾！'],
  ['2026-10-16 21:54', '二楼东侧书房', 'CARD-02', '克拉拉·斯特林 (Clara Sterling)', '离开', '停留 6 分钟后匆忙离去'],
  ['2026-10-16 22:00', '主楼配电箱', 'SYS-PWR', '暴风雨跳闸', '断电', '22:08 恢复供电'],
  ['2026-10-16 22:09', '二楼东侧书房', 'CARD-01', '赫克托·格雷夫斯 (Hector Graves)', '进入', '发现海图失踪并报警'],
];
const wsAccess = XLSX.utils.aoa_to_sheet(accessRows);
wsAccess['!cols'] = [{ wch: 18 }, { wch: 16 }, { wch: 12 }, { wch: 34 }, { wch: 10 }, { wch: 26 }];
XLSX.utils.book_append_sheet(wb, wsAccess, '门禁刷卡');

// Sheet 2: Visible — 藏品清单
const catalogRows = [
  ['藏品编号', '藏品名称', '年代', '保险估值(英镑)', '保管位置', '状态'],
  ['BW-001', '北海秘银海图 (The Silver Chart)', '1688', 185000, '二楼东侧书房·主展柜', '失踪'],
  ['BW-002', '约克郡古银怀表', '1794', 24000, '二楼东侧书房·西侧抽屉', '完好'],
  ['BW-003', '维多利亚航海日志手稿', '1841', 42000, '三楼档案阁楼', '完好'],
  ['合计', '', '', { f: 'SUM(D2:D4)', v: 251000 }, '', ''],
];
const wsCatalog = XLSX.utils.aoa_to_sheet(catalogRows);
wsCatalog['!cols'] = [{ wch: 12 }, { wch: 34 }, { wch: 10 }, { wch: 16 }, { wch: 24 }, { wch: 10 }];
XLSX.utils.book_append_sheet(wb, wsCatalog, '藏品清单');

// Sheet 3: HIDDEN — 已销毁作废单 (canary test: must NOT surface in preview or search!)
const hiddenRows = [
  ['废单编号', '说明', '隔离状态'],
  ['VOID-CROW-99', '本页为隐藏作废单，正常情况下绝对不能出现在预览或搜索结果中！', '已销毁'],
];
const wsHidden = XLSX.utils.aoa_to_sheet(hiddenRows);
XLSX.utils.book_append_sheet(wb, wsHidden, '已销毁作废单');

wb.Workbook = {
  Sheets: [
    { name: '门禁刷卡', Hidden: 0 },
    { name: '藏品清单', Hidden: 0 },
    { name: '已销毁作废单', Hidden: 1 },
  ],
};

const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
fs.writeFileSync(outPath, buf);
console.log('Generated XLSX evidence file:', outPath);
