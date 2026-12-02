"""選用個人模組：自動登入台大數學系 WeBWorK，抓取尚未完成（< 100%）的開放中作業。

僅在環境變數 WEBWORK_URL / WEBWORK_USER / WEBWORK_PASSWORD 皆有設定時才會執行；
未設定時（例如分享給朋友的預設環境）會直接略過，不影響主流程。
"""

from __future__ import annotations

import logging
import os
import re
from datetime import datetime
from typing import Any
from urllib.parse import urljoin

import bs4
import requests

import config
import line_service

logger = logging.getLogger(__name__)

_DUE_RE = re.compile(
    r"open\s*,\s*due\s+(\d{1,2}/\d{1,2}/\d{4})\s+at\s+(\d{1,2}:\d{2}\s*[ap]m)",
    re.IGNORECASE,
)


def _parse_webwork_due(status_text: str) -> datetime | None:
    m = _DUE_RE.search(status_text or "")
    if not m:
        return None
    date_part = m.group(1)
    time_part = m.group(2).replace(" ", "").upper()
    try:
        naive = datetime.strptime(f"{date_part} {time_part}", "%m/%d/%Y %I:%M%p")
        return naive.replace(tzinfo=config.TAIPEI_TZ)
    except ValueError:
        return None


def _parse_grades(session: requests.Session, base_url: str, home_soup: bs4.BeautifulSoup) -> tuple[dict[str, float], dict[str, str]]:
    """從 WeBWorK Grades 頁面讀取每個題組的完成百分比與題數進度。"""
    percents: dict[str, float] = {}
    progress: dict[str, str] = {}

    grades_link = home_soup.find("a", href=lambda h: h and "grades" in h)
    if not grades_link:
        return percents, progress

    grades_url = urljoin(base_url, grades_link.get("href"))
    try:
        rg = session.get(grades_url, timeout=20)
        if not rg.ok:
            return percents, progress
        gsoup = bs4.BeautifulSoup(rg.text, "html.parser")
        for tr in gsoup.select("table tr"):
            cols = [td.get_text(" ", strip=True) for td in tr.find_all("td")]
            if len(cols) < 4:
                continue
            set_name = cols[0]
            pct_str = cols[1].replace("%", "").strip()
            score_str = cols[2].strip()
            out_of_str = cols[3].strip()
            try:
                percents[set_name] = float(pct_str)
                score_num = int(float(score_str))
                out_num = int(float(out_of_str))
                progress[set_name] = f"{score_num}/{out_num}"
            except ValueError:
                continue
    except Exception as exc:
        logger.warning("讀取 WeBWorK 成績頁失敗（仍會繼續抓作業列表）：%s", exc)

    return percents, progress


def fetch_unsubmitted_webwork_tasks() -> list[dict[str, Any]]:
    """登入 WeBWorK 並回傳尚未寫完（< 100%）且未截止的作業清單。"""
    ww_url = os.getenv("WEBWORK_URL", "").strip()
    ww_user = os.getenv("WEBWORK_USER", "").strip()
    ww_pw = os.getenv("WEBWORK_PASSWORD", "").strip()
    if not (ww_url and ww_user and ww_pw):
        return []

    if not ww_url.endswith("/"):
        ww_url += "/"

    try:
        session = requests.Session()
        resp = session.post(
            ww_url,
            data={"user": ww_user, "passwd": ww_pw},
            timeout=20,
        )
        if not resp.ok:
            logger.warning("WeBWorK 連線失敗（HTTP %s）", resp.status_code)
            return []

        soup = bs4.BeautifulSoup(resp.text, "html.parser")
        if soup.find("input", {"name": "passwd"}):
            logger.warning("WeBWorK 登入失敗，請檢查 WEBWORK_USER / WEBWORK_PASSWORD。")
            return []

        percents, progress = _parse_grades(session, ww_url, soup)
        now_taipei = config.get_taipei_now()
        today_start = datetime(
            now_taipei.year, now_taipei.month, now_taipei.day, 0, 0, 0, tzinfo=config.TAIPEI_TZ
        )

        tasks: list[dict[str, Any]] = []
        for tr in soup.select("table tr"):
            tds = tr.find_all("td")
            if len(tds) < 3:
                continue
            link = tds[1].find("a", href=True)
            set_name = (link.get_text(" ", strip=True) if link else tds[1].get_text(" ", strip=True)).strip()
            if not set_name:
                continue

            status_text = tds[-1].get_text(" ", strip=True)
            due_dt = _parse_webwork_due(status_text)
            if due_dt is None or due_dt < today_start:
                continue

            # 已達 100% 滿分的題組自動略過，不再提醒
            if percents.get(set_name, 0.0) >= 100.0:
                continue

            prog = progress.get(set_name, "")
            prog_suffix = f" ({prog})" if prog else ""
            raw_title = f"WeBWorK {set_name}{prog_suffix}"
            set_url = urljoin(ww_url, link.get("href")) if link else ww_url

            tasks.append(
                {
                    "id": f"webwork_{set_name}",
                    "title": f"[WeBWorK] {set_name}{prog_suffix}"[:36],
                    "raw_title": raw_title,
                    "category": "homework",
                    "dueMs": int(due_dt.timestamp() * 1000),
                    "dueDisplay": due_dt.strftime("%m/%d (%a) %H:%M"),
                    "done": False,
                    "url": line_service.to_external_browser_url(set_url),
                    "course_name": "微積分 2 WeBWorK",
                }
            )

        logger.info("WeBWorK 共偵測到 %d 筆未完成開放中作業。", len(tasks))
        return tasks
    except Exception as exc:
        logger.warning("抓取 WeBWorK 發生錯誤（不影響 COOL 主流程）：%s", exc)
        return []
