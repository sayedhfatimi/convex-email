# Guides

These guides are walkthroughs of building products on the receiving side of the component. Every code sample in them is type-checked, because it comes from `example/convex/guides/`.

The live demo at [demo.convex-email.dev](https://demo.convex-email.dev) shows the same ideas running: incoming mail as tickets, grouped by thread.

- [Build a support desk](support-desk.md): mail to one address becomes a ticket per thread with a status and an assignee, and the key idea is that the thread, not the sender, decides which ticket a message belongs to.
- [Reply by email](reply-by-email.md): people answer your notification emails and the answer is posted as their comment, and the key idea is to act only when the component shows the message answers a notification you sent to that person.
- [Build a team inbox per tenant](team-inbox.md): each tenant gets its own inbound address and its own inbox, and the key idea is working out the tenant from the recipient address when your provider account does not tell the component.
- [Forward to a person](forward-to-a-person.md): mail to a reserved address, or a message someone picks, is forwarded to a person, and the key idea is that your app owns who may receive what while the component owns how it is forwarded.
