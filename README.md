# subsonic-mcp

[![Release](https://img.shields.io/github/v/release/mirceanton/subsonic-mcp)](https://github.com/mirceanton/subsonic-mcp/releases/latest)
[![Test](https://img.shields.io/github/actions/workflow/status/mirceanton/subsonic-mcp/test.yaml?branch=main&label=tests)](https://github.com/mirceanton/subsonic-mcp/actions/workflows/test.yaml)
[![License](https://img.shields.io/github/license/mirceanton/subsonic-mcp)](LICENSE)

An [MCP](https://modelcontextprotocol.io) server for music libraries on any **(Open)Subsonic-compatible server**, including [Navidrome](https://www.navidrome.org), Gonic and Airsonic. Connect an assistant over stdio, or use stateless multi-user HTTP with a per-request OpenSubsonic API key.

It talks to the server through the **Subsonic API** (`/rest/*`), which means:

- it works against **any Subsonic server** (Navidrome, Airsonic, Airsonic-Advanced, Gonic, Astiga, …); API-key auth needs a server with the OpenSubsonic `apiKeyAuthentication` extension (Navidrome 0.65+ issues `nds_…` keys), and
- it only ever uses standard Subsonic endpoints, so the same calls are usable from any Subsonic client (e.g. DSub, Subtracks, Sonixd, Symfonium).

No music-specific ML models are bundled: the server fetches rich, compact data (genres, play counts, ratings, favorites, similar tracks) and the LLM does the curation — picking tracks, ordering a playlist, and writing it back through the same API.

## Features

- **Discover the library**: search, get songs/albums/artists, browse directories, list genres.
- **Understand the user**: one-call `get_music_profile` aggregates most-played albums, highest-rated albums, starred songs/albums/artists, what's playing now and the last saved play queue.
- **Recommend**: `get_similar_songs` (per seed track, based on similar-artist metadata like Last.fm/ListenBrainz) and `recommend_similar_songs` (multi-seed, merged + deduplicated pool).
- **Manage playlists**: list, read (with full track lists), create, update (add/remove/rename/reorder), delete, find which playlists contain a song.
- **Annotate**: rate, star/unstar, scrobble.
- **Two transport modes**: stdio for desktop clients, stateless HTTP for multi-user deployments.
- **Multiple auth modes**: plain password, `enc:` hex password, token (`t`+`s`), or an **OpenSubsonic API key** (`apiKeyAuthentication` extension; Navidrome's keys start with `nds_`).

## Install

A running Subsonic-compatible server is required. HTTP mode also requires support for the OpenSubsonic `apiKeyAuthentication` extension.

### Container

Run a released image (replace `<version>` with a version such as `0.1.0`):

```bash
docker run -p 8080:8080 \
  -e MCP_TRANSPORT=http \
  -e SUBSONIC_URL=http://your-subsonic-server:4533 \
  'ghcr.io/mirceanton/subsonic-mcp:<version>'
```

The server URL must be reachable from inside the container. The image runs as non-root user `65532` and listens on port `8080`.

### From source

Requires Node.js ≥ 18.

```bash
git clone https://github.com/mirceanton/subsonic-mcp
cd subsonic-mcp
npm install
npm run build     # outputs to dist/
npm test          # runs the full suite (client + end-to-end MCP over stdio + HTTP)
```

## Transport modes

### stdio (default)

The default mode for local/desktop MCP clients. The server reads credentials from environment variables and runs over stdin/stdout.

```bash
node dist/index.js
```

### HTTP (stateless, multi-user)

Start a stateless HTTP server that creates a fresh Subsonic client and MCP server per POST request, reading the API key from the request's `Authorization: Bearer` header. This is the recommended mode for multi-user deployments where each user has their own API key.

```bash
node dist/index.js --transport http
# or
MCP_TRANSPORT=http node dist/index.js
```

**HTTP transport env vars:**

| Variable | Description | Default |
| --- | --- | --- |
| `MCP_TRANSPORT` | Set to `http` to enable HTTP mode | (stdio) |
| `MCP_HTTP_PORT` | Port to listen on | `8080` |
| `MCP_HTTP_HOST` | Bind address | `0.0.0.0` |
| `SUBSONIC_URL` | Subsonic server base URL (required in HTTP mode) | — |

**HTTP endpoints:**

| Method | Path | Response |
| --- | --- | --- |
| `GET` | `/health` | `200 {"status":"ok","server":"subsonic-mcp","version":"…"}` |
| `POST` | `/mcp` | MCP Streamable HTTP (requires `Authorization: Bearer <apiKey>`) |
| `GET` | `/whoami` | Authenticated probe: `Authorization: Bearer <key>` → `200 {"username":"…"}` (OpenSubsonic `tokenInfo`; on a server without it the key is checked with `ping` and the body is `{}`). `401` + `WWW-Authenticate: Bearer` when the key is missing or the server answers error 40/44; `502` when the Subsonic server fails or cannot be reached. Lets a client tell a bad key from a good one, which `ping` cannot (it answers HTTP 200 either way). |
| `GET` / `DELETE` | `/mcp` | `405 Method Not Allowed` (stateless — POST only) |
| any | anything else | `404 Not Found` |

## Configuration

The server reads its configuration from environment variables:

| Variable | Description | Required |
| --- | --- | --- |
| `SUBSONIC_URL` | Base URL, e.g. `http://localhost:4533` | yes |
| `SUBSONIC_USER` | Username (not needed with apiKey) | with password/token |
| `SUBSONIC_PASSWORD` | Password. May be prefixed with `enc:` for hex-encoded. | one of these |
| `SUBSONIC_TOKEN` + `SUBSONIC_SALT` | Token auth (`token = md5(password + salt)`) | one of these |
| `SUBSONIC_API_KEY` | OpenSubsonic API key (`nds_…`) — no username needed | one of these |
| `SUBSONIC_CLIENT` | Client name sent to the server (default `subsonic-mcp`) | no |
| `SUBSONIC_VERSION` | API version (default `1.16.1`) | no |
| `SUBSONIC_TIMEOUT` | HTTP timeout in ms (default `30000`) | no |

The `NAVIDROME_URL`, `NAVIDROME_USER`, `NAVIDROME_PASSWORD`, `NAVIDROME_TOKEN`, `NAVIDROME_SALT` and `NAVIDROME_API_KEY` variables are supported as aliases for their `SUBSONIC_*` counterparts.

Verify connectivity before wiring it up:

```bash
# With password:
SUBSONIC_URL=http://localhost:4533 SUBSONIC_USER=me SUBSONIC_PASSWORD=secret node dist/index.js --smoke
# Connected to http://localhost:4533 as me (server API version 1.16.1)

# With API key:
SUBSONIC_URL=http://localhost:4533 SUBSONIC_API_KEY=nds_… node dist/index.js --smoke
# Connected to http://localhost:4533 as (apiKey) (server API version 1.16.1)
```

### Auth model for HTTP (per-request API key)

In HTTP mode, each `POST /mcp` must include an `Authorization: Bearer <apiKey>` header. The key is used to build a fresh `SubsonicClient` for that request only — no state is shared between requests. Missing or malformed bearer tokens receive `401` with `WWW-Authenticate: Bearer`. Keys are never logged (only an 8-hex-char SHA-256 prefix).

This mode needs a server that implements the OpenSubsonic `apiKeyAuthentication` extension. **Navidrome 0.65+** does and issues `nds_…` keys. To create one:

1. Open Navidrome → **Settings** (gear icon) → **Players**
2. Create a player (or pick an existing one) → copy its **API key** (starts with `nds_`)
3. The key is scoped to the Subsonic API only and can be revoked at any time

The server sends `apiKey=<key>` (plus `v`, `c`, `f`) on every Subsonic request, in a form-encoded POST body (never in a URL), and never sends `u`/`p`/`t`/`s` in this mode. Navidrome answers error 43 if you mix auth mechanisms and error 44 for an unknown or revoked key; the latter reaches the model as a tool error ("Invalid API key…").

## Tools

### Discovery & browsing
| Tool | Subsonic endpoint | Purpose |
| --- | --- | --- |
| `ping` | `ping` | Connectivity check |
| `get_user` | `getUser` | Current user profile & roles |
| `search` | `search3` | Search artists/albums/songs by keyword |
| `get_song` | `getSong` | Song details (genre, playCount, rating, starred, …) |
| `get_album` | `getAlbum` | Album + full track list |
| `get_artist` | `getArtist` | Artist + albums |
| `get_genres` | `getGenres` | All genres with song/album counts |
| `get_music_directory` | `getMusicDirectory` | Directory children (albums or songs) |
| `get_top_songs` | `getTopSongs` | Most popular songs of an artist (external metadata) |
| `get_similar_songs` | `getSimilarSongs2` | Songs similar to a seed song/artist (external metadata) |
| `get_now_playing` | `getNowPlaying` | What's currently playing |
| `get_play_queue` | `getPlayQueue` | Last saved play queue (recent listening context) |
| `get_starred` | `getStarred2` | Starred songs/albums/artists (favorites) |
| `get_random_songs` | `getRandomSongs` | Random songs, optionally by genre/year |
| `get_songs_by_genre` | `getSongsByGenre` | Songs of a given genre |
| `get_album_list` | `getAlbumList2` | Albums by list type (`frequent`, `highest`, `starred`, `newest`, `recent`, `random`, `byGenre`, `byYear`) |

### Smart composites (built on the above)
| Tool | Purpose |
| --- | --- |
| `get_music_profile` | One-call snapshot of taste + recent listening: most-played albums, highest-rated albums, starred, now playing, last play queue. Ideal first call for "make me a playlist from my tastes". |
| `recommend_similar_songs` | Merged + deduplicated pool of similar songs for several seed tracks. Ideal for "extend this playlist with more tracks like these". |

### Playlists
| Tool | Subsonic endpoint | Purpose |
| --- | --- | --- |
| `get_playlists` | `getPlaylists` | List playlists |
| `get_playlist` | `getPlaylist` | Playlist + full track list |
| `get_song_playlists` | `getPlaylists` + `getPlaylist` | Find all playlists containing a given song (iterates, capped at 200) |
| `create_playlist` | `createPlaylist` | Create playlist (with optional initial songs) |
| `update_playlist` | `updatePlaylist` | Add songs (`songIdsToAdd`), remove by index, rename, set comment/public |
| `reorder_playlist_track` | `createPlaylist` (with `playlistId`) | Replaces the playlist's song list with the given order (Navidrome keeps the name and the order); guarded to a permutation of the current tracks |
| `delete_playlist` | `deletePlaylist` | Delete a playlist |

### Annotation
| Tool | Subsonic endpoint | Purpose |
| --- | --- | --- |
| `set_rating` | `setRating` | Rate 1–5 |
| `star` / `unstar` | `star` / `unstar` | Toggle favorites |
| `scrobble` | `scrobble` | Report plays / now playing |

## Tool mapping (blakeem/navidrome-mcp → this server)

If you're migrating from `blakeem/navidrome-mcp` (the MCP server that uses Navidrome's native API), here's how the tools map:

| blakeem tool | This server's tool | Notes |
| --- | --- | --- |
| `search_all`, `search_songs`, `search_albums`, `search_artists` | `search` | One combined tool via `search3` |
| `get_song`, `get_album`, `get_artist` | same names | |
| `list_starred_items` | `get_starred` | |
| `list_playlists` | `get_playlists` | |
| `get_playlist`, `get_playlist_tracks` | `get_playlist` | Tracks are always included |
| `get_song_playlists` | `get_song_playlists` | Iterates all playlists; capped at 200 |
| `create_playlist` | `create_playlist` | |
| `update_playlist`, `add_tracks_to_playlist`, `remove_tracks_from_playlist` | `update_playlist` | One tool: `songIdsToAdd` and `songIndexesToRemove` |
| `reorder_playlist_track` | `reorder_playlist_track` | Pass exactly the playlist's current song IDs in the new order; an empty, partial or extended list is refused (use `update_playlist` to add or remove) |
| `list_top_rated` | `get_album_list` type `highest` | Albums only (no song-level top rated in Subsonic) |
| `list_most_played` | `get_album_list` type `frequent` | Albums only |
| `list_recently_played` | `get_now_playing` + `get_play_queue` | Partial: no full play history in Subsonic |
| `get_tag_distribution` | `get_genres` | Genres, not tags |
| `list_tag_values` | — | **Cannot be ported.** Navidrome tags are native-API only; Subsonic has no equivalent. |

### Which tools change data

For agents that gate writes behind approval, the tools that modify the library or the account are: `create_playlist`, `update_playlist`, `reorder_playlist_track`, `delete_playlist`, `set_rating`, `star`, `unstar` and `scrobble`. Every other tool is read-only.

## Wiring it up

### opencode (stdio)

Add the server to `opencode.json` (see `opencode.example.json`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "subsonic": {
      "type": "local",
      "command": ["node", "/path/to/subsonic-mcp/dist/index.js"],
      "environment": {
        "SUBSONIC_URL": "http://localhost:4533",
        "SUBSONIC_USER": "your-user",
        "SUBSONIC_PASSWORD": "your-password"
      }
    }
  }
}
```

### opencode (HTTP, multi-user)

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "subsonic": {
      "type": "remote",
      "url": "http://localhost:8080/mcp",
      "headers": {
        "Authorization": "Bearer nds_your_api_key_here"
      }
    }
  }
}
```

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "subsonic": {
      "command": "node",
      "args": ["/path/to/subsonic-mcp/dist/index.js"],
      "env": {
        "SUBSONIC_URL": "http://localhost:4533",
        "SUBSONIC_USER": "your-user",
        "SUBSONIC_PASSWORD": "your-password"
      }
    }
  }
}
```

### Any other MCP client

**stdio:** Point it at `node /path/to/subsonic-mcp/dist/index.js` with the environment variables above.

**HTTP:** Point it at `http://host:port/mcp` with an `Authorization: Bearer nds_…` header.

## Subsonic API compatibility

The MCP server is a thin, dependency-light Subsonic client: its tools use standard `/rest/<endpoint>` calls, with some combining multiple calls. Because of this:

- A Subsonic client can reproduce any tool's effect by calling the corresponding endpoint directly.
- The server works against any Subsonic-compatible server, not only Navidrome.

### Auth modes on the wire

| Mode | Params sent | When to use |
| --- | --- | --- |
| Password | `u`, `v`, `c`, `f=json`, `p` | stdio, desktop clients |
| Token | `u`, `v`, `c`, `f=json`, `t`, `s` | stdio, more secure than password |
| API key | `v`, `c`, `f=json`, `apiKey` | HTTP mode, multi-user, Navidrome 0.65+ |

**Important:** Never mix `apiKey` with `u`/`p`/`t`/`s`. Navidrome returns error 43 ("Multiple conflicting authentication mechanisms").

Notes on the endpoints used (as implemented by Navidrome):

- `getSimilarSongs2` / `getTopSongs` rely on external metadata (Last.fm/ListenBrainz/Spotify) — if that isn't configured, they may return empty lists. `recommend_similar_songs` reports per-seed failures so the LLM can fall back to `get_songs_by_genre` / `get_album_list`.
- `getAlbumList2` type `recent` means *recently added*, not *recently played*; recent listening is covered by `getNowPlaying` and `getPlayQueue`.
- Album/song IDs are server-side (Navidrome UUIDs); always fetch IDs via the read tools before writing.

## Development

```bash
npm run typecheck   # tsc --noEmit
npm run build       # compile to dist/
npm test            # client unit tests + end-to-end MCP tests over stdio and HTTP
```

Tests run against an in-memory mock Subsonic server (`test/mock-server.mjs`), no real server needed.

## Upstream

This is a fork of [sergioska/navidrome-mcp](https://github.com/sergioska/navidrome-mcp) (MIT, © 2026 Sergio Sicari; the original license and copyright are kept in `LICENSE`), renamed to `subsonic-mcp` because it is not Navidrome-specific, with the following additions:

- **OpenSubsonic API key authentication** (`nds_…`, Subsonic `apiKey` param) for servers with the OpenSubsonic `apiKeyAuthentication` extension (Navidrome 0.65+)
- **Stateless HTTP transport** (`--transport http`) for multi-user deployments — per-request `Authorization: Bearer <apiKey>`, no shared state
- **`reorder_playlist_track`** and **`get_song_playlists`** tools
- **Docker image** published at `ghcr.io/mirceanton/subsonic-mcp`

## License

MIT

Copyright (c) 2026 Sergio Sicari
