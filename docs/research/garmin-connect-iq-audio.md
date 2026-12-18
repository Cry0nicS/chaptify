# Garmin Connect IQ audio content provider: research for a Chaptify watch app

Researched 2026-12-15. The question: what does a Garmin Connect IQ "audio content provider" app need from the Chaptify server so a watch can download a book's chapter files over Wi-Fi and play them in the native media player without a phone?

Each claim carries a link. Garmin API reference pages were read in their "Generated Dec 8, 2026" build. Prior-art repos were read at the commits linked below. **UNVERIFIED** marks a claim that has no primary Garmin source, comes only from prior art or forum posts, or is an inference.

Link legend (URLs are defined as Markdown reference links at the end of the file): `[ACPA]` AudioContentProviderApp, `[Media]` Toybox.Media, `[Comms]` Toybox.Communications, `[FAQ-ACP]` Garmin's "How do I create an Audio Content Provider?", `[AppTypes]` App Types guide, `[DL]` Downloading Content guide.

---

## 1. Architecture of an audio content provider app

**App type and entry class**

- The manifest app type is `audio-content-provider-app`. The app type "determines where your app appears on the device and which APIs the app can use" ([Manifest][manifest]). `Toybox.Media` is available only to this app type, from API 3.0.0 ([AppTypes][apptypes]).
- The app class extends `Application.AudioContentProviderApp` (API 3.0.0), which extends `AppBase` "and adds methods for getting different initial view types based on the mode the app starts in" ([ACPA][acpa]).

**Entry points** ([ACPA][acpa] unless noted)

