# Krionix 2.3.7-meta.7: fixes for the Meta Cloud API channel

Base: `krionix/calling-2.3.7` (`2.3.7-meta.6-rc1`). Branch `krionix/meta-fixes-2.3.7`.

Image (Docker Hub, linux/amd64), git tag `2.3.7-meta.7-rc1` → `82aa6b83`:

```
docker.io/c4rlosmor4n/evolution-api:2.3.7-meta.7-rc1@sha256:588fa1256bd38134e96609464657358bd9b6cee3b2c25ed24367cb3ad246caa7
```
Only the Meta channel (`WHATSAPP-BUSINESS`) changes. **Nothing that already exists changes: no field, route or event is removed
or renamed.** Everything here is additive.

## Changes

| # | Before | Now |
|---|---|---|
| 1 | Several shared contacts threw (`message.map` on an object) and the message was lost. A contact without `phones` also threw | 1 contact → `contactMessage` (as before). Several → `contactsArrayMessage {displayName, contacts:[{displayName, vcard}]}`. A contact without phones → vCard without a `TEL` line |
| 2 | `template/find` returned only the first page (25) and `undefined` on a Meta error | Follows `paging.cursors.after` (100 per page, up to 50 pages) and returns the same flat array. A Meta error → HTTP 400 with the Meta details. If the page limit is reached → error, never a partial list |
| 3 | A status without `recipient_id` used `this.phoneNumber`, which is shared between webhooks, so it could land in another client's chat | `recipient_id` → `recipient_user_id` (`<BSUID>@bsuid`) → the chat of the stored message. If none applies, the status is sent without `remoteJid` and is not stored |
| 4 | An error inside a message was logged as a full object | Errors are caught per message and per status. The log line has only the id and type |
| 5 | `unsupported` and `order` were dropped | Forwarded via `messages.upsert` with `messageType: "unsupportedMessage"` and `message.unsupportedMessage.type`. `system` and `request_welcome` are still not forwarded |
| 6 | A message without `from` (user with a username/BSUID) threw in `createJid(undefined)` and was lost silently | See BSUID below |
| 7 | — | `markMessageAsRead` accepts `typingIndicator: true` (optional) |

**The response when Meta rejects a send does not change:** it stays 201 with the Meta body (`message`, `type`, `code`,
`error_subcode`, `error_data`, `fbtrace_id`) and no `key`. A test covers it.

## BSUID (business-scoped user IDs)

New variable `WA_BUSINESS_BSUID_ENABLED`, default `false`.

- **Off:** a message without a phone number is not processed and logs
  `Cloud API message without phone number skipped (WA_BUSINESS_BSUID_ENABLED=false): id=<wamid> type=<type>`, so it can be counted.
- **On:** `key.remoteJid = "<BSUID>@bsuid"`, plus `fromUserId` and `username`.
- **Always, whatever the variable:** if Meta sends `from_user_id`, `messages.upsert` includes `fromUserId`, even when the phone number
  is present. Use it to recognise the same client later.
- **Sending:** if `number` is a BSUID (`US.123…`, `US.ENT.123…`, with or without `@bsuid`), the request goes with
  `recipient` instead of `to`, without touching letters or the period. A phone number goes with `to` as before.
- Authentication templates do not accept BSUIDs. Meta returns `131062`, and that error comes back as-is with 201.

## Example webhooks (fictitious data)

`messages.upsert`, client without a phone number (`WA_BUSINESS_BSUID_ENABLED=true`):
```json
{
  "key": { "id": "wamid.HBgLMTU1NTAwMDAwMDEVAgASGBQzQUY1", "remoteJid": "US.13491208655302741918@bsuid", "fromMe": false },
  "pushName": "Pablo",
  "message": { "conversation": "Hola" },
  "messageType": "conversation",
  "messageTimestamp": 1766400000,
  "source": "unknown",
  "instanceId": "00000000-0000-0000-0000-000000000000",
  "fromUserId": "US.13491208655302741918",
  "username": "@pablomorales"
}
```

