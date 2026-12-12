import re,sys,datetime
f=sys.argv[1]; since=sys.argv[2] if len(sys.argv)>2 else ''
j={}
for line in open(f,encoding='utf-8'):
    m=re.match(r'(\S+) (Created|Deleted|Renamed) (.*)',line.strip())
    if not m: continue
    t,k,rest=m.groups()
    if t<since: continue
    mm=re.search(r'(\S+\.take-journal\.([a-z0-9]+)\.json)',rest)
    if not mm: continue
    jid=mm.group(2)
    ts=datetime.datetime.fromisoformat(t[:26]+t[-6:]) if len(t)>32 else datetime.datetime.fromisoformat(t)
    d=j.setdefault(jid,{'first':ts,'last':ts,'name':mm.group(1),'del':None})
    d['last']=ts
    if k=='Deleted' and rest.endswith('.json'): d['del']=ts
for jid,d in j.items():
    end=d['del'] or d['last']
    print(jid,d['name'].split('.take-journal')[0],'first',d['first'].time(),'deleted' if d['del'] else 'no-delete','span_s=%.3f'%((end-d['first']).total_seconds()))
