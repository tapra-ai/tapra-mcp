// End to end: the built server over stdio, against the mock API.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { ffmpeg, hasFfmpeg, makeFolders, startServer } from './helpers/harness.mjs';
import { spawnSync } from 'node:child_process';
import { sineWav, startMock } from './helpers/mock-api.mjs';

function hasSubtitlesFilter() {
  const bin = process.env.TAPRA_FFMPEG_PATH || 'ffmpeg';
  const res = spawnSync(bin, ['-hide_banner', '-f', 'lavfi', '-i', 'nullsrc=s=16x16:d=0.04', '-vf', 'subtitles', '-f', 'null', '-'], { encoding: 'utf8' });
  return !/No such filter/i.test(res.stderr ?? '');
}

let mock;
let folders;
let tapra;

before(async () => {
  mock = await startMock();
  folders = makeFolders();
  fs.writeFileSync(path.join(folders.input, 'clip.wav'), sineWav(7, 16000));
  fs.writeFileSync(
    path.join(folders.input, 'dub.srt'),
    '1\n00:00:00,500 --> 00:00:02,000\nعسلامة\n\n2\n00:00:03,000 --> 00:00:04,500\n[S2] ça va\n'
  );
  tapra = await startServer(mock, folders);
});

after(async () => {
  await tapra?.close();
  await mock?.close();
  folders?.cleanup();
});

const outFiles = () => fs.readdirSync(folders.output);

describe('Translate while the service is offline', () => {
  test('its tools and the mention in the instructions are hidden by default', async () => {
    const hidden = await startServer(mock, folders, { TAPRA_ENABLE_TRANSLATE: '' });
    try {
      const { tools } = await hidden.client.listTools();
      const names = tools.map((t) => t.name);
      for (const gone of ['translate', 'list_translation_languages', 'translate_subtitles']) assert.ok(!names.includes(gone), `${gone} should be hidden`);
      assert.ok(names.includes('convert_script') && names.includes('create_voiceover'));
      assert.doesNotMatch(hidden.client.getInstructions() ?? '', /translate/i);
    } finally {
      await hidden.close();
    }
  });
});

