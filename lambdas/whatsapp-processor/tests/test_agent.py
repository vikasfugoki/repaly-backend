import json
import os
import sys
import unittest
from decimal import Decimal
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("AWS_DEFAULT_REGION", "us-west-1")
os.environ.update(OPENAI_API_KEY="test", AI_REPLY_PRINT_ONLY="false")
for module in ("boto3", "botocore", "botocore.config", "botocore.exceptions"):  # only Lambda has them; nothing here calls AWS
    try:
        __import__(module)
    except ImportError:
        sys.modules[module] = mock.MagicMock()

import ai_reply
import db
import knowledge
import lambda_function
import settings
import shopify_products
from helpers import now

PNID, RAVI = "1366", "919876543210"
ITEM = {"conv_key": f"{PNID}#{RAVI}", "wamid": "wamid.1", "type": "text", "content": {"body": "Return karna hai"}}

RETURN = {"id": "s1", "name": "Return or exchange", "when": "the customer wants to send something back", "on": True,
          "steps": "Ask for the order number and a photo. Then hand over."}
CONFIG = {"item_key": "agent", "name": "Riya", "instructions": "Be warm. Say ji.", "skills": [RETURN], "actions": {
    "hand_over": {"on": True, "when": "the order is above 10,000", "pause_hours": Decimal(6)},
    "save_details": {"on": True, "fields": [{"key": "city", "label": "City", "about": "where to deliver"},
                                            {"key": "size", "label": "Size"}]},
    "products": {"on": True}}}
RETURNS = {"title": "Returns", "text": "Returns within 7 days. The refund takes 5 days."}


def variant(price, sku="", stock=True):
    return {"sku": sku, "price": price, "availableForSale": stock}


def node(number, title, *variants, status="ACTIVE"):
    return {"id": f"gid://{number}", "title": title, "status": status, "onlineStoreUrl": f"https://shop.in/{number}",
            "description": "Silver.\nHandmade", "featuredImage": None, "variants": {"nodes": list(variants)}}


def call(tool, /, **arguments):
    return {"content": None, "tool_calls": [{"id": "c1", "type": "function", "function": {
        "name": tool, "arguments": json.dumps(arguments)}}]}


def say(text):
    return {"content": text}


class AgentTest(unittest.TestCase):
    def setUp(self):
        self.seller = {"access_token": "t", "ai_reply": {"enabled": True, "about": "Jewellery shop"}}
        self.config, self.articles, self.row, self.store = CONFIG, [RETURNS], {}, None
        self.catalog, self.searched = [], []
        self.sent, self.asked, self.written = [], [], []
        for where, target, value in (
                (db, "get_business_account", lambda pnid: self.seller),
                (db, "get_ai_agent", lambda pnid: (self.config, self.articles)),
                (db, "get_conversation", lambda *_: self.row),
                (db, "get_shopify_connection", lambda pnid: self.store),
                (db, "get_chatbot_sheets", lambda pnid: []),
                (db, "claim_ai_reply", lambda *_: True),
                (db, "hand_over", lambda pnid, customer, **said: self.written.append(("hand_over", customer, said))),
                (db, "save_customer_details", lambda p, c, details: self.written.append(("details", c, dict(details)))),
                (ai_reply, "post_json", self._openai),
                (ai_reply, "_save_sent", lambda *_, **__: None),
                (shopify_products, "_ask_shopify", self._shopify),
                (ai_reply.whatsapp_api, "send_text", lambda p, c, text, token: self.sent.append(text) or "out"),
                (ai_reply.whatsapp_api, "send_product", lambda p, c, m, token: self.sent.append(m) or "out")):
            patch = mock.patch.object(where, target, value)
            patch.start()
            self.addCleanup(patch.stop)

    def _openai(self, url, payload, *, token, timeout):
        self.asked.append({**json.loads(json.dumps(payload)), "timeout": timeout})
        return {"choices": [{"message": self.answers.pop(0)}], "usage": {"total_tokens": 1}}

    def _shopify(self, store, query, wanted):
        self.searched.append(wanted)
        return {"shop": {"currencyCode": "INR"}, "products": {"nodes": self.catalog}, "productVariants": {"nodes": []}}

    def reply(self, *answers, text=None):
        self.answers = list(answers)
        ai_reply.respond(PNID, RAVI, {**ITEM, "content": {"body": text or "Return karna hai"}}, None)

    def prompt(self):
        return self.asked[0]["messages"][0]["content"]

    def tools(self):
        return [t["function"]["name"] for t in self.asked[0].get("tools", [])]

    def result(self, n=1):  # what the last tool answered before question n
        return [m for m in self.asked[n]["messages"] if m["role"] == "tool"][-1]["content"]


