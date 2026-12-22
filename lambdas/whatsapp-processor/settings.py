# All configuration in one place. In Lambda set LOG_LEVEL and OPENAI_API_KEY; the rest have safe defaults.
# Each number's WhatsApp token and AI reply details come from its whatsapp_business_account_repository row.

import os

MESSAGES_TABLE = os.environ.get("MESSAGES_TABLE", "wa_messages")                  # every message (in, out, history)
CONVERSATIONS_TABLE = os.environ.get("CONVERSATIONS_TABLE", "wa_conversations")   # one row per chat (inbox)
CONTACTS_TABLE = os.environ.get("CONTACTS_TABLE", "wa_contacts")                  # phone address book
CHANNELS_TABLE = os.environ.get("CHANNELS_TABLE", "wa_channels")                  # one row per connected number
BUSINESS_ACCOUNTS_TABLE = os.environ.get("BUSINESS_ACCOUNTS_TABLE",               # one row per connected number,
                                         "whatsapp_business_account_repository")  # id = phone_number_id, written by
                                                                                  # repaly-backend: access_token,
                                                                                  # token_status, ai_reply
SHOPIFY_CONNECTIONS_TABLE = os.environ.get("SHOPIFY_CONNECTIONS_TABLE",           # one row per number with a Shopify
                                           "whatsapp_shopify_connection_repository")  # store, written by
                                                                                  # repaly-backend: shopify_domain,
                                                                                  # access_token, token_status
AI_AGENTS_TABLE = os.environ.get("AI_AGENTS_TABLE", "whatsapp_ai_agents")         # the agent of each number and what it
                                                                                  # knows, written by repaly-backend
CHATBOT_SHEETS_TABLE = os.environ.get("CHATBOT_SHEETS_TABLE", "whatsapp_chatbot_sheets")  # sheets shared with the
                                                                                  # AI, written by repaly-backend

MESSAGES_BY_CONV_INDEX = "by_conv"     # wa_messages: conv_key + ts
CHANNELS_BY_WABA_INDEX = "by_waba"     # wa_channels: waba_id

MAX_ATTEMPTS = int(os.environ.get("MAX_ATTEMPTS", "3"))  # after this many failed tries, stop all processing
LOG_LEVEL = os.environ.get("LOG_LEVEL", "INFO").upper()  # INFO | DEBUG
TIME_GUARD_MS = 120_000                                   # stop picking new records when less than 120 s are left
                                                          # (one customer message: history query + Shopify + the AI,
                                                          # AI_TURN_S at most, + sending ~110 s)
PREVIEW_CHARS = 200                                       # inbox preview length

# chat history in CloudWatch (chat_log.py)
CHAT_LOG_GROUP = os.environ.get("AWS_LAMBDA_LOG_GROUP_NAME", "/aws/lambda/whatsapp_processor")  # set by Lambda
HISTORY_DAYS = int(os.environ.get("HISTORY_DAYS", "7"))  # how far back the printed chat goes
HISTORY_QUERY_TIMEOUT_S = 8                               # give up on the query after this (stays under TIME_GUARD_MS)
HISTORY_CACHE_S = 60                                      # reuse one chat's query result this long (bursts in a batch)
HISTORY_MAX_LINES = 10_000                                # Logs Insights returns at most 10,000 rows per query
RECENT_KEEP_S = 300                                       # keep just-written lines in memory (CloudWatch shows them late)

# AI reply to customer messages (ai_reply.py) and sending it on WhatsApp (whatsapp_api.py)
AI_REPLY_PRINT_ONLY = os.environ.get("AI_REPLY_PRINT_ONLY", "true").strip().lower() != "false"  # True = only print
                                                          # (+ saved as an "ai (not sent)" draft in the chat history)
OPENAI_API_KEY = os.environ.get("OPENAI_API_KEY", "")
OPENAI_MODEL = os.environ.get("OPENAI_MODEL", "gpt-4.1-mini")
OPENAI_TIMEOUT_S = 15                                     # no answer in this time -> no reply for this message
AI_MAX_HISTORY = 40                                       # only the last 40 chat messages go to the AI (smaller prompt)
AI_MAX_REPLY_TOKENS = 400
AI_FIELD_MAX_CHARS = 1000                                 # a longer seller field (ai_reply map) is searched instead
AI_TOOL_ROUNDS = 4                                        # times the AI may use tools before it has to answer
AI_TURN_S = 45                                            # ... and how long all of that may take
AI_TEST_TURN_S = 22                                       # the same for a test chat: API Gateway waits 29 s
OWNER_ACTIVE_MINUTES = int(os.environ.get("OWNER_ACTIVE_MINUTES", "30"))  # owner replied from the phone app this
                                                                          # recently -> AI stays quiet (0 = off)
GRAPH_API_VERSION = os.environ.get("GRAPH_API_VERSION", "v23.0")
WHATSAPP_TIMEOUT_S = 10
WHATSAPP_TEXT_MAX = 4096                                  # WhatsApp's limit for one text message

# products from the seller's Shopify store, by product code (shopify_products.py)
SHOPIFY_API_VERSION = os.environ.get("SHOPIFY_API_VERSION", "2026-01")  # same version as repaly-backend
SHOPIFY_TIMEOUT_S = 5                                     # no answer in this time -> normal AI reply
MAX_PRODUCT_CODES = 3                                     # codes looked up for one customer message
MAX_PRODUCTS = 3                                          # products sent for one customer message
CODE_CHECK_TIMEOUT_S = 8                                  # AI check "is 518 a code or a price?"

# sheets the seller shares with the AI (sheets.py)
SHEET_MAX_AGE_H = 48                                      # a sheet not read for this long is not used any more
SHEETS_IN_MEMORY = 4                                      # big sheets kept between messages, at most 1 MB each
SHEET_PROMPT_CHARS = 6000                                 # rows put into the prompt as they are; more -> search
SHEET_ROW_CHARS = 1200                                    # one row in the prompt
SHEET_RESULTS = 10                                        # rows answered to one search
SHEET_RESULT_CHARS = 6000

# the seller's AI agent (agent.py, knowledge.py)
KNOWLEDGE_PROMPT_CHARS = 6000                             # all of it goes into the prompt; more -> search
KNOWLEDGE_PASSAGE_CHARS = 900
KNOWLEDGE_RESULTS = 6                                     # passages answered to one search
KNOWLEDGE_RESULT_CHARS = 5000
HAND_OVER_HOURS = 12                                      # the AI stays quiet this long after it gave a chat to a person
PRODUCT_RESULTS = 8                                       # products answered to one search
