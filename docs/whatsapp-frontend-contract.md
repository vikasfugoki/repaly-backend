# WhatsApp Accounts — Frontend Contract

WhatsApp is now a **standalone connected account**, exactly like a Facebook Page.
It is owned by the logged-in user and has **no link to any Instagram account**.

- `:accountId` in every route below = **WhatsApp `phone_number_id`**.
- One account row per phone number. A WABA with 3 numbers → 3 accounts.
- All routes require the normal JWT auth header. Access tokens are never returned.

> **Breaking change:** the old Instagram-linked routes (`/instagram/:accountId/whatsapp/connection`,
> `/instagram/whatsapp/:accountId/templates`, …) and the `platformName: "whatsapp"`
> branch of `POST /exchange-code` have been **removed**. Use only the routes below.
> Anyone previously connected must re-connect through `POST /whatsapp/accounts/connect`.

---

## 1. Connect

`POST /whatsapp/accounts/connect`

Intent: finish Meta Embedded Signup. Send the popup's `code` (plus `waba_id` /
`phone_number_id` if Meta gave them). Backend exchanges the code, gets a
long-lived token, discovers every phone number on the WABA, saves them, and
subscribes to webhooks. For coexistence numbers (Embedded Signup run with
`featureType: "whatsapp_business_app_onboarding"`) it also starts the contacts +
chat-history sync from the WhatsApp Business app.

```jsonc
// request
{ "code": "AQD...", "waba_id": "10987...", "phone_number_id": "12345..." }  // waba_id + phone_number_id optional

// response 200
{
  "success": true,
  "count": 1,
  "accounts": [
    { "id": "1234567890", "waba_id": "10987654321",
      "display_phone_number": "+91 98765 43210",
      "verified_name": "Repaly", "business_name": "Repaly Business",
      "is_coexistence": false }
  ]
}
```

Errors: `400` expired/invalid code or no WABA selected · `502` Meta unreachable.

---

## 2. List accounts — via the shared accounts API

`GET /account`  ← **no dedicated WhatsApp listing endpoint**

Intent: WhatsApp accounts come back in the same unified list as Instagram
accounts. Switch on `platformName` to render each row.

```jsonc
// response 200 — mixed array
[
  { "platformName": "instagram", "id": "17841400000", "username": "repaly.app",
    "name": "Repaly", "profile_picture_url": "https://...", "media_count": 42, "...": "..." },

  { "platformName": "whatsapp",
    "id": "1234567890",                    // phone_number_id — use as :accountId
    "name": "Repaly Business",             // WABA / business name
    "username": "+91 98765 43210",         // display phone number
    "profile_picture_url": null,           // WhatsApp has none — render an icon
    "user_id": "influex-user-id",
    "created_time": "2026-08-07T10:00:00.000Z",
    "updated_time": "2026-08-07T10:00:00.000Z",
    "waba_id": "10987654321",
    "display_phone_number": "+91 98765 43210",
    "verified_name": "Repaly",
    "business_name": "Repaly Business",
    "quality_rating": "GREEN",
    "code_verification_status": "VERIFIED",
    "is_registered": false,                // false => run /register before sending
    "is_coexistence": false,               // true => also in the WhatsApp Business app: hide /register,
                                           //         re-connect with the coexistence signup flow
    "token_status": "active",
    "needs_reconnect": false,              // true => prompt re-connect
    "connected_at": "2026-08-07T10:00:00.000Z" }
]
```

`name` / `username` / `profile_picture_url` / timestamps are mirrored onto the
WhatsApp entries deliberately, so a generic account-row component works for both
platforms without special-casing.

---

## 3. Single account

`GET /whatsapp/:accountId` — same object shape as one list item. `400` if not connected.

---

## 4. Disconnect

`DELETE /whatsapp/:accountId/disconnect`

Intent: remove one number. Webhooks are unsubscribed from the WABA only when its
**last** number is disconnected.

```jsonc
{ "success": true, "connected": false, "message": "WhatsApp disconnected successfully" }
```

---

## 5. Register number for sending

`POST /whatsapp/:accountId/register`

Intent: one-time Cloud API registration (2-step PIN). Required before sending if
`is_registered` is `false`.

```jsonc
// request
{ "pin": "123456" }
// response
{ "success": true }
```

Errors: `400` for coexistence numbers (already registered by Meta — never offer
this) · `502` with Meta's message (e.g. already registered / wrong PIN).

---

## 5a. Saved contacts

`GET /whatsapp/:accountId/contacts`

