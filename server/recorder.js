const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { db, getSetting, setSetting, getSystemSetting, setSystemSetting } = require('./db');
const notifier = require('./notifier');
const { buildStreamEntryPath, buildCatchupEntryPath, lineStreamEntryPath, lineCatchupEntryPath } = require('./streamEntry');
const recordingLine = require('./recordingLine');

const BASE_RECORDINGS_DIR = process.env.RECORDINGS_PATH || '/recordings';
const PORT = process.env.PORT || 3000;
const TICK_MS = 15000;

fs.mkdirSync(BASE_RECORDINGS_DIR, { recursive: true });
console.log(`[recorder] recordings will be written under: ${BASE_RECORDINGS_DIR} (one subfolder per user)`);
if (BASE_RECORDINGS_DIR !== '/recordings') {
  console.warn(
    `[recorder] WARNING: RECORDINGS_PATH is set to "${BASE_RECORDINGS_DIR}", not the default "/recordings". ` +
    `This must be a path INSIDE the container that you've mounted a volume to (e.g. via docker-compose's ` +
    `"volumes:" section) - it should NOT be a host filesystem path like "/mnt/user/...". If it is a host ` +
    `path, ffmpeg is writing files inside the container's own filesystem, which won't show up on your host ` +
    `and will be lost on restart. Check your container's environment variables/volume mappings.`
  );
}

function userRecordingsDir(userId) {
  const dir = path.join(BASE_RECORDINGS_DIR, String(userId));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// recordingId -> { proc }
const activeProcs = new Map();
let tickTimer = null;

function padMinutes(userId) {
  return {
    before: Number(getSetting(userId, 'record_pad_before_min', 2)) || 0,
    after: Number(getSetting(userId, 'record_pad_after_min', 5)) || 0,
  };
}

// (2.10.5) The recorder-wide default format (Admin Settings): what every user without a choice of
// their own records in. TS or MKV-after-recording only. Defaults to mkv_post (record as TS, convert to MKV).
function defaultRecordFormat() {
  const f = getSystemSetting('default_record_format', 'mkv_post');
  return f === 'ts' ? 'ts' : 'mkv_post';
}

/** Saves the default format; with [applyToAll], every user's own choice is cleared so all use it. */
function setDefaultRecordFormat(fmt, applyToAll) {
  setSystemSetting('default_record_format', fmt === 'mkv_post' || fmt === 'mkv' ? 'mkv_post' : 'ts');
  if (applyToAll) db.prepare(`DELETE FROM settings WHERE key = 'record_format'`).run();
  return defaultRecordFormat();
}

function recordFormat(userId) {
  const f = getSetting(userId, 'record_format', null) ?? defaultRecordFormat();
  // (2.10.4) A live .mkv is only well-formed if ffmpeg exits cleanly, and a stall stop or reconnect
  // leaves it without its index: DPTV-Player then shows a black screen. "mkv" now records as .ts and
  // remuxes to a finished .mkv at the end, as "mkv_post" always has.
  if (f === 'mkv') return 'mkv_post';
  return ['ts', 'mkv_post'].includes(f) ? f : 'ts'; // whitelist - never trust an unexpected stored value
}

function safeFilenamePart(str) {
  return String(str).replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '').slice(0, 100);
}

function buildFilename(row, ext) {
  const d = new Date(row.rec_start);
  const stamp = d.toISOString().replace(/[:T]/g, '-').slice(0, 16);
  return `${safeFilenamePart(row.program_title)}_${stamp}.${ext}`;
}

function rowById(id) {
  return db.prepare('SELECT * FROM recordings WHERE id = ?').get(id);
}

// scoped variant used anywhere a user is acting on their own recording, so
// one user can never see/cancel/delete another user's row by guessing an id
function ownedRowById(userId, id) {
  return db.prepare('SELECT * FROM recordings WHERE user_id = ? AND id = ?').get(userId, id);
}

