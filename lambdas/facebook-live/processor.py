"""
fb_dm_processor: SQS fb_dm_queue.fifo -> fb_messages / fb_conversations.

temp_handle_fb_webhook puts every Messenger event of a Page (entry[].messaging[]) on the queue as
{"page_id": "...", "event": {...}}, one message group per chat, so a chat's events run in order.
Every write is safe to run twice: a retried event never adds a message twice or counts it unread twice.

Events handled (Meta app webhook fields of the Page object):
  messages            customer message, or an echo of the Page's own (dashboard, automation, Page inbox)
  messaging_postbacks button / Get Started clicks
  message_edits       the customer edited a message
  message_reactions   a reaction was put on or taken off a message
  message_reads       read watermark: our messages up to then were seen
  message_deliveries  delivery watermark: our messages up to then were delivered
  messaging_referrals the customer came from an ad or an m.me link
Media (image / video / audio / file / sticker) is copied to S3 right away: Meta's links expire.
"""
import hashlib
import json
import mimetypes
import posixpath
import time
import traceback
import urllib.error
import urllib.request
from urllib.parse import unquote, urlparse

import common as c

MAX_MEDIA_BYTES = 30 * 1024 * 1024        # Messenger's own limit is 25 MB
DOWNLOAD_TIMEOUT_SECONDS = 20
PROFILE_REFRESH_MS = 3 * 24 * 60 * 60 * 1000    # names and pictures change; refresh them every 3 days
PROFILE_RETRY_MS = 60 * 60 * 1000               # profile refused (no consent yet): try again after an hour
PROFILE_MIN_GAP_MS = 5 * 60 * 1000              # ...or after 5 min once the customer writes, never on every message
PAGE_CACHE_SECONDS = 300
EXTENSIONS = {
    "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp",
    "video/mp4": ".mp4", "video/quicktime": ".mov", "audio/mpeg": ".mp3", "audio/mp4": ".m4a",
    "audio/aac": ".aac", "audio/wav": ".wav", "audio/ogg": ".ogg", "application/pdf": ".pdf",
}
_page_cache = {}  # page_id -> (expires_at, page row or None)


def lambda_handler(event, context):
    failures, failed_groups = [], set()
    for record in event.get("Records", []):
        group = record.get("attributes", {}).get("MessageGroupId")
        if group in failed_groups:  # keep the chat's order: its later events wait for the failed one
            failures.append({"itemIdentifier": record["messageId"]})
            continue
        try:
            job = json.loads(record["body"])
            process(str(job["page_id"]), job["event"])
        except Exception:
            print(f"event failed: group={group} {traceback.format_exc()}")
            failed_groups.add(group)
            failures.append({"itemIdentifier": record["messageId"]})
    return {"batchItemFailures": failures}


def process(page_id, event):
    action = normalize(page_id, event)
    if action is None:
        print(f"skip: page={page_id} unsupported event keys={sorted(event)}")
        return
    page = cached_page(page_id)
    if not page:
        print(f"skip: page={page_id} is not connected to Repaly")
        return

    kind = action["kind"]
    print(f"event: page={page_id} psid={action['psid']} kind={kind}")
    if kind in ("message", "postback"):
        save_message(action)
        ensure_profile(page, action["psid"], customer_wrote=not action["from_page"])
    elif kind == "edit":
        save_edit(action)
    elif kind == "delete":
        save_delete(action)
    elif kind == "reaction":
        save_reaction(action)
    elif kind == "read":
        save_watermark(action, "read_watermark")
    elif kind == "delivery":
        save_watermark(action, "delivered_watermark")
    elif kind == "referral":
        save_referral(action)


# ---- Meta's event -> what to save (no I/O, unit tested) ------------------------------------

