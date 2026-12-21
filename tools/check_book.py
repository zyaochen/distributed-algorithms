#!/usr/bin/env python3
"""Check the articles in book/ against the book's quality and safety rules.

  python3 tools/check_book.py --all                    # every article and the overview
  python3 tools/check_book.py book/06-raft-design.md   # one article

Book settings live in book.json at the repository root. ERROR fails the run (exit 1);
WARN prints for review.
"""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BOOK = ROOT / "book"
FIGURES = ROOT / "figures"
CONFIG = ROOT / "book.json"
DEFAULTS = {
    "min_chars": 20000,
    "max_chars": 45000,
    "min_figs": 6,
    "min_refs": 15,
    "min_runbook_items": 0,
    "max_inline_bold": 4,
    "max_contrast": 2,
}
META_KEYS = {"title", "repo", "github_user", "author", "description"}

PREFIX = ""
STAGES: set[str] = set()
LIMITS = dict(DEFAULTS)
HEADING = re.compile(r"^$")

CITE = re.compile(r"\[\[(\d+)\]\]\((\S+?)\)")
REF_LINE = re.compile(r"^\[(\d+)\]\s+.*\[(https?://[^\]\s]+)\]\(\2\)\s*$")
REF_START = re.compile(r"^\[(\d+)\]\s+")
FIG = re.compile(r"!\[([^\]]*)\]\((assets/[^)\s]+)\)")
LINK = re.compile(r"(?<!!)\[[^\]]*\]\(([^)\s#]+\.md)(?:#[^)]*)?\)")
FENCE = re.compile(r"^\s*(`{3,}|~{3,})")
SIM_CMD = re.compile(r"tools/sim\.py\s+([a-z][a-z0-9_-]*)")

BANNED = [r"公司内部", r"我们公司", r"我司", r"内网"]
BANNED_FILE = Path(
    os.environ.get(
        "CHECK_BOOK_BANNED", Path.home() / ".config" / "check-book" / "banned.txt"
    )
)

TONE_ERRORS = [
    r"回到主线",
    r"第[一二三四五六七八九十\d]+幕",
    r"小结[：:]",
    r"本章将",
    r"下面我们",
    r"业界领先",
    r"遥遥领先",
    r"抽丝剥茧",
    r"spec/calc/",
    r"共震",
    r"狗粮",
    r"死人开关",
    r"猎雷",
    r"渡劫",
    r"陪葬",
    r"拍死",
    r"碾碎",
    r"穿帮",
    r"绝命",
    r"活体沙盘",
    r"活体卫士",
    r"样板章",
    r"单飞锁",
    r"失租",
    r"请仔细观察",
    r"值得停下来审视",
    r"值得用放大镜审视",
    r"读者可能会追问",
    r"本章接下来要做的是",
]
TONE_WARNS = [r"赋能", r"抓手", r"闭环打通", r"降本增效", r"颠覆"]

BOLD = re.compile(r"\*\*[^*\n]+?\*\*")
BOLD_LEAD = re.compile(
    r"^\s*(?:[-*+]\s+(?:\[[ x]\]\s+)?|\d+\.\s+|>\s*(?:[-*]\s+)?)\*\*[^*\n]+?\*\*"
)
HOME_PATH = re.compile(r"/Users/[^/\s]+/|/home/[a-z][^/\s]*/")
LEDGER = re.compile(r"账(?!单|户|号|本)")
LEDGER_OK = re.compile(r"对账|转账|账务|记账|总账")


def configure(cfg: dict) -> None:
    """Apply a book.json dict: prefix and stages are required, thresholds default."""
    global PREFIX, STAGES, LIMITS, HEADING
    missing = [k for k in ("prefix", "stages") if not cfg.get(k)]
    if missing:
        raise ValueError(f"book.json is missing {missing}")
    unknown = set(cfg) - set(DEFAULTS) - META_KEYS - {"prefix", "stages"}
    if unknown:
        raise ValueError(f"book.json has unknown keys {sorted(unknown)}")
    PREFIX = cfg["prefix"]
    STAGES = set(cfg["stages"]) | {"索引"}
    LIMITS = {**DEFAULTS, **{k: cfg[k] for k in DEFAULTS if k in cfg}}
    HEADING = re.compile(rf"^# {re.escape(PREFIX)}-(\d{{2}})｜([^｜]+)｜(.+)$")


def banned_terms() -> list[str]:
    extra = []
    if BANNED_FILE.is_file():
        lines = BANNED_FILE.read_text(encoding="utf-8").splitlines()
        extra = [
            ln.strip() for ln in lines if ln.strip() and not ln.lstrip().startswith("#")
        ]
    return BANNED + extra


