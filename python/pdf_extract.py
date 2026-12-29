#!/usr/bin/env python
"""PDF → markdown text extraction.

Invoked by `server/pdf.ts` when a PDF needs Agent-readable text.
Writes a derived note to an AppData path supplied by Node. The user-facing
PDF remains untouched in its original folder.

Reads native PDF text directly with PyMuPDF and runs bounded page rendering
with local RapidOCR only on pages without an extractable text layer. Completed
OCR without readable text publishes only a completion marker.

Output shape:

    <out_note>          (AppData markdown)

Args: ``<pdf> <out_note>``.

With ``--probe-text-layer <pdf>``, samples a few pages without OCR and
exits 0 when a text layer is detected, 10 when the PDF looks scanned.
Normal conversion exits 0 on success, non-zero on failure with a diagnostic
on stderr.
"""

from __future__ import annotations

import argparse
import faulthandler
import gc
import json
import multiprocessing
import ntpath
import os
import queue
import shutil
import stat
import sys
import tempfile
import time
import traceback
from pathlib import Path

DEFAULT_BATCH_SIZE = 4
FAST_TEXT_BATCH_SIZE = 32
DEFAULT_OCR_DPI = 300
DEFAULT_OCR_MAX_MPIX = 12.0
DEFAULT_BATCH_TIMEOUT_S = 180.0
BATCH_WORK_DIR = "w"
PDF_COMPLETE_MARKER = "<!-- stashbase-pdf-conversion: complete -->"
# Waits before retrying a refused rename, about 3.5 s in total.
RENAME_RETRY_DELAYS_S = (0.05, 0.1, 0.2, 0.4, 0.8, 1.0, 1.0)
WINDOWS_LONG_PATH_THRESHOLD = 248
WINDOWS_OUT_PATH_THRESHOLD = 200
MAX_STREAM_FALLBACK_BYTES = 256 * 1024 * 1024


def _is_windows_extended_path(path_str: str) -> bool:
    return path_str.startswith("\\\\?\\") or path_str.startswith("\\\\.\\")


def _strip_windows_extended_prefix(path_str: str) -> str:
    if path_str.upper().startswith("\\\\?\\UNC\\"):
        return "\\\\" + path_str[8:]
    if path_str.startswith("\\\\?\\"):
        return path_str[4:]
    return path_str


def _windows_long_path(
    raw: str | Path,
    *,
    threshold: int = WINDOWS_LONG_PATH_THRESHOLD,
    is_windows: bool | None = None,
) -> str:
    """Return a Win32 extended-length path (`\\\\?\\...` or `\\\\?\\UNC\\...`)
    when a Windows path approaches or exceeds MAX_PATH (260).

    Windows ignores `<longPathAware>` in the executable manifest unless the
    machine also enables `LongPathsEnabled=1` in the registry (off by default
    on most corporate PCs). Prepending `\\\\?\\` lets Python and MuPDF access
    user paths >= 260 characters regardless of OS policy.
    """
    text = str(raw)
    windows = (os.name == "nt") if is_windows is None else is_windows
    if not windows or not text or _is_windows_extended_path(text):
        return text
    if os.name == "nt" and not ntpath.isabs(text):
        text = os.path.abspath(text)
    normalized = ntpath.normpath(text)
    if len(normalized) < threshold:
        return normalized
    if normalized.startswith("\\\\"):
        return "\\\\?\\UNC\\" + normalized[2:]
    if len(normalized) >= 3 and normalized[0].isalpha() and normalized[1:3] == ":\\":
        return "\\\\?\\" + normalized
    return normalized


def _resolve_path(raw: str | Path, *, threshold: int = WINDOWS_LONG_PATH_THRESHOLD) -> Path:
    candidate = Path(_windows_long_path(raw, threshold=threshold))
    try:
        resolved = candidate.resolve()
    except OSError:
        resolved = candidate
    return Path(_windows_long_path(resolved, threshold=threshold))


