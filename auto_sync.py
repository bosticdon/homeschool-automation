"""
Carolina Hybrid ClassReach -> Homeschool Dashboard sync.

What it does on each run:
  1. Logs in to ClassReach (Firefox via Playwright).
  2. Reads the weekly agenda from ClassReach's own JSON feed
     (/Agenda/GetAgendaForWeek) and appends any new items to the dashboard
     sheet, keeping every earlier week and every completion check intact.
  3. Downloads the weekly agenda PDF (/Agenda/DownloadAgendaForWeek) into
     ./agendas/ (the workflow uploads it as a run artifact) and, on Mondays,
     emails it if Yahoo credentials are configured.
  4. Reads every class's Grades page for each student and rewrites the
     "Missing" tab with missing work, zeros, and upcoming due items
     (projects and tests flagged).

Credentials come ONLY from environment variables / GitHub secrets:
  CLASSREACH_USER, CLASSREACH_PASS            (required)
  GCP_SERVICE_ACCOUNT_KEY or GOOGLE_SHEETS_JSON (service-account JSON)
  YAHOO_EMAIL, YAHOO_APP_PASS                  (optional, emails the PDF)
  AGENDA_EMAIL_TO                              (optional, defaults to YAHOO_EMAIL)
  SHEET_ID                                     (optional, defaults to the dashboard sheet's ID)
"""

import json
import os
import re
import smtplib
import sys
from datetime import date, datetime, timedelta
from email.message import EmailMessage
from html import unescape
from pathlib import Path
from zoneinfo import ZoneInfo

sys.stdout.reconfigure(line_buffering=True)

BASE_URL = "https://carolinahybrid.classreach.com"
TZ = ZoneInfo("America/New_York")
SHEET_ID = os.getenv("SHEET_ID", "1joCg9NZiCzTPAhiIt-LXiT6UVVnTzL19788BVZ1JqA4")  # "classreach dasbhoard"
MISSING_TAB = "Missing"
UPCOMING_DAYS = 14
SKIP_SECTIONS = re.compile(r"lunch|recess|chapel", re.I)
PROJECT_WORDS = re.compile(r"project|test|exam|quiz|essay|paper|report|presentation|lab", re.I)
AGENDA_DIR = Path("agendas")
DEBUG_DIR = Path("debug")

AGENDA_HEADERS = ["Completed", "Day", "Student", "Subject", "Assignment", "Details / Notes"]
MISSING_HEADERS = ["Type", "Kind", "Student", "Class", "Category", "Assignment",
                   "Due Date", "Grade", "Days", "Teacher Comment", "Last Checked"]


# ---------------------------------------------------------------------------
# Pure helpers (unit-tested in tests/test_sync.py)
# ---------------------------------------------------------------------------

def today_local() -> date:
    return datetime.now(TZ).date()


def week_monday(d: date) -> date:
    """Monday of the school week to sync. Weekends roll forward to next Monday."""
    if d.weekday() >= 5:
        return d + timedelta(days=7 - d.weekday())
    return d - timedelta(days=d.weekday())


def clean_html(text) -> str:
    if not text:
        return ""
    text = re.sub(r"<\s*(br|/p|/li|/div)\s*/?>", "\n", str(text), flags=re.I)
    text = re.sub(r"<[^>]+>", " ", text)
    text = unescape(text)
    lines = [re.sub(r"[ \t ]+", " ", ln).strip() for ln in text.splitlines()]
    return " ".join(ln for ln in lines if ln)


def agenda_json_to_rows(data: dict) -> list:
    """Turn a GetAgendaForWeek payload into dashboard rows (A-F)."""
    rows = []
    for day in data.get("DatedAgendaLists") or []:
        for user in day.get("UserAgendaLists") or []:
            student = (user.get("UserName") or "").strip()
            for item in user.get("AgendaItems") or []:
                due = (item.get("DueDate") or "")[:10]
                name = (item.get("Name") or "").strip()
                if not due or not name:
                    continue
                rows.append([
                    False,
                    due,
                    student,
                    (item.get("AgendaSource") or "General").strip(),
                    name,
                    clean_html(item.get("Description")),
                ])
    return rows


