# Turns Meta's raw items (inside the SQS envelope) into the exact shape we store. No AWS calls here.

import settings
from helpers import as_dict, clean, digits, now, to_int

# Delivery order for ticks; an update is applied only if its rank is higher than what is stored.
STATUS_RANK = {"sent": 1, "delivered": 2, "read": 3, "played": 4, "failed": 5}

MEDIA_LABELS = {
    "image": "[Image]", "video": "[Video]", "audio": "[Voice message]", "document": "[Document]",
    "sticker": "[Sticker]", "location": "[Location]", "contacts": "[Contact]", "order": "[Order]",
    "media_placeholder": "[Media]", "unsupported": "[Unsupported message]", "errors": "[Unsupported message]",
}


def conv_key(pnid: str, customer: str) -> str:  # partition key of the by_conv index
    return f"{pnid}#{customer}"


def message_ts(msg: dict, env: dict) -> int:  # Meta's timestamp, or when Lambda 1 received it as fallback
    return to_int(msg.get("timestamp")) or int(env.get("received_at", now() * 1000)) // 1000


def content_of(msg: dict) -> tuple[str, dict | None]:  # (type, the object named after the type)
    msg_type = str(msg.get("type") or "unknown")
    body = msg.get(msg_type)
    return msg_type, body if isinstance(body, dict) else None


def preview(msg_type: str, content: dict | None) -> str:  # short text for the inbox list
    c = as_dict(content)
    match msg_type:
        case "text":
            text = c.get("body") or ""
        case "image" | "video" | "document":
            text = c.get("caption") or c.get("filename") or MEDIA_LABELS[msg_type]
        case "interactive":  # customer tapped a button / list row / flow
            reply = as_dict(c.get("button_reply")) or as_dict(c.get("list_reply"))
            text = reply.get("title") or "[Interactive reply]"
        case "button":       # customer tapped a template quick-reply button
            text = c.get("text") or "[Button reply]"
        case "reaction":
            text = f"Reacted {c.get('emoji') or ''}".strip()
        case "template":
            text = f"[Template] {c.get('name') or ''}".strip()
        case _:
            text = MEDIA_LABELS.get(msg_type, f"[{msg_type}]")
    return str(text)[: settings.PREVIEW_CHARS]


def message_item(env: dict, msg: dict, *, customer: str, direction: str, source: str,
                 status: str | None = None) -> dict:  # one row for wa_messages
    pnid = env["phone_number_id"]
    msg_type, content = content_of(msg)
    return clean({
        "wamid": msg["id"],
        "conv_key": conv_key(pnid, customer),
        "phone_number_id": pnid,
        "customer_phone": customer,
        "direction": direction,                                  # in = customer -> business, out = business -> customer
        "source": source,                                        # api | app | history | ai | dashboard | broadcast
        "type": msg_type,
        "content": content,                                      # Meta's object for that type, unchanged
        "preview": preview(msg_type, content),
        "ts": message_ts(msg, env),
        "status": status,
        "reply_to": as_dict(msg.get("context")).get("id"),        # wamid of the quoted message
        "referral": as_dict(msg.get("referral")) or None,         # click-to-WhatsApp ad details
        "errors": msg.get("errors") or None,
        "edited": False,
        "revoked": False,
        "event_id": env.get("event_id"),
        "created_at": now(),
    })


def history_direction(msg: dict, business: str) -> str:  # history has no "to"; sender tells the direction
    if as_dict(msg.get("history_context")).get("from_me") is True:
        return "out"
    return "out" if business and digits(msg.get("from")) == business else "in"
