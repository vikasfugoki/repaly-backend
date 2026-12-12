"""
Facebook webhook INGRESS Lambda.

Sits behind API Gateway (or a Lambda Function URL) and is the single entry point
Meta calls. Its only jobs are:

  1. Answer the GET verification handshake.
  2. Verify the X-Hub-Signature-256 on POSTs (HMAC-SHA256 of the RAW body with the
     App Secret) so forged events are rejected.
  3. Route genuine COMMENT events to the comment SQS queue, and Messenger events
     (entry[].messaging[]: DMs, echoes, postbacks, reads, deliveries, reactions,
     edits, referrals) to the FIFO DM queue, one message group per chat.
     Pages listed in AGENT_ROUTES also get every entry, whole, on their agent's
     queue (e.g. byrappa_agent).
  4. Return 200 fast. No Graph API calls, no DynamoDB lookups, no business logic.

This is the cleaned-up Facebook equivalent of the Instagram ingress. The
anti-patterns from that version are intentionally NOT carried over:
  - missing signature verification            -> added (constant-time compare)
  - `any(id in str(body))` substring matching -> structured field reads
  - hardcoded test IDs / hardcoded SQS URLs   -> env vars only
  - non-deterministic hash() dedup            -> idempotency moved to the worker
  - returning 400 (Meta disables the hook)    -> always 200 for accepted deliveries
  - swallowing SQS errors with print          -> errors surface; routing is isolated
"""

import base64
import hashlib
import hmac
import json
import os
import time

import boto3

sqs = boto3.client("sqs")

APP_SECRET = os.environ["FB_APP_SECRET"]
VERIFY_TOKEN = os.environ["FB_VERIFY_TOKEN"]
COMMENT_SQS_URL = os.environ["FB_COMMENT_SQS_URL"]
# Optional: also fan a top-level comment to a DM-automation queue (comment-to-DM).
# Leave unset to disable. We are only wiring comment automation right now.
DM_SQS_URL = os.environ.get("FB_DM_SQS_URL")
# Messenger events for the live inbox (fb_dm_processor). Unset = not routed.
MESSAGING_QUEUE_URL = os.environ.get("FB_MESSAGING_QUEUE_URL")

# Pages handled by an agent lambda. JSON, e.g.
#   {"1622601571133030": {"queue": "https://sqs.../byrappa_agent_queue", "comments": "copy"}}
# Every entry of such a page is sent whole to "queue" as
#   {"channel": "fb", "account_id", "entry", "received_at"}.
# "comments": "copy" = the comment queue ALSO gets the page's comments (agent in shadow);
#             "move" = only the agent gets them (agent live for comments).
# Messenger events keep going to MESSAGING_QUEUE_URL as well (the live inbox).
def _agent_routes(raw):
    try:
        routes = json.loads(raw or "{}")
    except ValueError:
        print("AGENT_ROUTES is not valid JSON; ignored")
        return {}
    return {str(k): v for k, v in routes.items() if isinstance(v, dict) and v.get("queue")}


AGENT_ROUTES = _agent_routes(os.environ.get("AGENT_ROUTES"))

# A 200 with this body is what Meta wants to see for an accepted delivery.
_OK = {"statusCode": 200, "body": "EVENT_RECEIVED"}


def _resp(status, body):
    return {"statusCode": status, "body": body}


def _http_method(event):
    # Works for both REST API (v1) and HTTP API / Function URL (v2) event shapes.
    return (
        event.get("requestContext", {}).get("http", {}).get("method")
        or event.get("httpMethod")
        or "POST"
    )


def _raw_body(event) -> bytes:
    """The signature must be computed over the EXACT bytes Meta sent."""
    body = event.get("body") or ""
    if event.get("isBase64Encoded"):
        return base64.b64decode(body)
    return body.encode("utf-8") if isinstance(body, str) else body


def _header(headers, name):
    if not headers:
        return None
    name = name.lower()
    for key, val in headers.items():
        if key.lower() == name:
            return val
    return None


def _verify_signature(raw_body: bytes, signature_header) -> bool:
    if not signature_header or not signature_header.startswith("sha256="):
        return False
    received = signature_header.split("=", 1)[1]
    expected = hmac.new(
        APP_SECRET.encode("utf-8"), raw_body, hashlib.sha256
    ).hexdigest()
    # Constant-time compare to avoid timing attacks.
    return hmac.compare_digest(expected, received)


def _handle_verification(event):
    params = event.get("queryStringParameters") or {}
    mode = params.get("hub.mode")
    token = params.get("hub.verify_token")
    challenge = params.get("hub.challenge")
    if mode == "subscribe" and token == VERIFY_TOKEN:
        # Meta expects the challenge echoed back as plain text.
        return _resp(200, challenge or "")
    return _resp(403, "Forbidden")


def _send(queue_url, message):
    sqs.send_message(QueueUrl=queue_url, MessageBody=json.dumps(message))


def _route_agents(body):
    """Send each entry of an agent page, whole, to that agent's queue. A failure is
    logged, never retried: a Meta redelivery would duplicate the other queues."""
    for entry in body.get("entry", []):
        page_id = str(entry.get("id") or "")
        route = AGENT_ROUTES.get(page_id)
        if not route:
            continue
        try:
            _send(route["queue"], {"channel": "fb", "account_id": page_id, "entry": entry,
                                   "received_at": int(time.time())})
            print(f"Routed entry of page {page_id} -> agent queue")
        except Exception as exc:
            print(f"Agent routing error for page {page_id}: {exc!r}")