def normalize(page_id, event):
    sender = str((event.get("sender") or {}).get("id") or "")
    recipient = str((event.get("recipient") or {}).get("id") or "")
    from_page = sender == page_id
    psid = recipient if from_page else sender
    if not psid or psid == page_id:
        return None
    base = {"page_id": page_id, "psid": psid, "from_page": from_page,
            "ts": c.to_int(event.get("timestamp")) or c.now_ms()}

    if "message" in event:
        msg = event.get("message") or {}
        mid = msg.get("mid")
        if not mid:
            return None
        if msg.get("is_deleted"):
            return {**base, "kind": "delete", "mid": mid}
        echo = bool(msg.get("is_echo"))
        parsed = [parse_attachment(a) for a in msg.get("attachments") or []]
        attachments = [stored for stored, _ in parsed]
        text = msg.get("text") or None
        if echo:
            source = "automation" if str(msg.get("app_id") or "") == c.APP_ID else "page_inbox"
        else:
            source = "customer"
        row = {
            "mid": mid,
            "direction": "out" if echo else "in",
            "source": source,
            "type": attachments[0]["type"] if attachments else ("text" if text else "unknown"),
            "text": text,
            "attachments": attachments or None,
            "preview": c.preview_of(text, attachments),
            "reply_to": (msg.get("reply_to") or {}).get("mid"),
            "quick_reply_payload": (msg.get("quick_reply") or {}).get("payload"),
            "referral": msg.get("referral"),
            "app_id": str(msg["app_id"]) if echo and msg.get("app_id") else None,
            "status": "sent" if echo else None,
        }
        return {**base, "kind": "message", "row": drop_none(row), "media_urls": [url for _, url in parsed]}

    if "postback" in event:
        pb = event.get("postback") or {}
        title = pb.get("title") or None
        row = {
            "mid": pb.get("mid") or f"postback_{psid}_{base['ts']}",
            "direction": "in",
            "source": "customer",
            "type": "postback",
            "text": title,
            "preview": c.preview_of(title, [], "postback"),
            "postback_payload": pb.get("payload"),
            "referral": pb.get("referral"),
        }
        return {**base, "kind": "postback", "row": drop_none(row), "media_urls": []}

    if "message_edit" in event:
        edit = event.get("message_edit") or {}
        if not edit.get("mid"):
            return None
        return {**base, "kind": "edit", "mid": edit["mid"], "text": edit.get("text") or "",
                "num_edit": c.to_int(edit.get("num_edit")) or 1}

    if "reaction" in event:
        reaction = event.get("reaction") or {}
        if not reaction.get("mid"):
            return None
        return {**base, "kind": "reaction", "mid": reaction["mid"],
                "remove": reaction.get("action") == "unreact",
                "emoji": reaction.get("emoji") or reaction.get("reaction")}

    for kind in ("read", "delivery"):
        if kind in event:
            watermark = c.to_int((event.get(kind) or {}).get("watermark"))
            return {**base, "kind": kind, "watermark": watermark} if watermark else None

    if "referral" in event:
        return {**base, "kind": "referral", "referral": event.get("referral") or {}}

    return None  # optin, account_linking, policy_enforcement, ...: nothing for the dashboard


def parse_attachment(att):
    """(what we store, Meta's download link or None). The link expires, so it is never stored."""
    att_type = att.get("type") or "unknown"
    payload = att.get("payload") or {}
    url = payload.get("url")
    if payload.get("sticker_id"):
        return {"type": "sticker", "sticker_id": payload["sticker_id"], "pending": True if url else None}, url
    if att_type in c.MEDIA_TYPES:
        stored = {"type": att_type, "pending": True if url else None}
        if att_type == "file" and url:
            stored["name"] = unquote(posixpath.basename(urlparse(url).path))[:200] or None
        return drop_none(stored), url
    if att_type == "fallback":  # a shared link
        return drop_none({"type": "fallback", "title": att.get("title") or payload.get("title"),
                          "link": url or att.get("url")}), None
    if att_type == "template":  # a card the Page sent (generic / button / product template)
        elements = payload.get("elements") or [{}]
        return drop_none({"type": "template", "title": elements[0].get("title") or payload.get("text"),
                          "link": (elements[0].get("default_action") or {}).get("url")}), None
    return drop_none({"type": att_type, "title": att.get("title"), "link": url}), None


def drop_none(fields):
    return {key: value for key, value in fields.items() if value is not None}


# ---- writes ---------------------------------------------------------------------------------

