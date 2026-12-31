/**
 * Tdarr classic plugin: Intel QSV -> MKV + 8-bit HEVC, capped at maxWidth x maxHeight.
 *
 * Rules:
 *  - already HEVC and within maxWidth x maxHeight -> skipped
 *  - HEVC larger than the cap                     -> re-encoded as HEVC, downscaled
 *  - video bitrate already <= minKbps         -> skipped (re-encode would only grow it)
 *  - anything else                             -> 8-bit QSV HEVC encode into MKV (downscaled to fit maxWidth x maxHeight)
 *  - rate control: bitrate-targeted VBR derived from the source bitrate (bitrateRatio > 0),
 *    or fixed-quality ICQ (bitrateRatio = 0 or source bitrate unknown)
 *  - audio, subtitles, attachments are stream-copied
 *    (only formats MKV cannot hold are converted: mov_text/eia_608 -> srt, pcm_bluray etc. -> PCM)
 *  - skip  = file deliberately left as is; throw = Tdarr marks it errored and keeps the original
 *
 * v2.11: no change to the plugin; a weekly look at the original opens an issue here when it changes.
 *
 * v2.10: file renamed to match the plugin id, because Tdarr loads "<id>.js"; an output without any video
 *        stream is now an error too, instead of a skip that lets it replace the original.
 *
 * v2.09: no change to the plugin; Trivy scans the repo on every change and once a week.
 *
 * v2.08: shortened-output check compares the video stream itself, so an encode that lost (part of) the
 *        picture but kept the full audio no longer replaces the original.
 *
 * v2.07: fail closed on bad inputs, failed scans, changed sources, name collisions and shortened
 *        output; fix odd-cap re-encode loop, poster-as-main-video, stale BPS tags, rotated and
 *        interlaced sources, and streams MKV cannot hold.
 *
 * v2.06: removed the ignored force10bit input; video bitrate now read from MKV BPS tags or
 *        estimated from container size/bitrate minus audio (previously audio was counted as video);
 *        defaults retuned for "smaller, not terrible" (~50% of H.264 source bitrate, 600 kbps floor).
 */
const fs = require('fs');
const path = require('path');

const details = () => ({
    id: 'Tdarr_Plugin_local_QSV_HEVC_MKV_720p',
    Stage: 'Pre-processing',
    Name: 'Intel QSV: MKV + 8-bit HEVC + max 720p (Skip HEVC within cap)',
    Type: 'Video',
    Operation: 'Transcode',
    Description: 'Skips HEVC already within the size cap. Converts other video (and oversized HEVC) to MKV/8-bit HEVC with Intel QSV, '
        + 'downscales to fit 1280x720, targets a bitrate derived from the source so output cannot balloon, '
        + 'and copies audio/subs.\n\n',
    Version: '2.11',
    Tags: 'pre-processing,ffmpeg,video only,h265,intel qsv,configurable',

    Inputs: [
        {
            name: 'bitrateRatio',
            type: 'number',
            defaultValue: 0.9,
            inputUI: { type: 'text' },
            tooltip: 'Target video bitrate = source bitrate x codec efficiency x (pixel ratio)^0.75 x this. '
                + 'Default 0.9 (H.264 source -> ~54% of its bitrate). 1.0 = estimated equal quality; lower = smaller/softer. '
                + '0 = ignore and use ICQ globalQuality instead.',
        },
        {
            name: 'minKbps',
            type: 'number',
            defaultValue: 600,
            inputUI: { type: 'text' },
            tooltip: 'Skip files whose video bitrate is already at/below this (kbps). Also the floor for the computed target. '
                + 'Default 600 (~0.04 bits/pixel at 720p24 HEVC).',
        },
        {
            name: 'globalQuality',
            type: 'number',
            defaultValue: 22,
            inputUI: { type: 'text' },
            tooltip: 'ICQ quality (1-51, higher = smaller). Only used when bitrateRatio is 0 or the source bitrate is unknown. Default 22.',
        },
        {
            name: 'ffmpegPreset',
            type: 'string',
            defaultValue: 'slow',
            inputUI: {
                type: 'dropdown',
                options: ['veryslow', 'slower', 'slow', 'medium', 'fast', 'faster', 'veryfast'],
            },
            tooltip: 'QSV preset. Default slow (better compression per bit than medium).',
        },
        {
            name: 'bframe',
            type: 'number',
            defaultValue: 3,
            inputUI: { type: 'text' },
            tooltip: 'B-frames (0-16). Default 3.',
        },
        {
            name: 'maxHeight',
            type: 'number',
            defaultValue: 720,
            inputUI: { type: 'text' },
            tooltip: 'Max output height. Default 720.',
        },
        {
            name: 'maxWidth',
            type: 'number',
            defaultValue: 1280,
            inputUI: { type: 'text' },
            tooltip: 'Max output width (keeps scope/letterboxed 1080p from becoming wider than 720p). Default 1280.',
        },
        {
            name: 'dropClosedCaptions',
            type: 'boolean',
            defaultValue: false,
            inputUI: { type: 'dropdown', options: ['false', 'true'] },
            tooltip: 'Closed captions embedded in the video (common in US TV recordings) cannot survive this encode. '
                + 'false (default) = skip such files when they have no other subtitle track. true = encode and lose them.',
        },
    ],
});

