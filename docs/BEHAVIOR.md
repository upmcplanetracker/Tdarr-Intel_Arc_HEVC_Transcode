# Behavior

## Outcomes

| Outcome | When | Original file |
|---|---|---|
| Skip | HEVC within the cap; bitrate at or below `minKbps`; Dolby Vision profile 5; embedded closed captions with no other subtitle track (`dropClosedCaptions` overrides); no video stream | Untouched |
| Error | Invalid input value; empty or partial ffprobe scan; file size changed since the scan; a different `<name>.mkv` already exists; subtitle format MKV cannot hold; output video missing, empty or shorter than the original | Untouched, listed under Tdarr's errored files |
| Encode | Everything else | Replaced by Tdarr after ffmpeg exits 0 and the stack passes |

## Suggested stack

1. This plugin
2. `Tdarr_Plugin_a9he_New_file_size_check`, to reject outputs larger than the source

The shortened-output check runs when Tdarr passes the encoded file through the stack again. In a Flow, add a duration
check after the encode, because a Flow runs the plugin once.

## Install

Tdarr finds a plugin by its id and loads `<id>.js`, so keep the file name.

1. Copy `Tdarr_Plugin_local_QSV_HEVC_MKV_720p.js` to `Plugins/Local/` in the Tdarr **server**'s folder
   (`/app/server/Tdarr/Plugins/Local/` in the container). Nodes get it from the server.
2. In Tdarr, open the classic plugins, tab **Local**, and add it to the library's plugin stack.
3. The node needs the GPU: pass `/dev/dri` to its container.

To update, replace the file. Until v2.0.9 the file here had another name than its id: if you saved it under that name,
delete it.

## Changes from the original

Compared with [cybr1d-cybr1d's version 1.00](https://github.com/cybr1d-cybr1d/Tdarr-Intel_Arc_HEVC_Transcode) (August 2025, commit `4d6e9c2`, its newest on December 30, 2026),
which re-encodes at a fixed quality (`globalQuality`):

| | Original | This fork (2.11) |
|---|---|---|
| Size of the picture | Unchanged | Scaled down to fit `maxWidth` x `maxHeight` (720p) |
| Rate control | Fixed quality | Bitrate derived from the source, so files get smaller; fixed quality still possible |
| Bit depth | As the source, or forced 10-bit | Always 8-bit |
| Skips | | HEVC within the cap, low bitrates, Dolby Vision profile 5, files whose only captions would be lost |
| Streams MKV cannot hold | | Converted, or an error before anything is written |
| Safety | | Checks the scan, the source file, name collisions and the finished output |
| Second "Alt" plugin | Yes | Removed |

Every Monday, [a workflow](../.github/workflows/upstream.yml) opens an issue here if the original has changed since. After comparing,
set `COMPARED` in that file.

## Limits

- ffmpeg exits 0 on damaged input. A shorter or empty picture is caught, even when the audio is complete; damage that
  keeps the full duration is not. Neither is a shorter picture with complete audio if the original has no per-stream
  duration (some old MKVs). Run Tdarr's thorough health check before transcoding if the source is suspect.
- An interrupted encode restarts from zero. The partial file stays in Tdarr's cache and never replaces the original.
- HDR sources are encoded to 8-bit without tone mapping.
- Cover art, extra video streams and data streams are not carried over. They are listed in the job log.

## Tests

`node --test test/*.test.js` (needs `ffmpeg`). QSV itself is replaced by software encoding, so test on a GPU before release.