def save_message(action):
    page_id, psid, ts = action["page_id"], action["psid"], action["ts"]
    now = c.now_ms()
    item = c.to_dynamo({**action["row"], "page_id": page_id, "psid": psid, "conv_key": c.conv_key(page_id, psid),
                        "ts": ts, "created_at": now, "updated_at": now})
    mid = item["mid"]

    if item["direction"] == "in":
        created = insert_inbound(item)
        shown = item
    else:
        old = upsert_outbound(item)  # an echo of a message the dashboard already saved keeps the dashboard's row
        created = not old
        shown = old or item
    inbound = item["direction"] == "in"
    touched = c.touch_conversation(page_id, psid, ts=c.to_int(shown.get("ts")) or ts, preview=shown.get("preview"),
                                   direction=shown["direction"], source=shown.get("source"), mid=mid,
                                   inbound=inbound)
    if inbound and not touched:  # a newer message is shown already; the reply window may still move
        touch_last_inbound(page_id, psid, ts)

    attachments = item.get("attachments") or []
    if any(att.get("pending") for att in attachments):
        if not created:  # retried event: copy only what is still missing
            attachments = (c.messages.get_item(Key={"mid": mid}).get("Item") or {}).get("attachments") or []
        if any(att.get("pending") for att in attachments):
            fetch_media(page_id, psid, mid, attachments, action["media_urls"])


def insert_inbound(item):
    """Saves a customer message and counts it unread in one transaction. False = it was already saved."""
    client = c.dynamodb.meta.client
    try:
        client.transact_write_items(TransactItems=[
            {"Put": {"TableName": c.MESSAGES_TABLE, "Item": item,
                     "ConditionExpression": "attribute_not_exists(mid)"}},
            {"Update": {"TableName": c.CONVERSATIONS_TABLE,
                        "Key": {"page_id": item["page_id"], "psid": item["psid"]},
                        "UpdateExpression": "SET updated_at = :now, created_at = if_not_exists(created_at, :now) "
                                            "ADD unread_count :one",
                        "ExpressionAttributeValues": {":now": item["updated_at"], ":one": 1}}},
        ])
        return True
    except client.exceptions.TransactionCanceledException as exc:
        reasons = exc.response.get("CancellationReasons") or []
        if reasons and reasons[0].get("Code") == "ConditionalCheckFailed":
            return False
        raise


def upsert_outbound(item):
    """Saves a Page message from its echo without overwriting a row the dashboard already wrote.
    Returns the row as it was before (None = the echo created it)."""
    names, values, parts = {}, {":now": item["updated_at"]}, ["updated_at = :now"]
    for i, (field, value) in enumerate(item.items()):
        if field in ("mid", "updated_at"):
            continue
        names[f"#f{i}"], values[f":f{i}"] = field, value
        parts.append(f"#f{i} = if_not_exists(#f{i}, :f{i})")
    result = c.messages.update_item(Key={"mid": item["mid"]}, UpdateExpression="SET " + ", ".join(parts),
                                    ExpressionAttributeNames=names, ExpressionAttributeValues=values,
                                    ReturnValues="ALL_OLD")
    return result.get("Attributes") or None


def touch_last_inbound(page_id, psid, ts):
    """The customer's last message starts the 24 h reply window."""
    try:
        c.conversations.update_item(
            Key={"page_id": page_id, "psid": psid},
            UpdateExpression="SET last_inbound_at = :ts",
            ConditionExpression="attribute_not_exists(last_inbound_at) OR last_inbound_at < :ts",
            ExpressionAttributeValues={":ts": ts},
        )
    except Exception as exc:
        if not c.is_condition_failure(exc):
            raise


def fetch_media(page_id, psid, mid, attachments, urls):
    digest = hashlib.sha1(mid.encode()).hexdigest()[:20]
    updated = []
    for i, att in enumerate(attachments):
        att = dict(att)
        if att.pop("pending", None):
            url = urls[i] if i < len(urls) else None
            if not url:
                att["media_error"] = "no_link"
            else:
                try:
                    key, mime, size = download_to_s3(url, f"{page_id}/{psid}/media/{digest}_{i}")
                    att.update(media_key=key, mime=mime, size=size)
                except Exception as exc:
                    print(f"media failed: mid={mid} index={i} error={exc}")
                    att["media_error"] = str(exc)[:200] or "download_failed"
        updated.append(att)
    try:
        c.messages.update_item(Key={"mid": mid}, UpdateExpression="SET attachments = :a, updated_at = :now",
                               ConditionExpression="attribute_exists(mid)",
                               ExpressionAttributeValues={":a": updated, ":now": c.now_ms()})
    except Exception as exc:
        if not c.is_condition_failure(exc):
            raise


