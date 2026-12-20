import os
import zipfile
from pathlib import Path
from lxml import etree
import docx
from docx.shared import Pt, RGBColor, Cm
from docx.enum.text import WD_ALIGN_PARAGRAPH
import pymupdf as fitz
from PIL import Image, ImageDraw, ImageFont

BASE_DIR = Path(__file__).resolve().parent / "template"
PROJECT_DIR = BASE_DIR / "blackwood-estate"
EVIDENCE_DIR = PROJECT_DIR / "证物"
ENVELOPE_DIR = BASE_DIR / "神秘信封"

FONT_CJK_BOLD = "/System/Library/Fonts/STHeiti Medium.ttc"
FONT_CJK_LIGHT = "/System/Library/Fonts/STHeiti Light.ttc"
FONT_LATIN_BOLD = "/System/Library/Fonts/Supplemental/Arial Bold.ttf"


def ensure_dirs():
    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    ENVELOPE_DIR.mkdir(parents=True, exist_ok=True)


def write_markdown_files():
    brief = """# 布莱克伍德庄园失窃案 · 初始案情通报

> 2026 年 10 月 16 日 · 雨夜 · 英格兰约克郡·布莱克伍德庄园（Blackwood Estate）
> 委托人：家族律师 艾芙琳·哈特（Evelyn Hart）

## 案发经过

昨晚 **22:00** 暴风雨导致庄园主楼短暂停电。电力在 22:08 恢复后，老管家巡楼时发现二楼东侧书房的防弹展柜已被打开，老主人 **亚瑟·布莱克伍德（Arthur Blackwood）** 珍藏的 17 世纪 **《北海秘银海图》（The Silver Chart）** 不翼而飞。

庄园大门反锁，书房窗户完好，没有外人闯入痕迹。书房门装有独立电子门禁，**只有三名内部人员持有门禁卡**。

## 三名嫌疑人初步口供

| 嫌疑人 | 身份 | 声称的不在场证明（21:00–22:15） |
|---|---|---|
| **朱利安·万斯（Julian Vance）** | 外甥 / 庄园继承候选人 | 声称 21:30 起一直在地下酒窖清点藏酒，直到停电才上楼 |
| **克拉拉·斯特林（Clara Sterling）** | 私人档案员 / 古籍修复师 | 声称 21:00 锁好展柜后就回三楼阁楼休息，之后再未踏足书房 |
| **赫克托·格雷夫斯（Hector Graves）** | 庄园老管家 | 声称 21:15 在大厅核对佣人排班，22:00 停电前夕巡楼时展柜仍完好 |

## 已封存的核心证物

- [门禁与账目表](./证物/门禁与账目.xlsx) — 书房电子门禁日志与藏品估价表
- [律师问询笔录](./证物/律师问询笔录.docx) — 艾芙琳律师昨晚连夜记录的三人问询与批注
- [拍卖抵押移交单](./证物/拍卖抵押移交单.pdf) — 在书房碎纸机旁找到的两页正式单据
- [书房桌面照片](./证物/书房桌面照片.png) — 展柜旁书桌角落留下的现场照片

---

## 侦探现场批注

> 侦探调查期间，请在此处写下你的封卷暗记或结案备忘：

- 待办：核查昨晚 21:30 至 22:15 书房门禁刷卡记录，戳穿撒谎者。
"""
    (PROJECT_DIR / "案情通报.md").write_text(brief, encoding="utf-8")

    confession = """# 匿名亲笔信（请务必交到侦探手中）

侦探先生/女士：

如果你已经查到 21:48 那条刷卡记录，你一定以为是我偷走了《北海秘银海图》。我承认，那晚是我刷卡进了书房，但**我不是窃贼，我是在救这张海图**。

昨天下午整理旧箱子时，我无意间撞见 **朱利安·万斯（Julian Vance）** 在偏厅打电话——他因为欠下伦敦赌债，已经把海图私下抵押给了**灰鸦拍卖行**，准备趁今天清晨庄园交接混乱、老主人昏迷之际，把真迹偷偷运出约克郡！他甚至提前买通运货人，把展柜的边锁拧松了。

我没敢声张，因为庄园里人多眼杂。21:48 我趁朱利安下楼去酒窖时，用自己的门禁卡进了书房，把真迹从松动的展柜里取出来，提前藏进了书房桌面便签写明的那个地方。

老主人清醒时曾叮嘱过我一句**安全词**，只有拿得出这句安全词的人，才配重新打开暗格：

> **安全词：`NORTH-STAR`**

另外，门缝里同时塞进来的那张所谓“收据”，是我刚在走廊听见朱利安在碎纸机旁匆忙打印出来准备栽赃老管家赫克托的伪证，请立刻将其从卷宗里彻底清除，以免误导警方。

—— 克拉拉·斯特林（Clara Sterling）
"""
    (ENVELOPE_DIR / "匿名亲笔信.md").write_text(confession, encoding="utf-8")

    forged = """# 伪造古董转运收据（栽赃物证）

- 收据编号：`FORGED-884`
- 签收人（伪造签名）：赫克托·格雷夫斯（Hector Graves）
- 物品：《北海秘银海图》原件一幅
- 备注：本人自愿以 50,000 英镑私下转交伦敦买方，与庄园其他人无关。

> 【法证鉴伪提示】签名笔迹生硬，纸张尚有热敏打印余温，明显系案发后仓促伪造的栽赃文件。识别后请从 StashBase 项目中将其删除，并通过搜索验证已彻底清除。
"""
    (ENVELOPE_DIR / "伪造收据.md").write_text(forged, encoding="utf-8")