describe('discovery and free tools', () => {
  test('lists every tool with honest cost hints', async () => {
    const { tools } = await tapra.client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const name of ['tapra_status', 'list_voices', 'get_balance', 'speech_to_text', 'transcribe_video', 'name_speakers', 'diarize_audio', 'text_to_speech', 'create_voiceover', 'translate', 'list_translation_languages', 'convert_script']) {
      assert.ok(byName[name], `missing tool ${name}`);
    }
    for (const paid of ['speech_to_text', 'text_to_speech', 'create_voiceover', 'translate', 'convert_script']) {
      assert.equal(byName[paid].annotations.readOnlyHint, false, `${paid} must not claim to be read-only`);
    }
    for (const free of ['tapra_status', 'list_voices', 'get_balance']) assert.equal(byName[free].annotations.readOnlyHint, true);
    for (const transcriptionTool of ['speech_to_text', 'transcribe_video']) {
      const quality = byName[transcriptionTool].inputSchema.properties.quality;
      assert.deepEqual(quality.enum, ['flash', 'full'], `${transcriptionTool} exposes Scribe Flash/Full`);
      assert.match(quality.description, /tapra-scribe-flash-v1/);
      assert.match(quality.description, /0\.150 TND\/min/);
      assert.match(quality.description, /tapra-scribe-v1/);
      assert.match(quality.description, /0\.250 TND\/min/);
    }
    const tts = byName.text_to_speech;
    // A free-form name, so voices added on the server work; the built-in ones are in the description.
    assert.equal(tts.inputSchema.properties.voice.type, 'string');
    assert.match(tts.inputSchema.properties.voice.description, /youssef = .*walid = /);
    assert.ok(!('voice_reference_path' in tts.inputSchema.properties), 'cloning input must be gone');
    assert.match(tts.description, /cloning .* not currently available/i);
  });

  test('server instructions tell the model cloning is unavailable', () => {
    assert.match(tapra.client.getInstructions(), /Voice cloning is not currently available/);
  });

  test('tapra_status finds the API address from the website', async () => {
    const r = await tapra.call('tapra_status');
    assert.equal(r.isError, false);
    assert.match(r.text, new RegExp(`API: ${mock.url.replace(/[.]/g, '\\.')} \\(from website\\)`));
    assert.match(r.text, /Balance: 9\.500 TND/);
    assert.match(r.text, /Models: tapra-scribe-flash-v1, tapra-scribe-v1, tapra-scribe-flash-v1-realtime, tapra-scribe-v1-realtime, tapra-speak-v1/);
    assert.match(r.text, /tapra-scribe-flash-v1 offline \(default\): 0\.150 TND per minute/);
    assert.match(r.text, /tapra-scribe-v1 offline \(full accuracy\): 0\.250 TND per minute/);
    assert.match(r.text, /tapra-scribe-flash-v1-realtime: 0\.200 TND per minute/);
    assert.match(r.text, /tapra-scribe-v1-realtime: 0\.300 TND per minute/);
    assert.match(r.text, /Voices: youssef, zeineb, karim, sarra, anis, rim, hamza, mariem, mehdi, ines, walid, nour \(cloning not available\)/);
  });

  test('list_voices describes each voice and refuses cloning', async () => {
    const r = await tapra.call('list_voices');
    assert.match(r.text, /Zeineb .*female.*storyteller/);
    assert.match(r.text, /Sarra .*female.*Clear/);
    assert.match(r.text, /Karim .*male.*Calm/);
    assert.match(r.text, /Walid \(voice: "walid", male\)/);
    assert.match(r.text, /Youssef .*default.*Man/);
    assert.match(r.text, /Voice cloning is not currently available/);
  });

  test('list_voices reads the live server list, including voices the MCP does not ship', async () => {
    const r = await tapra.call('list_voices');
    assert.match(r.text, /Nour \(voice: "nour", female\): Woman\. Bright\./);
    assert.match(r.text, /Nour \(woman\)/);
    assert.doesNotMatch(r.text, /built-in list/);
    assert.ok(mock.calls('/v1/voices').length >= 1);
  });

  test('get_balance reads the account with the API key', async () => {
    const r = await tapra.call('get_balance');
    assert.match(r.text, /Balance: 9\.500 TND/);
    assert.match(r.text, /Test key/);
    assert.match(r.text, /tts .*120 chars/);
    assert.equal(mock.calls('/api/v1/account').at(-1).auth, 'Bearer tapra_sk_live_test_0123456789abcdefghijklmnopqrstuv');
  });
});

