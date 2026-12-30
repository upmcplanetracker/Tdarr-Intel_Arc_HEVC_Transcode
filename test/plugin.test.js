'use strict';

// Unit tests: decisions and generated ffmpeg arguments, using synthetic probe data.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { details, plugin } = require('../Tdarr_Plugin_local_QSV_HEVC_MKV_720p.js');

/** H.264 1080p stream with overrides. */
const video = (o = {}) => ({
    index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080,
    pix_fmt: 'yuv420p', bit_rate: '8000000', field_order: 'progressive', ...o,
});
/** Tdarr file object around the given streams. */
const file = (streams, o = {}) => ({
    _id: '/nonexistent/in.mkv', container: 'mkv',
    ffProbeData: { streams, format: { bit_rate: '9000000', duration: '3600' } }, ...o,
});
const run = (f, inputs = {}, other = {}, lib = {}) => plugin(f, lib, inputs, other);

test('1080p H.264 is downscaled on the GPU path', () => {
    const r = run(file([video()]));
    assert.equal(r.processFile, true);
    assert.match(r.preset, /^-hwaccel qsv .*<io> -map 0:0 .*scale_qsv=format=nv12:w=1280:h=720 .*-b:v 2352k/);
});

test('blank inputs use defaults and do not mutate the caller object', () => {
    const inputs = { maxHeight: ' ', maxWidth: null, bframe: '' };
    assert.equal(run(file([video()]), inputs).preset, run(file([video()])).preset);
    assert.deepEqual(inputs, { maxHeight: ' ', maxWidth: null, bframe: '' });
});

test('invalid inputs throw instead of becoming 0', () => {
    for (const bad of [
        { maxHeight: '720p' }, { maxHeight: 0 }, { maxWidth: '1,280' }, { maxWidth: -1 }, { bitrateRatio: '90%' },
        { bitrateRatio: 90 }, { globalQuality: 0 }, { bframe: 99 }, { minKbps: 'x' }, { ffmpegPreset: 'turbo' },
    ]) {
        assert.throws(() => run(file([video()]), bad), /Invalid plugin input/, JSON.stringify(bad));
    }
});

test('missing or partial probe data throws, audio-only skips', () => {
    for (const f of [null, {}, file([]), file([video({ width: undefined })]), file([video({ codec_name: undefined })])]) {
        assert.throws(() => run(f), /ffprobe data/);
    }
    assert.equal(run(file([{ index: 0, codec_type: 'audio', codec_name: 'mp3' }])).processFile, false);
});

test('every output is accepted on the next pass (no re-encode loop)', () => {
    for (const [mw, mh] of [[1280, 720], [5000, 541], [853, 481], [129, 8192]]) {
        for (const [w, h] of [[1920, 1080], [1918, 1080], [3840, 1600], [1281, 721], [1080, 1920], [853, 480]]) {
            const inputs = { maxWidth: mw, maxHeight: mh, minKbps: 0 };
            const r = run(file([video({ width: w, height: h })]), inputs);
            const [, ow, oh] = /w=(\d+):h=(\d+)/.exec(r.preset) || [0, w, h];
            const again = run(file([video({ codec_name: 'hevc', width: +ow, height: +oh })]), inputs);
            assert.equal(again.processFile, false, `${w}x${h} cap ${mw}x${mh} -> ${ow}x${oh}`);
        }
    }
});

