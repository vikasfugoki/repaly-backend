"""
fb_live_ws: every route of the facebook_live_ws WebSocket API, one Lambda routed by routeKey.

Connect: wss://<api>/production?token=<dashboard login JWT>&account_id=<Facebook Page id>
  Refused (401/403) unless the token is valid and its user owns the Page (directly or as a linked login).
Requests (JSON, "action" picks the route) and what comes back on the same socket:
  {"action": "getConversations", "next": <optional>,
   "filter": {"status": "unreplied" | "escalated" | null, "category": "<a Page category>" | "uncategorized" | null}}
      -> {"type": "conversations", "filter": {...}, "categories": [the Page's categories],
          "data": [chat...], "next": {...} | null}                                   newest first, 50 a page
  {"action": "getMessages", "psid": "...", "next": <optional>}
      -> {"type": "messages", "psid": "...", "conversation": chat, "data": [message...], "next": {...} | null}
         the latest 30, oldest first; "next" loads the 30 before them
  {"action": "sendMessage", "psid": "...", "text": "...", "client_id": <optional>}
  {"action": "sendMessage", "psid": "...", "media_key": "<from getUploadUrl>", "client_id": <optional>}
      -> {"type": "send_result", "ok": true, "mid": "...", "psid": "...", "client_id": ...}
  {"action": "markRead", "psid": "..."}                -> {"type": "marked_read", "psid": "..."}
  {"action": "getUploadUrl", "psid": "...", "mime_type": "...", "size": <bytes>, "client_id": <optional>}
      -> {"type": "upload_url", "upload_url": "...", "media_key": "...", "media_type": "...",
          "content_type": "...", "expires_in": 300, "client_id": ...}
  {"action": "setCategory", "psid": "...", "category": "<a Page category>" | null}
      -> {"type": "category_set", "psid": "...", "category": ...}
  {"action": "setEscalated", "psid": "...", "escalated": true | false}
      -> {"type": "escalation_set", "psid": "...", "escalated": ...}
  {"action": "setTags", "psid": "...", "tags": ["..."]}  -> {"type": "tags_set", "psid": "...", "tags": [...]}
  {"action": "ping"}                                    -> {"type": "pong"}
  Any problem                                           -> {"type": "error", "action": "...", "message": "...",
                                                            "client_id": ...}
New messages, ticks and chat list changes arrive on their own from fb_live_push.
The Page always comes from the connection saved at $connect, never from a request.
"""
import base64
import hashlib
import hmac
import json
import os
import re
import time
import urllib.error
import urllib.request
import uuid
from decimal import Decimal

import boto3
from botocore.exceptions import ClientError

import common as c

JWT_SECRET = os.environ.get("JWT_SECRET", "")
CONNECTION_TTL_SECONDS = 9000          # API Gateway closes a socket after 2 h; the row lives a little longer
CONVERSATIONS_PAGE = 50
MESSAGES_PAGE = 30
MAX_TEXT_CHARS = 2000                  # Messenger's limit for one text message
UPLOAD_URL_SECONDS = 5 * 60
SEND_LINK_SECONDS = 60 * 60
META_TIMEOUT_SECONDS = 10
PSID_PATTERN = re.compile(r"^\d{5,25}$")
MB = 1024 * 1024
MAX_UPLOAD_BYTES = 25 * MB             # Messenger's limit for one attachment
ALLOWED_UPLOADS = {                    # mime type -> (Messenger attachment type, file extension)
    "image/jpeg": ("image", ".jpg"), "image/png": ("image", ".png"), "image/gif": ("image", ".gif"),
    "video/mp4": ("video", ".mp4"),
    "audio/mpeg": ("audio", ".mp3"), "audio/mp4": ("audio", ".m4a"), "audio/aac": ("audio", ".aac"),
    "audio/wav": ("audio", ".wav"),
    "application/pdf": ("file", ".pdf"), "text/plain": ("file", ".txt"), "text/csv": ("file", ".csv"),
    "application/zip": ("file", ".zip"),
    "application/msword": ("file", ".doc"),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ("file", ".docx"),
    "application/vnd.ms-excel": ("file", ".xls"),
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ("file", ".xlsx"),
    "application/vnd.ms-powerpoint": ("file", ".ppt"),
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ("file", ".pptx"),
}

