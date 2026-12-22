# Products from the seller's own Shopify store, found by product code (the variant's SKU) or by words.
# By code, in ai_reply.py: codes_in(text) -> find(store, codes) -> message(product).
# By words, when the AI agent looks something up (agent.py): search(store, words) -> one_line(product), message(product).
# Only an exact SKU match counts ("RS101" never finds RS1010 or RS101-S); upper/lower case doesn't matter.
# No DynamoDB and no WhatsApp calls here.

import json
import re
import urllib.error
import urllib.request
from decimal import Decimal

import settings

BUTTON_TEXT = "Shop Now"                   # WhatsApp allows 20 characters
IN_STOCK = "Stock mein hai"
OUT_OF_STOCK = "Abhi stock mein nahi hai"

_TOKEN = re.compile(r"[A-Za-z0-9]+(?:[-_]+[A-Za-z0-9]+)*")
_ORDER_NUMBER = re.compile(r"#\d+(?![A-Za-z0-9])")  # "#1473"; "#RS101" is still a code

_QUERY = """
query ProductsByCode($q: String!) {
  shop { currencyCode }
  productVariants(first: 50, query: $q) {
    nodes {
      sku
      price
      availableForSale
      product {
        id
        title
        status
        onlineStoreUrl
        featuredImage { url(transform: {maxWidth: 800, preferredContentType: JPG}) }
      }
    }
  }
}"""


_SEARCH = """
query ProductsByWords($q: String!) {
  shop { currencyCode }
  products(first: 25, query: $q) {
    nodes {
      id
      title
      status
      onlineStoreUrl
      description(truncateAt: 200)
      featuredImage { url(transform: {maxWidth: 800, preferredContentType: JPG}) }
      variants(first: 50) { nodes { sku price availableForSale } }
    }
  }
}"""


class TokenExpired(Exception):
    """Shopify refused the store's token: the seller removed the app, so the store must be connected again."""


# ---- message text -> codes ---------------------------------------------------

def codes_in(text: str) -> list[str]:
    # words that can be a product code, in capitals: 3-20 letters/digits/-/_ with at least one digit.
    # "10KG" or "RS500" pass too; the store decides what really is a product
    words = [word for word in text.split() if not _is_link(word)]
    codes: list[str] = []
    for token in _TOKEN.findall(_ORDER_NUMBER.sub(" ", " ".join(words))):
        code = token.upper()
        digit_count = sum(ch.isdigit() for ch in code)
        if not 3 <= len(code) <= 20 or digit_count == 0:
            continue
        if is_number(code) and digit_count >= 10:  # phone number
            continue
        if code not in codes:
            codes.append(code)
    codes.sort(key=is_number)  # codes with letters first: a plain number is often a price
    return codes[: settings.MAX_PRODUCT_CODES]


def is_number(code: str) -> bool:  # "518" -> True, "518LMU" -> False
    return not any(ch.isalpha() for ch in code)


def _is_link(word: str) -> bool:  # https://..., www..., mystore.com/..., an e-mail address or an @name
    host, slash, _ = word.partition("/")
    return "://" in word or "@" in word or word.lower().startswith("www.") or bool(slash and "." in host)


# ---- codes -> products -------------------------------------------------------

def find(store: dict, codes: list[str]) -> list[dict]:
    # ACTIVE products whose SKU is exactly one of the codes, one entry per product (all its sizes together).
    # Raises TokenExpired when the store must be connected again, any other error when Shopify can't answer now
    data = _ask_shopify(store, _QUERY, " OR ".join(f'sku:"{code}"' for code in codes))
    products: dict[str, dict] = {}
    for code in codes:
        for variant in data["productVariants"]["nodes"]:
            info = variant.get("product") or {}
            if (variant.get("sku") or "").strip().upper() != code or info.get("status") != "ACTIVE":
                continue  # Shopify's search can also return SKUs that are only similar
            product = products.setdefault(info["id"], {
                "codes": [], "title": info["title"], "url": info.get("onlineStoreUrl"),
                "image": (info.get("featuredImage") or {}).get("url"),
                "currency": data["shop"]["currencyCode"], "prices": [], "in_stock": False})
            if code not in product["codes"]:
                product["codes"].append(code)
            product["prices"].append(Decimal(variant["price"]))
            product["in_stock"] = product["in_stock"] or bool(variant.get("availableForSale"))
    return list(products.values())


