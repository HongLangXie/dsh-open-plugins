# -*- coding: utf-8 -*-
"""Markdown -> DOCX, the first leg of the md -> docx -> pdf route.

Why this file exists
--------------------
The second leg (`docx -> pdf`) is LibreOffice Kit, which is already shipped
with DSH. The first leg has no shipped converter, so this script is the one
piece of code the plugin carries itself. It deliberately depends on nothing
but `python-docx` (shipped in the DSH runtime) and the standard library.

What it handles
---------------
ATX headings, block quotes, bullet and numbered lists (source numbers are kept
as literal text), GFM tables, fenced code blocks, horizontal rules, HTML
comments, and the inline subset used by the design docs: **bold**, `code`,
[text](url) and *italic*.

Three pitfalls this file is written around (all hit for real on this machine)
----------------------------------------------------------------------------
1. Every run must set `w:eastAsia` on its `w:rFonts`. Setting only
   `run.font.name` leaves East Asian text on the default font and Chinese
   quietly falls back to something else. See `style_run` / `apply_base_font`.
2. A long table that spans pages repeats its header row only if the header row
   carries `w:tblHeader` (see `mark_table_row`). Without it the reader loses
   the column meaning on page 2.
3. `[text](y.md)` is NOT turned into a real hyperlink. A relative `.md` target
   is meaningless inside a PDF, so it is rendered as `text（y.md）` -- the
   reader still sees where the text came from.

Contract with the Node side
---------------------------
Exactly one JSON object is printed to stdout:

    {"ok": true, "outputPath": "...", "headings": 12, "tables": 3, ...}

or, on failure, `{"ok": false, "error": {"code": "...", "message": "..."}}`
with a non-zero exit code. The caller never has to parse human text.
"""
import argparse
import json
import os
import re
import sys

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt, RGBColor

DEFAULT_CJK_FONT = "Microsoft YaHei"
DEFAULT_MONO_FONT = "Consolas"

BODY_SIZE = 10.5
BODY_COLOR = "1A1A1A"
HEADING_COLORS = {1: "1F3864", 2: "1F3864", 3: "2E5496"}
HEADING_SIZES = {1: 20.0, 2: 15.0, 3: 12.5}
FALLBACK_HEADING_SIZE = 11.5

# Inline tokens: bold, code, link, italic -- in that order of precedence.
INLINE = re.compile(r"(\*\*.+?\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|\*[^*]+\*)")
HEADING = re.compile(r"^(#{1,6})\s+(.*)$")
BULLET = re.compile(r"^(\s*)([-*+])\s+(.*)$")
NUMBERED = re.compile(r"^(\s*)(\d+)\.\s+(.*)$")
RULE = re.compile(r"^-{3,}$")
TABLE_SEP = re.compile(r"^\|[\s:|-]+\|$")


