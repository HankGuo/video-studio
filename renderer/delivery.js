'use strict';

// One local edit session. Browser blobs are released on close; never attach
// imports to a generation task. Render captions as pixels, not ffmpeg syntax.
function openDelivery({project,revision,taskMap,mediaUrl}) {
  const dialog = document.createElement('dialog');
  dialog.id = 'delivery';
  dialog.className = 'cut-wrap';
  dialog.setAttribute('aria-label','成片交付');
  dialog.innerHTML = `
    <div class="cut-top">
      <div><div class="cut-kicker">FINISH / 24 FPS</div><h2>成片交付</h2></div>
      <div class="cut-group"><button class="cut-btn" id="deliver-close">关闭</button></div>
    </div>
    <p id="deliver-state" role="status" aria-live="polite"></p>
    <fieldset id="deliver-editor">
      <div class="cut-top">
        <div class="cut-group">
          <button class="cut-btn" id="deliver-add">＋ 导入本机视频</button>
          <input id="deliver-files" type="file" hidden accept=".mp4,.webm,.mov" multiple>
          <button class="cut-btn" id="deliver-save">保存剪辑单</button>
          <button class="cut-btn" id="deliver-restore">套用剪辑单</button>
          <input id="deliver-plan" type="file" hidden accept=".json">
          <button class="cut-btn" id="deliver-pack">打包交接（含原片）</button>
          <button class="cut-btn" id="deliver-unpack">打开交接包</button>
          <input id="deliver-bundle" type="file" hidden accept=".vsfinish">
          <strong id="deliver-total"></strong>
        </div>
        <select aria-label="交付画幅" id="deliver-format">
          <option value="portrait">竖屏 · 720 × 1280</option>
          <option value="landscape">横屏 · 1280 × 720</option>
          <option value="square">方形 · 900 × 900</option>
        </select>
      </div>
      <nav id="deliver-strip" aria-label="成片顺序"></nav>
      <div id="deliver-grid" hidden>
        <section class="deliver-scope">
          <canvas id="deliver-frame" aria-label="当前镜头画面预览"></canvas>
          <video hidden playsinline preload="auto"></video>
          <div class="cut-group">
            <button id="deliver-preview" class="cut-btn">预览</button>
            <input id="deliver-seek" aria-label="定位原片" type="range" min="0" step="1" value="0">
            <output id="deliver-time"></output>
          </div>
        </section>
        <div class="deliver-options">
          <div class="cut-top"><strong id="deliver-name"></strong>
            <div class="cut-group">
              <button class="cut-btn" id="deliver-prev">前移</button>
              <button class="cut-btn" id="deliver-next">后移</button>
              <button class="cut-btn quiet" id="deliver-drop">移除</button>
            </div>
          </div>
          <div class="cut-fields">
            <label>入点（秒）<input id="deliver-start" type="number" min="0" step="any"></label>
            <label>出点（秒）<input id="deliver-end" type="number" min="0" step="any"></label>
          </div>
          <div class="cut-group">
            <button class="cut-btn" id="deliver-in">在此开始</button>
            <button class="cut-btn" id="deliver-out">在此结束</button>
            <button class="cut-btn quiet" id="deliver-full">恢复整镜</button>
          </div>
          <label>构图<select id="deliver-fit"><option value="fit">保留全画面 · 补边</option>
            <option value="crop">铺满 · 手动调整取景</option></select></label>
          <div class="cut-fields" id="deliver-pan" hidden>
            <label>左右<input id="deliver-x" type="range" min="0" max="100"></label>
            <label>上下<input id="deliver-y" type="range" min="0" max="100"></label>
          </div>
          <label>本镜原声<input id="deliver-volume" type="range" min="0" max="100"></label>
          <label>本镜字幕 · 直接烧入画面<input id="deliver-caption" maxlength="56" placeholder="留空则不显示 · 不会自动使用提示词"></label>
          <small>逐镜预览仅播放原声。配乐混合、准确切点请在导出后核对。</small>
        </div>
      </div>
      <div class="deliver-mix">
        <label>全片配乐 / 旁白 · 从头播放一次，短则留空
          <input id="deliver-music" type="file" accept=".wav,.mp3,.m4a">
        </label>
        <label>音量<input type="range" min="0" max="100" id="deliver-gain" value="20"></label>
        <button class="cut-btn quiet" id="deliver-reset">清除配乐</button>
        <button class="cut-btn primary" id="deliver-render">在本机合成 MP4 →</button>
      </div>
    </fieldset>
    <button class="cut-btn" id="deliver-cancel" hidden>取消合成</button>
    <section id="deliver-result" hidden>
      <video controls playsinline></video>
      <div class="cut-group">
        <a class="cut-btn primary" id="deliver-download">下载 MP4</a>
        <a class="cut-btn" id="deliver-srt">下载 SRT</a>
      </div>
    </section>
    <small>使用有权使用的素材。需要本机 FFmpeg 和 ffprobe；素材仅送到本机服务。最多 16 镜、5 分钟，单镜 128 MiB，总计 512 MiB。关闭或刷新会清空这次剪辑，先下载成片、保存剪辑单。不会改写分镜、生成工单或原片。</small>`;
  document.body.append(dialog);
  dialog.showModal();
  const el = (id) => dialog.querySelector('#deliver-'+id);
  const video = dialog.querySelector('.deliver-scope video');
  const frame = el('frame');
  const shots = [], urls = new Set();
  let selected, rendering, movie, subtitles, importedMusic;
  const musicFile = () => importedMusic || el('music').files[0];
  const locked = project.shots.filter((s) => s.pick);
  const seconds = (v) => Number((v/24).toFixed(3));
  const msg = (s,bad=false) => {
    el('state').textContent = s;
    el('state').classList.toggle('bad',bad);
  };
  const dimension = () => ({portrait:[720,1280],landscape:[1280,720],square:[900,900]})[el('format').value];
  function clearMovie() {
    if (movie) {
      const player = el('result').querySelector('video');
      player.pause();
      player.removeAttribute('src');
      player.load();
      URL.revokeObjectURL(movie);
      URL.revokeObjectURL(subtitles);
      movie = subtitles = null;
      el('result').hidden = true;
      msg('剪辑已变更，需重新合成。');
    }
  }
  function layer(s) {
    const caption = s.caption.trim();
    if (!caption) return null;
    const canvas = document.createElement('canvas');
    const [w,h] = dimension();
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    // Never inject subtitle text into the page, a shell or a filter graph.
    const font = Math.floor(Math.min(w,h)*0.054);
    ctx.font = 'bold '+font+'px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const lines = [];
    let line = '';
    for (const ch of caption) {
      if (ctx.measureText(line+ch).width > w*0.82) { lines.push(line); line = ''; }
      line += ch;
    }
    lines.push(line);
    const step = font*1.4;
    const y = h*0.86 - lines.length*step;
    ctx.fillStyle = 'rgba(10,15,24,0.83)';
    const width = Math.max(...lines.map((l) => ctx.measureText(l).width)) + font;
    ctx.fillRect((w-width)/2,y,width,lines.length*step+font*0.25);
    ctx.fillStyle = '#fff';
    lines.forEach((l,i) => ctx.fillText(l,w/2,y+step*(i+0.6)));
    return canvas;
  }
  function paint() {
    if (!dialog.open || !selected || !video.videoWidth) return;
    const [w,h] = dimension();
    if (frame.width !== w || frame.height !== h) { frame.width=w; frame.height=h; }
    const ctx = frame.getContext('2d');
    ctx.fillStyle = '#111418';
    ctx.fillRect(0,0,w,h);
    const cover = selected.fit === 'crop';
    const ratio = (cover ? Math.max : Math.min)(w/video.videoWidth,h/video.videoHeight);
    const sw = video.videoWidth * ratio, sh = video.videoHeight * ratio;
    ctx.drawImage(video, (w-sw)*(cover?selected.x/100:0.5),(h-sh)*(cover?selected.y/100:0.5),sw,sh);
    if (selected.raster) ctx.drawImage(selected.raster,0,0);
    el('seek').value = Math.round(video.currentTime * 24);
    el('time').textContent = video.currentTime.toFixed(2) + 's';
  }
  function playback() {
    if (video.paused || !dialog.open) return;
    paint();
    if (video.currentTime >= selected.last/24) video.pause();
    else requestAnimationFrame(playback);
  }
  video.onplay = () => { el('preview').textContent = '暂停'; playback(); };
  video.onpause = () => { el('preview').textContent = '预览'; };
  video.onloadeddata = video.onseeked = paint;
  video.onerror = () => msg('浏览器不能预览该格式，请换用兼容浏览器或转为 WebM / H.264。',true);
  el('preview').onclick = () => {
    if (!video.paused) return video.pause();
    if (video.currentTime*24 < selected.first || video.currentTime*24 >= selected.last) video.currentTime = selected.first/24;
    video.play().catch(() => msg('无法预览这段原片',true));
  };
  el('seek').oninput = () => { video.pause(); video.currentTime = Number(el('seek').value)/24; };
  function rail() {
    const total = shots.reduce((v,s) => v + (s.last-s.first),0);
    el('total').textContent = shots.length+' 镜 · '+seconds(total)+' 秒';
    el('save').disabled = !shots.length;
    el('pack').disabled = !shots.length;
    el('restore').disabled = !shots.length;
    el('render').disabled = !shots.length || total > 7200;
    el('strip').replaceChildren(...shots.map((s,i) => {
      const b = document.createElement('button');
      b.className = 'cut-btn';
      b.textContent = String(i+1).padStart(2,'0') + '  /  ' + seconds(s.last-s.first) + 's';
      b.setAttribute('aria-pressed',String(s===selected));
      b.onclick = () => select(s);
      return b;
    }));
    el('strip').querySelector('[aria-pressed=true]')?.scrollIntoView({block:'nearest',inline:'nearest'});
  }
  function timeFields() {
    el('start').value = seconds(selected.first);
    el('end').value = seconds(selected.last);
    el('start').max = seconds(selected.length-1);
    el('end').max = seconds(selected.length);
    el('seek').max = selected.length-1;
  }
  function select(s) {
    video.pause();
    selected = s;
    rail();
    el('grid').hidden = !s;
    if (!s) { video.removeAttribute('src'); video.load(); return; }
    el('prev').disabled = s === shots[0];
    el('next').disabled = s === shots.at(-1);
    el('name').textContent = s.name + ' · ' + seconds(s.length) + 's';
    el('pan').hidden = s.fit !== 'crop';
    for (const field of ['fit','volume','caption','x','y']) el(field).value = s[field];
    timeFields();
    frame.width = frame.width;
    s.raster = layer(s);
    video.src = s.url;
    video.volume = s.volume/100;
    video.onloadedmetadata = () => { video.currentTime=s.first/24; };
  }
  for (const [key,amount] of [['prev',-1],['next',1],['drop',0]]) el(key).onclick = () => {
    clearMovie();
    const i = shots.indexOf(selected);
    shots.splice(i,1);
    if (amount) shots.splice(i+amount,0,selected);
    else if (selected.file) { urls.delete(selected.url); URL.revokeObjectURL(selected.url); }
    select(amount ? selected : shots[Math.min(i,shots.length-1)]);
  };
  function trim(first,last) {
    const s = selected;
    if (!(first>=0 && last<=s.length && last>first)) {
      msg('出点须在入点之后且不超过原片（最少一帧）。',true);
      timeFields();
      return;
    }
    clearMovie();
    video.pause();
    Object.assign(s,{first,last});
    video.currentTime = first/24;
    timeFields();
    rail();
    msg('已按 24 fps 对齐剪辑点。');
  }
  el('start').onchange = () => trim(Math.round(el('start').valueAsNumber*24),selected.last);
  el('end').onchange = () => trim(selected.first,Math.round(el('end').valueAsNumber*24));
  el('in').onclick = () => trim(Number(el('seek').value),selected.last);
  el('out').onclick = () => trim(selected.first,Number(el('seek').value)+1);
  el('full').onclick = () => trim(0,selected.length);
  for (const key of ['fit','volume','x','y','caption','format','music','gain']) el(key).oninput = () => {
    clearMovie();
    if (key === 'music') importedMusic = null;
    if (!selected || key === 'music' || key === 'gain') return;
    if (key !== 'format') selected[key] = ['fit','caption'].includes(key) ? el(key).value : Number(el(key).value);
    if (key === 'caption' || key === 'format') selected.raster = layer(selected);
    el('pan').hidden = selected.fit !== 'crop';
    video.volume = selected.volume/100;
    paint();
  };
  el('reset').onclick = () => { clearMovie(); importedMusic = null; el('music').value = ''; };
  function metadata(src) {
    return new Promise((resolve,reject) => {
      const test = document.createElement('video');
      const timer = setTimeout(() => finish(false),12000);
      function finish(ok) {
        clearTimeout(timer);
        const frames = Math.round(test.duration*24);
        test.onloadedmetadata = test.onerror = null;
        test.removeAttribute('src');
        test.load();
        if (ok && frames>0 && frames<=14400) resolve(frames);
        else reject(new Error('无法读取时长或原片超过 10 分钟。请检查格式。'));
      }
      test.onloadedmetadata = () => finish(true);
      test.onerror = () => finish(false);
      test.preload = 'metadata';
      test.src = src;
    });
  }
  async function add(list) {
    el('editor').disabled = true;
    video.pause();
    clearMovie();
    msg('正在检查原片…');
    const incoming = [];
    try {
      if (shots.length+list.length > 16) throw new Error('最多 16 镜，未加入本次所选素材。');
      for (const item of list) {
        if (item.file && item.file.size>128*1024*1024) throw new Error('单镜上限 128 MiB。');
        if (!dialog.open) return;
        if (item.file) { item.url = URL.createObjectURL(item.file); urls.add(item.url); }
        const length = await metadata(item.url);
        incoming.push({...item,length,first:0,last:length,fit:'fit',x:50,y:50,volume:100,caption:''});
      }
      if (!dialog.open) return;
      shots.push(...incoming);
      select(incoming[0]);
      msg('已加入 '+incoming.length+' 镜。按原片或重新取景，调整入出点与字幕。');
    } catch (err) {
      for (const s of list) if (s.file && s.url) { urls.delete(s.url); URL.revokeObjectURL(s.url); }
      msg(err.message+' 本次素材未加入。',true);
    } finally { el('editor').disabled = false; }
  }
  el('add').onclick = () => el('files').click();
  el('files').onchange = () => {
    const files = Array.from(el('files').files);
    el('files').value = '';
    if (files.length) add(files.map((f) => ({file:f,name:f.name})));
  };
  async function digest(blob) {
    if (!blob.size || blob.size>128*1024*1024) throw new Error('每个素材须在 128 MiB 以内');
    const hash = await crypto.subtle.digest('SHA-256',await blob.arrayBuffer());
    return Array.from(new Uint8Array(hash),(b) => b.toString(16).padStart(2,'0')).join('');
  }
  async function originals() {
    const parts = [];
    let bytes = 0;
    for (const s of shots) {
      if (!dialog.open) throw new Error('交付台已关闭');
      let original = s.file;
      if (!original) {
        // s.url is generated by the Studio for a locked local task, never a pack-provided URL.
        const url = new URL(s.url,location.href);
        if (url.origin !== location.origin) throw new Error('交接包仅能读取本机素材');
        const res = await fetch(url);
        if (!res.ok || Number(res.headers.get('Content-Length'))>128*1024*1024) throw new Error('原片缺失或过大');
        original = await res.blob();
      }
      bytes += original.size;
      if (bytes>512*1024*1024) throw new Error('素材总量超过 512 MiB');
      parts.push(original);
    }
    return parts;
  }
  function makeCut(sources,music) {
    return {schema:DeliveryRecipe.schema,format:el('format').value,
      shots:sources.map((s)=>({asset:s.asset,first:s.first,frames:s.last-s.first,
        fit:s.fit,x:s.x,y:s.y,volume:s.volume,caption:s.caption})),
      music:music ? {asset:music,volume:Number(el('gain').value)} : null};
  }
  function downloadBlob(blob,name) {
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = name;
    a.click();
    setTimeout(()=>URL.revokeObjectURL(href),10000);
  }
  async function recipe(file,pack=false) {
    el('editor').disabled = true;
    video.pause();
    msg('仅在本机核对原片指纹…');
    try {
      if (file && file.size>128*1024) throw new Error('剪辑单过大');
      const parts = await originals();
      const sources = [];
      for (const [i,s] of shots.entries()) sources.push({...s,asset:await digest(parts[i])});
      const song = musicFile();
      if (song && song.size>64*1024*1024) throw new Error('配乐须小于 64 MiB');
      const music = song ? await digest(song) : null;
      if (!dialog.open) return;
      if (file) {
        const restored = DeliveryRecipe.restore(JSON.parse(await file.text()),sources,music);
        clearMovie();
        el('format').value = restored.format;
        el('gain').value = restored.gain;
        shots.splice(0,shots.length,...restored.shots);
        select(shots[0]);
        msg('原片指纹一致，已恢复顺序、构图、音量、切点与字幕。');
      } else if (pack) {
        const bundle = await FinishPackage.create(makeCut(sources,music),song ? [...parts,song] : parts,digest);
        if (!dialog.open) return;
        downloadBlob(bundle,'studio-cut.vsfinish');
        msg('交接包已下载。包含原片、配乐及字幕；只应交给有权接收的人。');
      } else {
        downloadBlob(new Blob([JSON.stringify(makeCut(sources,music),null,2)],{type:'application/json'}),'finish.json');
        msg('剪辑单包含字幕和原片指纹，不含视频。恢复时先加入原片和配乐，再套用剪辑单。');
      }
    } catch (err) { msg(err.message,true); }
    finally { el('editor').disabled = false; }
  }
  async function restoreBundle(file) {
    if (shots.length && !window.confirm('验证成功后将替换当前剪辑。失败不会改动。继续？')) return;
    el('editor').disabled = true;
    video.pause();
    msg('正在核对交接包中的所有素材…');
    const incoming = [];
    let applied = false;
    try {
      const pack = await FinishPackage.read(file,digest);
      for (const [i,clip] of pack.clips.entries()) {
        if (!dialog.open) return;
        const item = {file:clip,url:URL.createObjectURL(clip),asset:pack.cut.shots[i].asset,
          name:'交接原片 '+String(i+1).padStart(2,'0')};
        incoming.push(item);
        item.length = await metadata(item.url);
      }
      const next = DeliveryRecipe.restore(pack.cut,incoming,pack.cut.music?.asset || null);
      if (!dialog.open) return;
      clearMovie();
      video.removeAttribute('src');
      for (const u of urls) URL.revokeObjectURL(u);
      urls.clear();
      for (const item of incoming) urls.add(item.url);
      importedMusic = pack.music;
      el('music').value = '';
      el('format').value = next.format;
      el('gain').value = next.gain;
      shots.splice(0,shots.length,...next.shots);
      applied = true;
      select(shots[0]);
      msg('交接包已验证并恢复 '+shots.length+' 镜'+(pack.music ? '、配乐和剪辑设置。' : '及剪辑设置。'));
    } catch (err) { msg(err.message+' 现有剪辑未改动。',true); }
    finally {
      if (!applied) for (const item of incoming) URL.revokeObjectURL(item.url);
      el('editor').disabled = false;
    }
  }
  el('pack').onclick = () => {
    if (window.confirm('本地交接包包含完整原片和选用的配乐、字幕。确认有权复制及交给预定接收人？')) recipe(null,true);
  };
  el('unpack').onclick = () => el('bundle').click();
  el('bundle').onchange = () => {
    const file = el('bundle').files[0];
    el('bundle').value = '';
    if (file) restoreBundle(file);
  };
  el('save').onclick = () => recipe(null);
  el('restore').onclick = () => el('plan').click();
  el('plan').onchange = () => {
    const file = el('plan').files[0];
    el('plan').value = '';
    if (file) recipe(file);
  };
  function stamp(frames) {
    const ms = Math.round(frames*1000/24);
    return new Date(ms).toISOString().slice(11,23).replace('.',',');
  }
  async function render() {
    if (rendering || !shots.length) return;
    video.pause();
    el('editor').disabled = true;
    el('cancel').hidden = false;
    rendering = new AbortController();
    msg('正在本机剪辑、混音和校验输出…');
    try {
      const parts = [], cues = [];
      let pos = 0;
      const plan = {projectId:project.id,revision,format:el('format').value,shots:[]};
      for (const s of shots) {
        if (s.file) parts.push(s.file);
        const frames = s.last-s.first;
        const canvas = layer(s);
        let png = 0;
        if (canvas) {
          const blob = await new Promise((ok) => canvas.toBlob(ok,'image/png'));
          if (!blob) throw new Error('字幕渲染失败');
          png = blob.size;
          parts.push(blob);
          const caption = s.caption.trim().replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
          cues.push([cues.length+1,stamp(pos)+' --> '+stamp(pos+frames),caption,''].join('\n'));
        }
        plan.shots.push({pick:s.pick,size:s.file?.size,first:s.first,frames,fit:s.fit,x:s.x,y:s.y,volume:s.volume,png});
        pos += frames;
      }
      const music = musicFile();
      if (music) {
        if (music.size>64*1024*1024) throw new Error('配乐须小于 64 MiB');
        parts.push(music);
        plan.music = {size:music.size,volume:Number(el('gain').value)};
      }
      const header = new Blob([JSON.stringify(plan)]);
      const body = new Blob([header,...parts]);
      if (body.size-header.size > 512*1024*1024) throw new Error('素材总量过大，请减少片段。');
      const res = await fetch('/api/delivery',{method:'POST',body,
        headers:{'Content-Type':'application/octet-stream','X-Studio-Plan':String(header.size)},signal:rendering.signal});
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || '本机合成失败');
      const binary = await res.blob();
      if (!dialog.open) return;
      clearMovie();
      movie = URL.createObjectURL(binary);
      el('download').href = movie;
      el('download').download = 'cut-'+plan.format+'.mp4';
      if (cues.length) {
        subtitles = URL.createObjectURL(new Blob([cues.join('\n')+'\n'],{type:'text/plain;charset=utf-8'}));
        el('srt').href = subtitles;
        el('srt').download = 'cut-'+plan.format+'.srt';
      }
      el('srt').hidden = !cues.length;
      el('result').querySelector('video').src = movie;
      el('result').hidden = false;
      el('result').scrollIntoView({block:'nearest'});
      msg('通过校验 · '+pos+' 帧 / '+seconds(pos)+' 秒 · H.264 + AAC · 请下载后再换画幅');
    } catch (err) {
      msg(err.name==='AbortError'?'已取消，原片未更改。':err.message,true);
    } finally {
      el('editor').disabled = false;
      el('cancel').hidden = true;
      rendering = null;
    }
  }
  el('render').onclick = render;
  el('cancel').onclick = () => rendering?.abort();
  function close() {
    if (shots.length && !confirm('关闭将清空本次剪辑。已下载的成片和原始分镜不受影响。确定关闭？')) return;
    rendering?.abort();
    clearMovie();
    video.pause();
    video.removeAttribute('src');
    video.load();
    urls.forEach((url) => URL.revokeObjectURL(url));
    dialog.close();
    dialog.remove();
  }
  dialog.oncancel = (e) => { e.preventDefault(); close(); };
  el('close').onclick = close;
  rail();
  if (locked.length === project.shots.length && locked.length <= 16 && locked.every((s) => taskMap.get(s.pick)?.videoPath)) {
    add(locked.map((s) => ({pick:s.pick,name:s.name,url:mediaUrl(taskMap.get(s.pick).videoPath)})));
  } else {
    msg('直接导入本机视频，无需密钥。当前分镜需全部锁定且不超过 16 镜才会自动带入。');
  }
}
