# the real failure: the first account cannot connect at start; the others must connect, and it must connect later
import asyncio, os, sys, tempfile, json
os.environ.update(DATA_DIR=tempfile.mkdtemp(), BRIDGE_TOKEN='x'*32, CONNECT_RETRY='1')
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'tgbridge'))
import bridge as B
B.DATA = os.environ['DATA_DIR']
B.MOCK = False
B.unseal = lambda raw: raw.decode()
B.attach_handlers = lambda a: None
async def noloop(a): pass
B.catchup_loop = noloop; B.delayed_backfill = noloop
fails = {}
class C:
    def __init__(self, raw): self.u = raw
    async def connect(self):
        if fails.get(self.u, 0) > 0: fails[self.u] -= 1; raise ConnectionError('no network')
    async def is_user_authorized(self): return self.u != '3'
    async def get_me(self):
        class M: first_name='a'; last_name=''; username=''; phone=''; title=None; id=1
        return M()
    async def catch_up(self): pass
    async def disconnect(self): pass
B.telethon_client = C
B.display_name = lambda m: 'a'
for u in '1234':
    open(os.path.join(B.DATA, f'session-{u}.bin'), 'w').write(u)
first = next(n for n in os.listdir(B.DATA) if n != 'session-3.bin').split('-')[1].split('.')[0]
fails[first] = 10**6
async def main():
    await B.start_existing()
    a = B.ACCTS
    assert B.READY and all(a[u].me for u in '124' if u != first), 'others must connect'
    assert not a[first].me and a[first].pending, 'failed one is still being tried'
    assert not os.path.exists(os.path.join(B.DATA, 'session-3.bin')), 'ended session is wiped'
    class R: query = {'u': first}
    st = json.loads((await B.login_status(R())).text)
    assert st['linked'] and st['starting'], st
    fails[first] = 0
    for _ in range(150):
        if a[first].me: break
        await asyncio.sleep(0.1)
    assert a[first].me and not a[first].pending, 'connects later'
    print('PASS: bridge start test, first account was', first)
asyncio.run(main())
