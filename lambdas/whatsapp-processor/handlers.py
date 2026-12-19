# One handler per event_type (the names Lambda 1 gave). Each reads the envelope and calls db.py / chat_log.py
# (and ai_reply.py for a new customer message).
# Chat messages go to CloudWatch as chat lines (chat_log.py) and, for the dashboard, also to wa_messages
# (db.save_for_dashboard: best-effort, a failed save is only logged and changes nothing else).

import logging

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

import ai_reply
import chat_log
import db
from helpers import as_dict, as_list, digits, log, now, to_int
from parsing import STATUS_RANK, content_of, conv_key, history_direction, message_item, message_ts, preview

_dynamodb = boto3.resource(
    'dynamodb',
    config=Config(connect_timeout=2, read_timeout=3, retries={'max_attempts': 2}),
)
broadcast_recipients_table = _dynamodb.Table('whatsapp_broadcast_recipients')
broadcast_batches_table = _dynamodb.Table('whatsapp_broadcast_batches')

DISCONNECTED_EVENTS = {"PARTNER_REMOVED", "ACCOUNT_OFFBOARDED", "PARTNER_APP_UNINSTALLED"}
RECONNECTED_EVENTS = {"ACCOUNT_RECONNECTED"}


# message.received: customer sent a message -> chat line, unread+1, update inbox row and 24 h window,
# then print the last 7 days of this chat and write the AI reply (not for reactions)
def on_message_received(env: dict) -> None:
    msg, pnid = env["payload"], env["phone_number_id"]
    customer = digits(msg.get("from"))
    item = message_item(env, msg, customer=customer, direction="in", source="api")
    chat_log.log_message(item)
    # unread+1 goes straight to wa_conversations (db.bump_unread); the wa_messages row is saved on its own below
    if not db.bump_unread(pnid, customer, wamid=item["wamid"], profile_name=env["context"].get("profile_name")):
        log(logging.INFO, "duplicate_skipped", wamid=item["wamid"])
    # dashboard copy (put only: skipped if this wamid is already saved, unread is not touched again)
    db.save_for_dashboard(lambda: db.insert_message(item, bump_unread=False, profile_name=None), wamid=item["wamid"])
    # these two are safe to repeat, so they also run for duplicates (in case the first try stopped half-way)
    db.touch_conversation(pnid, customer, ts=item["ts"], preview=item["preview"], direction="in",
                          source="api", wamid=item["wamid"])
    db.touch_last_inbound(pnid, customer, item["ts"])
    if item["type"] != "reaction":
        name = env["context"].get("profile_name")
        chat = chat_log.print_history(pnid, customer, current_wamid=item["wamid"], name=name)
        if env.get("newer_message_in_batch"):  # customer sent more right after this: reply once, to the last one
            log(logging.INFO, "ai_reply_skipped", reason="newer message in batch", wamid=item["wamid"])
        else:
            ai_reply.respond(pnid, customer, item, chat, name=name)


# echo.sent: business replied from the phone app -> chat line and update the inbox row (no unread, no window)
def on_echo_sent(env: dict) -> None:
    msg, pnid = env["payload"], env["phone_number_id"]
    customer = digits(msg.get("to"))
    item = message_item(env, msg, customer=customer, direction="out", source="app")
    chat_log.log_message(item)
    db.save_for_dashboard(lambda: db.save_outgoing_message(item), wamid=item["wamid"])  # dashboard copy
    db.touch_conversation(pnid, customer, ts=item["ts"], preview=item["preview"], direction="out",
                          source="app", wamid=item["wamid"])


def update_broadcast_failure(status):
    """Marks a broadcast number as failed. Must never raise an error."""
    try:
        tag = status.get('biz_opaque_callback_data') or ''
        if status.get('status') != 'failed' or not tag.startswith('broadcast:'):
            return

        parts = tag.split(':')
        if len(parts) != 3:
            print('Broadcast failure: bad tag')
            return
        batch_id, number = parts[1], parts[2]

        first_error = (status.get('errors') or [{}])[0]
        code = first_error.get('code')
        error_text = (first_error.get('title') or first_error.get('message') or 'Unknown error')[:500]

        if mark_row_failed(batch_id, number, 'sent', error_text):
            add_to_batch_counts(batch_id, 'ADD sent_count :minus_one, failed_count :one',
                                {':minus_one': -1, ':one': 1})
            print(f'Broadcast failure: batch {batch_id}, code {code}, was sent')
            return

        # The webhook arrived before the worker saved `sent`. The worker will now
        # skip this number, so count it here and check if the batch has finished.
        if mark_row_failed(batch_id, number, 'pending', error_text):
            batch = add_to_batch_counts(batch_id, 'ADD failed_count :one', {':one': 1})
            if batch['sent_count'] + batch['failed_count'] >= batch['total']:
                complete_broadcast_batch(batch_id)
            print(f'Broadcast failure: batch {batch_id}, code {code}, was pending')
            return

        print(f'Broadcast failure: batch {batch_id}, code {code}, nothing to update')
    except Exception as error:
        print(f"Broadcast failure update error: {type(error).__name__} {(getattr(error, 'response', None) or {}).get('Error', {}).get('Code')}")