| Method                           | Returns                          | Notes                                                                                                                                                                                                                |
| -------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getContentDelegate(args)`       | `Media.ContentDelegate`          | Must be overridden, or the app crashes. The system uses it "to get and iterate through media content on the device". `args` is whatever was passed to `Media.startPlayback(args)` ([Media][media]).                  |
| `getPlaybackConfigurationView()` | `[View, Delegate?]`              | Must be overridden. It is "the main view when launched by the media player" ([AppTypes][apptypes]).                                                                                                                  |
| `getSyncConfigurationView()`     | `[View, Delegate?]`              | Must be overridden. Garmin also says: "Sync Configuration has been deprecated. We recommend providing the user a mechanism to download content inside of the playback configuration" ([AppTypes][apptypes]).         |
| `getProviderIconInfo()`          | `Media.ProviderIconInfo` or null | The provider icon.                                                                                                                                                                                                   |
| `getSyncDelegate()`              | `Communications.SyncDelegate`    | Use `AppBase.getSyncDelegate()` ([AppBase][appbase]). The ACPA variant, which returns the older `Media.SyncDelegate`, is deprecated and "may be removed after System 9" ([ACPA][acpa], [Media.SyncDelegate][msync]). |

**Modes and lifecycle**

- The current guide lists three contexts: Playback Configuration, Sync ("The device activates Wi-Fi and allows the audio content provider to request content for later offline playback"), and Playback ("tells the media player what to play") ([AppTypes][apptypes]). Older docs and the Garmin sample list four modes, the fourth being Configure Sync ([MonkeyMusic README][mm-readme], [blog][blog]).
- Each mode is a separate launch of the app. `Communications.startSync()` (API 3.1.0) does "Exit the AppBase and launch it in sync mode". `startSync2({:message})` (API 4.0.4) does the same with a message to show ([Comms][comms]). `Media.startPlayback(args)` "Exits the app and relaunches it in playback mode" ([Media][media]).
- Sync sequence from the guide: the app calls `startSync()`. The system terminates the app, relaunches it in sync mode and calls `getSyncDelegate()`. If `isSyncNeeded()` returns true, it calls `onStartSync()`. The app chains `makeWebRequest` calls, reports progress with `notifySyncProgress(0..100)`, and must end with `notifySyncComplete(errorOrNull)`. When the user cancels, the system calls `onStopSync()`. The app should then call `cancelAllRequests()` and `notifySyncComplete()` ([DL][dl], [Comms.SyncDelegate][csync]).
- Per the docs the system can also start a sync on its own; this was never seen on real firmware, which is why Chaptify tells the user to choose "Sync now". If `isSyncNeeded()` returns false, "the system does not call `onStartSync()` when a sync is triggered for this application" ([Comms.SyncDelegate][csync]). The user is prompted to sync after configuration, and if they agree "the device will activate Wi-Fi, and upon connection the system will request the app create a SyncDelegate" ([FAQ-ACP][faq-acp]).
- Prior art on system-started syncs (UNVERIFIED as platform rules):
    - WatchShelf warns that an `isSyncNeeded()` that stays true makes "the OS ... endless no-op syncs". It reports that Garmin-initiated automatic work happens while the watch is charging ([WatchShelf Constants.mc][ws-const], [WatchShelf README][ws-readme]).
    - AbConnect makes system syncs opt-in with a "Follow system sync" setting ([AbConnect SyncDelegate][ab-sync]).
    - WatchShelf reports that some firmware drops the error text passed to `notifySyncComplete()` and shows only "Transfer failed" ([WatchShelf Constants.mc][ws-const]).

**Getting onto the device and into the Music menu**

- Users install provider apps from the Connect IQ Store. On the watch: hold DOWN for music controls, hold MENU, choose _Music Providers_, then pick a connected provider or _Add Provider_. Downloading requires Wi-Fi, and the watch may ask to be on external power ([fēnix 7 manual][man-dl]).
- In the Garmin Connect phone app: Garmin Devices, then the watch, then _Music > Music Providers_. Pick an installed provider or _Get Music Apps_ ([Approach S70 manual][man-connect]).
- Sideloading during development: VS Code "Monkey C: Build for Device" produces "a side loaded PRG" ([VS Code ext][vscode]). Prior art copies the `.prg` into `GARMIN/APPS/`, and the app then shows under the watch's Music providers ([WatchShelf README][ws-readme]).

---

## 2. Downloading audio

**The call** ([Comms][comms])

- `Communications.makeWebRequest(url, params, options, callback)`, with `:responseType => HTTP_RESPONSE_CONTENT_TYPE_AUDIO` (API 3.0.0, value 4) and `:mediaEncoding => Media.ENCODING_*`.
- For AUDIO, the response "Content type string must be of the "audio/*" format". A content-type mismatch returns `-1002 UNSUPPORTED_CONTENT_TYPE_IN_RESPONSE`.
- `:fileDownloadProgressCallback(totalBytesTransferred, fileSize)` exists from API 3.2.0 and works only for media downloads. `fileSize` "can be null if file size cannot be determined from the server", so send `Content-Length`.
- `:headers` takes a dictionary, so `Authorization: Bearer …` is possible. AbConnect does exactly this for audio downloads ([AbConnect ProxyClient.mc][ab-client]).
- On success the callback's `data` is a `Media.ContentRef`. Garmin's sample stores `data.getId()` ([MonkeyMusic SyncDelegate][mm-sync]). SubMusic treats any other type as a bad response ([SubMusic Api.mc][sm-api]).
- HLS also exists: `HTTP_RESPONSE_CONTENT_TYPE_HLS_DOWNLOAD` (3.0.10) with `:maxBandwidth`. The content type must be `application/vnd.apple.mpegurl` or `audio/mpegurl` ([Comms][comms]). No prior art reviewed here uses it.

**Encodings** ([Media][media])

- `Media.Encoding` values: `ENCODING_ADTS`=1, `ENCODING_MP3`=2, `ENCODING_M4A`=3, `ENCODING_WAV`=4. There is no FLAC, Opus or "M4B" constant.
- Garmin's sample server maps mp3 to `audio/mpeg`, m4a to `audio/mp4` and adts to `audio/aac`, and sends `Content-Length` ([MonkeyMusic media.py][mm-server]). SubMusic uses the same mapping and adds WAV for `audio/wav` and related types. It treats `audio/x-flac` as unsupported ([SubMusic Utils.mc][sm-utils]).
- **M4B:** Garmin documents no M4B container. Serving an M4B-style file (AAC in an MP4 container) as `audio/mp4` with `ENCODING_M4A` probably works, because it is the same container family, but this is UNVERIFIED.
- SubMusic's author: "Mp3 is the safest bet always, as e.g. m4a is not always supported". The issue reporter saw M4A files skip or hang the watch ([SubMusic #89][sm-89]). (UNVERIFIED, from prior art.)
- WatchShelf moved from raw ADTS to AAC in an M4A container. Its reason: the native player derives track duration by parsing the cached file, and raw ADTS carries no duration, so the player showed no elapsed or total time ([WatchShelf SyncDelegate.mc][ws-sync]). (UNVERIFIED, from prior art.)
- AbConnect re-encodes everything, including M4B books cut on chapters, to MP3 and downloads it with `ENCODING_MP3` ([AbConnect README][ab-readme], [ProxyClient.mc][ab-client]).

**Storage and encryption**

- "As the data is written to the filesystem the content is encrypted; no un-encrypted content ever gets written to the filesystem". Files sit in hidden folders and are encrypted with AES-128, and each app gets its own sandbox ([FAQ-ACP][faq-acp]).
- `Media.resetContentCache()` deletes the cached media "and reset[s] the encryption key". `deleteCachedItem(ContentRef)` deletes one item. `getCacheStatistics()` returns the cache `capacity` and `size` in bytes ([Media][media], [CacheStatistics][cache]).
- WatchShelf says the media-cache budget for Connect IQ music apps "can be much smaller than the watch's free space" ([WatchShelf README][ws-readme]). The budget per device is UNVERIFIED. Read `getCacheStatistics()` at runtime.
- When the filesystem is full, the request fails with `STORAGE_FULL` (-1000) ([Comms][comms]).

**Transport: Wi-Fi or phone**

- `makeWebRequest` "can be used when connected to WiFi or a mobile device over Bluetooth" ([Comms][comms]).
- Sync mode exists because "the Bluetooth low energy (BLE) link to Garmin Connect Mobile is too slow for downloading some content" ([DL][dl]). In sync mode "the device activates Wi-Fi" ([AppTypes][apptypes]).
- `checkWifiConnection(cb)` (3.2.0) reports `:wifiAvailable` and a `WIFI_CONNECTION_STATUS_*` reason. Reasons include `UNSUPPORTED`, `LOW_BATTERY` and `NO_ACCESS_POINTS` ([Comms][comms]).
- Whether audio can download over BLE outside sync mode is UNVERIFIED. All prior art downloads audio only inside Wi-Fi sync. Small JSON calls, such as progress pushes, do go over the phone outside sync ([AbConnect app README][ab-app]).

**HTTPS and certificates**

- `-1001 SECURE_CONNECTION_REQUIRED`: "an https connection is required for the request" ([Comms][comms]).
- The Garmin sample tells developers to disable _Settings > Use Device HTTPS Requirements_ in the simulator to reach the local HTTP server. It notes: "When you deploy your app however, any endpoints you connect to should be secured with HTTPS" ([MonkeyMusic README][mm-readme]).
- A forum post quotes a Garmin blog: "Connect IQ will require that calls to makeWebRequest communicate only with ATS compliant servers" ([forum 5244][f-ats]). This is a secondary quote; the original blog was not found.
- Prior art reports that self-signed certificates do not work on watches; use a public CA such as Let's Encrypt. Overly strict TLS cipher lists can fail, and one working nginx config allows `TLSv1.3 TLSv1.2` with `EECDH+AESGCM:EDH+AESGCM:AES256+EECDH:AES256+EDH` ([SubMusic README][sm-readme], [SubMusic #89][sm-89], [SubMusic #42 comment][sm-42]). (UNVERIFIED as a Garmin rule.)
- SubMusic says custom ports such as `:4040` are "not supported, so use ports 80 and 443 only" ([SubMusic README][sm-readme]). (UNVERIFIED.)

**Size, timeout and concurrency limits**

- **Garmin documents no per-file size limit for audio.**
- Relevant errors ([Comms][comms]):
    - `-402 NETWORK_RESPONSE_TOO_LARGE`, "Serialized response was too large"
    - `-403 NETWORK_RESPONSE_OUT_OF_MEMORY`
    - `-300 NETWORK_REQUEST_TIMED_OUT` (no duration is documented)
    - `-1004 REQUEST_CONNECTION_DROPPED`
    - `-1005 UNABLE_TO_PROCESS_MEDIA`, "Downloaded media file was unable to be read"
- "The number of active requests running in parallel is limited", and `BLE_QUEUE_FULL` (-101) means too many requests ([Comms][comms]). Every sample and prior-art app downloads files one at a time ([MonkeyMusic SyncDelegate][mm-sync]).
- What prior art does about size (all UNVERIFIED):
    - WatchShelf: "A watch can't download a file that big in one request" (200 MB to 1 GB books). It serves 3-minute AAC/M4A chunks of about 2 MB. A 25-hour book becomes about 500 chunks ([WatchShelf README][ws-readme]).
    - AbConnect: MP3 segments of at most `MAX_FILE_DURATION_SECONDS=3600`, at 64 kbps per channel. Its target device is the fēnix 7X Pro ([AbConnect config.py][ab-config], [deploy README][ab-deploy]).
- JSON responses are bounded by the app's heap:
    - SubMusic: about 20 to 25 songs per non-paged playlist response, or `-402`, plus an "Out of Memory" crash ([SubMusic README][sm-readme], [#89][sm-89]).
    - AbConnect pages its segment list at 4096 bytes of JSON ([AbConnect api.py][ab-api]).
- Resuming a partly downloaded file: no Range or resume option exists in the `makeWebRequest` options ([Comms][comms]). A failed transfer must therefore be requested again in full (inference).
- **Number of files:** Garmin documents no limit. The practical limit is the media-cache capacity ([CacheStatistics][cache]) plus app Storage (see section 4).

---

## 3. Playback

**Who controls what** ([FAQ-ACP][faq-acp], [ContentDelegate][cdel], [ContentIterator][citer])

- "Playback is driven by the media player, but the app can decide what media player controls to display and what content to play."
- `ContentDelegate.getContentIterator()` returns the app's own `ContentIterator`, which implements `get()`, `next()`, `previous()`, `peekNext()`, `peekPrevious()`, `canSkip()`, `shuffling()`, `repeatMode()` and `getPlaybackProfile()`.
- **The app controls order and next/previous.** The player asks the iterator, and the iterator returns `Media.Content` or null when no tracks remain. Chapter order is therefore whatever the app's iterator returns, not the file's tags.
- Each `Media.Content` is built from `getCachedContentObj(ContentRef)`, which returns the persisted object with its metadata ([Media][media]).
- `ContentMetadata` fields are `title`, `artist`, `album`, `genre` and `trackNumber` ([ContentMetadata][meta]).
- SubMusic reads the metadata embedded in the downloaded file and fills in `title`/`artist` when the file lacks them ([SubMusic ContentIterator.mc][sm-iter]). So ID3 or MP4 tags are what the player shows by default (UNVERIFIED that every firmware reads every tag).
- `resetContentIterator()` resets to the start of the current playlist. Handlers also exist for `onShuffle`, `onRepeat`, `onThumbsUp`/`onThumbsDown` and `onCustomButton` ([ContentDelegate][cdel]).

**PlaybackProfile** ([PlaybackProfile][profile], [Media][media])

- `playbackControls` lists which controls render: `PLAYBACK_CONTROL_NEXT`, `PREVIOUS`, `SKIP_FORWARD`, `SKIP_BACKWARD`, `PLAYBACK`, `SHUFFLE`, `REPEAT` and so on. Custom buttons are also allowed.
- `skipForwardTimeDelta` and `skipBackwardTimeDelta` (4.2.4) default to 30 s. A non-default value needs a custom icon.
- `skipPreviousThreshold` sets how many seconds in a "back" press restarts the track. `requirePlaybackNotification` and `playbackNotificationThreshold` set the seconds before a "played" notify.
- `Media.requestPlaybackProfileUpdate()` (3.0.3) makes the player re-read the profile ([Media][media]).

**Resume position**

- `Media.ActiveContent(contentRef, metadata, playbackStartPos)` sets the start position in **seconds** ([ActiveContent][active]).
- The app must persist the position itself and return `ActiveContent` from the iterator. SubMusic does this in podcast mode, and AbConnect does it "so playback can resume in the middle of a chapter" ([SubMusic ContentIterator.mc][sm-iter], [AbConnect app README][ab-app]).

**Events: `ContentDelegate.onSong(contentRefId, songEvent, playbackPosition)`**

- `playbackPosition` is "The time the song has been playing in seconds, or a PLAYBACK_POSITION_* value" ([ContentDelegate][cdel]).
- `SongEvent` values ([Media][media]):

| Value | Event                                 |
| ----- | ------------------------------------- |
| 0     | `START`                               |
| 1     | `SKIP_NEXT`                           |
| 2     | `SKIP_PREVIOUS`                       |
| 3     | `PLAYBACK_NOTIFY` (threshold reached) |
| 4     | `COMPLETE`                            |
| 5     | `STOP`                                |
| 6     | `PAUSE`                               |
| 7     | `RESUME`                              |
| 8     | `SKIP_FORWARD` (4.2.4)                |
| 9     | `SKIP_BACKWARD` (4.2.4)               |

- The position is **per file**, so book-absolute progress must be derived from the chapter's offset. WatchShelf adds each chunk's start offset ([WatchShelf ContentDelegate.mc][ws-cd]).
- WatchShelf also notes that START fires at every part boundary and that some firmware sends a trailing notify/pause/stop event ([WatchShelf ContentDelegate.mc][ws-cd]). (UNVERIFIED.)

**Reporting progress back**

- Garmin's intended pattern: "store the reporting information for each play ... and send it back to the provider via web calls, or during sync", kept in `Application.Storage` ([FAQ-ACP][faq-acp]).
- Network availability during playback is UNVERIFIED as a platform guarantee. Prior art:
    - AbConnect pushes progress on PAUSE or STOP over the phone (Bluetooth) and retries. Otherwise it pushes at the next Wi-Fi sync ([AbConnect README][ab-root], [ContentDelegate.mc][ab-cd]).
    - WatchShelf keeps a "dirty" local position, pushes it live when online, and otherwise flushes it at the next sync ([WatchShelf ContentDelegate.mc][ws-cd]).
    - SubMusic queues "scrobbles" on `PLAYBACK_NOTIFY` and uploads them at the next sync ([SubMusic ContentDelegate.mc][sm-cd], [SubMusic README][sm-readme]).
- **Conflict rule in prior art:** AbConnect resolves conflicts with "The newer timestamp wins, and a tie goes to the watch", and the server answers where the watch should jump ([AbConnect api.py][ab-api]).

---

## 4. Configuration and auth

**Where users configure things**

- _On-watch views_ (Menu2 or CustomMenu) from the playback-configuration and sync-configuration entry points ([blog][blog], [ACPA][acpa]).
- _App settings_ are defined in `resources/settings.xml` against `properties.xml`. They "can be modified in the Connect IQ Store app, the Garmin Connect app, or Garmin Express".
    - Setting types: `list, boolean, numeric, alphaNumeric, phone, email, url, date or password`.
    - `AppBase.onSettingsChanged()` fires when settings change while the app runs ([Settings][settings]).
    - SubMusic takes server URL, user and key this way ([SubMusic settings.xml][sm-settings]).
- Sideloaded apps get no phone settings. WatchShelf: "Sideloaded installs have no phone settings (a Connect IQ limitation)". It falls back to on-watch text entry, which takes about 359 button presses on keyboard-less watches ([WatchShelf README][ws-readme]). (UNVERIFIED as a Garmin rule.)
- _Beta apps:_ upload under an alternate app id to test settings and Garmin Connect integration in production without releasing ([Beta][beta]).

**OAuth** ([Auth guide][oauth], [Comms][comms], [Authentication][auth])

- `Communications.makeOAuthRequest` (1.3.0) shows a phone notification that opens a web view in Garmin Connect Mobile. Its redirect is `http://localhost`. It works "only ... when connected to a mobile device over Bluetooth".
- `Authentication.makeOAuthRequest` (3.3.0) runs through the Connect IQ Store mobile app, with redirect `connectiq://oauth`.
- Results arrive through `registerForOAuthMessages(cb)`. A result is cached on the device if the app closed before login finished.
- Garmin's sample shows the full flow ([MonkeyMusic OauthView.mc][mm-oauth]):
    1. `makeOAuthRequest(PROVIDER_URL, {redirectUrl}, REDIRECT_URL, OAUTH_RESULT_TYPE_URL, {"token"=>"token"})`
    2. The server's final page carries `token` in its URL.
    3. The app stores the token.

