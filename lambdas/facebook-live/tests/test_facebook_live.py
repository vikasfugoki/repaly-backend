"""
Unit tests of the pure parts: Meta's events -> what is saved, and rows -> what the dashboard gets.
No AWS needed: boto3 is replaced by a stub when it is not installed.
Run: python3 -m unittest discover -s lambdas/facebook-live/tests
"""
import os
import sys
import types
import unittest
from decimal import Decimal

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

try:
    import boto3  # noqa: F401
except ImportError:  # stub just enough for the modules to import
    class _Anything:
        def __getattr__(self, name):
            return _Anything()

        def __call__(self, *args, **kwargs):
            return _Anything()

    boto3 = types.ModuleType("boto3")
    boto3.resource = boto3.client = lambda *a, **k: _Anything()
    conditions = types.ModuleType("boto3.dynamodb.conditions")
    conditions.Key = _Anything()
    dyn_types = types.ModuleType("boto3.dynamodb.types")
    dyn_types.TypeDeserializer = _Anything
    botocore = types.ModuleType("botocore")
    config = types.ModuleType("botocore.config")
    config.Config = lambda *a, **k: None
    exceptions = types.ModuleType("botocore.exceptions")
    exceptions.ClientError = type("ClientError", (Exception,), {})
    sys.modules.update({
        "boto3": boto3, "boto3.dynamodb": types.ModuleType("boto3.dynamodb"),
        "boto3.dynamodb.conditions": conditions, "boto3.dynamodb.types": dyn_types,
        "botocore": botocore, "botocore.config": config, "botocore.exceptions": exceptions,
    })

import common  # noqa: E402
import processor  # noqa: E402
import ws  # noqa: E402

PAGE, PSID = "1000000000000001", "2000000000000002"


def customer(**event):
    return {"sender": {"id": PSID}, "recipient": {"id": PAGE}, "timestamp": 1765000000123, **event}


def page_echo(**event):
    return {"sender": {"id": PAGE}, "recipient": {"id": PSID}, "timestamp": 1765000000456, **event}