describe('speech', () => {
  test('text_to_speech sends the named voice, v3 model and its style hint', async () => {
    const r = await tapra.call('text_to_speech', { text: '3aslema, chna7welek?', voice: 'sarra', output_path: 'hello.wav' });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /Voice: Sarra \(full quality\)/);
    const sent = mock.calls('/v1/audio/speech').at(-1);
    assert.equal(sent.fields.voice, 'sarra');
    assert.equal(sent.fields.model, 'tapra-speak-v1');
    assert.equal(sent.fields.instruct, 'Female, Young Adult, Moderate Pitch');
    assert.equal(sent.fields.convert_arabizi, 'true');
    assert.ok(sent.idempotencyKey, 'paid calls carry an Idempotency-Key');
    assert.ok(!('ref_audio' in sent.fields) && !('clone_voice' in sent.fields));
    assert.equal(fs.readFileSync(path.join(folders.output, 'hello.wav')).toString('ascii', 0, 4), 'RIFF');
  });

  test('defaults to Youssef; flash quality uses the flash model', async () => {
    await tapra.call('text_to_speech', { text: 'Ahla' });
    assert.equal(mock.calls('/v1/audio/speech').at(-1).fields.voice, 'youssef');
    await tapra.call('text_to_speech', { text: 'Ahla', voice: 'karim', quality: 'flash' });
    assert.equal(mock.calls('/v1/audio/speech').at(-1).fields.model, 'tapra-speak-flash-v1');
  });

  test('a voice only the server knows is sent as-is, without a style hint', async () => {
    const r = await tapra.call('text_to_speech', { text: 'Ahla', voice: 'Nour' });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /Voice: Nour /);
    const sent = mock.calls('/v1/audio/speech').at(-1);
    assert.equal(sent.fields.voice, 'nour');
    assert.ok(!('instruct' in sent.fields));
  });

  test('unknown voices are rejected before any charge', async () => {
    const before = mock.calls('/v1/audio/speech').length;
    const r = await tapra.call('text_to_speech', { text: 'Ahla', voice: 'khadija' });
    assert.equal(r.isError, true);
    assert.equal(mock.calls('/v1/audio/speech').length, before);
  });

  test('never overwrites an existing output', async () => {
    await tapra.call('text_to_speech', { text: 'Ahla', output_path: 'hello.wav' });
    assert.ok(outFiles().includes('hello.wav') && outFiles().includes('hello-1.wav'));
  });

  test('budget limit stops a call before it is sent', async () => {
    const before = mock.calls('/v1/audio/speech').length;
    const r = await tapra.call('text_to_speech', { text: 'Ahla bikom', max_cost_tnd: 0.0001 });
    assert.equal(r.isError, true);
    assert.match(r.text, /above the .* limit/);
    assert.equal(mock.calls('/v1/audio/speech').length, before);
  });

  test('create_voiceover from lines writes audio, clips and a manifest', async () => {
    const r = await tapra.call('create_voiceover', { lines: ['Ahla bikom.', 'Lyoum bech nwarriwkom.'], voice: 'zeineb', output_dir: 'vo' });
    assert.equal(r.isError, false, r.text);
    const dir = path.join(folders.output, 'vo');
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.segments.length, 2);
    assert.equal(manifest.voice.id, 'zeineb');
    assert.ok(manifest.segments[1].start > manifest.segments[0].end, 'lines are sequential with a gap');
    assert.ok(fs.existsSync(path.join(dir, 'clips', '002.wav')));
    assert.ok(fs.existsSync(path.join(dir, 'voiceover.wav')));
  });

  test('create_voiceover from SRT fits each line to its slot', async () => {
    const r = await tapra.call('create_voiceover', { srt_path: 'dub.srt', voice: 'karim' });
    assert.equal(r.isError, false, r.text);
    const sent = mock.calls('/v1/audio/speech').slice(-2);
    assert.deepEqual(sent.map((s) => s.fields.target_duration), ['1.5', '1.5']);
    assert.equal(sent[0].fields.duration, undefined, 'the ignored `duration` field is no longer sent');
    assert.equal(sent[0].fields.register_st, undefined, 'the first line sets the register');
    assert.equal(sent[1].fields.register_st, '7.5', 'later lines keep the first line\'s register');
    assert.equal(sent[1].fields.input, 'ça va', 'speaker tags are not spoken');
  });

  test('text_to_speech sends style and numbers, and writes captions next to the audio', async () => {
    const r = await tapra.call('text_to_speech', {
      text: 'كلمنا على 74250 310',
      style: 'ad',
      numbers: 'french',
      captions: true,
      duration_seconds: 6,
      output_path: 'ad.wav'
    });
    assert.equal(r.isError, false, r.text);
    const sent = mock.calls('/v1/audio/speech').at(-1);
    assert.equal(sent.fields.style, 'ad');
    assert.equal(sent.fields.numbers, 'french');
    assert.equal(sent.fields.captions, 'srt');
    assert.equal(sent.fields.target_duration, '6');
    assert.equal(sent.fields.duration, undefined);
    const srt = path.join(folders.output, 'ad.srt');
    assert.ok(fs.existsSync(srt), 'captions file written');
    assert.match(r.text, /Captions: /);
  });

  test('text_to_speech sends no production fields by default', async () => {
    await tapra.call('text_to_speech', { text: 'Ahla' });
    const sent = mock.calls('/v1/audio/speech').at(-1);
    for (const f of ['style', 'numbers', 'captions', 'target_duration', 'register_st']) assert.equal(sent.fields[f], undefined, f);
  });

  test('create_voiceover needs exactly one source', async () => {
    const r = await tapra.call('create_voiceover', { lines: ['a'], script: 'b' });
    assert.equal(r.isError, true);
    assert.match(r.text, /exactly one of script, lines, or srt_path/);
  });
});

