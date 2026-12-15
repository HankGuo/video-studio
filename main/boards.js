'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { normalize, config } = require('../renderer/story');
const { findModel } = require('./models');

// A single-process store, like the task queue. The service, not the browser
// or its origin/port, owns references. Never overwrite an unreadable file.
class BoardStore {
  constructor(file, tasks) {
    this.file = file;
    this.tasks = tasks;
    this.state = { revision: 0, projects: [] };
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Number.isSafeInteger(data.revision) || data.revision < 0) throw new Error('revision');
      this.state = { revision: data.revision, projects: normalize(data.projects) };
    } catch (err) {
      if (err.code !== 'ENOENT') this.damaged = true;
    }
  }

  get() {
    if (this.damaged) throw new Error('分镜文件无法读取，已禁止覆盖。请备份并检查 boards.json');
    return this.state;
  }

  check(revision) {
    if (this.get().revision !== revision) throw new Error('分镜已在其他窗口更新。请导出当前计划备份，再刷新页面。');
  }

  save({ revision, projects }) {
    this.check(revision);
    const next = { revision: revision + 1, projects: normalize(projects) };
    const tasks = new Map(this.tasks.list().map((t) => [t.id, t]));
    for (const project of next.projects) {
      for (const shot of project.shots) {
        for (const id of shot.takes) {
          const t = tasks.get(id);
          if (!t) throw new Error('版本不存在，请移除失效关联');
          if (shot.pick === id && (t.status !== 'succeeded' || !t.videoPath)) {
            throw new Error('只能锁定已下载的成功版本');
          }
        }
      }
    }
    const bytes = JSON.stringify(next);
    if (Buffer.byteLength(bytes) > 3 * 1024 * 1024) throw new Error('分镜库超过 3 MB，请导出并整理旧项目');
    const tmp = this.file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, bytes, { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, this.file);
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* renamed */ }
    }
    this.state = next;
    return next;
  }

  draft({ revision, projectId, shotId }) {
    this.check(revision);
    const projects = normalize(this.state.projects);
    const project = projects.find((p) => p.id === projectId);
    const shot = project?.shots.find((s) => s.id === shotId);
    if (!shot) throw new Error('找不到镜头');
    if (shot.takes.length >= 32) throw new Error('请先解绑部分版本，每镜最多 32 版');
    const linked = this.tasks.list().filter((t) => shot.takes.includes(t.id));
    if (linked.some((t) => ['draft', 'submitting', 'queued', 'running', 'reconcile'].includes(t.status))) {
      throw new Error('已有草稿、进行中或待核账版本，请先处理原单');
    }
    const task = this.tasks.create(config(project, shot, findModel(shot.model)));
    shot.takes.push(task.id);
    // Persist the draft before the link. An interrupted write can at worst
    // leave a recoverable unlinked draft. This path never submits a request.
    try {
      this.tasks.flush();
      return { shelf: this.save({ revision, projects }), task };
    } catch (err) {
      this.tasks.remove(task.id);
      this.tasks.flush();
      throw err;
    }
  }

  assertDetached(id) {
    if (this.get().projects.some((p) => p.shots.some((s) => s.takes.includes(id)))) {
      throw new Error('该任务在分镜中使用，请先从分镜解绑。已锁定的版本需要先解锁。');
    }
  }
}

module.exports = { BoardStore };
