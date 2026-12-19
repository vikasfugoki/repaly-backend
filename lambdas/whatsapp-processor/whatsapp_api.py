# Sends messages to customers through the WhatsApp Cloud API (Graph API). Plain urllib, no extra package.

import settings
from helpers import post_json


def send_text(pnid: str, to: str, body: str, *, token: str) -> str:
    # sends one text message from this business number with that number's own access token (never logged);
    # returns Meta's wamid for it, raises on any error
    return _send(pnid, to, {"type": "text", "text": {"body": body[: settings.WHATSAPP_TEXT_MAX]}}, token)


def send_product(pnid: str, to: str, message: dict, *, token: str) -> str:
    # sends one product (message from shopify_products.message); same token, return value and errors as send_text
    return _send(pnid, to, message, token)


def _send(pnid: str, to: str, message: dict, token: str) -> str:
    url = f"https://graph.facebook.com/{settings.GRAPH_API_VERSION}/{pnid}/messages"
    payload = {"messaging_product": "whatsapp", "recipient_type": "individual", "to": to, **message}
    data = post_json(url, payload, token=token, timeout=settings.WHATSAPP_TIMEOUT_S)
    return data["messages"][0]["id"]