/** Allowed [min, max] per numeric input. Outside this the plugin errors instead of guessing. */
const LIMITS = {
    bitrateRatio: [0, 2],
    minKbps: [0, 100000],
    globalQuality: [1, 51],
    bframe: [0, 16],
    maxHeight: [128, 8192],
    maxWidth: [128, 8192],
};

/** Coerce to finite number or fall back to default. For probe data only, not for user inputs. */
const toNum = (v, d) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
};

/** Round to nearest even integer (>= 2); encoders require even dimensions. */
const even = (n) => Math.max(2, Math.round(n / 2) * 2);

/**
 * Resolve and validate inputs. Blank -> default; anything else invalid -> throw.
 * Tdarr's lib.loadDefaultValues is deliberately not used: it turns unparsable numbers into 0,
 * and 0 is a meaningful (and destructive) value for maxHeight, maxWidth and bitrateRatio.
 */
const loadInputs = (rawInputs) => {
    const raw = rawInputs || {};
    const out = {};
    for (const { name, type, defaultValue, inputUI } of details().Inputs) {
        let v = raw[name];
        if (typeof v === 'string') v = v.trim();
        if (v === undefined || v === null || v === '') v = defaultValue;

        if (type === 'number') {
            const [min, max] = LIMITS[name];
            const n = typeof v === 'boolean' ? NaN : Number(v);
            if (!(n >= min && n <= max)) {
                throw new Error(`Invalid plugin input ${name}="${v}": expected a number from ${min} to ${max}.`);
            }
            out[name] = n;
        } else if (type === 'boolean') {
            out[name] = v === true || v === 'true';
        } else {
            if (inputUI.options && !inputUI.options.includes(v)) {
                throw new Error(`Invalid plugin input ${name}="${v}": expected one of ${inputUI.options.join(', ')}.`);
            }
            out[name] = v;
        }
    }
    return out;
};

// Codecs the Intel iGPU/Arc can decode in hardware (h264/mpeg2 8-bit only).
const HW_DECODE_ANY_DEPTH = ['hevc', 'vp9', 'av1'];
const HW_DECODE_8BIT_ONLY = ['h264', 'mpeg2video'];

// Still-image codecs: usually a poster, so any other video stream is preferred over these.
const STILL_CODECS = ['mjpeg', 'png', 'bmp', 'gif', 'webp', 'tiff', 'jpegxl'];

// Subtitle codecs the MKV muxer accepts as a copy, and text ones that convert to srt.
const MKV_SUBS = [
    'subrip', 'srt', 'text', 'ass', 'ssa', 'webvtt', 'dvd_subtitle', 'dvb_subtitle',
    'hdmv_pgs_subtitle', 'hdmv_text_subtitle', 'arib_caption',
];
const SRT_SUBS = ['mov_text', 'eia_608'];

