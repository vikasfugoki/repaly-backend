"""
fb_live_push: DynamoDB streams of fb_messages and fb_conversations -> every open dashboard of that Page,
through the facebook_live_ws WebSocket API. Writes nothing except removing dead connections.
Pushes:
  {"type": "message_upsert", "psid": "...", "data": message}   new message, edit, reaction, media ready
  {"type": "conversation_updated", "data": chat}               last message, unread, name, ticks (watermarks)
"data" has the same shape getMessages / getConversations send. A pushed message's "status" is "sent" for
our messages; the dashboard turns it into delivered / read with the chat's watermarks.
"""
import json
import os

import boto3
from boto3.dynamodb.conditions import Key
from boto3.dynamodb.types import TypeDeserializer

import common as c

WS_ENDPOINT = os.environ.get("WS_ENDPOINT", "")  # https://<api id>.execute-api.us-west-1.amazonaws.com/production
_api = boto3.client("apigatewaymanagementapi", endpoint_url=WS_ENDPOINT) if WS_ENDPOINT else None
_deserializer = TypeDeserializer()


def lambda_handler(event, context):
    now = c.now_ms()
    records = event.get("Records", [])
    latest, skipped = {}, 0  # (page, kind, id) -> payload: only the newest state of a row in this batch
    for record in records:
        try:
            payload, page_id = to_push(record, now)
        except Exception as exc:  # one odd row must not stop the rest
            print(f"record skipped: error={exc!r}")
            payload, page_id = None, None
        if payload is None:
            skipped += 1
            continue
        row_id = payload["data"].get("mid") if payload["type"] == "message_upsert" else payload["data"].get("psid")
        key = (page_id, payload["type"], row_id)
        latest.pop(key, None)  # re-insert so the batch keeps the order rows last changed in
        latest[key] = payload
    per_page = {}
    for (page_id, _, _), payload in latest.items():
        per_page.setdefault(page_id, []).append(payload)

    sent = gone = failed = 0
    for page_id, payloads in per_page.items():
        for connection_id in connections_of(page_id):
            for payload in payloads:
                try:
                    _api.post_to_connection(ConnectionId=connection_id,
                                            Data=json.dumps(payload, default=c.decimal_default).encode("utf-8"))
                    sent += 1
                except _api.exceptions.GoneException:  # dashboard closed without $disconnect
                    c.connections.delete_item(Key={"connection_id": connection_id})
                    gone += 1
                    break
                except Exception as exc:
                    failed += 1
                    print(f"push failed: connection={connection_id} error={exc!r}")
    print(f"push done: records={len(records)} skipped={skipped} pages={len(per_page)} "
          f"sent={sent} gone={gone} failed={failed}")


def to_push(record, now):
    """(payload, page_id) for one stream record, or (None, None) when the dashboard has nothing new to show."""
    if record.get("eventName") == "REMOVE":
        return None, None
    table = record["eventSourceARN"].split("/")[1]
    images = record.get("dynamodb", {})
    new = unmarshal(images.get("NewImage"))
    old = unmarshal(images.get("OldImage"))
    page_id = new.get("page_id")
    if not page_id:
        return None, None

    if table == c.MESSAGES_TABLE:
        data = c.to_message(new)
        if old and c.to_message(old) == data:
            return None, None
        return {"type": "message_upsert", "psid": new.get("psid"), "data": c.add_media_urls(data, new)}, page_id

    if table == c.CONVERSATIONS_TABLE:
        if new.get("last_message_at") is None:  # not in the chat list yet (e.g. only a referral so far)
            return None, None
        data = c.to_conversation(new, now)
        if old and c.to_conversation(old, now) == data and old.get("profile_pic_key") == new.get("profile_pic_key"):
            return None, None
        return {"type": "conversation_updated", "data": c.add_profile_url(data, new)}, page_id

    return None, None


def connections_of(page_id):
    ids, start = [], None
    while True:
        query = {"IndexName": "by_account", "KeyConditionExpression": Key("account_id").eq(page_id)}
        if start:
            query["ExclusiveStartKey"] = start
        result = c.connections.query(**query)
        ids += [row["connection_id"] for row in result.get("Items", [])]
        start = result.get("LastEvaluatedKey")
        if not start:
            return ids


def unmarshal(image):
    return {key: _deserializer.deserialize(value) for key, value in (image or {}).items()}
