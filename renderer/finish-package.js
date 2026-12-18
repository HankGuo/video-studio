'use strict';

// Local Studio finish interchange. No filesystem paths, original filenames,
// executable content or external URLs are part of the container header.
(function(scope) {
  const schema = 'video-studio/finish-package@1';
  const magic = 'VSFIN01\n';
  const MAX_HEADER = 32 * 1024;
  const MiB = 1024 * 1024;
  const MAX_TOTAL = 512 * MiB;
  const shas = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
  const int = (v,lo,hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
  function requireThat(v, msg) { if (!v) throw new Error(msg); }
  function canonical(cut) {
    requireThat(cut?.schema === 'video-studio/finish@1' &&
      ['portrait','landscape','square'].includes(cut.format) &&
      Array.isArray(cut.shots) && cut.shots.length >= 1 && cut.shots.length <= 16, '交接包剪辑单无效');
    let frames = 0;
    const shots = cut.shots.map((s) => {
      requireThat(s && shas(s.asset) && int(s.first,0,14399) && int(s.frames,1,7200) &&
        s.first + s.frames <= 14400 && ['fit','crop'].includes(s.fit) && int(s.x,0,100) &&
        int(s.y,0,100) && int(s.volume,0,100) && typeof s.caption === 'string' &&
        s.caption.length <= 56 && !/[\r\n\x00-\x1f]/.test(s.caption), '交接包的剪辑参数无效');
      frames += s.frames;
      return {asset:s.asset,first:s.first,frames:s.frames,fit:s.fit,x:s.x,y:s.y,volume:s.volume,caption:s.caption};
    });
    requireThat(frames <= 7200,'交接包全片超过 5 分钟');
    const m = cut.music;
    requireThat(m === null || (m && shas(m.asset) && int(m.volume,0,100)), '交接包的配乐参数无效');
    return {schema:'video-studio/finish@1',format:cut.format,shots,music:m ? {asset:m.asset,volume:m.volume} : null};
  }
  function limit(expected, sizes) {
    requireThat(Array.isArray(sizes) && sizes.length === expected.shots.length + (expected.music ? 1 : 0),
      '交接包素材数量与剪辑单不一致');
    const checked = sizes.map((s,i) => {
      requireThat(int(s,1,(i < expected.shots.length ? 128 : 64) * MiB),'交接包单个素材长度超限');
      return s;
    });
    const total = checked.reduce((a,b) => a+b,0);
    requireThat(total <= MAX_TOTAL,'交接包素材总量超过 512 MiB');
    return total;
  }
  async function verify(cut, parts, digest) {
    for (const [i,expected] of [...cut.shots,...(cut.music ? [cut.music] : [])].entries()) {
      requireThat(await digest(parts[i]) === expected.asset,'交接包第 '+(i+1)+' 项素材指纹不匹配');
    }
  }
  async function create(plan, parts, digest) {
    const cut = canonical(plan);
    const sizes = parts.map((b) => b.size);
    limit(cut,sizes);
    await verify(cut,parts,digest);
    const cutSha256 = await digest(new Blob([JSON.stringify(cut)]));
    const header = new Blob([JSON.stringify({schema,cut,cutSha256,sizes})]);
    requireThat(header.size <= MAX_HEADER,'交接包目录过大');
    const prefix = new Uint8Array(12);
    prefix.set(new TextEncoder().encode(magic));
    new DataView(prefix.buffer).setUint32(8,header.size);
    return new Blob([prefix,header,...parts],{type:'application/octet-stream'});
  }
  async function read(blob, digest) {
    requireThat(int(blob.size,13,12+MAX_HEADER+MAX_TOTAL),'交接包文件大小无效');
    const prefix = await blob.slice(0,12).arrayBuffer();
    requireThat(new TextDecoder().decode(prefix.slice(0,8)) === magic,'不是 Studio 交接包 v1');
    const bytes = new DataView(prefix).getUint32(8);
    requireThat(int(bytes,2,MAX_HEADER) && 12+bytes < blob.size,'交接包目录长度无效');
    let manifest;
    try { manifest = JSON.parse(await blob.slice(12,12+bytes).text()); }
    catch { throw new Error('交接包目录无法读取'); }
    requireThat(manifest?.schema === schema,'交接包版本不支持');
    const cut = canonical(manifest.cut);
    const total = limit(cut,manifest.sizes);
    requireThat(12+bytes+total === blob.size,'交接包素材不完整或存在多余数据');
    requireThat(shas(manifest.cutSha256) && await digest(new Blob([JSON.stringify(cut)])) === manifest.cutSha256,
      '交接包剪辑单指纹不匹配');
    let pos = 12+bytes;
    const parts = manifest.sizes.map((size) => {
      const media = blob.slice(pos,pos+size);
      pos += size;
      return media;
    });
    await verify(cut,parts,digest);
    return {cut,clips:parts.slice(0,cut.shots.length),music:cut.music ? parts.at(-1) : null};
  }
  const api = {create,read};
  if (typeof module === 'object') module.exports = api;
  else scope.FinishPackage = api;
})(globalThis);