def search(store: dict, words: list[str], *, at_most: Decimal | None = None) -> list[dict]:
    # ACTIVE products that fit the words, those in stock first. Products with all the words; none -> with any of them.
    # words come from text_search.words_of (letters and digits only), so they can't be Shopify search operators
    words = [word for word in words if word not in ("and", "or", "not")][:6]
    for how in (" ", " OR ") if len(words) > 1 else (" ",):
        wanted = f"({how.join(words)}) status:active" if words else "status:active"
        data = _ask_shopify(store, _SEARCH, wanted)
        products = []
        for node in data["products"]["nodes"]:
            variants = node["variants"]["nodes"]
            prices = [Decimal(v["price"]) for v in variants]
            if node.get("status") != "ACTIVE" or not prices or (at_most is not None and min(prices) > at_most):
                continue
            products.append({
                "id": node["id"], "title": node["title"], "url": node.get("onlineStoreUrl"),
                "image": (node.get("featuredImage") or {}).get("url"), "about": node.get("description") or "",
                "codes": list(dict.fromkeys(v["sku"].strip() for v in variants if (v.get("sku") or "").strip()))[:3],
                "currency": data["shop"]["currencyCode"], "prices": prices,
                "in_stock": any(v.get("availableForSale") for v in variants)})
        if products:
            return sorted(products, key=lambda p: not p["in_stock"])[: settings.PRODUCT_RESULTS]
    return []


def one_line(product: dict) -> str:  # for the AI
    parts = [product["title"], _price(product), "in stock" if product["in_stock"] else "out of stock",
             " ".join(product["about"].split())]
    return " | ".join(filter(None, parts))


def _ask_shopify(store: dict, query: str, wanted: str) -> dict:
    url = f"https://{store['shopify_domain']}/admin/api/{settings.SHOPIFY_API_VERSION}/graphql.json"
    req = urllib.request.Request(url, data=json.dumps({"query": query, "variables": {"q": wanted}}).encode(),
                                 method="POST", headers={"X-Shopify-Access-Token": store["access_token"],
                                                         "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=settings.SHOPIFY_TIMEOUT_S) as resp:
            body = json.loads(resp.read())
    except urllib.error.HTTPError as exc:
        if exc.code == 401:
            raise TokenExpired("Shopify refused the store's token (401)") from None
        raise RuntimeError(f"Shopify HTTP {exc.code}") from None
    if body.get("errors"):
        raise RuntimeError(f"Shopify: {str(body['errors'])[:300]}")
    return body["data"]


# ---- product -> WhatsApp message ---------------------------------------------

def message(product: dict) -> dict:
    # the "type" part of a WhatsApp message: photo + details + Shop Now button.
    # No link (product is not on the online store) -> no button; no photo -> no photo
    text = _details(product, bold=True)
    image, url = product["image"], product["url"]
    if url:
        interactive = {"type": "cta_url", "body": {"text": text},
                       "action": {"name": "cta_url", "parameters": {"display_text": BUTTON_TEXT, "url": url}}}
        if image:
            interactive["header"] = {"type": "image", "image": {"link": image}}
        return {"type": "interactive", "interactive": interactive}
    if image:
        return {"type": "image", "image": {"link": image, "caption": text}}
    return {"type": "text", "text": {"body": text}}


def plain_text(product: dict) -> str:
    # the same product as plain text with its link: for the chat history (the AI reads it later) and the inbox preview
    return "\n".join(filter(None, [_details(product, bold=False), product["url"]]))


def _details(product: dict, *, bold: bool) -> str:
    title = product["title"].replace("*", "").strip()
    code = f"Code: {', '.join(product['codes'])}" if product["codes"] else None
    return "\n".join(filter(None, [f"*{title}*" if bold else title, code, _price(product),
                                   IN_STOCK if product["in_stock"] else OUT_OF_STOCK]))


def _price(product: dict) -> str:
    low, high = min(product["prices"]), max(product["prices"])
    price = _money(low, product["currency"])
    return price if high == low else f"{price} - {_money(high, product['currency'])}"  # sizes with different prices


def _money(amount: Decimal, currency: str) -> str:  # 1999.00 INR -> "₹1,999", 125000 INR -> "₹1,25,000"
    whole, _, cents = f"{amount:.2f}".partition(".")
    cents = "" if cents == "00" else f".{cents}"
    if currency != "INR":
        return f"{currency} {int(whole):,}{cents}"
    head, tail = whole[:-3], whole[-3:]
    head = re.sub(r"(?<=\d)(?=(?:\d\d)+$)", ",", head)
    return f"₹{head + ',' if head else ''}{tail}{cents}"
