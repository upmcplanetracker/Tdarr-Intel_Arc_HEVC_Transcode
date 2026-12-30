# Tdarr-Intel_Arc_HEVC_Transcode

Tdarr classic plugin: Intel Arc/QSV transcode of non-HEVC video to 8-bit HEVC in MKV, downscaled to fit 720p. Targets a bitrate derived from the source so output doesn't grow larger than the input.

**Install:** copy [`Tdarr_Plugin_local_QSV_HEVC_MKV_720p.js`](Tdarr_Plugin_local_QSV_HEVC_MKV_720p.js) to `Plugins/Local/` on the Tdarr server, under exactly that name ([details](docs/BEHAVIOR.md#install)). Settings are documented in the plugin's tooltips inside Tdarr.

What gets skipped, errored or encoded, and what differs from the original: [docs/BEHAVIOR.md](docs/BEHAVIOR.md).

## Thanks

Forked from [cybr1d-cybr1d/Tdarr-Intel_Arc_HEVC_Transcode](https://github.com/cybr1d-cybr1d/Tdarr-Intel_Arc_HEVC_Transcode). Thanks to the original maintainer for the foundation.

## ⚠️ AI warning

This plugin was written and modified heavily with Claude Code. Review it and test on a copy of your media before running it on your library.

## License

MIT for my own changes only. The original code from [cybr1d-cybr1d/Tdarr-Intel_Arc_HEVC_Transcode](https://github.com/cybr1d-cybr1d/Tdarr-Intel_Arc_HEVC_Transcode) has no open-source license and isn't covered. See [LICENSE](LICENSE).

## Hobby project

I'm a hobbyist. This isn't meant for sale, and I never intend to make money from this fork. No thanks needed: I'm not doing this for attention.