**Pairing codes:** Garmin documents no device-code or pairing-code API. A code shown on the watch and typed on the website (or the reverse) would be built by the app over ordinary `makeWebRequest` polling. This is UNVERIFIED as an established Connect IQ pattern; no prior art reviewed here does it.

**Storing tokens** ([Persisting][persist], [Storage][storage])

- `Application.Storage` is the app-private key/value store. Values are limited to 32 KB each. Garmin's 2018 blog and FAQ said 8 KB; the current docs say 32 KB.
- Storage is writable from sync, background and foreground. `Properties` hold the values for settings, and writing an undeclared key throws.
- WatchShelf keeps state in Storage, not Properties, "because ... a sync/background process CAN write Storage but NOT Properties" ([WatchShelf Constants.mc][ws-const]). (UNVERIFIED.)

**How prior art handles credentials**

- _SubMusic:_ URL, username and password or API key live in phone settings. Auth is either Subsonic query parameters (`u`, `p`) or an `Authorization: Basic` header built on the watch ([SubMusic SubsonicAPI.mc][sm-subsonic]).
- _AbConnect:_ the proxy holds the Audiobookshelf API key. The watch holds only a per-watch random token of at least 16 characters (`openssl rand -hex 24`) and sends it as `Authorization: Bearer` ([AbConnect deploy README][ab-deploy], [ProxyClient.mc][ab-client]). The token is entered in app settings or baked in at build time ([AbConnect app README][ab-app]).
- _WatchShelf:_ Store installs use the phone settings `WatchShelf URL` and `Audiobookshelf API key`. On-watch login does `POST /login` and stores only the ABS token, never the password. An optional secret reverse-proxy header can ride on every request, audio included ([WatchShelf README][ws-readme], [SyncDelegate.mc][ws-sync]).
- _Audiobooks Green:_ username and password on the watch, or an API token "only via Connect IQ" settings. It uses an intermediate proxy because ABS responses are "too large to be processed on the watch" ([store listing][st-green]).

