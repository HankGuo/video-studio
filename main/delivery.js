'use strict';

// Finishing is separate from generation: no model calls, URLs, credentials,
// shell command strings, or client-supplied paths in this module.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { pipeline } = require('node:stream/promises');

const SIZES = { portrait: [720,1280], landscape: [1280,720], square: [900,900] };
const FPS = 24, MB = 1024 * 1024, MAX_BODY = 512 * MB;
function check(ok, why) {
  if (!ok) throw new Error(why);
}
function bounded(v, min, max) {
  check(Number.isSafeInteger(v) && v >= min && v <= max, '请输入有效的帧数、音量、构图位置或文件大小');
  return v;
}
function specFor(input) {
  check(input && typeof input.format === 'string' && Object.hasOwn(SIZES,input.format), '画幅无效');
  check(Array.isArray(input.shots) && input.shots.length > 0 && input.shots.length <= 16, '一次可交付 1–16 镜');
  let frames = 0, total = 0;
  const shots = input.shots.map((s) => {
    check(s && ['fit','crop'].includes(s.fit), '画面模式无效');
    const first = bounded(s.first,0,600*FPS);
    const count = bounded(s.frames,1,300*FPS);
    const png = bounded(s.png,0,MB);
    let size = 0, pick;
    if (s.pick !== undefined) {
      check(typeof s.pick === 'string' && /^[a-f\d-]{36}$/i.test(s.pick) && !s.size, '选片无效');
      pick = s.pick;
    } else size = bounded(s.size,1,128*MB);
    total += png + size;
    frames += count;
    return { pick, size, png, first, frames:count, fit:s.fit,
      x:bounded(s.x,0,100), y:bounded(s.y,0,100), volume:bounded(s.volume,0,100) };
  });
  const music = input.music ? {size:bounded(input.music.size,1,64*MB),volume:bounded(input.music.volume,0,100)} : null;
  total += music?.size || 0;
  check(frames <= FPS * 300 && total <= MAX_BODY, '交付上限为 5 分钟、512 MiB');
  return { shots, format:input.format, revision:input.revision, projectId:input.projectId,
    size:SIZES[input.format], music, frames, total };
}

// Strict framed body: length-prefixed JSON, then binary parts in shot order.
// Read only one chunk at a time. A failed upload never touches project media.
async function receive(req, dir) {
  const length = bounded(Number(req.headers['x-studio-plan']),2,65536);
  const reader = req[Symbol.asyncIterator]();
  let rest = Buffer.alloc(0);
  async function consume(n, write) {
    while (n > 0) {
      if (!rest.length) {
        const next = await reader.next();
        check(!next.done, '素材未传完');
        rest = next.value;
      }
      const part = rest.subarray(0,n);
      await write(part);
      rest = rest.subarray(part.length);
      n -= part.length;
    }
  }
  async function file(name, n) {
    const file = path.join(dir,name);
    const out = await fsp.open(file,'wx',0o600);
    try { await consume(n,(part) => out.writeFile(part)); } finally { await out.close(); }
    return file;
  }
  const header = [];
  await consume(length,(chunk) => header.push(chunk));
  const spec = specFor(JSON.parse(Buffer.concat(header).toString('utf8')));
  check(Number(req.headers['content-length']) === length + spec.total, '素材长度不符，请重新选择');
  for (const [i,s] of spec.shots.entries()) {
    if (s.size) s.file = await file('source-' + i,s.size);
    if (s.png) s.layer = await file('caption-' + i,s.png);
  }
  if (spec.music) spec.music.file = await file('soundtrack',spec.music.size);
  return spec;
}

async function headerOf(file) {
  const handle = await fsp.open(file,'r');
  try {
    const buf = Buffer.alloc(32);
    await handle.read(buf);
    return buf;
  } finally { await handle.close(); }
}
async function demux(file, audio) {
  const h = await headerOf(file);
  if (h.toString('ascii',4,8) === 'ftyp') return 'mov';
  if (h.readUInt32BE(0) === 0x1a45dfa3) return 'matroska';
  if (audio && h.toString('ascii',0,4) === 'RIFF' && h.toString('ascii',8,12) === 'WAVE') return 'wav';
  if (audio && (h.toString('ascii',0,3) === 'ID3' || (h.readUInt16BE(0) & 0xffe0) === 0xffe0)) return 'mp3';
  throw new Error(audio ? '请提供 WAV、MP3 或 M4A 配乐' : '只支持 MP4、MOV (ftyp) 或 WebM');
}