def normalize_sheet_date(value) -> str:
    """Return YYYY-MM-DD for the many ways a date can come back from Sheets."""
    s = str(value or "").strip()
    if not s:
        return ""
    if re.fullmatch(r"\d+(\.\d+)?", s):  # Sheets serial number
        return (date(1899, 12, 30) + timedelta(days=int(float(s)))).isoformat()
    m = re.match(r"(\d{4})-(\d{2})-(\d{2})T(\d{2})", s)
    if m:  # ISO timestamp, e.g. 2026-08-17T04:00:00.000Z (midnight Eastern in UTC)
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        return dt.astimezone(TZ).date().isoformat()
    for fmt in ("%Y-%m-%d", "%m/%d/%Y", "%m/%d/%y", "%a, %b %d, %Y", "%b %d, %Y"):
        try:
            return datetime.strptime(s, fmt).date().isoformat()
        except ValueError:
            pass
    return s.lower()


def row_key(day, student, subject, assignment) -> tuple:
    norm = lambda v: re.sub(r"\s+", " ", str(v or "")).strip().lower()
    return (normalize_sheet_date(day), norm(student), norm(subject), norm(assignment))


def new_agenda_rows(existing: list, fresh: list) -> list:
    """Rows from `fresh` that are not already in the sheet (dedup on day/student/subject/assignment)."""
    seen = {row_key(*(r + [""] * 6)[1:5]) for r in existing if len(r) >= 5}
    out = []
    for r in fresh:
        k = row_key(*r[1:5])
        if k not in seen:
            seen.add(k)
            out.append(r)
    return out


def due_to_date(due_text: str, today: date):
    """'Nov 19' -> date, inferring the school year (Jul-Jun)."""
    due_text = (due_text or "").strip()
    if not due_text:
        return None
    for fmt in ("%b %d, %Y", "%m/%d/%Y"):
        try:
            return datetime.strptime(due_text, fmt).date()
        except ValueError:
            pass
    try:
        md = datetime.strptime(due_text, "%b %d")
    except ValueError:
        return None
    start_year = today.year if today.month >= 7 else today.year - 1
    year = start_year if md.month >= 7 else start_year + 1
    return date(year, md.month, md.day)


def parse_earned(grade_text: str):
    """'53 / 100' -> 53.0 ; ' / 100' -> None (not graded yet)."""
    left = (grade_text or "").split("/")[0].strip()
    if not left:
        return None
    try:
        return float(left)
    except ValueError:
        return left  # e.g. "Ex", "M"


def classify_grade_rows(entries: list, today: date) -> list:
    """
    entries: dicts with student, section, term, category, name, grade, due, comment
    Returns rows for the Missing tab: Missing (past due, no grade),
    Zero (graded 0 or marked M), Upcoming (due in the next UPCOMING_DAYS days, no grade).
    """
    norm = lambda s: re.sub(r"[^a-z0-9]", "", str(s or "").lower())
    key = lambda e: (e.get("student"), e.get("section"), norm(e.get("name")))
    # Classes like Honors/Non-Honors Physical Science list every item twice; only one copy is
    # ever graded. If any copy has a grade, the item is not missing.
    graded = {key(e) for e in entries if re.match(r"\s*\d", e.get("grade") or "")}
    out, seen = [], set()
    for e in entries:
        if "/" not in (e.get("grade") or ""):      # extra-credit slots have no points possible
            continue
        if re.match(r"^((non )?honors:\s*)?(class )?participation$", (e.get("category") or "").strip(), re.I):
            continue                                 # participation-only categories aren't assignments
        due = due_to_date(e.get("due"), today)
        if not due:
            continue
        earned = parse_earned(e.get("grade"))
        if earned is None and key(e) in graded:
            continue
        kind = "Project/Test" if PROJECT_WORDS.search(f"{e.get('category','')} {e.get('name','')}") else "Assignment"
        days = (due - today).days
        if earned is None and days < 0:
            typ = "Missing"
        elif earned == 0 or (isinstance(earned, str) and earned.upper() in {"M", "MISSING", "Z"}):
            typ = "Zero"
        elif earned is None and 0 <= days <= UPCOMING_DAYS:
            typ = "Upcoming"
        else:
            continue
        if (typ,) + key(e) in seen:
            continue
        seen.add((typ,) + key(e))
        comment = (e.get("comment") or "").strip()
        category = re.sub(r"^(NON )?HONORS:\s*", "", e.get("category", ""), flags=re.I)
        out.append([typ, kind, e.get("student", ""), e.get("section", ""), category,
                    e.get("name", ""), due.isoformat(), (e.get("grade") or "").strip(),
                    days, "" if comment.lower() == "none" else comment,
                    datetime.now(TZ).strftime("%Y-%m-%d %H:%M")])
    order = {"Missing": 0, "Zero": 1, "Upcoming": 2}
    out.sort(key=lambda r: (order[r[0]], r[6], r[2]))
    return out