def mark_row_failed(batch_id, number, from_status, error_text):
    try:
        broadcast_recipients_table.update_item(
            Key={'batch_id': batch_id, 'number': number},
            UpdateExpression='SET #status = :failed, #error = :error',
            ConditionExpression='#status = :from_status',
            ExpressionAttributeNames={'#status': 'status', '#error': 'error'},
            ExpressionAttributeValues={
                ':failed': 'failed',
                ':error': error_text,
                ':from_status': from_status,
            },
        )
        return True
    except ClientError as error:
        if error.response['Error']['Code'] == 'ConditionalCheckFailedException':
            return False
        raise


def add_to_batch_counts(batch_id, update_expression, values):
    return broadcast_batches_table.update_item(
        Key={'batch_id': batch_id},
        UpdateExpression=update_expression,
        ConditionExpression='attribute_exists(batch_id)',
        ExpressionAttributeValues=values,
        ReturnValues='ALL_NEW',
    )['Attributes']


def complete_broadcast_batch(batch_id):
    try:
        broadcast_batches_table.update_item(
            Key={'batch_id': batch_id},
            UpdateExpression='SET #status = :completed',
            ConditionExpression='#status = :sending',
            ExpressionAttributeNames={'#status': 'status'},
            ExpressionAttributeValues={':completed': 'completed', ':sending': 'sending'},
        )
    except ClientError as error:
        if error.response['Error']['Code'] != 'ConditionalCheckFailedException':
            raise


# message.status: sent / delivered / read / failed for a message we sent via the API (dashboard, AI, broadcast)
# -> ticks on its wa_messages row, only moving forward. Row not saved yet -> a row with only the ticks is made, and
# whoever saves the message later (db.save_outgoing_message) fills in its content.
def on_message_status(env: dict) -> None:
    update_broadcast_failure(env.get("payload"))
    st, pnid = env["payload"], env["phone_number_id"]
    status = str(st.get("status", "")).lower()
    rank = STATUS_RANK.get(status)
    if rank is None:
        log(logging.WARNING, "unknown_status_skipped", status=status, wamid=st.get("id"))
        return
    tag = str(st.get("biz_opaque_callback_data") or "")
    db.save_for_dashboard(lambda: db.set_status(
        st["id"], pnid=pnid, customer=digits(st.get("recipient_id")), status=status, rank=rank,
        ts=to_int(st.get("timestamp")) or now(), errors=st.get("errors"),
        pricing_category=as_dict(st.get("pricing")).get("category"),
        source="broadcast" if tag.startswith("broadcast:") else "dashboard"), wamid=st.get("id"))


# message.edited / echo.edited: someone edited an earlier message -> "edit" chat line with the new content
def on_edited(env: dict) -> None:
    msg = env["payload"]
    edit = as_dict(msg.get("edit"))
    new_type, new_content = content_of(as_dict(edit.get("message")))
    stub = _stub(env, msg)
    chat_log.log_change("edit", stub["conv_key"], edit["original_message_id"], ts=stub["ts"],
                        msg_type=new_type if new_content else None,
                        text=chat_log.text_of(new_type, new_content) if new_content else None)
    db.save_for_dashboard(lambda: db.mark_edited(  # dashboard copy: new content on the original's row
        edit["original_message_id"], stub=stub, new_type=new_type if new_content else None,
        new_content=new_content, edit_wamid=msg["id"], ts=stub["ts"]), wamid=edit.get("original_message_id"))


# message.deleted / echo.deleted: someone deleted an earlier message -> "delete" chat line
def on_deleted(env: dict) -> None:
    msg = env["payload"]
    original = as_dict(msg.get("revoke"))["original_message_id"]
    stub = _stub(env, msg)
    chat_log.log_change("delete", stub["conv_key"], original, ts=stub["ts"])
    db.save_for_dashboard(lambda: db.mark_revoked(original, stub=stub, ts=stub["ts"]), wamid=original)  # dashboard copy


# contact.upserted / contact.removed: phone address book changed -> update contact + name on the inbox row
def on_contact(env: dict) -> None:
    item, pnid = env["payload"], env["phone_number_id"]
    contact = as_dict(item.get("contact"))
    phone = digits(contact.get("phone_number"))
    removed = env["event_type"] == "contact.removed"
    db.upsert_contact(pnid, phone, full_name=contact.get("full_name"), first_name=contact.get("first_name"),
                      removed=removed, ts=to_int(as_dict(item.get("metadata")).get("timestamp")))
    db.set_conversation_name(pnid, phone, None if removed else (contact.get("full_name") or contact.get("first_name")))


