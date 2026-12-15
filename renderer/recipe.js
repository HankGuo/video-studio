'use strict';

// A file-order independent interchange with Colab Avatar Studio. Hashes are
// integrity checks for the selected source bytes, not signatures or DRM.
(function(scope) {
  const schema = 'video-studio/finish@1';
  function check(ok, why) {
    if (!ok) throw new Error(why);
  }
  function number(value,low,high) {
    check(Number.isSafeInteger(value) && value>=low && value<=high,'剪辑参数超出范围');
    return value;
  }
  function restore(plan, available, soundtrack) {
    check(plan && plan.schema===schema && ['portrait','landscape','square'].includes(plan.format),'请选择成片交付剪辑单 v1');
    check(Array.isArray(plan.shots) && plan.shots.length>0 && plan.shots.length<=16 &&
        plan.shots.length===available.length,'请先加入与剪辑单数量相同的原片，再套用剪辑单');
    const clips = available.slice();
    const shots = plan.shots.map((s,i) => {
      check(s && typeof s.asset==='string' && /^[a-f0-9]{64}$/.test(s.asset),'素材指纹缺失');
      const at = clips.findIndex((v) => v.asset===s.asset);
      check(at!==-1,'第 '+(i+1)+' 镜原片缺失或内容变化，已保留现有剪辑');
      const [clip] = clips.splice(at,1);
      const first = number(s.first,0,clip.length-1);
      const last = first+number(s.frames,1,clip.length-first);
      check(['fit','crop'].includes(s.fit),'画面模式无效');
      check(typeof s.caption==='string' && s.caption.length<=56 && !/[\r\n\x00-\x1f]/.test(s.caption),'单镜字幕须在一行内，最多 56 个字符');
      return {...clip,first,last,fit:s.fit,x:number(s.x,0,100),y:number(s.y,0,100),
        volume:number(s.volume,0,100),caption:s.caption,raster:null};
    });
    check(plan.music ? !!soundtrack && soundtrack===plan.music.asset : !soundtrack,'请先匹配原配乐，或清除未使用的配乐');
    return {shots,format:plan.format,gain:plan.music ? number(plan.music.volume,0,100) : 20};
  }
  const api = {schema,restore};
  if (typeof module === 'object') module.exports = api;
  else scope.DeliveryRecipe = api;
})(globalThis);
