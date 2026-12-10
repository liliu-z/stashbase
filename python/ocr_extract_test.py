from __future__ import annotations

import importlib.util
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import ocr_extract


class OcrExtractTest(unittest.TestCase):
    def test_empty_ocr_is_a_successful_textless_result(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            source = root / "blank.png"
            output = root / "blank.md"
            source.write_bytes(b"image fixture")

            with (
                mock.patch.object(ocr_extract, "extract_text", return_value=""),
                mock.patch.object(sys, "argv", ["ocr_extract.py", str(source), str(output)]),
            ):
                result = ocr_extract.main()

            self.assertEqual(result, 0)
            self.assertEqual(
                output.read_text(encoding="utf-8"),
                f"{ocr_extract.OCR_COMPLETE_MARKER}\n",
            )

    def test_near_one_downscale_ocr_does_not_segfault_in_cv2_resize(self) -> None:
        # OpenCV 4.14.0.94 and 5.0.0.93 bundle KleidiCV 26.03, whose arm64
        # CV_8UC3 INTER_LINEAR resize reads past the last source row when the
        # downscale ratio is just below 1.0 (opencv/opencv#29794). RapidOCR's
        # DetResizeForTest rounds image sides to multiples of 32 and hits this
        # path in resize_image_type0. Run in a subprocess so a native crash
        # fails the test cleanly.
        if (
            importlib.util.find_spec("cv2") is None
            or importlib.util.find_spec("rapidocr_onnxruntime") is None
            or importlib.util.find_spec("PIL") is None
        ):
            self.skipTest("OCR dependencies are not installed (pnpm setup:python-extract)")

        script = """
import ctypes
import mmap
import sys
import tempfile
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, sys.argv[1])
import ocr_extract

# 1. Guard-page check on POSIX: any read past the end of the CV_8UC3 buffer
# immediately raises SIGBUS/SIGSEGV instead of depending on heap layout.
rows, cols = 2598, 1736
if sys.platform != "win32":
    libc = ctypes.CDLL(None)
    libc.mprotect.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int]
    libc.mprotect.restype = ctypes.c_int
    page = mmap.PAGESIZE
    nbytes = rows * cols * 3
    total = ((nbytes + page - 1) // page) * page + page
    buf = mmap.mmap(-1, total, prot=mmap.PROT_READ | mmap.PROT_WRITE)
    base = ctypes.addressof(ctypes.c_char.from_buffer(buf))
    assert libc.mprotect(base + total - page, page, 0) == 0
    arr = np.frombuffer(buf, dtype=np.uint8, count=nbytes, offset=total - page - nbytes).reshape((rows, cols, 3))
    arr[:] = 128
    out = cv2.resize(arr, (1728, 2592), interpolation=cv2.INTER_LINEAR)
    assert out.shape == (2592, 1728, 3)
    del arr
    buf.close()
else:
    out = cv2.resize(np.zeros((rows, cols, 3), np.uint8), (1728, 2592), interpolation=cv2.INTER_LINEAR)
    assert out.shape == (2592, 1728, 3)

# 2. End-to-end RapidOCR through ocr_extract on dimensions that round down
# just below 1.0 (1900x2500 -> 1888x2496) via both PNG bytes and file path.
with tempfile.TemporaryDirectory() as tmp:
    img = Image.new("RGB", (1900, 2500), "white")
    ImageDraw.Draw(img).text((120, 120), "StashBase OCR 2026", fill="black")
    png = Path(tmp) / "scan.png"
    img.save(png)
    ocr_extract.extract_text(png.read_bytes())
    ocr_extract.extract_text(png)
"""
        proc = subprocess.run(
            [sys.executable, "-c", script, str(Path(__file__).parent)],
            capture_output=True,
            text=True,
            timeout=120,
        )
        self.assertEqual(
            proc.returncode,
            0,
            f"OCR resize subprocess failed (exit {proc.returncode}): {proc.stderr or proc.stdout}",
        )


if __name__ == "__main__":
    unittest.main()
