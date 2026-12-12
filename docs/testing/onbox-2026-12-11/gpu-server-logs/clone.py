import sys,wave,urllib.request
hint=sys.argv[1] if len(sys.argv)>1 else ''
w=wave.open(r'C:\Claude\Projects\castwright-workspace-gpu-server\voice-library\01e278d6-b1a2-410b-9953-15a08c0f5cd6\master.wav')
sr=w.getframerate(); pcm=w.readframes(w.getnframes())
h={'Content-Type':'audio/L16','X-Sample-Rate':str(sr),'X-Voice-Id':'xtts-01e278d6-b1a2-410b-9953-15a08c0f5cd6','X-Language':'en'}
if hint: h['X-Device-Hint']=hint
r=urllib.request.Request('http://127.0.0.1:9060/xtts/clone-voice',data=pcm,headers=h,method='POST')
try:
    resp=urllib.request.urlopen(r,timeout=300); print(resp.status, resp.read()[:200])
except Exception as e: print('ERR',e, getattr(e,'read',lambda:b'')()[:300])