async function run(bin,args,signal) {
  try {
    return (await execFile(bin,args,{ signal, windowsHide:true, timeout:bin === 'ffmpeg' ? 600000 : 15000,
      killSignal:'SIGKILL', maxBuffer:1024*1024 })).stdout;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('已取消交付');
    if (err.code === 'ENOENT') throw new Error('未找到 ' + bin + '，请安装含 libx264、AAC 的 FFmpeg 并重启服务');
    if (err.killed) throw new Error('本机处理超时，请缩短素材');
    throw new Error(bin === 'ffprobe' ? '无法解析文件，请换用可播放的素材' :
      '本机编码失败，请检查媒体、磁盘空间和 FFmpeg 的 libx264、AAC 支持');
  }
}

const input = (fmt,file) => ['-protocol_whitelist','file','-f',fmt,'-i',file];
async function probe(file,fmt,signal) {
  const json = await run('ffprobe',['-v','error','-show_entries',
    'stream=codec_type,codec_name,width,height,sample_aspect_ratio,nb_frames,duration:format=duration',
    '-of','json',...input(fmt,file)],signal);
  const {streams,format} = JSON.parse(json);
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  return { video, audio, duration:Number(video?.duration || format?.duration) };
}

async function resolveBoard(spec, boards, tasks, dir) {
  if (!spec.shots.some((s) => s.pick)) return;
  boards.check(spec.revision);
  const project = boards.get().projects.find((p) => p.id === spec.projectId);
  const known = new Map(tasks.list().map((t) => [t.id,t]));
  let bytes = spec.total;
  for (const [i,s] of spec.shots.entries()) {
    if (!s.pick) continue;
    const task = known.get(s.pick);
    check(project?.shots.some((shot) => shot.pick === s.pick) && task?.status === 'succeeded' && task.videoPath,
      '镜头版本已变更或还未锁定，请重新打开交付台');
    const file = path.resolve(task.videoPath);
    check(path.dirname(file) === path.resolve(tasks.videoDir) && ['.webm','.mp4','.mov'].some((ext) =>
      path.basename(file) === s.pick + ext), '不是可交付的本机选片');
    const stat = await fsp.lstat(file);
    bytes += stat.size;
    check(stat.isFile() && stat.size <= 128*MB && bytes <= MAX_BODY,'选片不是普通文件、单镜超过 128 MiB 或总量超过 512 MiB');
    s.file = path.join(dir,'pick-'+i);
    await fsp.copyFile(file,s.file,fs.constants.COPYFILE_EXCL);
  }
  boards.check(spec.revision);
}

async function prepare(spec,signal) {
  for (const [i,s] of spec.shots.entries()) {
    try {
      s.fmt = await demux(s.file,false);
      const {video:v,audio,duration} = await probe(s.file,s.fmt,signal);
      check(v && v.width && v.height && v.width*v.height <= 4096*2304 &&
        v.width/v.height <= 4 && v.height/v.width <= 4 && [undefined,'N/A','1:1','0:1'].includes(v.sample_aspect_ratio),
      '请提供正方形像素、画幅不超过 4:1 的 4K 以内视频');
      check(Number.isFinite(duration) && duration <= 600 && s.first + s.frames <= Math.round(duration*FPS)+1,
        '入出点超出可读时长，单条原片最长 10 分钟');
      s.hasAudio = !!audio;
      if (s.layer) {
        const h = await headerOf(s.layer);
        check(h.toString('hex',0,8) === '89504e470d0a1a0a' &&
          h.readUInt32BE(16) === spec.size[0] && h.readUInt32BE(20) === spec.size[1], '字幕图层尺寸不符');
      }
    } catch (err) { throw new Error('镜头 ' + (i+1) + '：' + err.message); }
  }
  if (spec.music) {
    const m = spec.music;
    m.fmt = await demux(m.file,true);
    check((await probe(m.file,m.fmt,signal)).audio, '配乐缺少音轨');
  }
}