class Prompt(AgentTest):
    def test_has_who_it_is_and_only_the_names_of_skills(self):
        self.reply(say("Haan ji"))
        self.assertIn("Your name is Riya", self.prompt())
        self.assertIn("Be warm. Say ji.", self.prompt())
        self.assertIn("- Return or exchange: the customer wants to send something back", self.prompt())
        self.assertNotIn("a photo", self.prompt())
        self.assertEqual(self.sent, ["Haan ji"])

    def test_rules_come_after_what_the_seller_wrote(self):
        self.reply(say("Haan ji"))
        self.assertLess(self.prompt().index("Be warm"), self.prompt().index("Never invent prices"))

    def test_a_skill_or_action_that_is_off_is_not_there(self):
        self.config = {**CONFIG, "skills": [{**RETURN, "on": False}], "actions": {"hand_over": {"on": False}}}
        self.reply(say("Haan ji"))
        self.assertEqual(self.tools(), [])
        self.assertNotIn("Return or exchange", self.prompt())

    def test_without_an_agent_nothing_is_added(self):
        self.config, self.articles = None, []
        self.reply(say("Haan ji"))
        self.assertEqual(set(self.asked[0]), {"model", "messages", "max_completion_tokens", "timeout"})
        for word in ("<skills>", "<knowledge", "hand_over", "owner_instructions"):
            self.assertNotIn(word, self.prompt())

    def test_still_answers_when_the_agent_cannot_be_read(self):
        with mock.patch.object(db, "get_ai_agent", side_effect=RuntimeError("no table")):
            self.reply(say("Haan ji"))
        self.assertEqual(self.sent, ["Haan ji"])

    def test_an_agent_needs_no_business_details(self):
        self.seller["ai_reply"] = {"enabled": True}
        self.reply(say("Haan ji"))
        self.assertEqual(self.sent, ["Haan ji"])
        self.config, self.articles = None, []
        self.reply(say("Haan ji"))
        self.assertEqual(len(self.sent), 1)

    def test_off_is_off(self):
        self.seller["ai_reply"]["enabled"] = False
        self.reply(say("Haan ji"))
        self.assertEqual((self.sent, self.asked), ([], []))