---

## 5. Device compatibility

**Supported families:** the API docs list 97 device entries (several cover multiple models) that support `getContentDelegate` ([ACPA][acpa]):

- Approach S50/S70/S72
- D2 Air/Delta/Mach
- Descent Mk2/Mk3
- Enduro 2/3/4
- epix (Gen 2) and epix Pro
- fēnix 5 Plus, 6 Pro, 7, 7 Pro, 8, 8 Pro, 9, 9 Pro, and fēnix E
- Forerunner 165 Music, 170 Music, 245 Music, 255 Music, 265, 570, 645 Music, 745, 945/945 LTE, 955, 965 and 970
- MARQ (Gen 1/2/3)
- Venu, Venu 2/2S/2 Plus, Venu 3/3S, Venu 4, Venu Sq Music/Sq 2 Music, Venu X1
- vívoactive 3 Music, 4/4S, 5 and 6
- Marvel/Star Wars "legacy" editions

**Wi-Fi caveat:** the Communications docs list "fēnix 7 Pro - Solar Edition (no Wi-Fi)" variants ([Comms][comms]). WatchShelf excludes "the fēnix 7 Pro no-Wi-Fi variants" and "music-control-only watches" ([WatchShelf README][ws-readme]). Which listed models lack Wi-Fi, and how they would sync, is UNVERIFIED. Probe at runtime with `checkWifiConnection` and `WIFI_CONNECTION_STATUS_UNSUPPORTED` ([Comms][comms]).

**Minimum API levels**

