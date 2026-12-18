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

## 8. Sheet workflows (order updates from a sheet)

Intent: the number follows a spreadsheet by its **public link**. The backend reads
it again every few minutes; when a row is new, or the value in its status column
changes, the customer in that row gets the template set for that status.

All routes are under `/whatsapp/:accountId/sheet-workflows`.

**Links that work:** a Google Sheet shared with "Anyone with the link" (the tab in
the link is the one read), or a link that downloads an `.xlsx` or `.csv` file.
The first row names the columns. Limits: 10,000 rows, 60 columns, 3 MB, and 10
sheets per number.

### Screens

1. **Connect:** paste the link → `preview` → show the columns → the seller picks
   the key column (different on every row, e.g. Order ID), the phone column, the
   name column (optional) and the status column → adds one rule per status → `create`.
2. **A rule:** a status value, an approved template (`GET :accountId/templates`),
   and what fills each `{{variable}}` of its body: text with `{{row.<column>}}`
   and `{{contact.name}}` in it.
3. **List / detail:** the last check, `lastError` in red as it is, pause/resume,
   "check now", "skip changes", the sent messages, delete.

### Routes

| Route | Body | Does |
|---|---|---|
| `POST /preview` | `{ url }` | Reads the link, saves nothing |
| `POST /` | see below | Creates it. Rows already in the sheet are only remembered: nothing is sent for them |
| `GET /`, `GET /:workflowId` | | `{ workflows }` / `{ workflow }` |
| `PUT /:workflowId` | any of `name, phoneColumn, nameColumn, statusColumn, rules, sendForNewRows, checkEveryMinutes, paused` | The link and the key column cannot change |
| `POST /:workflowId/check` | | Reads the sheet now; answers `{ workflow, sends: { sent, failed, waiting } }` |
| `POST /:workflowId/skip-changes` | | Remembers the sheet as it is, sends nothing (after a bulk edit: pause → edit → this → resume) |
| `POST /:workflowId/test` | `{ rowKey }` or `{ row: { column: value } }` | What that row would be sent. Sends nothing |
| `GET /:workflowId/sends?limit=&cursor=` | | The messages, newest first |
| `DELETE /:workflowId` | | |

```jsonc
// POST /preview → 201
{ "success": true, "source": "google_sheets", "columns": ["Order ID", "Customer", "Phone", "Status"],
  "rowCount": 240, "rows": [{ "Order ID": "#1001", "Customer": "Ravi", "Phone": "9876543210", "Status": "Shipped" }] }

// POST / request
{
  "name": "Orders",
  "url": "https://docs.google.com/spreadsheets/d/.../edit?gid=0",
  "keyColumn": "Order ID",
  "phoneColumn": "Phone",
  "nameColumn": "Customer",          // optional
  "statusColumn": "Status",
  "sendForNewRows": true,            // optional, default true: a new row whose status has a rule is messaged too
  "checkEveryMinutes": 15,           // optional, 5 to 1440
  "rules": [
    { "status": "Shipped", "templateName": "order_shipped", "language": "en",
      "variables": { "1": "{{contact.name}}", "2": "{{row.Order ID}}" } },
    { "status": "Delivered", "templateName": "order_delivered", "language": "en" }
  ]
}

// a workflow, as every route returns it
{
  "id": "5b0c…", "name": "Orders", "url": "…", "source": "google_sheets",
  "columns": ["Order ID", "Customer", "Phone", "Status"],
  "keyColumn": "Order ID", "phoneColumn": "Phone", "nameColumn": "Customer", "statusColumn": "Status",
  "rules": [{ "status": "Shipped", "templateName": "order_shipped", "language": "en", "variables": { "1": "…", "2": "…" } }],
  "sendForNewRows": true, "checkEveryMinutes": 15, "paused": false,
  "lastCheckedAt": "2026-12-18T10:00:00.000Z", "nextCheckAt": "2026-12-18T10:15:00.000Z",
  "lastResult": { "rows": 240, "added": 1, "changed": 3, "queued": 4,
                  "withoutKey": 0, "repeatedKey": 0, "withoutPhone": 2 },
  "lastError": null,                 // why the last read failed, in words to show; the sheet is paused after 20 in a row
  "createdAt": "…"
}

// GET /:workflowId/sends
{ "success": true, "nextCursor": "eyJ…",   // null on the last page
  "sends": [{ "id": "#1001#2", "rowKey": "#1001", "to": "919876543210", "contactName": "Ravi",
              "status": "Shipped", "templateName": "order_shipped", "language": "en",
              "state": "sent",              // pending | sending | sent | delivered | read | failed
              "error": null,                // why, when failed: show it as it is
              "messageId": "wamid.HBg…", "createdAt": "…", "sentAt": "…" }] }

// POST /:workflowId/test
{ "success": true, "matched": true, "status": "Shipped", "to": "919876543210",
  "templateName": "order_shipped", "language": "en",
  "variables": { "1": "Ravi", "2": "#1001" }, "emptyVariables": [],
  "preview": "Hi Ravi, order #1001 is on its way." }
// or { "success": true, "matched": false, "reason": "No rule is set for the status \"Packed\"." }
```

Things to know:

- Status values are matched without regard to case or spaces around ("shipped " = "Shipped").
- Only a change of the **status** column sends a message. Edits to other columns do not.
- A template may have any number of variables in its body. Variables in the header
  or buttons, and photo, video or document headers, are refused when the rule is saved.
- Rows with nothing in the key column, a key an earlier row has, or no usable phone
  number are left out and counted in `lastResult`. A 10-digit number is taken as Indian (+91).
- A send whose variable comes out empty for its row is saved as `failed` with the reason.
  A message that could not go out within 24 hours is dropped, not sent late.
- `sent` only means Meta took the message. What Meta reports afterwards shows in the
  same `state`: `delivered`, `read`, or `failed` with Meta's reason in `error` (for
  example billing that is not set up). It arrives a few seconds after the send, so
  fetch the sends again shortly after a check. The `sends` counts of `check` are from
  before that.
- Errors: `400` with a `message` to show as it is (unreadable link, missing column,
  template not approved, sheet being read right now) · `404` no such workflow.

---

## Error shape

| Status | Meaning |
|---|---|
| `400` | not connected, bad input, template not found/unapproved |
| `401/403` | not your account |
| `502` | Meta API error — `{ "message": "...", "details": {...} }` |
| `500` | unexpected |