# history.chunk: part of the 6-month history -> chat lines, update inbox rows and sync %
def on_history_chunk(env: dict) -> None:
    pnid, business = env["phone_number_id"], env.get("display_phone_number") or ""
    chunk = env["payload"]
    items, latest_per_chat = [], {}
    for thread in as_list(chunk.get("threads")):
        customer = digits(as_dict(thread).get("id"))
        if not customer:
            continue
        for msg in as_list(thread.get("messages")):
            if not isinstance(msg, dict) or not msg.get("id"):
                continue
            status = as_dict(msg.get("history_context")).get("status")
            item = message_item(env, msg, customer=customer, direction=history_direction(msg, business),
                                source="history", status=status.upper() if status else None)
            items.append(item)
            if item["ts"] >= latest_per_chat.get(customer, {}).get("ts", -1):
                latest_per_chat[customer] = item

    for item in items:                                            # not kept in memory: the query finds them later
        chat_log.log_message(item, remember=False)
    db.save_for_dashboard(lambda: _save_history(items), part=env.get("part"), phone_number_id=pnid)  # dashboard copy
    for customer, last in latest_per_chat.items():                # history never touches unread or the 24 h window
        db.touch_conversation(pnid, customer, ts=last["ts"], preview=last["preview"], direction=last["direction"],
                              source="history", wamid=last["wamid"])

    meta = as_dict(chunk.get("metadata"))
    progress = to_int(meta.get("progress"))
    if progress is not None:
        db.set_history_progress(pnid, progress=progress, phase=to_int(meta.get("phase")))
    log(logging.INFO, "history_saved", total=len(items), chats=len(latest_per_chat),
        progress=progress, part=env.get("part"))


# history messages -> wa_messages rows; a message already saved is never overwritten
def _save_history(items: list[dict]) -> None:
    already = db.existing_wamids([i["wamid"] for i in items])
    db.insert_many([i for i in items if i["wamid"] not in already])


# history.media: real media id for an earlier "media_placeholder" history message -> filled into its wa_messages row
# (the printed chat keeps showing "[Media]" for it)
def on_history_media(env: dict) -> None:
    msg = env["payload"]
    msg_type, content = content_of(msg)
    db.save_for_dashboard(lambda: db.fill_history_media(msg["id"], msg_type=msg_type, content=content),
                          wamid=msg.get("id"))


# history.declined: business chose "don't share chats" -> mark it on the channel
def on_history_declined(env: dict) -> None:
    db.set_history_declined(env["phone_number_id"])


# account.updated: number disconnected / offboarded / reconnected -> store event + state on the channel
def on_account_updated(env: dict) -> None:
    value = env["payload"]
    event = value.get("event")
    info = as_dict(value.get("disconnection_info"))
    state = "DISCONNECTED" if event in DISCONNECTED_EVENTS else "ACTIVE" if event in RECONNECTED_EVENTS else None
    pnids = db.channels_by_waba(env["waba_id"])
    if not pnids:
        log(logging.WARNING, "account_event_no_channel", waba_id=env["waba_id"], account_event=event)
        return
    for pnid in pnids:
        db.set_channel_event(pnid, event=event, reason=info.get("reason"), initiated_by=info.get("initiated_by"),
                             at=to_int(env.get("entry_time")) or now(), state=state)
    log(logging.WARNING, "account_event", waba_id=env["waba_id"], account_event=event, reason=info.get("reason"))


# system.error: webhook-level error from Meta -> log only, nothing to store
def on_system_error(env: dict) -> None:
    log(logging.WARNING, "meta_webhook_error", error=env["payload"], phone_number_id=env.get("phone_number_id"))


# chat + time of an edit/delete (also the minimal row the old wa_messages code made when it never saw the original)
def _stub(env: dict, msg: dict) -> dict:
    pnid = env["phone_number_id"]
    customer = env["context"].get("customer_phone") or digits(msg.get("from") or msg.get("to"))
    outgoing = env["event_type"].startswith("echo.")
    return {"phone_number_id": pnid, "customer_phone": customer, "conv_key": conv_key(pnid, customer),
            "direction": "out" if outgoing else "in", "source": "app" if outgoing else "api",
            "ts": message_ts(msg, env), "preview": preview("unknown", None)}


# event_type -> handler; anything not listed here is logged and skipped
HANDLERS = {
    "message.received": on_message_received,
    "message.status": on_message_status,
    "message.edited": on_edited,
    "message.deleted": on_deleted,
    "echo.sent": on_echo_sent,
    "echo.edited": on_edited,
    "echo.deleted": on_deleted,
    "contact.upserted": on_contact,
    "contact.removed": on_contact,
    "contact.other": on_contact,
    "history.chunk": on_history_chunk,
    "history.media": on_history_media,
    "history.declined": on_history_declined,
    "account.updated": on_account_updated,
    "system.error": on_system_error,
}