class Knowledge(AgentTest):
    LONG = "\n\n".join(f"Topic {n}: " + "some words about it. " * 20 for n in range(40)) + "\n\nCash on delivery up to ₹5000."

    def test_a_little_goes_into_the_prompt(self):
        self.reply(say("7 din"))
        self.assertIn("The refund takes 5 days.", self.prompt())
        self.assertNotIn("search_knowledge", self.tools())

    def test_a_lot_is_searched(self):
        self.articles = [RETURNS, {"title": "Payment", "text": self.LONG}]
        self.reply(call("search_knowledge", words="cash delivery"), say("₹5000 tak"))
        self.assertIn("- Payment", self.prompt())
        self.assertNotIn("Cash on delivery", self.prompt())
        self.assertLess(len(self.prompt()), 12_000)
        self.assertIn("Cash on delivery up to ₹5000.", self.result())
        self.assertLess(len(self.result()), settings.KNOWLEDGE_RESULT_CHARS + settings.KNOWLEDGE_PASSAGE_CHARS)

    def test_long_business_details_are_searched_not_cut(self):
        self.config, self.articles = None, []
        self.seller["ai_reply"]["policies"] = self.LONG
        self.reply(call("search_knowledge", words="cash on delivery", article="Policies"), say("₹5000 tak"))
        self.assertIn("About: Jewellery shop", self.prompt())
        self.assertIn("Cash on delivery up to ₹5000.", self.result())

    def test_looks_everywhere_when_the_picked_article_has_nothing(self):
        articles = [RETURNS, {"title": "Payment", "text": "We take UPI."}]
        self.assertIn("We take UPI.", knowledge.search(articles, {"words": "UPI", "article": "Returns"}))
        self.assertIn("Titles: Returns, Payment", knowledge.search(articles, {"words": "zzz"}))

    def test_finds_the_right_part_of_an_article_named_after_the_question(self):
        delivery = {"title": "Delivery", "text": self.LONG + "\n\nDelivery takes 6-8 days outside metro cities."}
        for words in ("delivery Nagpur", "delivery time days"):
            found = knowledge.search([RETURNS, delivery], {"words": words}).split("\n\n")
            self.assertIn("6-8 days", " ".join(found[:2]))

    def test_looks_first_when_there_is_a_lot_to_know(self):
        self.articles = [{"title": "Payment", "text": self.LONG}]
        self.reply(call("search_knowledge", words="cash"), say("₹5000 tak"), text="cash milega kya?")
        self.assertEqual([a["tool_choice"] for a in self.asked], ["required", "auto"])
        self.assertNotIn("hand_over", self.tools())
        self.assertIn("call everything the customer's latest message needs", self.asked[0]["messages"][-1]["content"])
        self.asked.clear()
        self.reply(say("Namaste"), text="Hi")
        self.assertEqual(self.asked[0]["tool_choice"], "auto")

    def test_a_skill_comes_with_the_policy_it_is_about(self):
        self.articles = [{"title": "Payment", "text": self.LONG}, {"title": "Policy", "text": "No refund for earrings."}]
        self.reply(call("open_skill", name="Return or exchange"), say("Nahi ho sakta"), text="return earrings")
        self.assertNotIn("No refund for earrings.", self.result())  # nothing about returning or exchanging
        self.articles[1]["text"] = "Earrings: no exchange."
        self.asked.clear()
        self.reply(call("open_skill", name="Return or exchange"), say("Nahi ho sakta"), text="return earrings")
        self.assertIn("Earrings: no exchange.", self.result())

    def test_a_guess_about_something_not_written_is_checked_once(self):
        self.articles = [{"title": "Payment", "text": self.LONG}]
        self.reply(call("search_knowledge", words="gold plating"), say("Hum nahi karte"), say("GUESS"),
                   call("hand_over", reason="Gold plating", summary="Asks for it"), say("Team batayegi"),
                   text="gold plating karte ho?")
        check = self.asked[2]["messages"][0]["content"]
        self.assertIn("Assistant: Hum nahi karte", check)
        self.assertIn("Nothing found for these words", check)  # it is told what the search said
        self.assertIn("that is a guess", self.asked[3]["messages"][-1]["content"])
        self.assertEqual(self.sent, ["Team batayegi"])
        self.reply(call("search_knowledge", words="cash"), say("Sirf ₹5000 tak"), say("OK: up to ₹5000"), text="cod milega?")
        self.asked.clear()
        self.reply(call("search_knowledge", words="cash"), say("Haan ji"), text="cash milega kya?")
        self.assertEqual((len(self.asked), self.sent[1:]), (2, ["Sirf ₹5000 tak", "Haan ji"]))  # a yes is not checked

    def test_a_no_is_also_checked_when_everything_fits_into_the_prompt(self):
        self.reply(say("We don't do that"), say("GUESS"), call("hand_over", reason="x", summary="y"), say("Team batayegi"))
        self.assertIn("Returns: Returns within 7 days.", self.asked[1]["messages"][0]["content"])
        self.assertEqual(self.sent, ["Team batayegi"])

    def test_says_what_is_not_written_down(self):
        self.assertIn("in no article: gold", knowledge.search([RETURNS], {"words": "refund gold"}))
        self.assertNotIn("in no article", knowledge.search([RETURNS], {"words": "refund returns"}))

    def test_a_hindi_message_gets_a_hindi_answer(self):
        self.articles = [{"title": "Payment", "text": self.LONG}]
        self.reply(call("search_knowledge", words="return"), say("जी"), text="क्या वापस होगा?")
        self.assertIn("whole reply in Devanagari", self.asked[1]["messages"][-1]["content"])
        self.asked.clear()
        self.config, self.articles = None, []
        self.reply(say("जी"), text="क्या वापस होगा?")
        self.assertIn("whole reply in Devanagari", self.asked[0]["messages"][-1]["content"])

    def test_finds_an_article_by_its_title_alone(self):
        articles = [{"title": "Sizes", "text": "S is 36, M is 38."}, RETURNS]
        self.assertTrue(knowledge.search(articles, {"words": "size chart"}).startswith("[Sizes]"))

    def test_passages_keep_every_word(self):
        for text in (self.LONG, "word " * 2000, "x" * 3000, "a\n\nb", "यह नीति है। " * 300):
            passages = knowledge.passages_of(text)
            self.assertLessEqual(max(map(len, passages)), settings.KNOWLEDGE_PASSAGE_CHARS)
            self.assertEqual("".join("".join(passages).split()), "".join(text.split()))


