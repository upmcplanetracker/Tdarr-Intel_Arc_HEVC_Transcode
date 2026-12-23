'use strict';

// Integration tests: run the generated arguments through real ffmpeg.
// CI has no Intel GPU, so only the QSV-specific parts are swapped for software equivalents.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { plugin } = require('../Tdarr_Plugin_jsrv_Intel_Arc_HEVC_Transcode.js');

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
if (!hasFfmpeg && process.env.CI) throw new Error('ffmpeg is required in CI');
const opts = { skip: !hasFfmpeg && 'ffmpeg not installed' };

let dir;
const at = (name) => path.join(dir, name);
const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args]);

/** Build a Tdarr-like file object from a real ffprobe scan. */
const scan = (p) => ({
    _id: p, file: p, container: path.extname(p).slice(1),
    ffProbeData: JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', p])),
});

/** Replace GPU-only arguments; fails if the plugin's QSV syntax changes and nothing matches. */
const toSoftware = (preset) => {
    const out = preset
        .replace(/-hwaccel qsv -hwaccel_output_format qsv|-init_hw_device qsv=hw -filter_hw_device hw/, '')
        .replace(/scale_qsv=format=nv12(?::w=(\d+):h=(\d+))?/, (_, w, h) => `${w ? `scale=${w}:${h},` : ''}format=yuv420p`)
        .replace('format=nv12,hwupload=extra_hw_frames=64', 'format=yuv420p')
        .replace(/-c:v hevc_qsv .*? -a53cc 0/, '-c:v libx265 -preset ultrafast -x265-params log-level=none');
    assert.doesNotMatch(out, /qsv|hwupload/);
    return out;
};

/** Run plugin + ffmpeg on a fixture and return the scanned output. */
const encode = (name, inputs = {}) => {
    const r = plugin(scan(at(name)), {}, { minKbps: 0, ...inputs }, {});
    assert.equal(r.processFile, true, r.infoLog);
    const [pre, post] = toSoftware(r.preset).split('<io>').map((s) => s.trim().split(/\s+/).filter(Boolean));
    const out = at(`${name}.out.mkv`);
    ff(...pre, '-i', at(name), ...post, out);
    return scan(out);
};
const stream = (f, type) => f.ffProbeData.streams.find((s) => s.codec_type === type);

before(() => {
    if (!hasFfmpeg) return;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdarr-ff-'));
    fs.writeFileSync(at('s.srt'), '1\n00:00:00,100 --> 00:00:00,900\nhello\n');
    ff('-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:d=1', '-f', 'lavfi', '-i', 'sine=d=1', '-i', at('s.srt'),
        '-c:v', 'mpeg4', '-b:v', '8M', '-c:a', 'aac', '-c:s', 'mov_text', at('base.mp4'));
});
after(() => { if (dir) fs.rmSync(dir, { recursive: true }); });

test('mp4 with mov_text becomes a capped HEVC mkv and is skipped next time', opts, () => {
    const out = encode('base.mp4');
    const v = stream(out, 'video');
    assert.deepEqual([v.codec_name, v.width, v.height], ['hevc', 1280, 720]);
    assert.equal(stream(out, 'subtitle').codec_name, 'subrip');
    assert.equal(plugin(out, {}, {}, {}).processFile, false);
});

test('poster-first file keeps the movie', opts, () => {
    ff('-f', 'lavfi', '-i', 'testsrc=s=300x300:d=1', '-i', at('base.mp4'), '-map', '0:v', '-map', '1:v',
        '-c:v:0', 'mjpeg', '-c:v:1', 'copy', at('poster.mov'));
    assert.equal(stream(encode('poster.mov'), 'video').width, 1280);
});