class NormalizeTest(unittest.TestCase):
    def test_customer_text(self):
        action = processor.normalize(PAGE, customer(message={"mid": "m1", "text": "Is this saree available?"}))
        self.assertEqual(action["kind"], "message")
        self.assertEqual(action["psid"], PSID)
        self.assertEqual(action["ts"], 1765000000123)
        self.assertEqual(action["row"], {"mid": "m1", "direction": "in", "source": "customer", "type": "text",
                                         "text": "Is this saree available?", "preview": "Is this saree available?"})

    def test_customer_image_keeps_no_meta_link(self):
        url = "https://scontent.xx.fbcdn.net/v/t1.15752-9/photo.jpg?_nc_sig=x"
        action = processor.normalize(PAGE, customer(message={
            "mid": "m2", "attachments": [{"type": "image", "payload": {"url": url}}]}))
        self.assertEqual(action["row"]["type"], "image")
        self.assertEqual(action["row"]["attachments"], [{"type": "image", "pending": True}])
        self.assertEqual(action["row"]["preview"], "[Image]")
        self.assertEqual(action["media_urls"], [url])

    def test_file_keeps_its_name(self):
        url = "https://cdn.fbsbx.com/v/t59.2708-21/1234_n.pdf/Price%20List.pdf?_nc_cat=1"
        action = processor.normalize(PAGE, customer(message={
            "mid": "m3", "attachments": [{"type": "file", "payload": {"url": url}}]}))
        self.assertEqual(action["row"]["attachments"][0]["name"], "Price List.pdf")

    def test_like_sticker(self):
        action = processor.normalize(PAGE, customer(message={"mid": "m4", "sticker_id": 369239263222822,
            "attachments": [{"type": "image", "payload": {"url": "https://x/like.png", "sticker_id": 369239263222822}}]}))
        self.assertEqual(action["row"]["type"], "sticker")
        self.assertEqual(action["row"]["preview"], "\U0001F44D")

    def test_echo_from_our_app_and_from_page_inbox(self):
        ours = processor.normalize(PAGE, page_echo(message={"mid": "m5", "is_echo": True, "app_id": 476469342032707,
                                                            "text": "Yes, available"}))
        self.assertEqual(ours["psid"], PSID)
        self.assertTrue(ours["from_page"])
        self.assertEqual((ours["row"]["direction"], ours["row"]["source"], ours["row"]["status"]),
                         ("out", "automation", "sent"))
        inbox = processor.normalize(PAGE, page_echo(message={"mid": "m6", "is_echo": True, "text": "Hi"}))
        self.assertEqual(inbox["row"]["source"], "page_inbox")

    def test_reply_quick_reply_and_ad_referral(self):
        action = processor.normalize(PAGE, customer(message={
            "mid": "m7", "text": "This one", "reply_to": {"mid": "m1"}, "quick_reply": {"payload": "SIZE_M"},
            "referral": {"source": "ADS", "type": "OPEN_THREAD", "ad_id": "123", "ads_context_data": {"x": 1.5}}}))
        row = action["row"]
        self.assertEqual((row["reply_to"], row["quick_reply_payload"]), ("m1", "SIZE_M"))
        self.assertEqual(row["referral"]["ad_id"], "123")

    def test_postback(self):
        action = processor.normalize(PAGE, customer(postback={"title": "Get Started", "payload": "GET_STARTED",
                                                              "mid": "pb1"}))
        self.assertEqual(action["kind"], "postback")
        self.assertEqual(action["row"]["text"], "Get Started")
        self.assertEqual(action["row"]["postback_payload"], "GET_STARTED")
        no_mid = processor.normalize(PAGE, customer(postback={"title": "Menu", "payload": "MENU"}))
        self.assertEqual(no_mid["row"]["mid"], f"postback_{PSID}_1765000000123")

    def test_reactions_edit_delete(self):
        react = processor.normalize(PAGE, customer(reaction={"mid": "m5", "action": "react", "emoji": "❤"}))
        self.assertEqual((react["kind"], react["remove"], react["emoji"], react["from_page"]),
                         ("reaction", False, "❤", False))
        unreact = processor.normalize(PAGE, customer(reaction={"mid": "m5", "action": "unreact"}))
        self.assertTrue(unreact["remove"])
        edit = processor.normalize(PAGE, customer(message_edit={"mid": "m1", "text": "fixed", "num_edit": 2}))
        self.assertEqual((edit["kind"], edit["text"], edit["num_edit"]), ("edit", "fixed", 2))
        delete = processor.normalize(PAGE, customer(message={"mid": "m1", "is_deleted": True}))
        self.assertEqual(delete["kind"], "delete")

    def test_read_delivery_referral(self):
        read = processor.normalize(PAGE, customer(read={"watermark": 1765000000999}))
        self.assertEqual((read["kind"], read["watermark"]), ("read", 1765000000999))
        delivery = processor.normalize(PAGE, customer(delivery={"mids": ["m5"], "watermark": 1765000000888}))
        self.assertEqual(delivery["kind"], "delivery")
        referral = processor.normalize(PAGE, customer(referral={"ref": "summer", "source": "SHORTLINK"}))
        self.assertEqual(referral["referral"]["ref"], "summer")

    def test_ignored(self):
        self.assertIsNone(processor.normalize(PAGE, customer(optin={"ref": "x"})))
        self.assertIsNone(processor.normalize(PAGE, customer(read={})))
        self.assertIsNone(processor.normalize(PAGE, customer(message={"text": "no mid"})))
        self.assertIsNone(processor.normalize(PAGE, {"sender": {"id": PAGE}, "recipient": {"id": PAGE},
                                                     "message": {"mid": "x"}}))


class ShapeTest(unittest.TestCase):
    def test_ticks_from_watermarks(self):
        row = {"mid": "m", "direction": "out", "ts": Decimal(1000), "status": "sent"}
        self.assertEqual(common.to_message(row)["status"], "sent")
        self.assertEqual(common.to_message(row, delivered_watermark=1000)["status"], "delivered")
        self.assertEqual(common.to_message(row, read_watermark=1500, delivered_watermark=1500)["status"], "read")
        self.assertEqual(common.to_message({**row, "status": "failed"}, read_watermark=2000)["status"], "failed")
        self.assertIsNone(common.to_message({**row, "direction": "in"}, read_watermark=2000)["status"])

    def test_attachment_status(self):
        self.assertEqual(common.attachment_status({"type": "image", "pending": True}), "loading")
        self.assertEqual(common.attachment_status({"type": "image", "media_key": "k"}), "ready")
        self.assertEqual(common.attachment_status({"type": "video", "media_error": "too_large"}), "failed")
        self.assertIsNone(common.attachment_status({"type": "fallback"}))

    def test_conversation_reply_window(self):
        now = 10 * common.REPLY_WINDOW_MS
        open_chat = common.to_conversation({"psid": PSID, "last_inbound_at": Decimal(now - 1000),
                                            "unread_count": Decimal(2)}, now)
        self.assertTrue(open_chat["can_reply"])
        self.assertEqual(open_chat["unread"], 2)
        self.assertEqual(open_chat["reply_window_ends_at"], now - 1000 + common.REPLY_WINDOW_MS)
        closed = common.to_conversation({"psid": PSID, "last_inbound_at": Decimal(now - common.REPLY_WINDOW_MS)}, now)
        self.assertFalse(closed["can_reply"])
        never = common.to_conversation({"psid": PSID}, now)
        self.assertFalse(never["can_reply"])
        self.assertIsNone(never["reply_window_ends_at"])

    def test_to_dynamo_turns_floats_into_decimal(self):
        self.assertEqual(common.to_dynamo({"a": 1.5, "b": [2.25]}), {"a": Decimal("1.5"), "b": [Decimal("2.25")]})