// Cut on the 24 fps delivery timebase. One frame is exactly 2,000 stereo
// samples per channel at 48 kHz. Explicit silence prevents offset after a mute.
function command(spec, output) {
  const [w,h] = spec.size;
  const args = ['-nostdin','-v','error','-xerror','-filter_complex_threads','1'];
  const graph = [], tails = [];
  let index = 0;
  const audio = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo';
  for (const [i,s] of spec.shots.entries()) {
    const src = index++;
    args.push('-threads','1', '-ss',String(s.first / FPS),'-t',String(s.frames / FPS + 0.125),...input(s.fmt,s.file));
    const layout = s.fit === 'crop' ?
      'scale='+w+':'+h+':force_original_aspect_ratio=increase:force_divisible_by=2,crop='+w+':'+h+':(iw-ow)*'+(s.x/100)+':(ih-oh)*'+(s.y/100) :
      'scale='+w+':'+h+':force_original_aspect_ratio=decrease:force_divisible_by=2,pad='+w+':'+h+':(ow-iw)/2:(oh-ih)/2:color=0x111418';
    const base = '['+src+':v:0]setpts=PTS-STARTPTS,fps=24,'+layout+',setsar=1,format=yuv420p,'+
      'tpad=stop_mode=clone:stop=1,trim=end_frame='+s.frames+',setpts=N/(24*TB)';
    if (s.layer) {
      args.push('-threads','1',...input('png_pipe',s.layer));
      graph.push(base+'[base'+i+']','[base'+i+']['+(index++)+':v]overlay=0:0:repeatlast=1[v'+i+']');
    } else graph.push(base+'[v'+i+']');
    const source = s.hasAudio && s.volume ?
      '['+src+':a:0]'+audio+',asetpts=PTS-STARTPTS,volume='+(s.volume/100)+',apad' :
      'anullsrc=r=48000:cl=stereo';
    graph.push(source+',atrim=end_sample='+(s.frames*2000)+',asetpts=N/SR/TB[a'+i+']');
    tails.push('[v'+i+'][a'+i+']');
  }
  graph.push(tails.join('')+'concat=n='+spec.shots.length+':v=1:a=1[video][audio]');
  let out = '[audio]';
  if (spec.music) {
    const m = spec.music;
    args.push('-threads','1','-t',String(spec.frames/FPS),...input(m.fmt,m.file));
    graph.push('['+index+':a:0]'+audio+',asetpts=PTS-STARTPTS,volume='+(m.volume/100)+'[bed]',
      '[audio][bed]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95:level=0:latency=1[mix]');
    out = '[mix]';
  }
  return [...args,'-filter_complex',graph.join(';'),'-map','[video]','-map',out,'-map_metadata','-1','-map_chapters','-1',
    '-c:v','libx264','-threads','2','-preset','veryfast','-crf','19','-r','24','-pix_fmt','yuv420p',
    '-c:a','aac','-b:a','160k','-ar','48000','-ac','2','-movflags','+faststart','-n',output];
}

function deliveryHandler(boards,tasks) {
  let busy = false;
  return async (req,res) => {
    if (req.method !== 'POST' || req.headers['content-type'] !== 'application/octet-stream' ||
        (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)) {
      return res.writeHead(403).end();
    }
    const error = (status,message) => res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify({error:message}));
    if (busy) return error(409,'另一个成片正在导出，请稍后再试');
    busy = true;
    const controller = new AbortController();
    const abort = () => { if (!res.writableFinished) controller.abort(); };
    res.on('close',abort);
    let dir;
    try {
      dir = await fsp.mkdtemp(path.join(os.tmpdir(),'studio-finish-'));
      const spec = await receive(req,dir);
      await resolveBoard(spec,boards,tasks,dir);
      await prepare(spec,controller.signal);
      const file = path.join(dir,'delivery.mp4');
      await run('ffmpeg',command(spec,file),controller.signal);
      const { video:v,audio:a } = await probe(file,'mov',controller.signal);
      check(v?.codec_name === 'h264' && a?.codec_name === 'aac' && v.width === spec.size[0] && v.height === spec.size[1] &&
          Number(v.nb_frames) === spec.frames && Math.abs(Number(a.duration)-spec.frames/FPS) < 0.05,
        '成片帧数或音轨与剪辑单不符，请检查原片或收短出点');
      const {size} = await fsp.stat(file);
      res.writeHead(200,{'Content-Type':'video/mp4','Content-Length':size,'Cache-Control':'no-store',
        'Content-Disposition':'attachment; filename="cut-'+spec.format+'.mp4"'});
      await pipeline(fs.createReadStream(file),res);
    } catch (err) {
      if (!res.headersSent && !res.destroyed) error(400, err.code || err instanceof SyntaxError ?
        '素材、分镜或本机临时目录不可用，检查文件后再试' : err.message);
    } finally {
      res.off('close',abort);
      busy = false;
      if (dir) await fsp.rm(dir,{recursive:true,force:true,maxRetries:2}).catch(() => {});
    }
  };
}

module.exports = { specFor, command, deliveryHandler };
