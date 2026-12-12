"""
Shared code of the Facebook live DM Lambdas. The same zip is deployed as:
  fb_dm_processor  (processor.lambda_handler)  SQS fb_dm_queue.fifo -> fb_messages / fb_conversations
  fb_live_ws       (ws.lambda_handler)         every route of the facebook_live_ws WebSocket API
  fb_live_push     (push.lambda_handler)       streams of fb_messages / fb_conversations -> open dashboards

Tables
  fb_messages       PK mid. GSI by_conv (conv_key = "<page_id>#<psid>", ts). One row per message.
  fb_conversations  PK page_id, SK psid. GSI by_last (page_id, last_message_at). One row per chat.
  fb_ws_connections PK connection_id. GSI by_account (account_id = page id). TTL ttl.
All times are epoch milliseconds, as Meta sends them, so messages of the same second keep their order.

The dashboard gets messages and chats in one shape, whether it asked for them (getMessages /
getConversations) or they were pushed (message_upsert / conversation_updated): to_message and
to_conversation below are the only place that shape is built.
"""
import json
import os
import re
import time
from decimal import Decimal
from urllib.parse import quote

import boto3
from botocore.config import Config

REGION = "us-west-1"
GRAPH_URL = "https://graph.facebook.com/v23.0"
APP_ID = os.environ.get("FB_APP_ID", "476469342032707")
MEDIA_BUCKET = os.environ.get("MEDIA_BUCKET", "repaly-fb-dm-media-225989378089")

MESSAGES_TABLE = "fb_messages"
CONVERSATIONS_TABLE = "fb_conversations"
CONNECTIONS_TABLE = "fb_ws_connections"
PAGES_TABLE = "facebook_account_repository"

REPLY_WINDOW_MS = 24 * 60 * 60 * 1000     # Messenger allows a normal reply within 24 h of the customer's last message
MEDIA_URL_SECONDS = 60 * 60               # a view link works for 1 hour
PREVIEW_CHARS = 200
MEDIA_TYPES = {"image", "video", "audio", "file", "sticker"}
LABELS = {
    "image": "[Image]", "video": "[Video]", "audio": "[Voice message]", "file": "[File]",
    "sticker": "[Sticker]", "template": "[Card]", "fallback": "[Link]", "postback": "[Button]",
}
LIKE_STICKER_IDS = {369239263222822, 369239343222814, 369239383222810}  # the small / medium / large thumbs up
# Each Page has its own chat categories, stored as a list in facebook_account_repository.dm_categories
# (not "category": that attribute is the Page's own Facebook category). No list set -> these.
DEFAULT_CATEGORIES = ["potential_buyer", "inquiry", "spam", "collaboration"]
MAX_TAGS = 20
MAX_TAG_CHARS = 30

_config = Config(retries={"mode": "standard", "max_attempts": 5})
dynamodb = boto3.resource("dynamodb", region_name=REGION, config=_config)
messages = dynamodb.Table(MESSAGES_TABLE)
conversations = dynamodb.Table(CONVERSATIONS_TABLE)
connections = dynamodb.Table(CONNECTIONS_TABLE)
pages = dynamodb.Table(PAGES_TABLE)
s3 = boto3.client("s3", region_name=REGION, endpoint_url=f"https://s3.{REGION}.amazonaws.com",
                  config=Config(signature_version="s3v4", s3={"addressing_style": "virtual"}))


def now_ms():
    return int(time.time() * 1000)


def conv_key(page_id, psid):
    return f"{page_id}#{psid}"


# ---- what the dashboard sees ----------------------------------------------------------

def to_message(row, read_watermark=None, delivered_watermark=None):
    """A fb_messages row as the dashboard gets it, without view links (add_media_urls adds them).
    Ticks of our own messages come from the chat's watermarks: they are passed by getMessages, and on a
    push the dashboard applies the watermarks of the next conversation_updated itself."""
    return {
        "mid": row.get("mid"),
        "direction": row.get("direction"),                 # in = customer, out = page
        "source": row.get("source"),                       # customer | dashboard | automation | page_inbox
        "type": row.get("type") or "unknown",              # text | image | video | audio | file | sticker | postback | ...
        "text": row.get("text"),
        "attachments": [to_attachment(a) for a in row.get("attachments") or []],
        "preview": row.get("preview"),
        "ts": to_int(row.get("ts")),
        "status": message_status(row, read_watermark, delivered_watermark),
        "reply_to": row.get("reply_to"),                   # mid of the quoted message
        "reaction": row.get("customer_reaction"),          # emoji the customer put on this message
        "page_reaction": row.get("page_reaction"),         # emoji the page put on it
        "edited": bool(row.get("edited")),
        "deleted": bool(row.get("deleted")),               # the customer unsent it
        "postback_payload": row.get("postback_payload"),
        "quick_reply_payload": row.get("quick_reply_payload"),
        "referral": row.get("referral"),                   # ad / m.me link the chat came from
        "error": row.get("send_error"),
    }


def to_attachment(att):
    return {
        "type": att.get("type"),
        "status": attachment_status(att),                  # ready | loading | failed | unavailable | None (not media)
        "mime": att.get("mime"),
        "name": att.get("name"),
        "size": to_int(att.get("size")),
        "title": att.get("title"),                         # shared link / card title
        "link": att.get("link"),                           # shared link / card URL (not a file)
        "sticker_id": to_int(att.get("sticker_id")),
    }


def attachment_status(att):
    if att.get("type") not in MEDIA_TYPES:
        return None
    if att.get("media_key"):
        return "ready"
    if att.get("media_error"):
        return "failed"
    if att.get("pending"):
        return "loading"
    return "unavailable"


