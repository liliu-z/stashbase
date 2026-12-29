import importlib.util
import json
import multiprocessing
import os
import sys
import time
import types
import unittest
from functools import partial
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
import pdf_extract


_real_batch_child = pdf_extract._batch_child_main


def _interrupted_batch(interruption, out_queue, args, fallback_reason):
    if fallback_reason is not None:
        _real_batch_child(out_queue, args, fallback_reason)
    elif interruption == "timeout":
        time.sleep(10)
    else:
        os._exit(86)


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
        sys.modules.pop("pymupdf", None)

    def _require_pymupdf(self) -> None:
        if importlib.util.find_spec("pymupdf") is None:
            self.skipTest("PDF extraction dependencies are not installed (pnpm setup:python-extract)")

    def test_extracts_native_text_and_runs_ocr_only_on_empty_pages(self) -> None:
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([
            _FakePage("native page one text with plenty of words"),
            _FakePage(""),
            _FakePage("native page three text"),
        ])
        sys.modules["pymupdf"] = plain

        with (
            TemporaryDirectory() as tmp,
            mock.patch("ocr_extract.extract_text", return_value="ocr page two text") as ocr,
        ):
            root = Path(tmp)
            source = root / "Mixed.pdf"
            source.write_bytes(b"%PDF-1.7\n")
            out = root / "out.md"

            pdf_extract.convert_with_pymupdf(source, out, batch_timeout_s=0)

            ocr.assert_called_once_with(b"rendered page")
            text = out.read_text(encoding="utf-8")
            self.assertIn("native page one text", text)
            self.assertIn("ocr page two text", text)
            self.assertIn("native page three text", text)
            self.assertIn("<!-- stashbase-pdf-page: 2 -->", text)
            self.assertIn(pdf_extract.PDF_COMPLETE_MARKER, text)

    def test_uses_large_batches_for_text_pdfs_and_small_batches_for_scans(self) -> None:
        plain = types.ModuleType("pymupdf")
        with TemporaryDirectory() as tmp:
            pdf = Path(tmp) / "Doc.pdf"
            pdf.write_bytes(b"%PDF-1.7\n")
            plain.open = lambda path: _FakeDoc([_FakePage("This page clearly has enough native text for probing.")])
            sys.modules["pymupdf"] = plain
            self.assertEqual(pdf_extract._effective_batch_size(pdf, None), pdf_extract.FAST_TEXT_BATCH_SIZE)
            self.assertEqual(pdf_extract._effective_batch_size(pdf, 7), 7)

            plain.open = lambda path: _FakeDoc([_FakePage("")])
            self.assertEqual(pdf_extract._effective_batch_size(pdf, None), pdf_extract.DEFAULT_BATCH_SIZE)

    def test_empty_ocr_completes_without_synthetic_text(self) -> None:
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([_FakePage("")])
        sys.modules["pymupdf"] = plain
        for recognized in ["recovered scan", ""]:
            with (
                self.subTest(recognized=recognized),
                TemporaryDirectory() as tmp,
                mock.patch("ocr_extract.extract_text", return_value=recognized) as ocr,
            ):
                root = Path(tmp)
                source = root / "Scan.pdf"
                source.write_bytes(b"source")
                out = root / "out.md"
                pdf_extract.convert_with_pymupdf(source, out, batch_timeout_s=0)
                ocr.assert_called_once()
                text = out.read_text(encoding="utf-8")
                self.assertIn(pdf_extract.PDF_COMPLETE_MARKER, text)
                if recognized:
                    self.assertIn(recognized, text)
                else:
                    self.assertEqual(text.strip(), pdf_extract.PDF_COMPLETE_MARKER)

    def test_ocr_failure_does_not_publish_completed_output_or_checkpoint(self) -> None:
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([_FakePage("")])
        sys.modules["pymupdf"] = plain
        with TemporaryDirectory() as tmp, mock.patch("ocr_extract.extract_text", side_effect=RuntimeError("OCR unavailable")):
            root = Path(tmp)
            source = root / "Scan.pdf"
            source.write_bytes(b"source")
            out = root / "out.md"
            with self.assertRaisesRegex(RuntimeError, "OCR unavailable"):
                pdf_extract.convert_with_pymupdf(source, out, batch_timeout_s=0)
            self.assertFalse(out.exists())
            self.assertEqual(list(pdf_extract._resume_dir_for(out).glob("batch-*.json")), [])

    def test_timeout_cannot_publish_a_scan_as_empty_or_restart_ocr_without_a_deadline(self) -> None:
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([_FakePage("")])
        sys.modules["pymupdf"] = plain
        with TemporaryDirectory() as tmp, mock.patch("ocr_extract.extract_text") as ocr:
            args = (str(Path(tmp) / "scan.pdf"), [0], 1, 1, tmp, 12.0)
            with self.assertRaisesRegex(RuntimeError, "no extractable text layer"):
                pdf_extract._convert_batch_plain_text_worker(args, "batch timed out", ocr=False)
            ocr.assert_not_called()
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_timeout_plain_text_fallback_skips_isolated_empty_pages_in_mixed_pdf(self) -> None:
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([_FakePage("lecture notes"), _FakePage("   "), _FakePage("summary")])
        sys.modules["pymupdf"] = plain
        with TemporaryDirectory() as tmp, mock.patch("ocr_extract.extract_text") as ocr:
            args = (str(Path(tmp) / "mixed.pdf"), [0, 1, 2], 1, 1, tmp, 12.0)
            batch_index, note_path, has_text = pdf_extract._convert_batch_plain_text_worker(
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

    def test_a_briefly_refused_output_rename_does_not_fail_the_pdf(self) -> None:
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([_FakePage("native text")])
        sys.modules["pymupdf"] = plain
        real_replace = os.replace
        for refusals, completes in [(2, True), (len(pdf_extract.RENAME_RETRY_DELAYS_S) + 1, False)]:
            with self.subTest(refusals=refusals), TemporaryDirectory() as tmp:
                root = Path(tmp)
                pdf = root / "Paper.pdf"
                pdf.write_bytes(b"%PDF-1.7\n")
                out = root / ".Paper.pdf.md"
                refused = []

                def replace(source, target):
                    if Path(target) == out and len(refused) < refusals:
                        refused.append(target)
                        raise PermissionError(13, "Access is denied", str(source))
                    real_replace(source, target)

                with mock.patch.object(pdf_extract.os, "replace", side_effect=replace), \
                        mock.patch.object(pdf_extract.time, "sleep") as sleep:
                    if completes:
                        pdf_extract.convert_with_pymupdf(pdf, out, batch_timeout_s=0)
                    else:
                        with self.assertRaises(PermissionError):
                            pdf_extract.convert_with_pymupdf(pdf, out, batch_timeout_s=0)

                self.assertEqual(len(refused), refusals)
                self.assertEqual(sleep.call_count, min(refusals, len(pdf_extract.RENAME_RETRY_DELAYS_S)))
                if completes:
                    self.assertIn("native text", out.read_text(encoding="utf-8"))
                else:
                    self.assertFalse(out.exists())
                self.assertEqual(list(root.glob(".*.tmp-*")), [])

    def test_marks_physical_pdf_pages_and_honors_page_range(self) -> None:
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([
            _FakePage("first page text"),
            _FakePage("second page text"),
            _FakePage("third page text"),
        ])
        sys.modules["pymupdf"] = plain

        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            pdf = root / "Marked.pdf"
            pdf.write_bytes(b"%PDF-1.7\n")
            out = root / "out.md"

            pdf_extract.convert_with_pymupdf(pdf, out, pages=[1, 2], batch_size=1, batch_timeout_s=0)

            text = out.read_text(encoding="utf-8")
            self.assertNotIn("first page text", text)
            self.assertIn("<!-- stashbase-pdf-page: 2 -->", text)
            self.assertIn("second page text", text)
            self.assertIn("<!-- stashbase-pdf-page: 3 -->", text)
            self.assertIn("third page text", text)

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
                    pdf_extract.convert_with_pymupdf(pdf, out, batch_timeout_s=2)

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
            with mock.patch.object(pdf_extract, "_multiprocessing_context", return_value=multiprocessing.get_context("spawn")):
                pdf_extract.convert_with_pymupdf(pdf, out, batch_size=1, batch_timeout_s=30)
            text = out.read_text(encoding="utf-8")
            self.assertIn("First isolated page", text)
            self.assertIn("Second isolated page", text)
            self.assertIn(pdf_extract.PDF_COMPLETE_MARKER, text)
            self.assertEqual(pdf.read_bytes(), original)

    def test_batch_scratch_paths_stay_under_windows_max_path(self) -> None:
        msix_derived = (
            r"C:\Users\very_long_windows_user_name\AppData\Local\Packages"
            r"\StashBase.StashBase_gd0f32yc0g854\LocalCache\Roaming\StashBase\derived.nosync"
        )
        digest = "a" * 32
        deepest_resume_note = f"{msix_derived}\\{digest}.md.batches\\batch-0001.md.tmp"
        deepest_work_note = f"{msix_derived}\\{digest}.md.batches\\{pdf_extract.BATCH_WORK_DIR}\\b0001-12345678.md"
        self.assertLess(len(deepest_resume_note), 260)
        self.assertLess(len(deepest_work_note), 260)

    def test_pymupdf_converter_resumes_completed_batches(self) -> None:
        plain = types.ModuleType("pymupdf")
        plain.open = lambda path: _FakeDoc([_FakePage("source text")])
        sys.modules["pymupdf"] = plain

        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            pdf = root / "Resume.pdf"
            pdf.write_bytes(b"%PDF-1.7\n")
            out = root / ".Resume.pdf.md"
            resume = pdf_extract._resume_dir_for(out)
            resume.mkdir()
            meta = pdf_extract._resume_meta(pdf, [[0]], 1, pdf_extract.DEFAULT_OCR_MAX_MPIX)
            (resume / "meta.json").write_text(
                json.dumps(meta, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            (resume / "batch-0001.md").write_text("## Page 1\n\nresumed text\n", encoding="utf-8")
            (resume / "batch-0001.json").write_text(
                json.dumps({"pages": [0], "has_text": True}, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )

            with mock.patch.object(pdf_extract, "_run_batch_with_timeout", side_effect=AssertionError("should resume")):
                pdf_extract.convert_with_pymupdf(pdf, out, batch_size=1)

            text = out.read_text(encoding="utf-8")
            self.assertIn("resumed text", text)
            self.assertFalse(resume.exists())

    def test_windows_long_path_adds_extended_prefix_only_when_needed(self) -> None:
        short_drive = r"C:\Users\amacy\FLEET OS\report.pdf"
        self.assertEqual(
            pdf_extract._windows_long_path(short_drive, is_windows=True),
            short_drive,
        )

        long_segment = "FLEET_OS_Engineering_Maintenance_Documentation"
        long_drive = (
            "C:/Users/amacy/Company SharePoint/"
            + "/".join([long_segment] * 6)
            + "/../2026_Inspection_Report.pdf"
        )
        converted_drive = pdf_extract._windows_long_path(long_drive, is_windows=True)
        self.assertGreaterEqual(len(converted_drive), 260)
        self.assertTrue(converted_drive.startswith("\\\\?\\C:\\"))
        self.assertNotIn("/", converted_drive)
        self.assertNotIn("..", converted_drive)
        # Idempotent when already prefixed.
        self.assertEqual(
            pdf_extract._windows_long_path(converted_drive, is_windows=True),
            converted_drive,
        )

        long_unc = (
            "//corp-sharepoint/sites/"
            + "/".join([long_segment] * 6)
            + "/2026_Inspection_Report.pdf"
        )
        converted_unc = pdf_extract._windows_long_path(long_unc, is_windows=True)
        self.assertGreaterEqual(len(converted_unc), 260)
        self.assertTrue(converted_unc.startswith("\\\\?\\UNC\\corp-sharepoint\\sites\\"))
        self.assertEqual(
            pdf_extract._windows_long_path(converted_unc, is_windows=True),
            converted_unc,
        )

        # Non-Windows platforms stay untouched.
        self.assertEqual(
            pdf_extract._windows_long_path("/" + "/".join([long_segment] * 7) + "/doc.pdf", is_windows=False),
            "/" + "/".join([long_segment] * 7) + "/doc.pdf",
        )

    def test_open_pdf_falls_back_to_stream_when_extended_path_open_fails(self) -> None:
        calls: list[tuple[tuple[object, ...], dict[str, object]]] = []
        plain = types.ModuleType("pymupdf")

        def fake_open(*args, **kwargs):
            calls.append((args, kwargs))
            if args and str(args[0]).startswith("\\\\?\\"):
                raise RuntimeError("Failed to open extended path")
            return _FakeDoc([_FakePage("stream fallback text")])

        plain.open = fake_open
        sys.modules["pymupdf"] = plain

        with TemporaryDirectory() as tmp:
            real_file = Path(tmp) / "real.pdf"
            real_file.write_bytes(b"%PDF-1.7\nbody")
            extended = Path(f"\\\\?\\{real_file}")
            real_stat_result = real_file.stat()

            with (
                mock.patch.object(pdf_extract, "_windows_long_path", return_value=str(extended)),
                mock.patch.object(Path, "stat", return_value=real_stat_result),
                mock.patch.object(Path, "read_bytes", return_value=b"%PDF-1.7\nbody"),
            ):
                with pdf_extract._open_pdf(real_file) as doc:
                    self.assertEqual(doc[0].get_text("text"), "stream fallback text")

            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[0][0], (str(extended),))
            self.assertEqual(calls[1][1], {"stream": b"%PDF-1.7\nbody", "filetype": "pdf"})

    def test_extracts_real_pdf_from_path_exceeding_windows_max_path(self) -> None:
        self._require_pymupdf()
        import pymupdf

        with TemporaryDirectory() as tmp:
            nested = Path(tmp)
            for idx in range(8):
                nested = nested / f"fleet_os_maintenance_folder_segment_{idx:02d}"
            # Keep directory creation compatible with Windows MAX_PATH even when
            # LongPathsEnabled=0 on the host machine.
            extended_dir = Path(pdf_extract._windows_long_path(nested))
            extended_dir.mkdir(parents=True, exist_ok=True)
            raw_pdf = nested / "fleet_operations_manual_2026_revision_long_filename.pdf"
            self.assertGreaterEqual(len(str(raw_pdf)), 260)

            local_pdf = Path(tmp) / "seed.pdf"
            with pymupdf.open() as document:
                document.new_page().insert_text((72, 72), "Fleet OS hydraulic inspection checklist")
                document.save(local_pdf)
            Path(pdf_extract._windows_long_path(raw_pdf)).write_bytes(local_pdf.read_bytes())

            out = Path(tmp) / "out.md"
            argv = ["pdf_extract", str(raw_pdf), str(out), "--batch-timeout-s", "0"]
            with mock.patch.object(sys, "argv", argv):
                rc = pdf_extract.main()
            self.assertEqual(rc, 0)
            text = out.read_text(encoding="utf-8")
            self.assertIn("Fleet OS hydraulic inspection checklist", text)
            self.assertIn(pdf_extract.PDF_COMPLETE_MARKER, text)


if __name__ == "__main__":
    unittest.main()