`messages.upsert`, client with a phone number (`fromUserId` is added):
```json
{
  "key": { "id": "wamid.HBgLMTU1NTAwMDAwMDEVAgASGBQzQUY2", "remoteJid": "15550000001@s.whatsapp.net", "fromMe": false },
  "pushName": "Ana",
  "message": { "conversation": "Hola" },
  "messageType": "conversation",
  "messageTimestamp": 1766400000,
  "source": "unknown",
  "instanceId": "00000000-0000-0000-0000-000000000000",
  "fromUserId": "US.13491208655302741918"
}
```

`messages.upsert`, unsupported type (`unsupported` or `order`):
```json
{
  "key": { "id": "wamid.HBgLMTU1NTAwMDAwMDEVAgASGBQzQUY3", "remoteJid": "15550000001@s.whatsapp.net", "fromMe": false },
  "pushName": "Ana",
  "message": { "unsupportedMessage": { "type": "unsupported" } },
  "messageType": "unsupportedMessage",
  "messageTimestamp": 1766400000,
  "source": "unknown",
  "instanceId": "00000000-0000-0000-0000-000000000000"
}
```

`messages.upsert`, several contacts:
```json
{
  "key": { "id": "wamid.HBgLMTU1NTAwMDAwMDEVAgASGBQzQUY4", "remoteJid": "15550000001@s.whatsapp.net", "fromMe": false },
  "message": {
    "contactsArrayMessage": {
      "displayName": "2 contacts",
      "contacts": [
        { "displayName": "Juan Perez", "vcard": "BEGIN:VCARD\nVERSION:3.0\nN:Juan Perez\nFN:Juan Perez\nitem1.TEL;waid=15550000002:+1 555 000 0002\nitem1.X-ABLabel:Celular\nEND:VCARD" },
        { "displayName": "Solo Email", "vcard": "BEGIN:VCARD\nVERSION:3.0\nN:Solo Email\nFN:Solo Email\nEMAIL:a@example.com\nEND:VCARD" }
      ]
    }
  },
  "messageType": "contactMessage"
}
```

`messages.update`, status of a send to a BSUID:
```json
{
  "messageId": "clx0000000000000000000000",
  "keyId": "wamid.HBgLMTU1NTAwMDAwMDEVAgARGBI5",
  "remoteJid": "US.13491208655302741918@bsuid",
  "fromMe": true,
  "participant": "US.13491208655302741918@bsuid",
  "status": "READ",
  "instanceId": "00000000-0000-0000-0000-000000000000",
  "recipientUserId": "US.13491208655302741918"
}
```

`messages.update`, status with no recipient and no stored message (no contact is invented):
```json
{ "keyId": "wamid.HBgLMTU1NTAwMDAwMDEVAgARGBJA", "fromMe": true, "status": "DELIVERED", "instanceId": "00000000-0000-0000-0000-000000000000" }
```

Sending to a BSUID: `POST /message/sendText/{instance}` with `{"number": "US.13491208655302741918@bsuid", "text": "Hola"}` → Meta receives
`{"messaging_product":"whatsapp","recipient_type":"individual","recipient":"US.13491208655302741918","type":"text",...}`.

Read receipt with "typing…": `POST /chat/markMessageAsRead/{instance}`
```json
{ "readMessages": [{ "id": "wamid.HBgL...", "remoteJid": "15550000001@s.whatsapp.net", "fromMe": false }], "typingIndicator": true }
```

## Tests

`npx tsx --test test/*.test.ts` → 62/62. The new tests are in `test/meta-fixes.test.ts`: 14 tests. Run against meta.6, 13 of them
fail. The 14th, the 201 body, is a regression test that must pass on both versions.

## Rolling back

Point the compose at the previous image again:
```
docker.io/c4rlosmor4n/evolution-api:2.3.7-meta.6-rc1@sha256:fac000c25de9bcda2bbfe0b99f2a42e8a4b8614114c28d73191bed1deb9fbf78
```
There are no database migrations, so the rollback is immediate. Remove `WA_BUSINESS_BSUID_ENABLED` if you added it: the old image
ignores it.
