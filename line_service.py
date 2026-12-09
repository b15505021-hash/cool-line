"""LINE Messaging API v3 服務模組：負責合併主動推播（含快捷鍵與外部瀏覽器連結）與免費回覆 Flex 卡片。"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any

from linebot.v3.messaging import (
    ApiClient,
    Configuration,
    FlexContainer,
    FlexMessage,
    MessageAction,
    MessagingApi,
    PushMessageRequest,
    QuickReply,
    QuickReplyItem,
    ReplyMessageRequest,
    TextMessage,
)

import config

logger = logging.getLogger(__name__)

_TYPE_LABEL_MAP = {
    "quiz": "⚡ 考試／測驗",
    "assignment": "📝 課程作業",
    "file": "📁 新增檔案",
    "announcement": "📢 課程公告",
}


def to_external_browser_url(url: str | None) -> str:
    """加上 openExternalBrowser=1，強制 LINE 以手機預設瀏覽器（Safari/Chrome）開啟 NTU COOL。"""
    base = (url or "").strip() or config.COOL_BASE_URL
    if "openExternalBrowser=1" in base:
        return base
    sep = "&" if "?" in base else "?"
    return f"{base}{sep}openExternalBrowser=1"


def build_default_quick_reply() -> QuickReply:
    """建立鍵盤上方的常用快捷鍵列（Quick Reply）。"""
    shortcuts = [
        ("📋 滑動總覽", "清單"),
        ("📅 本月日曆", "日曆"),
        ("📝 只看作業", "作業"),
        ("⚡ 只看考試", "考試"),
    ]
    return QuickReply(
        items=[
            QuickReplyItem(action=MessageAction(label=label, text=text))
            for label, text in shortcuts
        ]
    )


def _get_messaging_api() -> MessagingApi:
    """建立 LINE MessagingApi 用戶端實例。"""
    if not config.LINE_CHANNEL_ACCESS_TOKEN:
        raise RuntimeError("尚未設定 LINE_CHANNEL_ACCESS_TOKEN。")
    configuration = Configuration(access_token=config.LINE_CHANNEL_ACCESS_TOKEN)
    api_client = ApiClient(configuration)
    return MessagingApi(api_client)


def _format_due_time(due_at: str | None) -> str:
    """將 ISO-8601 時間字串轉換為台北時間可讀格式。"""
    if not due_at:
        return "無明確期限"
    try:
        dt = datetime.fromisoformat(due_at.strip().replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        taipei_dt = dt.astimezone(config.TAIPEI_TZ)
        return taipei_dt.strftime("%m/%d (%a) %H:%M")
    except ValueError:
        return due_at


def _clean_course_name(course_name: str) -> str:
    """精簡過長的中英文並列課名，提升手機閱讀體驗。"""
    return (course_name or "未知課程").split(" ")[0].strip()


def _format_alert_block(alert: dict[str, Any], index: int) -> str:
    """將單筆通知項目格式化為簡潔文字區塊（避免課名重複，並附外部瀏覽器連結）。"""
    item_type = alert.get("item_type", "announcement")
    type_label = _TYPE_LABEL_MAP.get(item_type, "🔔 新動態")
    course_name = _clean_course_name(alert.get("course_name", "未知課程"))
    raw_title = alert.get("raw_title") or alert.get("title", "未命名項目")
    due_at = alert.get("due_at")
    summary = alert.get("summary")
    url = alert.get("url")

    is_exam = item_type == "quiz"
    prefix = "❗❗❗ " if is_exam else ""
    suffix = " ❗❗❗" if is_exam else ""

    lines = [
        f"{index}. {prefix}[{type_label}] {course_name}{suffix}",
        f"   📌 {raw_title}",
    ]
    if due_at:
        lines.append(f"   ⏰ 截止：{_format_due_time(due_at)}")
    if summary:
        lines.append(f"   💡 {summary}")
    if url:
        lines.append(f"   🔗 {to_external_browser_url(url)}")
    return "\n".join(lines)


def build_alert_flex_message(
    alerts_list: list[dict[str, Any]],
    *,
    custom_header: str | None = None,
) -> FlexMessage:
    """將多筆通知整理為清爽美觀的 LINE Flex Message 卡片。"""
    has_exam = any(a.get("item_type") == "quiz" for a in alerts_list)
    header_bg = "#DC2626" if has_exam else "#1E40AF"
    sub_color = "#FEE2E2" if has_exam else "#DBEAFE"

    if custom_header:
        header_lines = [line.strip() for line in custom_header.splitlines() if line.strip() and not set(line.strip()) <= {"─", "-", "❗"}]
        title_text = header_lines[0] if header_lines else "📢 NTU COOL 通知"
        subtitle_text = " ".join(header_lines[1:]) if len(header_lines) > 1 else f"共 {len(alerts_list)} 筆項目"
    elif has_exam:
        title_text = "🚨 緊急考試／測驗通知"
        subtitle_text = f"偵測到 {len(alerts_list)} 筆新動態（含考試）"
    else:
        title_text = "📢 NTU COOL 新動態通知"
        subtitle_text = f"偵測到 {len(alerts_list)} 筆項目"

    card_boxes: list[dict[str, Any]] = []
    for idx, alert in enumerate(alerts_list[:6]):
        item_type = alert.get("item_type", "announcement")
        type_label = _TYPE_LABEL_MAP.get(item_type, "🔔 新動態")
        course_name = _clean_course_name(alert.get("course_name", "未知課程"))
        raw_title = alert.get("raw_title") or alert.get("title", "未命名項目")
        due_at = alert.get("due_at")
        summary = alert.get("summary")
        url = alert.get("url")

        is_exam = item_type == "quiz"
        badge_color = "#DC2626" if is_exam else "#2563EB"
        card_bg = "#FEF2F2" if is_exam else "#F8FAFC"

        card_contents: list[dict[str, Any]] = [
            {
                "type": "text",
                "text": f"{type_label} ｜ {course_name}",
                "size": "xxs",
                "weight": "bold",
                "color": badge_color,
                "wrap": True,
            },
            {
                "type": "text",
                "text": str(raw_title),
                "size": "sm",
                "weight": "bold",
                "color": "#0F172A",
                "wrap": True,
                "margin": "xs",
            },
        ]
        if due_at:
            card_contents.append(
                {
                    "type": "text",
                    "text": f"⏰ 截止：{_format_due_time(due_at)}",
                    "size": "xs",
                    "weight": "bold",
                    "color": "#B91C1C" if is_exam else "#D97706",
                    "wrap": True,
                    "margin": "xs",
                }
            )
        if summary:
            card_contents.append(
                {
                    "type": "text",
                    "text": f"💡 {summary}",
                    "size": "xs",
                    "color": "#334155",
                    "wrap": True,
                    "margin": "sm",
                }
            )

        card_box: dict[str, Any] = {
            "type": "box",
            "layout": "vertical",
            "backgroundColor": card_bg,
            "cornerRadius": "10px",
            "paddingAll": "12px",
            "margin": "none" if idx == 0 else "sm",
            "contents": card_contents,
        }
        if url:
            card_box["action"] = {
                "type": "uri",
                "label": "開啟項目",
                "uri": to_external_browser_url(url),
            }
        card_boxes.append(card_box)

    if len(alerts_list) > 6:
        card_boxes.append(
            {
                "type": "text",
                "text": f"... 尚有 {len(alerts_list) - 6} 筆通知，請點下方按鈕查看。",
                "size": "xs",
                "color": "#64748B",
                "margin": "sm",
                "align": "center",
            }
        )

    bubble_dict = {
        "type": "bubble",
        "size": "mega",
        "header": {
            "type": "box",
            "layout": "vertical",
            "backgroundColor": header_bg,
            "paddingAll": "14px",
            "contents": [
                {
                    "type": "text",
                    "text": title_text,
                    "weight": "bold",
                    "size": "md",
                    "color": "#FFFFFF",
                    "wrap": True,
                },
                {
                    "type": "text",
                    "text": subtitle_text,
                    "size": "xs",
                    "color": sub_color,
                    "margin": "xs",
                    "wrap": True,
                },
            ],
        },
        "body": {
            "type": "box",
            "layout": "vertical",
            "paddingAll": "12px",
            "contents": card_boxes,
        },
        "footer": {
            "type": "box",
            "layout": "vertical",
            "paddingAll": "10px",
            "contents": [
                {
                    "type": "button",
                    "style": "primary",
                    "color": header_bg,
                    "height": "sm",
                    "action": {
                        "type": "uri",
                        "label": "🔗 前往 NTU COOL",
                        "uri": to_external_browser_url(config.COOL_BASE_URL),
                    },
                }
            ],
        },
    }

    return FlexMessage(
        alt_text=f"{title_text}（{len(alerts_list)} 筆）",
        contents=FlexContainer.from_dict(bubble_dict),
        quick_reply=build_default_quick_reply(),
    )


def push_alert(alerts_list: list[dict[str, Any]], *, custom_header: str | None = None) -> bool:
    """將多筆通知合併為「單一則」Flex 卡片 Push 訊息發送（含快捷鍵與外部瀏覽器連結）。"""
    if not alerts_list:
        return False

    if not config.LINE_USER_ID:
        logger.error("未設定 LINE_USER_ID，無法發送 LINE 主動推播。")
        return False

    try:
        flex_msg = build_alert_flex_message(alerts_list, custom_header=custom_header)
        api = _get_messaging_api()
        api.push_message(
            PushMessageRequest(
                to=config.LINE_USER_ID,
                messages=[flex_msg],
            )
        )
        logger.info("已成功發送合併 LINE Flex 推播（共 %d 筆項目）。", len(alerts_list))
        return True
    except Exception as exc:
        logger.error("LINE Push 推播失敗：%s", exc)
        return False


def _fmt_num(val: Any) -> str:
    try:
        n = float(val)
        return str(int(n)) if n.is_integer() else f"{n:.1f}".rstrip("0").rstrip(".")
    except (TypeError, ValueError):
        return "-"


def push_grade_blind_flex(g: dict[str, Any]) -> bool:
    """推播單筆「全班分數統計（防窺模式）」Flex 卡片，點擊按鈕可免費揭曉個人成績。"""
    if not config.LINE_USER_ID:
        return False
    stats = g.get("stats") or {}
    pts_str = _fmt_num(g.get("pts")) if g.get("pts") else "100"
    course = str(g.get("course") or "課程")
    title = str(g.get("title") or "最新成績")
    gid = str(g.get("id") or "")
    url = to_external_browser_url(g.get("url") or config.COOL_BASE_URL)

    def _stat_cell(label: str, val: Any) -> dict[str, Any]:
        return {
            "type": "box",
            "layout": "vertical",
            "flex": 1,
            "backgroundColor": "#FFFFFF",
            "cornerRadius": "8px",
            "paddingAll": "10px",
            "contents": [
                {"type": "text", "text": label, "size": "xxs", "color": "#64748B"},
                {
                    "type": "text",
                    "text": _fmt_num(val) if val is not None else "-",
                    "size": "lg",
                    "weight": "bold",
                    "color": "#0F172A",
                    "margin": "xs",
                },
            ],
        }

    body_contents: list[dict[str, Any]] = [
        {
            "type": "box",
            "layout": "horizontal",
            "backgroundColor": "#1E293B",
            "cornerRadius": "10px",
            "paddingAll": "12px",
            "justifyContent": "center",
            "contents": [
                {
                    "type": "text",
                    "text": f"🙈 你的成績仍隱藏中： ████ / {pts_str}",
                    "size": "sm",
                    "weight": "bold",
                    "color": "#FDE047",
                    "align": "center",
                    "wrap": True,
                }
            ],
        }
    ]

    if stats:
        body_contents.append(
            {
                "type": "box",
                "layout": "vertical",
                "backgroundColor": "#F8FAFC",
                "cornerRadius": "12px",
                "paddingAll": "12px",
                "margin": "md",
                "contents": [
                    {"type": "text", "text": "📊 分數詳細資料（全班分布）", "size": "xs", "weight": "bold", "color": "#334155"},
                    {
                        "type": "box",
                        "layout": "horizontal",
                        "spacing": "sm",
                        "margin": "sm",
                        "contents": [_stat_cell("平均分數", stats.get("mean")), _stat_cell("中位數", stats.get("median"))],
                    },
                    {
                        "type": "box",
                        "layout": "horizontal",
                        "spacing": "sm",
                        "margin": "sm",
                        "contents": [_stat_cell("最高分數", stats.get("max")), _stat_cell("最低分數", stats.get("min"))],
                    },
                    {
                        "type": "box",
                        "layout": "horizontal",
                        "spacing": "sm",
                        "margin": "sm",
                        "contents": [_stat_cell("第 3 四分位數 (Q3)", stats.get("upper_q")), _stat_cell("第 1 四分位數 (Q1)", stats.get("lower_q"))],
                    },
                ],
            }
        )

    bubble_dict = {
        "type": "bubble",
        "size": "mega",
        "header": {
            "type": "box",
            "layout": "vertical",
            "backgroundColor": "#334155",
            "paddingAll": "14px",
            "contents": [
                {"type": "text", "text": "📊 全班分數統計（防窺模式）", "size": "md", "weight": "bold", "color": "#FFFFFF"},
                {"type": "text", "text": f"{course} · {title}", "size": "xs", "color": "#CBD5E1", "margin": "xs", "wrap": True},
            ],
        },
        "body": {"type": "box", "layout": "vertical", "paddingAll": "14px", "contents": body_contents},
        "footer": {
            "type": "box",
            "layout": "vertical",
            "spacing": "sm",
            "paddingAll": "12px",
            "contents": [
                {
                    "type": "button",
                    "style": "primary",
                    "color": "#2D6A5B",
                    "height": "sm",
                    "action": {"type": "postback", "label": "👀 深呼吸完畢！揭曉我的成績", "data": f"action=grade_reveal&gid={gid}"},
                },
                {
                    "type": "button",
                    "style": "link",
                    "height": "sm",
                    "action": {"type": "uri", "label": "🔗 前往 NTU COOL 查看", "uri": url},
                },
            ],
        },
    }

    try:
        api = _get_messaging_api()
        api.push_message(
            PushMessageRequest(
                to=config.LINE_USER_ID,
                messages=[
                    FlexMessage(
                        alt_text=f"📊 {course} {title} 成績出爐（防窺模式）",
                        contents=FlexContainer.from_dict(bubble_dict),
                        quick_reply=build_default_quick_reply(),
                    )
                ],
            )
        )
        return True
    except Exception as exc:
        logger.error("LINE 成績防窺推播失敗：%s", exc)
        return False


def push_warning(message: str) -> bool:
    """發送系統警告訊息給使用者。"""
    if not config.LINE_USER_ID:
        logger.error("未設定 LINE_USER_ID，無法發送警告通知：%s", message)
        return False
    try:
        api = _get_messaging_api()
        api.push_message(
            PushMessageRequest(
                to=config.LINE_USER_ID,
                messages=[TextMessage(text=message, quick_reply=build_default_quick_reply())],
            )
        )
        return True
    except Exception as exc:
        logger.error("發送 LINE 警告通知失敗：%s", exc)
        return False


def build_todo_flex_message(items: list[dict[str, Any]]) -> FlexMessage:
    """將未到期的作業與測驗打包成 LINE Flex Message 視覺化卡片。"""
    body_contents: list[dict[str, Any]] = []

    if not items:
        body_contents.append(
            {
                "type": "text",
                "text": "🎉 太棒了！目前沒有尚未到期的作業或測驗。",
                "wrap": True,
                "size": "sm",
                "color": "#4A5568",
            }
        )
    else:
        for idx, item in enumerate(items[:10]):
            if idx > 0:
                body_contents.append({"type": "separator", "margin": "md"})

            item_type = item.get("item_type", "assignment")
            badge_text = "⚡ 測驗" if item_type == "quiz" else "📝 作業"
            badge_color = "#D97706" if item_type == "quiz" else "#2563EB"
            due_display = _format_due_time(item.get("due_at"))

            body_contents.append(
                {
                    "type": "box",
                    "layout": "vertical",
                    "margin": "md" if idx > 0 else "none",
                    "spacing": "xs",
                    "contents": [
                        {
                            "type": "box",
                            "layout": "horizontal",
                            "contents": [
                                {
                                    "type": "text",
                                    "text": badge_text,
                                    "size": "xs",
                                    "weight": "bold",
                                    "color": badge_color,
                                    "flex": 0,
                                },
                                {
                                    "type": "text",
                                    "text": _clean_course_name(item.get("course_name", "未知課程")),
                                    "size": "xs",
                                    "color": "#718096",
                                    "margin": "sm",
                                    "wrap": False,
                                },
                            ],
                        },
                        {
                            "type": "text",
                            "text": item.get("title", "未命名項目"),
                            "size": "sm",
                            "weight": "bold",
                            "color": "#1A202C",
                            "wrap": True,
                        },
                        {
                            "type": "text",
                            "text": f"⏰ 截止：{due_display}",
                            "size": "xs",
                            "color": "#E53E3E",
                        },
                    ],
                }
            )

    bubble_dict: dict[str, Any] = {
        "type": "bubble",
        "size": "mega",
        "header": {
            "type": "box",
            "layout": "vertical",
            "backgroundColor": "#1E3A8A",
            "paddingAll": "16px",
            "contents": [
                {
                    "type": "text",
                    "text": "📚 NTU COOL 待辦清單",
                    "weight": "bold",
                    "size": "lg",
                    "color": "#FFFFFF",
                },
                {
                    "type": "text",
                    "text": f"尚有 {len(items)} 項未到期作業／測驗",
                    "size": "xs",
                    "color": "#BFDBFE",
                    "margin": "xs",
                },
            ],
        },
        "body": {
            "type": "box",
            "layout": "vertical",
            "paddingAll": "16px",
            "contents": body_contents,
        },
        "footer": {
            "type": "box",
            "layout": "vertical",
            "paddingAll": "12px",
            "contents": [
                {
                    "type": "button",
                    "style": "primary",
                    "color": "#2563EB",
                    "height": "sm",
                    "action": {
                        "type": "uri",
                        "label": "前往 NTU COOL",
                        "uri": to_external_browser_url(config.COOL_BASE_URL),
                    },
                }
            ],
        },
    }

    return FlexMessage(
        alt_text=f"NTU COOL 待辦清單（共 {len(items)} 項）",
        contents=FlexContainer.from_dict(bubble_dict),
        quick_reply=build_default_quick_reply(),
    )


def reply_message(reply_token: str, messages: list[Any]) -> bool:
    """透過免費的 LINE Reply API 回覆使用者訊息。"""
    try:
        api = _get_messaging_api()
        api.reply_message(
            ReplyMessageRequest(
                reply_token=reply_token,
                messages=messages,
            )
        )
        return True
    except Exception as exc:
        logger.error("LINE Reply 回覆失敗：%s", exc)
        return False
