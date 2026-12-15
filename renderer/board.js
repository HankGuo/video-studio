'use strict';

// The board only prepares drafts. Every billable submission still goes through
// the full model editor and its existing validation and reconciliation path.
function mountBoard({ root, models, tasks, onEdit, notify, escape, mediaUrl, label, status }) {
  const uid = () => crypto.randomUUID();
  const S = window.Story;
  const createShot = (name = '', text = '', seconds = 5) =>
    ({ name, text, seconds, id: uid(), model: 'minimax-h3', takes: [], pick: null });
  const sample = {
    title: '山谷寄来的信', look: '川西，日出前。靛蓝山脊、薄雾和一只朱红色热气球。手绘版画，暖色逆光，16:9。',
    shots: [
      createShot('黎明 · 远景', '低机位越过一片杉林。雾气散开，左侧山谷里升起一只红色热气球。', 4),
      createShot('升空 · 跟拍', '镜头由左向右平移，贴近气球的编织吊篮。山脊从背后缓缓下沉。', 6),
      createShot('远方 · 拉远', '越过山口，湖水反射第一束日光。热气球缩成一个红点，画面定格。', 5),
    ],
  };
  const fmt = (s) => [Math.floor(s / 60), s % 60].map((v) => String(v).padStart(2, '0')).join(':');
  const number = (i) => String(i + 1).padStart(2, '0');
  const button = (key, text, disabled = false, cls = '') =>
    '<button type="button" class="cut-btn ' + cls + '" data-cut="' + key + '"' + (disabled ? ' disabled' : '') + '>' + text + '</button>';
  const el = (q) => root.querySelector(q);
  let shelf, project, shot, active, timer, changing = false, dirty = false, saving, problem = '', sig;
  const taskMap = () => new Map(tasks().map((t) => [t.id, t]));
  function select(p, s = p.shots[0]) {
    project = p;
    shot = s;
    active = s.pick || s.takes.at(-1) || null;
  }

  function mark() {
    dirty = true;
    clearTimeout(timer);
    timer = setTimeout(() => save().catch(() => {}), 480);
    paintSave();
  }

  function paintSave() {
    const node = el('#cut-status');
    if (!node) return;
    node.classList.toggle('cut-error', !!problem);
    node.textContent = problem || (saving ? '保存中…' : dirty ? '待保存' : shelf.revision ? '已存本机' : '本地示例 · 编辑后保存');
  }

  async function save() {
    clearTimeout(timer);
    if (saving) await saving;
    if (!dirty) return;
    dirty = false;
    saving = studio.saveBoards(shelf).then((saved) => {
      shelf.revision = saved.revision;
      problem = '';
    }).catch((err) => {
      dirty = true;
      problem = err.message;
      throw err;
    }).finally(() => {
      saving = null;
      paintSave();
    });
    paintSave();
    await saving;
    if (dirty) return save();
  }

  async function start() {
    try {
      shelf = await studio.boards();
      if (!shelf.projects.length) shelf.projects.push({ id: uid(), ...sample, shots: structuredClone(sample.shots) });
      select(shelf.projects[0]);
      draw();
    } catch (err) {
      root.textContent = err.message;
    }
  }

  function options(list, selected) {
    return list.map(([id, name]) => '<option value="' + escape(id) + '"' +
      (selected === id ? ' selected' : '') + '>' + escape(name) + '</option>').join('');
  }
  function art(s) {
    if (project.look !== sample.look) return -1;
    return sample.shots.findIndex((item) => item.text === s.text);
  }
  function rail() {
    let start = 0;
    const map = taskMap();
    el('.cut-rail').innerHTML = project.shots.map((s, i) => {
      const time = fmt(start);
      start += s.seconds;
      const take = map.get(s.takes.at(-1));
      const note = s.pick ? '已锁定' : !s.takes.length ? '待拍' : !take ? '失效' : take.videoPath ? '待选片' : status[take.status];
      return '<button class="cut-tile" aria-pressed="' + (s === shot) + '" data-cut="shot" data-id="' + s.id + '">' +
        '<span class="cut-number">' + number(i) + '</span><strong>' + escape(s.name || '未命名镜头') + '</strong>' +
        '<small>' + time + ' · ' + s.seconds + 's</small><span class="cut-note' + (s.pick ? ' picked' : '') + '">' + escape(note) + '</span></button>';
    }).join('');
    const locked = project.shots.filter((s) => !!s.pick).length;
    el('#cut-stats').textContent = fmt(start) + '  /  ' + project.shots.length + ' 镜  /  已锁 ' + locked;
    const tile = el('[aria-pressed="true"]');
    const container = el('.cut-rail');
    if (tile && (tile.offsetLeft < container.scrollLeft || tile.offsetLeft + tile.clientWidth > container.scrollLeft + container.clientWidth)) {
      container.scrollLeft = tile.offsetLeft;
    }
  }
  function draw() {
    if (!project) return;
    const i = project.shots.indexOf(shot);
    const ready = project.shots.every((s) => s.pick);
    const catalog = models().filter((m) => m.modes.includes('text'));
    const modelList = catalog.map((m) => [m.id, m.name]);
    if (!catalog.some((m) => m.id === shot.model)) modelList.unshift([shot.model, '模型不可用，请重选']);
    const disabled = shot.pick ? ' disabled' : '';
    root.innerHTML = `
      <div class="cut-wrap">
        <div class="cut-top">
          <div class="cut-group">
            <select id="cut-project" aria-label="切换项目">${options(shelf.projects.map((p) => [p.id, p.title || '未命名项目']), project.id)}</select>
            ${button('new','＋ 新项目')}${button('import','导入计划')}${button('export','导出计划')}
            <input type="file" id="cut-file" accept=".json,application/json" hidden />
          </div>
          <div class="cut-group">
            <span id="cut-status" role="status"></span>
            ${button('play','▶ 试映',!ready)}${button('otio','导出 OTIO',!ready)}
            ${button('deliver','成片交付 · MP4',false,'primary')}
          </div>
        </div>
        <section class="cut-outline">
          <div class="cut-title"><span class="cut-kicker">PROJECT</span>
            <input maxlength="80" id="cut-title" aria-label="项目名" placeholder="未命名项目" />
          </div>
          <label for="cut-look">全片设定 <small>写入每个新版本</small></label>
          <textarea id="cut-look" rows="2" maxlength="800" placeholder="角色、服装、环境、色调…"></textarea>
        </section>
        <div class="cut-tempo">
          <span class="cut-kicker">SHOT LIST</span><strong id="cut-stats"></strong>
          <div class="cut-group">${button('left','← 前移',i === 0)}${button('right','后移 →',i === project.shots.length - 1)}
          ${button('add','＋ 插入镜头')}</div>
        </div>
        <div class="cut-rail" aria-label="镜头顺序"></div>
        <div class="cut-columns">
          <div class="cut-screen">
            <div class="cut-stage"></div>
            <div class="cut-library"></div>
          </div>
          <section class="cut-edit">
            <div class="cut-top"><span class="cut-kicker">SHOT / ${number(i)}</span>
              ${button('drop','移除镜头',!!shot.pick || project.shots.length === 1,'quiet')}</div>
            <input aria-label="镜头名" id="cut-name" maxlength="60" placeholder="镜头名" ${disabled} />
            <label for="cut-text">本镜描述</label>
            <textarea id="cut-text" maxlength="2000" rows="4" placeholder="景别、运镜、主体动作与收尾…" ${disabled}></textarea>
            <div class="cut-fields">
              <label>计划模型<select id="cut-model" ${disabled}>${options(modelList,shot.model)}</select></label>
              <label>目标秒数<select id="cut-duration" ${disabled}>${options(Array.from({length:30},(_,n) => [n+1,n+1+' 秒']),shot.seconds)}</select></label>
            </div>
            <div id="cut-cta"></div>
          </section>
        </div>
        <div class="cut-foot"><span>每镜可试多版。全部锁定后可连播，或导出 24 fps 画面剪辑时间线（不含素材）。</span>
          ${button('remove','删除项目',shelf.projects.length < 2,'quiet')}</div>
        <dialog id="cut-player"><div class="cut-top"><strong></strong>${button('close','结束试映')}</div><video controls playsinline></video></dialog>
      </div>`;
    for (const [key,value] of Object.entries({title: project.title,look: project.look,name: shot.name,text: shot.text})) {
      el('#cut-' + key).value = value;
    }
    paintSave();
    refresh(true);
  }

  function stage(task) {
    const box = el('.cut-stage');
    if (task?.videoPath) {
      box.innerHTML = '<video aria-label="当前版本" controls playsinline preload="metadata" src="' + escape(mediaUrl(task.videoPath)) + '"></video>';
      el('.cut-stage video').onerror = () => { box.textContent = '本地视频不可读，请在作品墙重新下载或更换版本。'; };
      return;
    }
    const index = art(shot);
    const visual = index >= 0 ? '<img alt="" src="board-' + index + '.svg" />' : '';
    box.innerHTML = visual + '<span class="cut-slate">' + (visual ? '示例插画 · 非生成结果' : 'SHOT ' + number(project.shots.indexOf(shot))) + '</span>' +
      (visual ? '' : '<p>' + escape(shot.text || '在右侧写下这个镜头的故事') + '</p>');
  }

  function cta(map) {
    const previous = shot.takes.map((id) => map.get(id)).find((t) => t &&
      ['draft','submitting','queued','running','reconcile'].includes(t.status));
    let message = '只创建草稿，核对参数后再提交。';
    let call = button('draft',shot.takes.length ? '只重做这一镜 →' : '带入创作台 →',false,'primary');
    const m = models().find((v) => v.id === shot.model);
    if (m && shot.seconds >= m.duration[0] && shot.seconds <= m.duration[1]) {
      const resolution = m.resolutions.find((r) => /720|768/.test(r)) || m.resolutions[0];
      const cost = label({ mode:'text',duration:shot.seconds,resolution },m);
      if (cost) message = cost + ' · 仅草稿';
    } else message = m ? '此模型支持 ' + m.duration.join('–') + ' 秒，请调整' : '模型不可用，请重选';
    if (shot.pick) {
      message = '已锁定，仅保留这一版进入剪辑。';
      call = button('unpick','解锁镜头');
    } else if (previous) {
      message = previous.status === 'reconcile' ? '待核账，请先去作品墙核对原单。' :
        previous.status === 'draft' ? '草稿为独立快照，不随计划修改。' : '正在生成，请稍后选片。';
      call = button(previous.status === 'draft' ? 'edit' : 'work',previous.status === 'draft' ? '继续编辑草稿 →' : '查看任务',false,'primary');
    }
    el('#cut-cta').innerHTML = '<small>' + escape(message) + '</small>' + call;
    el('#cut-cta button').dataset.id = previous?.id || '';
  }

  function describe(t) {
    const changed = t.prompt !== S.prompt(project,shot) || t.model !== shot.model || t.duration !== shot.seconds;
    return t.model + ' · ' + t.duration + 's · ' + t.resolution +
      (changed ? ' · 与当前计划不同' : ' · 查看实际提示词');
  }
  function refresh(force = false) {
    if (!project || (!force && root.classList.contains('hidden'))) return;
    const map = taskMap();
    const key = JSON.stringify(tasks().map((t) => [t.id,t.status,t.videoPath,t.updatedAt]));
    if (!force && key === sig) return;
    sig = key;
    rail();
    cta(map);
    const t = map.get(active);
    const available = tasks().filter((v) => v.videoPath && v.status === 'succeeded' && !shot.takes.includes(v.id));
    const list = [['','从作品墙关联已下载片段…'],...available.map((v) => [v.id, v.model + ' · ' + v.id.slice(0,6) + ' · ' + v.prompt.slice(0,20)])];
    el('.cut-library').innerHTML = `
      <div class="cut-group">
        <span class="cut-kicker">TAKES / ${shot.takes.length}</span>
        ${shot.takes.length ? '<select aria-label="选择版本" id="cut-versions">' +
          options(shot.takes.map((id,i) => [id, 'V' + (i+1) + (shot.pick === id ? ' ✓ ' : ' · ') + (status[map.get(id)?.status] || '失效')]), active) + '</select>' : ''}
        ${!shot.pick ? '<select aria-label="关联作品" id="cut-link">' + options(list,'') + '</select>' : ''}
        ${button('pick','锁定此版',!!shot.pick || !t?.videoPath,'primary')}
        ${active ? button('detach','解绑',!!shot.pick,'quiet') : ''}
      </div>
      ${t ? '<details><summary>' + escape(describe(t)) +
        '</summary><p>' + escape(t.prompt) + '</p></details>' : ''}`;
    if (force || !el('.cut-stage video') || !t?.videoPath) stage(t);
  }

  function download(name, data) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify(data,null,2) + '\n'],{type:'application/json'}));
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
  }

  async function exportCut(files) {
    const metadata = [];
    for (const task of files) {
      const video = document.createElement('video');
      video.preload = 'metadata';
      try {
        await new Promise((resolve, reject) => {
          const fail = () => reject(new Error('无法读取镜头 ' + (metadata.length + 1) + '，请检查本地视频'));
          const timeout = setTimeout(fail,10000);
          video.onloadedmetadata = () => { clearTimeout(timeout); resolve(); };
          video.onerror = () => { clearTimeout(timeout); fail(); };
          video.src = mediaUrl(task.videoPath);
        });
        metadata.push({ file: task.videoPath.split(/[\\/]/).pop(), seconds: video.duration });
      } finally {
        video.removeAttribute('src');
        video.load();
      }
    }
    download('rough-cut.otio', S.timeline(project, metadata));
    notify('请将 .otio 与已选视频放在同一目录，或在剪辑软件里重新链接。');
  }

  function play(files) {
    const dialog = el('#cut-player');
    const player = dialog.querySelector('video');
    const caption = dialog.querySelector('strong');
    const advance = (i) => {
      if (i >= files.length) { dialog.close(); return; }
      caption.textContent = number(i) + ' / ' + files.length + ' · ' + project.shots[i].name;
      player.src = mediaUrl(files[i].videoPath);
      player.onended = () => advance(i+1);
      player.play().catch(() => { if (dialog.open) caption.textContent += ' · 请检查视频或手动播放'; });
    };
    dialog.onclose = () => { player.pause(); player.removeAttribute('src'); player.load(); };
    el('.cut-stage video')?.pause();
    dialog.showModal();
    advance(0);
  }

  async function action(key, id) {
    const i = project.shots.indexOf(shot);
    const locked = shot.pick;
    switch (key) {
      case 'close': el('#cut-player').close(); return;
      case 'export':
        if (confirm('计划包含项目名和提示词，不含任务、文件和 API 配置。请检查文本中无敏感内容再分享。')) {
          download('shooting-plan.json', S.portable(project));
        }
        return;
      case 'new':
        if (shelf.projects.length >= 24) throw new Error('最多 24 个项目');
        shelf.projects.unshift({id:uid(),title:'新项目',look:'',shots:[createShot()]});
        select(shelf.projects[0]); break;
      case 'remove':
        if (shelf.projects.length <= 1 || !confirm('删除该项目及其所有关联？不会删除工单或视频。')) return;
        shelf.projects.splice(shelf.projects.indexOf(project),1); select(shelf.projects[0]); break;
      case 'shot': select(project,project.shots.find((s) => s.id === id)); draw(); return;
      case 'add': {
        if (project.shots.length >= 64) throw new Error('最多 64 个镜头');
        const next = createShot(); next.model = shot.model;
        project.shots.splice(i+1,0,next); select(project,next); break;
      }
      case 'drop':
        if (locked || project.shots.length <= 1 || !confirm('移除镜头及其关联？不会删除视频。')) return;
        project.shots.splice(i,1); select(project,project.shots[Math.min(i,project.shots.length-1)]); break;
      case 'left': case 'right': {
        const j = i + (key === 'right' ? 1 : -1);
        if (!project.shots[j]) return;
        [project.shots[i],project.shots[j]] = [project.shots[j],shot]; break;
      }
      case 'draft': {
        mark(); await save();
        const result = await studio.shotDraft({revision:shelf.revision,projectId:project.id,shotId:shot.id});
        const p = result.shelf.projects.find((v) => v.id === project.id);
        select(p,p.shots.find((s) => s.id === shot.id));
        shelf = result.shelf;
        draw();
        await onEdit(result.task);
        return;
      }
      case 'edit': case 'work': await onEdit(taskMap().get(id)); return;
      case 'pick': if (!locked && active && taskMap().get(active)?.videoPath) shot.pick = active; break;
      case 'unpick': shot.pick = null; break;
      case 'detach':
        if (locked || !active || !confirm('仅解绑这一版，不取消任务、删除视频或撤销计费。')) return;
        shot.takes = shot.takes.filter((v) => v !== active); active = shot.takes.at(-1); break;
      case 'deliver': {
        await save();
        el('.cut-stage video')?.pause();
        openDelivery({project, revision:shelf.revision, taskMap:taskMap(), mediaUrl});
        return;
      }
      case 'play': case 'otio': {
        const map = taskMap();
        const files = project.shots.map((s) => map.get(s.pick));
        if (!files.every((v) => !!v?.videoPath)) throw new Error('请先锁定每镜可播放的版本');
        if (key === 'play') play(files);
        else await exportCut(files);
        return;
      }
      default: return;
    }
    mark();
    draw();
    await save();
  }

  async function run(fn) {
    if (changing) return;
    changing = true;
    root.inert = true;
    try { await fn(); } catch (err) { notify(err.message, 'error'); }
    finally { changing = false; root.inert = false; }
  }
  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-cut]');
    if (b?.dataset.cut === 'import') el('#cut-file').click();
    else if (b) run(() => action(b.dataset.cut, b.dataset.id));
  });
  root.addEventListener('input', (e) => {
    const field = e.target.id.slice(4);
    if (!['title','name','look','text'].includes(field)) return;
    const owner = ['title','look'].includes(field) ? project : shot;
    owner[field] = e.target.value;
    if (field === 'title') el('#cut-project').selectedOptions[0].textContent = project.title || '未命名项目';
    if (field === 'name') rail();
    if (field === 'text' || field === 'look') {
      if (!el('.cut-stage video')) stage();
      const details = el('.cut-library summary');
      const take = details && tasks().find((t) => t.id === active);
      if (take) details.textContent = describe(take);
    }
    mark();
  });
  root.addEventListener('change', (e) => {
    // Don't temporarily make the entire editor inert when a text field
    // blurs: that would consume the click on the next adjacent control.
    if (!e.target.matches('select, input[type=file]')) return;
    run(async () => {
      const value = e.target.value;
      switch (e.target.id) {
        case 'cut-project': select(shelf.projects.find((p) => p.id === value)); draw(); return;
        case 'cut-file': {
          const file = e.target.files[0];
          e.target.value = '';
          if (!file) return;
          if (file.size > 1024 * 1024 || shelf.projects.length >= 24) throw new Error('文件须小于 1 MB，最多 24 个项目');
          const imported = S.readPlan(JSON.parse(await file.text()),uid);
          shelf.projects.unshift(imported); select(imported); break;
        }
        case 'cut-model': shot.model = value; break;
        case 'cut-duration': shot.seconds = Number(value); break;
        case 'cut-versions': active = value; refresh(true); return;
        case 'cut-link':
          if (!value) return;
          if (shot.takes.length >= 32) throw new Error('最多 32 个版本');
          shot.takes.push(value); active = value; break;
        default: return;
      }
      mark(); draw(); await save();
    });
  });

  window.addEventListener('beforeunload', (e) => {
    if (dirty || saving) { e.preventDefault(); e.returnValue = ''; }
  });
  return {
    start, refresh,
    leave() {
      el('.cut-stage video')?.pause();
      save().catch((err) => notify(err.message, 'error'));
    },
  };
}
