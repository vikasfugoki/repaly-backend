# Every DynamoDB read/write lives here. Each function is safe to run twice (idempotent).

import logging
from datetime import datetime, timezone
from typing import Any, Callable

import settings
from helpers import Update, log, now

_dynamodb = None          # boto3 DynamoDB resource, created once per warm container
_known_channels: set[str] = set()  # numbers already ensured in wa_channels during this container's life


def resource():
    global _dynamodb
    if _dynamodb is None:
        import boto3
        from botocore.config import Config
        _dynamodb = boto3.resource("dynamodb", config=Config(retries={"mode": "standard", "max_attempts": 5}))
    return _dynamodb


def table(name: str):
    return resource().Table(name)


def _is_condition_failure(exc: Exception) -> bool:  # True when DynamoDB refused because a condition didn't match
    code = getattr(exc, "response", {}).get("Error", {}).get("Code")
    return code == "ConditionalCheckFailedException"


def _update(table_name: str, key: dict, upd: Update, condition: str | None = None) -> bool:
    # runs one UpdateItem; returns False if the condition didn't match (expected, not an error)
    try:
        table(table_name).update_item(Key=key, **upd.kwargs(condition))
        return True
    except Exception as exc:
        if _is_condition_failure(exc):
            return False
        raise


# ---- wa_messages -------------------------------------------------------------
# Every chat message, for the dashboard (read through the by_conv index: conv_key + ts). Saved IN ADDITION to the
# CloudWatch chat lines (chat_log.py); handlers.py and ai_reply.py call these only through save_for_dashboard.

def save_for_dashboard(action: Callable[[], Any], **ids: Any) -> None:
    # runs one wa_messages write. Best-effort: a problem is logged and never raised, so it can't retry the event,
    # stop the queue or skip anything else this Lambda does
    try:
        action()
    except Exception as exc:
        log(logging.WARNING, "wa_messages_save_failed", error=str(exc), **ids)


def save_outgoing_message(item: dict) -> None:
    # saves a business message (phone app, AI) as an update, not a put: its status webhook can come first and make a
    # row with only the ticks (set_status); this fills in the content and keeps those ticks. Safe to run twice.
    upd = Update().set("updated_at", now())
    for field, val in item.items():
        if field in ("wamid", "status"):
            continue
        if field in ("created_at", "edited", "revoked"):  # never undo an edit/delete already on this row
            upd.set_if_missing(field, val)
        else:
            upd.set(field, val)
    _update(settings.MESSAGES_TABLE, {"wamid": item["wamid"]}, upd)


def insert_message(item: dict, *, bump_unread: bool, profile_name: str | None) -> bool:
    # saves a new message; for customer messages also does unread+1 in the SAME transaction.
    # Returns False if this wamid already exists (duplicate event) - then nothing is written twice.
    if not bump_unread and not profile_name:
        try:
            table(settings.MESSAGES_TABLE).put_item(Item=item, ConditionExpression="attribute_not_exists(wamid)")
            return True
        except Exception as exc:
            if _is_condition_failure(exc):
                return False
            raise

    conv = Update().set("updated_at", now()).set("profile_name", profile_name)
    if bump_unread:
        conv.add("unread_count", 1)
    try:
        resource().meta.client.transact_write_items(TransactItems=[
            {"Put": {"TableName": settings.MESSAGES_TABLE, "Item": item,
                     "ConditionExpression": "attribute_not_exists(wamid)"}},
            {"Update": {"TableName": settings.CONVERSATIONS_TABLE,
                        "Key": {"phone_number_id": item["phone_number_id"], "customer_phone": item["customer_phone"]},
                        **conv.kwargs()}},
        ])
        return True
    except Exception as exc:
        reasons = getattr(exc, "response", {}).get("CancellationReasons") or []
        if reasons and reasons[0].get("Code") == "ConditionalCheckFailed":  # first item = message already exists
            return False
        raise


def set_status(wamid: str, *, pnid: str, customer: str, status: str, rank: int, ts: int,
               errors: list | None, pricing_category: str | None, source: str = "dashboard") -> bool:
    # moves ticks forward only (read never goes back to delivered); creates a stub if the message isn't stored yet
    # (source = who sent it, used only for that stub: dashboard or broadcast)
    upd = (Update()
           .set("status", status.upper()).set("status_rank", rank).set("status_at", ts)
           .set("status_errors", errors or None).set("pricing_category", pricing_category)
           .set("updated_at", now())
           .set_if_missing("phone_number_id", pnid).set_if_missing("customer_phone", customer)
           .set_if_missing("conv_key", f"{pnid}#{customer}").set_if_missing("direction", "out")
           .set_if_missing("source", source).set_if_missing("ts", ts))
    cond = f"attribute_not_exists({upd.name('status_rank')}) OR {upd.name('status_rank')} < {upd.value(rank)}"
    return _update(settings.MESSAGES_TABLE, {"wamid": wamid}, upd, cond)


