"""FFmpeg mid-roll freeze overlay; clip input and insert must be authorized media."""
import argparse, pathlib, tempfile, subprocess, json, math
from render import probe, run

def overlay(src, ad, out):
    src,ad,out=map(pathlib.Path,(src,ad,out))
    if out.resolve() in (src.resolve(),ad.resolve()): raise ValueError('Output must differ from inputs')
    meta,admeta=probe(src),probe(ad)
    length=float(meta['format']['duration']); adlength=float(admeta['format']['duration'])
    if not all(math.isfinite(x) and x>0 for x in (length,adlength)): raise ValueError('Invalid clip duration')
    split=round(length*15)/30
    vnorm="scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1"
    # Reduce brightness proportionally and mute busy colours behind the insert only.
    backdrop=vnorm+",gblur=sigma=14,eq=saturation=0.50,drawbox=x=0:y=0:w=iw:h=ih:color=black@0.42:t=fill"
    with tempfile.TemporaryDirectory() as work:
        work=pathlib.Path(work)
        frame=work/'background.png'; middle=work/'middle.mp4'
        run('ffmpeg','-v','error','-y','-ss',str(max(0,split-1/30)),'-i',str(src),'-frames:v','1','-vf',backdrop, '-threads','1',str(frame))
        args=['ffmpeg','-v','error','-y','-loop','1','-framerate','30','-i',str(frame),'-i',str(ad)]
        audio=any(s['codec_type']=='audio' for s in admeta['streams'])
        if not audio: args+=['-f','lavfi','-i','anullsrc=r=48000:cl=stereo']
        # Auto preserve MOV alpha via RGBA; MP4 gets a centered bounded tile.
        args+=['-t',str(adlength),'-filter_complex_threads','1','-filter_complex','[0:v]format=yuv420p[bg];[1:v]scale=608:920:force_original_aspect_ratio=decrease:force_divisible_by=2,format=rgba,setsar=1[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2:format=auto,fps=30,format=yuv420p[v]','-map','[v]','-map','1:a:0' if audio else '2:a:0','-af','aresample=48000,apad','-c:v','libx264','-preset','veryfast','-crf','22','-pix_fmt','yuv420p','-c:a','aac','-ar','48000','-ac','2',str(middle)]
        run(*args)
        # Existing split/concat renderer normalizes the source and middle to one format.
        from render import render
        return render(src,middle,out)
if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('source');p.add_argument('insert');p.add_argument('output');a=p.parse_args()
    m=overlay(a.source,a.insert,a.output)
    print(json.dumps({'duration':m['format']['duration'],'video':[(i.get('width'),i.get('height'),i.get('codec_name')) for i in m['streams'] if i['codec_type']=='video']}))