class FakeReply:
    def __init__(self):
        self.sent = []
        self.client_id = None

    def send(self, payload):
        self.sent.append(payload)
        return {"statusCode": 200}

    def error(self, message):
        return self.send({"type": "error", "message": message})


class FakePages:
    def __init__(self, item):
        self.item = item

    def get_item(self, **kwargs):
        return {"Item": self.item} if self.item is not None else {}


class InboxDetailsTest(unittest.TestCase):
    def setUp(self):
        self._pages, self._update = common.pages, ws.update_chat
        self.updates = []
        ws.update_chat = lambda page_id, psid, update, values, names=None: (
            self.updates.append((update, values)) or True)

    def tearDown(self):
        common.pages, ws.update_chat = self._pages, self._update

    def test_page_categories_default_and_custom(self):
        common.pages = FakePages(None)
        self.assertEqual(common.page_categories("p"), ["potential_buyer", "inquiry", "spam", "collaboration"])
        common.pages = FakePages({"dm_categories": []})
        self.assertEqual(common.page_categories("p"), common.DEFAULT_CATEGORIES)
        common.pages = FakePages({"dm_categories": [" saree_order ", "Bulk", "bulk", "", 5]})
        self.assertEqual(common.page_categories("p"), ["saree_order", "Bulk"])

    def test_chat_shape_has_details_and_status(self):
        row = {"psid": PSID, "last_message_direction": "in", "escalated": True, "escalated_at": Decimal(7),
               "category": "inquiry", "tags": ["vip"], "created_at": Decimal(5), "last_inbound_at": Decimal(9)}
        chat = common.to_conversation(row, 10)
        self.assertEqual((chat["unreplied"], chat["escalated"], chat["escalated_at"]), (True, True, 7))
        self.assertEqual((chat["category"], chat["tags"]), ("inquiry", ["vip"]))
        self.assertEqual((chat["first_contact_at"], chat["last_customer_message_at"]), (5, 9))
        replied = common.to_conversation({"psid": PSID, "last_message_direction": "out"}, 10)
        self.assertEqual((replied["unreplied"], replied["escalated"], replied["category"], replied["tags"]),
                         (False, False, None, []))

    def test_parse_filter(self):
        cats = ["potential_buyer", "inquiry"]
        self.assertEqual(ws.parse_filter(None, cats), (None, None, None))
        self.assertEqual(ws.parse_filter({"status": "unreplied"}, cats), ("unreplied", None, None))
        self.assertEqual(ws.parse_filter({"status": "escalated", "category": "inquiry"}, cats),
                         ("escalated", "inquiry", None))
        self.assertEqual(ws.parse_filter({"category": "uncategorized"}, cats), (None, "uncategorized", None))
        self.assertIsNotNone(ws.parse_filter({"status": "spam"}, cats)[2])
        self.assertIsNotNone(ws.parse_filter({"category": "Escalate"}, cats)[2])
        self.assertIsNotNone(ws.parse_filter("unreplied", cats)[2])

    def test_set_category_checks_the_pages_list(self):
        common.pages = FakePages({"dm_categories": ["saree_order"]})
        reply = FakeReply()
        ws.set_category(reply, "p", {"psid": PSID, "category": "inquiry"})
        self.assertEqual(reply.sent[-1]["type"], "error")
        ws.set_category(reply, "p", {"psid": PSID, "category": "saree_order"})
        self.assertEqual(reply.sent[-1], {"type": "category_set", "psid": PSID, "category": "saree_order"})
        ws.set_category(reply, "p", {"psid": PSID, "category": None})
        self.assertTrue(self.updates[-1][0].startswith("REMOVE"))

    def test_set_escalated_and_tags(self):
        reply = FakeReply()
        ws.set_escalated(reply, "p", {"psid": PSID, "escalated": "yes"})
        self.assertEqual(reply.sent[-1]["type"], "error")
        ws.set_escalated(reply, "p", {"psid": PSID, "escalated": True})
        self.assertEqual(reply.sent[-1]["escalated"], True)
        ws.set_tags(reply, "p", {"psid": PSID, "tags": [" VIP ", "vip", "", "repeat buyer"]})
        self.assertEqual(reply.sent[-1]["tags"], ["VIP", "repeat buyer"])
        ws.set_tags(reply, "p", {"psid": PSID, "tags": ["x" * 31]})
        self.assertEqual(reply.sent[-1]["type"], "error")
        ws.set_tags(reply, "p", {"psid": PSID, "tags": []})
        self.assertTrue(self.updates[-1][0].startswith("REMOVE tags"))


if __name__ == "__main__":
    unittest.main()
