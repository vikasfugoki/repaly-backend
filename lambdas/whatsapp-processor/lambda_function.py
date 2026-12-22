# whatsapp_processor (Lambda 2): SQS FIFO (whatsapp_queue.fifo) -> DynamoDB (inbox, contacts, channels)
# + chat lines in CloudWatch (chat_log.py) + AI reply to customer messages (ai_reply.py). One SQS record = one event.
# Handler setting: lambda_function.lambda_handler. SQS trigger must have "Report batch item failures" ON.

import json
import logging
from decimal import Decimal
from typing import Any

import ai_reply
import db
import settings
from handlers import HANDLERS
from helpers import digits, log
from parsing import conv_key
from trigger import stop_processing


# reads one SQS record and runs the matching handler; raises on any failure so the caller can retry it
def process_record(record: dict, *, newer_in_batch: bool = False) -> None:
    env = json.loads(record["body"], parse_float=Decimal)  # DynamoDB rejects float, Decimal is accepted
    event_type = env.get("event_type")
    handler = HANDLERS.get(event_type)
    if handler is None:
        log(logging.WARNING, "unknown_event_type_skipped", event_type=event_type, event_id=env.get("event_id"))
        return
    if env.get("phone_number_id"):
        db.ensure_channel(env["phone_number_id"], env.get("waba_id"), env.get("display_phone_number"))
    if newer_in_batch:
        env["newer_message_in_batch"] = True  # on_message_received then skips the AI reply for this one
    handler(env)
    log(logging.DEBUG, "event_done", event_type=event_type, event_id=env.get("event_id"))


# SQS message ids of customer messages that have a newer one from the same chat later in this batch
# (customer sent "hi", "price?", "2 log" together -> only the last one gets an AI reply)
def superseded_messages(records: list[dict]) -> set[str]:
    per_chat: dict[str, list[str]] = {}
    for record in records:
        try:
            env = json.loads(record["body"])
        except Exception:
            continue  # a bad body fails in process_record, with the normal retry
        if not isinstance(env, dict):
            continue
        msg = env.get("payload")
        if env.get("event_type") == "message.received" and isinstance(msg, dict) and msg.get("type") != "reaction":
            chat = conv_key(env.get("phone_number_id"), digits(msg.get("from")))
            per_chat.setdefault(chat, []).append(record["messageId"])
    return {message_id for ids in per_chat.values() for message_id in ids[:-1]}


# Lambda entry point: processes records in order; on the first failure the rest of the batch is sent back
def lambda_handler(event: dict, context: Any) -> dict:
    if event.get("source") == "repaly.ai_agent_test":  # repaly-backend: the test chat of the dashboard, no queue
        return ai_reply.try_out(event)
    records = event.get("Records", [])
    failures: list[dict] = []
    superseded = superseded_messages(records)

    for i, record in enumerate(records):
        # not enough time left -> hand the rest back untouched (they come back after the visibility timeout);
        # the first record always runs, so a Lambda timeout below TIME_GUARD_MS can't stall the whole queue
        if i > 0 and context is not None and context.get_remaining_time_in_millis() < settings.TIME_GUARD_MS:
            log(logging.WARNING, "time_guard_hit", returned=len(records) - i)
            failures += [{"itemIdentifier": r["messageId"]} for r in records[i:]]
            break

        try:
            process_record(record, newer_in_batch=record["messageId"] in superseded)
        except Exception as exc:
            attempts = int(record.get("attributes", {}).get("ApproximateReceiveCount", "1"))
            body_head = record.get("body", "")[:300]
            logging.getLogger().exception(json.dumps({"msg": "record_failed", "message_id": record["messageId"],
                                                      "attempt": attempts, "error": str(exc)}))
            # FIFO rule: after a failure, this record and everything after it must be returned unprocessed
            failures += [{"itemIdentifier": r["messageId"]} for r in records[i:]]
            if attempts >= settings.MAX_ATTEMPTS:
                stop_processing(context.function_name if context else "unknown", record.get("eventSourceARN", ""),
                                {"message_id": record["messageId"], "attempts": attempts,
                                 "error": str(exc), "body_head": body_head})
            break


    log(logging.INFO, "batch_done", received=len(records), failed_or_returned=len(failures))
    return {"batchItemFailures": failures}
