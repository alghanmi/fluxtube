# Choosing what reaches your playlists

FluxTube adds every unread YouTube entry in a mapped Miniflux category to that category's playlist. It has no filters of its own apart from **Skip Shorts**. Everything else is decided in Miniflux: which category a feed is in, and the feed's filter rules.

This guide shows how to use both. Miniflux's own [rules reference](https://github.com/miniflux/v2/blob/main/docs/rules.md) has the full syntax.

## Pick the right tool

| You want to                                     | Use                                                                                  |
| ----------------------------------------------- | ------------------------------------------------------------------------------------ |
| Send a channel to a playlist                    | Put its feed in the category mapped to that playlist                                 |
| Drop Shorts from a whole category               | **Skip Shorts** on the mapping, or a block rule on each feed                         |
| Drop a series or topic from a channel           | An entry blocking rule on that feed                                                  |
| Keep one series from a channel                  | An entry allow rule on that feed                                                     |
| Send one series to a different playlist         | A second feed for the channel (see [below](#split-one-channel-across-two-playlists)) |
| Follow a channel in Miniflux but not on YouTube | Put its feed in a category you do not map                                            |

One category can feed one playlist or several, and several categories can share a playlist.

## Subscribe to a channel

Each channel has a feed. The channel ID starts with `UC`:

```
https://www.youtube.com/feeds/videos.xml?channel_id=UCxxxxxxxxxxxxxxxxxxxxxx
```

To leave out Shorts and live streams, use the channel's long-form uploads playlist. Replace the leading `UC` of the channel ID with `UULF`:

```
https://www.youtube.com/feeds/videos.xml?playlist_id=UULFxxxxxxxxxxxxxxxxxxxxxx
```

YouTube does not document the `UULF` form, so it could stop working. Both feeds list only the latest videos (about 15), and YouTube sometimes answers with a 404 or 503 for a while. Miniflux retries by itself.

## Write filter rules

Open the feed in Miniflux, choose **Edit**, and use these two fields:

- **Entry Blocking Rules**: an entry that matches any line is ignored.
- **Entry Allow Rules**: only an entry that matches a line is kept.

Each line is `Field=regex`. `EntryTitle` and `EntryURL` are the useful fields for YouTube. Expressions use [RE2 syntax](https://golang.org/s/re2syntax) and are case-sensitive unless they start with `(?i)`. Blocking rules run before allow rules.

| Goal                         | Field | Rule                                 |
| ---------------------------- | ----- | ------------------------------------ |
| Drop Shorts                  | Block | `EntryURL=(?i)youtube\.com/shorts/`  |
| Drop a podcast series        | Block | `EntryTitle=(?i)\bExample Podcast\b` |
| Drop anything marked as live | Block | `EntryTitle=(?i)\blive\b`            |
| Keep only one series         | Allow | `EntryTitle=(?i)\bExample Show\b`    |

Some channels end a show's titles with a fixed suffix, such as `… | Example Show`. Match the separator too, so a video that only mentions the show is not caught. `|` has a meaning in regex, so escape it:

```
EntryTitle=(?i)\|\s*Example Show\b
```

Before you rely on a rule, compare it with the channel's recent titles. A creator can change how a series is titled, and hashtags are rarely used consistently.

**Rules apply when Miniflux fetches an entry.** They do not remove entries you already have. Mark those read yourself.

**Blocking and Skip Shorts differ.** A blocked entry never reaches Miniflux. Skip Shorts lets it in, then marks it read. Both recognise a Short only by its `/shorts/` link.

## Split one channel across two playlists

For example, a weekly show should go to one playlist and the channel's other videos to another. A feed belongs to one category, so use two feeds:

1. Subscribe to the channel a second time, using the `UULF` address. Put this feed in the show's category and give it an **allow** rule for the show's title.
2. On the original channel feed, add a **block** rule with the same expression.

The two rules must be opposites. If they overlap, the same video is added to both playlists, and removing it from one marks only that entry read. If they leave a gap, some videos reach neither.

Create the second feed before you add the block rule, so no episode is missed in between.

## Move feeds without flooding a playlist

A new feed arrives with its latest videos unread. If its category is mapped, the next sync adds them all. The same happens when you map a category that already has unread entries, or change its playlist.

To start from empty:

1. Subscribe to the feed in a category that is **not** mapped.
2. Mark its entries read.
3. Move the feed to the mapped category.

For an existing category, mark its entries read before you map it or change its playlist. To start with the backlog instead, skip that step. Each video added costs 50 of YouTube's 10,000 daily quota units.

## How entries are marked read

- Remove a video from its playlist, and FluxTube marks the Miniflux entry read at the next removal check. By default that is within 2 hours.
- Marking an entry read in Miniflux does **not** remove the video from the playlist. FluxTube never removes videos.
- Entries in a mapped category that are not YouTube videos stay unread.
- To retire a playlist, remove its mapping, then delete the playlist on YouTube. FluxTube marks its remaining entries read.

[`architecture.md`](./architecture.md#pass-1--pass-2-algorithm) describes the algorithm.

## Keep a copy of your setup

Miniflux's OPML export (**Feeds → Export**) holds feeds, categories and, in recent versions, the filter rules. Import it into another Miniflux to recreate the setup. The [Miniflux API](https://miniflux.app/docs/api.html) reads and writes both rule fields too (`block_filter_entry_rules` and `keep_filter_entry_rules`), if you would rather keep your setup in a file and apply it with a script.

An imported feed arrives with its latest videos unread. Mark them read before you map their categories.

FluxTube's nightly backup holds its own mappings, not your Miniflux feeds or rules.
