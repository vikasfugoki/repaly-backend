import json
import os
import sys
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("AWS_DEFAULT_REGION", "us-west-1")
os.environ.update(OPENAI_API_KEY="test", AI_REPLY_PRINT_ONLY="false")

import ai_reply
import db
import settings
import sheets

PNID, RAVI, ASHA = "1366", "919876543210", "919123456780"


def stamp(hours_ago=0):  # as repaly-backend writes it
    at = datetime.now(timezone.utc) - timedelta(hours=hours_ago)
    return at.strftime("%Y-%m-%dT%H:%M:%S.000Z")


class FakeTable:
    """whatsapp_chatbot_sheets, and which keys were asked for."""

    def __init__(self):
        self.items, self.asked = {}, []

    def orders(self, by_phone, sheet_id="w1", **header):
        self._header(sheet_id, "Orders", "row_customer", ["Order ID", "Status"], **header)
        for phone, rows in by_phone.items():
            self.items[f"row#{sheet_id}#{phone}"] = {"data": json.dumps(rows)}

    def products(self, rows, columns=("Product", "Price", "Colour"), sheet_id="w2", version="v1", name="Products",
                 parts=1, **header):
        self._header(sheet_id, name, "everyone", list(columns), version=version, parts=parts, **header)
        size = -(-len(rows) // parts)
        for n in range(parts):
            self.items[f"part#{sheet_id}#{version}#{n + 1:04d}"] = {"data": json.dumps(rows[n * size:(n + 1) * size])}

    def _header(self, sheet_id, name, share_with, columns, **more):
        self.items[f"sheet#{sheet_id}"] = {"workflow_id": sheet_id, "name": name, "about": None, "columns": columns,
                                           "share_with": share_with, "checked_at": stamp(), **more}

    def query(self, pnid, prefix):
        self.asked.append(prefix)
        assert pnid == PNID
        return [{"item_key": k, **v} for k, v in sorted(self.items.items()) if k.startswith(prefix)]

    def rows(self, pnid, keys):
        self.asked += keys
        return {k: self.items[k]["data"] for k in keys if k in self.items}


class SheetsTest(unittest.TestCase):
    def setUp(self):
        self.table = FakeTable()
        sheets._rows_cache.clear()
        for target, value in (("_chatbot_items", self.table.query), ("get_chatbot_rows", self.table.rows),
                              ("get_ai_agent", lambda pnid: (None, [])), ("get_conversation", lambda *_: {})):
            patch = mock.patch.object(db, target, value)
            patch.start()
            self.addCleanup(patch.stop)


class WhoSeesWhat(SheetsTest):
    def test_a_customer_gets_only_the_rows_of_their_own_number(self):
        self.table.orders({RAVI: [["#1", "Shipped"]], ASHA: [["#2", "Packed"]]})
        text, searchable = sheets.for_customer(PNID, RAVI)
        self.assertIn("- Order ID: #1 | Status: Shipped", text)
        self.assertNotIn("#2", text)
        self.assertEqual(searchable, {})
        self.assertNotIn(f"row#w1#{ASHA}", self.table.asked)  # not even loaded

    def test_a_customer_without_rows_is_told_so_and_never_shown_others(self):
        self.table.orders({ASHA: [["#2", "Packed"]]})
        text, _ = sheets.for_customer(PNID, RAVI)
        self.assertIn("nothing under this customer's WhatsApp number", text)
        self.assertNotIn("#2", text)

    def test_nothing_shared_leaves_the_prompt_as_it_was(self):
        self.assertEqual(sheets.for_customer(PNID, RAVI), ("", {}))

    def test_a_problem_with_the_table_leaves_the_prompt_as_it_was(self):
        with mock.patch.object(db, "_chatbot_items", side_effect=RuntimeError("AccessDenied")), \
                self.assertLogs(level="WARNING"):
            self.assertEqual(sheets.for_customer(PNID, RAVI), ("", {}))

    def test_a_sheet_that_was_not_read_for_days_is_not_used(self):
        self.table.orders({RAVI: [["#1", "Shipped"]]}, checked_at=stamp(hours_ago=settings.SHEET_MAX_AGE_H + 1))
        self.assertEqual(sheets.for_customer(PNID, RAVI), ("", {}))


class OpenSheets(SheetsTest):
    PRODUCTS = [["Silver Jhumka Earrings", "₹849", "Silver"], ["Gold Plated Ring", "₹1,299", "Gold"],
                ["Pearl Earrings", "₹499", "White"], ["Cotton Kurta", "₹999", "Blue"]]
    MANY = PRODUCTS + [[f"Plain Scarf {n}", "₹300", "Red"] for n in range(500)]

    def searchable(self, rows=None, **more):
        self.table.products(rows or self.MANY, **more)
        return sheets.for_customer(PNID, RAVI)[1]

    def search(self, words="", **more):
        return sheets.search(self.searchable(), json.dumps({"sheet": "Products", "words": words, **more}))

    def test_a_small_sheet_is_in_the_prompt_as_it_is(self):
        self.table.products(self.PRODUCTS)
        text, searchable = sheets.for_customer(PNID, RAVI)
        self.assertEqual(searchable, {})
        for row in self.PRODUCTS:
            self.assertIn(row[0], text)

    def test_a_big_sheet_is_searched_instead(self):
        self.table.products(self.MANY, parts=3)
        text, searchable = sheets.for_customer(PNID, RAVI)
        self.assertEqual(list(searchable), ["Products"])
        self.assertIn("504 rows. Columns: Product, Price, Colour", text)
        self.assertNotIn("Plain Scarf 7", text)
        self.assertEqual(sheets.tool(searchable)["function"]["parameters"]["properties"]["sheet"]["enum"], ["Products"])

    def test_finds_by_words_whatever_their_case_and_number(self):
        found = self.search("SILVER earring")
        self.assertLess(found.index("Silver Jhumka"), found.index("Pearl"))
        self.assertNotIn("Scarf", found)

    def test_takes_a_part_of_a_word_only_when_no_row_has_the_word(self):
        found = self.search("ring")
        self.assertIn("1 rows found", found)
        self.assertIn("Gold Plated Ring", found)
        self.assertIn("Silver Jhumka Earrings", self.search("jhum"))

    def test_says_which_words_no_row_has(self):
        found = self.search("gold bicycle")
        self.assertTrue(found.startswith("No row has: bicycle. For the other words, 1 rows found"), found)

    def test_finds_within_a_price(self):
        found = self.search("earrings", number_column="price", at_most=500)
        self.assertIn("1 rows found", found)
        self.assertIn("Pearl Earrings", found)
        self.assertIn("There is no such number_column", self.search("earrings", number_column="Cost", at_most=500))

    def test_takes_a_price_the_ai_wrote_as_text(self):
        for limit in ("500", "₹500", "500.0"):
            self.assertIn("1 rows found", self.search("earrings", number_column="Price", at_most=limit))

    def test_shows_how_names_are_written_when_nothing_is_found(self):
        found = self.search("कुंदन")
        self.assertIn("Nothing found", found)
        self.assertIn("Silver Jhumka Earrings", found)
        self.assertLessEqual(len(found), settings.SHEET_ROW_CHARS)

    def test_says_what_there_is_when_asked_for_nothing_in_particular(self):
        found = self.search("")
        self.assertIn("504 rows found, the first 10:", found)
        self.assertIn("First column of more rows:", found)
        self.assertLessEqual(len(found), settings.SHEET_RESULT_CHARS)

    def test_finds_hindi_words(self):
        rows = [["चांदी की बाली", "₹849", "Silver"]] + self.MANY[4:]
        found = sheets.search(self.searchable(rows), json.dumps({"sheet": "Products", "words": "बाली"}))
        self.assertIn("1 rows found", found)

    def test_bad_arguments_of_the_ai_never_raise(self):
        searchable = self.searchable()
        with self.assertLogs(level="WARNING"):
            for bad in ("{", "[]"):
                self.assertIn("did not work", sheets.search(searchable, bad))
        self.assertNotIn("did not work", sheets.search(searchable, '{"sheet": "Nope", "words": "ring"}'))

    def test_rows_are_loaded_again_only_when_they_changed(self):
        self.searchable()
        self.searchable()
        self.assertEqual(sum(key.startswith("part#") for key in self.table.asked), 1)
        self.searchable(self.MANY[:-1], version="v2")
        self.assertEqual(len(sheets._rows_cache[(PNID, "w2")][1]), len(self.MANY) - 1)

    def test_keeps_the_rows_it_has_while_new_ones_are_being_written(self):
        self.searchable()
        self.table.items["sheet#w2"].update(version="v2", parts=2)  # its parts are not there yet
        self.assertEqual(len(sheets.for_customer(PNID, RAVI)[1]["Products"]["rows"]), len(self.MANY))

    def test_holds_only_a_few_sheets_in_memory(self):
        for n in range(settings.SHEETS_IN_MEMORY + 3):
            self.table.products(self.PRODUCTS, sheet_id=f"p{n}", name=f"List {n}")
        sheets.for_customer(PNID, RAVI)
        self.assertLessEqual(len(sheets._rows_cache), settings.SHEETS_IN_MEMORY)


class Reply(SheetsTest):
    """ai_reply with the sheets, with OpenAI and WhatsApp stood in for."""
    ITEM = {"conv_key": f"{PNID}#{RAVI}", "wamid": "wamid.1", "type": "text", "content": {"body": "earrings hai?"}}

    def reply(self, *answers, expect_sent=True):
        sent, asked = [], []
        answers = list(answers)

        def openai(url, payload, *, token, timeout):
            asked.append(json.loads(json.dumps(payload)))
            return {"choices": [{"message": answers.pop(0)}], "usage": {"total_tokens": 1}}

        seller = {"access_token": "t", "ai_reply": {"enabled": True, "about": "Jewellery shop"}}
        with mock.patch.object(ai_reply, "post_json", openai), \
                mock.patch.object(db, "get_business_account", return_value=seller), \
                mock.patch.object(db, "get_shopify_connection", return_value=None), \
                mock.patch.object(db, "claim_ai_reply", return_value=True), \
                mock.patch.object(ai_reply, "_save_sent"), \
                mock.patch.object(ai_reply.whatsapp_api, "send_text",
                                  side_effect=lambda p, c, text, token: sent.append(text) or "wamid.out"):
            ai_reply.respond(PNID, RAVI, self.ITEM, None)
        self.assertEqual(bool(sent), expect_sent)
        return sent, asked

    @staticmethod
    def call(words):
        return {"content": None, "tool_calls": [{"id": "c1", "type": "function", "function": {
            "name": "search_sheet", "arguments": json.dumps({"sheet": "Products", "words": words})}}]}

    def test_without_sheets_openai_is_asked_exactly_as_before(self):
        sent, [asked] = self.reply({"content": "Haan ji"})
        self.assertEqual(sent, ["Haan ji"])
        self.assertEqual(set(asked), {"model", "messages", "max_completion_tokens"})
        self.assertIn("Jewellery shop", asked["messages"][0]["content"])
        self.assertNotIn("sheet", asked["messages"][0]["content"].lower())

    def test_own_orders_reach_the_prompt(self):
        self.table.orders({RAVI: [["#1", "Shipped"]]})
        _, [asked] = self.reply({"content": "Shipped hai"})
        self.assertIn("Order ID: #1 | Status: Shipped", asked["messages"][0]["content"])
        self.assertNotIn("tools", asked)

    def test_the_ai_can_look_something_up_before_it_answers(self):
        self.table.products(OpenSheets.MANY)
        sent, asked = self.reply(self.call("earrings"), {"content": "Haan, 2 hain"})
        self.assertEqual(sent, ["Haan, 2 hain"])
        self.assertEqual(asked[0]["tools"][0]["function"]["name"], "search_sheet")
        result, last = asked[1]["messages"][-2:]
        self.assertEqual(last["role"], "system")
        self.assertIn("earrings hai?", last["content"])
        self.assertEqual((result["role"], result["tool_call_id"]), ("tool", "c1"))
        self.assertIn("Pearl Earrings", result["content"])

    def test_the_ai_has_to_answer_after_a_few_searches(self):
        self.table.products(OpenSheets.MANY)
        calls = [self.call("a")] * settings.AI_TOOL_ROUNDS
        _, asked = self.reply(*calls, {"content": "Team batayegi"})
        self.assertEqual([a["tool_choice"] for a in asked], ["auto"] * settings.AI_TOOL_ROUNDS + ["none"])


if __name__ == "__main__":
    unittest.main()
