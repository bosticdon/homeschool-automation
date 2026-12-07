"""Offline tests: python -m unittest discover tests"""
import sys, unittest
from datetime import date
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import auto_sync as s

AGENDA = {"UserInfos": [{"UserID": "AAA", "Name": "MaryKathryn"}], "DatedAgendaLists": [
    {"DateName": "Mon, Nov 30", "UserAgendaLists": [{"UserID": "AAA", "UserName": "MaryKathryn", "AgendaItems": [
        {"Name": "8.1 Exercise Set", "Description": "<p>Everyone:</p><ul><li>Read pages 284&nbsp;- 286</li></ul>",
         "AgendaSource": "Algebra 1: Week 15", "DueDate": "2026-11-30T00:00:00", "IsCompleted": False},
        {"Name": "November 30 Homework", "Description": None, "AgendaSource": "Algebra 1: Homework",
         "DueDate": "2026-11-30T00:00:00"}]}]}]}

GRADES_HTML = """<div class="section-container auto"><section class="active"><p class="title"><a>Fall 2026</a></p>
<div class="content tab-content">
 <div class="category"> Chapter Tests/Honors Projects – 82.67% (Weight: 20.0%)
  <div class="grades-table m-table"><div class="table-entries ko-accordion">
   <div class="row no-collapse entry-row unit-average"><div class="large-4 columns grade-name"><span>Avg</span></div></div>
   <div class="row no-collapse entry-row"><div class="large-4 small-6 columns grade-name"><span>Chapter 8 Test</span></div>
     <div class="large-2 small-4 columns column-right"><div><span> <span></span><span> / </span>100 </span></div></div>
     <div class="large-1 columns"> Dec 9 </div><div class="large-4 columns hide-small"><div class="comment"><i>None</i></div></div>
     <div class="small-1 columns grade-expander"></div></div>
   <div class="row no-collapse entry-row"><div class="large-4 small-6 columns grade-name"><span>Chapter 7 Test</span></div>
     <div class="large-2 small-4 columns column-right"><div><span> <span>53</span><span> / </span>100 </span></div></div>
     <div class="large-1 columns"> Nov 19 </div><div class="large-4 columns hide-small"><div class="comment"><i>None</i></div></div></div>
  </div></div></div>
 <div class="category"> Homework – 97.84% (Weight: 35.00%)
  <div class="grades-table m-table"><div class="table-entries">
   <div class="row no-collapse entry-row"><div class="large-4 small-6 columns grade-name"><span class="hasNewNotification"><span>!</span></span><span>November 18 Homework</span></div>
     <div class="large-2 small-4 columns column-right"><div><span><span></span><span> / </span>100</span></div></div>
     <div class="large-1 columns"> Nov 18 </div><div class="large-4 columns hide-small"><div class="comment">Please number each problem.</div></div></div>
   <div class="row no-collapse entry-row"><div class="large-4 small-6 columns grade-name"><span>Nov 20 Homework</span></div>
     <div class="large-2 small-4 columns column-right"><div><span><span>0</span><span> / </span>100</span></div></div>
     <div class="large-1 columns"> Nov 20 </div><div class="large-4 columns"><i>None</i></div></div>
  </div></div></div>
</div></section><section><p class="title"><a>2027 Spring</a></p></section></div>"""

TODAY = date(2026, 11, 30)


class Helpers(unittest.TestCase):
    def test_week_monday(self):
        self.assertEqual(s.week_monday(date(2026, 12, 2)), date(2026, 11, 30))
        self.assertEqual(s.week_monday(date(2026, 12, 5)), date(2026, 12, 7))  # Saturday -> next Monday

    def test_agenda_rows(self):
        rows = s.agenda_json_to_rows(AGENDA)
        self.assertEqual(rows[0], [False, "2026-11-30", "MaryKathryn", "Algebra 1: Week 15",
                                   "8.1 Exercise Set", "Everyone: Read pages 284 - 286"])
        self.assertEqual(rows[1][5], "")

    def test_dedup_against_existing_sheet_formats(self):
        fresh = s.agenda_json_to_rows(AGENDA)
        existing = [s.AGENDA_HEADERS,
                    ["TRUE", "11/30/2026", "MaryKathryn", "Algebra 1: Week 15", "8.1 Exercise Set", "x"]]
        self.assertEqual([r[4] for r in s.new_agenda_rows(existing, fresh)], ["November 30 Homework"])
        existing.append([True, "2026-11-30T05:00:00.000Z", "MaryKathryn", "Algebra 1: Homework", "November 30 Homework", ""])
        self.assertEqual(s.new_agenda_rows(existing, fresh), [])

    def test_due_year_inference(self):
        self.assertEqual(s.due_to_date("Nov 19", TODAY), date(2026, 11, 19))
        self.assertEqual(s.due_to_date("Jan 8", TODAY), date(2027, 1, 8))
        self.assertEqual(s.due_to_date("Aug 27", date(2027, 2, 1)), date(2026, 8, 27))

    def test_section_names(self):
        self.assertEqual(s.clean_section_name("Algebra 1\n6"), "Algebra 1")
        self.assertEqual(s.clean_section_name("US History 8 (Fall 2026) 98.67"), "US History 8")


class GradebookExtraction(unittest.TestCase):
    def test_grades_js_and_classify(self):
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            b = p.chromium.launch()
            pg = b.new_page()
            pg.set_content(GRADES_HTML)
            entries = pg.evaluate(s.GRADES_JS)
            b.close()
        self.assertEqual([e["name"] for e in entries],
                         ["Chapter 8 Test", "Chapter 7 Test", "November 18 Homework", "Nov 20 Homework"])
        self.assertEqual(entries[0]["category"], "Chapter Tests/Honors Projects")
        self.assertEqual(entries[2]["due"], "Nov 18")
        for e in entries:
            e.update(student="MaryKathryn", section="Algebra 1")
        rows = s.classify_grade_rows(entries, TODAY)
        got = [(r[0], r[1], r[5], r[8]) for r in rows]
        self.assertEqual(got, [("Missing", "Assignment", "November 18 Homework", -12),
                               ("Zero", "Assignment", "Nov 20 Homework", -10),
                               ("Upcoming", "Project/Test", "Chapter 8 Test", 9)])
        self.assertEqual(rows[0][9], "Please number each problem.")


class MissingRules(unittest.TestCase):
    def test_honors_duplicates_participation_and_extra_credit(self):
        E = lambda **k: dict(student="MaryKathryn", section="Physical Science", comment="None", **k)
        entries = [
            E(category="HONORS: Major Grades", name="13.5 Lab Write Up", grade="82 / 100", due="Oct 26"),
            E(category="NON HONORS: Major Grades", name="13.5 Lab Write-Up", grade="/ 100", due="Oct 26"),
            E(category="HONORS: Projects", name="Honors Project", grade="/ 100", due="Nov 9"),
            E(category="Participation", name="Week 14 | Tuesday", grade="/ 5", due="Nov 10"),
            E(category="HONORS: Minor Grades", name="Quiz Recovery Extra Credit", grade="", due="Nov 16"),
            E(category="Homework/Classwork/Participation", name="Mozart Word search", grade="/ 100", due="Sep 22"),
        ]
        rows = s.classify_grade_rows(entries, TODAY)
        self.assertEqual([(r[0], r[4], r[5]) for r in rows],
                         [("Missing", "Homework/Classwork/Participation", "Mozart Word search"), ("Missing", "Projects", "Honors Project")])


if __name__ == "__main__":
    unittest.main()