def download_to_s3(url, key_base):
    request = urllib.request.Request(url, headers={"User-Agent": "Repaly/1.0"})
    with urllib.request.urlopen(request, timeout=DOWNLOAD_TIMEOUT_SECONDS) as response:
        length = response.headers.get("Content-Length")
        if length and int(length) > MAX_MEDIA_BYTES:
            raise ValueError("too_large")
        mime = response.headers.get_content_type() or "application/octet-stream"
        body = response.read(MAX_MEDIA_BYTES + 1)
    if len(body) > MAX_MEDIA_BYTES:
        raise ValueError("too_large")
    key = key_base + (EXTENSIONS.get(mime) or mimetypes.guess_extension(mime) or "")
    c.s3.put_object(Bucket=c.MEDIA_BUCKET, Key=key, Body=body, ContentType=mime)
    return key, mime, len(body)


def save_edit(action):
    text = action["text"]
    try:
        c.messages.update_item(
            Key={"mid": action["mid"]},
            UpdateExpression="SET #t = :t, preview = :p, edited = :yes, edit_count = :n, updated_at = :now",
            ConditionExpression="attribute_exists(mid) AND (attribute_not_exists(edit_count) OR edit_count < :n)",
            ExpressionAttributeNames={"#t": "text"},
            ExpressionAttributeValues={":t": text, ":p": text[:c.PREVIEW_CHARS], ":yes": True,
                                       ":n": action["num_edit"], ":now": c.now_ms()},
        )
    except Exception as exc:
        if c.is_condition_failure(exc):
            return
        raise
    set_last_preview_if_last(action, text[:c.PREVIEW_CHARS])


def save_delete(action):
    try:
        c.messages.update_item(Key={"mid": action["mid"]},
                               UpdateExpression="SET deleted = :yes, updated_at = :now",
                               ConditionExpression="attribute_exists(mid)",
                               ExpressionAttributeValues={":yes": True, ":now": c.now_ms()})
    except Exception as exc:
        if c.is_condition_failure(exc):
            return
        raise
    set_last_preview_if_last(action, "[Message removed]")


def set_last_preview_if_last(action, preview):
    """When the changed message is the one the chat list shows, show its new text there too."""
    try:
        c.conversations.update_item(
            Key={"page_id": action["page_id"], "psid": action["psid"]},
            UpdateExpression="SET last_message_preview = :p, updated_at = :now",
            ConditionExpression="last_message_mid = :mid",
            ExpressionAttributeValues={":p": preview, ":mid": action["mid"], ":now": c.now_ms()},
        )
    except Exception as exc:
        if not c.is_condition_failure(exc):
            raise


def save_reaction(action):
    field = "page_reaction" if action["from_page"] else "customer_reaction"
    if action["remove"] or not action["emoji"]:
        update, values = f"REMOVE {field} SET updated_at = :now", {":now": c.now_ms()}
    else:
        update, values = f"SET {field} = :e, updated_at = :now", {":e": action["emoji"], ":now": c.now_ms()}
    try:
        c.messages.update_item(Key={"mid": action["mid"]}, UpdateExpression=update,
                               ConditionExpression="attribute_exists(mid)", ExpressionAttributeValues=values)
    except Exception as exc:
        if not c.is_condition_failure(exc):
            raise


def save_watermark(action, field):
    """Our messages up to the watermark were delivered / read. Only moves forward; never creates a chat."""
    try:
        c.conversations.update_item(
            Key={"page_id": action["page_id"], "psid": action["psid"]},
            UpdateExpression=f"SET {field} = :w, updated_at = :now",
            ConditionExpression=f"attribute_exists(psid) AND (attribute_not_exists({field}) OR {field} < :w)",
            ExpressionAttributeValues={":w": action["watermark"], ":now": c.now_ms()},
        )
    except Exception as exc:
        if not c.is_condition_failure(exc):
            raise


