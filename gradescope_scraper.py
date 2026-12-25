"""可選配 Gradescope 未繳交作業與成績爬蟲模組。

從環境變數讀取（皆為選填）：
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
_SCORE_RE = re.compile(r"(\d+(?:\.\d+)?)\s*/\s*(\d+(?:\.\d+)?)")


def _parse_gs_due(raw: str | None) -> datetime | None:
    if not isinstance(raw, str) or not raw:
        return None
    s = raw.strip()
    for fmt in ("%Y-%m-%d %H:%M:%S %z", "%Y-%m-%dT%H:%M:%S%z"):
        try:
            return datetime.strptime(s, fmt)
        except ValueError:
            pass
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=config.TAIPEI_TZ)
    except ValueError:
        return None


def _short_course_label(raw_name: str) -> str:
    cleaned = re.sub(r"\s*\([^)]*\)", "", (raw_name or "")).strip()
    first = cleaned.split(" ")[0].strip() if cleaned else "Gradescope"
    return (first or "Gradescope")[:12]


def _login_session() -> tuple[requests.Session, list[Any]] | None:
    """登入 Gradescope 並回傳 (Session, courseBox 連結清單)；未設帳密或失敗時回傳 None。"""
    email = os.getenv("GRADESCOPE_EMAIL", "").strip()
    password = os.getenv("GRADESCOPE_PASSWORD", "").strip()
    if not email or not password:
        return None

    sess = requests.Session()
    sess.headers.update(
        {
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
            )
        }
    )

    login_page = sess.get(f"{GRADESCOPE_BASE}/login", timeout=15)
    login_page.raise_for_status()
    soup = BeautifulSoup(login_page.text, "html.parser")
    token_el = soup.find("input", {"name": "authenticity_token"})
    if not token_el or not token_el.get("value"):
        logger.warning("Gradescope 登入頁找不到 authenticity_token。")
        return None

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
    login_res.raise_for_status()
    if "/login" in login_res.url:
        logger.warning("Gradescope 登入失敗，請檢查帳密是否正確。")
        return None

    acct_soup = BeautifulSoup(login_res.text, "html.parser")
    return sess, acct_soup.select("a.courseBox")


def fetch_unsubmitted_gradescope_tasks() -> list[dict[str, Any]]:
    """登入 Gradescope，抓取尚未繳交且尚未過期的作業／測驗。"""
    try:
        res = _login_session()
        if res is None:
            return []
        sess, course_links = res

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

            try:
                c_res = sess.get(course_url, timeout=15)
                c_res.raise_for_status()
            except requests.RequestException as exc:
                logger.warning("略過無法讀取的 Gradescope 課程：%s", type(exc).__name__)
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
        logger.warning("抓取 Gradescope 作業失敗（略過，不影響 NTU COOL 主流程）：%s", type(exc).__name__)
        return []


def fetch_recent_gradescope_grades(days: float = 7, limit: int = 15, *, now: datetime | None = None) -> list[dict[str, Any]]:
    """登入 Gradescope，抓取近 days 天內已出分的作業／測驗成績（供防窺成績總覽使用）。"""
    try:
        res = _login_session()
        if res is None:
            return []
        sess, course_links = res

        grades: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        now_ms = int((now or config.get_taipei_now()).timestamp() * 1000)
        cutoff_ms = now_ms - round(days * 86400 * 1000)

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

            try:
                c_res = sess.get(course_url, timeout=15)
                c_res.raise_for_status()
            except requests.RequestException as exc:
                logger.warning("略過無法讀取的 Gradescope 課程：%s", type(exc).__name__)
                continue
            c_soup = BeautifulSoup(c_res.text, "html.parser")

            for row in c_soup.select("#assignments-student-table tbody tr"):
                th = row.select_one("th")
                tds = row.select("td")
                if not th or not tds:
                    continue

                raw_title = th.get_text(" ", strip=True)
                status_text = tds[0].get_text(" ", strip=True)
                m = _SCORE_RE.search(status_text)
                if not m:
                    continue

                score_val = round(float(m.group(1)), 2)
                pts_val = round(float(m.group(2)), 2)

                # 取該列連結（若有個人作答/成績頁連結優先使用）
                link_el = th.select_one("a")
                item_url = (
                    f"{GRADESCOPE_BASE}{link_el['href']}"
                    if link_el and link_el.get("href", "").startswith("/")
                    else course_url
                )

                # 優先使用明確評分時間；紙本掃描考卷或無評分時間的作業則保留 gradedMs=None，
                # 交由 GAS 以「首次偵測時間」記錄，避免被截止日 >7 天或無 <time> 標籤誤殺。
                graded_el = row.select_one("time.submissionTimeChart--gradedDate")
                graded_dt = _parse_gs_due(graded_el.get("datetime") if graded_el else None)
                estimated_ms: int | None = None
                if graded_dt is not None:
                    dt_tp = graded_dt.astimezone(config.TAIPEI_TZ)
                    graded_ms: int | None = int(dt_tp.timestamp() * 1000)
                    if not cutoff_ms <= graded_ms <= now_ms:
                        continue
                    graded_display = dt_tp.strftime("%m/%d (%a)") + "（評分）"
                else:
                    graded_ms = None
                    graded_display = "Gradescope 已出分"
                    for selector in (
                        "time.submissionTimeChart--dueDate",
                        "time.submissionTimeChart--releaseDate",
                    ):
                        el = row.select_one(selector)
                        est_dt = _parse_gs_due(el.get("datetime") if el else None)
                        if est_dt is not None:
                            est_ms = int(est_dt.astimezone(config.TAIPEI_TZ).timestamp() * 1000)
                            if est_ms <= now_ms:
                                estimated_ms = est_ms
                                break

                slug = hashlib.md5(f"{cid}:{raw_title}".encode("utf-8")).hexdigest()[:10]
                gid = f"gsg_{cid}_{slug}"
                if gid in seen_ids:
                    continue
                seen_ids.add(gid)

                is_exam = bool(re.search(r"(quiz|exam|midterm|final|小考|期中|期末|測驗|考試)", raw_title, re.I))
                grades.append(
                    {
                        "id": gid,
                        "course_name": f"{short_cname} (GS)",
                        "item_type": "quiz" if is_exam else "assignment",
                        "raw_title": raw_title[:40],
                        "title": raw_title[:40],
                        "score": score_val,
                        "pts": pts_val,
                        "grade": None,
                        "gradedMs": graded_ms,
                        "estimatedMs": estimated_ms,
                        "gradedDisplay": graded_display,
                        "due_at": None,
                        "url": line_service.to_external_browser_url(item_url),
                        "summary": f"得分：{score_val:g} / {pts_val:g}",
                        "stats": {},
                    }
                )

        grades.sort(
            key=lambda x: x["gradedMs"] if x["gradedMs"] is not None else (x.get("estimatedMs") or now_ms),
            reverse=True,
        )
        logger.info("Gradescope 共偵測到 %d 筆已出分成績。", len(grades))
        return grades[:limit]
    except Exception as exc:
        logger.warning("抓取 Gradescope 成績失敗（略過，不影響主流程）：%s", type(exc).__name__)
        return []