Intent: the "Contacts" button. Returns every contact saved in the number's
WhatsApp Business app address book, in one response (no pagination), sorted by
name. Only saved contacts — people who merely messaged the number are not
included. Read from our DB, which the webhook pipeline keeps up to date as
contacts are added/removed in the app, so calling it again always gives the
latest list.

```jsonc
// response 200
{
  "success": true,
  "count": 2,
  "is_coexistence": true,
  "contacts": [
    { "phone": "918888822222", "full_name": "Priya", "first_name": "Priya" },
    { "phone": "919999911111", "full_name": "Rahul Sharma", "first_name": "Rahul" }
  ]
}
```

- `phone` is digits only with country code — use it as-is for `to` when sending.
- Display name: `full_name` → `first_name` → `phone` (names can be `null`).
- Empty `contacts`:
  - `is_coexistence: false` → number is not on the WhatsApp Business app, so
    saved contacts are not available for it.
  - `is_coexistence: true` → Meta is still syncing (takes a few minutes after
    connect); show "syncing, try again shortly".

Errors: `400` not connected · `401/403` not your account · `500` unexpected.

---

## 6. Templates

All template data is read **live from Meta** — nothing is cached backend-side.

| Route | Intent |
|---|---|
| `GET /whatsapp/:accountId/templates` | list all templates on the WABA |
| `GET /whatsapp/:accountId/templates/:templateId` | one template's full detail |
| `POST /whatsapp/:accountId/templates` | submit a new template for Meta approval |
| `DELETE /whatsapp/:accountId/templates/:templateId?name=<template_name>` | delete (`name` query param is **required**) |

```jsonc
// GET list → 200
{ "success": true, "templates": [
  { "id": "...", "name": "order_update", "language": "en_US", "status": "APPROVED",
    "category": "UTILITY", "components": [...], "rejected_reason": null }
]}

// POST body (passed straight to Meta)
{ "name": "order_update", "language": "en_US", "category": "UTILITY",
  "components": [{ "type": "BODY", "text": "Hi {{1}}, your order shipped." }] }
// → { "success": true, "template": { "id": "...", "status": "PENDING", "category": "UTILITY" } }
```

---

## 7. Send a template

`POST /whatsapp/:accountId/templates/send`

Intent: send an approved template. The backend verifies with Meta that the
template exists, matches the language, and is `APPROVED` before sending.

```jsonc
// request
{
  "to": "919876543210",           // E.164, no '+' needed
  "templateName": "order_update",
  "language": "en_US",
  "components": [                  // optional, only if the template has variables
    { "type": "body", "parameters": [{ "type": "text", "text": "Akshat" }] }
  ]
}

// response 200
{ "success": true, "message_id": "wamid.HBg...", "to": "919876543210" }
```

Errors: `400` template not found / not approved / missing `to` · `502` Meta rejected the send (message + `details` included).

---

## 8. Sheets (messages and the AI chatbot, from a spreadsheet)

Intent: the number follows a spreadsheet by its **public link**. The backend reads
it again every few minutes. One connected sheet can do either of these, or both:

- **send messages** (`rules`): when something happens to a row, a template goes out;
- **inform the AI chatbot** (`chatbot`): the chatbot answers customers from it.

All routes are under `/whatsapp/:accountId/sheet-workflows`.

**Links that work:** a Google Sheet shared with "Anyone with the link" (the tab in
the link is the one read), or a link that downloads an `.xlsx` or `.csv` file.
The first row names the columns. Limits: 10,000 rows, 60 columns, 3 MB, and 10
sheets per number.

### Screens

1. **Connect:** paste the link → `preview` → show the columns → ask what the sheet is
   for: send messages, inform the chatbot, or both.
2. **Messages:** the key column (different on every row, e.g. Order ID), the phone
   column, the name column (optional), the status column (only for a rule about a
   status) → add rules.
3. **A rule:** *when* (trigger) → *only if* (conditions, optional) → *send* (template and
   what fills it) → *to* (the customer or a team number) → *wait* (delay, optional).
4. **Chatbot:** who may be told what is in a row, which columns, and what the sheet is.
   Show `warnings` after saving. The chatbot only answers when AI reply is on
   (`GET :accountId/ai-reply`), so link there when it is off.
5. **List / detail:** the last check, `lastError` in red as it is, pause/resume,
   "check now", "skip changes", the messages, delete.

### Routes