def save_referral(action):
    now = c.now_ms()
    c.conversations.update_item(
        Key={"page_id": action["page_id"], "psid": action["psid"]},
        UpdateExpression="SET last_referral = :r, last_referral_at = :ts, updated_at = :now, "
                         "created_at = if_not_exists(created_at, :now)",
        ExpressionAttributeValues={":r": c.to_dynamo(action["referral"]), ":ts": action["ts"], ":now": now},
    )
    touch_last_inbound(action["page_id"], action["psid"], action["ts"])


# ---- customer name and picture --------------------------------------------------------------

def ensure_profile(page, psid, customer_wrote):
    """Name and picture of the customer. Refreshed every 3 days; while unknown, retried hourly, or after
    5 min when the customer writes (writing gives Meta's consent to share the profile)."""
    page_id = page["id"]
    now = c.now_ms()
    chat = c.conversations.get_item(Key={"page_id": page_id, "psid": psid},
                                    ProjectionExpression="#n, profile_fetched_at, profile_pic_key",
                                    ExpressionAttributeNames={"#n": "name"}).get("Item") or {}
    fetched_at = c.to_int(chat.get("profile_fetched_at")) or 0
    complete = chat.get("name") and chat.get("profile_pic_key")
    if complete and now - fetched_at < PROFILE_REFRESH_MS:
        return
    if not complete and now - fetched_at < (PROFILE_MIN_GAP_MS if customer_wrote else PROFILE_RETRY_MS):
        return

    fields = {"profile_fetched_at": now}
    token = page["access_token"]
    try:
        profile = graph_get(f"/{psid}", {"fields": "first_name,last_name,profile_pic"}, token)
        name = " ".join(part for part in (profile.get("first_name"), profile.get("last_name")) if part)
        if name:
            fields["name"] = name
        if profile.get("profile_pic"):
            key, _, _ = download_to_s3(profile["profile_pic"], f"profiles/{page_id}/{psid}")
            fields["profile_pic_key"] = key
    except Exception as exc:  # e.g. the customer hasn't messaged yet, so Meta withholds the profile
        print(f"profile failed: page={page_id} psid={psid} error={exc}")
    if "name" not in fields and not chat.get("name"):
        name = name_from_conversation(page_id, psid, token)  # no picture this way, but a name beats "Facebook user"
        if name:
            fields["name"] = name

    names = {f"#p{i}": field for i, field in enumerate(fields)}
    values = {f":p{i}": value for i, value in enumerate(fields.values())}
    c.conversations.update_item(
        Key={"page_id": page_id, "psid": psid},
        UpdateExpression="SET " + ", ".join(f"#p{i} = :p{i}" for i in range(len(fields))),
        ExpressionAttributeNames=names, ExpressionAttributeValues=values,
    )


def name_from_conversation(page_id, psid, token):
    """The customer's name from the Page's conversation with them: Meta shares it even before they have
    written (e.g. after a comment private reply), when the profile itself is still refused."""
    try:
        result = graph_get(f"/{page_id}/conversations",
                           {"platform": "messenger", "user_id": psid, "fields": "participants"}, token)
        for conversation in result.get("data", []):
            for person in (conversation.get("participants") or {}).get("data", []):
                if str(person.get("id")) == psid and person.get("name"):
                    return person["name"]
    except Exception as exc:
        print(f"conversation name failed: page={page_id} psid={psid} error={exc}")
    return None


def graph_get(path, params, token):
    query = "&".join(f"{key}={value}" for key, value in params.items())
    request = urllib.request.Request(f"{c.GRAPH_URL}{path}?{query}", headers={"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as exc:
        try:
            error = json.loads(exc.read()).get("error", {})
        except ValueError:
            error = {}
        raise RuntimeError(f"graph {exc.code} code={error.get('code')} {error.get('message', '')[:120]}") from None


def cached_page(page_id):
    hit = _page_cache.get(page_id)
    if hit and hit[0] > time.time():
        return hit[1]
    page = c.get_page(page_id)
    if page and not page.get("access_token"):
        page = None
    _page_cache[page_id] = (time.time() + PAGE_CACHE_SECONDS, page)
    return page