def clean_section_name(text: str) -> str:
    # Sidebar links render as "Algebra 1\n6" (name, then a notification badge on
    # its own line); quick-access links as "Algebra 1 (Fall 2026) 94.98".
    lines = [ln.strip() for ln in (text or "").splitlines() if ln.strip()]
    t = lines[0] if lines else ""
    t = re.sub(r"\s*\(.*$", "", t)            # "(Fall 2026) 94.98"
    t = re.sub(r"\s+\d+\.\d+%?$", "", t)      # trailing grade like 94.98
    return re.sub(r"\s+", " ", t).strip()


# ---------------------------------------------------------------------------
# ClassReach (browser)
# ---------------------------------------------------------------------------

GRADES_JS = r"""
() => {
  const out = [];
  document.querySelectorAll('.section-container section').forEach(sec => {
    const termEl = sec.querySelector('.title, a');
    const term = termEl ? termEl.innerText.trim() : '';
    sec.querySelectorAll('.category').forEach(cat => {
      const head = cat.cloneNode(true);
      const tbl = head.querySelector('.grades-table'); if (tbl) tbl.remove();
      const category = head.innerText.trim().split(/\s[–-]\s|\(/)[0].trim();
      cat.querySelectorAll('.entry-row:not(.unit-average)').forEach(r => {
        const cols = [...r.children].filter(c => c.classList.contains('columns'));
        const spans = [...r.querySelectorAll('.grade-name > span')].filter(s => !s.classList.contains('hasNewNotification'));
        const name = spans.length ? spans[spans.length - 1].innerText.trim() : '';
        if (!name) return;
        out.push({
          term, category, name,
          grade: cols[1] ? cols[1].innerText.replace(/\s+/g, ' ').trim() : '',
          due: cols[2] ? cols[2].innerText.trim() : '',
          comment: cols[3] ? cols[3].innerText.replace(/\s+/g, ' ').trim() : ''
        });
      });
    });
  });
  return out;
}
"""

SECTION_LINKS_JS = r"""
() => [...document.querySelectorAll('a[href*="/Students/"][href*="/Sections/"]')]
  .map(a => ({ href: a.getAttribute('href'), text: a.innerText }))
"""


def save_debug(page, name):
    try:
        DEBUG_DIR.mkdir(exist_ok=True)
        page.screenshot(path=str(DEBUG_DIR / f"{name}.png"), full_page=True)
        (DEBUG_DIR / f"{name}.txt").write_text(f"URL: {page.url}\n\n{page.locator('body').inner_text()[:3000]}")
    except Exception as exc:  # debugging must never mask the real error
        print(f"(could not save debug output: {exc})")


