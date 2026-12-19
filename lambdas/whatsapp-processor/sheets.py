# Sheets the seller shares with the AI (Google Sheets / Excel), for ai_reply.py. repaly-backend reads each sheet every
# few minutes and writes it into whatsapp_chatbot_sheets; here it is only read. Two kinds, chosen by the seller:
#   row_customer: every row belongs to one customer (orders). Only the rows with the number this customer writes from
#                 are ever loaded, so the AI cannot tell anyone about somebody else's order, whatever they ask.
#   everyone:     anyone may know every row (products, prices, shops). A small one goes into the prompt as it is, in a
#                 big one the AI looks up what it needs (TOOL, search).
# Only the columns the seller chose are in the table at all.

import json
import logging
import re
import time
import unicodedata
from datetime import datetime

import chat_log
import db
import settings
from helpers import log

_rows_cache: dict[tuple[str, str], tuple[str, list[list[str]]]] = {}  # (pnid, sheet id) -> (version, rows)

RULES = """
- The sheets below are kept up to date by the business. What they say are facts too, like the business details. If a
  sheet and the business details differ, the sheet is right.
- Use the sheets only to answer what the customer asks. Tell them in your own words, never as a raw list of columns."""

CUSTOMER_RULES = """
- <customer_rows> has everything you know about this customer's own orders or records. It was looked up by the WhatsApp
  number they write from. If what they ask about is not in it, say you can't find it under this WhatsApp number, and
  that they can write from the number used for the order or the team will check. Never guess a status or a date.
- You cannot look up anything by another phone number, name or order number, and you have nobody else's records. Say so
  if the customer asks for someone else's."""

SEARCH_RULES = """
- Before you say something is not available or not known, or ask for a product code, look it up with search_sheet.
- search_sheet finds words as they are written in the sheet, mostly in English. Translate what the customer calls it:
  for "कुंदन का हार" or "kundan haar" search "kundan necklace". If nothing is found, search again with one word or
  another name for it before you say it is not available. If it tells you that no row has one of the words, the rows it
  found are about something else or lack that detail: say so, don't present them as what the customer asked for.
- What is in the sheet under another name is the same thing: payal is an anklet. Offer it, don't say you don't have it."""

# the last message before the AI answers from a search: after an English result it would otherwise answer in English
ANSWER_NOW = """\
Now answer the customer's latest message: "{text}"
Write in the same language and script as that message. Hindi in Latin letters (Hinglish) gets Hinglish, like "Haan ji,
₹499 se start hai"; Hindi in Devanagari gets Devanagari; English gets English."""


def for_customer(pnid: str, customer: str) -> tuple[str, dict[str, dict]]:
    # (text for the system prompt, sheets to search in by name). Nothing shared, or any problem -> ("", {}): the AI
    # answers exactly as it does without sheets
    try:
        return prompt(load(pnid, customer))
    except Exception as exc:
        log(logging.WARNING, "sheets_failed", phone_number_id=pnid, error=str(exc))
        return "", {}


def load(pnid: str, customer: str) -> dict:
    # what this customer may be told: {"own": [...], "open": [...]}, one entry per sheet with its rows
    oldest = datetime.fromtimestamp(time.time() - settings.SHEET_MAX_AGE_H * 3600, chat_log.IST)
    headers = [h for h in db.get_chatbot_sheets(pnid)
               if h.get("columns") and datetime.fromisoformat(h["checked_at"]) >= oldest]
    own = [h for h in headers if h.get("share_with") == "row_customer"]
    mine = db.get_chatbot_rows(pnid, [f"row#{h['workflow_id']}#{customer}" for h in own])
    sheets = {"own": [_sheet(h, _rows(mine.get(f"row#{h['workflow_id']}#{customer}"))) for h in own], "open": []}
    for header in headers:
        if header.get("share_with") == "everyone":
            rows = _open_rows(pnid, header)
            if rows:
                sheets["open"].append(_sheet(header, rows))
    return sheets


def _sheet(header: dict, rows: list[list[str]]) -> dict:
    read_at = datetime.fromisoformat(header["checked_at"]).astimezone(chat_log.IST)
    return {"name": header.get("name") or "Sheet", "about": header.get("about"), "columns": header["columns"],
            "rows": rows, "read_at": read_at.strftime("%d %b %H:%M")}


def _rows(data: str | None) -> list[list[str]]:
    return json.loads(data) if data else []