| Route | Body | Does |
|---|---|---|
| `POST /preview` | `{ url }` | Reads the link, saves nothing |
| `POST /` | see below | Creates it. Rows already in the sheet are only remembered: nothing is sent for them. Answers `{ workflow, warnings }` |
| `GET /`, `GET /:workflowId` | | `{ workflows }` / `{ workflow }` |
| `PUT /:workflowId` | any of the fields of create except `url`, and `paused` | `rules` replaces every rule, `chatbot: null` stops sharing. `keyColumn` can be set when there is none, not changed. Answers `{ workflow, warnings }` |
| `POST /:workflowId/check` | | Reads the sheet now; answers `{ workflow, sends: { sent, failed, waiting } }` |
| `POST /:workflowId/skip-changes` | | Remembers the sheet as it is, sends nothing (after a bulk edit: pause → edit → this → resume) |
| `POST /:workflowId/test` | `{ rowKey }` or `{ row: { column: value } }`, and `ruleId` for one rule | What that row would be sent. Sends nothing |
| `GET /:workflowId/sends?limit=&cursor=` | | The messages, newest first |
| `GET /:workflowId/chatbot?phone=` | | What the chatbot has of the sheet |
| `DELETE /:workflowId` | | |

```jsonc
// POST /preview → 201
{ "success": true, "source": "google_sheets", "columns": ["Order ID", "Customer", "Phone", "Status"],
  "rowCount": 240, "rows": [{ "Order ID": "#1001", "Customer": "Ravi", "Phone": "9876543210", "Status": "Shipped" }] }

// POST / request
{
  "name": "Orders",
  "url": "https://docs.google.com/spreadsheets/d/.../edit?gid=0",
  "keyColumn": "Order ID",           // required with rules
  "phoneColumn": "Phone",            // required to message customers, and for shareWith "row_customer"
  "nameColumn": "Customer",          // optional
  "statusColumn": "Status",          // required for a rule about a status
  "sendForNewRows": true,            // optional, default true: a new row counts as a change for status and column rules
  "sendBetween": { "from": "09:00", "to": "21:00" },  // optional: other messages wait for these hours (Indian time)
  "checkEveryMinutes": 15,           // optional, 5 to 1440
  "rules": [ /* up to 20, see "A rule" */ ],
  "chatbot": null                    // or see "The chatbot". Without rules this is required
}
```

### A rule

```jsonc
{
  "id": "a1b2c3d4",                  // from the backend. Send it back on PUT; leave it out for a new rule
  "when": { "type": "status", "status": "Shipped" },
  "conditions": [{ "column": "Amount", "is": "greater_than", "value": "1000" }],  // optional, up to 5, all must hold
  "delayMinutes": 0,                 // optional, up to 43200 (30 days). Not with a date
  "oncePerRow": false,               // optional: at most one message per row from this rule
  "sendTo": "customer",              // or a phone number of the team, e.g. "+919876543210"
  "templateName": "order_shipped", "language": "en",
  "variables": { "1": "{{contact.name}}", "2": "{{row.Order ID}}" },
  "header": "{{row.Photo}}",         // only when the template's header has a photo (an https link) or a variable
  "buttons": { "0": "{{row.Tracking Link}}" }  // only for buttons with a variable, or a coupon code; by position from 0
}
```

`when` is one of:

| `when` | Sends when |
|---|---|
| `{ "type": "status", "status": "Shipped" }` | the status column becomes this. `"status": "Shipped"` on the rule itself also still works |
| `{ "type": "new_row" }` | a row is added |
| `{ "type": "column_filled", "column": "Tracking Link" }` | the column was empty and gets a value |
| `{ "type": "column_changed", "column": "Delivery Date" }` | the column gets another value (clearing it does not count) |
| `{ "type": "date", "column": "Due Date", "days": -2, "at": "10:00", "everyYear": false }` | `days` after the date in the column, before it when negative, at that time in India. `everyYear` for birthdays |

`is` in a condition: `equals`, `not_equals`, `contains`, `not_contains`, `greater_than`,
`less_than`, `empty`, `not_empty` (the last two have no `value`). Case does not matter.

What fills a variable, the header or a button is text with `{{row.<column>}}` and
`{{contact.name}}` in it. A button may get the whole link: the part the template already
has is taken off.

Ideas to offer as presets: order confirmed (`new_row`), tracking link (`column_filled`),
review request (status Delivered, delay 2 days), payment reminder (`date`, −2 days, if
Paid is not Yes), COD confirmation (`new_row`, if Payment equals COD), birthday
(`date`, every year), team alert (status Cancelled, `sendTo` a team number).

### The chatbot

```jsonc
"chatbot": {
  "shareWith": "row_customer",       // or "everyone"
  "columns": ["Order ID", "Status", "Courier"],  // 1 to 25. The chatbot never sees any other column
  "about": "Orders of our customers" // optional, up to 200 characters. Helps the AI know when to use it
}
```