class ConvertError(Exception):
    """A failure the caller should show verbatim, with a stable code."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def style_run(run, name, size=None, bold=None, italic=None, color=None):
    """Set a font on one run -- including `w:eastAsia` (pitfall 1)."""
    run.font.name = name
    rpr = run._element.get_or_add_rPr()
    rfonts = rpr.get_or_add_rFonts()
    for attr in ("w:ascii", "w:hAnsi", "w:eastAsia", "w:cs"):
        rfonts.set(qn(attr), name)
    if size is not None:
        run.font.size = Pt(size)
    if bold is not None:
        run.bold = bold
    if italic is not None:
        run.italic = italic
    if color is not None:
        run.font.color.rgb = RGBColor.from_string(color)


def apply_base_font(doc, cjk_font, mono_font):
    """Push the CJK font into the `Normal` style as well as every run."""
    normal = doc.styles["Normal"]
    normal.font.name = cjk_font
    normal.font.size = Pt(BODY_SIZE)
    normal.element.rPr.rFonts.set(qn("w:eastAsia"), cjk_font)
    return normal


def plain_text(text):
    """Strip inline markup, for the table of contents."""
    text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", text)
    text = text.replace("**", "").replace("`", "")
    return re.sub(r"\*([^*]+)\*", r"\1", text).strip()


def add_inline(paragraph, text, fonts, base_size=BODY_SIZE, base_color=BODY_COLOR):
    """Append `text` to `paragraph`, honouring the inline subset."""
    cjk_font, mono_font = fonts
    for part in INLINE.split(text):
        if not part:
            continue
        if part.startswith("**") and part.endswith("**") and len(part) > 4:
            style_run(paragraph.add_run(part[2:-2]), cjk_font, base_size,
                      bold=True, color="000000")
        elif part.startswith("`") and part.endswith("`") and len(part) > 2:
            style_run(paragraph.add_run(part[1:-1]), mono_font, base_size - 0.5,
                      color="A31515")
        elif part.startswith("[") and "](" in part:
            match = re.match(r"\[([^\]]+)\]\(([^)]+)\)", part)
            label, url = match.group(1), match.group(2)
            style_run(paragraph.add_run(label), cjk_font, base_size, color="0B5394")
            # Pitfall 3: a relative target is not a link any more once it is
            # inside a PDF, so show it next to the text instead of faking one.
            style_run(paragraph.add_run("（%s）" % url), cjk_font, base_size - 1.5,
                      color="808080")
        elif part.startswith("*") and part.endswith("*") and len(part) > 2:
            style_run(paragraph.add_run(part[1:-1]), cjk_font, base_size,
                      italic=True, color=base_color)
        else:
            style_run(paragraph.add_run(part), cjk_font, base_size, color=base_color)


def add_rule(doc):
    paragraph = doc.add_paragraph()
    paragraph.paragraph_format.space_before = Pt(2)
    paragraph.paragraph_format.space_after = Pt(6)
    borders = OxmlElement("w:pBdr")
    bottom = OxmlElement("w:bottom")
    bottom.set(qn("w:val"), "single")
    bottom.set(qn("w:sz"), "6")
    bottom.set(qn("w:space"), "1")
    bottom.set(qn("w:color"), "BFBFBF")
    borders.append(bottom)
    paragraph._p.get_or_add_pPr().append(borders)


def shade(paragraph, fill):
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill)
    paragraph._p.get_or_add_pPr().append(shd)


def mark_table_row(row, header=False):
    """`w:tblHeader` repeats the row on every page; `w:cantSplit` keeps it whole.

    Pitfall 2: without `w:tblHeader` a table that crosses a page break loses
    its header row, and the reader cannot tell what the columns mean.
    """
    tr_pr = row._tr.get_or_add_trPr()
    if header:
        repeat = OxmlElement("w:tblHeader")
        repeat.set(qn("w:val"), "true")
        tr_pr.append(repeat)
    cant_split = OxmlElement("w:cantSplit")
    tr_pr.append(cant_split)


def split_row(line):
    return [cell.strip() for cell in line.strip().strip("|").split("|")]


def is_separator(line):
    stripped = line.strip()
    return bool(TABLE_SEP.match(stripped)) and "-" in stripped


def add_table(doc, rows, fonts):
    width = max(len(row) for row in rows)
    table = doc.add_table(rows=len(rows), cols=width)
    table.style = "Table Grid"
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    for index, row in enumerate(rows):
        for column, cell_text in enumerate(row):
            cell = table.cell(index, column)
            paragraph = cell.paragraphs[0]
            paragraph.paragraph_format.space_before = Pt(2)
            paragraph.paragraph_format.space_after = Pt(2)
            add_inline(paragraph, cell_text, fonts, base_size=9.5)
            if index == 0:
                for run in paragraph.runs:
                    run.bold = True
        mark_table_row(table.rows[index], header=index == 0)
    return table


def add_toc(doc, headings, fonts):
    """A static list of headings.

    A real Word `TOC` field was measured on this machine and does NOT work:
    LibreOffice's headless convert leaves the field exactly as its cached
    result, so the PDF showed the placeholder text and no entries at all
    (evidence in 设计文档). Page numbers cannot be known before
    pagination either, so the TOC lists structure without page numbers.
    """
    title = doc.add_paragraph()
    title.paragraph_format.space_before = Pt(6)
    title.paragraph_format.space_after = Pt(6)
    style_run(title.add_run("目录"), fonts[0], 14, bold=True, color="1F3864")

    for level, text in headings:
        if level > 3:
            continue
        paragraph = doc.add_paragraph()
        paragraph.paragraph_format.left_indent = Inches(0.22 * (level - 1))
        paragraph.paragraph_format.space_after = Pt(2)
        add_inline(paragraph, text, fonts, base_size=10.5 if level == 1 else 9.5,
                   base_color="333333" if level == 1 else "595959")
    add_rule(doc)


def read_source(path):
    try:
        with open(path, encoding="utf-8-sig") as handle:
            return handle.read().replace("\r\n", "\n").replace("\r", "\n")
    except FileNotFoundError:
        raise ConvertError("input-missing", "找不到输入文件：%s" % path)
    except IsADirectoryError:
        raise ConvertError("input-not-file", "输入是一个目录，不是文件：%s" % path)
    except PermissionError:
        raise ConvertError("input-unreadable", "没有权限读取输入文件：%s" % path)
    except UnicodeDecodeError as error:
        raise ConvertError("input-not-utf8", "输入不是 UTF-8 文本：%s" % error)


def block_lines(lines, index):
    """Consume one fenced code block, returning (code_lines, next_index)."""
    code = []
    index += 1
    while index < len(lines) and not lines[index].strip().startswith("```"):
        code.append(lines[index])
        index += 1
    return code, index + 1


def convert(source, target, toc_enabled, title, cjk_font, mono_font):
    lines = read_source(source).split("\n")
    fonts = (cjk_font, mono_font)

    headings = []
    for line in lines:
        match = HEADING.match(line.strip())
        if match:
            headings.append((len(match.group(1)), plain_text(match.group(2))))

    doc = Document()
    section = doc.sections[0]
    section.left_margin = section.right_margin = Inches(0.85)
    apply_base_font(doc, cjk_font, mono_font)
    if title:
        doc.core_properties.title = title

    # Insert the TOC after the document's own first H1 when there is one;
    # otherwise (a document that starts straight into prose) put it on top.
    toc_after_first_h1 = any(level == 1 for level, _ in headings)
    toc_done = not (toc_enabled and headings)
    if toc_enabled and headings and not toc_after_first_h1:
        add_toc(doc, headings, fonts)
        toc_done = True

    counters = {"tables": 0, "codeBlocks": 0, "headings": 0}
    index = 0
    while index < len(lines):
        line = lines[index]
        stripped = line.strip()

        # GFM table
        if stripped.startswith("|") and index + 1 < len(lines) and is_separator(lines[index + 1]):
            rows = []
            while index < len(lines) and lines[index].strip().startswith("|"):
                if not is_separator(lines[index]):
                    rows.append(split_row(lines[index]))
                index += 1
            if rows:
                add_table(doc, rows, fonts)
                counters["tables"] += 1
            doc.add_paragraph()
            continue

        # Fenced code block
        if stripped.startswith("```"):
            code, index = block_lines(lines, index)
            for code_line in code:
                paragraph = doc.add_paragraph()
                paragraph.paragraph_format.space_after = Pt(0)
                paragraph.paragraph_format.left_indent = Inches(0.15)
                paragraph.paragraph_format.line_spacing = 1.0
                # Keep leading spaces visible inside the monospace block.
                text = code_line.replace("\t", "    ").replace(" ", "\u00a0")
                style_run(paragraph.add_run(text or "\u00a0"), mono_font, 9,
                          color="1F1F1F")
                shade(paragraph, "F2F2F2")
            counters["codeBlocks"] += 1
            doc.add_paragraph()
            continue

        if not stripped:
            index += 1
            continue

        # HTML comment (single line)
        if stripped.startswith("<!--") and stripped.endswith("-->"):
            index += 1
            continue

        if RULE.match(stripped):
            add_rule(doc)
            index += 1
            continue

        heading = HEADING.match(stripped)
        if heading:
            level = len(heading.group(1))
            paragraph = doc.add_paragraph()
            paragraph.paragraph_format.space_before = Pt(12 if level <= 2 else 9)
            paragraph.paragraph_format.space_after = Pt(5)
            paragraph.paragraph_format.keep_with_next = True
            add_inline(paragraph, heading.group(2), fonts,
                       base_size=HEADING_SIZES.get(level, FALLBACK_HEADING_SIZE))
            color = HEADING_COLORS.get(level, "2E5496")
            for run in paragraph.runs:
                run.bold = True
                run.font.color.rgb = RGBColor.from_string(color)
            counters["headings"] += 1
            index += 1
            if toc_enabled and not toc_done and level == 1:
                add_toc(doc, headings, fonts)
                toc_done = True
            continue

        if stripped.startswith(">"):
            paragraph = doc.add_paragraph()
            paragraph.paragraph_format.left_indent = Inches(0.28)
            paragraph.paragraph_format.space_after = Pt(3)
            add_inline(paragraph, stripped.lstrip("> ").strip(), fonts,
                       base_color="5A5A5A")
            for run in paragraph.runs:
                run.italic = True
            index += 1
            continue

        bullet = BULLET.match(line)
        if bullet:
            indent = len(bullet.group(1)) // 2
            paragraph = doc.add_paragraph()
            paragraph.paragraph_format.left_indent = Inches(0.3 + 0.28 * indent)
            paragraph.paragraph_format.first_line_indent = Inches(-0.18)
            paragraph.paragraph_format.space_after = Pt(3)
            add_inline(paragraph, "\u2022 " + bullet.group(3), fonts)
            index += 1
            continue

        numbered = NUMBERED.match(line)
        if numbered:
            indent = len(numbered.group(1)) // 2
            paragraph = doc.add_paragraph()
            paragraph.paragraph_format.left_indent = Inches(0.3 + 0.28 * indent)
            paragraph.paragraph_format.first_line_indent = Inches(-0.22)
            paragraph.paragraph_format.space_after = Pt(3)
            add_inline(paragraph, "%s. %s" % (numbered.group(2), numbered.group(3)), fonts)
            index += 1
            continue

        paragraph = doc.add_paragraph()
        paragraph.paragraph_format.space_after = Pt(4)
        paragraph.alignment = WD_ALIGN_PARAGRAPH.LEFT
        add_inline(paragraph, stripped, fonts)
        index += 1

    try:
        doc.save(target)
    except PermissionError:
        raise ConvertError("output-unwritable", "没有权限写入输出文件：%s" % target)
    except OSError as error:
        raise ConvertError("output-failed", "写 DOCX 失败：%s" % error)

    return {
        "outputPath": os.path.abspath(target),
        "headings": counters["headings"],
        "tables": counters["tables"],
        "codeBlocks": counters["codeBlocks"],
        "toc": bool(toc_enabled and headings),
        "paragraphs": len(doc.paragraphs),
    }


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Markdown -> DOCX (md-to-pdf leg 1)")
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--toc", action="store_true")
    parser.add_argument("--title", default="")
    parser.add_argument("--cjk-font", default=DEFAULT_CJK_FONT)
    parser.add_argument("--mono-font", default=DEFAULT_MONO_FONT)
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv if argv is not None else sys.argv[1:])
    try:
        result = convert(args.input, args.output, args.toc, args.title,
                         args.cjk_font, args.mono_font)
    except ConvertError as error:
        print(json.dumps({"ok": False, "error": {"code": error.code,
                                                 "message": error.message}}))
        return 1
    except Exception as error:  # noqa: BLE001 - reported as a structured failure
        print(json.dumps({"ok": False, "error": {"code": "convert-failed",
                                                 "message": "%s: %s"
                                                 % (type(error).__name__, error)}}))
        return 1
    print(json.dumps(dict(result, ok=True)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
