# Changelog

## Unreleased

Eleven additions. `onInbound` is told all that a mail answers, in ids that an app can compare, which other messages are the same mail, a key that is the same for all of them, which of your own messages came back, and that an address is missing from `deliveredTo`, received mail says when its headers are malformed, `purgeMessage` deletes any one stored message when you say so, received mail carries the provider's spam and virus results, `cleanup` can delete delivery events that match no message on a schedule of their own, your app can be told of each mail that couldn't be taken in, and two exported functions read a mail's ids and tell which file types a provider refuses. Fourteen fixes: no received mail waits for ever when its processing, or the outcome of its `onInbound` call, is lost, mail of any size that SES takes in reaches your app, so does mail with a file whose type isn't written as one, mail delivered to several of your addresses in separate deliveries now reaches your app for each of them, a forged copy of a mail that arrives first no longer hides the real one, nor draws the sender's later mail into its thread, an `In-Reply-To` or a `Message-ID` with more than an id in it is understood, `cleanup` no longer fails on a large backlog, nor stops for ever at a message with very many attachments, `retrySend` no longer queues a message that `cleanup` has emptied, a stranger's words in a forward can no longer pass for lines of it, a text part in which nothing shows no longer hides what the HTML says, and mail with hostile or broken HTML reaches your app. Existing calls behave as before, except that one `cleanup` call may do more or less than it did, `retrySend` refuses such a message, `onInbound` gets mail that was dropped before, an answer can be filed in another thread than before, and the hook can nest calls one level less deep. **If you wrote the `args` of your `onInbound` by hand, add the new fields before you deploy: without `mailId` and `mailKey` it refuses every mail.** Look at three things when you upgrade: the new fields on received mail, what your `onInbound` does with a mail that arrives for a second address, and whether your `cleanup` job repeats its call.

**Upgrading, if `onInbound` lists its `args` by hand:** the message it gets has eight new optional fields that say what the mail is, what it answers and whether an address is missing. Two of them, `mailId` and `mailKey`, are on every mail. Convex refuses a field that a validator doesn't list, so without them no mail reaches your handler: each message is stored and left `unhandled`, and `retryInbound` hands it over again once the handler takes the fields. Use `args: vInboundForApp`, or add:

```ts
mailId: v.optional(v.string()), // on every mail
mailKey: v.optional(v.string()), // on every mail
citedIds: v.optional(v.array(v.string())), // on one that cites another
citedIdsCut: v.optional(v.literal(true)), // on one that cites more than is kept
citedSent: v.optional( // on one that cites a message of yours
  v.array(
    v.object({
      messageId: v.string(),
      threadId: v.string(),
      tags: v.record(v.string(), v.string()),
      senderWasRecipient: v.boolean(),
    }),
  ),
),
citedSentCut: v.optional(v.literal(true)), // when that may not be complete
ownSent: v.optional( // on one with the Message-ID of a message of yours
  v.object({
    messageId: v.string(),
    threadId: v.string(),
    tags: v.record(v.string(), v.string()),
    senderWasRecipient: v.boolean(),
  }),
),
deliveredToCut: v.optional(v.literal(true)), // when `deliveredTo` isn't complete
```

Add them as well to a table with a schema that you store the whole message in, and to another function's `args` that you pass it on to. An `onInbound` call that 0.2.0 queued and that runs after the upgrade has none of them.

**Upgrading, for all:** `verdicts` on received mail can carry two new optional fields, `spam` and `virus`, and mail received through SES carries them whenever the receipt rule scans it. Convex refuses a field that a validator doesn't list, so check each place where your app lists the fields of `verdicts` by hand:

- **`onInbound`'s `args`.** Without the fields, the handler stops receiving that mail: each such message is stored and left `unhandled`, and `retryInbound` hands it over again once the handler takes them. Use `args: vInboundForApp`, or add both fields.
- **The `returns` of a function that returns `verdicts` from `get`.** Without the fields, it throws for every message that carries either.
- **A table with a schema, or another function's `args`, that `verdicts` is passed on to.** Add the fields there too, or pick the ones you keep.

Add both to `verdicts`, each as `v.optional(v.union(v.literal("pass"), v.literal("fail"), v.literal("gray"), v.literal("processing_failed")))`. No data step is needed: messages stored before have neither.

If your `onInbound` skips a message because it has seen its Message-ID, or the same sender, subject and text, it still drops the mail for the second address: file by `deliveredTo` instead, which leaves out an address whose message of the same mail is still stored. If several addresses lead to one mailbox or person, that one can now get a copy for each delivery. If it acts on a mail (posts a reply as a comment, files it on a ticket, starts a job), it can now act once for each delivery: look whether you did already for one of `copies`, for this same customer, mailbox or thing, as the [reply-by-email](docs/guides/reply-by-email.md) and [support-desk](docs/guides/support-desk.md) guides now do. A copy alone is no reason to skip the mail: if several customers share one account-level route and you work out whose mail it is from `deliveredTo`, `copies` also lists the messages that went to the others.

The message `onInbound` gets has a new optional field too, `copies`, on a mail that reached you in more than one delivery. If you list the fields of its `args` by hand, add `copies: v.optional(v.array(v.string()))`: without it, each such message is left `unhandled`, as above. An `onInbound` call that 0.2.0 queued and that runs after the upgrade has no `copies`, even if the mail has been delivered again by then.

Received mail has one more new optional field, `malformedHeaders`, on the message `onInbound` gets and on the `get` view, for the rare mail whose headers are malformed. If you list the fields by hand, in the hook's `args`, in the `returns` of a function that returns what `get` gives, or in a table that the message is stored in whole, add `malformedHeaders: v.optional(v.literal(true))`: without it, each such message is left `unhandled`, or the function throws for it. If your app decides anything by who a mail is from, look at the field too: don't take the sender for proved when it is set.

**Upgrading, if a job calls `cleanup` once a run,** as the docs of 0.2.0 showed: schedule an action in its place that runs that mutation again while `more` is `true`, as [`cleanupAll`](docs/housekeeping.md) does. Don't put the loop inside the mutation: all its calls share one mutation's limits, and once they are used up, each further call removes nothing and says `more: true`, without end. One call now removes fewer messages that have attachments: about 100 with five each, where it was 200. A job that kept up before can fall behind for good, with more old mail left after each run, and no error says so.

**Rollback:** once any received mail in the component carries `spam` or `virus`, Convex refuses a deploy of 0.2.0 or earlier, because their schema doesn't list the fields. That includes an inbound row whose message was never stored, such as one whose fetch failed. The same holds while a sent message with too many attachments for one `cleanup` call is partly cleaned (it carries `bodiesPurging`). A received message that is partly cleaned doesn't stop the deploy, but 0.2.0 without `purge` takes it for cleaned and leaves the rest of its files stored (`purge: true` removes them). So before you go back, call `cleanup` until `more` is `false`, with the same `olderThanMs` as before or a shorter one: with a longer one, a message already begun may no longer be due. A stored message that carries `malformedHeaders` or `citedIdsCut` stops the deploy too: before you go back, look for the two fields in the component's `messages` table in the dashboard, and call `purgeMessage` on each message that has one, or keep this version if you need them. An inbound row that is `failed`, or still `received` or `fetched`, can stop the deploy as well: it may carry `tries`, `run`, `heldFiles` or `notification.rfcMessageId`, and each one that is `received` or `fetched` carries `run`. Let the queue drain, and then get each `failed` row stored with `retryInbound`, or remove it with `purgeInbound`. And if you have set `onInboundFailed`, the component's `config` carries it: take the option out, deploy this version once more, and let one mail be sent or one webhook arrive, which stores the configuration without it. The other additions don't change the schema, nor do the fixes for separate deliveries and forged copies. But 0.2.0 doesn't recognise the mail that this version stored, because its hash of the content says more. If such a mail is delivered again under another provider id after you go back, `onInbound` gets it once more.