def mark_edited(wamid: str, *, stub: dict, new_type: str | None, new_content: Any, edit_wamid: str, ts: int) -> None:
    # replaces the content of an earlier message; creates a stub row if we never saw the original
    upd = (Update().set("type", new_type).set("content", new_content).set("edited", True)
           .set("edited_at", ts).set("edit_wamid", edit_wamid).set("updated_at", now()))
    for field, val in stub.items():
        upd.set_if_missing(field, val)
    _update(settings.MESSAGES_TABLE, {"wamid": wamid}, upd)


def mark_revoked(wamid: str, *, stub: dict, ts: int) -> None:
    # flags a message as deleted (content is kept for the record; the CRM shows "deleted")
    upd = Update().set("revoked", True).set("revoked_at", ts).set("updated_at", now())
    for field, val in stub.items():
        upd.set_if_missing(field, val)
    _update(settings.MESSAGES_TABLE, {"wamid": wamid}, upd)


def existing_wamids(wamids: list[str]) -> set[str]:
    # which of these wamids are already stored (BatchGetItem, 100 keys per call)
    found: set[str] = set()
    unique = list(dict.fromkeys(wamids))
    for i in range(0, len(unique), 100):
        request = {settings.MESSAGES_TABLE: {"Keys": [{"wamid": w} for w in unique[i:i + 100]],
                                             "ProjectionExpression": "wamid"}}
        while request:
            resp = resource().batch_get_item(RequestItems=request)
            found.update(row["wamid"] for row in resp.get("Responses", {}).get(settings.MESSAGES_TABLE, []))
            request = resp.get("UnprocessedKeys") or None
    return found


def insert_many(items: list[dict]) -> None:
    # bulk write for history (25 per call, retries unprocessed items automatically)
    with table(settings.MESSAGES_TABLE).batch_writer(overwrite_by_pkeys=["wamid"]) as batch:
        for item in items:
            batch.put_item(Item=item)


def fill_history_media(wamid: str, *, msg_type: str, content: Any) -> bool:
    # puts the real media id into an earlier "media_placeholder" history message; False if that message isn't stored
    upd = Update().set("type", msg_type).set("content", content).set("updated_at", now())
    return _update(settings.MESSAGES_TABLE, {"wamid": wamid}, upd, "attribute_exists(wamid)")


# ---- wa_conversations ----------------------------------------------------------

def bump_unread(pnid: str, customer: str, *, wamid: str, profile_name: str | None) -> bool:
    # unread+1 for a new customer message; returns False if this wamid was just counted (retried event)
    upd = (Update().set("updated_at", now()).set("profile_name", profile_name)
           .add("unread_count", 1).set("last_unread_wamid", wamid))
    field = upd.name("last_unread_wamid")
    cond = f"attribute_not_exists({field}) OR {field} <> {upd.value(wamid)}"
    return _update(settings.CONVERSATIONS_TABLE, {"phone_number_id": pnid, "customer_phone": customer}, upd, cond)


def claim_ai_reply(pnid: str, customer: str, wamid: str) -> bool:
    # marks that the AI replied to this customer message; False if it was already marked (retried event -> no resend)
    upd = Update().set("last_ai_reply_for", wamid).set("updated_at", now())
    field = upd.name("last_ai_reply_for")
    cond = f"attribute_not_exists({field}) OR {field} <> {upd.value(wamid)}"
    return _update(settings.CONVERSATIONS_TABLE, {"phone_number_id": pnid, "customer_phone": customer}, upd, cond)


def touch_conversation(pnid: str, customer: str, *, ts: int, preview: str, direction: str,
                       source: str, wamid: str) -> bool:
    # sets "last message" on the inbox row, only if this message is newer than the one already shown
    upd = (Update().set("last_message_at", ts).set("last_message_preview", preview)
           .set("last_message_direction", direction).set("last_message_source", source)
           .set("last_message_wamid", wamid).set("updated_at", now()))
    last = upd.name("last_message_at")
    cond = f"attribute_not_exists({last}) OR {last} <= {upd.value(ts)}"
    return _update(settings.CONVERSATIONS_TABLE, {"phone_number_id": pnid, "customer_phone": customer}, upd, cond)