test('rotated source is encoded upright with square pixels', opts, () => {
    ff('-i', at('base.mp4'), '-map', '0:v', '-c', 'copy', at('plain.mp4'));
    // Patch the track matrix to a 90 degree rotation (works on every ffmpeg version).
    const buf = fs.readFileSync(at('plain.mp4'));
    const identity = Buffer.from('000100000000000000000000000000000001000000000000000000000000000040000000', 'hex');
    const rotated = Buffer.alloc(36);
    rotated.writeInt32BE(0x10000, 4);
    rotated.writeInt32BE(-0x10000, 12);
    rotated.writeInt32BE(0x40000000, 32);
    rotated.copy(buf, buf.indexOf(identity, buf.indexOf('tkhd')));
    fs.writeFileSync(at('rot.mp4'), buf);
    const v = stream(encode('rot.mp4'), 'video');
    assert.deepEqual([v.width, v.height], [406, 720]);
});

test('interlaced source is deinterlaced', opts, () => {
    ff('-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=50:d=1', '-vf', 'interlace', '-c:v', 'mpeg2video', '-b:v', '8M',
        '-flags', '+ildct+ilme', at('int.ts'));
    assert.match(plugin(scan(at('int.ts')), {}, {}, {}).preset, /bwdif/);
    assert.equal(stream(encode('int.ts'), 'video').height, 720);
});

test('Blu-ray PCM audio is stored losslessly', opts, () => {
    ff('-i', at('base.mp4'), '-map', '0:v', '-map', '0:a', '-ac', '2', '-ar', '48000', '-c:v', 'libx264', '-preset', 'ultrafast',
        '-b:v', '6M', '-c:a', 'pcm_bluray', '-sample_fmt', 's16', '-strict', '-2', at('bd.m2ts'));
    const out = encode('bd.m2ts');
    const md5 = (p) => String(ff('-i', p, '-map', '0:a', '-c:a', 'pcm_s16le', '-f', 'md5', '-'));
    assert.equal(stream(out, 'audio').codec_name, 'pcm_s16le');
    assert.equal(md5(out._id), md5(at('bd.m2ts')));
});

test('statistics tags of the old video do not survive', opts, () => {
    ff('-i', at('base.mp4'), '-map', '0:v', '-c', 'copy', '-metadata:s:v:0', 'BPS=7000000', '-metadata:s:v:0', 'BPS-eng=7000000',
        at('tags.mkv'));
    const { tags } = stream(encode('tags.mkv'), 'video');
    assert.deepEqual(Object.keys(tags).filter((k) => /BPS/.test(k)), []);
});

test('truncated source encodes with exit 0 but is rejected before replacing the original', opts, () => {
    ff('-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:d=12', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '4M', at('full.mkv'));
    const whole = fs.readFileSync(at('full.mkv'));
    fs.writeFileSync(at('cut.mkv'), whole.subarray(0, whole.length / 2));
    const out = encode('cut.mkv');
    assert.throws(() => plugin(out, {}, {}, { originalLibraryFile: scan(at('cut.mkv')) }), /Original kept/);
});

test('damaged video with intact audio encodes with exit 0 but is rejected', opts, () => {
    ff('-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:d=12', '-f', 'lavfi', '-i', 'sine=d=12', '-c:v', 'libx264',
        '-preset', 'ultrafast', '-b:v', '4M', '-c:a', 'aac', at('av.mp4'));
    const probe = scan(at('av.mp4'));
    // Blank every video packet but the first; the index and all audio packets stay intact. With this few
    // frames ffprobe reports the container's duration for the output's video stream.
    const packets = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries',
        'packet=pos,size', '-of', 'json', at('av.mp4')])).packets;
    const buf = fs.readFileSync(at('av.mp4'));
    packets.slice(1).forEach((p) => buf.fill(0, Number(p.pos), Number(p.pos) + Number(p.size)));
    fs.writeFileSync(at('avcut.mp4'), buf);
    const out = encode('avcut.mp4');
    assert.ok(Math.abs(Number(out.ffProbeData.format.duration) - Number(probe.ffProbeData.format.duration)) < 1);
    assert.throws(() => plugin(out, {}, {}, { originalLibraryFile: scan(at('avcut.mp4')) }), /Original kept/);
});
