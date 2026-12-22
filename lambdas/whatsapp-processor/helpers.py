# Small generic helpers: logging, safe type coercion, a JSON POST for outside APIs and a builder for
# DynamoDB update expressions.

import json
import logging
import time
import urllib.error
import urllib.request
from typing import Any

import settings

logger = logging.getLogger()
logger.setLevel(settings.LOG_LEVEL)


def log(level: int, msg: str, **fields: Any) -> None:  # one JSON line per log, easy to search in CloudWatch
    logger.log(level, json.dumps({"msg": msg, **fields}, default=str))


def now() -> int:  # current unix time in seconds
    return int(time.time())


def digits(value: Any) -> str:  # "+91 98765-43210" -> "919876543210"
    return "".join(ch for ch in str(value or "") if ch.isdigit())


def as_list(value: Any) -> list:  # anything that isn't a list -> []
    return value if isinstance(value, list) else []


def as_dict(value: Any) -> dict:  # anything that isn't a dict -> {}
    return value if isinstance(value, dict) else {}


def to_int(value: Any) -> int | None:  # Meta sends timestamps as strings; bad values -> None
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str) and value.strip().isdigit():
        return int(value.strip())
    return None


def clean(item: dict) -> dict:  # drop None values; DynamoDB stores them as NULL, which we don't want
    return {k: v for k, v in item.items() if v is not None}


def post_json(url: str, payload: dict, *, token: str, timeout: float) -> dict:
    # HTTPS POST with a Bearer token (OpenAI, WhatsApp Graph API); raises with the API's own error text on failure
    req = urllib.request.Request(url, data=json.dumps(payload, default=str).encode(), method="POST",
                                 headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"HTTP {exc.code}: {exc.read()[:500].decode(errors='replace')}") from None


class Update:
    """Builds UpdateExpression + placeholders, so reserved words (status, type, source...) are always safe."""

    def __init__(self) -> None:
        self._set: list[str] = []
        self._add: list[str] = []
        self._remove: list[str] = []
        self.names: dict[str, str] = {}
        self.values: dict[str, Any] = {}
        self._placeholders: dict[str, str] = {}

    def name(self, field: str) -> str:  # "#n0" placeholder for an attribute name (same field -> same placeholder)
        if field not in self._placeholders:
            key = f"#n{len(self._placeholders)}"
            self._placeholders[field] = key
            self.names[key] = field
        return self._placeholders[field]

    def value(self, val: Any) -> str:  # ":v0" placeholder for a value
        key = f":v{len(self.values)}"
        self.values[key] = val
        return key

    def set(self, field: str, val: Any) -> "Update":  # always overwrite
        if val is not None:
            self._set.append(f"{self.name(field)} = {self.value(val)}")
        return self

    def set_if_missing(self, field: str, val: Any) -> "Update":  # write only if the attribute doesn't exist yet
        if val is not None:
            n = self.name(field)
            self._set.append(f"{n} = if_not_exists({n}, {self.value(val)})")
        return self

    def add(self, field: str, amount: int) -> "Update":  # atomic counter
        self._add.append(f"{self.name(field)} {self.value(amount)}")
        return self

    def remove(self, field: str) -> "Update":  # delete one attribute from the item
        self._remove.append(self.name(field))
        return self

    def kwargs(self, condition: str | None = None) -> dict:  # ready to pass as **kwargs to update_item
        parts = []
        if self._set:
            parts.append("SET " + ", ".join(self._set))
        if self._add:
            parts.append("ADD " + ", ".join(self._add))
        if self._remove:
            parts.append("REMOVE " + ", ".join(self._remove))
        out = {"UpdateExpression": " ".join(parts), "ExpressionAttributeNames": self.names}
        if self.values:
            out["ExpressionAttributeValues"] = self.values
        if condition:
            out["ConditionExpression"] = condition
        return out