_user_tables = {
    "google": c.dynamodb.Table("google_user_repository"),
    "facebook": c.dynamodb.Table("facebook_user_repository"),
}
_page_links = c.dynamodb.Table("facebook_account_user_mapping")


def lambda_handler(event, context):
    ctx = event["requestContext"]
    route = ctx.get("routeKey")
    connection_id = ctx["connectionId"]

    if route == "$connect":
        return connect(event, connection_id)
    if route == "$disconnect":
        c.connections.delete_item(Key={"connection_id": connection_id})
        print(f"disconnected: connection={connection_id}")
        return {"statusCode": 200}

    api = boto3.client("apigatewaymanagementapi", endpoint_url=f"https://{ctx['domainName']}/{ctx['stage']}")
    try:
        body = json.loads(event.get("body") or "{}")
    except json.JSONDecodeError:
        body = {}
    if not isinstance(body, dict):
        body = {}
    action = str(body.get("action") or route)
    client_id = str(body["client_id"])[:100] if body.get("client_id") is not None else None
    reply = Reply(api, connection_id, action, client_id)

    if action == "ping":
        return reply.send({"type": "pong"})
    handler = ROUTES.get(action)
    if handler is None:
        return reply.error(f"Unknown action: {action}")

    conn = c.connections.get_item(Key={"connection_id": connection_id}).get("Item")
    if not conn:
        return reply.error("Connection not found, please reconnect")
    try:
        return handler(reply, conn["account_id"], body)
    except Exception as exc:
        print(f"{action} failed: page={conn['account_id']} error={exc!r}")
        return reply.error("Something went wrong, please try again")


class Reply:
    def __init__(self, api, connection_id, action, client_id):
        self.api, self.connection_id, self.action, self.client_id = api, connection_id, action, client_id

    def send(self, payload):
        try:
            self.api.post_to_connection(ConnectionId=self.connection_id,
                                        Data=json.dumps(payload, default=c.decimal_default).encode("utf-8"))
        except self.api.exceptions.GoneException:
            print(f"connection gone: {self.connection_id}")
        return {"statusCode": 200}

    def error(self, message):
        return self.send({"type": "error", "action": self.action, "message": message, "client_id": self.client_id})


# ---- $connect ------------------------------------------------------------------------------

def connect(event, connection_id):
    params = event.get("queryStringParameters") or {}
    token, page_id = params.get("token"), params.get("account_id")
    if not token or not page_id:
        print(f"connect refused: token or account_id missing, connection={connection_id}")
        return {"statusCode": 401}
    payload = verify_jwt(token)
    if payload is None:
        print(f"connect refused: invalid or expired token, connection={connection_id}")
        return {"statusCode": 401}
    user_id = owner_user_id(payload)
    if not user_id or not owns_page(user_id, page_id):
        print(f"connect refused: user does not own page {page_id}, connection={connection_id}")
        return {"statusCode": 403}

    now = int(time.time())
    c.connections.put_item(Item={"connection_id": connection_id, "account_id": page_id, "user_id": user_id,
                                 "connected_at": now, "ttl": now + CONNECTION_TTL_SECONDS})
    print(f"connected: connection={connection_id} page={page_id}")
    return {"statusCode": 200}


def verify_jwt(token):
    """The payload of a valid, unexpired HS256 token signed with JWT_SECRET (the backend's), otherwise None."""
    if not JWT_SECRET:
        return None
    try:
        header_b64, payload_b64, signature_b64 = token.split(".")
        if json.loads(b64url_decode(header_b64)).get("alg") != "HS256":
            return None
        expected = hmac.new(JWT_SECRET.encode(), f"{header_b64}.{payload_b64}".encode(), hashlib.sha256).digest()
        if not hmac.compare_digest(expected, b64url_decode(signature_b64)):
            return None
        payload = json.loads(b64url_decode(payload_b64))
        if not isinstance(payload.get("exp"), (int, float)) or payload["exp"] < time.time():
            return None
        return payload
    except (ValueError, TypeError, AttributeError):
        return None


def b64url_decode(part):
    return base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))


def owner_user_id(payload):
    """Our user_id for this login, found the same way as the backend's getFacebookAccountIdsFromUserId."""
    table = _user_tables.get(payload.get("loginSource"))
    sub = payload.get("sub")
    if table is None or not sub:
        return None
    item = table.get_item(Key={"id": str(sub)}, ProjectionExpression="user_id").get("Item")
    return item.get("user_id") if item else None