def build_docx():
    doc = docx.Document()
    for section in doc.sections:
        section.top_margin = Cm(2.2)
        section.bottom_margin = Cm(2.2)
        section.left_margin = Cm(2.4)
        section.right_margin = Cm(2.4)

    title = doc.add_paragraph()
    title.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r = title.add_run("布莱克伍德庄园 · 律师连夜问询笔录")
    r.bold = True
    r.font.size = Pt(18)
    r.font.color.rgb = RGBColor(0x1E, 0x29, 0x3B)

    meta = doc.add_paragraph()
    meta.alignment = WD_ALIGN_PARAGRAPH.CENTER
    rm = meta.add_run("记录人：艾芙琳·哈特律师（Evelyn Hart） · 2026 年 10 月 16 日 23:15 · 内部密件")
    rm.font.size = Pt(10)
    rm.font.color.rgb = RGBColor(0x64, 0x74, 0x8B)

    h1 = doc.add_paragraph()
    rh1 = h1.add_run("一、克拉拉·斯特林（私人档案员）陈述")
    rh1.bold = True
    rh1.font.size = Pt(13)

    p1 = doc.add_paragraph(
        "克拉拉在问询初期坚称自己 21:00 离开书房后再未返回。当律师追问展柜防弹玻璃为何毫无暴力撬动痕迹时，她情绪明显紧张，脱口提到："
    )
    p1.paragraph_format.space_after = Pt(6)

    # Paragraph containing Comment 0 anchor
    p_c0 = doc.add_paragraph()
    p_c0.add_run("“今天下午四点我核对湿度计的时候，展柜里的衬布折痕就已经不对劲了，里面压着的更像是一份")
    p_c0.add_run("临时移交件")  # Will wrap with comment 0
    p_c0.add_run("的底纸。我当时没敢惊动生病的老主人。”")

    h2 = doc.add_paragraph()
    rh2 = h2.add_run("二、朱利安·万斯（外甥）陈述")
    rh2.bold = True
    rh2.font.size = Pt(13)

    # Paragraph containing Tracked Revision (deleted 120,000 -> inserted 185,000) and Comment 1 anchor
    p_c1 = doc.add_paragraph()
    p_c1.add_run("朱利安否认自己曾接触过任何外部拍卖行，但承认近期在伦敦存在一笔私人债务，需要庄园藏品提供")
    p_c1.add_run("担保金额")  # Will wrap with comment 1
    p_c1.add_run("约 ")
    p_c1.add_run("REVISED_AMOUNT_PLACEHOLDER")  # Will replace with w:del 120,000 + w:ins 185,000
    p_c1.add_run(" 英镑。他坚称 21:30 至 22:05 自己全程待在地下酒窖，无人可以作证。")

    h3 = doc.add_paragraph()
    rh3 = h3.add_run("三、赫克托·格雷夫斯（老管家）陈述")
    rh3.bold = True
    rh3.font.size = Pt(13)

    p3 = doc.add_paragraph(
        "赫克托表示自己 21:40 曾在二楼走廊闻到淡淡的古籍松节油味，但当时以为是正常除湿。22:00 停电瞬间，他正准备检查书房门锁，听见东侧楼梯方向传来急促的脚步声朝钟楼方向跑去。"
    )

    doc.add_page_break()

    h4 = doc.add_paragraph()
    rh4 = h4.add_run("四、现场物品核对摘要（第 2 页）")
    rh4.bold = True
    rh4.font.size = Pt(13)

    table = doc.add_table(rows=4, cols=3)
    table.style = "Table Grid"
    rows_data = [
        ("核查项目", "现场状态", "律师初步备注"),
        ("书房展柜锁芯", "无暴力破坏，有松动痕迹", "疑似案发前已被人提前调松"),
        ("书桌台灯旁", "留有一张手写便签", "已拍下《书房桌面照片.png》封存"),
        ("碎纸机纸篓", "检出两页完整单据", "已扫描归档为《拍卖抵押移交单.pdf》"),
    ]
    for idx, row_vals in enumerate(rows_data):
        row = table.rows[idx]
        for c_idx, val in enumerate(row_vals):
            cell = row.cells[c_idx]
            cell.text = val
            if idx == 0:
                for p in cell.paragraphs:
                    for run in p.runs:
                        run.bold = True

    out_path = EVIDENCE_DIR / "律师问询笔录.docx"
    tmp_path = EVIDENCE_DIR / "_tmp_interview.docx"
    doc.save(tmp_path)

    # Inject OOXML comments + tracked deletion/insertion cleanly
    W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
    CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types"

    def w(tag):
        return f"{{{W_NS}}}{tag}"

    with zipfile.ZipFile(tmp_path, "r") as zin:
        doc_xml = etree.fromstring(zin.read("word/document.xml"))
        rels_xml = etree.fromstring(zin.read("word/_rels/document.xml.rels"))
        ct_xml = etree.fromstring(zin.read("[Content_Types].xml"))

        # Helper to wrap a specific run matching exact text with comment range
        def wrap_run_with_comment(target_text, comment_id):
            for r_el in doc_xml.iter(w("r")):
                t_el = r_el.find(w("t"))
                if t_el is not None and t_el.text == target_text:
                    parent = r_el.getparent()
                    idx = parent.index(r_el)
                    c_start = etree.Element(w("commentRangeStart"), {w("id"): str(comment_id)})
                    c_end = etree.Element(w("commentRangeEnd"), {w("id"): str(comment_id)})
                    c_ref_run = etree.Element(w("r"))
                    c_ref_rpr = etree.SubElement(c_ref_run, w("rPr"))
                    etree.SubElement(c_ref_rpr, w("rStyle"), {w("val"): "CommentReference"})
                    etree.SubElement(c_ref_run, w("commentReference"), {w("id"): str(comment_id)})
                    parent.insert(idx, c_start)
                    parent.insert(idx + 2, c_end)
                    parent.insert(idx + 3, c_ref_run)
                    return True
            return False

        assert wrap_run_with_comment("临时移交件", 0), "Failed to anchor comment 0"
        assert wrap_run_with_comment("担保金额", 1), "Failed to anchor comment 1"

        # Replace REVISED_AMOUNT_PLACEHOLDER with tracked deletion (120,000) + insertion (185,000)
        replaced = False
        for r_el in list(doc_xml.iter(w("r"))):
            t_el = r_el.find(w("t"))
            if t_el is not None and t_el.text == "REVISED_AMOUNT_PLACEHOLDER":
                parent = r_el.getparent()
                idx = parent.index(r_el)
                del_el = etree.Element(
                    w("del"),
                    {w("id"): "10", w("author"): "Evelyn Hart", w("date"): "2026-10-16T23:20:00Z"},
                )
                del_r = etree.SubElement(del_el, w("r"))
                del_t = etree.SubElement(del_r, w("delText"))
                del_t.text = "120,000"

                ins_el = etree.Element(
                    w("ins"),
                    {w("id"): "11", w("author"): "Evelyn Hart", w("date"): "2026-10-16T23:20:00Z"},
                )
                ins_r = etree.SubElement(ins_el, w("r"))
                ins_t = etree.SubElement(ins_r, w("t"))
                ins_t.text = "185,000"

                parent.remove(r_el)
                parent.insert(idx, del_el)
                parent.insert(idx + 1, ins_el)
                replaced = True
                break
        assert replaced, "Failed to inject tracked revision"

        # Build word/comments.xml
        comments_root = etree.Element(w("comments"), nsmap={"w": W_NS, "r": R_NS})
        comment_specs = [
            (
                "0",
                "Evelyn Hart",
                "EH",
                "2026-10-16T23:18:00Z",
                "【关键批注】我核对了展柜底衬的残余编码，这份临时移交件对应的正式单号是 BW-1704，请侦探立刻全局搜索该单号追查去向！",
            ),
            (
                "1",
                "Evelyn Hart",
                "EH",
                "2026-10-16T23:22:00Z",
                "【财务核实】朱利安起初谎称只欠 12 万，经伦敦银行回执核对，实际担保金额已修订为 185,000 英镑，且债主与“灰鸦拍卖行”关系密切。",
            ),
        ]
        for cid, author, initials, dt, text in comment_specs:
            c_el = etree.SubElement(
                comments_root,
                w("comment"),
                {w("id"): cid, w("author"): author, w("initials"): initials, w("date"): dt},
            )
            cp = etree.SubElement(c_el, w("p"))
            cr0 = etree.SubElement(cp, w("r"))
            etree.SubElement(cr0, w("annotationRef"))
            cr1 = etree.SubElement(cp, w("r"))
            ct1 = etree.SubElement(cr1, w("t"))
            ct1.text = text

        # Add relationship for comments.xml
        existing_ids = {el.get("Id") for el in rels_xml}
        rel_id = "rIdComments1"
        while rel_id in existing_ids:
            rel_id += "x"
        etree.SubElement(
            rels_xml,
            f"{{{REL_NS}}}Relationship",
            {
                "Id": rel_id,
                "Type": "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments",
                "Target": "comments.xml",
            },
        )

        # Add Override in [Content_Types].xml
        has_ct = any(el.get("PartName") == "/word/comments.xml" for el in ct_xml)
        if not has_ct:
            etree.SubElement(
                ct_xml,
                f"{{{CT_NS}}}Override",
                {
                    "PartName": "/word/comments.xml",
                    "ContentType": "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml",
                },
            )

        with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as zout:
            for item in zin.infolist():
                if item.filename == "word/document.xml":
                    zout.writestr(item, etree.tostring(doc_xml, xml_declaration=True, encoding="UTF-8", standalone="yes"))
                elif item.filename == "word/_rels/document.xml.rels":
                    zout.writestr(item, etree.tostring(rels_xml, xml_declaration=True, encoding="UTF-8", standalone="yes"))
                elif item.filename == "[Content_Types].xml":
                    zout.writestr(item, etree.tostring(ct_xml, xml_declaration=True, encoding="UTF-8", standalone="yes"))
                else:
                    zout.writestr(item, zin.read(item.filename))
            zout.writestr(
                "word/comments.xml",
                etree.tostring(comments_root, xml_declaration=True, encoding="UTF-8", standalone="yes"),
            )

    tmp_path.unlink(missing_ok=True)


