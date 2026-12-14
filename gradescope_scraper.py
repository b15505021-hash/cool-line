"""個人專用 Gradescope 未繳交作業爬蟲模組（不納入朋友分享包）。

從環境變數讀取：
  - GRADESCOPE_EMAIL
  - GRADESCOPE_PASSWORD

未設定以上變數時會自動略過並回傳空清單，不影響任何原有功能。
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
from datetime import datetime
from typing import Any

import requests
from bs4 import BeautifulSoup

import config
import line_service

logger = logging.getLogger(__name__)

GRADESCOPE_BASE = "https://www.gradescope.com"
_UNSUBMITTED_MARKERS = ("沒有作答內容", "no submission")


def _parse_gs_due(raw: str | None) -> datetime | None:
    if not raw:
        return None
    s = raw.strip()
    # 格式例如：2026-12-14 23:59:00 +0800 或 ISO 8601
    for fmt in ("%Y-%m-%d %H:%M:%S %z", "%Y-%m-%dT%H:%M:%S%z"):
        try:
            return datetime.strptime(s, fmt)
        except ValueError:
            pass
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None


def _short_course_label(raw_name: str) -> str:
    cleaned = re.sub(r"\s*\([^)]*\)", "", (raw_name or "")).strip()
    first = cleaned.split(" ")[0].strip() if cleaned else "Gradescope"
    return (first or "Gradescope")[:12]


def fetch_unsubmitted_gradescope_tasks() -> list[dict[str, Any]]:
    """登入 Gradescope，抓取尚未繳交且尚未過期的作業／測驗。"""
    email = os.getenv("GRADESCOPE_EMAIL", "").strip()
    password = os.getenv("GRADESCOPE_PASSWORD", "").strip()
    if not email or not password:
        return []

    sess = requests.Session()
    sess.headers.update(
        {
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
            )
        }
    )

    try:
        login_page = sess.get(f"{GRADESCOPE_BASE}/login", timeout=15)
        login_page.raise_for_status()
        soup = BeautifulSoup(login_page.text, "html.parser")
        token_el = soup.find("input", {"name": "authenticity_token"})
        if not token_el or not token_el.get("value"):
            logger.warning("Gradescope 登入頁找不到 authenticity_token。")
            return []

        login_res = sess.post(
            f"{GRADESCOPE_BASE}/login",
            data={
                "utf8": "✓",
                "authenticity_token": token_el["value"],
                "session[email]": email,
                "session[password]": password,
                "session[remember_me]": "1",
                "commit": "Log In",
            },
            timeout=15,
            allow_redirects=True,
        )
        if "/login" in login_res.url:
            logger.warning("Gradescope 登入失敗，請檢查帳密是否正確。")
            return []

        acct_soup = BeautifulSoup(login_res.text, "html.parser")
        course_links = acct_soup.select("a.courseBox")

        now_taipei = config.get_taipei_now()
        today_start = datetime(
            now_taipei.year, now_taipei.month, now_taipei.day, 0, 0, 0, tzinfo=config.TAIPEI_TZ
        )

        tasks: list[dict[str, Any]] = []
        seen_ids: set[str] = set()

        for c_el in course_links:
            href = (c_el.get("href") or "").strip()
            if not href.startswith("/courses/"):
                continue
            cid = href.rstrip("/").split("/")[-1]
            short_el = c_el.select_one(".courseBox--shortname")
            name_el = c_el.select_one(".courseBox--name")
            raw_cname = (
                (short_el.get_text(" ", strip=True) if short_el else "")
                or (name_el.get_text(" ", strip=True) if name_el else "")
                or f"Gradescope {cid}"
            )
            short_cname = _short_course_label(raw_cname)
            course_url = f"{GRADESCOPE_BASE}{href}"

            c_res = sess.get(course_url, timeout=15)
            if c_res.status_code != 200:
                continue
            c_soup = BeautifulSoup(c_res.text, "html.parser")

            for row in c_soup.select("#assignments-student-table tbody tr"):
                th = row.select_one("th")
                tds = row.select("td")
                if not th or not tds:
                    continue

                raw_title = th.get_text(" ", strip=True)
                status_text = tds[0].get_text(" ", strip=True).lower()
                if not any(m in status_text for m in _UNSUBMITTED_MARKERS):
                    continue

                due_el = row.select_one("time.submissionTimeChart--dueDate")
                due_dt = _parse_gs_due(due_el.get("datetime") if due_el else None)
                if due_dt is None:
                    continue
                due_taipei = due_dt.astimezone(config.TAIPEI_TZ)
                if due_taipei < today_start:
                    continue

                slug = hashlib.md5(f"{cid}:{raw_title}".encode("utf-8")).hexdigest()[:10]
                tid = f"gs_{cid}_{slug}"
                if tid in seen_ids:
                    continue
                seen_ids.add(tid)

                is_exam = bool(re.search(r"(quiz|exam|midterm|final|小考|期中|期末|測驗|考試)", raw_title, re.I))
                tasks.append(
                    {
                        "id": tid,
                        "title": f"[{short_cname}] {raw_title}"[:36],
                        "raw_title": raw_title,
                        "category": "exam" if is_exam else "homework",
                        "dueMs": int(due_taipei.timestamp() * 1000),
                        "dueDisplay": due_taipei.strftime("%m/%d (%a) %H:%M"),
                        "done": False,
                        "url": line_service.to_external_browser_url(course_url),
                        "course_name": f"{short_cname} (Gradescope)",
                    }
                )

        logger.info("Gradescope 共偵測到 %d 筆尚未繳交且未過期作業。", len(tasks))
        return tasks
    except Exception as exc:
        logger.warning("抓取 Gradescope 失敗（略過，不影響 NTU COOL 主流程）：%s", exc)
        return []