def owns_page(user_id, page_id):
    page = c.pages.get_item(Key={"id": str(page_id)}, ProjectionExpression="user_id").get("Item")
    if not page:
        return False
    if page.get("user_id") == user_id:
        return True
    link = _page_links.get_item(Key={"user_id": user_id, "facebook_account_id": str(page_id)}).get("Item")
    return bool(link)


# ---- getConversations -------------------------------------------------------------------------

FILTER_PAGE_LIMIT = 200      # rows read per query while a filter is on
FILTER_MAX_SCANNED = 3000    # stop and hand back "next" after this many rows, even if the page isn't full
UNCATEGORIZED = "uncategorized"
STATUS_FILTERS = {"unreplied", "escalated"}


def get_conversations(reply, page_id, body):
    categories = c.page_categories(page_id)
    status, category, problem = parse_filter(body.get("filter"), categories)
    if problem:
        return reply.error(problem)

    query = {
        "IndexName": "by_last",
        "KeyConditionExpression": "page_id = :p",
        "ExpressionAttributeValues": {":p": page_id},
        "ScanIndexForward": False,
        "Limit": FILTER_PAGE_LIMIT if (status or category) else CONVERSATIONS_PAGE,
    }
    conditions, names = [], {}
    if status == "unreplied":
        conditions.append("last_message_direction = :in")
        query["ExpressionAttributeValues"][":in"] = "in"
    elif status == "escalated":
        conditions.append("escalated = :yes")
        query["ExpressionAttributeValues"][":yes"] = True
    if category == UNCATEGORIZED:
        conditions.append("attribute_not_exists(#cat)")
        names["#cat"] = "category"
    elif category:
        conditions.append("#cat = :cat")
        names["#cat"] = "category"
        query["ExpressionAttributeValues"][":cat"] = category
    if conditions:
        query["FilterExpression"] = " AND ".join(conditions)
    if names:
        query["ExpressionAttributeNames"] = names

    page_from = body.get("next")
    # The cursor is rebuilt with our own page id, so a client can't page into another Page's chats.
    start = None
    if isinstance(page_from, dict) and page_from.get("psid") and page_from.get("last_message_at") is not None:
        start = {"page_id": page_id, "psid": str(page_from["psid"]),
                 "last_message_at": Decimal(str(page_from["last_message_at"]))}

    # A filter is applied after DynamoDB reads a page, so keep reading until the page is full.
    rows, scanned = [], 0
    while True:
        if start:
            query["ExclusiveStartKey"] = start
        result = c.conversations.query(**query)
        rows += result.get("Items", [])
        scanned += result.get("ScannedCount", 0)
        start = result.get("LastEvaluatedKey")
        if not conditions or len(rows) >= CONVERSATIONS_PAGE or not start or scanned >= FILTER_MAX_SCANNED:
            break
    if len(rows) > CONVERSATIONS_PAGE:
        rows = rows[:CONVERSATIONS_PAGE]
        start = rows[-1]  # carry on right after the last chat sent

    now = c.now_ms()
    data = [c.add_profile_url(c.to_conversation(row, now), row) for row in rows]
    print(f"conversations: page={page_id} status={status} category={category} count={len(data)} "
          f"scanned={scanned} more={start is not None}")
    return reply.send({
        "type": "conversations",
        "filter": {"status": status, "category": category},
        "categories": categories,
        "data": data,
        "next": {"psid": start["psid"], "last_message_at": c.to_int(start["last_message_at"])} if start else None,
    })


def parse_filter(raw, categories):
    """(status, category, problem). status: unreplied | escalated | None. category: one of the Page's
    categories, "uncategorized" or None."""
    if raw is None:
        return None, None, None
    if not isinstance(raw, dict):
        return None, None, "filter must be an object"
    status = raw.get("status") or None
    if status is not None and status not in STATUS_FILTERS:
        return None, None, "filter.status must be unreplied or escalated"
    category = raw.get("category") or None
    if category is not None and category != UNCATEGORIZED and category not in categories:
        return None, None, f"Unknown category: {category}"
    return status, category, None


# ---- getMessages --------------------------------------------------------------------------------