function listRecordings(userId) {
  return db.prepare('SELECT * FROM recordings WHERE user_id = ? ORDER BY rec_start DESC LIMIT 200').all(userId);
}

function findForProgram(userId, channelId, programStart, programStop) {
  return db.prepare(`
    SELECT * FROM recordings
    WHERE user_id = ? AND channel_id = ? AND program_start = ? AND program_stop = ? AND status != 'cancelled'
    ORDER BY id DESC LIMIT 1
  `).get(userId, channelId, programStart, programStop);
}

// ---------------- scheduling ----------------
function scheduleRecording(userId, { channelId, channelName, programTitle, programStart, programStop }) {
  const existing = findForProgram(userId, channelId, programStart, programStop);
  if (existing && ['scheduled', 'recording', 'completed'].includes(existing.status)) {
    return existing; // already scheduled/recording/recorded - don't duplicate
  }

  const { before, after } = padMinutes(userId);
  const now = Date.now();
  let recStart = programStart - before * 60000;
  let recEnd = programStop + after * 60000;
  let kind = 'live';
  if (programStop <= now) {
    // Already aired: fetch it from the provider's archive (catch-up) instead,
    // starting now. rec_end becomes a deadline for the download - archives
    // usually stream at least as fast as real time - plus headroom.
    kind = 'catchup';
    recStart = now;
    recEnd = now + (programStop - programStart) + (before + after) * 60000 + CATCHUP_HEADROOM_MS;
  } else if (recStart < now) {
    recStart = now; // program already airing (or padding pushed us into the past)
  }

  const info = db.prepare(`
    INSERT INTO recordings (user_id, channel_id, channel_name, program_title, program_start, program_stop, rec_start, rec_end, status, created_at, kind)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?)
  `).run(userId, channelId, channelName, programTitle, programStart, programStop, recStart, recEnd, now, kind);

  const row = rowById(info.lastInsertRowid);
  if (recStart <= now) startRecording(row); // starts immediately if within the window right now
  return rowById(row.id);
}

// Get actual duration in seconds by probing the file with ffprobe
function probeFileDuration(filePath) {
  return new Promise((resolve) => {
    const proc = spawn('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1:nokey_newline=1',
      filePath,
    ], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    let output = '';
    proc.stdout.on('data', (chunk) => { output += chunk.toString(); });
    proc.on('close', () => {
      const duration = parseFloat(output.trim());
      resolve(Number.isFinite(duration) && duration > 0 ? Math.round(duration) : null);
    });
    proc.on('error', () => resolve(null));
  });
}

function remuxToMkv(row, tsPath) {
  const mkvPath = tsPath.replace(/\.ts$/, '.mkv');
  const mkvFilename = path.basename(mkvPath);
  console.log(`[recorder] #${row.id} remuxing to .mkv -> ${mkvPath}`);

  // Probe the actual file duration to ensure correct metadata
  probeFileDuration(tsPath).then((actualDurationSec) => {
    const args = ['-y', '-i', tsPath, '-c', 'copy', '-f', 'matroska'];
    if (actualDurationSec) {
      // Add duration metadata if we could probe it
      args.push('-metadata', `duration=${actualDurationSec * 1000}`);
    }
    args.push(mkvPath);

    const proc = spawn('ffmpeg', args, {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderrTail = '';
    proc.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk.toString()).slice(-2000); });

    proc.on('close', (code) => {
      if (code === 0 && fs.existsSync(mkvPath) && fs.statSync(mkvPath).size > 0) {
        fs.unlink(tsPath, () => {});
        db.prepare(`UPDATE recordings SET filename=? WHERE id=?`).run(mkvFilename, row.id);
        setSetting(row.user_id, `mkv_checked_${row.id}`, '1'); // already finished properly (2.10.4)
        console.log(`[recorder] #${row.id} remux complete, removed source .ts${actualDurationSec ? ` (duration ${actualDurationSec}s)` : ''}`);
      } else {
        // remux failed - keep the original .ts, it's still a perfectly valid
        // recording, just not repackaged. Don't touch status/filename.
        console.warn(`[recorder] #${row.id} remux to .mkv failed (code ${code}) - keeping the .ts file as-is. ${stderrTail.split('\n').filter(Boolean).slice(-3).join(' | ')}`);
        fs.unlink(mkvPath, () => {}); // clean up any partial .mkv leftover
      }
    });
    proc.on('error', (err) => {
      console.warn(`[recorder] #${row.id} could not start remux ffmpeg: ${err.message} - keeping the .ts file as-is.`);
    });
  });
}