def login(page, user, password):
    print("Opening ClassReach login page...")
    page.goto(f"{BASE_URL}/Login", wait_until="domcontentloaded")
    try:
        page.wait_for_selector("#Username", timeout=45000)  # allows time for a Cloudflare check
    except Exception:
        save_debug(page, "login_page_not_loaded")
        raise RuntimeError("Login form never appeared (likely blocked by Cloudflare). See the debug artifact.")
    page.fill("#Username", user)
    page.fill("#Password", password)
    page.click("#ClassReachLoginButton")
    try:
        page.wait_for_url(lambda url: "/login" not in url.lower(), timeout=30000)
    except Exception:
        save_debug(page, "login_failed")
        raise RuntimeError("Still on the login page after submitting. Check the CLASSREACH_USER / "
                           "CLASSREACH_PASS secrets (use the exact username you type, e.g. Lisabostic).")
    print(f"Logged in. Now at {page.url}")


def fetch_agenda(context, monday: date) -> dict:
    url = f"{BASE_URL}/Agenda/GetAgendaForWeek?weekDate={monday.isoformat()}&isSingleColumn=false&viewMode=Week"
    resp = context.request.get(url, headers={"X-Requested-With": "XMLHttpRequest"})
    if not resp.ok:
        raise RuntimeError(f"Agenda feed returned HTTP {resp.status}")
    return resp.json()


def download_agenda_pdf(context, monday: date):
    url = f"{BASE_URL}/Agenda/DownloadAgendaForWeek?weekDate={monday.isoformat()}"
    resp = context.request.get(url)
    body = resp.body()
    if not resp.ok or not body.startswith(b"%PDF"):
        print(f"Warning: agenda PDF download failed (HTTP {resp.status}).")
        return None
    AGENDA_DIR.mkdir(exist_ok=True)
    path = AGENDA_DIR / f"agenda_{monday.isoformat()}.pdf"
    path.write_bytes(body)
    print(f"Saved weekly agenda PDF: {path} ({len(body):,} bytes)")
    return path


def collect_grade_entries(page, students: dict) -> list:
    page.goto(f"{BASE_URL}/", wait_until="domcontentloaded")
    page.wait_for_timeout(2000)
    sections = {}
    for link in page.evaluate(SECTION_LINKS_JS):
        m = re.search(r"/Students/([0-9a-f-]{36})/Sections/([0-9a-f-]{36})", link["href"] or "", re.I)
        if not m:
            continue
        key = (m.group(1).lower(), m.group(2).lower())
        name = clean_section_name(link["text"])
        if key not in sections or (name and len(name) < len(sections[key])):
            sections[key] = name
    print(f"Found {len(sections)} class sections across {len({k[0] for k in sections})} students.")

    entries = []
    for (sid, secid), section_name in sections.items():
        if SKIP_SECTIONS.search(section_name):
            continue
        student = students.get(sid, sid[:8])
        page.goto(f"{BASE_URL}/Students/{sid}/Sections/{secid}/Grades", wait_until="domcontentloaded")
        try:
            page.wait_for_selector(".category", timeout=15000)
        except Exception:
            print(f"  {student} / {section_name}: no gradebook found, skipping")
            continue
        rows = page.evaluate(GRADES_JS)
        for r in rows:
            r.update(student=student, section=section_name)
        entries.extend(rows)
        print(f"  {student} / {section_name}: {len(rows)} gradebook items")
    return entries


# ---------------------------------------------------------------------------
# Google Sheets
# ---------------------------------------------------------------------------

def open_spreadsheet():
    creds_json = os.getenv("GCP_SERVICE_ACCOUNT_KEY") or os.getenv("GOOGLE_SHEETS_JSON")
    if not creds_json:
        print("Warning: no Google service-account key set; skipping Sheets update.")
        return None
    import gspread
    from google.oauth2.service_account import Credentials
    creds = Credentials.from_service_account_info(
        json.loads(creds_json),
        scopes=["https://www.googleapis.com/auth/spreadsheets", "https://www.googleapis.com/auth/drive"],
    )
    return gspread.authorize(creds).open_by_key(SHEET_ID)