def registered_sim_commands() -> set[str]:
    """Read subcommand names registered in tools/sim.py if present."""
    sim_file = ROOT / "tools" / "sim.py"
    if not sim_file.is_file():
        return set()
    text = sim_file.read_text(encoding="utf-8")
    return set(re.findall(r'"([a-z][a-z0-9_-]*)":\s*SimSpec\(', text))


def strip_code(text: str) -> str:
    """Text with fenced code blocks blanked out (line count kept)."""
    out, fenced = [], None
    for line in text.splitlines():
        m = FENCE.match(line)
        if fenced:
            if m and m.group(1)[0] == fenced[0] and len(m.group(1)) >= len(fenced):
                fenced = None
            out.append("")
            continue
        if m:
            fenced = m.group(1)
            out.append("")
            continue
        out.append(line)
    return "\n".join(out)


def figure_checks(prose: str) -> tuple[list[str], list[str]]:
    """Every figure exists, is pure GitHub-safe SVG, and alt matches spec title."""
    errors, used = [], []
    for alt, src in FIG.findall(prose):
        used.append(src)
        asset = BOOK / src
        if not asset.is_file():
            errors.append(f"figure {src} does not exist")
            continue
        if not alt.strip():
            errors.append(f"figure {src} has no alt text")
        if src.endswith(".svg"):
            svg_txt = asset.read_text(encoding="utf-8")
            if "viewBox=" not in svg_txt:
                errors.append(f"figure {src} missing viewBox")
            if "<rect" not in svg_txt:
                errors.append(f"figure {src} missing opaque background <rect>")
            if "<foreignObject" in svg_txt or "<script" in svg_txt:
                errors.append(
                    f"figure {src} contains unsafe <foreignObject> or <script>"
                )
        fm = re.match(r"^assets/([^/]+)/fig-(\d+)\.svg$", src)
        if fm and FIGURES.is_dir():
            spec = FIGURES / fm.group(1) / f"{fm.group(2)}.json"
            if spec.is_file():
                data = json.loads(spec.read_text(encoding="utf-8"))
                if data.get("title") and data["title"] != alt:
                    errors.append(
                        f"figure {src} alt {alt!r} != spec title {data['title']!r}"
                    )
    return errors, used


def has_enterprise_table(prose: str) -> bool:
    """True if the article has at least one markdown table with >= 3 data rows."""
    lines = prose.splitlines()
    i = 0
    while i + 3 < len(lines):
        if lines[i].strip().startswith("|") and re.match(
            r"^\|[\s:|-]+\|$", lines[i + 1].strip()
        ):
            rows = 0
            j = i + 2
            while j < len(lines) and lines[j].strip().startswith("|"):
                rows += 1
                j += 1
            if rows >= 3:
                return True
            i = j
            continue
        i += 1
    return False