const MAX_RESUME_ATTEMPTS = 5;
const CATCHUP_HEADROOM_MS = 30 * 60000; // catch-up deadline slack beyond the programme's own length
const EARLY_EXIT_THRESHOLD_MS = 20000; // exiting >20s before rec_end counts as "early" - a clean
                                        // finish via -t naturally lands within a couple seconds of it
const RESUME_BACKOFF_MS = 4000;
const FAST_FAIL_MS = 30000; // a live attempt that fails this soon never had a stream going
const STALL_MS = 60000;     // an ffmpeg that writes nothing for this long is stopped and reconnected

function buildFfmpegArgs(streamUrl, output, durationSec, muxer, hlsInput = true, atLiveEdge = false) {
  return [
    '-y',
    // tolerate brief network drop-outs/buffering instead of failing outright -
    // reconnect automatically rather than treating a momentary hiccup as fatal
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5',
    // belt-and-suspenders: proxy URLs now carry real extensions, but some
    // providers use segment extensions outside ffmpeg's built-in whitelist
    // (e.g. unusual fMP4 naming) - this avoids that whole class of "not in
    // allowed_segment_extensions" failures. HLS-demuxer-only: a raw .ts input
    // (catch-up) rejects it outright ("Option allowed_extensions not found").
    ...(hlsInput ? ['-allowed_extensions', 'ALL'] : []),
    // A reconnect rejoins at the newest segment. By default ffmpeg starts a live HLS playlist three
    // segments back, which the earlier attempt had already written to this file, so every reconnect
    // repeated those seconds in the recording (2.6.2). A raw .ts entry has no window to rejoin.
    ...(hlsInput && atLiveEdge ? ['-live_start_index', '-1'] : []),
    '-fflags', '+genpts+discardcorrupt', // regenerate timestamps if missing/broken, and drop
                                          // individually corrupt packets instead of aborting -
                                          // live TV streams routinely have minor irregularities
                                          // that a stricter muxer (esp. Matroska's trailer/index)
                                          // would otherwise choke on
    '-i', streamUrl,
    '-c', 'copy', // always stream copy - never re-encode, regardless of container
    '-max_muxing_queue_size', '4096', // avoids "too many packets buffered" aborts when input
                                       // timing is irregular, common with live stream copy
    '-avoid_negative_ts', 'make_zero',
    '-f', muxer,
    '-t', String(durationSec),
    output,
  ];
}

