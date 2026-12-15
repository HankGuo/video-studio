'use strict';
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const ff = (...args) => execFileSync('ffmpeg',['-nostdin','-loglevel','error','-threads','1',...args],
  {timeout:30000,maxBuffer:10*1024*1024});
function createSources(dir) {
  const a = dir+'/red.webm', b = dir+'/blue.webm', c = dir+'/tone.wav';
  ff('-f','lavfi','-i','color=red:s=320x180:r=30:d=2','-f','lavfi','-i','sine=f=800:d=2',
    '-c:a','libopus','-c:v','libvpx','-threads','1',a);
  ff('-f','lavfi','-i','color=blue:s=180x320:r=25:d=1,drawbox=x=0:y=0:w=iw:h=ih/3:color=green:t=fill',
    '-c:v','libvpx','-threads','1',b);
  ff('-f','lavfi','-i','sine=f=440:d=1.25',c);
  return {a,b,c};
}
function verify(file,w,h,frames) {
  const streams = JSON.parse(execFileSync('ffprobe',['-v','error','-of','json','-show_streams',file])).streams;
  const [v,a] = streams;
  assert.deepEqual([v.width,v.height,v.codec_name,Number(v.nb_frames),v.r_frame_rate],[w,h,'h264',frames,'24/1']);
  assert.equal(a.codec_name,'aac');
  assert.ok(Math.abs(Number(a.duration)-frames/24)<0.05);
  // Decode the complete MP4 independently of the UI.
  ff('-xerror','-i',file,'-f','null','-');
}
function color(file,at,x,y) {
  return [...ff('-ss',String(at),'-i',file,'-vf','crop=2:2:'+x+':'+y+',format=rgb24',
    '-frames:v','1','-f','rawvideo','-')].slice(0,3);
}
function peak(file,at) {
  const signal = ff('-ss',String(at),'-i',file,'-t','0.12','-vn','-ac','1','-ar','16000','-f','s16le','-');
  assert.ok(signal.length>3000);
  let max = 0;
  for (let i=0;i<signal.length;i+=2) max = Math.max(max,Math.abs(signal.readInt16LE(i)));
  return max;
}
module.exports = { createSources, verify, color, peak, ff };