def _open_rows(pnid: str, header: dict) -> list[list[str]]:
    # all rows of a sheet for everyone, kept in memory until it changes (its version does then)
    key, version = (pnid, header["workflow_id"]), header.get("version")
    cached = _rows_cache.get(key)
    if cached and cached[0] == version:
        return cached[1]
    parts = db.get_chatbot_parts(pnid, f"part#{header['workflow_id']}#{version}#")
    if len(parts) != int(header.get("parts") or 0):  # it was replaced just now: the rows from before are still right
        return cached[1] if cached else []
    rows = [row for part in parts for row in _rows(part)]
    _rows_cache.pop(key, None)
    while len(_rows_cache) >= settings.SHEETS_IN_MEMORY:  # the one that was loaded first goes
        _rows_cache.pop(next(iter(_rows_cache)))
    _rows_cache[key] = (version, rows)
    return rows


# ---- for the prompt ----------------------------------------------------------

def prompt(sheets: dict) -> tuple[str, dict[str, dict]]:
    if not sheets["own"] and not sheets["open"]:
        return "", {}
    lines, searchable, left = [], {}, settings.SHEET_PROMPT_CHARS
    if sheets["own"]:
        lines.append("<customer_rows>")
        for sheet in sheets["own"]:
            shown, rest = _fitting(sheet, sheet["rows"], settings.SHEET_PROMPT_CHARS)
            lines.append(_title(sheet))
            lines += shown or ["(nothing under this customer's WhatsApp number)"]
            if rest:
                lines.append(f"({rest} more, not shown)")
        lines.append("</customer_rows>")
    for sheet in sorted(sheets["open"], key=lambda s: len(s["rows"])):
        shown, rest = _fitting(sheet, sheet["rows"], left)
        if rest:
            searchable[sheet["name"]] = sheet
        else:
            left -= sum(len(line) for line in shown)
            lines += [f"<sheet>\n{_title(sheet)}", *shown, "</sheet>"]
    if searchable:
        lines.append("<sheets_to_search>")
        lines += [f"{_title(s)}. {len(s['rows'])} rows. Columns: {', '.join(s['columns'])}"
                  for s in searchable.values()]
        lines.append("</sheets_to_search>")
    rules = RULES + (CUSTOMER_RULES if sheets["own"] else "") + (SEARCH_RULES if searchable else "")
    return f"{rules}\n\n" + "\n".join(lines), searchable


def _title(sheet: dict) -> str:
    about = f" ({sheet['about']})" if sheet["about"] else ""
    return f"Sheet \"{sheet['name']}\"{about}, as of {sheet['read_at']}"


def _line(sheet: dict, row: list[str]) -> str:  # "- Order ID: 1001 | Status: Shipped", empty cells left out
    cells = (f"{column}: {' '.join(value.split())}" for column, value in zip(sheet["columns"], row) if value)
    return ("- " + " | ".join(cells))[: settings.SHEET_ROW_CHARS]


def _fitting(sheet: dict, rows: list[list[str]], chars: int) -> tuple[list[str], int]:
    # the rows as lines, as many as fit in `chars`, and how many did not. The last rows of a sheet are the newest
    lines: list[str] = []
    for row in reversed(rows):
        line = _line(sheet, row)
        chars -= len(line)
        if chars < 0:
            break
        lines.append(line)
    return lines[::-1], len(rows) - len(lines)


# ---- looking something up ----------------------------------------------------

def tool(searchable: dict[str, dict]) -> dict:
    return {"type": "function", "function": {
        "name": "search_sheet",
        "description": "Finds rows in a sheet of the business. Use it for anything the sheet can answer.",
        "parameters": {
            "type": "object",
            "properties": {
                "sheet": {"type": "string", "enum": list(searchable)},
                "words": {"type": "string", "description": "What to look for: a name, type, colour, code, city... "
                                                           "Empty to see what the sheet has."},
                "number_column": {"type": "string", "description": "Only with at_least or at_most: the column they "
                                                                   "are about, like the price."},
                "at_least": {"type": "number"},
                "at_most": {"type": "number"}},
            "required": ["sheet", "words"]}}}


def search(searchable: dict[str, dict], arguments: str) -> str:
    # the answer to one call of the tool, as text for the AI. It wrote the arguments, so they can be anything
    try:
        return _search(searchable, json.loads(arguments or "{}"))
    except Exception as exc:
        log(logging.WARNING, "sheet_search_failed", asked=arguments, error=str(exc))
        return "The search did not work. Don't say it is not available: say the team will check and get back to them."