// Spawns one ffmpeg run and resolves when it exits - never rejects, so the
// orchestrator below can treat every outcome (clean exit, crash, spawn
// failure) uniformly.
//
// When `appendTo` is given (the ts/mpegts resumable path), ffmpeg muxes to
// stdout instead of a file path, piped straight onto that (already-open,
// shared across every attempt for this recording) write stream as bytes
// arrive - so the file on disk grows continuously in real time, exactly
// like an uninterrupted recording, instead of only advancing in bursts
// whenever a resumed attempt happens to fully finish. Raw MPEG-TS has no
// trailer/index, so appending mid-stream (even across separate ffmpeg
// processes) is always safe.
function runFfmpegSegment(row, streamUrl, outputPath, durationSec, muxer, appendTo, hlsInput = true, atLiveEdge = false) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn('ffmpeg', buildFfmpegArgs(streamUrl, appendTo ? 'pipe:1' : outputPath, durationSec, muxer, hlsInput, atLiveEdge), {
        stdio: appendTo ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'ignore', 'pipe'],
      });
    } catch (err) {
      resolve({ code: -1, stderrTail: 'Could not start ffmpeg: ' + err.message });
      return;
    }
    activeProcs.set(row.id, { proc });
    let stderrTail = '';
    proc.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk.toString()).slice(-4000); });
    // Stall watchdog: an ffmpeg that writes nothing for STALL_MS is waiting on a stream that is not coming
    // (it used to sit there until the end-time safety net killed it, with nothing recorded). It is stopped
    // and reported as stalled, so the attempt loop can reconnect - on the .ts entry, the first time.
    let lastProgressAt = Date.now();
    let lastSize = -1;
    let stalled = false;
    if (appendTo) {
      proc.stdout.on('data', () => { lastProgressAt = Date.now(); });
      // {end:false}: a resume reconnects a *new* ffmpeg process onto this
      // same still-open destination stream - ending it when this process's
      // stdout closes would break every subsequent attempt
      proc.stdout.pipe(appendTo, { end: false });
    }
    const watchdog = setInterval(() => {
      if (!appendTo) {
        const size = fs.existsSync(outputPath) ? fs.statSync(outputPath).size : -1;
        if (size !== lastSize) { lastSize = size; lastProgressAt = Date.now(); }
      }
      if (Date.now() - lastProgressAt > STALL_MS) {
        stalled = true;
        stderrTail += `\nNo data for ${Math.round(STALL_MS / 1000)}s - stopped and reconnecting`;
        proc.kill('SIGTERM');
      }
    }, 5000);
    proc.on('close', (code) => {
      clearInterval(watchdog);
      activeProcs.delete(row.id);
      resolve({ code, stderrTail, stalled });
    });
    proc.on('error', (err) => {
      clearInterval(watchdog);
      activeProcs.delete(row.id);
      resolve({ code: -1, stderrTail: 'ffmpeg error: ' + err.message });
    });
  });
}

// Resolves once a writable stream has fully flushed - used so a subsequent
// fs.statSync of the file it was writing reflects the true final size,
// rather than racing the stream's own internal buffering.
function closeStream(stream) {
  return new Promise((resolve) => stream.end(resolve));
}

async function startRecording(row) {
  if (activeProcs.has(row.id)) return;
  // Taken before anything is awaited, so recordings starting together are given the line in tick()'s order.
  const onDefault = recordingLine.claim(row.id);
  try {
    await recordOn(row, onDefault);
  } finally {
    recordingLine.release(row.id);
  }
}