class Actions(AgentTest):
    def test_opens_a_skill_then_gives_the_chat_to_a_person(self):
        self.reply(call("open_skill", name="Return or exchange"),
                   call("hand_over", reason="Return", summary="Wants to return #12"), say("Team reply karegi"))
        self.assertIn(RETURN["steps"], self.result(1))
        [(what, customer, said)] = self.written
        self.assertEqual((what, customer, said["reason"], said["summary"]),
                         ("hand_over", RAVI, "Return", "Wants to return #12"))
        self.assertAlmostEqual(said["until"], now() + 6 * 3600, delta=5)
        self.assertEqual(self.sent, ["Team reply karegi"])
        self.assertIn("the order is above 10,000", self.prompt())

    def test_a_promise_of_the_team_needs_a_hand_over(self):
        self.reply(say("Team aapse baat karegi"), call("hand_over", reason="Bulk", summary="200 payal"),
                   say("Team aapse baat karegi"))
        self.assertIn("hand_over was not called", self.asked[1]["messages"][-1]["content"])
        self.assertEqual((len(self.written), self.sent), (1, ["Team aapse baat karegi"]))

    def test_objects_only_once_and_only_when_it_can_hand_over(self):
        self.reply(say("Team dekhegi"), say("Hamari team 10 logon ki hai"))
        self.assertEqual(self.sent, ["Hamari team 10 logon ki hai"])
        self.config = {**CONFIG, "actions": {}}
        self.reply(say("Team dekhegi"))
        self.assertEqual((len(self.asked), self.sent[1:]), (3, ["Team dekhegi"]))

    def test_is_quiet_while_a_person_has_the_chat(self):
        self.row = {"ai_paused_until": Decimal(now() + 60)}
        self.reply(say("Haan ji"))
        self.assertEqual((self.sent, self.asked), ([], []))
        self.row = {"ai_paused_until": Decimal(now() - 60)}
        self.reply(say("Haan ji"))
        self.assertEqual(self.sent, ["Haan ji"])

    def test_still_answers_when_the_chat_row_cannot_be_read(self):
        with mock.patch.object(db, "get_conversation", side_effect=RuntimeError("denied")):
            self.reply(say("Haan ji"))
        self.assertEqual(self.sent, ["Haan ji"])

    def test_saves_only_the_details_asked_for_and_keeps_the_old_ones(self):
        self.row = {"ai_details": {"size": "M"}}
        self.reply(call("save_details", city=" Jaipur ", age="30", size=None), say("Noted"))
        self.assertEqual(self.written, [("details", RAVI, {"size": "M", "city": "Jaipur"})])
        self.assertIn('Size: "M"', self.prompt())

    def test_a_tool_that_fails_or_does_not_exist_never_stops_the_reply(self):
        with mock.patch.object(db, "hand_over", side_effect=RuntimeError("down")):
            self.reply(call("hand_over", reason="x", summary="y"), call("delete_all"), say("Team dekhegi"))
        self.assertIn("did not work", self.result(1))
        self.assertIn("no such tool", self.result(2))
        self.assertEqual(self.sent, ["Team dekhegi"])

    def test_has_to_answer_when_the_time_is_up(self):
        with mock.patch.object(settings, "AI_TURN_S", 5):
            self.reply(say("Haan ji"))
        self.assertEqual(self.asked[0]["tool_choice"], "none")


