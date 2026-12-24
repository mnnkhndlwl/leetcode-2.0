"""Record check-reference.js results in eval.xlsx. Called by that script.

Only the two "Check:" columns are written. Rows are matched by run id and file
name, so results from one run never land on another run's rows.
Needs: python3 with openpyxl.
"""

import json
import sys
from pathlib import Path

import openpyxl
from openpyxl.styles import Alignment, Font, PatternFill

SHEET = Path(__file__).parent / "eval.xlsx"
COLUMNS = {"Check: reference solution (JS)": 30, "Check: details": 45}
FILLS = {"pass": "D4EDDA", "fail": "F8D7DA", "skipped": "E2E3E5"}


def column_for(ws, header, width):
    """Find the column with this header, or add it after the last one."""
    for cell in ws[1]:
        if cell.value == header:
            return cell.column
    cell = ws.cell(1, ws.max_column + 1, header)
    cell.font = Font(name="Arial", size=10, bold=True)
    cell.alignment = Alignment(wrap_text=True, vertical="top")
    ws.column_dimensions[cell.column_letter].width = width
    return cell.column


def main():
    if (SHEET.parent / f"~${SHEET.name}").exists():
        sys.exit("eval.xlsx is open in Excel. Close it and run the check again.")

    data = json.loads(Path(sys.argv[1]).read_text())
    by_key = {f"{data['runId']}/{r['file']}": r for r in data["results"]}

    wb = openpyxl.load_workbook(SHEET)
    ws = wb.active
    status_col, detail_col = (column_for(ws, h, w) for h, w in COLUMNS.items())

    updated = 0
    for row in range(2, ws.max_row + 1):
        key = "/".join(str(ws.cell(row, 1).value or "").split("/")[-2:])
        result = by_key.get(key)
        if result is None:
            continue
        for col, value in ((status_col, result["status"]), (detail_col, result["detail"])):
            cell = ws.cell(row, col)
            cell.value = value or None
            cell.font = Font(name="Arial", size=10)
            cell.alignment = Alignment(wrap_text=True, vertical="top")
        ws.cell(row, status_col).fill = PatternFill("solid", fgColor=FILLS[result["status"]])
        updated += 1

    wb.save(SHEET)
    print(f"Updated {updated} of {len(by_key)} drafts in {SHEET.name}")


main()