def _open_pdf(pdf_path: Path):
    """Open a PDF with PyMuPDF, falling back to an in-memory stream if a
    Win32 extended-length (`\\\\?\\`) path is rejected by MuPDF's C opener."""
    pymupdf = _pymupdf_module()
    target = Path(_windows_long_path(pdf_path))
    target_str = str(target)
    try:
        return pymupdf.open(target_str)
    except Exception as err:
        if not _is_windows_extended_path(target_str):
            raise
        empty_err = getattr(pymupdf, "EmptyFileError", None)
        if empty_err is not None and isinstance(err, empty_err):
            raise
        try:
            st = target.stat()
            if not stat.S_ISREG(st.st_mode) or st.st_size == 0 or st.st_size > MAX_STREAM_FALLBACK_BYTES:
                raise
            data = target.read_bytes()
        except OSError:
            raise err
        return pymupdf.open(stream=data, filetype="pdf")


def _log(message: str) -> None:
    """Emit one stderr line; `server/pdf.ts` parses the batch progress lines."""
    print(f"[pdf_extract] {message}", file=sys.stderr, flush=True)


def _replace(source: str | Path, target: str | Path, *, clear_target: bool = False) -> None:
    """`os.replace`, retried while Windows refuses it for a moment.

    Windows denies a rename while another process has the file, or any file
    in the folder, open. Antivirus scanners, search indexers and editors
    watching a folder briefly open newly written images, so moving a fresh
    figure folder into place sometimes fails with `[WinError 5]` and the
    whole PDF failed. `clear_target` removes an old target folder first, again
    on each attempt, because a lock can also leave part of it behind.
    """
    for delay in (*RENAME_RETRY_DELAYS_S, None):
        if clear_target:
            shutil.rmtree(target, ignore_errors=True)
        try:
            os.replace(source, target)
            return
        except PermissionError as err:
            if delay is None:
                raise
            _log(f"rename refused, retrying in {delay:g} s: {err}")
            time.sleep(delay)


def _page_span(page_batch: list[int]) -> str:
    return f"{page_batch[0] + 1}-{page_batch[-1] + 1}"


def parse_page_range(raw: str | None) -> list[int] | None:
    if raw is None or raw.strip() == "":
        return None
    m = raw.strip().split("-", 1)
    try:
        start = int(m[0])
        end = int(m[1]) if len(m) == 2 and m[1] else start
    except ValueError as err:
        raise argparse.ArgumentTypeError("pages must be like 3 or 3-10") from err
    if start < 1 or end < start:
        raise argparse.ArgumentTypeError("pages must be 1-based and increasing")
    return list(range(start - 1, end))


def parse_batch_size(raw: str) -> int:
    try:
        value = int(raw)
    except ValueError as err:
        raise argparse.ArgumentTypeError("batch size must be a positive integer") from err
    if value < 1:
        raise argparse.ArgumentTypeError("batch size must be a positive integer")
    return value


def parse_positive_float(raw: str) -> float:
    try:
        value = float(raw)
    except ValueError as err:
        raise argparse.ArgumentTypeError("value must be a positive number") from err
    if value <= 0:
        raise argparse.ArgumentTypeError("value must be a positive number")
    return value


def parse_non_negative_float(raw: str) -> float:
    try:
        value = float(raw)
    except ValueError as err:
        raise argparse.ArgumentTypeError("value must be a non-negative number") from err
    if value < 0:
        raise argparse.ArgumentTypeError("value must be a non-negative number")
    return value


def _pymupdf_module():
    try:
        import pymupdf  # type: ignore[import-not-found]
        return pymupdf
    except ImportError:
        try:
            import fitz as pymupdf  # type: ignore[import-not-found,no-redef]
            return pymupdf
        except ImportError as import_error:
            raise RuntimeError("plain PyMuPDF fallback unavailable") from import_error


def _page_text(page: object) -> str:
    get_text = getattr(page, "get_text")
    text = get_text("text")
    return text if isinstance(text, str) else ""


def _selected_pages(pdf_path: Path, pages: list[int] | None) -> list[int]:
    with _open_pdf(pdf_path) as doc:
        page_count = len(doc)
    selected = list(range(page_count)) if pages is None else pages
    invalid = [p + 1 for p in selected if p < 0 or p >= page_count]
    if invalid:
        raise RuntimeError(f"page range outside PDF length ({page_count} pages): {invalid[0]}")
    if not selected:
        raise RuntimeError("page range selected no pages")
    return selected


def _batches(items: list[int], size: int) -> list[list[int]]:
    return [items[i:i + size] for i in range(0, len(items), size)]


def _source_signature(pdf_path: Path) -> dict[str, int]:
    st = Path(_windows_long_path(pdf_path)).stat()
    return {"size": st.st_size, "mtime_ns": st.st_mtime_ns}


