# Website sign-in and sync

Select **Sign in to OmniList** in the Browser Companion. The Website opens its device consent flow. Use your existing Website session or sign in there, then select **Review connection** and **Allow connection**. For older compatible servers, the panel may show a short verification code.

Open **Account library** to view saved entries, ratings and progress. **Refresh from website** fetches account changes. To disconnect a device, use **Disconnect** in the Companion or revoke it from the Website account.

## Reading

- **Scan & Sync this window** prepares eligible reading and game captures in the current browser window. To review a narrower selection, use **Review reading tabs** and **Scan & Sync selected tabs**.
- Reading sync uses the saved-work batch API. The Browser persists an idempotency key before staging a batch, resumes pending work after interruptions, and verifies exact saved source observations through owner-scoped readback.
- **Conflicts** shows edition choices from the Website. A saved resume position remains available while a lookup is deferred or an edition is in review.
- **Resume** opens the saved chapter. **Next** uses a verified next link when available. Observing a new chapter updates the resume position independently of completed progress.
- Enable **Let the Website search public titles in external catalogs when needed** to use available providers. Catalog matching and provider eligibility are Website responsibilities.

## Check a session before leaving tabs behind

1. In Settings, select **View import summary** after Scan & Sync. Refresh the summary after a change. It shows occurrences in the local archive, exclusions, submitted reading rows, distinct sources, continuations, verified account observations and catalog results. One source may need several rows. Repeated tabs can point to one verified observation. **All tabs** keeps each occurrence visible.
2. Open **Needs attention**. Choose an edition in Conflicts, or use **Choose position** and expand **Captured MangaK resume choices**. Opening a capture and selecting **Use as account resume** are separate actions. A chapterless item with no recorded progress may suggest Plan to Read. Inactivity never changes the status.
3. A deferred catalog search may already have a verified account save. Keep tabs with no verified readback or missing positions. **Retry failed reader requests** becomes available for eligible failures once the job finishes and the reader cooldown expires. Refresh to check the retry time. A retry uses the original capture. Never resubmit a whole session to resolve one edition.
4. From an empty profile, sign in and go to **Library** then **Account library**. Select **Show reading recovery**, then **Load saved positions** and **More saved positions** for the remaining pages. Verify the exact links before relying on them. The Website can store a normalized reader destination while the original legacy address stays in your local archive.

The summary reflects the latest checked evidence. Save the receipt before starting another import and protect it like the session archive. A receipt alone cannot restore tabs or authorize cleanup. Keep a separate verified archive for original addresses and window and stack recovery. Scan & Sync never closes tabs.

## Website compatibility

The unpacked manifest grants access to the production Website origin. The Browser checks companion capabilities before using revised workflows, including staged reading, reading progress updates, and game enrollment. Check the [Website repository](https://github.com/rebelshadowrm/OmniList-MEVN) for its current implementation and deployment configuration.

Authentication uses a scoped device session. Session credentials stay outside library backups. The Browser sends selected reading URLs and observations to private account storage during sync. The raw tab archive and custom site rules stay local.
