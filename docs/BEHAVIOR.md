# Behavior

## Outcomes

| Outcome | When | Original file |
|---|---|---|
| Skip | HEVC within the cap; bitrate at or below `minKbps`; Dolby Vision profile 5; embedded closed captions with no other subtitle track (`dropClosedCaptions` overrides); no video stream | Untouched |
| Error | Invalid input value; empty or partial ffprobe scan; file size changed since the scan; a different `<name>.mkv` already exists; subtitle format MKV cannot hold; output video empty or shorter than the original | Untouched, listed under Tdarr's errored files |
| Encode | Everything else | Replaced by Tdarr after ffmpeg exits 0 and the stack passes |

## Suggested stack

1. This plugin
2. `Tdarr_Plugin_a9he_New_file_size_check`, to reject outputs larger than the source

The shortened-output check runs when Tdarr passes the encoded file through the stack again. In a Flow, add a duration
check after the encode, because a Flow runs the plugin once.

## Limits

- ffmpeg exits 0 on damaged input. A shorter or empty picture is caught, even when the audio is complete; damage that
  keeps the full duration is not. Neither is a shorter picture with complete audio if the original has no per-stream
  duration (some old MKVs). Run Tdarr's thorough health check before transcoding if the source is suspect.
- An interrupted encode restarts from zero. The partial file stays in Tdarr's cache and never replaces the original.
- HDR sources are encoded to 8-bit without tone mapping.
- Cover art, extra video streams and data streams are not carried over. They are listed in the job log.

## Tests

`node --test test/*.test.js` (needs `ffmpeg`). QSV itself is replaced by software encoding, so test on a GPU before release.