def check_article(path: Path, strict_links: bool = True) -> tuple[list[str], list[str]]:
    errors, warns = [], []
    text = path.read_text(encoding="utf-8")
    prose = strip_code(text)
    lines = text.splitlines()

    m = HEADING.match(lines[0]) if lines else None
    stage = ""
    if not m:
        errors.append(f'first line must be "# {PREFIX}-NN｜stage｜title"')
    else:
        stage = m.group(2)
        if m.group(1) != path.name[:2]:
            errors.append(
                f"heading number {PREFIX}-{m.group(1)} does not match file name"
            )
        if stage not in STAGES:
            errors.append(f"unknown stage {stage!r}; one of {sorted(STAGES)}")

    if not re.search(r"^> \S", text[:2000], re.MULTILINE):
        errors.append("missing opening blockquote lead")
    if not re.search(r"^## (?:核心结论|导读)", text, re.MULTILINE):
        errors.append("missing ## 核心结论 (or ## 导读) section")

    # Citations: inline [[n]](url) reconciled 1-to-1 with ## 参考文献
    parts = re.split(r"^## 参考文献\s*$", text, maxsplit=1, flags=re.MULTILINE)
    body, refs_text = parts[0], parts[1] if len(parts) > 1 else ""
    if not refs_text:
        errors.append("missing ## 参考文献 section")
    refs: dict[int, str] = {}
    prev_was_ref = False
    for line in refs_text.splitlines():
        s = line.strip()
        if s == "---" or s.startswith("## "):
            break
        r = REF_LINE.match(s)
        if r:
            n = int(r.group(1))
            if prev_was_ref:
                errors.append(
                    f"reference [{n}] lacks blank line after previous reference"
                )
            if n in refs:
                errors.append(f"reference [{n}] listed twice")
            refs[n] = r.group(2)
            prev_was_ref = True
        elif m_ref := REF_START.match(s):
            errors.append(f"reference [{m_ref.group(1)}] must end with [url](url)")
            prev_was_ref = True
        else:
            prev_was_ref = False
    cited: dict[int, set[str]] = {}
    cited_order: list[int] = []
    for c in CITE.finditer(strip_code(body)):
        n, url = int(c.group(1)), c.group(2)
        if n not in cited:
            cited_order.append(n)
        cited.setdefault(n, set()).add(url)
    if refs and sorted(refs) != list(range(1, len(refs) + 1)):
        errors.append(f"reference numbers are not 1..{len(refs)}")
    for n, urls in sorted(cited.items()):
        if n not in refs:
            errors.append(f"inline [[{n}]] has no entry in ## 参考文献")
        elif any(u != refs[n] for u in urls):
            errors.append(f"inline [[{n}]] URL differs from [{n}] in ## 参考文献")
    for n in sorted(set(refs) - set(cited)):
        errors.append(f"reference [{n}] is never cited in the body")
    if (
        refs
        and set(cited_order) == set(refs)
        and cited_order != list(range(1, len(refs) + 1))
    ):
        errors.append("citations must be numbered in order of first appearance")
    if len(refs) < LIMITS["min_refs"]:
        errors.append(f"only {len(refs)} references (minimum {LIMITS['min_refs']})")

    # Figures
    fig_errs, used = figure_checks(prose)
    errors.extend(fig_errs)
    if len(used) < LIMITS["min_figs"]:
        errors.append(f"only {len(used)} figures (minimum {LIMITS['min_figs']})")
    asset_dir = BOOK / "assets" / path.stem
    if asset_dir.is_dir():
        on_disk = {
            f"assets/{path.stem}/{p.name}" for p in asset_dir.iterdir() if p.is_file()
        }
        for orphan in sorted(on_disk - set(used)):
            errors.append(f"unused asset {orphan}")

    # Body-chapter specific gates (exempt index chapter)
    if stage != "索引":
        if not re.search(
            r"^## .*?(?:工业|企业|实现差异|魔改|落地)", prose, re.MULTILINE
        ):
            errors.append(
                "missing industrial divergence section (## ...工业/企业/魔改...)"
            )
        if not has_enterprise_table(prose):
            errors.append("missing enterprise comparison table (>= 3 data rows)")
        if not re.search(r"^## .*?(?:选型|取舍|决策|适用边界)", prose, re.MULTILINE):
            errors.append(
                "missing selection / trade-off section (## ...选型/取舍/决策...)"
            )

    # Verify tools/sim.py subcommands mentioned in article
    known_sims = registered_sim_commands()
    if known_sims:
        mentioned = set(SIM_CMD.findall(text))
        if stage != "索引" and not mentioned:
            errors.append("missing runnable tools/sim.py <subcmd> reference")
        for sub in sorted(mentioned):
            if sub not in known_sims:
                errors.append(f"tools/sim.py subcommand {sub!r} is not registered")

    # Optional Runbook check if enabled in book.json
    if LIMITS["min_runbook_items"] > 0:
        rb = re.search(
            r"^## [^\n]*Runbook[^\n]*\n(.*?)(?=^## |\Z)",
            prose,
            re.MULTILINE | re.DOTALL,
        )
        if not rb:
            errors.append("missing Runbook section")
        else:
            items = re.findall(r"^- \[ \] ", rb.group(1), re.MULTILINE)
            if len(items) < LIMITS["min_runbook_items"]:
                errors.append(
                    f"Runbook has {len(items)} items (minimum {LIMITS['min_runbook_items']})"
                )

    # Links (local relative .md targets only; skip external https://.../*.md URLs)
    for target in LINK.findall(prose):
        if target.startswith(("http://", "https://")):
            continue
        if not (path.parent / target).is_file():
            (errors if strict_links else warns).append(f"broken link -> {target}")
    if not any(
        "[目录](./README.md)" in ln or "[目录](README.md)" in ln for ln in lines[-5:]
    ):
        errors.append("missing [目录](./README.md) in footer")

    # Size
    n_chars = len(text)
    if n_chars < LIMITS["min_chars"]:
        errors.append(f"only {n_chars} chars (minimum {LIMITS['min_chars']})")
    if n_chars > LIMITS["max_chars"]:
        warns.append(f"{n_chars} chars exceeds {LIMITS['max_chars']}")

    # Math syntax: inline must be $`...`$, display must be $$...$$ without backticks
    bare_math = re.sub(r"\$`[^`\n]+?`\$|\$\$[\s\S]*?\$\$|`[^`\n]+?`", "", prose)
    if re.search(r"(?<!\\)\$[^$\n]{1,120}(?<!\\)\$", bare_math):
        errors.append("bare $...$ inline math; use $`...`$ for GitHub + MkDocs")

    # Tone, safety, and hygiene
    for term in banned_terms():
        if re.search(term, text):
            errors.append(f"banned term matched: {term!r}")
    if HOME_PATH.search(text):
        errors.append("local home path leaked (/Users/... or /home/...)")
    for pat in TONE_ERRORS:
        if re.search(pat, prose):
            errors.append(f"AI/tone stock phrase matched: {pat!r}")
    for pat in TONE_WARNS:
        if re.search(pat, prose):
            warns.append(f"tone warn phrase matched: {pat!r}")

    no_code_inline = re.sub(r"`[^`\n]+?`", "", prose)
    if "！" in no_code_inline:
        errors.append("full-width exclamation mark '！' found in prose")

    for ln in no_code_inline.splitlines():
        if LEDGER.search(ln) and not LEDGER_OK.search(ln):
            errors.append(f"ledger metaphor '账' found: {ln.strip()[:60]}")
            break

    inline_bold = 0
    for ln in no_code_inline.splitlines():
        s = ln.strip()
        if not s or s.startswith(("#", "|")) or s.startswith("**") and s.endswith("**"):
            continue
        cleaned = BOLD_LEAD.sub("", ln, count=1)
        inline_bold += len(BOLD.findall(cleaned))
    if inline_bold > LIMITS["max_inline_bold"]:
        errors.append(
            f"{inline_bold} inline bold spans exceed limit {LIMITS['max_inline_bold']}"
        )

    contrasts = len(re.findall(r"不是[^。！？\n]{1,40}而是", no_code_inline))
    if contrasts > LIMITS["max_contrast"]:
        warns.append(
            f"{contrasts} '不是…而是' contrasts exceed {LIMITS['max_contrast']}"
        )

    return errors, warns