async function recordOn(row, onDefault) {
  const format = recordFormat(row.user_id);
  // "mkv_post" records as .ts throughout (so it stays watchable while still
  // recording, unlike a growing/unfinalized .mkv), then gets remuxed to a
  // proper finished .mkv once the recording completes. Raw .ts is also what
  // makes auto-resume-on-failure possible below - MPEG-TS can be safely
  // concatenated at the byte level; Matroska cannot, so live "mkv" format
  // doesn't get the resume benefit.
  const recordAsTs = format === 'ts' || format === 'mkv_post';
  const ext = recordAsTs ? 'ts' : 'mkv';
  const muxer = recordAsTs ? 'mpegts' : 'matroska';
  const filename = buildFilename(row, ext);
  const outputPath = path.join(userRecordingsDir(row.user_id), filename);

  db.prepare(`UPDATE recordings SET status='recording', filename=? WHERE id=?`).run(filename, row.id);
  notifier.notifyRecordingStarted(row.user_id, row.program_title);

  // One append stream shared across every attempt for this recording (only
  // for the resumable ts/mpegts path - live "mkv" still writes straight to
  // its file path via ffmpeg, unchanged, since it can't be safely resumed
  // by appending regardless of how the bytes get to disk).
  const appendStream = recordAsTs ? fs.createWriteStream(outputPath, { flags: 'a' }) : null;
  let appendStreamErr = '';
  if (appendStream) {
    appendStream.on('error', (err) => {
      appendStreamErr = err.message;
      console.error(`[recorder] #${row.id} error writing to ${outputPath}: ${err.message}`);
    });
  }

  let attempt = 0;
  let lastResult = null;
  // The live entry is the HLS proxy, but some providers answer a channel's .m3u8 with its raw, never-
  // ending MPEG-TS stream (often only after a reconnect). The HLS proxy buffers whole responses, so that
  // stream never arrives, and ffmpeg 5.x also refuses the HLS-only -allowed_extensions on it ("Option
  // allowed_extensions not found"). The first time a live attempt fails within FAST_FAIL_MS - ffmpeg never
  // got a stream going - the rest of this recording uses the channel's .ts entry instead, which the raw
  // ts proxy streams through as it arrives, without the HLS option. That retry is outside the resume budget.
  let liveExt = 'm3u8';
  let tsFallbackUsed = false;

  // Catch-up: the archive window is the programme plus the user's padding, and
  // the stream ends on its own when that window has been sent.
  const isCatchup = row.kind === 'catchup';
  const { before: padBefore, after: padAfter } = padMinutes(row.user_id);
  const archiveStart = row.program_start - padBefore * 60000;
  const archiveMinutes = Math.ceil((row.program_stop + padAfter * 60000 - archiveStart) / 60000);

  // The default recording line (2.8.0), when this recording holds it and the line carries the channel.
  let line = null;
  if (onDefault) {
    try {
      line = await recordingLine.lineFor(row.user_id, row.channel_id);
    } catch (err) {
      console.warn(`[recorder] #${row.id} the default line's channel list could not be read (${err.message}) - using the user's login`);
    }
    if (!line) recordingLine.release(row.id);
  }
  const useOwnLogin = (why) => {
    console.log(`[recorder] #${row.id} recording with the login of the user who scheduled it${why ? ` (${why})` : ''}`);
    line = null;
    recordingLine.release(row.id);
    db.prepare(`UPDATE recordings SET line='own' WHERE id=?`).run(row.id);
  };
  if (line) {
    console.log(`[recorder] #${row.id} recording on the default line`);
    db.prepare(`UPDATE recordings SET line='default' WHERE id=?`).run(row.id);
  } else {
    useOwnLogin(recordingLine.defaultLine() ? (onDefault ? 'the default line does not carry this channel' : 'the default line is busy with another recording') : '');
  }

  while (true) {
    const durationSec = isCatchup
      ? archiveMinutes * 60 // cap at the window; an archive that keeps going past it is cut here
      : Math.max(1, Math.round((row.rec_end - Date.now()) / 1000));

    let streamPath;
    try {
      if (line) {
        streamPath = isCatchup
          ? lineCatchupEntryPath(line, archiveStart, archiveMinutes)
          : lineStreamEntryPath(line, liveExt);
      } else {
        streamPath = isCatchup
          ? buildCatchupEntryPath(row.user_id, row.channel_id, archiveStart, archiveMinutes)
          : buildStreamEntryPath(row.user_id, row.channel_id, liveExt); // re-resolved fresh every attempt
      }
    } catch (err) {
      lastResult = { code: -1, stderrTail: err.message };
      break;
    }
    const streamUrl = `http://127.0.0.1:${PORT}${streamPath}`;

    console.log(`[recorder] #${row.id} (attempt ${attempt + 1}) recording${isCatchup ? ' from the archive' : ''} "${row.program_title}" -> ${outputPath} (${durationSec}s, ${muxer})`);
    const startedAt = Date.now();
    // Anything already written to the file means this attempt continues it: rejoin at the live edge.
    const continuing = appendStream ? appendStream.bytesWritten > 0 : attempt > 0;
    const result = await runFfmpegSegment(row, streamUrl, outputPath, durationSec, muxer, appendStream, !isCatchup && liveExt === 'm3u8', continuing);
    lastResult = result;
    if (appendStreamErr) lastResult.stderrTail = (lastResult.stderrTail || '') + '\n' + appendStreamErr;

    const current = rowById(row.id);
    if (!current || current.status === 'cancelled') {
      // cancelRecording() already handles killing ffmpeg and cleaning up the
      // output file - just make sure our own handle on it is closed too
      if (appendStream) await closeStream(appendStream);
      return;
    }

    const fastFail = result.code !== 0 && Date.now() - startedAt < FAST_FAIL_MS;
    // The default line refused at once (its one connection taken elsewhere): the user's own login instead.
    if (line && fastFail && !(appendStream && appendStream.bytesWritten > 0)) {
      useOwnLogin(`the default line failed at once, code ${result.code}`);
      continue;
    }
    if (!isCatchup && liveExt === 'm3u8' && !tsFallbackUsed && (fastFail || result.stalled)) {
      console.warn(`[recorder] #${row.id} the HLS entry ${result.stalled ? 'stalled' : 'failed at once'} (code ${result.code}) - retrying on the channel's .ts stream`);
      liveExt = 'ts';
      tsFallbackUsed = true;
      continue;
    }

    // Catch-up is a finite download: it ends when the archive does, not at a
    // clock time, and reconnecting would append the programme a second time.
    if (isCatchup) break;

    const msRemaining = row.rec_end - Date.now();
    const exitedEarly = msRemaining > EARLY_EXIT_THRESHOLD_MS;

    if (!exitedEarly) break; // reached (or nearly reached) the scheduled end - done, one way or another
    if (!recordAsTs) break;  // live "mkv" can't be safely resumed by appending - stop here
    if (attempt >= MAX_RESUME_ATTEMPTS) {
      console.warn(`[recorder] #${row.id} gave up after ${MAX_RESUME_ATTEMPTS} resume attempts, ${Math.round(msRemaining / 60000)}m short of the scheduled end`);
      break;
    }

    console.warn(`[recorder] #${row.id} ffmpeg exited early (code ${result.code}, ${Math.round(msRemaining / 60000)}m remaining) - reconnecting (attempt ${attempt + 2}/${MAX_RESUME_ATTEMPTS + 1})`);
    attempt++;
    await new Promise((r) => setTimeout(r, RESUME_BACKOFF_MS));
  }

  if (appendStream) await closeStream(appendStream);
  finalizeRecording(row, format, outputPath, lastResult, attempt > 0);
}

