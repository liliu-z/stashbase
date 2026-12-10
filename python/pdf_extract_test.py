import importlib.util
import json
import multiprocessing
import os
import sys
import time
import types
import unittest
from pathlib import Path
from functools import partial
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
import pdf_extract


_real_batch_child = pdf_extract._batch_child_main


def _interrupted_batch(interruption, out_queue, args, fallback_reason, mode=pdf_extract.DEFAULT_EXTRACT_MODE):
    if fallback_reason is not None:
        _real_batch_child(out_queue, args, fallback_reason, mode)
    elif interruption == "timeout":
        time.sleep(10)
    else:
        os._exit(86)


def _ocr_picture_only_page(pdf: str, wrapped: bool) -> tuple[str, str]:
    # Runs in a fresh process: other tests replace the pymupdf modules here.
    import pymupdf4llm
    from pymupdf4llm.helpers.document_layout import select_ocr_function
    from pymupdf4llm.ocr.detect_rapidocr import detect_rapidocr_backend
    selected = select_ocr_function()
    engine = f"{getattr(selected, '__module__', None)} ({detect_rapidocr_backend()})"
    if not callable(selected):
        return engine, "no OCR engine"
    options = {"ocr_function": pdf_extract._ocr_function_allowing_empty_pages()} if wrapped else {}
    try:
        chunks = pymupdf4llm.to_markdown(pdf, pages=[0], page_chunks=True, force_ocr=True, **options)
    except TypeError as err:
        return engine, f"TypeError: {err}"
    return engine, f"converted {len(chunks)} page"


def full_ocr(img):
    # Named like pymupdf4llm's RapidOCR backend function, and fails the same way.
    results = None
    return [(box, text, float(score)) for box, text, score in results]


class _FakePage:
    def __init__(self, text: str) -> None:
        self.text = text
        self.rect = types.SimpleNamespace(width=595, height=842)

    def get_text(self, mode: str) -> str:
        assert mode == "text"
        return self.text

    def get_pixmap(self, **kwargs):
        assert kwargs["dpi"] <= 300
        assert kwargs["alpha"] is False
        return types.SimpleNamespace(tobytes=lambda format: b"rendered page")


class _FakeDoc:
    def __init__(self, pages: list[_FakePage] | None = None) -> None:
        self.pages = pages or [_FakePage("first page text"), _FakePage("second page text")]

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        return None

    def __iter__(self):
        return iter(self.pages)

    def __len__(self):
        return len(self.pages)

    def __getitem__(self, index: int):
        return self.pages[index]


