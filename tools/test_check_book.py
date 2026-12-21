"""Unit tests for tools/check_book.py."""

import json
import tempfile
import unittest
from pathlib import Path

from tools import check_book as cb


class TestCheckBook(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / "book" / "assets" / "01-demo").mkdir(parents=True)
        (self.root / "figures" / "01-demo").mkdir(parents=True)
        (self.root / "tools").mkdir(parents=True)
        (self.root / "book" / "README.md").write_text(
            "# DIST-00｜索引｜总览\n", encoding="utf-8"
        )
        (self.root / "tools" / "sim.py").write_text(
            'SIMS = {"demo": SimSpec("demo", lambda a: None)}\n', encoding="utf-8"
        )
        cfg = {
            "prefix": "DIST",
            "stages": ["时间与不可能"],
            "min_chars": 200,
            "max_chars": 10000,
            "min_figs": 1,
            "min_refs": 1,
            "min_runbook_items": 0,
        }
        cb.ROOT = self.root
        cb.BOOK = self.root / "book"
        cb.FIGURES = self.root / "figures"
        cb.configure(cfg)

        svg = (
            '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400" '
            'viewBox="0 0 800 400"><rect width="800" height="400" fill="#FCFBF7"/></svg>\n'
        )
        (self.root / "book" / "assets" / "01-demo" / "fig-01.svg").write_text(
            svg, encoding="utf-8"
        )
        (self.root / "figures" / "01-demo" / "01.json").write_text(
            json.dumps({"title": "演示图"}), encoding="utf-8"
        )

    def tearDown(self):
        self.tmp.cleanup()

    def _valid_md(self) -> str:
        return (
            "# DIST-01｜时间与不可能｜示例标题\n\n"
            "> 一句话点出核心问题与工业权衡。\n\n"
            "## 核心结论\n\n"
            "这是正文，引用 [[1]](https://example.org/p1) 并给出公式 $`a + b > N`$。\n\n"
            "![演示图](assets/01-demo/fig-01.svg)\n\n"
            "## 工业实现差异\n\n"
            "| 系统 | 策略 | 权衡 |\n"
            "|---|---|---|\n"
            "| 系统 A | 做法一 | 低延迟 |\n"
            "| 系统 B | 做法二 | 强一致 |\n"
            "| 系统 C | 做法三 | 高可用 |\n\n"
            "## 选型与取舍\n\n"
            "可以运行 `python3 tools/sim.py demo` 复现。\n\n"
            "## 参考文献\n\n"
            "[1] Paper One [https://example.org/p1](https://example.org/p1)\n\n"
            "---\n\n"
            "[目录](./README.md)\n"
        )

    def test_valid_article_passes(self):
        p = self.root / "book" / "01-demo.md"
        p.write_text(self._valid_md(), encoding="utf-8")
        errs, warns = cb.check_article(p)
        self.assertEqual(errs, [])
        self.assertEqual(warns, [])

    def test_unregistered_sim_fails(self):
        p = self.root / "book" / "01-demo.md"
        p.write_text(
            self._valid_md().replace("sim.py demo", "sim.py bogus"), encoding="utf-8"
        )
        errs, _ = cb.check_article(p)
        self.assertTrue(any("not registered" in e for e in errs))

    def test_unsafe_svg_fails(self):
        (self.root / "book" / "assets" / "01-demo" / "fig-01.svg").write_text(
            '<svg viewBox="0 0 100 100"><rect/><foreignObject/></svg>', encoding="utf-8"
        )
        p = self.root / "book" / "01-demo.md"
        p.write_text(self._valid_md(), encoding="utf-8")
        errs, _ = cb.check_article(p)
        self.assertTrue(any("unsafe" in e for e in errs))

    def test_bare_url_reference_fails(self):
        p = self.root / "book" / "01-demo.md"
        p.write_text(
            self._valid_md().replace(
                "[https://example.org/p1](https://example.org/p1)",
                "(https://example.org/p1)",
            ),
            encoding="utf-8",
        )
        errs, _ = cb.check_article(p)
        self.assertTrue(any("has no entry in ## 参考文献" in e for e in errs))

    def test_adjacent_references_without_blank_line_fails(self):
        p = self.root / "book" / "01-demo.md"
        md = (
            self._valid_md()
            .replace(
                "[[1]](https://example.org/p1)",
                "[[1]](https://example.org/p1) [[2]](https://example.org/p2)",
            )
            .replace(
                "[1] Paper One [https://example.org/p1](https://example.org/p1)\n\n",
                "[1] Paper One [https://example.org/p1](https://example.org/p1)\n"
                "[2] Paper Two [https://example.org/p2](https://example.org/p2)\n\n",
            )
        )
        p.write_text(md, encoding="utf-8")
        errs, _ = cb.check_article(p)
        self.assertTrue(any("lacks blank line" in e for e in errs))

    def test_external_md_url_not_flagged_as_broken_local_link(self):
        p = self.root / "book" / "01-demo.md"
        md = self._valid_md().replace(
            "https://example.org/p1",
            "https://github.com/org/repo/blob/main/spec.md",
        )
        p.write_text(md, encoding="utf-8")
        errs, warns = cb.check_article(p)
        self.assertEqual(errs, [])
        self.assertEqual(warns, [])

    def test_text_link_and_out_of_order_citations_fail(self):
        p = self.root / "book" / "01-demo.md"
        p.write_text(
            self._valid_md().replace(
                "[https://example.org/p1](https://example.org/p1)",
                "[Paper One](https://example.org/p1)",
            ),
            encoding="utf-8",
        )
        errs, _ = cb.check_article(p)
        self.assertTrue(any("must end with [url](url)" in e for e in errs), errs)

        out_of_order = (
            self._valid_md()
            .replace(
                "[[1]](https://example.org/p1)",
                "[[2]](https://example.org/p2) [[1]](https://example.org/p1)",
            )
            .replace(
                "[1] Paper One [https://example.org/p1](https://example.org/p1)\n\n",
                "[1] Paper One [https://example.org/p1](https://example.org/p1)\n\n"
                "[2] Paper Two [https://example.org/p2](https://example.org/p2)\n\n",
            )
        )
        p.write_text(out_of_order, encoding="utf-8")
        errs, _ = cb.check_article(p)
        self.assertTrue(any("order of first appearance" in e for e in errs), errs)


if __name__ == "__main__":
    unittest.main()