- 3.0.0: `AudioContentProviderApp` and `Toybox.Media` ([ACPA][acpa]).
- 3.1.0: `Communications.SyncDelegate`, `startSync` and `AppBase.getSyncDelegate` ([csync][csync], [Comms][comms]).
- 3.2.0: `fileDownloadProgressCallback` and `checkWifiConnection`.
- 4.0.4: `startSync2`.
- 4.2.4: skip deltas and SKIP_FORWARD/BACKWARD events ([Comms][comms], [PlaybackProfile][profile]).
- WatchShelf targets API ≥ 3.1.0 ([WatchShelf README][ws-readme]).
- `minApiLevel` in the manifest filters devices, and only major.minor counts ([Manifest][manifest]).

**Memory:** Garmin publishes no per-device heap figure in the docs reviewed. Limits live per device in the SDK's `compiler.json` (`appTypes[].type == "audioContentProvider"`, `memoryLimit`). Prior-art figures, all UNVERIFIED:

- WatchShelf: the fēnix 8 Solar 51 mm profile "gives an audioContentProvider app only 512KB", and SDK 9.2.0 reported "a 519,880-byte heap" ([WatchShelf Constants.mc][ws-const], [validation doc][ws-val]).
- AbConnect's stub fēnix 7X Pro profile uses 1 MiB, but it says the values are "reconstructed, not from Garmin" ([AbConnect stub_device.py][ab-stub]).
- Storing one dictionary per chunk for a 389-chunk book caused an uncatchable "Out Of Memory" in `Storage.setValue()` ([WatchShelf Constants.mc][ws-const]). Keep watch-side state O(books), not O(files).

---

## 6. Toolchain

**SDK and tools**

- The Connect IQ SDK Manager downloads SDKs and device profiles and needs a Garmin login ([Getting Started][start]).
- The Monkey C VS Code extension needs Java 11+ and SDK ≥ 4.0.6. Apps are signed with an RSA-4096 developer key. "If you lose your original signing key you will not be able to update your app" ([Getting Started][start]).
- Linux support is "only ... Ubuntu" ([Getting Started][start]).
- Commands: "Build for Device" makes a sideload PRG, and "Export Project" makes the store `.iq` ([VS Code ext][vscode]).

**Simulator, from Garmin's sample README** ([MonkeyMusic README][mm-readme])

1. Turn off _Settings > Use Device HTTPS Requirements_ to use a local HTTP server.
2. Choose _Settings > Media Mode > Sync Configuration_, select tracks, then rerun the app.
3. Choose _Settings > Media Mode > Sync_ to download.
4. Choose _Playback Configuration_, then _Playback_. "**No actual playback occurs.**"

**Known simulator problems** (forum and prior art, UNVERIFIED)