def get_messages(reply, page_id, body):
    psid = str(body.get("psid") or "")
    if not PSID_PATTERN.match(psid):
        return reply.error("psid is missing or invalid")
    key = c.conv_key(page_id, psid)
    query = {
        "IndexName": "by_conv",
        "KeyConditionExpression": "conv_key = :c",
        "ExpressionAttributeValues": {":c": key},
        "ScanIndexForward": False,
        "Limit": MESSAGES_PAGE,
    }
    page_from = body.get("next")
    if isinstance(page_from, dict) and page_from.get("mid") and page_from.get("ts") is not None:
        query["ExclusiveStartKey"] = {"conv_key": key, "ts": Decimal(str(page_from["ts"])),
                                      "mid": str(page_from["mid"])}
    result = c.messages.query(**query)
    rows = list(reversed(result.get("Items", [])))
    last = result.get("LastEvaluatedKey")

    chat_row = c.conversations.get_item(Key={"page_id": page_id, "psid": psid}).get("Item")
    chat = c.add_profile_url(c.to_conversation(chat_row, c.now_ms()), chat_row) if chat_row else None
    read_wm = chat["read_watermark"] if chat else None
    delivered_wm = chat["delivered_watermark"] if chat else None

    print(f"messages: page={page_id} psid={psid} count={len(rows)} more={last is not None}")
    return reply.send({
        "type": "messages",
        "psid": psid,
        "conversation": chat,
        "data": [c.add_media_urls(c.to_message(row, read_wm, delivered_wm), row) for row in rows],
        "next": {"mid": last["mid"], "ts": c.to_int(last["ts"])} if last else None,
    })


# ---- markRead -------------------------------------------------------------------------------------

def mark_read(reply, page_id, body):
    psid = str(body.get("psid") or "")
    if not PSID_PATTERN.match(psid):
        return reply.error("psid is missing or invalid")
    try:
        c.conversations.update_item(
            Key={"page_id": page_id, "psid": psid},
            UpdateExpression="SET unread_count = :zero, updated_at = :now",
            # No chat -> never create one. Already 0 -> no write, so other tabs get no needless push.
            ConditionExpression="attribute_exists(psid) AND unread_count > :zero",
            ExpressionAttributeValues={":zero": 0, ":now": c.now_ms()},
        )
    except ClientError as exc:
        if not c.is_condition_failure(exc):
            raise
    return reply.send({"type": "marked_read", "psid": psid})


# ---- getUploadUrl ---------------------------------------------------------------------------------

def get_upload_url(reply, page_id, body):
    psid = str(body.get("psid") or "")
    if not PSID_PATTERN.match(psid):
        return reply.error("psid is missing or invalid")
    mime = str(body.get("mime_type") or "").split(";")[0].strip().lower()
    if mime not in ALLOWED_UPLOADS:
        return reply.error(f"Facebook does not accept this file type: {mime or 'unknown'}")
    media_type, ext = ALLOWED_UPLOADS[mime]
    try:
        size = int(body.get("size"))
    except (TypeError, ValueError):
        return reply.error("size (in bytes) is required")
    if size <= 0 or size > MAX_UPLOAD_BYTES:
        return reply.error(f"File too big: at most {MAX_UPLOAD_BYTES // MB} MB")

    media_key = f"{page_id}/{psid}/out/{uuid.uuid4().hex}{ext}"
    upload_url = c.s3.generate_presigned_url(
        "put_object", Params={"Bucket": c.MEDIA_BUCKET, "Key": media_key, "ContentType": mime},
        ExpiresIn=UPLOAD_URL_SECONDS)
    return reply.send({"type": "upload_url", "client_id": reply.client_id, "upload_url": upload_url,
                       "media_key": media_key, "media_type": media_type, "content_type": mime,
                       "expires_in": UPLOAD_URL_SECONDS})


# ---- sendMessage ----------------------------------------------------------------------------------