- **`row_customer`** — for orders, bookings, dues. A customer is only told the rows that
  have the number they write from. Needs `phoneColumn`. The last 20 rows per customer.
- **`everyone`** — for products, prices, shops, questions and answers. Anyone may be told
  every row. At most 5,000 rows (about 1 MB); `leftOut` says how many did not fit.

Suggested words for the choice: "Each customer sees only their own rows" / "Anyone can
ask about any row". Before saving `everyone`, list the chosen columns once more.

```jsonc
// GET /:workflowId/chatbot?phone=9876543210   ("What does the chatbot know about this customer?")
{ "success": true, "shared": true, "shareWith": "row_customer", "columns": ["Order ID", "Status"],
  "rowCount": 240, "checkedAt": "…", "rows": [{ "Order ID": "#1001", "Status": "Shipped" }] }
// "everyone": no phone needed, the first 5 rows. Nothing shared, or paused: { "success": true, "shared": false }
```

### A workflow, as every route returns it

```jsonc
{
  "id": "5b0c…", "name": "Orders", "url": "…", "source": "google_sheets",
  "columns": ["Order ID", "Customer", "Phone", "Status"],
  "keyColumn": "Order ID", "phoneColumn": "Phone", "nameColumn": "Customer", "statusColumn": "Status",  // any may be null
  "rules": [{ "id": "a1b2c3d4", "when": { "type": "status", "status": "Shipped" },
              "status": "Shipped",   // null when the rule is not about a status
              "conditions": [], "delayMinutes": 0, "oncePerRow": false, "sendTo": "customer",
              "templateName": "order_shipped", "language": "en", "variables": { "1": "…", "2": "…" },
              "header": null, "buttons": {} }],
  "sendForNewRows": true, "sendBetween": null, "checkEveryMinutes": 15, "paused": false,
  "chatbot": { "shareWith": "row_customer", "columns": ["Order ID", "Status"], "about": null,
               "rows": 238, "leftOut": 2,   // leftOut: no usable phone number, or over the limit
               "error": null },             // show as it is. null when the sheet is not shared
  "lastCheckedAt": "2026-12-18T10:00:00.000Z", "nextCheckAt": "2026-12-18T10:15:00.000Z",
  "lastResult": { "rows": 240, "added": 1, "changed": 3, "queued": 4,
                  "withoutKey": 0, "repeatedKey": 0, "withoutPhone": 2 },
  "lastError": null,                 // why the last read failed, in words to show; the sheet is paused after 20 in a row
  "createdAt": "…"
}

// GET /:workflowId/sends
{ "success": true, "nextCursor": "eyJ…",   // null on the last page
  "sends": [{ "id": "#1001#2#a1b2c3d4", "ruleId": "a1b2c3d4", "rowKey": "#1001",
              "to": "919876543210", "contactName": "Ravi",
              "status": "Shipped",          // of the row; "" without a status column
              "templateName": "order_shipped", "language": "en",
              "state": "sent",              // scheduled | pending | sending | sent | delivered | read | failed | cancelled
              "error": null,                // why, when failed or cancelled: show it as it is
              "messageId": "wamid.HBg…", "createdAt": "…",
              "sendAt": null,               // when its delay is over
              "sentAt": "…" }] }

// POST /:workflowId/test: every rule is tried as if what it waits for just happened
{ "success": true, "matched": true,
  "ruleId": "a1b2c3d4", "status": "Shipped", "to": "919876543210",   // the first rule that fits
  "templateName": "order_shipped", "language": "en",
  "variables": { "1": "Ravi", "2": "#1001" }, "emptyVariables": [],
  "problem": null,                          // why Meta would refuse it, e.g. a photo that is no link
  "preview": "Hi Ravi, order #1001 is on its way.",
  "results": [{ "ruleId": "…", "matches": false, "reason": "Amount is not more than 1000", /* and the fields above */ }] }
// or { "success": true, "matched": false, "reason": "No rule is set for the status \"Packed\".", "results": [...] }
```

Things to know:

- Status values are matched without regard to case or spaces around ("shipped " = "Shipped").
- One change can fit several rules; each sends its message.
- A column just added to the sheet can be used after the next read: call `check` first.
- Only the status and the columns a rule waits for send a message. Edits to other columns do not.
- **Delay:** the message is `scheduled` until `sendAt`. Then it goes out with what the row
  says by then, or is `cancelled` when the row no longer fits: another status, a condition
  that no longer holds, the row or the rule gone.
- **Dates** may be written `2026-12-25`, `25/12/2026`, `25 Dec 2026` or `Dec 25, 2026`. A rule
  does not send for a moment before it was made, or more than a day late.