An `onInbound` call that this version has queued can't run after you go back, because it goes through a function that 0.2.0 doesn't have. Its message stays stored, and its row ends `unhandled` with the note `Function handle not found`. Nothing runs it again by itself, so do one of these:

- **Before you go back,** stop new mail and let the queue drain: in the dashboard, no row of the component's `inbound` table is `received` or `fetched` any more.
- **Afterwards,** list the rows with that note with `listUnhandled`, for each tenant, and call `retryInbound` on each. 0.2.0 doesn't fill `copies`, so look first whether you have already acted on the same mail for another address.

The same goes for each run that this version queues for a received mail after one that failed or was ended, for whatever reason (the provider was away, say). 0.2.0 refuses the arguments of that run, and of the call that would record it. So its row stays `received`, nothing runs it again, and `retryInbound` leaves it alone. Letting the queue drain before you go back avoids this. Afterwards, look in the dashboard for rows of the `inbound` table that stay `received`, set their `state` to `failed`, and call `retryInbound` on each. 0.2.0 then reads the mail from the start, and a mail whose HTML takes too much ends `failed` again.

### Added

- All that a mail answers, on the message `onInbound` gets. `mailId` is its own Message-ID, and `citedIds` has every id in its `In-Reply-To` and `References`, nearest first, all in one form: an id gives the same string however a mail program wrote it (without its angle brackets, folded, in an encoded word, with a comment or white space), so an app can compare ids, or hashes of them, without a reader of its own. `citedSent` names each of your own messages among those, in the same tenant, with what `parent` says of one: `messageId`, `threadId`, `tags` and `senderWasRecipient`. `citedIdsCut` and `citedSentCut` say that something was left out by the limits. Of a `References` with more than 50 ids, the first and the last 49 are kept, where it was the last 50: the first names the mail that the thread began with. It is looked up too, beside the nearest 21, so a mail far down a thread is filed with the message that the thread began with when none of the nearest is stored. When that one is yours, it is the mail's `parent`, and mail that came without a tenant takes its tenant, as it does from a nearer one (only when its `From` was a recipient of that message). When none is stored at all, the first id is the mail's `threadId`, so that all of one long thread are filed together, where each got a thread of its own. See [Inbound mail](docs/inbound.md).
- `ownSent` on the message `onInbound` gets: your own sent message whose Message-ID the mail has as its own, in the same tenant, in the shape of an entry of `citedSent`. So an app can tell when one of its own messages comes back to it, because somebody redirected it or a list sent it on. Anyone who knows the id can write it, so it is a hint and no proof. See [What a mail answers](docs/inbound.md).
- `deliveredToCut` on the message `onInbound` gets: `true` when the mail was delivered to an address that `deliveredTo` leaves out, because there are more than 500 or it is over 320 characters. Before, nothing said so. So an app that files by address can hold such a mail for a person. `to` and `cc` have the same limits, and `truncated` says so for them, as before.
- `mailKey` on the message `onInbound` gets: one string for each mail, the same for every delivery of it in a tenant. It is a hash of all that is compared to tell whether two messages are the same mail, without their verdicts. So an app that keeps one record for each mail stores it and looks it up, also when the other messages were purged or are more than `copies` names. Two messages with one key are always the same mail. Where the component can't tell, as for a message that an earlier version stored, the key is that message's own. A forged copy word for word has the same key, so look at `verdicts` too. See [One record for each mail](docs/inbound.md).
- `onInboundFailed`, an optional hook that is told of each inbound mail that ended `failed`, so that an app needn't poll `listUnhandled` to find out. It gets the row's `id` for `retryInbound`, the provider, when the mail came, how often it was tried and the reason, and, when they are known, the tenant, the provider's id, the Message-ID, the sender and `deliveredTo`. It is called in the transaction in which the row becomes `failed`, once for each time, and never for a mail that is stored: a retry that fails again calls it again. When it throws, the row is `failed` all the same. Without the option nothing changes. `InboundFailedForApp` and `vInboundFailedForApp` are exported for it. See [`onInboundFailed`](docs/reference/hooks.md#oninboundfailed).
- `readMessageIds(headers)`, a plain function that gives `mailId`, `citedIds` and `citedIdsCut` from the headers of a mail, read in the same way. It is for mail that your app stored before this version, and runs in a mutation too. See [`readMessageIds`](docs/reference/inbound.md#readmessageids).
- `isRefusedFile(filename, provider)`, a plain function that tells whether a provider refuses a message with a file of that type attached, as `forward` decides it. So an app can check before it sends, without a copy of the list. See [`isRefusedFile`](docs/reference/sending.md#isrefusedfile).
- `copies` on the message `onInbound` gets: the `messageId`s of the other stored messages that are the same mail, stored from deliveries of their own (to other addresses, or to the same one with other verdicts), oldest first, at most 50, absent when there are none. A message that is verified worse than this one is listed only when it passed DMARC: any other may be a forged copy, and what your app did for that is no reason to skip this one. So a hook that acts only on mail with a DMARC pass acts once; one that acts without can act again when the mail comes with a pass. It is read in the transaction of the hook, so a hook that looks for what it did for one of them, for the same customer, mailbox or thing, acts once on a mail, also when two deliveries are handled at the same moment. See [Inbound mail](docs/inbound.md).
- `malformedHeaders` on received mail, on the message `onInbound` gets and on the `get` view: `true` when the message's own header block isn't written as the standard says (a CR or LF by itself, a NUL, a line that is no header, a blank line that isn't empty, among others), and absent otherwise. Mail programs read such headers differently: one can find a `From` where another doesn't, so the server that checked DMARC may have checked another sender than the one your app sees. Don't take the sender for proved when it is set. Nothing else changes for such mail. It works for SES and `receiveRaw`; Resend gives the headers as JSON, so mail from it doesn't carry the field for how they are written, and mail stored by an earlier version never does. It is also `true`, whatever the provider, when a `From` was dropped or cut to fit the limits on headers. See [Inbound mail](docs/inbound.md).
- `purgeMessage(ctx, { id, tenant? })` deletes any one stored message now, sent or received. A sent message in a final status goes with its events, attachments, stored bodies and a forward's note, in one transaction; while it is `queued` or `sending` nothing changes and the answer is `{ purged: false, reason: "in_flight" }`. A received message's id, or its inbound row's id, does exactly what `purgeInbound` does. Unknown, malformed, already purged and another tenant's ids answer `{ purged: false }`. A message with more than 1000 attachments or events is refused with nothing deleted. `sent` counts as final, and a hard bounce or complaint that arrives after the purge adds no suppression, so the next send to that address goes out: if you rely on suppression, wait for `delivered` or a few days. `purgeInbound` is unchanged.
- `spam` and `virus` in `Verdicts`: the provider's own scan of received mail, each `"pass"`, `"fail"`, `"gray"` (scanned, but the provider could not tell) or `"processing_failed"` (it could not be scanned). They come from SES's `spamVerdict` and `virusVerdict` when the receipt rule scans mail, reach `onInbound` and `get`, and `receiveRaw` accepts them. A result that isn't reported, or a value the library doesn't know (`DISABLED`, for one), is absent, never a pass. Resend reports neither.
- `cleanup` takes `orphanedEventsOlderThanMs`: delivery events that match no message are deleted once they were stored longer ago than this, whatever `olderThanMs` and `purge` are. They take turns with the rest of the work in a call, so neither holds the other back, and `more` covers them too. An event that arrives after its message was deleted, by `purgeMessage` for one, may hold the recipient's address, and until now only `purge` removed it, at the age of the mail. Use a day or more: an event that arrives before its send is recorded waits the same way, and is lost if it is deleted first. Without the option `cleanup` deletes what it did before.

### Fixed

- A received mail no longer stays `received` for ever when its processing is lost: when it ended, and the step that records how it ended failed too. Before, nothing ran such a mail again, `listUnhandled` didn't list it, and `retryInbound` left it alone. Now a cron job of the component looks every hour for mail that has been `received` for more than an hour and whose processing is over. It is processed again, or ends `failed` like any other mail, after the third loss at the latest, so `onInboundFailed` is told, once. Mail that is being processed, waits in the queue or waits for its next try is left alone, however long it takes. You have nothing to set up or call. The log says `its run was lost` for each.
  - **What you may notice after the upgrade:** mail that an earlier version left `received` is processed too, once it is a day old. `onInbound` can then get a mail that came long ago, or `onInboundFailed` be told of it, when the provider no longer has it for instance. The mail's `Date` header, or the `receivedAt` that `onInboundFailed` gets, says how old it is.
- Nor does a mail stay `fetched` for ever when how its `onInbound` call ended is lost. Before, such a mail was neither in `listUnhandled` nor taken by `retryInbound`. Now the same cron job finds it, in the same time, and it becomes `unhandled` with the note `how the onInbound call ended was never recorded: it may have done its work`. The log says `its run was lost` here too. The component doesn't call `onInbound` again by itself. A call that waits in the queue or runs is left alone. When the end of the call is recorded after all, the row goes by it, unless you have called `retryInbound` by then.
  - **What to check in your `onInbound`:** a retry can now hand over a message for which the hook has done its work already. Look for what you stored under its `messageId` before you act. The examples in the docs didn't, and filed such a message twice: if you copied `fileInbound`, or the support desk, team inbox or reply-by-email guide, take the check over.
  - **What you may notice after the upgrade:** mail that an earlier version left `fetched` becomes `unhandled` too, once it is a day old.
- Mail over 10 MiB reaches `onInbound`, up to the 40 MB that SES takes in. Before, the component refused it after the download, tried it three times more, and left it `failed`, and `retryInbound` didn't help. A mail over 12 MiB is now read while it comes in, and each attachment is decoded and stored by itself, so the function's memory no longer limits it. Of its text and HTML, 8 MiB are kept, and `truncated` is set when there was more. Smaller mail is read as before. On Resend, the attachments of one mail can now be up to 42 MiB, each and together, where one over 10 MiB, or what went over that in all, was skipped; mail whose text and HTML are over 10 MiB still fails there. Nothing needs to be set. Call `retryInbound` on the rows that failed for their size to get that mail now, if the original is still in your bucket. See [Large mail](docs/inbound.md).
  - `receiveRaw` refuses mail that is larger than Convex passes to a function, 16 MiB with the other arguments, with an error that names the most it can take, before anything is stored. Before, Convex refused it with an error about the arguments of an internal function. Text of some 14 MB or more that you hand in, which took more memory than there is, now arrives too.
  - A mail of up to 12 MiB that takes more memory than there is when it is read as a whole, such as one of millions of empty lines in mails within mails, is read while it comes in the second time, and arrives with what fits. Before, it ended `failed`.
- Mail with a file whose type isn't written as one reaches `onInbound`. Anything can stand in the `Content-Type` of a file, such as `pdf` or `image/png x`, and Convex stores no file with such a type. So the mail ended `failed` with `mime parse error`, `retryInbound` didn't help, and your app never got it, whatever its size and provider. Now the file is stored without a type, and `contentType` on the message is what the mail said. A file that can't be stored for another reason no longer keeps its mail from arriving either: the mail is tried again after 30 s, 2 min and 10 min, and if the file can't be stored the last time either, it arrives without it, with `truncated` set. Call `retryInbound` on the rows that failed for this to get that mail now. See [Large mail](docs/inbound.md).
- Mail that a server delivers to each of your addresses by itself (Bcc, aliases, mailing lists) reaches your app for each of them. Before, the second delivery had the Message-ID, sender and content of a stored message, so it was taken for a duplicate, `onInbound` was not called, and that recipient never got the mail. Now such a delivery is a duplicate only when its `deliveredTo` has no address that the stored ones lack. Otherwise it is stored as a message of its own, in the thread of the first, and handed to `onInbound`. That includes a delivery to an address that is too long for `deliveredTo`. Its `deliveredTo` lists only the addresses that are new to the mail, so an app that files a message for each address files it once for each. A repeated notification, or a delivery that doesn't say whom it was for (`receiveRaw`), gives one message as before. Mail dropped by an earlier version is not delivered later. See [Inbound mail](docs/inbound.md).
- A forged copy of a mail no longer hides the real one. Mail was taken for a duplicate when its Message-ID, sender's address and content were those of a stored message. So anyone who knew or guessed them could send a copy first, without passing DMARC or with another `Reply-To`, and the real mail, which did pass, was dropped and `onInbound` never called for it. Now a stored message counts as the same mail only when it is verified as well (each of its `verdicts` is a pass or the same) and everything your app goes by is the same: `Reply-To`, `In-Reply-To`, `References`, `truncated`, `malformedHeaders`, the attachments' types, the addresses in `To` and `Cc`, the moment in `Date`, and `From`, `To`, `Cc` and the headers of automatic mail as they are written. How a server folds the headers, and in which order it puts different ones, doesn't count. A `Date` counts as the moment that it names, so a comment in it, its zone and its white space don't count either. Otherwise the mail is stored and handed to `onInbound` as a message of its own, with the note `Message-ID reused by a different message`; when the stored one passed DMARC and only another verdict was worse, it is in `copies` instead.
  - **What you may notice:** a mail that is delivered again with a better verdict, or with another one where neither is a pass, now reaches `onInbound` again. So does one that `receiveRaw` took without verdicts and a provider then delivers with them. Mail received through SES before this version has no `spam` or `virus`: if the receipt rule scans mail and such a mail is delivered again after the upgrade, you get it once more. The same goes for mail with malformed headers that was received before the upgrade, which doesn't carry `malformedHeaders`, and for mail whose subject has a tab, several spaces together or a space at either end.
  - The latest stored messages with the Message-ID are compared, not the first, so nobody can use the limit up before a mail arrives. The limit is 500 messages or 8 MiB, and 4 MiB for `copies`: some 36 and 18 forged mails, when each is as large as a message can be (230 KB).
  - All the lookups for one mail together now read at most 13 MiB. Before, some 70 very large mails with the Message-IDs that a mail has and cites could take it past the 16 MiB that a transaction may read, and it failed each time it was tried. Now it is taken with what was found by then.
  - A mail that can't be stored because many with the same Message-ID arrive at the same moment, or because your deployment reached Convex's limit on writes per second, is tried again after 30 s, 2 min and 10 min, like a failed fetch. Before, it ended `failed` at once, until you called `retryInbound`.
  - Mail dropped by an earlier version is not delivered later. See [The same mail](docs/inbound.md).
- A forged mail that arrives first no longer chooses the thread of the mail that answers the real one. When several stored messages have the Message-ID that a mail cites, the oldest counted, whoever sent it. Now your own sent message comes first, then one proved (a DMARC pass, and no malformed headers) to be from the sender of the mail being filed, then one proved to be from the sender that the oldest names, then the oldest. A `send` with an RFC Message-ID as `inReplyTo` looks it up in the same way, with its recipients as the senders. Where nothing is proved, as without verdicts, the oldest counts as before. Threads that are already stored don't change. See [Threads](docs/inbound.md).
- An `In-Reply-To` that isn't one bare id, such as `<id> (sent on Monday)`, `Your message of Monday <id>` or two ids, is read id by id, so the mail joins its thread and gets its `parent`. Before, only the outer angle brackets were taken off and the rest was looked up as one id. `References` is read in the same way, so ids with a comma or nothing between them are told apart, comments in it no longer count as ids, and an id with a space in it stays one. An id with white space in it, which some programs write and a server can put there when it folds a long one, is looked up as it is written and without, as one id. Ids in encoded words (`=?utf-8?Q?…?=`), as some programs write a long list, are read in `References` too, and in all three headers of mail from Resend. When a mail has several `In-Reply-To` or `References` headers, all count, where only the first did. A `Message-ID` without angle brackets and with a comment is stored as the id alone. The address of the sender or of somebody in `To`, `Cc` or `Reply-To` is no id in an `In-Reply-To` that says more, such as `<id> from Bob <bob@example.com>`. **What you may notice:** `inReplyTo` on the `get` view holds only the ids, with a space between them when there are several; and such mail is filed in the thread it answers, with that `threadId`. The `headers` are as written.
- A `Message-ID` with a comment or words around its id, such as `<id> (added by postmaster@example.com)`, is stored as the id alone, so the mails that answer it are found to belong with it, and your own answer cites the right id. Before, the comment was stored as a part of the id. Mail that an earlier version stored that way is still recognised when it is delivered again. A few rare ones are not, and reach `onInbound` once more: those with a `Message-ID` or `In-Reply-To` of some 500 bytes or more, more than 10 ids in `In-Reply-To`, or an unusually long `References`.
- Received mail with hostile or broken HTML reaches `onInbound`. Cleaning HTML took time that grew much faster than the HTML when its tags were never closed, or closed by others, and memory for each: 0.5 MB took some 8 seconds, and with 1.4 MB the function ran out of memory, so the mail ended `failed` and your app never got it. So did the time for one address with very many comments (`<!-- -->`) in it: 2 MB took some 17 seconds. Now the time and memory grow in line with the size: 10 MiB of such tags take seconds. **What you may notice:** of elements more than 1024 deep in one another, the tags are left out and the content stays, with `truncated` set, as a link among them has lost its address. The address of a link or an image with `<!--` in it is left out, and the text of the link stays. All other HTML comes out as before. And HTML that can't be cleaned in the memory or time that there is, such as half a megabyte of nothing but links or ordinary HTML of some 10 MiB, is left out: the message arrives without `html`, with `truncated` set. When the same mail comes again and keeps its HTML, it isn't dropped as a repeat of that one. Before, such mail ended `failed`. A run that ends for another reason, with nothing recorded, is followed by one more that reads the mail whole; before, the mail ended `failed` at once. Call `retryInbound` on such rows to get that mail now. See [Inbound mail](docs/inbound.md).
- A Message-ID of up to 512 bytes is kept however a server folded it: the white space that folding puts in doesn't count towards the limit any more. Before, one that was just short enough was kept or left out depending on the server.
- An answer to a mail whose Message-ID has a control character other than white space, or any character outside ASCII, leaves that id out of `In-Reply-To` and `References`, where a provider may refuse it. It is still filed in the thread.
- `cleanup` stays within the limits of its transaction, whatever backlog it meets. Its limits per call were counts of rows that could add up to more than the 4,096 index reads Convex allows. Then every call failed with `Too many reads` and deleted nothing. Two backlogs did that: with or without `purge`, about 200 handled received messages with HTML, text, kept raw MIME ([`keepRawMime`](docs/reference/email-client.md#keeprawmime)) and five attachments each; and with `purge: true`, many attachments together with many delivery events, whether they belong to the messages or match none (100 delivered messages with HTML, text and nine of each, for example). Sent mail alone, and received mail without its raw MIME, stayed just under the limit without `purge`, so it failed only when the mutation that called `cleanup` had used part of the limit itself. Each call now checks what its transaction has left, including what your own mutation has used, and stops with `more: true` in time. It reads each list of what is due once, in order, so its time grows with what it removes and not with what is due: a second or two at most, measured on a local backend with 5,000 messages due.
- `cleanup` removes a message with more than 1000 attachments, over several calls when they don't fit in one. Before, such a message was never cleaned, nor was the mail behind it: every call returned `more: true` and deleted nothing. While a received message is partly cleaned, `forward` refuses it.
- `retrySend` refuses a `failed` message whose bodies and attachments `cleanup` has removed, or has begun to remove, with `retrySend: the message's body was removed by cleanup`. `force` doesn't override it. Before, it queued the message, and the provider was given it with no body and no attachments. One that an earlier version had already queued now ends `failed` with `the message's body was removed by cleanup`.
- Inbound mail whose text part has only characters that never show, such as zero-width characters, soft hyphens, variation selectors or marks of text direction, gets its `text` from the HTML, with `textFromHtml: true`, as mail without a text part does. Before, only an empty text part or one of white space counted as none, so such a mail seemed to say nothing. When nothing shows in the HTML either, the text part stays as it came.
- Making text of HTML takes time in proportion to the HTML, for received mail and for mail that you send with `html` alone. Before, 2 MiB of tags that are never closed, in a mail without a text part, could keep an action busy for minutes.
- In the block that `forward` writes above the original, nothing in the original's `From`, `To`, `Cc`, `Date` and `Subject`, nor in the names of the files left off, can begin a line of its own, hide, or turn the direction of the text behind it, in the text and in the HTML. Each run of blanks, control characters, line separators, invisible characters and marks of text direction becomes one space. Before, only each ASCII control character became a space, so a name with a Unicode line separator in it could look like one more line of the block. What joins the letters of a word, as in Persian and Hindi, or the parts of an emoji stays, one at a time. It doesn't next to ASCII characters, where it has no use, nor in an address, in any script: there it would only hide. The forward's default `Subject` is cleaned in the same way. Its files are as before.

### Changed

- `onInbound` is called by a mutation of the component, no longer by its queue directly, so that `copies` is read in its transaction. That takes one level of nested calls: inside the hook, `ctx.runMutation` and `ctx.runQuery` can now be nested six deep, where seven worked, and calls into components count. Deeper than that, Convex refuses the call with `Cross component call depth limit exceeded`, and the row ends `unhandled`.
- `cleanup` counts what one call does in another way. It was 200 messages, 1000 attachments and 1000 events. Now it is 200 messages, and about 2,000 index reads for all kinds of work together (an event takes 1, an attachment 3), or less when your mutation leaves less, so a call may delete more or less than before. With `purge: true`, a message mostly goes with its bodies in one call, where it took two. And a call does a little of each kind of work in turn: bodies, rows, attachments never linked to a message, and events that match no message. Before, the later kinds waited until the earlier ones were done. What `cleanup` deletes, what it keeps and what `removed` and `more` mean are unchanged. In your tests it needs `convex-test` 0.0.48 or later.
- Docs: the advice on the age at which `purge: true` may delete events that match no message is now a day or more, not hours.
- More tests.

## 0.2.0 — 2026-12-22

`onEvent` receives the addresses an event was for. **Upgrading:** any event may now carry `recipients` (on SES most events do, on any message; on Resend those of a message with one recipient), so an `onEvent` handler whose `args` are written by hand stops receiving those events, because Convex refuses a field its validator doesn't list. Use `args: vEventForApp`, or add the optional `recipients` field (`recipients: v.optional(v.array(v.string()))`). A handler that stores or passes on the whole event (for example `{ ...e }` into a table with a schema) must add `recipients` there too, or pick the fields it keeps.

**Upgrade and rollback window:** an event that arrives within moments of a send and is stored before its message is known (an orphan) can cross a version change. An orphan stored by 0.1.x and adopted by 0.2.0 is read as naming its stored addresses, so on Resend `onEvent` may then receive the To addresses as `recipients` on a message with several recipients. After a rollback to 0.1.x, an orphan stored by 0.2.0 for an unnamed event is applied with 0.1.x's fallback, suppressing every address of the message. No data step is needed either way: the schema is unchanged from 0.1.18.

### Added

- `EventForApp.recipients` (and `vEventForApp`): the message's addresses the event is for, normalised. SES names them for bounces, complaints, deliveries and delays. On Resend only a message with one recipient gets them. Absent when the provider doesn't say which of several recipients it was, or names only addresses the message didn't go to (PR 32).

### Changed

- A hard bounce or complaint suppresses exactly the event's `recipients`. When there are none (several recipients, none named: Resend), it suppresses nothing. Before, a Resend event suppressed the To addresses it listed, so a bounced Cc or Bcc address suppressed the To addresses instead of itself, and an SES event with an empty per-recipient list suppressed every address. The event, the status and `onEvent` are unchanged (PR 32).
- Docs: the reference, delivery events, the provider table ("Event recipients") and _Verified live_ (Resend's multi-recipient narrowing is unproven) (PR 32).
- More tests (859 → 892).

## 0.1.18 — 2026-12-12

No change to the published package's API. One fix to what `forward` sends; the stored forward record gains an optional field.

### Fixed

- `forward` leaves off attachments whose type the sending provider refuses (`.exe`, `.js`, `.bat` and others, judged by the file name's last extension, past any trailing dots, spaces, slashes or invisible characters), instead of queuing a forward that then failed with a 400. It lists them in the body under "Not attached (file type refused by the provider):", after any files left off for size. SES refuses the 90 extensions on AWS's list and Resend the 89 on its own (the same list without `.ade`). `send` is unchanged: it does not check types, and such a message still fails when the provider refuses it (PR 31).

### Changed

- A stored forward's `omitted` entries may carry `reason: "type"`; entries without it were left off for size, as before (PR 31).
- More tests (840 → 859).

## 0.1.17 — 2026-12-11

No change to the published package's API. Two fixes to Resend inbound, and documentation.

### Fixed

- Resend inbound: the Receiving API response is read with a 10 MiB cap, like SES raw mail. A message over it (inline images count, since Resend holds them in the HTML as `data:` URIs) now ends `failed` with "Resend inbound message exceeds the size limit" after the usual fetch retries, where before it was read whole and could exhaust the action's memory on every retry (PR 30).
- Resend inbound mail dropped because `resend.ownDomains` is empty now logs an error naming the fix, instead of vanishing silently. This happens when `"resend"` is left out of `providers` or `onInbound` is unset, so the constructor can't check. The route keeps working, so late events for old Resend sends still apply. Mail for a domain outside a configured `ownDomains` stays silent, as on a shared Resend account (PR 29).

### Changed

- `sendVia` is described as the provider that sends (split or switch), not a cutover switch, in its JSDoc, the reference and the example app (PR 29).
- `listUnhandled`: keep `limit` at 1,000 or less (one call reads about 3 × `limit` documents) and page with `after` (PR 29).
- Support-desk guide: `processAgain` pages through `listUnhandled` with the `after` cursor, so it finds a held message behind more than 100 others (PR 29).
- Inline images: Resend hands them over as `data:` URIs by default (`cid:` past 100 MB), SES as `cid:` references; `cid:` images don't render from `htmlUrl`, and a forward sends them as they are (PR 29).
- _Verified live_ records SES attachments arriving intact since 0.1.16.
- The example app's generated API lists `referenceNames` and `referenceSignatures` (PR 29).
- More tests (833 → 840).

## 0.1.16 — 2026-12-11

No change to the published package's API. One fix to what SES sends.

### Fixed

- Attachments sent through SES now arrive intact. The adapter gave SES no transfer encoding, so SES wrote each attachment as `7bit`: every non-ASCII byte arrived as U+FFFD, so binary files and inline images were corrupted, and text attachments had their line endings changed to CRLF. Every SES attachment is now sent `BASE64`. This affected every version since 0.1.0, sends and forwards alike. Resend attachments were not affected (PR 28).

### Changed

- More tests (832 → 833).

## 0.1.15 — 2026-12-11

One addition to the API, `listUnhandled`'s `after` cursor, which existing calls don't need. Two fixes, to what a forward sends and to what Resend inbound mail records.

### Added

- `listUnhandled` takes an optional `after: { receivedAt, id }` cursor. Pass the last row of a page back unchanged to get the next page, so a sweep can reach every unhandled and failed row instead of always the oldest `limit`. A non-finite `after.receivedAt` throws `after.receivedAt must be a finite number`. Existing calls return what they did before, except that rows with an exactly equal `receivedAt` are now ordered by `id`, which also decides which of them make the cut at `limit` (PR 27).
- A docs page, _Send on one provider, receive on another_: send on SES while Resend receives (or the reverse), with the credentials each role needs, what each webhook does, how events for earlier sends on the other provider are still matched, and where tenants fit. The README feature list and the `sendVia` reference no longer present `sendVia` as cutover-only, and _Verified live_ records sending on SES while receiving on Resend (PR 26).

### Fixed

- A forward now sends an inline image of the original as a `cid:` reference to its attached file. Resend's Receiving API hands a `cid:` image over as a `data:` URI, and the forward sent it that way, so mail clients that refuse `data:` images (Gmail) did not show it. When the forward attaches an inline file with exactly the image's bytes and a plain content id, the image points at that file; other `data:` images, all of them with `attachments: false`, and those whose file is left off for size are sent as they are. Only the forward's body changes: the original's stored HTML keeps its `data:` URIs (PR 25).
- Resend inbound mail with no `To` (or `Cc`) header, such as mail that names your address only in Bcc, now records an empty `to` (or `cc`). Before, it fell back to Resend's API fields, whose `to` is the delivery recipient, so `to` showed your own Bcc'd address. The API fields are now used only when Resend returns no headers at all. `deliveredTo` is unchanged (PR 25).

### Changed

- The README's badge row adds an npm badge.
- More tests (798 → 832).

## 0.1.14 — 2026-12-09

No change to the published package's API or behaviour. Documentation only.

### Changed

- The README opens with links to the docs, the API reference, the guides, the live demo, npm and this changelog, as the first line the Convex Components Directory shows (PR 24).
- _Verified live_ adds what was checked on 2026-12-09: SES in us-east-1 out of the sandbox (its `Message-ID` host, recorded, replies thread), HTML-only sends as `multipart/alternative`, forwarding, Bcc'd mail and inline images on Resend. The us-east-1 host moves off the not-yet-verified list, and forwarding mail received on SES joins it.

## 0.1.13 — 2026-12-09

No change to the published package's API. One fix to what inbound mail records.

### Fixed

- Resend inbound mail now records the `to` and `cc` the sender wrote, read from the message's `To` and `Cc` headers, as SES inbound mail already does. Before, they came from Resend's API fields, whose `to` is the delivery recipient: for mail that named your address only in Bcc, `to` showed your Bcc'd address instead of the visible recipients, and so did the forwarded block and reply-all built from it. The API fields are used only when a header is missing or names no address. An empty group such as `undisclosed-recipients:;` gives an empty `to`. `deliveredTo` is unchanged: it still lists the delivery recipients from `received_for`.

### Changed

- The API reference checks pin the overview's context table to the method signatures, and match error quotes only against string literals in the code, with short quotes anchored at the start of a message (PR 22).
- More tests (787 → 798).

## 0.1.12 — 2026-12-09

No change to the published package's API. One fix to what is sent.

### Fixed

- A message sent with `html` and no `text` now goes out with a plain-text part derived from the HTML (by the converter inbound mail uses for `textFromHtml`), so both providers send `multipart/alternative`. Before, SES sent such mail as single-part `text/html`; Resend had been generating a text part itself. The text is derived in the delivery job, not in `send`, and stored on the message like a `text` you pass, so a retry sends the same text and `get` shows it. Your own `text` always wins. Nothing is derived when the HTML is over 2 MiB, has no visible text, or the text would take the message over the provider's size limit; such mail goes out as HTML only, as before. Messages already queued when you upgrade get the text when they are delivered.

### Changed

- More tests (778 → 787).

## 0.1.11 — 2026-12-05

No change to the published package's API. Two fixes to how the component behaves.

### Fixed

- A provider's redelivery of inbound mail that took its tenant from the message it answers (an account-level route, `tenantAdopted: true`) is now a no-op: no second inbound row, no second fetch and no fetch-rate slot. Before, it was fetched again and absorbed by the Message-ID check, and mail with no Message-ID was stored twice. Mail adopted before 0.1.6 is not marked as adopted and keeps the old behaviour.
- A message can no longer stay `queued` or `sending` for ever. If Workpool's completion step for a send fails (inline and on its retry) or Workpool dead-letters the job, a watchdog scheduled with each send marks the message `failed` and `deliveryAmbiguous` once the job has ended (the watchdog first looks an hour after the message was queued, then hourly, and confirms five minutes later), with the error "delivery ended without a recorded outcome; the provider may have accepted this message". It asks Workpool whether the job has ended, so a message waiting behind a long bulk queue or between retries is never touched. A late recorded acceptance still upgrades the message to `sent`.

### Changed

- More tests (765 → 778).

## 0.1.10 — 2026-12-05

No change to the published package's API or behaviour.

### Added

- An [API reference](https://github.com/sayedhfatimi/convex-email/tree/main/docs/reference) for every public export, published at [convex-email.dev/reference](https://convex-email.dev/reference/): the `Email` client, mounting, sending, inbound mail, suppressions and unsubscribes, HTTP handlers, hooks and callbacks, housekeeping, types and validators, and testing. Each entry gives its signature, parameters, return value, errors, behaviour, the version it arrived in, an example and related entries.
- Checks that keep the reference true: every name exported from every `package.json` subpath has an entry and every entry names an export; documented signatures are type-checked against the real `Email` members; every reference sample matches its source in `example/convex`; every quoted error message occurs in `src/`; and every link into or between reference pages resolves to a real heading.

### Changed

- The topic pages and guides link their first mention of an export to its reference entry.
- More tests (758 → 765).

## 0.1.9 — 2026-12-05

No change to the published package's API or behaviour.

### Changed

- The documentation moved out of the README into pages under [`docs/`](https://github.com/sayedhfatimi/convex-email/tree/main/docs) (get started, sending, inbound mail, delivery events, tenants, security, housekeeping and more), published at [convex-email.dev](https://convex-email.dev). The README is now a short front door that links to them, and the pages stay plain markdown, readable on GitHub.
- The npm package's homepage is [convex-email.dev](https://convex-email.dev).
- The live demo moved to [demo.convex-email.dev](https://demo.convex-email.dev).
- The sample check covers every page under `docs/`, not only the README and the guides: each `ts` block must match its source in `example/convex`.
- More tests (742 → 758).

### Added

- Two guides, each with a type-checked sample under `example/convex/guides/`: [Send a newsletter](https://github.com/sayedhfatimi/convex-email/blob/main/docs/guides/newsletter.md) (your app keeps the subscriber list; the component sends on the bulk lane and keeps opt-outs) and [Keep a delivery audit trail](https://github.com/sayedhfatimi/convex-email/blob/main/docs/guides/audit-trail.md) (your app copies each event in `onEvent`, so the trail outlives `cleanup({ purge: true })`).

## 0.1.8 — 2026-12-04

No change to the published package's API or behaviour.

### Changed

- The Convex components directory shows the README from the introduction through "Verified live", without the header block or the Development section.
- Biome and vitest ignore `.claude`, so `bun run check` passes locally when Claude Code worktrees are present.
- More tests (725 → 742), including a CI check that every README and guide sample matches its source in `example/convex`.

### Fixed

- The README's inbound section says Resend mail is fetched from Resend's API as JSON, while SES and `receiveRaw` mail is parsed as raw MIME.

## 0.1.7 — 2026-12-04

Upgrade note: errors that said a message or attachment "belongs to another tenant" now use the same text as a missing one. If you match error text, match `forward: no such message`, `inReplyTo: no such message` and `attachment: no such attachment` instead.

### Security

- `forward`, `send`'s `inReplyTo` (by component id) and `send`'s `attachments` give another tenant's id the same error as an id with no row, so a caller can no longer tell that another tenant's message or attachment exists. `forward` now checks the tenant before the direction, so another tenant's outbound id no longer gets "only an inbound message can be forwarded". The forward-to-a-person guide sample does the same.

### Fixed

- The `forward` size check counts the original's From/Date/Subject/To/Cc block as HTML-escaped when the forward has an HTML part, so a forward with a long, escape-heavy recipient list is refused up front instead of failing at send. It counts the block only once when there is no HTML part. The check is a worst-case estimate, so a forward within a few percent of the provider's limit can be refused although it would have fit.
- `attachments.store` and `attachments.register` refuse control characters (C0, tab, DEL) in `filename`, `contentType` and `contentId`. `register` checks the content type it would store, including the one taken from the uploaded file. A refused `store` writes no file.
- When an `onInbound` handler fails, its note on the inbound row is cut to one line with URLs hidden, as other stored errors already are.

## 0.1.6 — 2026-12-04

### Security

- Stored error text also redacts lower-case percent-encoded, doubly JSON-escaped and mid-value base64 or base64url echoes of a credential (for example inside a Basic auth header) for credentials of 8 or more characters (shorter ones are redacted only verbatim), and hides signed URLs whatever their scheme's case or when JSON-escaped.
- `Authentication-Results` (read only with `trustedAuthServIds`) no longer treats a non-breaking space as a separator, and a clause cut off by an unterminated comment or quote can no longer report `pass` (before, a pass ahead of the opener counted); a failure there still counts. CRLF-folded headers still parse.

### Added

- `mail.purgeInbound(ctx, { id, tenant? })`: remove one inbound message now, by its message id or its inbound row id. The message, its attachments (a file a forward shares stays) and its stored bodies are deleted, and its inbound rows become tombstones (`handled`, `appNote: "purged"`) that keep only the provider, provider id and the tenant the notification came with, so a redelivered notification is still a no-op (inbound rows now record `tenantAdopted`; a reply that adopted its tenant before this release is re-stored if redelivered after a purge); `cleanup({ purge: true })` deletes them later. A `failed`, in-flight or duplicate row becomes a tombstone on its own. Returns `{ purged: false }` for an unknown, malformed, already purged, outbound or other tenant's id. A queued forward of the message that has not been composed yet fails. The provider's own copy is untouched (the SES object in your S3 bucket, Resend's stored email), and a forward of the message, sent or not, keeps its own copy (subject, its default Reply-To, which is the original's Reply-To, else its From, and its attachment files; once composed, also its body: your note, then the original's From/Date/Subject/To/Cc block and its full body) until `cleanup` removes it. An `onInbound` call already queued still runs with the message's content, but a `bodyByReference` body and the attachments can no longer be read. The schema gains an index, `inbound.by_messageId` (additive: no migration).
- An inbound fetch rate limit, a behaviour change: Resend inbound is fetched about once a second by default, so a burst of 60 messages takes about a minute to reach `onInbound`. Messages past the budget are deferred, never dropped, and the wait is not a fetch attempt; a retry after a failed fetch also waits for its retry delay. Configure it with the new `Email` option `inboundFetchRate: { resend?: FetchRate | false; ses?: FetchRate | false }` (`FetchRate` is `{ perSecond, burst? }`, exported; `false` turns the limit off). SES is not limited by default; `receiveRaw` never is. The budget is per provider, across tenants. The constructor throws for a `perSecond` that is not a finite number above 0, a `burst` that is not a whole number of at least 1, or a key other than `resend` and `ses`. The schema gains a `rateLimits` table and an optional `inboundFetchRate` on the stored config (additive: no migration).

### Fixed

- Plain text derived from HTML keeps a link's URL on the line of a block the link wraps.
- A declared-length inbound download (an SES message, a Resend attachment) is read into one buffer, about halving peak memory, and attachments parsed from MIME are no longer copied a second time.
- An oversize download whose stream cancel fails is now treated as too big rather than as a fetch error: a Resend attachment is skipped and the message marked truncated, and an oversize SNS signing certificate is rejected instead of answered with a retryable error.
- A `Content-Length` that is not plain digits is ignored rather than trusted, and an all-digit value beyond the safe integer range counts as over the cap.
- Files stored by an inbound fetch that lost a race to another run (or whose row was purged mid-fetch) are deleted instead of left in storage.

## 0.1.5 — 2026-12-04

Upgrade note: `vInboundForApp` gains `deliveredTo` and `parent.threadId`, so an `onInbound` declared with `args: vInboundForApp` needs no change. If your `onInbound` uses a hand-written validator instead, add both fields before you upgrade: Convex rejects the unknown fields, so every Resend and SES message fails the handler's argument validation and stays unhandled until the validator is updated. Then run `retryInbound` on those messages.

The schema change for `mail.forward` is additive (an optional `messages.forward`), so no data migration is needed.

### Added

- `deliveredTo` on `onInbound` messages (`InboundForApp`): the addresses the provider delivered the message to, lower-cased and de-duplicated. SES: the envelope recipients. Resend: `received_for`, or `to`, `cc` and `bcc` when Resend sends none, keeping only addresses at your `ownDomains` (so it can be empty). Absent for `receiveRaw`. It can name Bcc'd addresses: show a tenant only its own. At most 500 addresses. Filled from the stored notification, so mail received before the upgrade and run through `onInbound` again (`retryInbound`) gets it too, from what was stored then: on Resend, the unfiltered `to`, `cc` and `bcc`, other domains included. The team-inbox guide now routes by it, so Bcc'd and mailing-list mail reaches its inbox; its `unroutedMail.named` field is now `recipients`, so rename it if you copied the table.
- `parent.threadId` on `onInbound` messages, always the message's own `threadId`.
- `mail.forward(ctx, ForwardInput)`: queue a forward of a received message. The body is inline: an optional note, a `---------- Forwarded message ---------` block, then the original body, composed at delivery and stored so a retry reuses it. The original's attachments share the stored files (nothing is copied) and are included by default; files past the provider's limits are left off and listed in the body. The default subject is "Fwd: " plus the original's, the default Reply-To is the original's Reply-To, else its From, and the message carries `Auto-Submitted: auto-forwarded`. Every send rule applies (test mode, suppression, unsubscribes, tenant, idempotency, streams). It throws for a message that is not inbound, is in another tenant, has had its body purged by `cleanup`, or is too large for the provider. `mail.get` returns `forwardOf` for a forward. Exports `ForwardInput`.
- A README section, "Forward a message", and a guide, [Forward to a person](https://github.com/sayedhfatimi/convex-email/blob/main/docs/guides/forward-to-a-person.md), with a type-checked sample under `example/convex/guides/`.

### Fixed

- `parent` is always a message of the thread the reply is filed under. A cited outbound message from another thread no longer becomes `parent`, so `parent` can now be absent where 0.1.4 set one. The support-desk guide drops its own check (`isReplyOnTicket`) for this.
- Resend inbound mail that names an `ownDomains` address only in `received_for` (Bcc, forwarding) is no longer ignored. The adapter now accepts mail when `to`, `cc`, `bcc` or `received_for` names one of your domains.
- An attachment file shared by two rows is deleted only with the last row that uses it, so purging an original does not break a forward that shares its files.
- Docs only: the README and guide samples now authorise every public function. If you copied one, check your copy: the old samples let any signed-in user (a customer too) read a tenant's mail, and the send samples mailed any address passed as an argument. Each public sample now finds the caller's row in a `staff` table of your own (`requireStaff`), and takes the tenant from that row, never from an argument or an identity claim.
  - README: `thread` takes no `tenant`. `messageBody`, `attachmentLink`, `replyInThread`, `sendTicketReply`, `myMessageStatus` and `forwardToMe` take the id of your own `mailbox` row and check its tenant (`rowOfCaller`) instead of a component message id. No public sample takes a recipient: `sendFromAction` sends to the caller's own address, and `sendNewsletter` and `sendWithAttachment` are `internalMutation`s. `replyInThread` answers the `Reply-To` only when DMARC passed, and the `From` otherwise. `sendTicketReply` drops its `to`, `ticketId` and `inReplyTo` arguments, answers the stored `From`, and sets `tags.ticket` to the `mailbox` row id: a `routeInbound` that maps `parent.tags.ticket` to a table of its own must change. `finishUpload` registers the file under the caller's tenant, and `setNewsletter` needs a verified email.
  - Support-desk guide: `requireAgent` is `requireStaff`, and `tickets`, `heldMail` and `spam` take no `tenant`. A new `supportHeld` table (`tenant`, `messageId`, `from`, `subject`, `at`; indexes `by_message` and `by_tenant`) holds the mail `fileSupportMail` keeps for a person. `heldMail` lists it, `review` and `processAgain` take its row id (`heldId`) instead of `tenant` and `inboundId`, and `messageBody` and `attachmentLink` reach held mail only through it. `supportTickets.assignee` and `supportMessages.agent` are now `v.id("staff")`: existing documents holding an identity `subject` fail schema validation on push until you migrate or clear them.
  - Team-inbox guide: `requireMember` (a `tenant` claim) is `requireStaff`.
  - The example app's `sendHello` and `status` are internal.

## 0.1.4 — 2026-12-03

### Added

- `onUnsubscribe` option on `Email`: the component calls your `internalMutation` (arguments `vUnsubscribeForApp`: `{ tenant?, address, category, at }`) through a queue when a recipient's one-click unsubscribe stores a new opt-out, so a preference you keep yourself can follow. It is not called for a repeat POST, a GET, an invalid link or `unsubscribes.set`, and opt-outs stored before it was configured are not replayed. Exports `UnsubscribeForApp` and `vUnsubscribeForApp`. The stored config gains an optional `onUnsubscribeHandle` (additive: no migration).

## 0.1.3 — 2026-12-03

Docs only: no code changes, so nothing to migrate.

### Added

- The convex-email lockup and tagline ("Email for Convex, both ways.") at the top of the README, in light and dark versions that match the reader's theme. The images are rendered from `sayedhfatimi/valeon-figures` and kept in `docs/brand/`.
- A link to the live demo, [convex-email.dev](https://convex-email.dev): a public inbox that groups arrivals into tickets by thread and also sends to Resend's test addresses. The source is [convex-email-demo](https://github.com/sayedhfatimi/convex-email-demo).
- Three guides in [`docs/guides/`](https://github.com/sayedhfatimi/convex-email/blob/main/docs/guides/README.md), each with a type-checked sample under `example/convex/guides/`: a support desk, reply by email, and a team inbox per tenant.

### Fixed

- The README said attachment and body URLs are short-lived. Convex documents no expiry for storage URLs, so the README now says to treat them as secrets: anyone with one can fetch the file until `cleanup` deletes it.

## 0.1.2 — 2026-12-03

Upgrading from 0.1.1: the schema changes are additive (optional fields and new indexes), so no data migration is needed.

### Added

- `cleanup({ olderThanMs, purge: true })` also deletes rows: outbound messages in a final status not updated since the cut-off (with their events and attachments), handled inbound rows (with the message each stored and its raw MIME) and orphan events. It never touches `queued` or `sending` messages, inbound mail that is received, fetched, unhandled or failed, suppressions or unsubscribes. Costs: a reply to a purged message no longer threads, a purged inbound row no longer de-duplicates a redelivery, and an `idempotencyKey` of a purged message can be used again. Without `purge`, `cleanup` is unchanged.
- `Email.handleWebhook(ctx, request, provider, { tenant? })`: handle one provider webhook from your own `httpAction`, to filter or route requests first (for example on a shared provider account). `webhookHandler` now calls it.

### Fixed

- A delivery event that arrives before the send is recorded (a fast provider can report one first) is held and applied once the send is recorded, instead of being stored as an orphan and lost (events stored as orphans by 0.1.1 are not re-applied; only events that arrive early under 0.1.2 are adopted).
- A provider 5xx now marks the message `deliveryAmbiguous` (the provider may have it) and is still retried.
- `retrySend` clears `deliveryAmbiguous` when it requeues the message.
- `retrySend` applies test mode again from the stored config and can now return `test` (the return type widens from `queued | suppressed` to `queued | suppressed | test`); nothing is sent in that case.
- A provider acceptance that `run` could not record is recorded by its completion step; a result with no recordable provider id ends the message `failed` and `deliveryAmbiguous` (`RECORD_FAILED`) instead of leaving it `sending`.
- Resend's daily or monthly quota error fails the message at once instead of being retried.
- Addresses containing `"` or `;` are rejected in `from`, `to`, `cc`, `bcc` and `replyTo`, before anything is stored.
- The runtime config is stored only after a webhook request is verified and parsed, or an unsubscribe token verifies: a request or token that fails verification writes nothing.
- Resend inbound sizes given as strings accept digits only.

### Security

- Stored and thrown provider error text keeps only its first line (so no stack frames), replaces URLs with a query string by `[url]`, and drops encoded (for example base64) echoes of secrets.
- A failed inbound fetch or attachment download is recorded with fixed text (at most the HTTP status), never text from the provider's response.

### Documentation

- The README leads with receiving: a "Why convex-email" summary, a link to the live demo (coming soon), and a "Build a mailbox" walkthrough (store inbound mail by thread, list a thread, read the cleaned body, reply in thread, the `handled` flag, and what the app owns).
- Idempotency-key replays: a second `send` with the same key returns the first message whatever its content; the content is not compared.
- README samples are no longer open doors: the send and upload samples call `requireAgent`, and the admin ones (suppressions, unsubscribes, unhandled inbound, retries) and the raw-message hand-in (`receiveFromRouter`, which no longer hard-codes SPF/DKIM/DMARC verdicts) are `internal*` functions. The `handleWebhook` filter sample keeps outbound delivery events (it matches your domain in `from`, `to`, `cc` or `bcc`, and drops junk bodies instead of failing). `tenant` for `handleWebhook` must come from the app; use a purge cut-off of hours or more.

## 0.1.1 — 2026-12-03

- Docs: SES set-up explains the sandbox rule that the sender's IAM policy must also cover each verified recipient's identity (otherwise `AccessDeniedException`). The SES `Message-ID` paragraph describes the shipped behaviour: the send-time `<id@<region>.amazonses.com>` is kept, and SES's bare event id never replaces it. "Not yet verified live" is replaced by what the 2026-12-03 live tests confirmed and what is still open.

## 0.1.0 — 2026-12-03

First release.

- Security: `Authentication-Results` is parsed by clause (RFC 8601 shape); quoted property values and comments can no longer forge an SPF, DKIM or DMARC verdict.
- Provider-neutral Convex component with one client class, `Email`, and adapters for Resend and Amazon SES.
- `send` queues a message and returns its id at once; delivery runs on Workpool lanes (`transactional`, `bulk`) with retries. Message bodies and attachments live in component file storage.
- Credentials come only from the app's `credentials` callback, per use, and are never stored or logged.
- Test mode is on by default: only allowlisted recipients are really sent to.
- Delivery events from both providers (`sent`, `delivered`, `delivery_delayed`, `bounced`, `complained`, `failed`, `rejected`), stored per message, with an optional `onEvent` callback. Hard bounces and complaints add suppressions.
- Per-address suppression and per-category unsubscribe, with RFC 8058 one-click `List-Unsubscribe` headers and signed tokens.
- Inbound mail from Resend receiving and from SES (receipt rule to S3 + SNS), plus `receiveRaw` for a message the app already holds. HTML is cleaned, remote images are flagged, SPF/DKIM/DMARC verdicts are recorded, threads are resolved, and the app's `onInbound` decides whether each message is handled.
- Tenants: a default tenant or one per call, per-tenant webhook routes, tenant-scoped suppression, unsubscribes and credentials.
- Cutover between providers with `sendVia`, keeping one instance's suppressions, unsubscribes and threads.
- `cleanup` removes old bodies, attachments and kept raw MIME while keeping message rows and events.
- Resend inbound now records SPF/DKIM/DMARC from the Receiving API's `authentication` block as provider verdicts, so `trustedAuthServIds` is not needed for Resend.
- Resend inbound dates are read correctly: the JSON-quoted `Date` header is unquoted, and an unparseable one falls back to `created_at`.
- SES: delivery events no longer overwrite the stored Message-ID with SES's bare internal id (`commonHeaders.messageId` has no `@`), so replies to SES-sent mail thread. A stored Message-ID is never replaced by an id without `@`.
- Resend inbound keeps the sender's display name, taken from the `From` header when it names the same address.
- Resend inbound skips an oversized attachment before downloading it even when the API gives its size as a string.
- Inbound mail with HTML but no text part (common for automated senders) now gets `text` derived from the HTML (hidden content, title and images left out), flagged `textFromHtml: true` on the `onInbound` message and the `get` view, so `text` is present whenever the message had any body.
- Inbound HTML keeps inline raster `data:` images (png, jpeg, gif, webp, base64), as Resend may inline cid images that way; SVG and every other `data:` source stay blocked.