def _sample_page_indexes(page_count: int, max_pages: int) -> list[int]:
    if page_count <= 0 or max_pages <= 0:
        return []
    if page_count <= max_pages:
        return list(range(page_count))
    if max_pages == 1:
        return [0]
    indexes = {0, page_count - 1}
    slots = max_pages - len(indexes)
    for i in range(1, slots + 1):
        indexes.add(round(i * (page_count - 1) / (slots + 1)))
    return sorted(indexes)


def has_text_layer(pdf_path: Path, max_pages: int = 5, min_chars: int = 24) -> bool:
    """Cheap scheduling probe: sample a few pages with plain PyMuPDF text.

    This deliberately does not OCR. It only answers whether the PDF likely
    has an extractable text layer, so Node can run text PDFs before scanned
    PDFs whose OCR path is much slower.
    """
    with _open_pdf(pdf_path) as doc:
        chars = 0
        for page_index in _sample_page_indexes(len(doc), max_pages):
            chars += len(_page_text(doc[page_index]).strip())
            if chars >= min_chars:
                return True
    return False


def _resume_dir_for(out_path: Path) -> Path:
    return out_path.with_name(f"{out_path.name}.batches")


def _resume_meta(
    pdf_path: Path,
    page_batches: list[list[int]],
    batch_size: int,
    ocr_max_mpix: float,
) -> dict[str, object]:
    return {
        "version": 5,
        "source": str(pdf_path),
        "source_signature": _source_signature(pdf_path),
        "page_batches": page_batches,
        "batch_size": batch_size,
        "ocr_max_mpix": ocr_max_mpix,
    }


def _prepare_resume_dir(
    resume_dir: Path,
    pdf_path: Path,
    page_batches: list[list[int]],
    batch_size: int,
    ocr_max_mpix: float,
) -> None:
    expected = _resume_meta(pdf_path, page_batches, batch_size, ocr_max_mpix)
    meta_path = resume_dir / "meta.json"
    if resume_dir.exists():
        try:
            current = json.loads(meta_path.read_text(encoding="utf-8"))
        except Exception:
            current = None
        if current != expected:
            shutil.rmtree(resume_dir, ignore_errors=True)
    resume_dir.mkdir(parents=True, exist_ok=True)
    meta_path.write_text(json.dumps(expected, ensure_ascii=False, indent=2), encoding="utf-8")
    shutil.rmtree(resume_dir / BATCH_WORK_DIR, ignore_errors=True)


def _resume_batch_paths(resume_dir: Path, batch_index: int) -> tuple[Path, Path]:
    batch_note = resume_dir / f"batch-{batch_index:04d}.md"
    batch_meta = resume_dir / f"batch-{batch_index:04d}.json"
    return batch_note, batch_meta


def _is_relative_to(path: Path, parent: Path) -> bool:
    try:
        resolved_path = Path(_strip_windows_extended_prefix(str(_resolve_path(path))))
        resolved_parent = Path(_strip_windows_extended_prefix(str(_resolve_path(parent))))
        resolved_path.relative_to(resolved_parent)
        return True
    except ValueError:
        return False


def _read_resume_batch(
    resume_dir: Path,
    page_batch: list[int],
    batch_index: int,
    batch_count: int,
) -> tuple[int, str, bool] | None:
    batch_note, batch_meta = _resume_batch_paths(resume_dir, batch_index)
    if not batch_note.is_file() or not batch_meta.is_file():
        return None
    try:
        meta = json.loads(batch_meta.read_text(encoding="utf-8"))
    except Exception:
        return None
    if meta.get("pages") != page_batch:
        return None
    _log(f"batch {batch_index}/{batch_count} pages {_page_span(page_batch)} resumed")
    return batch_index, str(batch_note), bool(meta.get("has_text"))