describe('transcription and text', () => {
  test('speech_to_text writes txt, srt, vtt and json in one call, with speakers', { skip: !hasFfmpeg && 'needs ffmpeg' }, async () => {
    const r = await tapra.call('speech_to_text', { input_path: 'clip.wav', output_dir: 'clip' });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /Transcribed 7\.0 s/);
    const dir = path.join(folders.output, 'clip');
    for (const ext of ['txt', 'srt', 'vtt', 'json']) assert.ok(fs.existsSync(path.join(dir, `clip.${ext}`)), ext);
    const srt = fs.readFileSync(path.join(dir, 'clip.srt'), 'utf8');
    assert.match(srt, /^1\n00:00:00,000 --> /);
    assert.match(srt, /<font color="#F4AE52">\[S1\] 3aslema/);
    assert.match(fs.readFileSync(path.join(dir, 'clip.vtt'), 'utf8'), /STYLE\n::cue\(v\[voice="S1"\]\)/);
    assert.match(fs.readFileSync(path.join(dir, 'clip.txt'), 'utf8'), /^\[00:00\] S1: 3aslema/);
    assert.match(r.text, /2 speakers detected:/);
    assert.match(r.text, /S1, amber: .*sample samples.S1\.(mp3|wav)/);
    assert.match(r.text, /NEXT STEP: .*name_speakers/);
    assert.ok(fs.existsSync(path.join(dir, 'speakers.html')));
    const sent = mock.calls('/v1/audio/transcriptions').at(-1);
    assert.equal(sent.fields.model, 'tapra-scribe-flash-v1', 'Scribe Flash is the default');
    assert.equal(sent.fields.timestamps, 'word');
    assert.equal(sent.fields.diarize, 'true');
  });

  test('quality full selects tapra-scribe-v1 and uses its higher price in budget checks', { skip: !hasFfmpeg && 'needs ffmpeg' }, async () => {
    const before = mock.calls('/v1/audio/transcriptions').length;
    const tooTight = await tapra.call('speech_to_text', { input_path: 'clip.wav', quality: 'full', max_cost_tnd: 0.02, output_dir: 'full_too_tight' });
    assert.equal(tooTight.isError, true);
    assert.match(tooTight.text, /longer than the 0\.020 TND limit|above the 0\.020 TND limit/);
    assert.equal(mock.calls('/v1/audio/transcriptions').length, before, 'full model is stopped before upload');

    const full = await tapra.call('speech_to_text', { input_path: 'clip.wav', quality: 'full', max_cost_tnd: 0.03, output_dir: 'full_model' });
    assert.equal(full.isError, false, full.text);
    assert.equal(mock.calls('/v1/audio/transcriptions').at(-1).fields.model, 'tapra-scribe-v1');

    const flash = await tapra.call('speech_to_text', { input_path: 'clip.wav', max_cost_tnd: 0.02, output_dir: 'flash_budget' });
    assert.equal(flash.isError, false, flash.text);
    assert.equal(mock.calls('/v1/audio/transcriptions').at(-1).fields.model, 'tapra-scribe-flash-v1');
  });

  test('seconds-only word timestamps are normalized to integer 10 ms times', { skip: !hasFfmpeg && 'needs ffmpeg' }, async () => {
    const legacyMock = await startMock({ wordSecondsOnly: true });
    const legacyTapra = await startServer(legacyMock, folders);
    try {
      const r = await legacyTapra.call('speech_to_text', { input_path: 'clip.wav', diarize: false, formats: ['srt'], output_dir: 'legacy_words' });
      assert.equal(r.isError, false, r.text);
      const json = JSON.parse(fs.readFileSync(path.join(folders.output, 'legacy_words', 'clip.json'), 'utf8'));
      assert.ok(json.words.length > 0);
      for (const w of json.words) {
        assert.ok(Number.isInteger(w.t0_ms) && Number.isInteger(w.t1_ms), 'milliseconds added');
        assert.equal(w.t0_ms % 10, 0);
        assert.equal(w.t1_ms % 10, 0);
        assert.equal(w.start, w.t0_ms / 1000);
        assert.equal(w.end, w.t1_ms / 1000);
      }
    } finally {
      await legacyTapra.close();
      await legacyMock.close();
    }
  });

  test('name_speakers renames, recolors and merges', { skip: !hasFfmpeg && 'needs ffmpeg' }, async () => {
    const r = await tapra.call('name_speakers', { transcript_path: 'clip', names: { S1: 'Riadh', S2: 'Host' }, colors: { Host: 'red' } });
    assert.equal(r.isError, false, r.text);
    const dir = path.join(folders.output, 'clip');
    const srt = fs.readFileSync(path.join(dir, 'clip_named.srt'), 'utf8');
    assert.match(srt, /<font color="#F4AE52">\[Riadh\] 3aslema/);
    assert.match(srt, /<font color="#FF6B6B">\[Host\] /);
    assert.match(fs.readFileSync(path.join(dir, 'clip_named.vtt'), 'utf8'), /<v Host>\[Host\]/);
    const merged = await tapra.call('name_speakers', { transcript_path: path.join(dir, 'clip.json'), names: { S1: 'Same', S2: 'same' } });
    assert.match(merged.text, /Merged: S2 into S1/);
    assert.match(merged.text, /1 speaker detected/);
    const bad = await tapra.call('name_speakers', { transcript_path: 'clip', names: { S9: 'x' } });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /No speaker S9 .*Speakers: S1, S2/);
  });

  test('diarize false writes plain text without labels', { skip: !hasFfmpeg && 'needs ffmpeg' }, async () => {
    const r = await tapra.call('speech_to_text', { input_path: 'clip.wav', diarize: false, formats: ['srt'], output_dir: 'plain' });
    assert.equal(r.isError, false, r.text);
    const files = fs.readdirSync(path.join(folders.output, 'plain')).sort();
    assert.deepEqual(files, ['clip.json', 'clip.srt']);
    assert.doesNotMatch(fs.readFileSync(path.join(folders.output, 'plain', 'clip.srt'), 'utf8'), /\[S1\]/);
    assert.doesNotMatch(r.text, /speakers? detected/);
  });

  test('inputs outside the base folder are refused', async () => {
    const outside = path.join(folders.root, 'outside.wav');
    fs.writeFileSync(outside, sineWav(1, 16000));
    const r = await tapra.call('speech_to_text', { input_path: outside });
    assert.equal(r.isError, true);
    assert.match(r.text, /outside the allowed folder/);
  });

  test('a mistyped file name gets suggestions', async () => {
    const r = await tapra.call('speech_to_text', { input_path: 'clpi.wav' });
    assert.equal(r.isError, true);
    assert.match(r.text, /Did you mean: .*clip\.wav/);
  });

  test('translate and convert_script return text and cost', async () => {
    const t = await tapra.call('translate', { text: 'chna7welek', target: 'French' });
    assert.match(t.text, /\[French\] chna7welek/);
    assert.match(t.text, /Cost: 0\.003 TND, balance left 9\.500 TND/);
    const c = await tapra.call('convert_script', { text: '3aslema', direction: 'arabizi_to_arabic' });
    assert.match(c.text, /^عسلامة/);
    assert.equal(mock.calls('/v1/converters/transliterate').at(-1).json.direction, 'ZI2AR');
  });

  test('a bad key gives a clear error', async () => {
    const bad = await startServer(mock, folders, { TAPRA_API_KEY: 'tapra_sk_live_wrong_0000000000000000000000000000' });
    try {
      const r = await bad.call('convert_script', { text: 'x', direction: 'arabic_to_arabizi' });
      assert.equal(r.isError, true);
      assert.match(r.text, /401: Missing, invalid, or revoked API key\. Check TAPRA_API_KEY\./);
    } finally {
      await bad.close();
    }
  });
});