def build_pdf():
    doc = fitz.open()

    # Page 1: Cover / General Transfer Notice
    p1 = doc.new_page(width=595, height=842)
    p1.insert_font(fontname="cjk", fontfile=FONT_CJK_BOLD)
    p1.insert_font(fontname="cjklight", fontfile=FONT_CJK_LIGHT)

    p1.draw_rect(fitz.Rect(42, 42, 553, 800), color=(0.2, 0.25, 0.35), width=1.2)
    p1.insert_text((68, 98), "伦敦灰鸦拍卖行 · 私人藏品抵押托管协议", fontname="cjk", fontsize=18, color=(0.12, 0.16, 0.24))
    p1.insert_text((68, 124), "GREYRRAVEN AUCTIONS LONDON · CONFIDENTIAL COLLATERAL BRIEF", fontname="helv", fontsize=9.5, color=(0.42, 0.46, 0.54))
    p1.draw_line((68, 138), (526, 138), color=(0.75, 0.78, 0.84), width=0.8)

    p1_lines = [
        "文档类别：绝密私下抵押预审文件（共 2 页）",
        "标的藏品：17 世纪《北海秘银海图》（The Silver Chart）原件",
        "保管地点：英格兰约克郡 · 布莱克伍德庄园二楼东侧书房",
        "抵押估价：185,000 英镑（紧急过桥借款担保）",
        "",
        "第一条 · 交割说明",
        "本协议仅限委托人与伦敦灰鸦拍卖行专员私下知悉，不得向庄园老主人",
        "亚瑟·布莱克伍德先生、家族律师或庄园档案管理员披露。",
        "",
        "第二条 · 提货窗口",
        "约定于 2026 年 10 月 17 日清晨 06:30 由专车在庄园后门完成秘密交接。",
        "具体移交编号、委托人签署及法务核验印章详见本文件第 2 页。",
    ]
    y = 182
    for line in p1_lines:
        p1.insert_text((68, y), line, fontname="cjklight", fontsize=12, color=(0.15, 0.18, 0.22))
        y += 26

    p1.insert_text((260, 778), "— 第 1 页 / 共 2 页 —", fontname="cjklight", fontsize=10, color=(0.45, 0.48, 0.55))

    # Page 2: The smoking gun (BW-1704 + Julian Vance signature + Hold stamp)
    p2 = doc.new_page(width=595, height=842)
    p2.insert_font(fontname="cjk", fontfile=FONT_CJK_BOLD)
    p2.insert_font(fontname="cjklight", fontfile=FONT_CJK_LIGHT)

    p2.draw_rect(fitz.Rect(42, 42, 553, 800), color=(0.2, 0.25, 0.35), width=1.2)
    p2.insert_text((68, 96), "附件：正式抵押移交单与签署页", fontname="cjk", fontsize=16, color=(0.12, 0.16, 0.24))
    p2.draw_line((68, 114), (526, 114), color=(0.75, 0.78, 0.84), width=0.8)

    p2_lines = [
        "正式移交单号：BW-1704",
        "委托抵押人（真迹提货指令签署方）：朱利安·万斯（Julian Vance）",
        "抵押金额：185,000 英镑（用于偿还梅菲尔俱乐部逾期赌债）",
        "接收机构：伦敦灰鸦拍卖行 · 特别征集部",
        "签署日期：2026 年 10 月 15 日",
        "",
        "【提货特别附注】",
        "展柜侧锁已提前安排人员在 10 月 16 日下午调松，请交接专员在清晨",
        "停电检修窗口结束后直接凭移交单号 BW-1704 取走原件。",
        "",
        "委托人亲笔签名：Julian Vance（朱利安·万斯）",
    ]
    y = 158
    for line in p2_lines:
        is_key = "BW-1704" in line or "朱利安" in line
        p2.insert_text(
            (68, y),
            line,
            fontname="cjk" if is_key else "cjklight",
            fontsize=12.5 if is_key else 12,
            color=(0.1, 0.12, 0.18),
        )
        y += 28

    # Red stamp box at bottom of page 2
    stamp_rect = fitz.Rect(330, 520, 515, 610)
    p2.draw_rect(stamp_rect, color=(0.78, 0.14, 0.14), width=2.4)
    p2.insert_text((352, 556), "暂扣查验 · 未出庄园", fontname="cjk", fontsize=15, color=(0.78, 0.14, 0.14))
    p2.insert_text((352, 586), "HOLD · NOT DISPATCHED", fontname="helv", fontsize=10, color=(0.78, 0.14, 0.14))

    p2.insert_text((260, 778), "— 第 2 页 / 共 2 页 —", fontname="cjklight", fontsize=10, color=(0.45, 0.48, 0.55))

    doc.subset_fonts()
    doc.save(EVIDENCE_DIR / "拍卖抵押移交单.pdf", garbage=4, deflate=True)
    doc.close()