def append_agenda(spreadsheet, rows: list):
    ws = spreadsheet.sheet1
    existing = ws.get_all_values()
    if not existing:
        ws.append_row(AGENDA_HEADERS)
    to_add = new_agenda_rows(existing, rows)
    if to_add:
        ws.append_rows(to_add, value_input_option="USER_ENTERED")
    print(f"Agenda: {len(rows)} items this week, {len(to_add)} new rows added "
          f"(existing rows and completion checks untouched).")


def write_missing(spreadsheet, rows: list):
    import gspread
    try:
        ws = spreadsheet.worksheet(MISSING_TAB)
    except gspread.WorksheetNotFound:
        ws = spreadsheet.add_worksheet(title=MISSING_TAB, rows=200, cols=len(MISSING_HEADERS))
    ws.clear()
    ws.update(values=[MISSING_HEADERS] + rows, range_name="A1", value_input_option="USER_ENTERED")
    counts = {t: sum(1 for r in rows if r[0] == t) for t in ("Missing", "Zero", "Upcoming")}
    print(f"Missing tab updated: {counts}")


# ---------------------------------------------------------------------------
# Email
# ---------------------------------------------------------------------------

def email_pdf(pdf_path: Path, monday: date):
    sender, app_pass = os.getenv("YAHOO_EMAIL"), os.getenv("YAHOO_APP_PASS")
    if not (sender and app_pass):
        return
    to = os.getenv("AGENDA_EMAIL_TO") or sender
    msg = EmailMessage()
    msg["Subject"] = f"Carolina Hybrid weekly agenda – week of {monday.strftime('%b %d')}"
    msg["From"], msg["To"] = sender, to
    msg.set_content("This week's ClassReach agenda is attached.\n\n– Homeschool auto sync")
    msg.add_attachment(pdf_path.read_bytes(), maintype="application", subtype="pdf", filename=pdf_path.name)
    with smtplib.SMTP_SSL("smtp.mail.yahoo.com", 465) as smtp:
        smtp.login(sender, app_pass)
        smtp.send_message(msg)
    print(f"Emailed agenda PDF to {to}")


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main():
    user, password = os.getenv("CLASSREACH_USER"), os.getenv("CLASSREACH_PASS")
    if not (user and password):
        sys.exit("CLASSREACH_USER and CLASSREACH_PASS must be set (GitHub repo secrets).")

    from playwright.sync_api import sync_playwright

    today = today_local()
    monday = week_monday(today)
    weeks = [monday] + ([monday + timedelta(days=7)] if today.weekday() == 4 else [])  # Fridays also grab next week

    with sync_playwright() as p:
        browser = p.firefox.launch(headless=True)
        context = browser.new_context(
            user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0",
            viewport={"width": 1440, "height": 900}, locale="en-US", timezone_id="America/New_York",
        )
        page = context.new_page()
        login(page, user, password)

        agenda_rows, students = [], {}
        for wk in weeks:
            data = fetch_agenda(context, wk)
            for u in data.get("UserInfos") or []:
                students[(u.get("UserID") or "").lower()] = u.get("Name") or ""
            agenda_rows += agenda_json_to_rows(data)
        print(f"Agenda feed: {len(agenda_rows)} items for {', '.join(w.isoformat() for w in weeks)}")

        pdf_path = download_agenda_pdf(context, monday)
        grade_entries = collect_grade_entries(page, students)
        browser.close()

    missing_rows = classify_grade_rows(grade_entries, today)

    spreadsheet = open_spreadsheet()
    if spreadsheet:
        append_agenda(spreadsheet, agenda_rows)
        write_missing(spreadsheet, missing_rows)

    if pdf_path and (today.weekday() == 0 or os.getenv("FORCE_EMAIL") == "1"):
        try:
            email_pdf(pdf_path, monday)
        except Exception as exc:
            print(f"Warning: could not email the agenda PDF: {exc}")

    print("Sync complete.")


if __name__ == "__main__":
    main()