def _persist_resume_batch(
    resume_dir: Path,
    page_batch: list[int],
    result: tuple[int, str, bool],
) -> tuple[int, str, bool]:
    batch_index, batch_note_raw, has_text = result
    final_note, final_meta = _resume_batch_paths(resume_dir, batch_index)
    final_note_tmp = final_note.with_suffix(f"{final_note.suffix}.tmp")
    final_meta_tmp = final_meta.with_suffix(f"{final_meta.suffix}.tmp")

    try:
        final_note_tmp.unlink(missing_ok=True)
    except OSError:
        pass
    _replace(batch_note_raw, final_note_tmp)
    final_meta_tmp.write_text(
        json.dumps({"pages": page_batch, "has_text": has_text}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    _replace(final_note_tmp, final_note)
    _replace(final_meta_tmp, final_meta)
    return batch_index, str(final_note), has_text


def _ocr_dpi_for_pages(
    pdf_path: Path,
    pages: list[int],
    *,
    base_dpi: int = DEFAULT_OCR_DPI,
    max_mpix: float = DEFAULT_OCR_MAX_MPIX,
) -> int:
    max_pixels = max_mpix * 1_000_000
    dpi = base_dpi
    with _open_pdf(pdf_path) as doc:
        for page_index in pages:
            rect = doc[page_index].rect
            rendered_pixels = (rect.width / 72 * base_dpi) * (rect.height / 72 * base_dpi)
            if rendered_pixels > max_pixels:
                page_dpi = int((max_pixels / (rect.width * rect.height)) ** 0.5 * 72)
                dpi = min(dpi, max(72, page_dpi))
    return dpi


def _plain_text_for_pages(
    pdf_path: Path,
    pages: list[int],
    *,
    include_title: bool,
    allow_empty_pages: bool,
    ocr_dpi: int | None = None,
) -> tuple[str, bool]:
    try:
        with _open_pdf(pdf_path) as doc:
            chunks: list[str] = []
            has_text = False
            for page_index in pages:
                page = doc[page_index]
                text = _page_text(page).strip()
                if not text and ocr_dpi is not None:
                    from ocr_extract import extract_text

                    _log(f"OCR fallback on page {page_index + 1}")
                    text = extract_text(page.get_pixmap(dpi=ocr_dpi, alpha=False).tobytes("png"))
                if text:
                    has_text = True
                    chunks.append(_page_marked_markdown(page_index + 1, f"## Page {page_index + 1}\n\n{text}"))
                elif not allow_empty_pages:
                    _log(f"skipping page {page_index + 1}: no extractable text layer")
            title = pdf_path.stem.replace("_", " ").replace("-", " ").strip() or pdf_path.name
            body = "\n\n".join(chunks)
            if body:
                prefix = f"# {title}\n\n" if include_title else ""
                return f"{prefix}{body}\n", has_text
            if allow_empty_pages:
                return "", False
            raise RuntimeError("no extractable text layer")
    except Exception:
        raise


def _page_marked_markdown(page_number: int, text: str) -> str:
    body = text.strip()
    if not body:
        return ""
    if body.startswith(f"<!-- stashbase-pdf-page: {page_number} -->"):
        return body
    return f"<!-- stashbase-pdf-page: {page_number} -->\n\n{body}"


def _convert_batch_plain_text_worker(
    args: tuple[str, list[int], int, int, str, float],
    reason: str,
    *,
    ocr: bool = True,
) -> tuple[int, str, bool]:
    pdf_path_raw, page_batch, batch_index, _batch_count, _tmp_parent_raw, ocr_max_mpix = args
    _log(
        f"PDF batch failed for pages {_page_span(page_batch)}; "
        f"using {'text/OCR' if ocr else 'text-only'} fallback ({reason})"
    )
    batch_text, has_text = _plain_text_for_pages(
        Path(pdf_path_raw),
        page_batch,
        include_title=False,
        allow_empty_pages=ocr,
        ocr_dpi=_ocr_dpi_for_pages(Path(pdf_path_raw), page_batch, max_mpix=ocr_max_mpix) if ocr else None,
    )
    return _store_batch(args, batch_text.strip(), has_text)


def _store_batch(
    args: tuple[str, list[int], int, int, str, float],
    batch_text: str,
    has_text: bool,
) -> tuple[int, str, bool]:
    """Write one batch's Markdown to a scratch note and log the `done` line
    that `server/pdf.ts` parses for progress."""
    _pdf_path_raw, page_batch, batch_index, batch_count, tmp_parent_raw, _ocr_max_mpix = args
    batch_note: Path | None = None
    try:
        tmp_fd, batch_note_name = tempfile.mkstemp(
            prefix=f"b{batch_index:04d}-",
            suffix=".md",
            dir=tmp_parent_raw,
            text=True,
        )
        batch_note = Path(batch_note_name)
        with os.fdopen(tmp_fd, "w", encoding="utf-8") as out:
            out.write(batch_text + ("\n" if batch_text else ""))
    except Exception:
        if batch_note is not None:
            try:
                batch_note.unlink(missing_ok=True)
            except OSError:
                pass
        raise
    _log(f"batch {batch_index}/{batch_count} pages {_page_span(page_batch)} done")
    return batch_index, str(batch_note), has_text


def _convert_batch_fast_worker(
    args: tuple[str, list[int], int, int, str, float],
) -> tuple[int, str, bool]:
    """Read native PDF text directly via PyMuPDF and invoke RapidOCR only on
    pages that have no extractable text layer."""
    pdf_path_raw, page_batch, batch_index, batch_count, _tmp_parent_raw, ocr_max_mpix = args
    pdf_path = Path(pdf_path_raw)
    _log(f"batch {batch_index}/{batch_count} pages {_page_span(page_batch)} started")
    ocr_dpi = _ocr_dpi_for_pages(pdf_path, page_batch, max_mpix=ocr_max_mpix)
    if ocr_dpi < DEFAULT_OCR_DPI:
        _log(
            f"batch {batch_index}/{batch_count} pages {_page_span(page_batch)} using ocr_dpi={ocr_dpi} "
            f"(cap {ocr_max_mpix:g}MP/page)"
        )
    batch_text, has_text = _plain_text_for_pages(
        pdf_path,
        page_batch,
        include_title=False,
        allow_empty_pages=True,
        ocr_dpi=ocr_dpi,
    )
    result = _store_batch(args, batch_text.strip(), has_text)
    del batch_text
    gc.collect()
    return result


def _batch_child_main(
    out_queue: "multiprocessing.Queue[tuple[str, tuple[int, str, bool] | str]]",
    args: tuple[str, list[int], int, int, str, float],
    fallback_reason: str | None = None,
) -> None:
    faulthandler.enable()
    try:
        if fallback_reason is not None:
            result = _convert_batch_plain_text_worker(args, fallback_reason, ocr=False)
        else:
            result = _convert_batch_fast_worker(args)
        out_queue.put(("ok", result))
    except BaseException:
        out_queue.put(("err", traceback.format_exc()))


def _multiprocessing_context() -> multiprocessing.context.BaseContext:
    # Native PDF/OCR libraries (PyMuPDF, OpenBLAS, ONNXRuntime) initialize
    # threads in the parent before worker launch. Always prefer "spawn" so
    # Linux never forks a multithreaded native process.
    methods = multiprocessing.get_all_start_methods()
    if "spawn" in methods:
        return multiprocessing.get_context("spawn")
    return multiprocessing.get_context()


class _BatchWorkerInterrupted(RuntimeError):
    """A worker could not report an extraction result."""


def _run_batch_child(
    args: tuple[str, list[int], int, int, str, float],
    batch_timeout_s: float,
    fallback_reason: str | None = None,
) -> tuple[int, str, bool]:
    ctx = _multiprocessing_context()
    out_queue = ctx.Queue(maxsize=1)
    proc = ctx.Process(target=_batch_child_main, args=(out_queue, args, fallback_reason))
    result_item: tuple[str, tuple[int, str, bool] | str] | None = None
    try:
        proc.start()
        deadline = time.monotonic() + batch_timeout_s
        # Drain the queue before joining so large payloads/tracebacks cannot
        # block the child's queue feeder thread on the OS pipe buffer.
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                result_item = out_queue.get(timeout=min(0.2, remaining))
                break
            except queue.Empty:
                if not proc.is_alive():
                    try:
                        result_item = out_queue.get_nowait()
                    except queue.Empty:
                        pass
                    break
        if result_item is not None:
            proc.join(min(5.0, max(0.5, deadline - time.monotonic())))
        if proc.is_alive():
            proc.terminate()
            proc.join(5)
            if proc.is_alive():
                proc.kill()
                proc.join()
            if result_item is None:
                raise _BatchWorkerInterrupted(f"batch timed out after {batch_timeout_s:g}s")
        if result_item is None:
            if proc.exitcode != 0:
                raise _BatchWorkerInterrupted(f"batch worker exited {proc.exitcode}")
            raise _BatchWorkerInterrupted("batch worker exited without a result")
        status, payload = result_item
    finally:
        out_queue.close()
        out_queue.cancel_join_thread()
        if not proc.is_alive():
            proc.close()

    if status == "ok":
        return payload  # type: ignore[return-value]
    if status == "err":
        raise RuntimeError(str(payload).strip())
    raise RuntimeError(f"batch worker returned unknown status {status!r}")


def _run_batch_with_timeout(
    args: tuple[str, list[int], int, int, str, float],
    batch_timeout_s: float,
) -> tuple[int, str, bool]:
    if batch_timeout_s == 0:
        return _convert_batch_fast_worker(args)
    try:
        return _run_batch_child(args, batch_timeout_s, None)
    except _BatchWorkerInterrupted as err:
        # The plain extractor still calls native code. Isolate it from the
        # parent too, and skip OCR because it may have caused the interruption.
        try:
            return _run_batch_child(args, batch_timeout_s, str(err))
        except _BatchWorkerInterrupted as fallback_error:
            raise RuntimeError(f"{err}; text-only fallback: {fallback_error}") from fallback_error


def _run_batches(
    pdf_path: Path,
    page_batches: list[list[int]],
    tmp_parent: Path,
    ocr_max_mpix: float,
    batch_timeout_s: float,
    resume_dir: Path,
) -> list[tuple[int, str, bool]]:
    args = [
        (str(pdf_path), page_batch, index, len(page_batches), str(tmp_parent), ocr_max_mpix)
        for index, page_batch in enumerate(page_batches, start=1)
    ]
    results: list[tuple[int, str, bool]] = []
    for arg in args:
        _pdf_path_raw, page_batch, batch_index, batch_count, _tmp_parent_raw, _ocr_max_mpix = arg
        resumed = _read_resume_batch(resume_dir, page_batch, batch_index, batch_count)
        if resumed is not None:
            results.append(resumed)
            continue
        result = _run_batch_with_timeout(arg, batch_timeout_s)
        results.append(_persist_resume_batch(resume_dir, page_batch, result))
    return results


def _effective_batch_size(pdf_path: Path, batch_size: int | None) -> int:
    if batch_size is not None:
        return batch_size
    if has_text_layer(pdf_path):
        return FAST_TEXT_BATCH_SIZE
    return DEFAULT_BATCH_SIZE


def convert_with_pymupdf(
    pdf_path: Path,
    out_path: Path,
    pages: list[int] | None = None,
    batch_size: int | None = None,
    ocr_max_mpix: float = DEFAULT_OCR_MAX_MPIX,
    batch_timeout_s: float = DEFAULT_BATCH_TIMEOUT_S,
) -> None:
    """Extract Markdown text in resumable page batches.

    Native PDF text is read directly with PyMuPDF and local RapidOCR runs only
    on pages without an extractable text layer."""
    pdf_path = Path(_windows_long_path(pdf_path))
    out_path = Path(_windows_long_path(out_path, threshold=WINDOWS_OUT_PATH_THRESHOLD))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_fd, tmp_note_name = tempfile.mkstemp(
        prefix=f"{out_path.name}.tmp-",
        dir=str(out_path.parent),
        text=True,
    )
    os.close(tmp_fd)
    tmp_note = Path(tmp_note_name)
    try:
        selected_pages = _selected_pages(pdf_path, pages)
        effective_batch_size = _effective_batch_size(pdf_path, batch_size)
        wrote_any_text = False
        wrote_body = False
        title = pdf_path.stem.replace("_", " ").replace("-", " ").strip() or pdf_path.name
        page_batches = _batches(selected_pages, effective_batch_size)
        resume_dir = _resume_dir_for(out_path)
        _prepare_resume_dir(resume_dir, pdf_path, page_batches, effective_batch_size, ocr_max_mpix)
        batch_parent = resume_dir / BATCH_WORK_DIR
        batch_parent.mkdir(parents=True, exist_ok=True)
        try:
            results = _run_batches(
                pdf_path,
                page_batches,
                batch_parent,
                ocr_max_mpix,
                batch_timeout_s,
                resume_dir,
            )
            with tmp_note.open("w", encoding="utf-8") as out:
                out.write(f"# {title}\n\n")
                for (_batch_index, batch_note_raw, has_text), page_batch in zip(results, page_batches):
                    batch_note = Path(batch_note_raw)
                    is_resume_artifact = _is_relative_to(batch_note, resume_dir)
                    try:
                        wrote_any_text = wrote_any_text or has_text
                        batch_text = batch_note.read_text(encoding="utf-8").strip()
                        if batch_text:
                            if wrote_body:
                                out.write("\n\n")
                            page_start = page_batch[0] + 1
                            page_end = page_batch[-1] + 1
                            if page_start == page_end:
                                out.write(f"<!-- stashbase-pdf-pages: {page_start} -->\n\n")
                            else:
                                out.write(f"<!-- stashbase-pdf-pages: {page_start}-{page_end} -->\n\n")
                            out.write(batch_text)
                            out.write("\n")
                            wrote_body = True
                        out.flush()
                    finally:
                        if not is_resume_artifact:
                            try:
                                batch_note.unlink(missing_ok=True)
                            except OSError:
                                pass
                if not wrote_any_text:
                    # Like image OCR, a completed textless PDF is not evidence.
                    # Publish only its marker, not a searchable synthetic title.
                    out.seek(0)
                    out.truncate()
                out.write(f"\n\n{PDF_COMPLETE_MARKER}\n")
        finally:
            shutil.rmtree(batch_parent, ignore_errors=True)
        _replace(tmp_note, out_path)
        shutil.rmtree(resume_dir, ignore_errors=True)
    except Exception:
        try:
            tmp_note.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def main() -> int:
    faulthandler.enable()
    parser = argparse.ArgumentParser(description="PDF → markdown text extraction for StashBase.")
    parser.add_argument(
        "--probe-text-layer",
        action="store_true",
        help="Probe whether the PDF has extractable text. Exit 0=text, 10=scanned/no text.",
    )
    parser.add_argument(
        "--probe-pages",
        type=parse_batch_size,
        default=5,
        help="Maximum number of pages to sample for --probe-text-layer.",
    )
    parser.add_argument("pdf")
    parser.add_argument("out_path", nargs="?", help="Target AppData markdown path.")
    parser.add_argument("--pages", type=parse_page_range, help="1-based inclusive page range, e.g. 3 or 3-10.")
    env_batch_size = os.environ.get("STASHBASE_PDF_BATCH_SIZE")
    parser.add_argument(
        "--batch-size",
        type=parse_batch_size,
        default=parse_batch_size(env_batch_size) if env_batch_size else None,
        help=f"Pages per extraction batch. Default: {FAST_TEXT_BATCH_SIZE} for text PDFs, {DEFAULT_BATCH_SIZE} otherwise.",
    )
    parser.add_argument(
        "--ocr-max-mpix",
        type=parse_positive_float,
        default=parse_positive_float(os.environ.get("STASHBASE_PDF_OCR_MAX_MPIX", str(DEFAULT_OCR_MAX_MPIX))),
        help=f"Maximum OCR render size per page in megapixels. Default: {DEFAULT_OCR_MAX_MPIX:g}.",
    )
    parser.add_argument(
        "--batch-timeout-s",
        type=parse_non_negative_float,
        default=parse_non_negative_float(os.environ.get("STASHBASE_PDF_BATCH_TIMEOUT_S", str(DEFAULT_BATCH_TIMEOUT_S))),
        help=f"Seconds before a page batch falls back to plain text. Use 0 to disable. Default: {DEFAULT_BATCH_TIMEOUT_S:g}.",
    )
    args = parser.parse_args()

    pdf_path = _resolve_path(args.pdf)
    if not pdf_path.is_file():
        _log(f"not a file: {pdf_path}")
        return 2

    if args.probe_text_layer:
        try:
            if has_text_layer(pdf_path, max_pages=args.probe_pages):
                _log("text layer detected")
                return 0
            _log("no text layer detected")
            return 10
        except Exception as err:
            _log(f"text-layer probe failed: {err}")
            return 2

    if not args.out_path:
        _log("out_path is required")
        return 2
    out_path = _resolve_path(args.out_path, threshold=WINDOWS_OUT_PATH_THRESHOLD)

    try:
        convert_with_pymupdf(
            pdf_path,
            out_path,
            args.pages,
            args.batch_size,
            args.ocr_max_mpix,
            args.batch_timeout_s,
        )
    except Exception as err:
        _log(f"pymupdf failed: {err}")
        return 1
    return 0


if __name__ == "__main__":
    multiprocessing.freeze_support()
    sys.exit(main())