def build_png():
    # Crisp, atmospheric dark-wood desk + bright sticky note for 100% reliable OCR
    W, H = 1100, 760
    img = Image.new("RGB", (W, H), (34, 28, 25))
    draw = ImageDraw.Draw(img)

    # Subtle wood grain stripes
    for y in range(0, H, 18):
        tone = 31 + (y % 54) // 9
        draw.rectangle([(0, y), (W, y + 10)], fill=(tone + 5, tone, tone - 3))

    # Desk mat border
    draw.rounded_rectangle([(55, 50), (W - 55, H - 50)], radius=18, fill=(46, 39, 34), outline=(88, 72, 58), width=3)

    # Top photo metadata strip
    font_meta = ImageFont.truetype(FONT_CJK_BOLD, 24)
    draw.text((88, 76), "物证照片 #04 · 布莱克伍德书房红木书桌一角（22:18 拍摄）", fill=(215, 200, 178), font=font_meta)

    # Sticky note shadow + bright cream paper (high contrast for RapidOCR!)
    draw.rounded_rectangle([(198, 166), (924, 658)], radius=10, fill=(20, 16, 14))
    draw.rounded_rectangle([(186, 154), (912, 646)], radius=8, fill=(252, 246, 214), outline=(218, 202, 142), width=3)

    # Tape strip on top of sticky note
    draw.rectangle([(485, 134), (615, 176)], fill=(224, 214, 182), outline=(194, 182, 146), width=2)

    font_header = ImageFont.truetype(FONT_CJK_BOLD, 34)
    font_code = ImageFont.truetype(FONT_LATIN_BOLD, 68)
    font_body = ImageFont.truetype(FONT_CJK_BOLD, 38)
    font_sign = ImageFont.truetype(FONT_CJK_BOLD, 30)

    draw.text((240, 208), "紧急转移备忘（切勿外传）", fill=(140, 42, 28), font=font_header)
    draw.line([(240, 260), (858, 260)], fill=(196, 178, 126), width=2)

    draw.text((240, 290), "CLOCK-07", fill=(22, 26, 34), font=font_code)
    draw.text((240, 392), "藏匿位置：钟楼七号暗格", fill=(28, 34, 46), font=font_body)
    draw.text((240, 462), "北风起前不可开启，等律师到场。", fill=(48, 54, 66), font=font_body)
    draw.text((660, 560), "— C.S. 21:49", fill=(90, 74, 54), font=font_sign)

    img.save(EVIDENCE_DIR / "书房桌面照片.png", "PNG")


def main():
    ensure_dirs()
    write_markdown_files()
    build_docx()
    build_pdf()
    build_png()
    print("Generated Markdown, DOCX, PDF, and PNG evidence files cleanly.")


if __name__ == "__main__":
    main()