def send_message(reply, page_id, body):
    psid = str(body.get("psid") or "")
    if not PSID_PATTERN.match(psid):
        return reply.error("psid is missing or invalid")

    chat = c.conversations.get_item(Key={"page_id": page_id, "psid": psid},
                                    ProjectionExpression="last_inbound_at").get("Item")
    last_inbound = c.to_int(chat.get("last_inbound_at")) if chat else None
    if not last_inbound or c.now_ms() - last_inbound >= c.REPLY_WINDOW_MS:
        return reply.error("More than 24 hours since the customer's last message: Facebook allows a reply "
                           "only after they message again.")

    if body.get("media_key"):
        message, problem = media_message(body, page_id, psid)
    else:
        message, problem = text_message(body)
    if problem:
        return reply.error(problem)

    page = c.get_page(page_id)
    if not page or not page.get("access_token"):
        return reply.error("This Facebook Page is not connected")

    mid, meta_error = send_to_meta(page_id, page["access_token"], psid, message["meta"])
    if meta_error:
        return reply.error(meta_error)

    ts = c.now_ms()
    row = message["row"]
    try:
        save_sent(mid, page_id, psid, row, ts)
        c.touch_conversation(page_id, psid, ts=ts, preview=row["preview"], direction="out",
                             source="dashboard", mid=mid)
    except Exception as exc:  # the customer already has the message, so still report success
        print(f"save failed after send: page={page_id} mid={mid} error={exc!r}")

    print(f"sent: page={page_id} psid={psid} mid={mid} type={row['type']}")
    return reply.send({"type": "send_result", "ok": True, "mid": mid, "psid": psid, "client_id": reply.client_id})


def text_message(body):
    text = body.get("text")
    if not isinstance(text, str) or not text.strip():
        return None, "Message is empty"
    text = text.strip()
    if len(text) > MAX_TEXT_CHARS:
        return None, f"Message is too long (max {MAX_TEXT_CHARS} characters)"
    return {"meta": {"text": text},
            "row": {"type": "text", "text": text, "preview": text[:c.PREVIEW_CHARS]}}, None


def media_message(body, page_id, psid):
    key = str(body.get("media_key") or "")
    # Only a file uploaded for this Page and this chat (getUploadUrl makes these keys).
    allowed_key = rf"{re.escape(page_id)}/{re.escape(psid)}/out/[0-9a-f]{{32}}\.[a-z0-9]{{1,5}}"
    if not re.fullmatch(allowed_key, key):
        return None, "This file can't be sent, please attach it again"
    try:
        head = c.s3.head_object(Bucket=c.MEDIA_BUCKET, Key=key)
    except ClientError:
        return None, "File not found, please attach it again"
    mime = (head.get("ContentType") or "").lower()
    size = int(head["ContentLength"])
    if mime not in ALLOWED_UPLOADS or size > MAX_UPLOAD_BYTES:
        return None, "This file can't be sent, please attach it again"
    media_type = ALLOWED_UPLOADS[mime][0]
    file_name = str(body.get("file_name") or "").strip()[:200] or None

    link = c.s3.generate_presigned_url("get_object", Params={"Bucket": c.MEDIA_BUCKET, "Key": key},
                                       ExpiresIn=SEND_LINK_SECONDS)
    attachment = {"type": media_type, "media_key": key, "mime": mime, "size": size}
    if file_name and media_type == "file":
        attachment["name"] = file_name
    return {
        "meta": {"attachment": {"type": media_type, "payload": {"url": link, "is_reusable": False}}},
        "row": {"type": media_type, "attachments": [attachment],
                "preview": c.preview_of(None, [attachment]) if media_type != "file" else (file_name or "[File]")},
    }, None


def send_to_meta(page_id, token, psid, message):
    """(mid, None) when Messenger accepted the message, (None, message for the seller) when not."""
    request = urllib.request.Request(
        f"{c.GRAPH_URL}/{page_id}/messages",
        data=json.dumps({"recipient": {"id": psid}, "messaging_type": "RESPONSE",
                         "message": message}).encode("utf-8"),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=META_TIMEOUT_SECONDS) as response:
            return json.loads(response.read())["message_id"], None
    except urllib.error.HTTPError as exc:
        try:
            error = json.loads(exc.read()).get("error", {})
        except ValueError:
            error = {}
        code, subcode = error.get("code"), error.get("error_subcode")
        print(f"meta refused: page={page_id} status={exc.code} code={code} subcode={subcode}")
        if code == 10 and subcode == 2018278:
            return None, "More than 24 hours since the customer's last message: Facebook doesn't allow a reply now."
        if code == 551:
            return None, "This person isn't available right now."
        if code == 190:
            return None, "Facebook access has expired, please reconnect the Page."
        return None, error.get("error_user_msg") or error.get("message") or f"Facebook error {exc.code}"
    except (urllib.error.URLError, TimeoutError) as exc:
        print(f"meta unreachable: page={page_id} error={exc}")
        return None, "Could not reach Facebook, please try again"