def check_overview(path: Path) -> tuple[list[str], list[str]]:
    errors, warns = [], []
    text = path.read_text(encoding="utf-8")
    prose = strip_code(text)
    lines = text.splitlines()
    if not lines or not lines[0].startswith(f"# {PREFIX}-00｜索引｜"):
        errors.append(f'overview H1 must start with "# {PREFIX}-00｜索引｜"')
    fig_errs, _ = figure_checks(prose)
    errors.extend(fig_errs)
    for target in LINK.findall(prose):
        if target.startswith(("http://", "https://")):
            continue
        if not (path.parent / target).is_file():
            errors.append(f"overview broken link -> {target}")
    for term in banned_terms():
        if re.search(term, text):
            errors.append(f"overview banned term matched: {term!r}")
    if HOME_PATH.search(text):
        errors.append("overview local home path leaked")
    return errors, warns


def main(argv: list[str] | None = None) -> int:
    configure(json.loads(CONFIG.read_text(encoding="utf-8")))
    args = argv if argv is not None else sys.argv[1:]
    if not args or args == ["--all"]:
        articles = sorted(BOOK.glob("[0-9][0-9]-*.md"))
        targets = [(p, False) for p in articles]
        ov = BOOK / "README.md"
        if ov.is_file():
            targets.append((ov, True))
        strict = True
    else:
        targets = [(Path(a), Path(a).name == "README.md") for a in args]
        strict = False

    total_err, total_warn = 0, 0
    for path, is_ov in targets:
        errs, warns = (
            check_overview(path) if is_ov else check_article(path, strict_links=strict)
        )
        rel = path.relative_to(ROOT) if path.is_relative_to(ROOT) else path
        status = "FAIL" if errs else ("WARN" if warns else "PASS")
        print(f"[{status}] {rel} ({len(errs)} err, {len(warns)} warn)")
        for e in errs:
            print(f"  ERROR: {e}")
        for w in warns:
            print(f"  WARN:  {w}")
        total_err += len(errs)
        total_warn += len(warns)

    print(f"\nSummary: {len(targets)} file(s), {total_err} ERROR, {total_warn} WARN")
    return 1 if total_err else 0


if __name__ == "__main__":
    raise SystemExit(main())