- SDK 4.1.x simulator audio downloads failed with -1002 when no request was sent; the reporter said the same code worked on a real device ([forum 292336][f-1002]).
- Sync mode sometimes needs toggling to another mode and back ([forum 292336][f-1002]).
- Sync can sit at 0 % for minutes ([forum 215248][f-debug]).
- "network during sync mode is not working" on the Linux simulator ([SubMusic #67][sm-67]).
- One report says the `Communications.notifySync*` functions fail on the epix 2, and suggests the deprecated `Media.notifySync*` instead ([forum 292336][f-1002]). SubMusic also keeps a `Media.SyncDelegate` path for system-started syncs ([SubMusic SubMusicApp.mc][sm-app]).

**On-device debugging:** `System.println` writes to `/GARMIN/APPS/LOGS/<APP>.TXT` if you create that file first. Crashes write `CIQ_LOG.YAML` ([Debugging][debug]).

**Store submission** ([Publishing][publish])

- Export the `.iq` and upload it. Reviews are "completed within 72 hours" apart from holidays. Pending apps can be downloaded by the developer, and rejections come with reasons.
- New devices need a re-upload (prior art: [WatchShelf BUILD.md][ws-build]).

**Review rules that matter for audio** ([Review guidelines][review])

- "Do not use copyrighted content or other intellectual property of others without their permission". You "must own or have a license to use all IP included in or used by your app".
- The user-generated-content rule (1.g) is conditional. It applies "If you offer features that allow the publication of user-generated content to the general public or other users in your app". Such an app needs three things: "an agreement with end users that prohibits unlawful, harmful, obscene, inappropriate, or offensive content", a way to report content, and a published "DMCA-compliant policy to remove content that infringes the intellectual property rights of third parties". Chaptify publishes nothing to others: an uploaded audiobook goes only to the uploader's own watch, so on its wording 1.g does not apply. Whether review applies it anyway is UNVERIFIED. If it does, the takedown topic on the contact form covers only the reporting method; Chaptify has no user terms and no published DMCA policy.
- A privacy notice and data minimization are listed under "general considerations to keep in mind (not legal advice)" (3.c), so they are advice in the guidelines, not a stated review condition. Disclosure of dependencies is required (4.a): "Identify whether your app requires any specific Garmin or third-party hardware or software to operate." For Chaptify that means saying the app needs the chaptify.app website and its HTTPS server. There is no Chaptify account.
- Don't claim affiliation with Garmin or with third-party brands. Bookstride, for example, states "no affiliation with Libro.fm" ([store][st-bookstride]).
- Garmin's GDPR guidance applies to apps using the Communications permission ([Publishing][publish]).

---

## 7. Prior art

**SubMusic** ([repo @3f6830d][sm-repo]; [store][st-submusic])

- **Server contract:** it speaks existing APIs (Subsonic, Ampache, Plex) rather than its own.
    - Sync stages: scrobbles up, then playlists, podcasts, audio and artwork ([SubMusicSyncDelegate.mc][sm-syncdel]).
    - Audio: Subsonic `GET {url}stream?id=…&format=raw|mp3`, with `format=mp3` asking the server to transcode when the MIME type is unsupported. The request uses `HTTP_RESPONSE_CONTENT_TYPE_AUDIO`, an encoding derived from the server MIME type, and a progress callback ([SubsonicAPI.mc][sm-subsonic], [SubsonicProvider.mc][sm-provider]).
    - One file per request, sequential. A failed file is skipped and the next one tried ([AudioSync.mc][sm-audiosync]).
- **Playback:** a custom iterator over the cached ContentRefs. Resume position is used only in podcast mode. Plays are recorded on `PLAYBACK_NOTIFY` (30 s threshold) and uploaded at the next sync ([ContentIterator.mc][sm-iter], [ContentDelegate.mc][sm-cd]).
- **Sync trigger:** a menu item calls `Communications.startSync()` ([SubMusicMenuSync.mc][sm-menusync]). `isSyncNeeded()` always returns true.

**AbConnect** ([repo @adaaefc][ab-repo]; [store][st-abconnect]): an Audiobookshelf client. The closest match to Chaptify.

- A proxy container prepares the book. M4B books are cut on chapters and long MP3 files are split at 3600 s. Every segment is encoded to MP3, and the source file is deleted ([AbConnect README][ab-root], [config.py][ab-config]).
- **API, all with `Authorization: Bearer <watch token>`** ([api.py][ab-api]):
    - `GET /v1/status`
    - `GET /v1/playlist`: up to 50 books, each with `status` preparing/ready/error, `percent` and `segments`. Returns 409 if the playlist is missing.
    - `GET /v1/books/{id}/segments?after=<idx>`: paginated at 4 KB of JSON. Each segment has `index`, `title`, `duration`, `bytes` and a relative `url`. The first page also carries a `resume` hint.
    - `GET /v1/books/{id}/seg/{file}`: returns `audio/mpeg`, with an optional per-user bitrate or mono re-encode.
    - `POST /v1/progress`: `{entries:[{book_id, segment, offset, ts}]}`. Newest timestamp wins.
- **Watch behavior:**
    - Sync mirrors the server playlist: adding a book downloads it, removing it deletes it. Nothing is deleted if the server can't be reached.
    - Progress goes up on pause over Bluetooth and at each Wi-Fi sync.
    - Sync starts from the app menu via `startSync2` ([AbConnect app README][ab-app], [MainMenu.mc][ab-menu]).
    - It treats an unexpected `onStopSync` as a possible system interruption and restarts the sync a bounded number of times ([SyncDelegate.mc][ab-sync]).
- Advice for small-storage watches: on a vívoactive 5, "mono and 32kbps seem to work well" ([deploy README][ab-deploy]).

**WatchShelf** ([repo @578d383][ws-repo]; [store][st-watchshelf])

- A Node + ffmpeg "sidecar" in front of Audiobookshelf. The watch talks only to the sidecar: lean list endpoints, then `/transcode?item&file&start&end`, which cuts a roughly 3-minute, 96 kbps mono AAC chunk in an M4A container on demand via HTTP Range ([WatchShelf README][ws-readme]).
- The watch keeps chunk _parameters_ rather than URLs, to save Storage.
- Two-way progress with last-write-wins. A per-book whole-book % goes in the player's artist line, because the native bar is per part.

**Audiobooks Green** ([store][st-green]; source linked from the listing): also an ABS client that goes through an intermediate proxy, because ABS responses are too big and the "network stack on Garmin devices is extremely limited". The server must be reachable on port 443 with a valid certificate.

**Libro.fm:** no first-party Libro.fm Connect IQ app was found. Libro.fm's own support covers Apple Watch ([Libro.fm support][librofm]). The Connect IQ listing that exists is the third-party **"Bookstride: a libro.fm player"**: "Download audiobooks purchased on https://libro.fm and listen to them on your watch. This application has no affiliation with Libro.fm." Version 0.0.3 (Oct 2025) added "Position is now preserved". It uses the Communications and PersistedContent permissions ([store][st-bookstride]).

**Patterns worth reusing**

1. A thin, watch-specific server API: small paginated JSON, stable chapter ids and ordering, and absolute audio URLs (AbConnect, WatchShelf).
2. Re-encode on the server to an encoding the watch handles well (MP3, or AAC in a real M4A container) at a low bitrate, optionally mono. Never serve FLAC or Opus.
3. Bounded file duration and size, so one failed transfer is cheap to retry.
4. A bearer token per watch, separate from the user's password. Store installs get it from the settings field; otherwise it is entered on the watch.
5. Progress as `(chapter index, offset seconds, timestamp)` pushed opportunistically, with server-side last-write-wins.
6. `isSyncNeeded()` true only when there is real work, or when the user asked.

---

## 8. Implications for Chaptify (server API constraints)

- **HTTPS only**, on port 443, with a publicly trusted certificate chain (for example Let's Encrypt). TLS 1.2 and 1.3 with mainstream ECDHE-AESGCM suites. No self-signed or custom ports ([Comms][comms] -1001, [MonkeyMusic README][mm-readme]; ports, cipher and CA details are UNVERIFIED and come from prior art).
- **Audio responses:**
    - Send `Content-Type: audio/mpeg` for MP3 (`ENCODING_MP3`) or `audio/mp4` for AAC in MP4 (`ENCODING_M4A`). Garmin requires an `audio/*` type.
    - Send an accurate `Content-Length`, so `fileSize` isn't null in the progress callback.
    - Return a plain `200`, with no redirects and no HTML error pages on audio URLs. Redirect behavior is UNVERIFIED, so avoid redirects ([Comms][comms], [MonkeyMusic media.py][mm-server]).
- **Format:** MP3 (libmp3lame CBR) is the safest choice according to prior art. Chaptify's existing MP3 split output fits directly.
    - For M4B sources, either re-encode to MP3 for the watch or serve AAC chapter files as `audio/mp4`. Don't rely on an "M4B" type, because none exists ([Media][media]). The MP4 path is UNVERIFIED.
    - Raw ADTS loses the duration display (UNVERIFIED, from prior art).
    - Consider a watch profile: 64 kbps, or 32 to 48 kbps mono for small caches, because media-cache capacity is limited and device-specific ([CacheStatistics][cache]).
- **File size and duration:** Garmin documents no limit, and there is no Range resume. Cap each watch file, for example by splitting chapters longer than about 30 to 60 minutes into parts. Prior art uses 3 minutes (WatchShelf) to 60 minutes (AbConnect) (UNVERIFIED thresholds).
- **Tags:** embed `title`, `album` (book title), `artist` (author) and `track` per file. Native metadata comes from the cached file, and the app can override it with server JSON ([SubMusic ContentIterator.mc][sm-iter]). The watch app, not the tags, decides chapter order.
- **JSON responses:**
    - Keep them small and **paginated**, about 4 KB per page as in AbConnect, to avoid `-402` and `-403` ([Comms][comms], [AbConnect api.py][ab-api]).
    - Use flat objects and short keys. Per chapter: a stable `id`, `index`, `title`, `durationSec`, `bytes`, `encoding` ("mp3" or "m4a") and an absolute `url`.
    - Use per-book status (`preparing`, `ready`, `failed`) so the watch can skip books that aren't ready.
- **Auth:**
    - Use `Authorization: Bearer <device token>`, which `makeWebRequest :headers` supports ([Comms][comms]). Issue one token per paired watch, revocable from the website, and store only its hash. This mirrors Chaptify's existing token model.
    - Delivering the token: a settings field (`password`/`alphaNumeric`, Store installs only) ([Settings][settings]), OAuth via `Authentication.makeOAuthRequest` with a `connectiq://oauth` redirect ([Auth guide][oauth]), or a custom pairing code polled with `makeWebRequest` (UNVERIFIED pattern).
    - Prefer header auth over query-string tokens in audio URLs. If URLs must be signed, keep them valid for the whole sync window.
- **Sequential, idempotent downloads:**
    - The watch fetches one file at a time ([Comms][comms]) and may cancel or restart (`onStopSync`), so every chapter URL must be re-fetchable.
    - Handle repeated GETs and concurrent books gracefully. Don't rate-limit a single watch below one request per file.
    - Expect timeouts (`-300`) on slow transcode-on-request, so serve **pre-built** files from the worker.
- **Retention:** sync happens only when the user or system starts it on Wi-Fi, often while charging ([fēnix 7 manual][man-dl], [WatchShelf README][ws-readme]). Chaptify's 12-hour artifact expiry is too short for this.
    - Keep watch-bound outputs until the watch confirms download, for example with an ack endpoint or a sync manifest showing every chapter delivered, or until the user removes the book.
    - Purge after confirmation or after an explicit TTL shown to the user.
- **Library/sync manifest:** an endpoint telling the watch what _should_ be on it, so it can delete removed books with `deleteCachedItem` and download new ones. Mirror semantics, as in AbConnect ([AbConnect app README][ab-app]). Never imply deletion when the server is unreachable.
- **Progress (optional):** `POST` small batches of `{bookId, chapterIndex, offsetSec, ts}`. Last-write-wins on the server. Accept calls over the phone (Bluetooth) at any time and during Wi-Fi sync ([AbConnect api.py][ab-api]). `onSong` positions are per file and in seconds ([ContentDelegate][cdel]).
- **Rights and privacy:** the store listing must disclose that the app needs the chaptify.app website (there is no account). The guidelines advise a privacy notice. A user agreement, a reporting method and a DMCA policy are required only for apps that publish user content to other people, which Chaptify does not do; whether review asks for them anyway is UNVERIFIED. Chaptify has a privacy page and a takedown topic on its contact form, and no user terms ([Review guidelines][review]).

---

## Sources

Garmin (primary):

[acpa]: https://developer.garmin.com/connect-iq/api-docs/Toybox/Application/AudioContentProviderApp.html
[appbase]: https://developer.garmin.com/connect-iq/api-docs/Toybox/Application/AppBase.html
[storage]: https://developer.garmin.com/connect-iq/api-docs/Toybox/Application/Storage.html
[media]: https://developer.garmin.com/connect-iq/api-docs/Toybox/Media.html
[cdel]: https://developer.garmin.com/connect-iq/api-docs/Toybox/Media/ContentDelegate.html
[citer]: https://developer.garmin.com/connect-iq/api-docs/Toybox/Media/ContentIterator.html
[active]: https://developer.garmin.com/connect-iq/api-docs/Toybox/Media/ActiveContent.html
[meta]: https://developer.garmin.com/connect-iq/api-docs/Toybox/Media/ContentMetadata.html
[profile]: https://developer.garmin.com/connect-iq/api-docs/Toybox/Media/PlaybackProfile.html
[cache]: https://developer.garmin.com/connect-iq/api-docs/Toybox/Media/CacheStatistics.html
[msync]: https://developer.garmin.com/connect-iq/api-docs/Toybox/Media/SyncDelegate.html
[comms]: https://developer.garmin.com/connect-iq/api-docs/Toybox/Communications.html
[csync]: https://developer.garmin.com/connect-iq/api-docs/Toybox/Communications/SyncDelegate.html
[auth]: https://developer.garmin.com/connect-iq/api-docs/Toybox/Authentication.html
[apptypes]: https://developer.garmin.com/connect-iq/connect-iq-basics/app-types/
[faq-acp]: https://developer.garmin.com/connect-iq/connect-iq-faq/how-do-i-create-an-audio-content-provider/
[dl]: https://developer.garmin.com/connect-iq/core-topics/downloading-content/
[oauth]: https://developer.garmin.com/connect-iq/core-topics/authenticated-web-services/
[persist]: https://developer.garmin.com/connect-iq/core-topics/persisting-data/
[settings]: https://developer.garmin.com/connect-iq/core-topics/properties-and-app-settings/
[manifest]: https://developer.garmin.com/connect-iq/core-topics/manifest-and-permissions/
[publish]: https://developer.garmin.com/connect-iq/core-topics/publishing-to-the-store/
[beta]: https://developer.garmin.com/connect-iq/core-topics/beta-apps/
[debug]: https://developer.garmin.com/connect-iq/core-topics/debugging/
[review]: https://developer.garmin.com/connect-iq/app-review-guidelines/
[start]: https://developer.garmin.com/connect-iq/connect-iq-basics/getting-started/
[vscode]: https://developer.garmin.com/connect-iq/reference-guides/visual-studio-code-extension/
[blog]: https://www.garmin.com/en-US/blog/developer/creating-music-apps-3x/
[man-dl]: https://www8.garmin.com/manuals/webhelp/GUID-C001C335-A8EC-4A41-AB0E-BAC434259F92/EN-US/GUID-9AD12AE1-6013-452E-9FD5-1CFA9B9AD32E.html
[man-connect]: https://www8.garmin.com/manuals/webhelp/GUID-0F89E6A5-EC1C-4382-964E-27DC4B5FC932/EN-GB/GUID-81D121B6-8ADC-4D35-AD12-F70404D78E81.html
[mm-readme]: https://github.com/garmin/connectiq-apps/blob/e26454b/audio-provider/monkeymusic/README.md
[mm-sync]: https://github.com/garmin/connectiq-apps/blob/e26454b/audio-provider/monkeymusic/source/SyncDelegate.mc
[mm-oauth]: https://github.com/garmin/connectiq-apps/blob/e26454b/audio-provider/monkeymusic/source/OauthView.mc
[mm-server]: https://github.com/garmin/connectiq-apps/blob/e26454b/audio-provider/monkeymusic/cgi-bin/media.py#L95-L110

Connect IQ Store listings (read via `https://apps.garmin.com/api/appsLibraryExternalServices/api/asw/apps/<id>`):

[st-bookstride]: https://apps.garmin.com/apps/9ec9794e-aba5-481d-98f6-1a9604064875
[st-green]: https://apps.garmin.com/apps/0fbb79e9-1b2b-41e6-96a2-32679b484db4
[st-abconnect]: https://apps.garmin.com/en-US/apps/dae4ac46-2d9c-4711-8d4c-479865b7f08b
[st-watchshelf]: https://apps.garmin.com/en-US/apps/14a4eff3-edc2-4980-b317-c29baa0ba179
[st-submusic]: https://apps.garmin.com/en-US/apps/600bd75f-6ccf-4ca5-bc7a-0a4fcfdcf794
[librofm]: https://support.libro.fm/support/solutions/articles/48001218129-how-do-i-install-the-libro-fm-app-on-my-apple-watch-

Forums (secondary):

[f-ats]: https://forums.garmin.com/developer/connect-iq/f/discussion/5244/sdk-2-3-1-makewebrequest-returns--1001-secure_connection_required
[f-1002]: https://forums.garmin.com/developer/connect-iq/f/discussion/292336/makewebrequest-with-http_response_content_type_audio-fails-with-unsupported_content_type_in_response
[f-debug]: https://forums.garmin.com/developer/connect-iq/f/discussion/215248/how-to-debug-music-apps

Prior-art source:

[sm-repo]: https://github.com/memen45/SubMusic/tree/3f6830d
[sm-readme]: https://github.com/memen45/SubMusic/blob/3f6830d/README.md
[sm-app]: https://github.com/memen45/SubMusic/blob/3f6830d/source/SubMusicApp.mc#L63
[sm-syncdel]: https://github.com/memen45/SubMusic/blob/3f6830d/source/SubMusicSyncDelegate.mc
[sm-audiosync]: https://github.com/memen45/SubMusic/blob/3f6830d/source/Sync/AudioSync.mc
[sm-utils]: https://github.com/memen45/SubMusic/blob/3f6830d/source/Utils.mc#L73
[sm-api]: https://github.com/memen45/SubMusic/blob/3f6830d/source/Api/Api.mc#L111
[sm-subsonic]: https://github.com/memen45/SubMusic/blob/3f6830d/source/Api/SubsonicAPI.mc#L185
[sm-provider]: https://github.com/memen45/SubMusic/blob/3f6830d/source/Api/SubsonicProvider.mc#L110
[sm-iter]: https://github.com/memen45/SubMusic/blob/3f6830d/source/SubMusicContentIterator.mc#L34
[sm-cd]: https://github.com/memen45/SubMusic/blob/3f6830d/source/SubMusicContentDelegate.mc#L85
[sm-menusync]: https://github.com/memen45/SubMusic/blob/3f6830d/source/View/SubMusicMenuSync.mc#L54
[sm-settings]: https://github.com/memen45/SubMusic/blob/3f6830d/resources/settings.xml
[sm-42]: https://github.com/memen45/SubMusic/issues/42#issuecomment-1073341881
[sm-67]: https://github.com/memen45/SubMusic/issues/67
[sm-89]: https://github.com/memen45/SubMusic/issues/89
[ab-repo]: https://github.com/mlentzen/AbConnect/tree/adaaefc
[ab-root]: https://github.com/mlentzen/AbConnect/blob/adaaefc/README.md
[ab-readme]: https://github.com/mlentzen/AbConnect/blob/adaaefc/README.md
[ab-app]: https://github.com/mlentzen/AbConnect/blob/adaaefc/app/README.md
[ab-deploy]: https://github.com/mlentzen/AbConnect/blob/adaaefc/deploy/README.md
[ab-api]: https://github.com/mlentzen/AbConnect/blob/adaaefc/proxy/abconnect_proxy/api.py#L305-L560
[ab-config]: https://github.com/mlentzen/AbConnect/blob/adaaefc/proxy/abconnect_proxy/config.py#L10-L18
[ab-client]: https://github.com/mlentzen/AbConnect/blob/adaaefc/app/source/net/ProxyClient.mc#L66-L116
[ab-sync]: https://github.com/mlentzen/AbConnect/blob/adaaefc/app/source/sync/SyncDelegate.mc#L108-L153
[ab-menu]: https://github.com/mlentzen/AbConnect/blob/adaaefc/app/source/ui/MainMenu.mc#L232-L236
[ab-cd]: https://github.com/mlentzen/AbConnect/blob/adaaefc/app/source/playback/ContentDelegate.mc#L65-L112
[ab-stub]: https://github.com/mlentzen/AbConnect/blob/adaaefc/tools/stub_device.py
[ws-repo]: https://github.com/JediBrooker/WatchShelf/tree/578d383
[ws-readme]: https://github.com/JediBrooker/WatchShelf/blob/578d383/README.md
[ws-build]: https://github.com/JediBrooker/WatchShelf/blob/578d383/BUILD.md
[ws-const]: https://github.com/JediBrooker/WatchShelf/blob/578d383/source/Constants.mc#L1-L60
[ws-sync]: https://github.com/JediBrooker/WatchShelf/blob/578d383/source/SyncDelegate.mc#L398-L425
[ws-cd]: https://github.com/JediBrooker/WatchShelf/blob/578d383/source/ContentDelegate.mc#L100-L230
[ws-val]: https://github.com/JediBrooker/WatchShelf/blob/578d383/docs/podcast-auto-sync-validation.md
