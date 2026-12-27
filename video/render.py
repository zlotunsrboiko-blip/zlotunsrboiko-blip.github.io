#!/usr/bin/env python3
"""Local preview renderer: authorized video + a supplied interlude; no network or publication."""
import argparse, json, subprocess, pathlib, tempfile, math

def run(*args):
    subprocess.run(args, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

def probe(path):
    return json.loads(subprocess.check_output(['ffprobe','-v','error','-show_streams','-show_format','-of','json',str(path)]))

def render(src, insert, out):
    src, insert, out = map(pathlib.Path,(src,insert,out))
    if out.resolve() in (src.resolve(), insert.resolve()): raise ValueError('Output must differ from inputs')
    meta=probe(src); ad=probe(insert)
    duration=float(meta['format']['duration'])
    ad_duration=float(ad['format']['duration'])
    if not all(math.isfinite(x) and x>0 for x in (duration,ad_duration)): raise ValueError('Invalid clip duration')
    with tempfile.TemporaryDirectory() as work:
        paths=[]
        for i,(p,start,length,info) in enumerate([(src,0,duration/2,meta),(insert,0,ad_duration,ad),(src,duration/2,duration/2,meta)]):
            target=pathlib.Path(work)/f'{i}.mp4'
            has_audio=any(s['codec_type']=='audio' for s in info['streams'])
            cmd=['ffmpeg','-hide_banner','-loglevel','error','-y','-ss',str(start),'-i',str(p)]
            if not has_audio: cmd+=['-f','lavfi','-i','anullsrc=r=48000:cl=stereo']
            cmd+=['-t',str(length),'-map','0:v:0','-map','0:a:0' if has_audio else '1:a:0','-vf','scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30','-af','aresample=48000,apad','-c:v','libx264','-preset','veryfast','-crf','22','-pix_fmt','yuv420p','-c:a','aac','-ar','48000','-ac','2','-movflags','+faststart',str(target)]
            run(*cmd); paths.append(target)
        concat=pathlib.Path(work)/'list.txt'
        concat.write_text(''.join(f"file '{p.name}'\n" for p in paths),encoding='utf-8')
        run('ffmpeg','-hide_banner','-loglevel','error','-y','-f','concat','-safe','0','-i',str(concat),'-c','copy','-movflags','+faststart',str(out))
    return probe(out)
if __name__=='__main__':
    p=argparse.ArgumentParser(); p.add_argument('source');p.add_argument('insert');p.add_argument('output'); a=p.parse_args()
    info=render(a.source,a.insert,a.output)
    print(json.dumps({'duration':info['format']['duration'],'video':[(s.get('width'),s.get('height'),s.get('codec_name')) for s in info['streams'] if s['codec_type']=='video']}))
