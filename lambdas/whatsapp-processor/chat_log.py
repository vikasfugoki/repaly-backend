# Chat history in CloudWatch instead of wa_messages: every message is printed as one JSON "chat line",
# and on a new customer message the last HISTORY_DAYS of that chat are read back (Logs Insights) and printed.

import json
import logging
import re
import time
from datetime import datetime, timedelta, timezone

import settings
from helpers import as_dict, clean, log, now, to_int
from parsing import conv_key, preview

LINE_TAG = "wa_chat"                                # "msg" value of every chat line; the query filters on it
IST = timezone(timedelta(hours=5, minutes=30))      # printed times are IST
_SAFE_CONV = re.compile(r"\d+#\d+")                 # conv goes into the query text, so digits and "#" only

_logs = None                                        # boto3 CloudWatch Logs client, created on the first query
_recent: dict[str, list[dict]] = {}                 # conv -> lines this container just wrote (CloudWatch shows them late)
_cache: dict[str, tuple[float, list[dict]]] = {}    # conv -> (fetched at, query rows), reused for HISTORY_CACHE_S


# ---- writing -------------------------------------------------------------------

def text_of(msg_type: str, content: dict | None) -> str:  # full text for text messages, the inbox preview otherwise
    if msg_type == "text":
        return str(as_dict(content).get("body") or "")
    return preview(msg_type, content)


def log_message(item: dict, *, remember: bool = True) -> None:
    # one chat line for a row built by parsing.message_item (customer message, phone-app reply or history)
    _emit({"kind": "message", "conv": item["conv_key"], "wamid": item["wamid"], "dir": item["direction"],
           "source": item["source"], "ts": item["ts"], "type": item["type"],
           "text": text_of(item["type"], item.get("content"))}, remember)


def log_change(kind: str, conv: str, wamid: str, *, ts: int, msg_type: str | None = None,
               text: str | None = None) -> None:
    # "edit" (with the new text) or "delete" for an earlier message; applied on top of it when the chat is printed
    _emit({"kind": kind, "conv": conv, "wamid": wamid, "ts": ts, "type": msg_type, "text": text}, True)


def _emit(fields: dict, remember: bool) -> None:
    # print(), not logging: the CloudWatch event must be pure JSON so Logs Insights can filter on its fields
    line = clean({"msg": LINE_TAG, **fields})
    print(json.dumps(line, default=str))
    if remember:
        _remember(line)


def _remember(line: dict) -> None:
    t = time.time()
    _recent.setdefault(line["conv"], []).append({**line, "_at": t})
    for conv in list(_recent):  # forget lines old enough that the query finds them anyway
        kept = [old for old in _recent[conv] if t - old["_at"] < settings.RECENT_KEEP_S]
        if kept:
            _recent[conv] = kept
        else:
            del _recent[conv]


def waiting_texts(item: dict) -> list[str]:
    # what the customer typed (text or photo/video caption) in this message and in the ones just before it that got
    # no reply yet, oldest first. A batch gets one reply, to its last message, but "RS101" can be in an earlier one.
    # From this container's memory only: it has every message of the batch, and CloudWatch shows replies late
    waiting = {item["wamid"]: (item["type"], text_of(item["type"], item.get("content")))}
    deleted = set()
    for line in reversed(_recent.get(item["conv_key"], [])):
        if line["kind"] == "delete":
            deleted.add(line["wamid"])
        elif line["kind"] == "message":
            if line["dir"] == "out":
                break  # everything before this was already answered
            waiting.setdefault(line["wamid"], (line.get("type"), line.get("text") or ""))
    return [text for wamid, (msg_type, text) in reversed(waiting.items())
            if msg_type in ("text", "image", "video") and wamid not in deleted]


# ---- reading -------------------------------------------------------------------

def print_history(pnid: str, customer: str, *, current_wamid: str, name: str | None = None) -> list[dict] | None:
    # prints this chat's last HISTORY_DAYS (oldest first) and returns those messages (for the AI reply);
    # None if CloudWatch couldn't be read
    conv = conv_key(pnid, customer)
    rows = _fetch(conv)
    if rows is None:
        return None
    try:
        chat = _rebuild(rows + _recent.get(conv, []), since=now() - settings.HISTORY_DAYS * 86400)
        who = f"{customer} ({name})" if name else customer
        lines = [f"=== CHAT HISTORY {who} | last {settings.HISTORY_DAYS} days | {len(chat)} messages | IST ==="]
        lines += [_format(m, is_new=m["wamid"] == current_wamid) for m in chat]
        lines.append("=== END CHAT HISTORY ===")
        for line in lines:
            print(line)
        return chat
    except Exception as exc:  # best-effort like the query: a print problem must never retry or stop the queue
        log(logging.WARNING, "chat_history_failed", conv=conv, error=str(exc))
        return None