def touch_last_inbound(pnid: str, customer: str, ts: int) -> bool:
    # last customer message time = start of the 24 h window (phone-app replies never change it)
    upd = Update().set("last_inbound_at", ts)
    field = upd.name("last_inbound_at")
    cond = f"attribute_not_exists({field}) OR {field} < {upd.value(ts)}"
    return _update(settings.CONVERSATIONS_TABLE, {"phone_number_id": pnid, "customer_phone": customer}, upd, cond)


def set_conversation_name(pnid: str, customer: str, name: str | None) -> bool:
    # copies the address-book name onto an existing inbox row (no row -> nothing to do)
    upd = Update().set("updated_at", now())
    upd.set("contact_name", name) if name else upd.remove("contact_name")
    return _update(settings.CONVERSATIONS_TABLE, {"phone_number_id": pnid, "customer_phone": customer},
                   upd, "attribute_exists(customer_phone)")


def get_conversation(pnid: str, customer: str) -> dict:
    # what the AI must know of this chat: ai_paused_until (a person has it until then), ai_details. {} = no row yet
    resp = table(settings.CONVERSATIONS_TABLE).get_item(
        Key={"phone_number_id": pnid, "customer_phone": customer}, ConsistentRead=True,
        ProjectionExpression="#p, #d", ExpressionAttributeNames={"#p": "ai_paused_until", "#d": "ai_details"})
    return resp.get("Item") or {}


def hand_over(pnid: str, customer: str, *, reason: str, summary: str, until: int) -> None:
    # gives the chat to a person: the AI is quiet until then, or until someone resumes it in the dashboard
    upd = (Update().set("ai_handover", {"reason": reason, "summary": summary, "at": now()})
           .set("ai_paused_until", until).set("updated_at", now()))
    _update(settings.CONVERSATIONS_TABLE, {"phone_number_id": pnid, "customer_phone": customer}, upd)


def save_customer_details(pnid: str, customer: str, details: dict) -> None:
    upd = Update().set("ai_details", details).set("updated_at", now())
    _update(settings.CONVERSATIONS_TABLE, {"phone_number_id": pnid, "customer_phone": customer}, upd)


# ---- wa_contacts ----------------------------------------------------------------

def upsert_contact(pnid: str, phone: str, *, full_name: str | None, first_name: str | None,
                   removed: bool, ts: int | None) -> None:
    # add/edit/remove from the phone address book; a removed contact is flagged, not deleted
    upd = (Update().set("removed", removed).set("contact_ts", ts).set("updated_at", now())
           .set("full_name", full_name).set("first_name", first_name).set_if_missing("created_at", now()))
    _update(settings.CONTACTS_TABLE, {"phone_number_id": pnid, "phone": phone}, upd)


# ---- whatsapp_business_account_repository (written by repaly-backend, only read here) ----------

def get_business_account(pnid: str) -> dict | None:
    # this number's row (id = phone_number_id, one row per number): token, token status and the seller's AI reply
    # details. None = no row = number disconnected (Disconnect on the Accounts page deletes the row)
    resp = table(settings.BUSINESS_ACCOUNTS_TABLE).get_item(
        Key={"id": pnid}, ProjectionExpression="#t, #s, #a",
        ExpressionAttributeNames={"#t": "access_token", "#s": "token_status", "#a": "ai_reply"})
    return resp.get("Item")


# ---- whatsapp_shopify_connection_repository (written by repaly-backend) ----------

def get_shopify_connection(pnid: str) -> dict | None:
    # the Shopify store connected to this number; None = no store connected
    resp = table(settings.SHOPIFY_CONNECTIONS_TABLE).get_item(
        Key={"phone_number_id": pnid}, ProjectionExpression="#d, #t, #s",
        ExpressionAttributeNames={"#d": "shopify_domain", "#t": "access_token", "#s": "token_status"})
    return resp.get("Item")


def mark_shopify_expired(pnid: str, access_token: str) -> bool:
    # Shopify refused this token -> the dashboard shows "Reconnect Shopify". Only while the row still has the same
    # token: the seller may have connected again or disconnected in the meantime
    at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")  # same format as repaly-backend writes
    upd = Update().set("token_status", "expired").set("updated_time", at)
    cond = f"{upd.name('access_token')} = {upd.value(access_token)}"
    return _update(settings.SHOPIFY_CONNECTIONS_TABLE, {"phone_number_id": pnid}, upd, cond)


# ---- wa_channels ----------------------------------------------------------------

def ensure_channel(pnid: str, waba_id: str | None, display: str | None) -> None:
    # makes sure the number has a row (so by_waba can find it later); runs once per number per container
    if pnid in _known_channels:
        return
    upd = (Update().set_if_missing("waba_id", waba_id or None).set_if_missing("display_phone_number", display)
           .set_if_missing("state", "ACTIVE").set_if_missing("created_at", now()))
    _update(settings.CHANNELS_TABLE, {"phone_number_id": pnid}, upd)
    _known_channels.add(pnid)