def message_status(row, read_watermark=None, delivered_watermark=None):
    if row.get("direction") != "out":
        return None
    if row.get("status") == "failed":
        return "failed"
    ts = to_int(row.get("ts")) or 0
    if read_watermark and ts <= read_watermark:
        return "read"
    if delivered_watermark and ts <= delivered_watermark:
        return "delivered"
    return "sent"


def add_media_urls(message, row):
    for out, att in zip(message["attachments"], row.get("attachments") or []):
        out["url"] = presign(att["media_key"], att.get("name")) if att.get("media_key") else None
    return message


def to_conversation(row, now):
    """A fb_conversations row as the dashboard gets it, without the picture link (add_profile_url adds it)."""
    last_inbound = to_int(row.get("last_inbound_at"))
    return {
        "psid": row.get("psid"),
        "name": row.get("name"),                           # null -> the frontend shows "Facebook user"
        "last_message": row.get("last_message_preview"),
        "last_message_at": to_int(row.get("last_message_at")),
        "last_message_direction": row.get("last_message_direction"),
        "last_message_source": row.get("last_message_source"),
        "unread": to_int(row.get("unread_count")) or 0,
        "can_reply": bool(last_inbound) and now - last_inbound < REPLY_WINDOW_MS,
        "reply_window_ends_at": last_inbound + REPLY_WINDOW_MS if last_inbound else None,
        "read_watermark": to_int(row.get("read_watermark")),
        "delivered_watermark": to_int(row.get("delivered_watermark")),
        "referral": row.get("last_referral"),
        # The customer's message is the last one in the chat: nobody (dashboard, automation, Page inbox) replied.
        "unreplied": row.get("last_message_direction") == "in",
        "escalated": bool(row.get("escalated")),
        "escalated_at": to_int(row.get("escalated_at")),
        "category": row.get("category"),                   # one of the Page's categories, or null
        "tags": list(row.get("tags") or []),               # the seller's own labels on this customer
        "first_contact_at": to_int(row.get("created_at")),
        "last_customer_message_at": last_inbound,
    }


def add_profile_url(conversation, row):
    key = row.get("profile_pic_key")
    conversation["profile_pic"] = presign(key) if key else None
    return conversation


def presign(key, download_name=None):
    params = {"Bucket": MEDIA_BUCKET, "Key": key}
    if download_name:
        params["ResponseContentDisposition"] = attachment_header(str(download_name))
    return s3.generate_presigned_url("get_object", Params=params, ExpiresIn=MEDIA_URL_SECONDS)


def attachment_header(name):  # a download keeps the customer's file name, e.g. bill.pdf
    name = name[:150]
    ascii_name = re.sub(r"[^A-Za-z0-9._ -]", "_", name) or "file"
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}"


# ---- small helpers ----------------------------------------------------------------------

def preview_of(text, attachments, msg_type=None):
    if text:
        return text[:PREVIEW_CHARS]
    if attachments:
        first = attachments[0]
        if first.get("type") == "sticker" and to_int(first.get("sticker_id")) in LIKE_STICKER_IDS:
            return "\U0001F44D"
        return (first.get("title") or LABELS.get(first.get("type")) or "[Attachment]")[:PREVIEW_CHARS]
    return LABELS.get(msg_type, "[Message]")


def to_dynamo(value):
    """Meta's JSON as DynamoDB accepts it: floats become Decimal."""
    return json.loads(json.dumps(value), parse_float=Decimal)


def decimal_default(value):
    if isinstance(value, Decimal):
        return int(value) if value % 1 == 0 else float(value)
    if isinstance(value, set):
        return list(value)
    raise TypeError(f"not JSON serializable: {type(value).__name__}")


def to_int(value):
    if isinstance(value, bool):
        return None
    return int(value) if isinstance(value, (Decimal, int, float)) else None


def is_condition_failure(exc):
    return getattr(exc, "response", {}).get("Error", {}).get("Code") == "ConditionalCheckFailedException"


def touch_conversation(page_id, psid, *, ts, preview, direction, source, mid, inbound=False):
    """Shows this message as the chat's last one, unless a newer one is already shown. Creates the chat row.
    inbound=True also moves the 24 h reply window (one write, so the dashboard gets one update).
    False = a newer message is already shown and nothing was written."""
    now = now_ms()
    window = ", last_inbound_at = :ts" if inbound else ""
    try:
        conversations.update_item(
            Key={"page_id": page_id, "psid": psid},
            UpdateExpression="SET last_message_at = :ts, last_message_preview = :p, last_message_direction = :d, "
                             "last_message_source = :s, last_message_mid = :m, updated_at = :now, "
                             "created_at = if_not_exists(created_at, :now)" + window,
            ConditionExpression="attribute_not_exists(last_message_at) OR last_message_at <= :ts",
            ExpressionAttributeValues={":ts": ts, ":p": preview, ":d": direction, ":s": source, ":m": mid,
                                       ":now": now},
        )
        return True
    except Exception as exc:
        if is_condition_failure(exc):
            return False
        raise


def page_categories(page_id):
    """The Page's chat categories: facebook_account_repository.dm_categories, else DEFAULT_CATEGORIES."""
    row = pages.get_item(Key={"id": str(page_id)}, ProjectionExpression="dm_categories").get("Item") or {}
    seen, categories = set(), []
    for value in row.get("dm_categories") or []:
        name = value.strip() if isinstance(value, str) else ""
        if name and name.lower() not in seen:
            seen.add(name.lower())
            categories.append(name)
    return categories or list(DEFAULT_CATEGORIES)


def get_page(page_id):
    """The connected Page's row (token and status), or None when the Page is not connected to Repaly."""
    return pages.get_item(Key={"id": str(page_id)},
                          ProjectionExpression="id, access_token, token_status, user_id").get("Item")