// Audio codecs the MKV muxer rejects -> PCM equivalent (null = pick 16/24-bit from the source).
const MKV_AUDIO_FIX = {
    pcm_bluray: null,
    pcm_dvd: null,
    s302m: null,
    pcm_s8: 'pcm_s16le',
    pcm_f32be: 'pcm_f32le',
    pcm_f64be: 'pcm_f64le',
    adpcm_ima_qt: 'pcm_s16le',
    nellymoser: 'pcm_s16le',
};

/** Rough bitrate HEVC needs for equal quality, relative to the source codec. */
const CODEC_EFFICIENCY = {
    h264: 0.6, mpeg2video: 0.35, mpeg4: 0.45, vc1: 0.55, vp9: 0.9, av1: 1.0, hevc: 1.0,
};

/** Probed format object, or {} when absent. */
const probeFormat = (file) => (file.ffProbeData && file.ffProbeData.format) || {};

/** Per-stream bitrate (bps) from ffprobe bit_rate or the MKV statistics tag (BPS); 0 if unknown. */
const streamBitrate = (s) => {
    const direct = toNum(s.bit_rate, 0);
    if (direct > 0) return direct;
    const tags = s.tags || {};
    return toNum(tags.BPS || tags['BPS-eng'], 0);
};

/**
 * Best-effort video bitrate in bps.
 * Order: stream bit_rate / BPS tag -> container bitrate (or size/duration) minus audio -> 0 (unknown).
 * A stream value above the whole container's bitrate is impossible (stale BPS tag, or the MPEG-2
 * header's peak rate), so it is ignored.
 * Audio streams with no reported bitrate are estimated (160k stereo, 384k surround) so that
 * audio is not counted as video.
 */
const videoBitrate = (file, streams, video) => {
    const fmt = probeFormat(file);
    let total = toNum(fmt.bit_rate, 0) || toNum(file.bit_rate, 0);
    if (total <= 0) {
        const size = toNum(fmt.size, 0);
        const dur = toNum(fmt.duration, 0);
        if (size > 0 && dur > 0) total = (size * 8) / dur;
    }

    const own = streamBitrate(video);
    if (own > 0 && (total <= 0 || own <= total)) return own;
    if (total <= 0) return 0;

    const audio = streams
        .filter((s) => s.codec_type === 'audio')
        .reduce((sum, s) => sum + (streamBitrate(s) || (toNum(s.channels, 2) > 2 ? 384000 : 160000)), 0);
    return Math.max(total - audio, total * 0.6);
};

/** Probed streams; throws when the probe is missing or empty (a failed scan is not "no video"). */
const probeStreams = (file) => {
    const streams = file && file.ffProbeData && file.ffProbeData.streams;
    if (!Array.isArray(streams) || streams.length === 0) {
        throw new Error('ffprobe data is missing or empty: the file is unreadable or its scan failed. Rescan it.');
    }
    return streams;
};

/** First real video stream: never cover art, and a still-image codec only if nothing else exists. */
const pickVideo = (streams) => {
    const candidates = streams.filter((s) => s.codec_type === 'video'
        && !(s.disposition && (s.disposition.attached_pic || s.disposition.timed_thumbnails)));
    return candidates.find((s) => !STILL_CODECS.includes(s.codec_name)) || candidates[0];
};

/** Side data entry of the given type, or {}. */
const sideData = (stream, pattern) => (stream.side_data_list || [])
    .find((d) => pattern.test(d.side_data_type || '')) || {};

/** Display rotation in degrees, 0 if none. */
const rotationOf = (video) => toNum(sideData(video, /display matrix/i).rotation, 0)
    || toNum((video.tags || {}).rotate, 0);

/**
 * Stream duration in seconds; null if unknown, 0 if the stream is known to be empty.
 * The MKV DURATION tag goes first: Matroska has no per-stream duration field, and for some files
 * ffprobe reports the container's duration (i.e. the audio's) as the video stream's.
 */