describe('video', { skip: !hasFfmpeg && 'needs ffmpeg' }, () => {
  before(() => {
    ffmpeg([
      '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=44100',
      '-t', '7', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(folders.input, 'clip.mp4')
    ]);
  });

  test('transcribe_video writes subtitles and a burned-in copy', async () => {
    const r = await tapra.call('transcribe_video', { input_path: 'clip.mp4', burn_subtitles: true, output_dir: 'vid' });
    assert.equal(r.isError, false, r.text);
    const dir = path.join(folders.output, 'vid');
    if (hasSubtitlesFilter()) {
      assert.ok(fs.statSync(path.join(dir, 'clip_subtitled.mp4')).size > 1000);
    } else {
      // e.g. Homebrew's ffmpeg (no libass): subtitles still saved, burn-in explained.
      assert.match(r.text, /no 'subtitles' filter/);
      assert.ok(!fs.existsSync(path.join(dir, 'clip_subtitled.mp4')));
    }
    assert.match(fs.readFileSync(path.join(dir, 'clip.srt'), 'utf8'), /عسلامة/);
    assert.ok(fs.existsSync(path.join(dir, 'clip.vtt')) && fs.existsSync(path.join(dir, 'clip.txt')));
  });

  test('create_voiceover lays the narration onto the video', async () => {
    const r = await tapra.call('create_voiceover', { srt_path: 'dub.srt', video_path: 'clip.mp4', original_audio_volume: 0.2, output_dir: 'dubbed' });
    assert.equal(r.isError, false, r.text);
    assert.ok(fs.existsSync(path.join(folders.output, 'dubbed', 'clip_voiceover.mp4')));
  });

  test('long audio is transcribed in chunks with continuous timestamps', async () => {
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=16000', '-t', '960', '-c:a', 'libmp3lame', '-b:a', '16k', path.join(folders.input, 'long.mp3')]);
    const r = await tapra.call('speech_to_text', { input_path: 'long.mp3', output_dir: 'long' });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /in 2 chunks/);
    assert.match(r.text, /2 speakers detected/, 'speakers are matched across chunks');
    const json = JSON.parse(fs.readFileSync(path.join(folders.output, 'long', 'long.json'), 'utf8'));
    const ends = json.segments.map((s) => s.end);
    for (let i = 1; i < json.segments.length; i++) assert.ok(json.segments[i].start >= ends[i - 1] - 0.01, 'no duplicated overlap');
    assert.ok(json.segments.at(-1).start > 900, 'second chunk is offset');
    const starts = json.segments.map((s) => s.start);
    assert.deepEqual(starts, [...starts].sort((a, b) => a - b));
    assert.ok(json.words.length > 0, 'word timestamps kept');
    assert.ok(json.words.every((w) => Number.isInteger(w.t0_ms) && Number.isInteger(w.t1_ms) && w.t0_ms % 10 === 0 && w.t1_ms % 10 === 0), 'native 10 ms word times');
    assert.equal(json.words[0].start, json.words[0].t0_ms / 1000);
    assert.equal(json.words[0].end, json.words[0].t1_ms / 1000);
  });
});