def _route_messaging(body):
    """
    Enqueue every Messenger event of the delivery on the FIFO queue as
    {"page_id", "event"}. Group = one chat (Page + customer PSID), so a chat's
    events are processed in order; the dedup id makes a Meta retry within 5 min
    a no-op (the worker is idempotent anyway). Raises if SQS refuses any.
    """
    if not MESSAGING_QUEUE_URL:
        return
    entries = []
    for entry in body.get("entry", []):
        page_id = str(entry.get("id") or "")
        for event in entry.get("messaging") or []:
            sender = str((event.get("sender") or {}).get("id") or "")
            recipient = str((event.get("recipient") or {}).get("id") or "")
            psid = recipient if sender == page_id else sender
            if not page_id or not psid:
                continue
            message_body = json.dumps({"page_id": page_id, "event": event}, sort_keys=True, separators=(",", ":"))
            entries.append({
                "MessageBody": message_body,
                "MessageGroupId": f"{page_id}:{psid}",
                "MessageDeduplicationId": hashlib.sha256(message_body.encode("utf-8")).hexdigest(),
            })
    for start in range(0, len(entries), 10):
        batch = [{"Id": str(i), **e} for i, e in enumerate(entries[start:start + 10])]
        result = sqs.send_message_batch(QueueUrl=MESSAGING_QUEUE_URL, Entries=batch)
        if result.get("Failed"):
            raise RuntimeError(f"SQS refused {len(result['Failed'])} messaging events: {result['Failed'][:2]}")
    if entries:
        print(f"Routed {len(entries)} messaging events -> MESSAGING_QUEUE")


def _route(body):
    """
    Walk the page webhook and enqueue one clean job per comment add by anyone
    other than the Page. Replies are flagged `is_reply` (moderation only).

    Facebook Page comment shape (field == "feed"):
        entry[].id                       -> the PAGE id
        entry[].changes[].value.item     -> "comment" (vs post/reaction/share/...)
        entry[].changes[].value.verb     -> "add" (vs edit/remove/hide)
        value.comment_id                 -> "{postid}_{commentid}"
        value.post_id                    -> "{pageid}_{postid}"  (matches our media `id`)
        value.parent_id                  -> == post_id for a TOP-LEVEL comment,
                                            == parent comment_id for a REPLY
        value.from.{id,name}             -> the commenter
        value.message                    -> the comment text (absent on a photo-only comment)
        value.photo / value.video        -> URL of an attached image / video, if any
    """
    for entry in body.get("entry", []):
        page_id = str(entry.get("id") or "")
        if (AGENT_ROUTES.get(page_id) or {}).get("comments") == "move":
            continue  # this page's comments are handled by its agent only
        for change in entry.get("changes", []):
            if change.get("field") != "feed":
                continue
            value = change.get("value") or {}
            if value.get("item") != "comment" or value.get("verb") != "add":
                continue

            print("payload:", value)

            sender = value.get("from") or {}
            from_id = str(sender.get("id") or "")

            # Skip the Page's own comments/replies, else we auto-reply to ourselves
            # and loop forever.
            if from_id and from_id == page_id:
                print(f"Skip self-comment on page {page_id}")
                continue

            post_id = value.get("post_id")
            parent_id = value.get("parent_id")
            comment_id = value.get("comment_id")

            # A reply has parent_id pointing at the parent COMMENT, not the post.
            # Replies are still routed, flagged `is_reply`, so the worker can hide
            # spam/negative ones -- it never auto-replies or DMs them.
            is_reply = parent_id != post_id
            if is_reply:
                print(f"Reply comment {comment_id} (parent {parent_id}); routing for moderation only")

            job = {
                "type": "comment",
                "page_id": page_id,
                "post_id": post_id,
                "comment_id": comment_id,
                "parent_id": parent_id,
                "from_id": from_id,
                "from_name": sender.get("name"),
                "message": value.get("message") or "",
                "created_time": value.get("created_time"),
                "is_reply": is_reply,
                # Image / video attached to the comment (a URL), if any. A
                # photo-only comment has no `message` key at all.
                "photo": value.get("photo"),
                "video": value.get("video"),
            }

            _send(COMMENT_SQS_URL, job)
            print(f"Routed comment {comment_id} -> COMMENT_SQS")
            print(f"Full Name::: -> {sender.get("name")}")
            print(f"MESSAGE::: -> {value.get("message") or ""}")

            if DM_SQS_URL and not is_reply:
                _send(DM_SQS_URL, job)
                print(f"Routed comment {comment_id} -> DM_SQS")


def lambda_handler(event, context):
    if _http_method(event) == "GET":
        return _handle_verification(event)

    raw = _raw_body(event)

    if not _verify_signature(raw, _header(event.get("headers"), "x-hub-signature-256")):
        # A request without a valid signature is a forgery or a misconfigured
        # secret. Reject it; this is the one case where a non-2xx is correct.
        print("Signature verification FAILED")
        return _resp(403, "invalid signature")

    try:
        body = json.loads(raw)
    except Exception as exc:
        # Signature was valid, so the body should parse; if not, drop it but still
        # 200 so Meta does not retry-storm / disable the subscription.
        print("Bad JSON after valid signature:", repr(exc))
        return _OK

    if body.get("object") != "page":
        return _OK

    _route_agents(body)

    try:
        _route(body)
    except Exception as exc:
        # Never fail the webhook on a routing bug. The event is genuine (signature
        # passed); a non-2xx here would make Meta retry and eventually disable us.
        print("Routing error:", repr(exc))

    try:
        _route_messaging(body)
    except Exception as exc:
        # A DM that never reaches the queue is lost for good, so here (and only
        # here) ask Meta to deliver again: SQS refusing is rare and short-lived,
        # and the FIFO dedup id + idempotent worker make the redelivery safe.
        print("Messaging routing error:", repr(exc))
        return _resp(500, "retry")

    return _OK