- Messages go out at the first check after their moment, so within about 5 minutes of a date
  or a delay, and within `checkEveryMinutes` plus 5 of a change. The chatbot is as far behind.
- Rows with nothing in the key column, a key an earlier row has, or no usable phone
  number are left out and counted in `lastResult`. A 10-digit number is taken as Indian (+91).
- A send whose variable comes out empty for its row is saved as `failed` with the reason.
  A message that could not go out within 24 hours is dropped, not sent late.
- Video and document headers, and carousels, are refused when the rule is saved.
- `sent` only means Meta took the message. What Meta reports afterwards shows in the
  same `state`: `delivered`, `read`, or `failed` with Meta's reason in `error` (for
  example billing that is not set up). It arrives a few seconds after the send, so
  fetch the sends again shortly after a check. The `sends` counts of `check` are from
  before that.
- Pausing or deleting a sheet, or `chatbot: null`, takes it away from the chatbot at once.
- Errors: `400` with a `message` to show as it is (unreadable link, missing column,
  template not approved, sheet being read right now) · `404` no such workflow.

---

## 9. AI agent

Intent: how the AI answers customers of this number. It has four parts: how it talks
(`instructions`), what it knows (articles, plus the short business details of
`/ai-reply` and shared sheets), its `skills` (steps for one kind of chat, opened only
when they fit), and its `actions` (what it may do besides answering).

| Route | Intent |
|---|---|
| `GET /whatsapp/:accountId/ai-agent` | everything for the page, with `limits` and `skill_presets` |
| `PUT /whatsapp/:accountId/ai-agent` | save `{ "agent": {...} }`, turn the AI on or off with `{ "enabled": true }`, or both. Returns what GET does |
| `POST /whatsapp/:accountId/ai-agent/articles` | add `{ "title", "text" }` |
| `GET` / `PUT` / `DELETE /whatsapp/:accountId/ai-agent/articles/:id` | one article. Only this GET has the `text` |
| `POST /whatsapp/:accountId/ai-agent/test` | a pretend chat. Nothing is saved or sent |
| `GET /whatsapp/:accountId/ai-agent/chats` | chats given to a person and saved customer details |
| `POST /whatsapp/:accountId/ai-agent/chats/:customerPhone/resume` | give a chat back to the AI |

```jsonc
// agent, in GET and PUT. `saved: false` in GET: these are the defaults
{ "name": "Riya",
  "instructions": "Be warm, use ji.",
  "skills": [{ "id": "…",                 // leave out for a new skill
               "name": "Return or exchange",
               "when": "The customer wants to return something",  // the AI decides by this
               "steps": "1. Ask for the order number…", "on": true }],
  "actions": {
    "hand_over": { "on": true, "when": "", "pause_hours": 12 },   // 1 to 72
    "save_details": { "on": true, "when": "",
                      "fields": [{ "key": "city", "label": "City", "about": "" }] },  // key: from the backend, send it back
    "products": { "on": true, "when": "" } } }                    // needs a Shopify store (`has_store`)

// POST /test: the chat so far, ending with the customer. `agent` (optional): the settings on the screen, not saved yet
{ "messages": [{ "from": "customer", "text": "Return karna hai" }], "agent": {…} }
// → 200. `did`: what it used, in order
{ "success": true, "reply": "Order number bata dijiye?", "products": [],
  "did": [{ "action": "open_skill", "name": "Return or exchange" }] }

// GET /chats → waiting ones first. Times in unix seconds
{ "success": true, "chats": [{ "customer_phone": "919876543210", "name": "Priya", "waiting": true,
  "paused_until": 1797700000, "last_message_at": 1797690000,
  "hand_over": { "reason": "Return", "summary": "Wants to return #1042…", "at": 1797690000 },
  "details": [{ "key": "city", "label": "City", "value": "Jaipur" }] }] }
```

- `did` actions: `search_knowledge` (`words`), `open_skill` (`name`), `hand_over` (`reason`, `summary`),
  `save_details` (`details`), `search_products` (`words`), `send_products` (`products`). Ignore ones you don't know.
- While a chat is `waiting`, the AI is quiet in it, until `paused_until` or `resume`.
- Disconnecting the number deletes its agent and articles.
- Errors: `400` with a `message` to show as it is · `404` no such article or chat · `502` the AI could not answer a test.

---

## Error shape

| Status | Meaning |
|---|---|
| `400` | not connected, bad input, template not found/unapproved |
| `401/403` | not your account |
| `502` | Meta API error — `{ "message": "...", "details": {...} }` |
| `500` | unexpected |