const streamDuration = (stream) => {
    const tags = stream.tags || {};
    const m = /^(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(tags.DURATION || tags['DURATION-eng'] || '');
    if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    const direct = toNum(stream.duration, 0);
    return direct > 0 ? direct : null;
};

/**
 * Tdarr re-runs the stack on the encoded cache file before it replaces the original. ffmpeg exits 0
 * on a truncated source, so this is where a shortened encode has to be caught: throwing keeps the original.
 */
const assertNotShortened = (file, otherArguments) => {
    const original = otherArguments && otherArguments.originalLibraryFile;
    if (!original || !original.ffProbeData || !original._id || original._id === file._id) return;

    const oldVideo = pickVideo(original.ffProbeData.streams || []);
    const newVideo = pickVideo(file.ffProbeData.streams);
    if (oldVideo && !newVideo) {
        throw new Error('Output has no video stream, but the original has one. Original kept.');
    }
    let before = oldVideo ? streamDuration(oldVideo) : null;
    let after = newVideo ? streamDuration(newVideo) : null;
    if (after === 0) {
        throw new Error('Output video stream is empty: source video is probably damaged. Original kept.');
    }
    if (!(before > 0 && after > 0)) {
        before = toNum(probeFormat(original).duration, 0);
        after = toNum(probeFormat(file).duration, 0);
    }
    if (before > 0 && after > 0 && before - after > Math.max(2, before * 0.005)) {
        throw new Error(`Output is ${after.toFixed(1)}s but the original is ${before.toFixed(1)}s: `
            + 'source is probably truncated or damaged. Original kept.');
    }
};

/** Throw if the source on disk is no longer the file that was probed (still copying, or replaced). */
const assertSourceUnchanged = (file) => {
    const probed = toNum(probeFormat(file).size, 0);
    let actual;
    try {
        actual = fs.statSync(file._id || file.file).size;
    } catch (_) {
        return; // Not visible from this process (e.g. unmapped node); ffmpeg fails loudly if truly absent.
    }
    if (probed > 0 && actual !== probed) {
        throw new Error(`File changed since it was scanned (${probed} -> ${actual} bytes): `
            + 'it is still being written or was replaced. Requeue it once it has settled.');
    }
};

/** Throw if writing <name>.mkv next to the original would overwrite a different, existing file. */
const assertNoCollision = (file, librarySettings, otherArguments) => {
    if (librarySettings && librarySettings.folderToFolderConversion) return;
    const original = (otherArguments && otherArguments.originalLibraryFile) || file;
    const source = original._id || original.file;
    if (!source) return;
    const { dir, name, ext } = path.parse(source);
    if (ext.toLowerCase() === '.mkv') return;
    const target = path.join(dir, `${name}.mkv`);
    if (fs.existsSync(target)) {
        throw new Error(`"${target}" already exists and would be overwritten. `
            + 'It may be left from an interrupted run: remove whichever copy is not wanted, then requeue.');
    }
};

/** ffmpeg args for audio/subtitle streams that MKV cannot hold as a plain copy. */
const mkvCompatArgs = (streams) => {
    const args = [];
    streams.filter((s) => s.codec_type === 'audio').forEach((s, i) => {
        if (!Object.prototype.hasOwnProperty.call(MKV_AUDIO_FIX, s.codec_name)) return;
        const pcm = MKV_AUDIO_FIX[s.codec_name] || (s.sample_fmt === 's16' ? 'pcm_s16le' : 'pcm_s24le');
        args.push(`-c:a:${i} ${pcm}`);
    });
    streams.filter((s) => s.codec_type === 'subtitle').forEach((s, i) => {
        if (SRT_SUBS.includes(s.codec_name)) {
            args.push(`-c:s:${i} srt`);
        } else if (!MKV_SUBS.includes(s.codec_name)) {
            throw new Error(`Subtitle stream ${s.index} (${s.codec_name || 'unknown codec'}) cannot be stored in MKV. `
                + 'Extract or remove it first; the original was not touched.');
        }
    });
    return args.join(' ');
};

/** Blank per-stream statistics tags that describe the old video; ffmpeg would copy them unchanged. */
const clearStaleTags = (video) => Object.keys(video.tags || {})
    .filter((k) => /^(BPS|NUMBER_OF_FRAMES|NUMBER_OF_BYTES|DURATION-|_STATISTICS_)[\w-]*$/i.test(k))
    .map((k) => `-metadata:s:v:0 ${k}=`)
    .join(' ');

const plugin = (file, librarySettings, rawInputs, otherArguments) => {
    const inputs = loadInputs(rawInputs);

    const response = {
        processFile: false,
        preset: '',
        container: '.mkv',
        handBrakeMode: false,
        FFmpegMode: true,
        reQueueAfter: true,
        infoLog: '',
    };

    const streams = probeStreams(file);
    assertNotShortened(file, otherArguments);
    const video = pickVideo(streams);
    if (!video) {
        response.infoLog += 'No video stream found, skipping.\n';
        return response;
    }

    const { bitrateRatio, minKbps } = inputs;
    const quality = Math.round(inputs.globalQuality);
    const bframe = Math.round(inputs.bframe);
    // Odd caps are rounded down: output is always even, so an odd cap could never be met and would loop.
    const maxH = Math.floor(inputs.maxHeight / 2) * 2;
    const maxW = Math.floor(inputs.maxWidth / 2) * 2;

    const codec = String(video.codec_name || '').toLowerCase();
    const codedW = toNum(video.width, 0);
    const codedH = toNum(video.height, 0);
    if (!codec || codedW <= 0 || codedH <= 0) {
        throw new Error(`Incomplete ffprobe data for video stream (codec "${codec}", ${codedW}x${codedH}). Rescan the file.`);
    }

    // Software decode auto-rotates, so size the output from the displayed orientation.
    const rotation = rotationOf(video);
    const swapped = Math.abs(Math.round(rotation)) % 180 === 90;
    const w = swapped ? codedH : codedW;
    const h = swapped ? codedW : codedH;

    response.infoLog += `Source: ${video.codec_name} ${codedW}x${codedH}`
        + `${rotation ? ` rotated ${rotation}` : ''}, container ${file.container}\n`;

    const ratio = Math.min(maxW / w, maxH / h);
    const needScale = ratio < 1;
    const outW = even(needScale ? w * ratio : w);
    const outH = even(needScale ? h * ratio : h);
    const resize = outW !== w || outH !== h;

    // Skip HEVC that already fits the cap (any container); oversized HEVC is downscaled and re-encoded.
    if (codec === 'hevc' && (!needScale || (codedW <= maxW && codedH <= maxH))) {
        response.infoLog += 'Already HEVC within size cap, skipping.\n';
        return response;
    }

    // Dolby Vision without a compatible base layer decodes to wrong colors; there is no safe conversion here.
    const dovi = sideData(video, /dovi|dolby vision/i);
    if (toNum(dovi.dv_profile, 0) === 5) {
        response.infoLog += 'Dolby Vision profile 5 would be encoded with wrong colors, skipping.\n';
        return response;
    }

    // Rate control: source-derived VBR target when possible, else fixed-quality ICQ.
    const srcBr = videoBitrate(file, streams, video);
    let rate;
    let rateLog;
    if (bitrateRatio > 0 && srcBr > 0) {
        const srcK = Math.round(srcBr / 1000);
        if (srcBr / 1000 <= minKbps) {
            response.infoLog += `Source video ~${srcK} kbps <= ${minKbps} kbps, skipping.\n`;
            return response;
        }
        const eff = CODEC_EFFICIENCY[codec] || 0.6;
        const pixelRatio = Math.min(1, (outW * outH) / (w * h));
        const computedK = Math.round((srcBr * eff * Math.pow(pixelRatio, 0.75) * bitrateRatio) / 1000);
        const targetK = Math.max(1, Math.min(srcK, Math.max(Math.round(minKbps), computedK)));
        rate = `-b:v ${targetK}k -maxrate ${Math.round(targetK * 1.5)}k -bufsize ${targetK * 3}k`;
        rateLog = `VBR target ${targetK} kbps (source ~${srcK} kbps`
            + `${computedK < minKbps ? `, computed ${computedK} raised to floor` : ''})`;
    } else {
        rate = `-global_quality ${quality}`;
        rateLog = `ICQ ${quality}${bitrateRatio > 0 ? ' (source bitrate unknown)' : ''}`;
    }

    // hevc_qsv cannot carry captions embedded in the video, so re-encoding deletes them for good.
    if (toNum(video.closed_captions, 0) > 0 || file.hasClosedCaptions === true) {
        const hasSubs = streams.some((s) => s.codec_type === 'subtitle');
        if (!hasSubs && !inputs.dropClosedCaptions) {
            response.infoLog += 'Only subtitles are closed captions embedded in the video, which would be lost, skipping. '
                + 'Extract them first or set dropClosedCaptions.\n';
            return response;
        }
        response.infoLog += 'Warning: closed captions embedded in the video will be dropped.\n';
    }

    const compat = mkvCompatArgs(streams);
    assertSourceUnchanged(file);
    assertNoCollision(file, librarySettings, otherArguments);

    // Chosen video, all audio/subs/attachments. By absolute index, so it is the stream inspected above.
    const videoIndex = toNum(video.index, streams.indexOf(video));
    const map = `-map 0:${videoIndex} -map 0:a? -map 0:s? -map 0:t?`;
    const dropped = streams.filter((s) => s !== video && ['video', 'data'].includes(s.codec_type));
    if (dropped.length) {
        response.infoLog += `Not carried over: ${dropped
            .map((s) => `#${s.index} ${s.codec_type}/${s.codec_name || 'unknown'}`).join(', ')}\n`;
    }
    const tail = `${compat} ${clearStaleTags(video)} -max_muxing_queue_size 9999`;

    // Encode path: always 8-bit (main profile / nv12).
    if (['smpte2084', 'arib-std-b67'].includes(video.color_transfer)) {
        response.infoLog += 'Warning: HDR source encoded to 8-bit without tone mapping, expect banding.\n';
    }
    const src10 = toNum(video.bits_per_raw_sample, 8) >= 10 || /10(le|be)/.test(video.pix_fmt || '');
    const is420 = /420/.test(video.pix_fmt || '');
    const interlaced = ['tt', 'bb', 'tb', 'bt'].includes(video.field_order);
    // Rotation and deinterlacing need software frames.
    const hwDecode = is420 && !rotation && !interlaced && (
        HW_DECODE_ANY_DEPTH.includes(codec)
        || (HW_DECODE_8BIT_ONLY.includes(codec) && !src10)
    );

    let pre;
    let vf = '';
    if (hwDecode) {
        // Full GPU path: decode -> scale_qsv -> encode (nv12 / 8-bit).
        pre = '-hwaccel qsv -hwaccel_output_format qsv';
        const opts = ['format=nv12'];
        if (resize) opts.push(`w=${outW}`, `h=${outH}`);
        vf = `-vf scale_qsv=${opts.join(':')}`;
    } else {
        // Software decode (+ deinterlace, scale) -> upload to QSV as nv12 -> encode.
        pre = '-init_hw_device qsv=hw -filter_hw_device hw';
        const f = [];
        // Output is progressive, so unseparated fields would be blended permanently by the scaler.
        if (interlaced) f.push('bwdif=mode=send_frame:deint=interlaced');
        if (resize) f.push(`scale=${outW}:${outH}:flags=lanczos`);
        f.push('format=nv12', 'hwupload=extra_hw_frames=64');
        vf = `-vf ${f.join(',')}`;
    }

    const enc = `-c:v hevc_qsv -preset ${inputs.ffmpegPreset} ${rate}`
        + ' -extbrc 1 -look_ahead 1 -look_ahead_depth 32 -refs 6'
        + ` -bf ${bframe} -b_strategy 1 -profile:v main -a53cc 0`;

    response.preset = `${pre} <io> ${map} ${vf} -c copy ${enc} ${tail}`.replace(/\s+/g, ' ');

    response.infoLog += `Decode: ${hwDecode ? 'hardware' : 'software'}; `
        + `${interlaced ? 'deinterlace; ' : ''}`
        + `${resize ? `scale to ${outW}x${outH}` : 'no scale'}; `
        + `8-bit; ${rateLog}\n`;
    response.processFile = true;
    return response;
};

module.exports.details = details;
module.exports.plugin = plugin;
