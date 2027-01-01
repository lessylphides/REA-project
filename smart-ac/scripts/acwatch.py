#!/usr/bin/env python3
"""에어컨 상태 감시(1/1~1/4 LG A/S 전까지). 읽기 전용.
사용: python3 acwatch.py [분=40]  → 최근 N분 안의 문제 + 오늘 요약 한 줄
문제: A 30℃ 세게 60분+인데 1℃ 미만 상승 / B 세게 중 10분에 0.3℃+ 하락 /
      C 목표보다 2℃ 넘게 낮은 채 30분+ / D 허브 재연결(onlineStatus 새 보고)·오프라인"""
import json, sys, subprocess, datetime, time
ACC='9ecdd9e050cc043f4c41cbef5f0b9853'; NS='f801f704a4f04f63b511650e94febdd6'
KV=f'https://api.cloudflare.com/client/v4/accounts/{ACC}/storage/kv/namespaces/{NS}/values/'
def get(url, hdr):
    return json.loads(subprocess.run(['curl','-s','-H',hdr,url],capture_output=True,text=True).stdout)
win=int(sys.argv[1]) if len(sys.argv)>1 else 40
now=time.time()*1000
s=get(KV+f'state?z={int(now)}','Authorization: Bearer dummy')
H=s['history']; k=lambda t:datetime.datetime.fromtimestamp(t/1000+9*3600,datetime.UTC).strftime('%m/%d %H:%M')
heat=lambda h:h.get('tg') is not None and h['cmd']=='heat'
probs=[]
for i,h in enumerate(H):
    # A: 세게 연속 구간 시작점 찾기
    if heat(h):
        j=i
        while j>0 and heat(H[j-1]): j-=1
        if h['t']-H[j]['t']>=60*60000:
            base=[x for x in H[j:i+1] if h['t']-x['t']>=60*60000][-1]
            if h['temp']-base['temp']<1: probs.append((h['t'],'A',f"세게 {int((h['t']-H[j]['t'])/60000)}분째, 최근 60분 {base['temp']}→{h['temp']}℃"))
        if i>0 and heat(H[i-1]) and H[i-1]['temp']-h['temp']>=0.3: probs.append((h['t'],'B',f"세게 중 {H[i-1]['temp']}→{h['temp']}℃"))
    if h.get('tg') is not None and h['tg']-h['temp']>2:
        j=i
        while j>0 and H[j-1].get('tg') is not None and H[j-1]['tg']-H[j-1]['temp']>2: j-=1
        if h['t']-H[j]['t']>=30*60000: probs.append((h['t'],'C',f"목표 {h['tg']}℃보다 {round(h['tg']-h['temp'],1)}℃ 낮은 채 {int((h['t']-H[j]['t'])/60000)}분째"))
    if i>0 and h['t']-H[i-1]['t']>11*60000: probs.append((h['t'],'빈칸',f"{k(H[i-1]['t'])}~ 기록 없음"))
d=get('https://openapi.goqual.com/v3/devices/s80b6bc41cbf44c0d2zotp/state','X-API-Key: proxy-injected')
for r in d.get('reported',[]):
    if 'onlineStatus' in r:
        t=datetime.datetime.fromisoformat(r['reportedAt']).timestamp()*1000
        probs.append((t,'D',f"허브 연결 보고 {r['reportedAt'][5:16]} online={r['onlineStatus'].get('online')}"))
        if not r['onlineStatus'].get('online'): probs.append((now,'D','지금 오프라인'))
print('최근',win,'분 문제:')
for t,c,m in probs:
    if now-t<=win*60000: print(' ',k(t),c,m)
# 오늘(영업일) 요약: 최근 마지막 영업 구간
seg=[]; 
for h in reversed(H):
    if h.get('tg') is not None: seg.append(h)
    elif seg and seg[-1]['t']-h['t']>60*60000: break
seg.reverse()
if seg:
    reach=next((x for x in seg if x['temp']>=x['tg']-1),None)
    pre=f"{int((reach['t']-seg[0]['t'])/60000)}분" if reach else '아직 못 닿음'
    cnt={c:sum(1 for t,cc,_ in probs if cc==c and seg[0]['t']<=t<=seg[-1]['t']+6e5) for c in 'ABCD'}
    print(f"영업구간 {k(seg[0]['t'])}~{k(seg[-1]['t'])}: 목표-1℃ 닿기까지 {pre}, 최저 {min(x['temp'] for x in seg)}℃(시작 제외 {min([x['temp'] for x in seg[6:]] or [0])}℃), 문제 {cnt}")
st=s['status']; print('지금',st['ts'][11:16]+'Z',st.get('scheduleState'),st.get('stage'),'실내',st.get('indoorTemp'),'목표',st.get('targetTemp'),'바깥',st.get('outdoorTemp'),'오류',st.get('error'))