function finalizeRecording(row, format, outputPath, result, resumed) {
  const { code, stderrTail } = result;
  const size = fs.existsSync(outputPath) ? fs.statSync(outputPath).size : -1;
  // ffmpeg's version banner (ffmpeg version, built with, configuration, lib* lines) is not the error; with a
  // fast failure it filled the whole tail and the notification was cut off before the actual cause.
  const banner = /^\s*(ffmpeg version|built with|configuration:|lib(avutil|avcodec|avformat|avdevice|avfilter|swscale|swresample|postproc)\b)/;
  const tail = (stderrTail || '').split('\n').filter((l) => l.trim() && !banner.test(l)).slice(-8).join(' | ').trim();
  const diskFull = /no space left on device|ENOSPC/i.test(stderrTail || '');
  const MIN_USABLE_BYTES = 200 * 1024; // ~200KB - enough to exclude an immediate-failure stub,
                                        // small enough to still catch "recorded fine, hiccuped at the end"
  const resumeNote = resumed ? ' (recovered via auto-reconnect after an earlier drop - there may be a brief gap where it reconnected)' : '';

  if (code === 0) {
    console.log(`[recorder] #${row.id} completed -> ${outputPath} (${size >= 0 ? size + ' bytes' : 'FILE NOT FOUND ON DISK'})${resumeNote}`);
    if (size <= 0) {
      console.warn(`[recorder] #${row.id} ffmpeg exited 0 but the output file is missing or empty - check that RECORDINGS_PATH ("${BASE_RECORDINGS_DIR}") is actually writable and correctly volume-mounted.`);
    }
    db.prepare(`UPDATE recordings SET status='completed', error=? WHERE id=?`).run(resumed ? `Completed${resumeNote}.` : null, row.id);
    notifier.notifyRecordingCompleted(row.user_id, row.program_title);
    if (format === 'mkv_post' && size > 0) remuxToMkv(row, outputPath);
  } else if (!diskFull && size >= MIN_USABLE_BYTES) {
    // ffmpeg reported an error - often at finalization (writing the
    // trailer/seek index) - but a substantial amount of real video was
    // already written to disk. Treat this as completed-with-a-warning
    // rather than losing the recording outright; it's very likely still
    // playable, just possibly missing a proper seek index.
    const warnMsg = `Finished with a warning (ffmpeg exit code ${code}) after writing ${(size / 1024 / 1024).toFixed(1)}MB${resumeNote} - the file is likely still playable, possibly with degraded seeking. ${tail}`;
    console.warn(`[recorder] #${row.id} finished with warnings (code ${code}) but kept a ${size}-byte file -> ${outputPath}${resumeNote}`);
    db.prepare(`UPDATE recordings SET status='completed', error=? WHERE id=?`).run(warnMsg, row.id);
    notifier.notifyRecordingCompleted(row.user_id, row.program_title);
    if (format === 'mkv_post') remuxToMkv(row, outputPath);
  } else {
    const errMsg = diskFull
      ? `Recording failed: the recordings disk is full (no space left on device). Free up space on the RECORDINGS_PATH volume and try again.`
      : `ffmpeg exited with code ${code}${resumeNote}: ${tail}`;
    console.error(`[recorder] #${row.id} failed (code ${code}, ${size} bytes written)${resumeNote}`);
    db.prepare(`UPDATE recordings SET status='failed', error=? WHERE id=?`).run(errMsg, row.id);
    notifier.notifyRecordingFailed(row.user_id, row.program_title, errMsg);
  }
}

