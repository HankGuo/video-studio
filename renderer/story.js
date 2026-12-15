'use strict';

// Shared by the renderer, local persistence and import/export. No credentials,
// media paths or model requests belong to a portable shooting plan.
(function (scope) {
  const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  function check(condition, message) {
    if (!condition) throw new Error(message);
  }
  function short(value, length) {
    check(typeof value === 'string' && value.length <= length, '文本过长或格式不正确');
    return value;
  }
  function ids(items, limit, min = 0) {
    check(Array.isArray(items) && items.length >= min && items.length <= limit, '项目、镜头或版本数量超出范围');
    const all = new Set();
    for (const it of items) {
      const id = typeof it === 'string' ? it : it?.id;
      check(typeof id === 'string' && idPattern.test(id) && !all.has(id), '编号无效或重复');
      all.add(id);
    }
  }
  function shotData(s) {
    check(Number.isInteger(s.seconds) && s.seconds >= 1 && s.seconds <= 30, '单镜头计划时长须为 1 到 30 整秒');
    return { name: short(s.name, 60), text: short(s.text, 2000), seconds: s.seconds, model: short(s.model, 120) };
  }
  function normalize(projects) {
    ids(projects, 24);
    return projects.map((p) => {
      ids(p.shots, 64, 1);
      return { id: p.id, title: short(p.title, 80), look: short(p.look, 800), shots: p.shots.map((s) => {
        ids(s.takes, 32);
        check(s.takes.every((v) => typeof v === 'string') && (s.pick === null || s.takes.includes(s.pick)), '请从本镜头的版本里选片');
        return { id: s.id, ...shotData(s), takes: [...s.takes], pick: s.pick };
      }) };
    });
  }
  function portable(project) {
    const [p] = normalize([project]);
    return { schema: 'video-studio/plan@1', title: p.title, look: p.look, shots: p.shots.map(shotData) };
  }
  function readPlan(input, newId) {
    check(input?.schema === 'video-studio/plan@1' && Array.isArray(input.shots) && input.shots.length <= 64, '请选择 Video Studio 分镜计划 v1');
    const shots = input.shots.map((s) => ({ id: newId(), ...shotData(s), pick: null, takes: [] }));
    return normalize([{ id: newId(), title: input.title, look: input.look, shots }])[0];
  }
  function prompt(project, shot) {
    return [project.look.trim(), shot.text.trim()].filter(Boolean).join('\n');
  }
  function config(project, shot, model) {
    check(!shot.pick, '该镜头已锁定，请先解锁');
    check(shot.text.trim(), '请填写本镜头的画面描述');
    check(shot.model && model?.id === shot.model && model.modes.includes('text'), '请选择支持文生视频的模型');
    check(shot.seconds >= model.duration[0] && shot.seconds <= model.duration[1],
      '此模型时长范围：' + model.duration.join('–') + ' 秒，请调整分镜或模型');
    return { model: shot.model, mode: 'text', prompt: prompt(project, shot), duration: shot.seconds };
  }

  // Use measured media duration, never the requested number of seconds.
  // This deliberately exports a picture-only, 24 fps rough cut, not a render.
  function timeline(project, files) {
    check(files.length === project.shots.length && files.length > 0, '请先完成全部选片');
    const time = (value) => ({ OTIO_SCHEMA: 'RationalTime.1', rate: 24, value });
    const children = files.map(({ file, seconds }, i) => {
      const shot = project.shots[i];
      check(shot.pick && idPattern.test(shot.pick) && [ '.mp4', '.mov', '.webm' ].some((ext) => file === shot.pick + ext),
        '镜头 ' + (i + 1) + ' 的媒体与已选版本不符');
      check(Number.isFinite(seconds) && seconds >= 1 / 24 && seconds <= 86400, '无法读取媒体时长');
      const range = { OTIO_SCHEMA: 'TimeRange.1', start_time: time(0), duration: time(Math.floor(seconds * 24 + 1e-6)) };
      return {
        OTIO_SCHEMA: 'Clip.2', name: 'Shot ' + String(i + 1).padStart(2, '0'), source_range: range,
        active_media_reference_key: 'DEFAULT_MEDIA',
        media_references: { DEFAULT_MEDIA: { OTIO_SCHEMA: 'ExternalReference.1', target_url: file, available_range: range } },
      };
    });
    return { OTIO_SCHEMA: 'Timeline.1', name: 'Video Studio', global_start_time: time(0), tracks: {
      OTIO_SCHEMA: 'Stack.1', children: [{ OTIO_SCHEMA: 'Track.1', name: 'V1', kind: 'Video', children }],
    } };
  }
  const exports = { normalize, portable, readPlan, prompt, config, timeline };
  if (typeof module === 'object') module.exports = exports;
  else scope.Story = exports;
})(globalThis);
