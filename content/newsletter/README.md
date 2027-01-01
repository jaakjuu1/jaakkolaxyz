# Newsletter issue drafts

This folder is documentation and an example. Runtime drafts are **not** stored
here.

The weekly job writes unpublished drafts through one of the two interfaces in
[docs/newsletter.md](../../docs/newsletter.md):

1. `POST /api/newsletter/drafts` with `Authorization: Bearer $NEWSLETTER_DRAFT_TOKEN`
2. A markdown file dropped in `$NEWSLETTER_INBOX_DIR` (default `data/newsletter/inbox/`)

See `example-issue.md` for the markdown shape. Dropping a file never publishes
and never sends.
