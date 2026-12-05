"""Generate the synthetic Lantern Bay Rowing Club project for the six-fix report."""

import argparse
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile


def create_project(root: Path) -> None:
    root.mkdir()
    markup = {
        "archive/club-site/regatta-results.htm": (
            '<meta charset="windows-1252"><h1>Autumn regatta – results</h1>'
            "<p>Entry fee €12. Café opens at 8:00. Zoë’s crew is rowing.</p>"
            '<a href="history.htm">Club history</a>'
        ),
        "archive/club-site/history.htm": (
            '<meta charset="windows-1252"><p>Club café opened in 1998.</p>'
            '<a href="../../minutes/2026-06-summer-meeting.md">Summer minutes</a>'
        ),
    }
    text = {
        "index.md": "# Lantern Bay Rowing Club\n\n[Summer minutes](minutes/2026-06-summer-meeting.md)\n",
        "index.html": '<a href="minutes/2026-06-summer-meeting.md">Summer minutes</a>',
        "minutes/2026-03-spring-meeting.md": (
            "# Spring meeting\n\n[Next meeting](2026-06-summer-meeting.md)\n"
        ),
        "minutes/2026-06-summer-meeting.md": "# Summer meeting\n\nPlan the autumn regatta.\n",
    }
    archive = BytesIO()
    with ZipFile(archive, "w") as bundle:
        bundle.writestr("race-timings.csv", "crew,seconds\nLantern Bay,128\n")
    files = {
        **{name: value.encode("cp1252") for name, value in markup.items()},
        **{name: value.encode("utf-8") for name, value in text.items()},
        "exports/race-timings.zip": archive.getvalue(),
        "forms/damaged-scan.pdf": b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        "legacy/old-newsletter.txt": "Café night: €3 entry. Zoë’s crew won.\n".encode("cp1252"),
        "legacy/utf16-newsletter.txt": "Soirée rowing results\n".encode("utf-16"),
        # The legacy Word path is refused by format before parsing its contents.
        "legacy/boat-inventory.doc": bytes.fromhex("d0cf11e0a1b11ae1") + b"Fixture",
    }
    for relative, content in files.items():
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path, help="New project folder in an existing directory")
    args = parser.parse_args()
    try:
        create_project(args.folder)
    except FileExistsError:
        parser.error(f"Project folder already exists: {args.folder}")