def save_sent(mid, page_id, psid, row, ts):
    # UpdateItem, not PutItem: the echo webhook can arrive first and create this row; the dashboard's
    # fields win, and created_at stays the first one written.
    fields = {"conv_key": c.conv_key(page_id, psid), "page_id": page_id, "psid": psid, "direction": "out",
              "source": "dashboard", "status": "sent", **row, "ts": ts, "updated_at": ts}
    names, values, parts = {"#c": "created_at"}, {":c": ts}, ["#c = if_not_exists(#c, :c)"]
    for i, (field, value) in enumerate(fields.items()):
        names[f"#f{i}"], values[f":f{i}"] = field, value
        parts.append(f"#f{i} = :f{i}")
    c.messages.update_item(Key={"mid": mid}, UpdateExpression="SET " + ", ".join(parts),
                           ExpressionAttributeNames=names, ExpressionAttributeValues=values)


# ---- setCategory / setEscalated / setTags -----------------------------------------------------------
# Each changes the chat row only; fb_live_push then sends conversation_updated to every open dashboard.

def set_category(reply, page_id, body):
    psid = str(body.get("psid") or "")
    if not PSID_PATTERN.match(psid):
        return reply.error("psid is missing or invalid")
    category = body.get("category")
    if category is not None:
        if category not in c.page_categories(page_id):
            return reply.error(f"Unknown category: {category}")
        update, values = "SET #cat = :cat, category_set_at = :now, updated_at = :now", {":cat": category}
    else:
        update, values = "REMOVE #cat, category_set_at SET updated_at = :now", {}
    values[":now"] = c.now_ms()
    if not update_chat(page_id, psid, update, values, {"#cat": "category"}):
        return reply.error("Chat not found")
    return reply.send({"type": "category_set", "psid": psid, "category": category})


def set_escalated(reply, page_id, body):
    psid = str(body.get("psid") or "")
    if not PSID_PATTERN.match(psid):
        return reply.error("psid is missing or invalid")
    escalated = body.get("escalated")
    if not isinstance(escalated, bool):
        return reply.error("escalated must be true or false")
    if escalated:
        update = "SET escalated = :yes, escalated_at = :now, updated_at = :now"
        values = {":yes": True, ":now": c.now_ms()}
    else:
        update, values = "REMOVE escalated, escalated_at SET updated_at = :now", {":now": c.now_ms()}
    if not update_chat(page_id, psid, update, values):
        return reply.error("Chat not found")
    return reply.send({"type": "escalation_set", "psid": psid, "escalated": escalated})


def set_tags(reply, page_id, body):
    psid = str(body.get("psid") or "")
    if not PSID_PATTERN.match(psid):
        return reply.error("psid is missing or invalid")
    raw = body.get("tags")
    if not isinstance(raw, list) or not all(isinstance(t, str) for t in raw):
        return reply.error("tags must be a list of text")
    tags, seen = [], set()
    for tag in raw:
        tag = tag.strip()
        if not tag or tag.lower() in seen:
            continue
        if len(tag) > c.MAX_TAG_CHARS:
            return reply.error(f"A tag can be at most {c.MAX_TAG_CHARS} characters")
        seen.add(tag.lower())
        tags.append(tag)
    if len(tags) > c.MAX_TAGS:
        return reply.error(f"At most {c.MAX_TAGS} tags")
    if tags:
        update, values = "SET tags = :t, updated_at = :now", {":t": tags, ":now": c.now_ms()}
    else:
        update, values = "REMOVE tags SET updated_at = :now", {":now": c.now_ms()}
    if not update_chat(page_id, psid, update, values):
        return reply.error("Chat not found")
    return reply.send({"type": "tags_set", "psid": psid, "tags": tags})


def update_chat(page_id, psid, update, values, names=None):
    """False when the chat doesn't exist (never creates one)."""
    params = {"Key": {"page_id": page_id, "psid": psid}, "UpdateExpression": update,
              "ConditionExpression": "attribute_exists(psid)", "ExpressionAttributeValues": values}
    if names:
        params["ExpressionAttributeNames"] = names
    try:
        c.conversations.update_item(**params)
        return True
    except ClientError as exc:
        if c.is_condition_failure(exc):
            return False
        raise


ROUTES = {
    "setCategory": set_category,
    "setEscalated": set_escalated,
    "setTags": set_tags,
    "getConversations": get_conversations,
    "getMessages": get_messages,
    "markRead": mark_read,
    "getUploadUrl": get_upload_url,
    "sendMessage": send_message,
}