test('an unflagged poster is not mistaken for the movie', () => {
    const r = run(file([video({ codec_name: 'mjpeg', width: 300, height: 300 }), video({ index: 1 })]));
    assert.match(r.preset, /-map 0:1 /);
    assert.match(r.infoLog, /Not carried over: #0 video\/mjpeg/);
});

test('impossible stream bitrate falls back to the container bitrate', () => {
    const r = run(file([video({ bit_rate: undefined, tags: { BPS: '50000000' } })]));
    assert.match(r.infoLog, /source ~9000 kbps/);
});

test('target never exceeds the source bitrate', () => {
    const r = run(file([video({ codec_name: 'av1', width: 1280, height: 720, bit_rate: '2000000' })]), { bitrateRatio: 2 });
    assert.match(r.preset, /-b:v 2000k/);
});

test('stale statistics tags are cleared on the new video stream', () => {
    const r = run(file([video({ tags: { 'BPS-eng': '1', 'DURATION-eng': 'x', _STATISTICS_TAGS: 'BPS', title: 'a b' } })]));
    assert.match(r.preset, /-metadata:s:v:0 BPS-eng= -metadata:s:v:0 DURATION-eng= -metadata:s:v:0 _STATISTICS_TAGS= /);
    assert.doesNotMatch(r.preset, /title/);
});

test('streams MKV cannot hold are converted by position, or refused', () => {
    const s = (index, codec_type, codec_name, o) => ({ index, codec_type, codec_name, ...o });
    const r = run(file([video(), s(1, 'audio', 'ac3'), s(2, 'audio', 'pcm_bluray', { sample_fmt: 's32' }),
        s(3, 'subtitle', 'subrip'), s(4, 'subtitle', 'mov_text')]));
    assert.match(r.preset, /-c:a:1 pcm_s24le -c:s:1 srt/);
    for (const name of ['dvb_teletext', 'ttml', undefined]) {
        assert.throws(() => run(file([video(), s(1, 'subtitle', name)])), /cannot be stored in MKV/);
    }
});

test('rotated and interlaced sources use software frames', () => {
    const rot = run(file([video({ side_data_list: [{ side_data_type: 'Display Matrix', rotation: -90 }] })]));
    assert.match(rot.preset, /-init_hw_device .*scale=406:720/);
    const tt = run(file([video({ field_order: 'tt' })]));
    assert.match(tt.preset, /-vf bwdif=mode=send_frame:deint=interlaced,scale=1280:720/);
});

test('rotated HEVC whose coded size fits is still skipped', () => {
    const v = video({ codec_name: 'hevc', width: 1280, height: 720, tags: { rotate: '90' } });
    assert.equal(run(file([v])).processFile, false);
});

test('Dolby Vision profile 5 is skipped, profile 8 is not', () => {
    const dv = (p) => run(file([video({
        codec_name: 'hevc', width: 3840, height: 2160,
        side_data_list: [{ side_data_type: 'DOVI configuration record', dv_profile: p }],
    })]));
    assert.equal(dv(5).processFile, false);
    assert.equal(dv(8).processFile, true);
});

test('embedded captions are kept unless opted out or other subtitles exist', () => {
    const cc = video({ closed_captions: 1 });
    assert.equal(run(file([cc])).processFile, false);
    assert.equal(run(file([cc]), { dropClosedCaptions: 'true' }).processFile, true);
    assert.equal(run(file([cc, { index: 1, codec_type: 'subtitle', codec_name: 'subrip' }])).processFile, true);
});

test('shortened output throws; matching output and first pass do not', () => {
    const original = file([video()], { _id: '/lib/a.mkv' });
    const encoded = (duration) => {
        const f = file([video({ codec_name: 'hevc', width: 1280, height: 720 })], { _id: '/cache/a.mkv' });
        f.ffProbeData.format.duration = duration;
        return f;
    };
    const other = { originalLibraryFile: original };
    assert.throws(() => run(encoded('1800'), {}, other), /Original kept/);
    assert.equal(run(encoded('3599.5'), {}, other).processFile, false);
    assert.equal(run(original, {}, other).processFile, true);
});

test('lost picture with complete audio throws, although container and stream durations still match', () => {
    const original = file([video({ duration: '3600' })], { _id: '/lib/a.mp4' });
    const encoded = (DURATION) => file(
        [video({ codec_name: 'hevc', width: 1280, height: 720, duration: '3600', tags: { DURATION } })],
        { _id: '/cache/a.mkv' },
    );
    const again = (f, o = original) => run(f, {}, { originalLibraryFile: o });
    assert.throws(() => again(encoded('00:30:00.000000000')), /Output is 1800\.0s but the original is 3600\.0s/);
    assert.throws(() => again(encoded('00:00:00.000000000')), /stream is empty/);
    assert.throws(() => again(encoded('00:00:00.000000000'), file([video()], { _id: '/lib/a.mkv' })), /stream is empty/);
    assert.equal(again(encoded('00:59:59.500000000')).processFile, false);
});

test('changed source and existing sibling .mkv throw before any work', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdarr-'));
    t.after(() => fs.rmSync(dir, { recursive: true }));
    const src = path.join(dir, 'a.mp4');
    fs.writeFileSync(src, 'x'.repeat(100));
    const f = file([video()], { _id: src, container: 'mp4' });
    f.ffProbeData.format.size = '60';
    assert.throws(() => run(f), /changed since it was scanned/);
    f.ffProbeData.format.size = '100';
    assert.equal(run(f).processFile, true);
    fs.writeFileSync(path.join(dir, 'a.mkv'), 'other');
    assert.throws(() => run(f), /already exists/);
    assert.equal(run(f, {}, {}, { folderToFolderConversion: true }).processFile, true);
});

test('output without a video stream throws, unless the original had none either', () => {
    const audio = { index: 0, codec_type: 'audio', codec_name: 'aac' };
    const out = file([audio], { _id: '/cache/a.mkv' });
    const other = (streams) => ({ originalLibraryFile: file(streams, { _id: '/lib/a.mkv' }) });
    assert.throws(() => run(out, {}, other([video(), audio])), /no video stream/);
    assert.equal(run(out, {}, other([audio])).processFile, false);
});

test('the file is named after the plugin id, as Tdarr loads <id>.js', () => {
    assert.ok(fs.existsSync(path.join(__dirname, '..', `${details().id}.js`)));
});

test('every input has a valid default', () => {
    for (const i of details().Inputs) assert.notEqual(i.defaultValue, undefined, i.name);
    assert.doesNotThrow(() => run(file([video()]), undefined));
});