def set_history_progress(pnid: str, *, progress: int, phase: int | None) -> bool:
    # history sync %; only moves forward, 100 = SYNCED
    upd = (Update().set("history_progress", progress).set("history_phase", phase)
           .set("history_status", "SYNCED" if progress >= 100 else "SYNCING").set("updated_at", now()))
    field = upd.name("history_progress")
    cond = f"attribute_not_exists({field}) OR {field} <= {upd.value(progress)}"
    return _update(settings.CHANNELS_TABLE, {"phone_number_id": pnid}, upd, cond)


def set_history_declined(pnid: str) -> None:
    # business said "don't share chats" during onboarding
    _update(settings.CHANNELS_TABLE, {"phone_number_id": pnid},
            Update().set("history_status", "DECLINED").set("updated_at", now()))


def channels_by_waba(waba_id: str) -> list[str]:
    # account_update only carries the WABA id; find the phone_number_id(s) through the by_waba index
    from boto3.dynamodb.conditions import Key
    resp = table(settings.CHANNELS_TABLE).query(IndexName=settings.CHANNELS_BY_WABA_INDEX,
                                                KeyConditionExpression=Key("waba_id").eq(waba_id))
    return [row["phone_number_id"] for row in resp.get("Items", [])]


def set_channel_event(pnid: str, *, event: str, reason: str | None, initiated_by: str | None,
                      at: int, state: str | None) -> None:
    # stores the latest lifecycle event (disconnect / reconnect) and the resulting state
    upd = (Update().set("last_event", event).set("last_event_reason", reason)
           .set("last_event_initiated_by", initiated_by).set("last_event_at", at)
           .set("state", state).set("updated_at", now()))
    _update(settings.CHANNELS_TABLE, {"phone_number_id": pnid}, upd)


# ---- whatsapp_ai_agents --------------------------------------------------------
# The agent of a number, written by repaly-backend (src/modules/whatsapp/ai-agent). Keys: account_id = phone_number_id,
# item_key = agent | article#<id>. Only read here.

def get_ai_agent(pnid: str) -> tuple[dict | None, list[dict]]:  # (its settings, what it knows)
    items = _items_of(settings.AI_AGENTS_TABLE, pnid)
    config = next((item for item in items if item["item_key"] == "agent"), None)
    return config, [item for item in items if item["item_key"].startswith("article#")]


# ---- whatsapp_chatbot_sheets ---------------------------------------------------
# Sheets shared with the AI, written by repaly-backend (src/modules/whatsapp/sheet-workflows/chatbot-sheet.ts). Keys:
# account_id = phone_number_id, item_key = sheet#<id> | row#<id>#<phone> | part#<id>#<version>#<number>. Only read here.

def _chatbot_items(pnid: str, prefix: str) -> list[dict]:
    return _items_of(settings.CHATBOT_SHEETS_TABLE, pnid, prefix)


def _items_of(table_name: str, pnid: str, prefix: str | None = None) -> list[dict]:
    from boto3.dynamodb.conditions import Key
    keys = Key("account_id").eq(pnid)
    if prefix:
        keys = keys & Key("item_key").begins_with(prefix)
    items, start = [], {}
    while True:
        page = table(table_name).query(KeyConditionExpression=keys, **start)
        items += page.get("Items", [])
        if not page.get("LastEvaluatedKey"):
            return items
        start = {"ExclusiveStartKey": page["LastEvaluatedKey"]}


def get_chatbot_sheets(pnid: str) -> list[dict]:  # what is shared: name, columns, with whom
    return _chatbot_items(pnid, "sheet#")


def get_chatbot_parts(pnid: str, prefix: str) -> list[str]:  # the rows of one sheet for everyone, in order
    return [item["data"] for item in _chatbot_items(pnid, prefix)]


def get_chatbot_rows(pnid: str, keys: list[str]) -> dict[str, str]:  # item_key -> rows, for one customer's own rows
    if not keys:
        return {}
    name = settings.CHATBOT_SHEETS_TABLE
    found, left = {}, {name: {"Keys": [{"account_id": pnid, "item_key": key} for key in keys]}}
    for _ in range(3):  # DynamoDB may hand some keys back
        page = resource().batch_get_item(RequestItems=left)
        found |= {item["item_key"]: item["data"] for item in page["Responses"].get(name, [])}
        left = page.get("UnprocessedKeys")
        if not left:
            return found
    raise RuntimeError("DynamoDB did not return all rows")