class Products(AgentTest):
    def setUp(self):
        super().setUp()
        self.store = {"shopify_domain": "x.myshopify.com", "access_token": "s"}
        self.catalog = [node(1, "Sold out ring", variant("500.00", stock=False)),
                        node(2, "Silver ring", variant("499.00", "R-1"), variant("599.00", "R-2")),
                        node(3, "Draft ring", variant("100.00"), status="DRAFT"),
                        node(4, "Gold ring", variant("9000.00"))]

    def test_finds_and_sends_products_after_the_text(self):
        self.reply(call("search_products", words="ring", at_most=1000), call("send_products", ids=["p1", "p9"]),
                   say("Yeh dekhiye"), text="ring dikhao")
        found = self.result(1).split("\n")
        self.assertEqual(len(found), 2)
        self.assertIn("id p1: Silver ring | ₹499 - ₹599 | in stock | Silver. Handmade", found[0])
        text, card = self.sent
        self.assertEqual(text, "Yeh dekhiye")
        self.assertIn("Silver ring", card["interactive"]["body"]["text"])
        self.assertNotIn("ask them to send the product code", self.prompt())

    def test_understands_a_price_however_the_ai_writes_it(self):
        for at_most in (1000, 1000.5, "1,000", "₹1000"):
            self.reply(call("search_products", words="ring", at_most=at_most), say("Yeh dekhiye"), text="ring dikhao")
            self.assertNotIn("Gold ring", self.result())
            self.asked.clear()

    def test_tries_any_of_the_words_when_all_of_them_find_nothing(self):
        self.catalog = []
        self.assertEqual(shopify_products.search(self.store, ["silver", "or", "ring"]), [])
        self.assertEqual(self.searched, ["(silver ring) status:active", "(silver OR ring) status:active"])

    def test_off_means_the_store_is_not_used_at_all(self):
        self.config = {**CONFIG, "actions": {}}
        self.reply(say("Haan ji"), text="R-101 hai?")
        self.assertEqual((self.searched, self.tools()), ([], ["open_skill"]))

    def test_a_product_without_a_code_shows_no_code_line(self):
        [gold] = [p for p in shopify_products.search(self.store, ["ring"]) if p["title"] == "Gold ring"]
        self.assertNotIn("Code", shopify_products.plain_text(gold))


class TestChat(AgentTest):
    def try_out(self, *answers, **event):
        self.answers = list(answers)
        return lambda_function.lambda_handler({"source": "repaly.ai_agent_test", "account_id": PNID, "messages": [
            {"from": "customer", "text": "Hi"}, {"from": "agent", "text": "Namaste ji"},
            {"from": "customer", "text": "Return karna hai, Jaipur se"}], **event}, None)

    def test_answers_and_tells_what_it_did_without_writing_or_sending(self):
        self.seller["ai_reply"]["enabled"] = False  # tried out before it is turned on
        got = self.try_out(call("open_skill", name="Return or exchange"), call("save_details", city="Jaipur"),
                           call("hand_over", reason="Return", summary="From Jaipur"), say("Team reply karegi"))
        self.assertEqual(got["reply"], "Team reply karegi")
        self.assertEqual([d["action"] for d in got["did"]], ["open_skill", "save_details", "hand_over"])
        self.assertEqual((self.sent, self.written), ([], []))
        self.assertEqual([m["role"] for m in self.asked[0]["messages"]], 
                         ["system", "user", "assistant", "user", "system"])
        json.dumps(got)

    def test_uses_the_settings_on_the_screen(self):
        self.try_out(say("Hi"), agent={"name": "Asha", "skills": [], "actions": {}})
        self.assertIn("Your name is Asha", self.prompt())

    def test_says_why_it_cannot_answer(self):
        self.seller["ai_reply"], self.config, self.articles = None, None, []
        self.assertIn("knows nothing", self.try_out()["error"])
        self.seller = None
        self.assertIn("not connected", self.try_out()["error"])


if __name__ == "__main__":
    unittest.main()
