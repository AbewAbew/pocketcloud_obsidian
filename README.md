# Obsidian Pocketbook Cloud Highlights Plugin

An Obsidian (https://obsidian.md) plugin that imports the highlights and notes you make on your [Pocketbook E-Ink reader](https://pocketbook.de/) or in the [Pocketbook app](https://play.google.com/store/apps/details?id=com.obreey.reader&hl=de&gl=US), using a [Pocketbook Cloud](https://cloud.pocketbook.digital) account. It also tracks your reading, with streaks, a heatmap, a calendar and goals, and shows your library as a bookshelf.

Only works for "login with password" accounts.

## Features

- **Highlight import.** One note per book, rendered with your own Liquid templates. Each sync downloads only highlights that are not in the note yet. Note properties such as progress and status are refreshed. Properties you added yourself are kept, and tags are merged, never removed.
- **Reading dashboard** (ribbon icon or *Open reading dashboard*):
  - pages today against a daily goal
  - reading streak (worked out from your reading history, so restarts and missed syncs don't break it)
  - yearly book goal with a pace marker
  - currently reading, with covers, page counts and time-left estimates
  - yearly heatmap and a monthly calendar with covers
  - recent activity, statistics, and a random "Spark of Memory" highlight
- **Library** as a bookshelf or a wall of realistic spines. Each spine is generated from the book's own cover: a paperback continuing the cover art, a cloth hardcover with gold foil and gilt rules, or a leather binding with raised bands and a title label. Thickness comes from the page count. Books in progress get a ribbon bookmark, finished books a gold star. Search, filters with counts, sorting, and a wishlist with Goodreads search.
- **Highlights hub** (ribbon icon or *Open highlights hub*): every highlight from every book, with full-text search and filters by book, colour and "with my notes". Each highlight can be opened at its place in the note, copied, or turned into a shareable quote card. A **daily review** brings back a few highlights each day with spaced repetition, so passages you value stay with you.
- **Reading pace**: pages per week, time-of-day and weekday patterns, typical session length, reading speed and finish-date predictions. Reading speed is *measured* from timed sessions when auto-sync captures a session more than once, and otherwise uses an estimate you can set.
- **Book details**: rating, description, genres and reviews from Goodreads (and Hardcover with an API key), "readers also enjoyed", one click to your highlights note, and one click to use the real page count.
- **Covers** are downloaded once into your covers folder. Pocketbook's cover links expire; the saved copies don't.
- **Background sync.** Optional automatic sync with a progress notice. Syncs never overlap, and one failing book doesn't stop the rest.
- **Works offline.** The last known library is cached, so the dashboard opens instantly.

## Setup

1. Open *Settings → Pocketbook Cloud Highlight Importer*.
2. Enter your Pocketbook Cloud e-mail and click **Log in**. Your password is only used to log in and is never stored (a refresh token is).
3. Pick a **notes folder** for the imported books.
4. Click **Sync now**, or run *Sync now* from the command palette.

If your account has several shops, the shop is detected when you log in. You can override it in the *Shop* field.

## Commands

- *Sync now (import highlights & reading progress)*
- *Open reading dashboard*
- *Open library*
- *Open highlights hub (search & daily review)*
- *Find a book and add it to the wishlist*
- *Clear recent activity log* / *Reset all tracking data*

## Templates

Page fields: `title, authors, isbn, year, publisher, tags, description, rating, pages, cover_url, read_url, progress, status, uploaded_at` (and `id, fast_hash, calibre_id, hardcover_id, hardcover_slug, book_uuid`).

Highlight fields: `uuid, quote, note, color, created_at, view_url`.

Extra filters: `tagify`, `prepend_each_newline`. Keep the `%%begin-highlight-{{ uuid }}%%` marker. It is how the plugin recognises highlights it has already imported.

## Development

```bash
npm install
npm run build                                       # type-check + bundle main.js
OBSIDIAN_VAULT=/path/to/vault npm run install-vault # build and copy into a vault (backs up the old files)
```

## License

It's AGPL-3.0 licensed, since the used library "epub-cfi-resolver" is AGPL-3.0. I would have made it ISC-licensed otherwise.