def _fetch(conv: str) -> list[dict] | None:  # query rows for this chat, reused if fetched in the last few seconds
    t = time.time()
    for key in [k for k, (at, _) in _cache.items() if t - at >= settings.HISTORY_CACHE_S]:
        del _cache[key]
    if conv in _cache:
        return _cache[conv][1]
    rows = _query(conv)
    if rows is not None:
        _cache[conv] = (t, rows)
    return rows


def _query(conv: str) -> list[dict] | None:
    # Logs Insights over this Lambda's log group; None on any error or if it runs past HISTORY_QUERY_TIMEOUT_S
    if not _SAFE_CONV.fullmatch(conv):
        log(logging.WARNING, "chat_history_skipped", reason="unexpected conv", conv=conv)
        return None
    # ts filter too: old history lines (logged recently at onboarding) must not use up the row limit
    since = now() - settings.HISTORY_DAYS * 86400
    query = (f'fields kind, wamid, dir, `source`, ts, type, text'  # backticks: SOURCE is also an Insights command
             f' | filter msg = "{LINE_TAG}" and conv = "{conv}" and ts >= {since}'
             f" | limit {settings.HISTORY_MAX_LINES}")
    try:
        client = _client()
        qid = client.start_query(logGroupName=settings.CHAT_LOG_GROUP, queryString=query,
                                 startTime=since, endTime=now() + 60)["queryId"]
        deadline = time.time() + settings.HISTORY_QUERY_TIMEOUT_S
        while time.time() < deadline:
            time.sleep(0.5)
            resp = client.get_query_results(queryId=qid)
            if resp["status"] == "Complete":
                return [_row(r) for r in resp.get("results", [])]
            if resp["status"] not in ("Scheduled", "Running"):
                raise RuntimeError(f"query {resp['status']}")
        client.stop_query(queryId=qid)
        raise TimeoutError(f"query took over {settings.HISTORY_QUERY_TIMEOUT_S}s")
    except Exception as exc:  # the print is best-effort: never retry or stop the queue because of it
        log(logging.WARNING, "chat_history_failed", conv=conv, error=str(exc))
        return None


def _row(fields: list[dict]) -> dict:  # Insights row [{"field": "ts", "value": "1792..."}, ...] -> dict
    row = {f["field"]: f["value"] for f in fields if not f["field"].startswith("@")}
    row["ts"] = to_int(row.get("ts")) or 0
    return row


def _rebuild(lines: list[dict], *, since: int) -> list[dict]:
    # one entry per message (repeats from retries dropped), edits/deletes applied, only messages since `since`
    chat: dict[str, dict] = {}
    for line in lines:
        if line.get("kind") == "message" and line.get("wamid"):
            chat.setdefault(line["wamid"], dict(line))
    changes = [line for line in lines if line.get("kind") in ("edit", "delete")]
    for change in sorted(changes, key=lambda c: c.get("ts") or 0):
        m = chat.get(change.get("wamid"))
        if m is None:
            continue  # the original is older than HISTORY_DAYS, or was never logged
        if change["kind"] == "delete":
            m["deleted"] = True
        else:
            m["text"], m["edited"] = change.get("text") or m.get("text"), True
    return sorted((m for m in chat.values() if (m.get("ts") or 0) >= since), key=lambda m: m.get("ts") or 0)


def _format(m: dict, *, is_new: bool) -> str:  # "2026-10-26 14:02  customer: Price kya hai?"
    when = datetime.fromtimestamp(m.get("ts") or 0, IST).strftime("%Y-%m-%d %H:%M")
    who = "customer" if m.get("dir") == "in" else "ai (not sent)" if m.get("source") == "ai_draft" else "business"
    text = "[message deleted]" if m.get("deleted") else " ".join(str(m.get("text") or "").split())
    if m.get("edited") and not m.get("deleted"):
        text += " (edited)"
    return f"{when}  {who}: {text}" + ("   <- new message" if is_new else "")


def _client():
    global _logs
    if _logs is None:
        import boto3
        from botocore.config import Config
        _logs = boto3.client("logs", config=Config(retries={"mode": "standard", "max_attempts": 3}))
    return _logs