function cancelRecording(userId, id) {
  const row = ownedRowById(userId, id);
  if (!row) throw new Error('Recording not found');

  const active = activeProcs.get(id);
  if (active) {
    active.proc.kill('SIGTERM');
    activeProcs.delete(id);
  }

  db.prepare(`UPDATE recordings SET status='cancelled' WHERE id=?`).run(id);

  // best-effort cleanup of a partial/complete local file
  if (row.filename) {
    const p = path.join(userRecordingsDir(userId), row.filename);
    fs.unlink(p, () => {});
  }
}

// Absolute path of a recording's file, for playback. Null if it has none yet
// or it's gone from disk.
function recordingFilePath(userId, id) {
  const row = ownedRowById(userId, id);
  if (!row || !row.filename) return null;
  const p = path.join(userRecordingsDir(userId), row.filename);
  return fs.existsSync(p) ? { path: p, row } : null;
}

function deleteRecording(userId, id) {
  const row = ownedRowById(userId, id);
  if (!row) throw new Error('Recording not found');
  if (activeProcs.has(id)) throw new Error('Recording is in progress - cancel it first.');
  if (row.filename) {
    const p = path.join(userRecordingsDir(userId), row.filename);
    fs.unlink(p, () => {});
  }
  db.prepare('DELETE FROM recordings WHERE id = ?').run(id);
}

// ---------------- ticker ----------------
function tick() {
  const now = Date.now();
  // Oldest first: when several start together the one scheduled first gets the default recording line.
  const due = db.prepare(`SELECT * FROM recordings WHERE status='scheduled' AND rec_start <= ? ORDER BY created_at ASC, id ASC`).all(now);
  due.forEach(startRecording);

  // safety net: if something is still marked "recording" well past its end time
  // (e.g. ffmpeg hung), stop it rather than let it run forever.
  const overdue = db.prepare(`SELECT * FROM recordings WHERE status='recording' AND rec_end <= ?`).all(now - 30000);
  overdue.forEach((row) => {
    const active = activeProcs.get(row.id);
    if (active) active.proc.kill('SIGTERM');
  });
}