def _search(searchable: dict[str, dict], wanted: dict) -> str:
    sheet = searchable.get(wanted.get("sheet")) or (next(iter(searchable.values())) if len(searchable) == 1 else None)
    if sheet is None:
        return f"There is no such sheet. Sheets: {', '.join(searchable)}"

    rows = sheet["rows"]
    low, high = _limit(wanted.get("at_least")), _limit(wanted.get("at_most"))
    if low is not None or high is not None:
        at = _column(sheet, wanted.get("number_column"))
        if at is None:
            return f"There is no such number_column. Columns: {', '.join(sheet['columns'])}"
        rows = [row for row in rows if _between(_number(row[at]), low, high)]

    words = _words(str(wanted.get("words") or ""))
    found, unknown = _best(rows, words) if words else (rows, [])
    if not found:  # with some names from the sheet, so the AI sees how they are written and can search again
        names = list(dict.fromkeys(row[0] for row in sheet["rows"] if row[0]))
        some = ", ".join(names[:: max(1, len(names) // 15)][:15])
        return f"Nothing found for this search. The sheet has for example: {some}"[: settings.SHEET_ROW_CHARS]
    shown = [_line(sheet, row) for row in found[: settings.SHEET_RESULTS]]
    text = f"{len(found)} rows found" + (f", the first {len(shown)}:" if len(found) > len(shown) else ":")
    if unknown:
        text = f"No row has: {', '.join(unknown)}. For the other words, {text}"
    if not words and len(found) > len(shown):  # "what do you have?": more names, less about each
        names = ", ".join(dict.fromkeys(row[0] for row in found[:60] if row[0]))
        shown.append(f"First column of more rows: {names[: settings.SHEET_ROW_CHARS]}")
    return "\n".join([text, *shown])[: settings.SHEET_RESULT_CHARS]


def _column(sheet: dict, name: str | None) -> int | None:
    wanted = _fold(name or "")
    return next((i for i, column in enumerate(sheet["columns"]) if _fold(column) == wanted), None)


def _number(cell: str) -> float | None:  # "₹1,299.00" -> 1299.0; "10-20" or "" -> None
    match = re.fullmatch(r"[^\d-]*(-?\d[\d,]*(?:\.\d+)?)[^\d]*", cell.strip())
    return float(match.group(1).replace(",", "")) if match else None


def _limit(value: object) -> float | None:  # the AI also writes "500" or "₹500"; what is no number is no limit
    return None if value is None or isinstance(value, bool) else _number(str(value))


def _between(number: float | None, low: float | None, high: float | None) -> bool:
    return number is not None and (low is None or number >= low) and (high is None or number <= high)


def _fold(text: str) -> str:
    return unicodedata.normalize("NFKC", text).casefold().strip()


def _words(text: str) -> list[str]:
    # \w alone would cut Hindi words at their vowel signs
    return list(dict.fromkeys(re.findall(r"[^\W_]+(?:[\u0300-\u036f\u0900-\u0dff]+[^\W_]*)*", _fold(text))))


def _best(rows: list[list[str]], words: list[str]) -> tuple[list[list[str]], list[str]]:
    # (rows with the most of the words, best first; words no row has). A part of a word counts only when no row has the
    # whole word ("ring" is not "earrings"). A word few rows have counts more than one that many have
    texts = [_fold(" ".join(row)) for row in rows]
    matched, scores, unknown = [0] * len(rows), [0.0] * len(rows), []
    for word in words:
        stem = word[:-1] if len(word) > 3 and word.endswith("s") else word  # earrings -> earring
        whole = re.compile(rf"(?<!\w){re.escape(stem)}s?(?!\w)")
        hits = [i for i, text in enumerate(texts) if stem in text]
        hits = [i for i in hits if whole.search(texts[i])] or hits
        if not hits:
            unknown.append(word)
        for i in hits:
            matched[i] += 1
            scores[i] += len(rows) / len(hits)
    most = max(matched, default=0)
    order = sorted((i for i in range(len(rows)) if matched[i] and matched[i] >= (most + 1) // 2),
                   key=lambda i: (-matched[i], -scores[i], i))
    return [rows[i] for i in order], unknown