class PdfExtractTests(unittest.TestCase):
    def tearDown(self) -> None:
        sys.modules.pop("pymupdf4llm", None)
        sys.modules.pop("pymupdf", None)

    def _require_pymupdf(self, *, rich: bool = False) -> None:
        needed = ("pymupdf", "pymupdf4llm") if rich else ("pymupdf",)
        if any(importlib.util.find_spec(name) is None for name in needed):
            self.skipTest("PDF extraction dependencies are not installed (pnpm setup:python-extract)")

    def test_fast_mode_extracts_native_text_and_runs_ocr_only_on_empty_pages(self) -> None:
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([
            _FakePage("native page one text with plenty of words"),
            _FakePage(""),
            _FakePage("native page three text"),
        ])
        sys.modules["pymupdf"] = plain
        real_import = __import__

        def forbid_pymupdf4llm(name, globals=None, locals=None, fromlist=(), level=0):
            if name == "pymupdf4llm":
                raise AssertionError("fast mode must not import pymupdf4llm")
            return real_import(name, globals, locals, fromlist, level)

        with (
            TemporaryDirectory() as tmp,
            mock.patch("builtins.__import__", side_effect=forbid_pymupdf4llm),
            mock.patch("ocr_extract.extract_text", return_value="ocr page two text") as ocr,
        ):
            root = Path(tmp)
            source = root / "Mixed.pdf"
            source.write_bytes(b"%PDF-1.7\n")
            out = root / "out.md"
            bundle = root / "out_files"
            bundle.mkdir()
            (bundle / "old.png").write_bytes(b"stale")

            pdf_extract.convert_with_pymupdf(source, out, bundle, batch_timeout_s=0)

            ocr.assert_called_once_with(b"rendered page")
            self.assertFalse(bundle.exists())
            text = out.read_text(encoding="utf-8")
            self.assertIn("native page one text", text)
            self.assertIn("ocr page two text", text)
            self.assertIn("native page three text", text)
            self.assertIn("<!-- stashbase-pdf-page: 2 -->", text)
            self.assertIn(pdf_extract.PDF_COMPLETE_MARKER, text)

    def test_fast_mode_uses_large_batches_for_text_pdfs_and_small_batches_for_scans(self) -> None:
        plain = types.ModuleType("pymupdf")
        with TemporaryDirectory() as tmp:
            pdf = Path(tmp) / "Doc.pdf"
            pdf.write_bytes(b"%PDF-1.7\n")
            plain.open = lambda path: _FakeDoc([_FakePage("This page clearly has enough native text for probing.")])
            sys.modules["pymupdf"] = plain
            self.assertEqual(pdf_extract._effective_batch_size(pdf, None, "fast"), pdf_extract.FAST_TEXT_BATCH_SIZE)
            self.assertEqual(pdf_extract._effective_batch_size(pdf, None, "rich"), pdf_extract.DEFAULT_BATCH_SIZE)
            self.assertEqual(pdf_extract._effective_batch_size(pdf, 7, "fast"), 7)

            plain.open = lambda path: _FakeDoc([_FakePage("")])
            self.assertEqual(pdf_extract._effective_batch_size(pdf, None, "fast"), pdf_extract.DEFAULT_BATCH_SIZE)

    def test_empty_rich_pages_recover_native_text_and_scans_without_changing_source(self) -> None:
        rich = types.ModuleType("pymupdf4llm")
        rich.to_markdown = lambda *args, **kwargs: [
            {"metadata": {"page_number": 1}, "text": "kept rich text"},
            {"metadata": {"page_number": 2}, "text": ""},
            {"metadata": {"page_number": 3}, "text": "![](scan.png)"},
        ]
        sys.modules["pymupdf4llm"] = rich
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([
            _FakePage("native first"), _FakePage("rescued native text"), _FakePage(""),
        ])
        sys.modules["pymupdf"] = plain
        with TemporaryDirectory() as tmp, mock.patch("ocr_extract.extract_text", return_value="rescued scan text") as ocr:
            root = Path(tmp)
            source = root / "Mixed.pdf"
            source.write_bytes(b"unchanged source")
            out = root / "out.md"
            pdf_extract.convert_with_pymupdf(source, out, root / "bundle", batch_timeout_s=0, mode="rich")
            text = out.read_text(encoding="utf-8")
            for value in ["kept rich text", "rescued native text", "rescued scan text", pdf_extract.PDF_COMPLETE_MARKER]:
                self.assertIn(value, text)
            self.assertIn("<!-- stashbase-pdf-page: 3 -->", text)
            ocr.assert_called_once_with(b"rendered page")
            self.assertEqual(source.read_bytes(), b"unchanged source")

    def test_failed_layout_uses_ocr_and_empty_ocr_completes_without_synthetic_text(self) -> None:
        rich = types.ModuleType("pymupdf4llm")
        rich.to_markdown = mock.Mock(side_effect=RuntimeError("layout failed"))
        sys.modules["pymupdf4llm"] = rich
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([_FakePage("")])
        sys.modules["pymupdf"] = plain
        for recognized in ["recovered scan", ""]:
            with self.subTest(recognized=recognized), TemporaryDirectory() as tmp, mock.patch("ocr_extract.extract_text", return_value=recognized) as ocr:
                root = Path(tmp)
                source = root / "Scan.pdf"
                source.write_bytes(b"source")
                out = root / "out.md"
                pdf_extract.convert_with_pymupdf(source, out, root / "bundle", batch_timeout_s=0, mode="rich")
                ocr.assert_called_once()
                text = out.read_text(encoding="utf-8")
                self.assertIn(pdf_extract.PDF_COMPLETE_MARKER, text)
                if recognized:
                    self.assertIn(recognized, text)
                else:
                    self.assertEqual(text.strip(), pdf_extract.PDF_COMPLETE_MARKER)

    def test_ocr_failure_does_not_publish_completed_output_or_checkpoint(self) -> None:
        rich = types.ModuleType("pymupdf4llm")
        rich.to_markdown = lambda *args, **kwargs: []
        sys.modules["pymupdf4llm"] = rich
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([_FakePage("")])
        sys.modules["pymupdf"] = plain
        with TemporaryDirectory() as tmp, mock.patch("ocr_extract.extract_text", side_effect=RuntimeError("OCR unavailable")):
            root = Path(tmp)
            source = root / "Scan.pdf"
            source.write_bytes(b"source")
            out = root / "out.md"
            with self.assertRaisesRegex(RuntimeError, "OCR unavailable"):
                pdf_extract.convert_with_pymupdf(source, out, root / "bundle", batch_timeout_s=0, mode="rich")
            self.assertFalse(out.exists())
            self.assertFalse((root / "bundle").exists())
            self.assertEqual(list(pdf_extract._resume_dir_for(out).glob("batch-*.json")), [])

    def test_timeout_cannot_publish_a_scan_as_empty_or_restart_ocr_without_a_deadline(self) -> None:
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([_FakePage("")])
        sys.modules["pymupdf"] = plain
        with TemporaryDirectory() as tmp, mock.patch("ocr_extract.extract_text") as ocr:
            args = (str(Path(tmp) / "scan.pdf"), [0], 1, 1, "bundle", tmp, 12.0)
            with self.assertRaisesRegex(RuntimeError, "no extractable text layer"):
                pdf_extract._convert_batch_plain_text_worker(args, "batch timed out", ocr=False)
            ocr.assert_not_called()
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_timeout_plain_text_fallback_skips_isolated_empty_pages_in_mixed_pdf(self) -> None:
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([_FakePage("lecture notes"), _FakePage("   "), _FakePage("summary")])
        sys.modules["pymupdf"] = plain
        with TemporaryDirectory() as tmp, mock.patch("ocr_extract.extract_text") as ocr:
            args = (str(Path(tmp) / "mixed.pdf"), [0, 1, 2], 1, 1, "bundle", tmp, 12.0)
            batch_index, note_path, bundle_path, has_text = pdf_extract._convert_batch_plain_text_worker(
                args, "batch timed out", ocr=False
            )
            ocr.assert_not_called()
            self.assertEqual(batch_index, 1)
            self.assertTrue(has_text)
            text = Path(note_path).read_text(encoding="utf-8")
            self.assertIn("## Page 1", text)
            self.assertIn("lecture notes", text)
            self.assertNotIn("## Page 2", text)
            self.assertIn("## Page 3", text)
            self.assertIn("summary", text)
            self.assertTrue(Path(bundle_path).is_dir())

    def test_pymupdf_converter_falls_back_to_plain_text_when_rich_extraction_fails(self) -> None:
        rich = types.ModuleType("pymupdf4llm")

        def to_markdown(*args, **kwargs):
            self.assertFalse(kwargs.get("write_images"))
            (Path.cwd() / "partial.png").write_bytes(b"partial")
            raise TypeError("'NoneType' object is not iterable")

        rich.to_markdown = to_markdown
        sys.modules["pymupdf4llm"] = rich

        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc()
        sys.modules["pymupdf"] = plain

        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            pdf = root / "Broken Layout.pdf"
            pdf.write_bytes(b"%PDF-1.7\n")
            out = root / ".Broken Layout.pdf.md"
            bundle = root / ".Broken Layout.pdf_files"

            # Keep this in-process: Windows spawn workers do not inherit
            # sys.modules fakes, and this test is about fallback behavior.
            pdf_extract.convert_with_pymupdf(pdf, out, bundle, batch_timeout_s=0, mode="rich")

            text = out.read_text(encoding="utf-8")
            self.assertIn("# Broken Layout", text)
            self.assertIn("## Page 1", text)
            self.assertIn("first page text", text)
            self.assertIn("second page text", text)
            self.assertFalse(bundle.exists())
            self.assertEqual(list(root.glob(".*.tmp-*")), [])

    def test_a_briefly_refused_output_rename_does_not_fail_the_pdf(self) -> None:
        rich = types.ModuleType("pymupdf4llm")

        def to_markdown(*args, **kwargs):
            self.assertFalse(kwargs.get("write_images"))
            return [{"metadata": {"page_number": 1}, "text": "rich page text"}]

        rich.to_markdown = to_markdown
        sys.modules["pymupdf4llm"] = rich
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([_FakePage("native text")])
        sys.modules["pymupdf"] = plain
        real_replace = os.replace
        # Windows refuses to rename a file while a scanner or editor has it
        # open; the refusal passes, or it does not.
        for refusals, completes in [(2, True), (len(pdf_extract.RENAME_RETRY_DELAYS_S) + 1, False)]:
            with self.subTest(refusals=refusals), TemporaryDirectory() as tmp:
                root = Path(tmp)
                pdf = root / "Paper.pdf"
                pdf.write_bytes(b"%PDF-1.7\n")
                out = root / ".Paper.pdf.md"
                bundle = root / ".Paper.pdf_files"
                refused = []

                def replace(source, target):
                    if Path(target) == out and len(refused) < refusals:
                        refused.append(target)
                        raise PermissionError(13, "Access is denied", str(source))
                    real_replace(source, target)

                with mock.patch.object(pdf_extract.os, "replace", side_effect=replace), \
                        mock.patch.object(pdf_extract.time, "sleep") as sleep:
                    if completes:
                        pdf_extract.convert_with_pymupdf(pdf, out, bundle, batch_timeout_s=0, mode="rich")
                    else:
                        with self.assertRaises(PermissionError):
                            pdf_extract.convert_with_pymupdf(pdf, out, bundle, batch_timeout_s=0, mode="rich")

                self.assertEqual(len(refused), refusals)
                self.assertEqual(sleep.call_count, min(refusals, len(pdf_extract.RENAME_RETRY_DELAYS_S)))
                if completes:
                    self.assertIn("rich page text", out.read_text(encoding="utf-8"))
                    self.assertFalse(bundle.exists())
                else:
                    self.assertFalse(out.exists())
                    self.assertFalse(bundle.exists())
                self.assertEqual(list(root.glob(".*.tmp-*")), [])

    def test_pymupdf_converter_falls_back_to_plain_text_when_pymupdf4llm_import_fails(self) -> None:
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc()
        sys.modules["pymupdf"] = plain
        sys.modules.pop("pymupdf4llm", None)

        real_import = __import__

        def failing_import(name, globals=None, locals=None, fromlist=(), level=0):
            if name == "pymupdf4llm":
                raise FileNotFoundError(2, "No such file or directory", r"C:\bundle\_internal\pymupdf\layout\resources\onnx\layout_rf2.4.1+imf1.yaml")
            return real_import(name, globals, locals, fromlist, level)

        with TemporaryDirectory() as tmp, mock.patch("builtins.__import__", side_effect=failing_import):
            root = Path(tmp)
            pdf = root / "Import Broken Layout.pdf"
            pdf.write_bytes(b"%PDF-1.7\n")
            out = root / ".Import Broken Layout.pdf.md"
            bundle = root / ".Import Broken Layout.pdf_files"

            pdf_extract.convert_with_pymupdf(pdf, out, bundle, batch_timeout_s=0, mode="rich")

            text = out.read_text(encoding="utf-8")
            self.assertIn("# Import Broken Layout", text)
            self.assertIn("first page text", text)
            self.assertIn("second page text", text)

    def test_plain_text_fallback_fails_when_pdf_has_no_text_layer(self) -> None:
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([_FakePage("   ")])
        sys.modules["pymupdf"] = plain

        with TemporaryDirectory() as tmp:
            pdf = Path(tmp) / "Scan.pdf"
            pdf.write_bytes(b"%PDF-1.7\n")

            with self.assertRaisesRegex(RuntimeError, "no extractable text layer"):
                pdf_extract._fallback_plain_text(pdf, TypeError("rich failed"))

    def test_plain_text_fallback_honors_page_range(self) -> None:
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([
            _FakePage("first page text"),
            _FakePage("second page text"),
            _FakePage("third page text"),
        ])
        sys.modules["pymupdf"] = plain

        with TemporaryDirectory() as tmp:
            pdf = Path(tmp) / "Range.pdf"
            pdf.write_bytes(b"%PDF-1.7\n")

            text = pdf_extract._fallback_plain_text(pdf, TypeError("rich failed"), [1])

            self.assertNotIn("Page 1", text)
            self.assertIn("## Page 2", text)
            self.assertIn("second page text", text)
            self.assertNotIn("third page text", text)

    def test_rich_fallback_reason_hides_internal_image_paths(self) -> None:
        reason = pdf_extract._rich_fallback_reason(
            RuntimeError(
                "code=2: cannot open file "
                "'/Users/me/Library/Application_Support/StashBase/derived.nosync/x.md.batches/work/file.png': "
                "No such file or directory",
            ),
        )

        self.assertEqual(reason, "layout image extraction failed")
        self.assertNotIn("Library", reason)
        self.assertNotIn(".png", reason)

    def test_pymupdf_converter_processes_pages_in_batches(self) -> None:
        rich = types.ModuleType("pymupdf4llm")
        seen_batches: list[list[int]] = []

        def to_markdown(*args, **kwargs):
            pages = list(kwargs["pages"])
            seen_batches.append(pages)
            return "\n".join(f"## Page {p + 1}\n\nrich page {p + 1}" for p in pages)

        rich.to_markdown = to_markdown
        sys.modules["pymupdf4llm"] = rich

        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([
            _FakePage("first page text"),
            _FakePage("second page text"),
            _FakePage("third page text"),
        ])
        sys.modules["pymupdf"] = plain

        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            pdf = root / "Batched.pdf"
            pdf.write_bytes(b"%PDF-1.7\n")
            out = root / ".Batched.pdf.md"
            bundle = root / ".Batched.pdf_files"

            pdf_extract.convert_with_pymupdf(pdf, out, bundle, batch_size=1, batch_timeout_s=0, mode="rich")

            self.assertEqual(seen_batches, [[0], [1], [2]])
            text = out.read_text(encoding="utf-8")
            self.assertIn("rich page 1", text)
            self.assertIn("rich page 2", text)
            self.assertIn("rich page 3", text)

    def test_pymupdf_converter_marks_physical_pdf_pages(self) -> None:
        rich = types.ModuleType("pymupdf4llm")

        def to_markdown(*args, **kwargs):
            self.assertTrue(kwargs["page_chunks"])
            return [
                {"metadata": {"page_number": p + 1}, "text": f"rich page {p + 1}"}
                for p in kwargs["pages"]
            ]

        rich.to_markdown = to_markdown
        sys.modules["pymupdf4llm"] = rich

        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([
            _FakePage("first page text"),
            _FakePage("second page text"),
        ])
        sys.modules["pymupdf"] = plain

        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            pdf = root / "Marked.pdf"
            pdf.write_bytes(b"%PDF-1.7\n")
            out = root / ".Marked.pdf.md"
            bundle = root / ".Marked.pdf_files"

            pdf_extract.convert_with_pymupdf(pdf, out, bundle, batch_size=2, batch_timeout_s=0, mode="rich")

            text = out.read_text(encoding="utf-8")
            self.assertIn("<!-- stashbase-pdf-page: 1 -->", text)
            self.assertIn("<!-- stashbase-pdf-page: 2 -->", text)
            self.assertIn("rich page 2", text)

    def test_ocr_dpi_is_capped_for_large_page_rects(self) -> None:
        page = _FakePage("")
        page.rect = types.SimpleNamespace(width=1848, height=2728)
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([page])
        sys.modules["pymupdf"] = plain

        with TemporaryDirectory() as tmp:
            pdf = Path(tmp) / "Huge.pdf"
            pdf.write_bytes(b"%PDF-1.7\n")

            self.assertLess(pdf_extract._ocr_dpi_for_pages(pdf, [0], max_mpix=12), 300)

    def test_pymupdf_converter_recovers_after_a_worker_timeout_or_crash(self) -> None:
        self._require_pymupdf()
        import pymupdf
        for interruption in ("timeout", "crash"):
            with self.subTest(interruption=interruption), TemporaryDirectory() as tmp:
                root = Path(tmp)
                pdf = root / "Source.pdf"
                with pymupdf.open() as document:
                    document.new_page().insert_text((72, 72), "rescued text")
                    document.save(pdf)
                out = root / "note.md"
                with mock.patch.object(pdf_extract, "_batch_child_main", partial(_interrupted_batch, interruption)):
                    pdf_extract.convert_with_pymupdf(pdf, out, root / "assets", batch_timeout_s=2)

                text = out.read_text(encoding="utf-8")
                self.assertIn("rescued text", text)
                self.assertIn(pdf_extract.PDF_COMPLETE_MARKER, text)

    def test_spawned_batches_extract_real_pdf_without_inheriting_native_parent_state(self) -> None:
        self._require_pymupdf()
        import pymupdf
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            pdf = root / "Source.pdf"
            with pymupdf.open() as document:
                for text in ["First isolated page", "Second isolated page"]:
                    document.new_page().insert_text((72, 72), text)
                document.save(pdf)
            original = pdf.read_bytes()
            out = root / "note.md"
            # Exercise the fresh-process path on every CI OS. The parent has
            # already loaded and used the native PDF library above.
            with mock.patch.object(pdf_extract, "_multiprocessing_context", return_value=multiprocessing.get_context("spawn")):
                pdf_extract.convert_with_pymupdf(pdf, out, root / "assets", batch_size=1, batch_timeout_s=30)
            text = out.read_text(encoding="utf-8")
            self.assertIn("First isolated page", text)
            self.assertIn("Second isolated page", text)
            self.assertIn(pdf_extract.PDF_COMPLETE_MARKER, text)
            self.assertEqual(pdf.read_bytes(), original)

    def test_rich_extraction_writes_no_figures_and_cleans_stale_bundle_with_spaces_and_brackets(self) -> None:
        self._require_pymupdf(rich=True)
        import pymupdf
        with TemporaryDirectory() as tmp:
            # The macOS data folder is under "Application Support"; Windows
            # profiles and project folders can contain spaces and brackets too.
            root = Path(tmp) / "Application Support (test)"
            root.mkdir()
            pdf = root / "Figure.pdf"
            with pymupdf.open() as document:
                page = document.new_page()
                for line in range(12):
                    page.insert_text((72, 72 + 14 * line), f"Body line {line} keeps native text on this page.")
                # Rectangles only, so pymupdf4llm sees a figure region without running OCR.
                for i in range(8):
                    page.draw_rect(
                        pymupdf.Rect(80 + 40 * i, 520 - 30 * i, 110 + 40 * i, 560),
                        color=(0, 0, 0), fill=(i / 8, 0.4, 1 - i / 8),
                    )
                document.save(pdf)
            out = root / ".Figure.pdf.md"
            bundle = root / ".Figure.pdf_files"
            # Pre-populate a stale figure bundle from an older extraction.
            bundle.mkdir()
            (bundle / "stale.png").write_bytes(b"old png")
            # A fresh process loads the real pymupdf4llm; other tests replace
            # pymupdf modules in this one.
            with mock.patch.object(pdf_extract, "_multiprocessing_context", return_value=multiprocessing.get_context("spawn")):
                pdf_extract.convert_with_pymupdf(pdf, out, bundle, batch_timeout_s=60, mode="rich")

            self.assertFalse(bundle.exists())
            self.assertEqual(list(root.rglob("*.png")), [])
            text = out.read_text(encoding="utf-8")
            self.assertIn("Body line 11", text)
            self.assertNotIn("## Page 1", text)
            self.assertNotIn(".png", text)

    def test_rich_extraction_keeps_long_pdf_paths_under_windows_max_path(self) -> None:
        self._require_pymupdf(rich=True)
        import pymupdf
        msix_derived = (
            r"C:\Users\very_long_windows_user_name\AppData\Local\Packages"
            r"\StashBase.StashBase_gd0f32yc0g854\LocalCache\Roaming\StashBase\derived.nosync"
        )
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            derived = root / "derived.nosync"
            derived.mkdir()
            pdf = root / ("Long_Research_Paper_" + "x" * 130 + ".pdf")
            with pymupdf.open() as document:
                page = document.new_page()
                for line in range(12):
                    page.insert_text((72, 72 + 14 * line), f"Body line {line} keeps native text on this page.")
                for i in range(8):
                    page.draw_rect(
                        pymupdf.Rect(80 + 40 * i, 520 - 30 * i, 110 + 40 * i, 560),
                        color=(0, 0, 0), fill=(i / 8, 0.4, 1 - i / 8),
                    )
                document.save(pdf)
            digest = "a" * 32
            out = derived / f"{digest}.md"
            bundle = derived / f"{digest}_files"
            with mock.patch.object(pdf_extract, "_multiprocessing_context", return_value=multiprocessing.get_context("spawn")):
                pdf_extract.convert_with_pymupdf(pdf, out, bundle, batch_timeout_s=60, mode="rich")

            self.assertFalse(bundle.exists())
            self.assertEqual(list(derived.rglob("*.png")), [])
            text = out.read_text(encoding="utf-8")
            self.assertIn("Body line 11", text)
            self.assertNotIn("## Page 1", text)
            self.assertNotIn(".png", text)
            # Even the deepest temporary/resume path stays under Windows
            # MAX_PATH (260) under a long MSIX Store AppData root.
            deepest_resume_note = f"{msix_derived}\\{digest}.md.batches\\batch-0001.md.tmp"
            deepest_work_note = f"{msix_derived}\\{digest}.md.batches\\{pdf_extract.BATCH_WORK_DIR}\\b0001-12345678.md"
            self.assertLess(len(deepest_resume_note), 260)
            self.assertLess(len(deepest_work_note), 260)

    def test_batch_scratch_paths_stay_under_windows_max_path_and_disable_image_writes(self) -> None:
        nsis_derived = r"C:\Users\alice\AppData\Roaming\StashBase\derived.nosync"
        msix_derived = (
            r"C:\Users\very_long_windows_user_name\AppData\Local\Packages"
            r"\StashBase.StashBase_gd0f32yc0g854\LocalCache\Roaming\StashBase\derived.nosync"
        )
        rich = types.ModuleType("pymupdf4llm")
        seen_batch_bundles: list[Path] = []

        def to_markdown(*args, **kwargs):
            self.assertFalse(kwargs.get("write_images"))
            seen_batch_bundles.append(Path.cwd())
            return [{
                "metadata": {"page_number": 1},
                "text": "Intro\n\nStructured rich paragraph.",
            }]

        rich.to_markdown = to_markdown
        sys.modules["pymupdf4llm"] = rich
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([_FakePage("native text")])
        sys.modules["pymupdf"] = plain
        real_replace = os.replace

        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            derived = root / "derived.nosync"
            derived.mkdir()
            pdf = root / ("Long_" + "x" * 80 + ".pdf")
            pdf.write_bytes(b"%PDF-1.7\n")
            digest = "b" * 32
            out = derived / f"{digest}.md"
            bundle = derived / f"{digest}_files"
            max_msix_target = 0

            def win_path(base: str, path: str | Path) -> str:
                rel = Path(path).resolve().relative_to(derived.resolve())
                return f"{base}\\{str(rel).replace('/', chr(92))}"

            def checked_replace(source, target):
                nonlocal max_msix_target
                for endpoint in (source, target):
                    if len(win_path(nsis_derived, endpoint)) >= 260:
                        raise FileNotFoundError(2, "The system cannot find the path specified", str(endpoint))
                msix_target = win_path(msix_derived, target)
                max_msix_target = max(max_msix_target, len(msix_target))
                if len(msix_target) >= 260:
                    raise FileNotFoundError(2, "The system cannot find the path specified", msix_target)
                real_replace(source, target)

            with mock.patch.object(pdf_extract.os, "replace", side_effect=checked_replace):
                pdf_extract.convert_with_pymupdf(pdf, out, bundle, batch_timeout_s=0, mode="rich")

            self.assertEqual(len(seen_batch_bundles), 1)
            self.assertLess(len(win_path(msix_derived, seen_batch_bundles[0])), 260)
            self.assertLess(max_msix_target, 260)
            self.assertFalse(bundle.exists())
            text = out.read_text(encoding="utf-8")
            self.assertIn("Structured rich paragraph.", text)

    def test_ocr_of_a_page_without_text_does_not_crash_rich_extraction(self) -> None:
        self._require_pymupdf(rich=True)
        import pymupdf
        from concurrent.futures import ProcessPoolExecutor
        with TemporaryDirectory() as tmp:
            pdf = Path(tmp) / "Picture.pdf"
            width, height = 120, 160
            # A smooth gradient: a picture in which OCR finds no text.
            samples = bytes(
                value
                for y in range(height)
                for x in range(width)
                for value in ((x * 255) // width, (y * 255) // height, 128)
            )
            with pymupdf.open() as document:
                page = document.new_page()
                page.insert_image(page.rect, pixmap=pymupdf.Pixmap(pymupdf.csRGB, width, height, samples, False))
                document.save(pdf)
            with ProcessPoolExecutor(1, mp_context=multiprocessing.get_context("spawn")) as pool:
                engine, unwrapped = pool.submit(_ocr_picture_only_page, str(pdf), False).result(timeout=120)
                _engine, wrapped = pool.submit(_ocr_picture_only_page, str(pdf), True).result(timeout=120)
        if wrapped == "no OCR engine":
            self.skipTest("no OCR engine is installed (pnpm setup:python-extract)")
        self.assertEqual(wrapped, "converted 1 page")
        # The crash is in pymupdf4llm's RapidOCR onnxruntime backend, which the
        # app installs; other engines (or none, as in source CI) never raise it.
        if engine != "pymupdf4llm.ocr.rapidocr_api (rapidocr_onnxruntime)":
            self.skipTest(f"the crash needs RapidOCR's onnxruntime backend; this environment uses {engine}")
        # If this fails, pymupdf4llm handles empty OCR results itself and
        # pdf_extract._ocr_function_allowing_empty_pages can be removed.
        self.assertIn("'NoneType' object is not iterable", unwrapped)

    def test_empty_ocr_wrapper_keeps_rich_output_and_raises_other_ocr_errors(self) -> None:
        def install(engine) -> None:
            rich = types.ModuleType("pymupdf4llm")

            def to_markdown(*args, ocr_function=None, **kwargs):
                ocr_function(object(), dpi=300, language="eng", keep_ocr_text=False)
                return [{"metadata": {"page_number": 1}, "text": "# Rich heading"}]

            rich.to_markdown = to_markdown
            helpers = types.ModuleType("pymupdf4llm.helpers")
            layout = types.ModuleType("pymupdf4llm.helpers.document_layout")
            layout.select_ocr_function = lambda: engine
            sys.modules.update({
                "pymupdf4llm": rich,
                "pymupdf4llm.helpers": helpers,
                "pymupdf4llm.helpers.document_layout": layout,
            })

        def other_type_error(page, **options):
            raise TypeError("'NoneType' object is not iterable")  # not from full_ocr

        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([_FakePage("plain fallback text")])
        sys.modules["pymupdf"] = plain
        cases = [(lambda page, **options: full_ocr(None), "# Rich heading"), (other_type_error, "plain fallback text")]
        try:
            for engine, expected in cases:
                with self.subTest(expected=expected), TemporaryDirectory() as tmp:
                    install(engine)
                    root = Path(tmp)
                    source = root / "Paper.pdf"
                    source.write_bytes(b"source")
                    out = root / "out.md"
                    pdf_extract.convert_with_pymupdf(source, out, root / "bundle", batch_timeout_s=0, mode="rich")
                    self.assertIn(expected, out.read_text(encoding="utf-8"))
        finally:
            sys.modules.pop("pymupdf4llm.helpers", None)
            sys.modules.pop("pymupdf4llm.helpers.document_layout", None)

    def test_pymupdf_converter_resumes_completed_batches(self) -> None:
        rich = types.ModuleType("pymupdf4llm")

        def to_markdown(*args, **kwargs):
            raise AssertionError("completed batch should have been resumed")

        rich.to_markdown = to_markdown
        sys.modules["pymupdf4llm"] = rich

        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([_FakePage("source text")])
        sys.modules["pymupdf"] = plain

        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            pdf = root / "Resume.pdf"
            pdf.write_bytes(b"%PDF-1.7\n")
            out = root / ".Resume.pdf.md"
            bundle = root / ".Resume.pdf_files"
            resume = pdf_extract._resume_dir_for(out)
            resume.mkdir()
            meta = pdf_extract._resume_meta(pdf, [[0]], 1, pdf_extract.DEFAULT_OCR_MAX_MPIX)
            (resume / "meta.json").write_text(
                json.dumps(meta, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            (resume / "batch-0001.md").write_text("## Page 1\n\nresumed text\n", encoding="utf-8")
            (resume / "batch-0001_files").mkdir()
            (resume / "batch-0001.json").write_text(
                json.dumps({"pages": [0], "has_text": True}, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )

            pdf_extract.convert_with_pymupdf(pdf, out, bundle, batch_size=1)

            text = out.read_text(encoding="utf-8")
            self.assertIn("resumed text", text)
            self.assertFalse(resume.exists())


if __name__ == "__main__":
    unittest.main()