function init() {
  // any row still "recording" from before a restart couldn't have kept its ffmpeg process alive
  db.prepare(`UPDATE recordings SET status='failed', error='Interrupted by a server restart' WHERE status='recording'`).run();
  tickTimer = setInterval(tick, TICK_MS);
  tick();
  repairUnfinishedMkvs().catch((err) => console.warn(`[recorder] mkv repair stopped: ${err.message}`));
}

// ---------------- repairing live .mkv recordings (2.10.4) ----------------
// A recording made in the old live-.mkv format is only well-formed if ffmpeg exited cleanly; a stall
// stop or a restart left it without its seek index (and still claiming the full length ffmpeg wrote
// into its header at the start, so its duration gives nothing away). DPTV-Player then shows a black
// screen. Once per recording, every finished .mkv is remuxed in place (stream copy, no quality loss,
// harmless for a file that was already fine).

function remuxInPlace(file) {
  return new Promise((resolve) => {
    const tmp = file.replace(/\.mkv$/, '.repair.mkv');
    const proc = spawn('ffmpeg', ['-y', '-v', 'error', '-fflags', '+genpts', '-i', file, '-map', '0', '-c', 'copy', '-f', 'matroska', tmp], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    proc.stderr.on('data', (c) => { err = (err + c.toString()).slice(-500); });
    proc.on('close', (code) => {
      if (code === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 0) {
        fs.renameSync(tmp, file);
        resolve(true);
      } else {
        fs.unlink(tmp, () => {});
        console.warn(`[recorder] repair of ${path.basename(file)} failed (code ${code}): ${err.split('\n').filter(Boolean).slice(-2).join(' | ')}`);
        resolve(false);
      }
    });
    proc.on('error', () => resolve(false));
  });
}

async function repairUnfinishedMkvs() {
  const rows = db.prepare(`SELECT id, user_id, filename FROM recordings WHERE status='completed' AND filename LIKE '%.mkv'`).all();
  for (const row of rows) {
    const key = `mkv_checked_${row.id}`;
    if (getSetting(row.user_id, key, '') === '1') continue;
    if (activeProcs.has(row.id)) continue;
    const file = path.join(userRecordingsDir(row.user_id), row.filename);
    if (!fs.existsSync(file)) continue;
    console.log(`[recorder] #${row.id} remuxing ${row.filename} once so it has a proper index`);
    const ok = await remuxInPlace(file);
    console.log(`[recorder] #${row.id} repair ${ok ? 'done' : 'failed - the original is kept'}`);
    setSetting(row.user_id, key, '1');
  }
}

function getRecordingSettings(userId) {
  const { before, after } = padMinutes(userId);
  return {
    padBeforeMin: before,
    padAfterMin: after,
    recordingsPath: path.join(BASE_RECORDINGS_DIR, String(userId)),
    recordFormat: recordFormat(userId),
  };
}

function setRecordingSettings(userId, { padBeforeMin, padAfterMin, recordFormat: fmt }) {
  if (padBeforeMin !== undefined) setSetting(userId, 'record_pad_before_min', Math.max(0, Number(padBeforeMin) || 0));
  if (padAfterMin !== undefined) setSetting(userId, 'record_pad_after_min', Math.max(0, Number(padAfterMin) || 0));
  if (fmt !== undefined) setSetting(userId, 'record_format', fmt === 'mkv' ? 'mkv_post' : ['ts', 'mkv_post'].includes(fmt) ? fmt : 'ts');
}

module.exports = {
  init,
  scheduleRecording,
  cancelRecording,
  deleteRecording,
  recordingFilePath,
  listRecordings,
  findForProgram,
  getRecordingSettings,
  setRecordingSettings,
  repairUnfinishedMkvs,
  defaultRecordFormat,
  setDefaultRecordFormat,
  BASE_RECORDINGS_DIR,
};
