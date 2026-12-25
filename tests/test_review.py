"""Offline regression checks. Run with python -m unittest discover -s tests."""
import os
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import Mock, patch

from bs4 import BeautifulSoup

import cloud_sync as sync
import gradescope_scraper as gs
import webwork_scraper as ww


class SyncTests(unittest.TestCase):
    now = datetime(2026, 12, 15, 8, tzinfo=sync.config.TAIPEI_TZ)

    def test_timezones(self):
        self.assertEqual(sync._parse_iso("2026-12-15T00:00:00Z"), self.now)
        self.assertEqual(gs._parse_gs_due("2026-12-15T08:00:00"), self.now)
        self.assertEqual(gs._parse_gs_due("2026-12-14 16:00:00 -0800"), self.now)
        self.assertEqual(ww._parse_webwork_due("Open, due 12/15/2026 at 8:00 AM"), self.now)
        self.assertIsNone(sync._parse_iso(12))
        self.assertIsNone(gs._parse_gs_due("invalid"))
        self.assertIsNone(ww._parse_webwork_due("open, due 02/30/2026 at 8:00 PM"))

    def test_canvas_window(self):
        rows = [None, {"id": 0}]
        for i, offset in enumerate([-604800001, -604800000, 0, 1], 1):
            dt = (self.now + timedelta(milliseconds=offset)).astimezone(timezone.utc)
            rows.append({"id": i, "submission": {"posted_at": dt.isoformat(), "score": "NaN"},
                         "score_statistics": {"mean": "inf", "min": 0}})
        with (patch.object(sync.config, "get_taipei_now", return_value=self.now),
              patch.object(sync.scraper, "fetch_active_courses", return_value=[{"id": 1}]),
              patch.object(sync.scraper, "_cool_get_json", return_value=rows),
              patch.object(gs, "fetch_recent_gradescope_grades", return_value=[])):
            grades = sync.fetch_recent_graded_submissions(hours=168)
        self.assertEqual([g["id"] for g in grades], ["g_3", "g_2"])
        self.assertEqual(grades[0]["stats"], {"min": 0})
        self.assertIsNone(grades[0]["score"])

    def test_gradescope_window_and_timeout(self):
        courses = BeautifulSoup('<a href="/courses/1">A</a><a href="/courses/2">B</a>', "html.parser")
        rows = ""
        for i, offset in enumerate([-604800001, -604800000, 0, 1]):
            dt = (self.now + timedelta(milliseconds=offset)).isoformat()
            rows += (f'<tr><th>g{i}</th><td>0/20</td><td><time class="submissionTimeChart--gradedDate" '
                     f'datetime="{dt}"></time></td></tr>')
        # Row with only dueDate (no gradedDate) and row with NO <time> tag (scanned exam)
        old_due = (self.now - timedelta(days=14)).isoformat()
        rows += (f'<tr><th>hw_old_due</th><td>18/20</td><td><time class="submissionTimeChart--dueDate" '
                 f'datetime="{old_due}"></time></td></tr>')
        rows += '<tr><th>paper_exam</th><td>85/100</td><td></td></tr>'
        session = Mock()
        session.get.side_effect = [gs.requests.Timeout(), Mock(text=(
            '<table id="assignments-student-table"><tbody>' + rows + '</tbody></table>'))]
        with patch.object(gs, "_login_session", return_value=(session, courses.select("a"))):
            grades = gs.fetch_recent_gradescope_grades(now=self.now)
        by_title = {g["title"]: g for g in grades}
        self.assertEqual(sorted(by_title.keys()), ["g1", "g2", "hw_old_due", "paper_exam"])
        self.assertIsNone(by_title["paper_exam"]["gradedMs"])
        self.assertIsNone(by_title["hw_old_due"]["gradedMs"])
        self.assertIsNotNone(by_title["hw_old_due"]["estimatedMs"])
        self.assertIsNotNone(by_title["g2"]["gradedMs"])

    def test_gas_ack(self):
        with (patch.dict(os.environ, GAS_WEBHOOK_URL="https://script.google.com/macros/s/test/exec",
                         TRIGGER_EVENT="schedule"),
              patch.object(sync.config, "LINE_USER_ID", "mock"),
              patch.object(sync.config, "LINE_CHANNEL_ACCESS_TOKEN", "mock"),
              patch.object(sync.config, "GEMINI_API_KEY", ""),
              patch.object(sync.requests, "post") as post):
            post.return_value.status_code = 200
            post.return_value.json.side_effect = [ValueError(), {"status": "ERROR"}, {"status": "SYNC_OK"}]
            for _ in range(2):
                with self.assertRaises(RuntimeError):
                    sync.sync_to_gas_webhook([])
            sync.sync_to_gas_webhook([])
            self.assertTrue(post.call_args.kwargs["json"]["check_morning"])

    def test_failed_push_never_marks_date(self):
        with (patch.dict(os.environ, TRIGGER_EVENT="schedule", SYNC_MODE="all"),
              patch.object(sync.config, "get_taipei_now", return_value=self.now),
              patch.object(sync.config, "LINE_USER_ID", "mock"),
              patch.object(sync.config, "LINE_CHANNEL_ACCESS_TOKEN", "mock"),
              patch.object(sync, "fetch_unsubmitted_tasks", return_value=([], [])),
              patch.object(sync, "fetch_recent_graded_submissions", side_effect=ValueError()),
              patch.object(sync, "sync_to_gas_webhook", return_value={}) as webhook,
              patch.object(sync.rich_menu, "ensure_rich_menu"),
              patch.object(sync.line_service, "push_warning", return_value=False),
              patch.object(sync, "mark_gas_push_dates") as mark):
            self.assertEqual(sync.main(), 1)
            webhook.assert_called_once_with([], grades=None)
            mark.assert_not_called()

    def test_webwork_does_not_forward_session_query(self):
        with (patch.dict(os.environ, WEBWORK_URL="http://example.org/course/",
                         WEBWORK_USER="test", WEBWORK_PASSWORD="dummy"),
              patch.object(ww.config, "get_taipei_now", return_value=self.now),
              patch.object(ww.requests, "Session") as factory):
            session = factory.return_value
            session.post.return_value = Mock(
                status_code=200, ok=True, is_redirect=False,
                text='<table><tr><td>1</td><td><a href="set1?key=private">HW</a></td>'
                     '<td>Open, due 12/15/2026 at 9:00 AM</td></tr></table>')
            tasks = ww.fetch_unsubmitted_webwork_tasks()
            self.assertEqual(session.post.call_args.args[0], "http://example.org/course/")
            self.assertNotIn("private", tasks[0]["url"])

    def test_canvas_pagination(self):
        base = sync.config.COOL_BASE_URL
        u1 = f"{base}/api/v1/courses/1/assignments?per_page=100"
        u2 = f"{base}/api/v1/courses/1/assignments?page=2&per_page=100"
        u3 = f"{base}/api/v1/courses/1/assignments?page=3&per_page=100"

        def make_resp(items, next_url=None):
            r = Mock(status_code=200)
            r.links = {"next": {"url": next_url}} if next_url else {}
            r.headers = {"Link": f'<{next_url}>; rel="next"'} if next_url else {}
            r.json.return_value = items
            return r

        with (patch.object(sync.scraper, "_build_cool_headers", return_value={}),
              patch.object(sync.scraper.requests, "get") as get):
            # 1. Merges multiple same-origin pages
            get.side_effect = [make_resp([{"id": 1}], u2), make_resp([{"id": 2}], None)]
            self.assertEqual(sync.scraper._cool_get_json(u1), [{"id": 1}, {"id": 2}])
            self.assertEqual(get.call_count, 2)

            # 2. Refuses external-origin next link
            get.reset_mock()
            get.side_effect = [make_resp([{"id": 1}], "https://evil.example/api?page=2")]
            self.assertEqual(sync.scraper._cool_get_json(u1), [{"id": 1}])
            self.assertEqual(get.call_count, 1)

            # 3. paginate=False stops after page 1
            get.reset_mock()
            get.side_effect = [make_resp([{"id": 1}], u2)]
            self.assertEqual(sync.scraper._cool_get_json(u1, paginate=False), [{"id": 1}])
            self.assertEqual(get.call_count, 1)

            # 4. max_pages caps endless pagination
            get.reset_mock()
            get.side_effect = [make_resp([{"id": 1}], u2), make_resp([{"id": 2}], u3)]
            self.assertEqual(sync.scraper._cool_get_json(u1, max_pages=2), [{"id": 1}, {"id": 2}])
            self.assertEqual(get.call_count, 2)
